import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect as netConnect, createServer } from 'node:net';
import { analyzeFiles } from '../assets/js/preview-engine.mjs';
import { RULES } from '../assets/js/preview-report-schema.mjs';
import { MailError, sendEmail, sendWithSmtp, signAwsRequest } from '../netlify/lib/mailer.mjs';
import { readConfig } from '../netlify/lib/preview-config.mjs';
import { CONSENT_TEXT, createPreviewService, guarded, mailboxKey, memoryStore, networkKey } from '../netlify/lib/preview-service.mjs';
import { leadAlert } from '../netlify/lib/slack.mjs';

const SITE = 'https://spotlightsecurity.ai';
const CONTEXT = { ip: '198.51.100.7', site: { url: SITE, name: 'spotlight-website' }, deploy: { context: 'production' } };
const ENV = {
  SPOTLIGHT_PREVIEW_LEADS_ENABLED: 'true',
  SPOTLIGHT_PREVIEW_EMAIL_FROM: 'sales@spotlightsecurity.ai',
  SPOTLIGHT_PREVIEW_SES_REGION: 'us-east-2',
  SPOTLIGHT_PREVIEW_SES_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
  SPOTLIGHT_PREVIEW_SES_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  SPOTLIGHT_PREVIEW_PIPEDRIVE_DOMAIN: 'spotlightsecurity',
  SPOTLIGHT_PREVIEW_PIPEDRIVE_API_TOKEN: '0123456789abcdef0123456789abcdef01234567',
  SPOTLIGHT_PREVIEW_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX',
};
const START = Date.parse('2026-12-07T15:00:00Z');
const report = analyzeFiles([{ name: 'cisco_ios_demo.txt', bytes: new Uint8Array(readFileSync(new URL('./fixtures/preview/cisco_ios_demo.txt', import.meta.url))) }], { observedAt: new Date(START - 3600_000).toISOString(), now: START }).report;

function harness({ env = ENV, pipedrive = () => null, slackStatus = () => 200 } = {}) {
  const clock = { now: START };
  const store = memoryStore();
  const emails = [];
  const calls = [];
  let seed = 0;
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ host: target.hostname, method: init.method || 'GET', path: target.pathname, params: Object.fromEntries(target.searchParams), body, headers: init.headers });
    if (target.hostname === 'hooks.slack.com') return new Response('ok', { status: slackStatus(calls) });
    const override = pipedrive(target, init, calls);
    if (override) return override;
    const json = data => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (target.pathname === '/api/v2/persons/search') return json({ items: [] });
    if (target.pathname === '/api/v2/persons') return json({ id: 101, name: body.name });
    if (target.pathname === '/api/v2/leads/search') return json({ items: [] });
    if (target.pathname === '/api/v1/leads') return json({ id: 'b6c3f7a0-0000-4000-8000-000000000001', title: body.title });
    if (target.pathname === '/api/v1/notes') return json({ id: 7 });
    return new Response('{}', { status: 404 });
  };
  const sendMail = async (config, message) => {
    if (clock.failMail) throw new MailError('ses_MessageRejected');
    emails.push({ config, message });
  };
  const logs = [];
  const service = createPreviewService({
    env, store, fetchImpl, sendMail, now: () => clock.now,
    randomBytes: size => Buffer.alloc(size, (seed += 1)),
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  return { service, store, emails, calls, clock, logs, fetchImpl };
}

const lead = (overrides = {}) => ({ name: 'Ava Example', email: 'ava@Example.COM', company: 'Example Utility', audience: 'company', consent: true, report, ...overrides });
const post = (path, body, { origin = SITE, type = 'application/json', base = SITE } = {}) => new Request(`${base}${path}`, {
  method: 'POST', headers: { origin, 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const tokenOf = email => new URL(email.message.text.match(/https:\S+/)[0]).hash.replace('#token=', '');

test('AWS Signature V4 matches the documented AWS example', () => {
  const signed = signAwsRequest({
    method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08', body: '', region: 'us-east-1', service: 'iam',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: Date.parse('2015-08-30T12:36:00Z'),
  });
  assert.equal(createHash('sha256').update(signed.canonical).digest('hex'), 'f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59');
  assert.equal(signed.authorization, 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
  assert.equal(signed['x-amz-date'], '20150830T123600Z');
  assert.equal('host' in signed, false);
});

test('SES requests are signed, addressed and mapped to clear errors', async () => {
  const config = readConfig(ENV).email;
  const seen = [];
  const ok = async (url, init) => { seen.push({ url, init }); return new Response('{"MessageId":"x"}', { status: 200 }); };
  await sendEmail(config, { to: 'ava@example.com', id: 'abc', subject: 'Your Spotlight preview report', text: 'Hello' }, { fetchImpl: ok, now: () => START });
  assert.equal(seen[0].url, 'https://email.us-east-2.amazonaws.com/v2/email/outbound-emails');
  assert.match(seen[0].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261207\/us-east-2\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.FromEmailAddress, 'Spotlight Security <sales@spotlightsecurity.ai>');
  assert.deepEqual(body.Destination, { ToAddresses: ['ava@example.com'] });
  assert.deepEqual(body.ReplyToAddresses, ['sales@spotlightsecurity.ai']);
  const rejected = async () => new Response('{"message":"Email address is not verified."}', { status: 400, headers: { 'x-amzn-ErrorType': 'MessageRejected:http://internal.amazon.com/' } });
  await assert.rejects(sendEmail(config, { to: 'a@example.com', subject: 's', text: 't' }, { fetchImpl: rejected, now: () => START }), error => error.code === 'ses_MessageRejected' && !error.retryable);
  const throttled = async () => new Response('', { status: 429 });
  await assert.rejects(sendEmail(config, { to: 'a@example.com', subject: 's', text: 't' }, { fetchImpl: throttled, now: () => START }), error => error.retryable);
});

function fakeSmtpServer({ authOk = true } = {}) {
  const commands = [];
  const message = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.write('220 smtp.test ESMTP ready\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') { inData = false; socket.write('250 2.0.0 OK queued\r\n'); } else message.push(line);
          continue;
        }
        commands.push(line);
        if (line.startsWith('EHLO')) socket.write('250-smtp.test at your service\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n');
        else if (line.startsWith('AUTH PLAIN')) socket.write(authOk ? '235 2.7.0 Accepted\r\n' : '535-5.7.8 Username and Password not accepted.\r\n535 5.7.8 Learn more\r\n');
        else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) socket.write('250 2.1.0 OK\r\n');
        else if (line === 'DATA') { inData = true; socket.write('354 Go ahead\r\n'); }
        else if (line === 'QUIT') { socket.end('221 2.0.0 closing\r\n'); }
      }
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, commands, message, port: server.address().port })));
}

test('Google Workspace SMTP sends one message over the expected commands', async () => {
  const smtp = await fakeSmtpServer();
  try {
    const config = readConfig({ ...ENV, SPOTLIGHT_PREVIEW_EMAIL_TRANSPORT: 'google', SPOTLIGHT_PREVIEW_SMTP_PASSWORD: 'abcd efgh ijkl mnop' }).email;
    assert.equal(config.smtp.password, 'abcdefghijklmnop');
    await sendEmail(config, { to: 'ava@example.com', id: 'ref.1', subject: 'Your Spotlight preview report', text: 'Hello,\n.hidden dot line\nBye\n' }, {
      now: () => START, connectImpl: (options, ready) => netConnect({ host: '127.0.0.1', port: smtp.port }, ready),
    });
    assert.deepEqual(smtp.commands.map(command => command.split(' ')[0]), ['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
    assert.equal(Buffer.from(smtp.commands[1].split(' ')[2], 'base64').toString('utf8'), '\u0000sales@spotlightsecurity.ai\u0000abcdefghijklmnop');
    assert.ok(smtp.message.includes('From: Spotlight Security <sales@spotlightsecurity.ai>'));
    assert.ok(smtp.message.includes('To: <ava@example.com>'));
    assert.ok(smtp.message.includes('..hidden dot line'));
  } finally {
    smtp.server.close();
  }
  const refusing = await fakeSmtpServer({ authOk: false });
  try {
    const config = readConfig({ ...ENV, SPOTLIGHT_PREVIEW_EMAIL_TRANSPORT: 'google', SPOTLIGHT_PREVIEW_SMTP_PASSWORD: 'wrong-password' }).email;
    await assert.rejects(
      sendWithSmtp(config.smtp, { from: config.from, fromName: 'Spotlight Security', to: 'a@example.com', id: 'x', subject: 's', text: 't' }, { connectImpl: (options, ready) => netConnect({ host: '127.0.0.1', port: refusing.port }, ready) }),
      error => error.code === 'smtp_auth_535' && !error.retryable,
    );
  } finally {
    refusing.server.close();
  }
});

test('settings report missing values by name and accept common paste formats', () => {
  assert.deepEqual(readConfig({}).problems.sort(), [
    'SPOTLIGHT_PREVIEW_EMAIL_FROM', 'SPOTLIGHT_PREVIEW_PIPEDRIVE_API_TOKEN', 'SPOTLIGHT_PREVIEW_PIPEDRIVE_DOMAIN',
    'SPOTLIGHT_PREVIEW_SES_ACCESS_KEY_ID', 'SPOTLIGHT_PREVIEW_SES_SECRET_ACCESS_KEY', 'SPOTLIGHT_PREVIEW_SLACK_WEBHOOK_URL',
  ]);
  const ready = readConfig({ ...ENV, SPOTLIGHT_PREVIEW_PIPEDRIVE_DOMAIN: 'https://spotlightsecurity.pipedrive.com/' });
  assert.equal(ready.pipedrive.domain, 'spotlightsecurity');
  assert.equal(ready.ready, true);
  assert.equal(readConfig({ ...ENV, SPOTLIGHT_PREVIEW_LEADS_ENABLED: 'false' }).ready, false);
  assert.ok(readConfig({ ...ENV, SPOTLIGHT_PREVIEW_SLACK_WEBHOOK_URL: 'https://example.com/services/x' }).problems.includes('SPOTLIGHT_PREVIEW_SLACK_WEBHOOK_URL'));
  assert.ok(readConfig({ ...ENV, SPOTLIGHT_PREVIEW_EMAIL_TRANSPORT: 'google' }).problems.includes('SPOTLIGHT_PREVIEW_SMTP_PASSWORD'));
  assert.ok(readConfig({ ...ENV, SPOTLIGHT_PREVIEW_EMAIL_TRANSPORT: 'carrier-pigeon' }).problems.includes('SPOTLIGHT_PREVIEW_EMAIL_TRANSPORT'));
});

test('a confirmed preview creates one Pipedrive lead and one Slack alert', async () => {
  const { service, store, emails, calls, clock } = harness();
  assert.deepEqual(await (await service.handleStatus(new Request(`${SITE}/api/preview/status`))).json(), { email: true });
  const response = await service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { status: 'verification_sent' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(emails.length, 1);
  const { message } = emails[0];
  assert.equal(message.to, 'ava@example.com');
  assert.equal(message.subject, 'Your Spotlight preview report');
  assert.match(message.text, /^Hello,\n\nHere is the private link/);
  assert.match(message.text, /https:\/\/spotlightsecurity\.ai\/assessment-report#token=[A-Za-z0-9_-]{43}\n/);
  assert.equal(/[^\x00-\x7f]/.test(message.text), false);
  assert.equal(message.text.includes('Ava'), false);
  assert.equal(calls.length, 0, 'nothing reaches Pipedrive or Slack before the link is opened');
  const token = tokenOf(emails[0]);
  const stored = [...store.entries.keys()].find(key => key.startsWith('report/'));
  assert.equal(stored, `report/${createHash('sha256').update(token).digest('hex')}`);
  assert.equal(JSON.stringify([...store.entries.keys()]).includes(token), false);
  const record = store.entries.get(stored).data;
  assert.equal(record.consent.text, CONSENT_TEXT);
  assert.equal(record.contact.email, 'ava@example.com');

  clock.now += 90_000;
  const verified = await service.handleVerify(post('/api/preview/verify', { token }), CONTEXT);
  assert.equal(verified.status, 200);
  const body = await verified.json();
  assert.equal(body.status, 'verified');
  assert.deepEqual(body.report, report);
  assert.equal(body.expires_at, new Date(START + 24 * 3600_000).toISOString());
  assert.equal('contact' in body, false, 'the report page shows no requester-typed contact text');
  const steps = calls.map(call => `${call.method} ${call.host === 'hooks.slack.com' ? 'slack' : call.path}`);
  assert.deepEqual(steps, ['GET /api/v2/persons/search', 'POST /api/v2/persons', 'GET /api/v2/leads/search', 'POST /api/v1/leads', 'POST /api/v1/notes', 'POST slack']);
  assert.equal(calls[0].headers['x-api-token'], ENV.SPOTLIGHT_PREVIEW_PIPEDRIVE_API_TOKEN);
  assert.equal(calls[0].params.term, 'ava@example.com');
  const leadCall = calls.find(call => call.path === '/api/v1/leads');
  assert.match(leadCall.body.title, /^Website preview [0-9a-f]{8} · Example Utility$/);
  assert.equal(leadCall.body.person_id, 101);
  const note = calls.find(call => call.path === '/api/v1/notes').body;
  assert.equal(note.lead_id, 'b6c3f7a0-0000-4000-8000-000000000001');
  assert.match(note.content, /Route: Their own company\. Files: 1\. Findings: 2\./);
  assert.equal(JSON.stringify(calls).includes('Plaintext HTTP management'), false, 'findings never leave the report');
  const slack = calls.at(-1).body;
  assert.deepEqual(slack.blocks[1].fields.filter(field => field.type === 'plain_text').map(field => field.text), ['Ava Example', 'Example Utility', 'ava@example.com', 'Their own company']);
  assert.match(slack.blocks[2].elements[0].text, /Files: 1 · Findings: 2 · Reference: [0-9a-f]{8}\nLead added to the Pipedrive Leads Inbox\./);

  const again = await service.handleVerify(post('/api/preview/verify', { token }), CONTEXT);
  assert.equal(again.status, 200);
  assert.equal(calls.length, 6, 'opening the link again sends nothing new');

  clock.now = START + 24 * 3600_000 + 1;
  assert.equal((await service.handleVerify(post('/api/preview/verify', { token }), CONTEXT)).status, 404);
  assert.equal(store.entries.has(stored), false);
});

test('MSP requests carry the client label; existing Pipedrive people and leads are reused', async () => {
  const pipedrive = target => {
    const json = data => new Response(JSON.stringify({ success: true, data }), { status: 200 });
    if (target.pathname === '/api/v2/persons/search') return json({ items: [{ item: { id: 55, emails: [{ value: 'ava@example.com' }] } }] });
    return null;
  };
  const { service, emails, calls } = harness({ pipedrive });
  const response = await service.handleRequest(post('/api/preview/request', lead({ audience: 'msp', client_label: 'R&D plant' })), CONTEXT);
  assert.equal(response.status, 202);
  assert.equal((await service.handleVerify(post('/api/preview/verify', { token: tokenOf(emails[0]) }), CONTEXT)).status, 200);
  assert.match(calls.find(call => call.path === '/api/v1/notes').body.content, /Route: MSP, for a client: R&amp;D plant\./, 'Pipedrive notes are HTML, so the label is escaped');
  assert.equal(calls.some(call => call.path === '/api/v2/persons' && call.method === 'POST'), false);
  assert.equal(calls.find(call => call.path === '/api/v1/leads').body.person_id, 55);
  assert.ok(calls.at(-1).body.blocks[1].fields.some(field => field.text === 'MSP, for a client: R&D plant'));
});

test('a Pipedrive outage is reported in Slack and retried by maintenance without a second alert', async () => {
  let down = true;
  const pipedrive = () => (down ? new Response('{"success":false}', { status: 503 }) : null);
  const { service, emails, calls, clock, store } = harness({ pipedrive });
  await service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  const verified = await service.handleVerify(post('/api/preview/verify', { token: tokenOf(emails[0]) }), CONTEXT);
  assert.equal(verified.status, 200, 'the visitor still sees the report');
  const alerts = () => calls.filter(call => call.host === 'hooks.slack.com');
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0].body.blocks[2].elements[0].text, /retry automatically/);
  down = false;
  clock.now += 30_000;
  assert.equal((await service.maintain()).retried, 0, 'not due yet');
  clock.now += 61_000;
  assert.equal((await service.maintain()).retried, 1);
  assert.ok(calls.some(call => call.path === '/api/v1/leads'));
  assert.equal(alerts().length, 1);
  const record = [...store.entries.values()].find(entry => entry.data.reference).data;
  assert.equal(record.delivery.pipedrive.status, 'done');
  assert.equal(record.delivery.next_attempt_at, null);
});

test('when Pipedrive keeps failing the team gets one hand-off message', async () => {
  const pipedrive = () => new Response('{"success":false}', { status: 401 });
  const { service, emails, calls, clock } = harness({ pipedrive });
  await service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  await service.handleVerify(post('/api/preview/verify', { token: tokenOf(emails[0]) }), CONTEXT);
  for (let round = 0; round < 12; round += 1) {
    clock.now += 61 * 60 * 1000;
    await service.maintain();
  }
  const alerts = calls.filter(call => call.host === 'hooks.slack.com');
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].body.text, /Please add it by hand/);
  assert.equal(calls.filter(call => call.path === '/api/v2/persons/search').length, 8);
});

test('requests are refused for bad origins, content types, contacts, reports and floods', async () => {
  const { service, emails } = harness();
  const status = async request => (await service.handleRequest(request, CONTEXT)).status;
  assert.equal(await status(post('/api/preview/request', lead(), { origin: 'https://evil.example' })), 403);
  assert.equal(await status(post('/api/preview/request', lead(), { origin: 'https://other-site.netlify.app', base: 'https://other-site.netlify.app' })), 403);
  assert.equal(await status(post('/api/preview/request', lead(), { type: 'text/plain' })), 415);
  assert.equal(await status(post('/api/preview/request', 'not json')), 400);
  for (const [field, change] of [['name', { name: '' }], ['email', { email: 'not-an-email' }], ['company', { company: 'x'.repeat(121) }], ['audience', { audience: 'other' }], ['consent', { consent: 'yes' }], ['name', { name: 'Visit https://evil.example' }], ['client_label', { audience: 'msp', client_label: '<b>' }]]) {
    const response = await service.handleRequest(post('/api/preview/request', lead(change)), CONTEXT);
    assert.equal(response.status, 400, field);
    assert.deepEqual(await response.json(), { error: 'invalid_contact', field });
  }
  assert.equal(await status(post('/api/preview/request', lead({ report: { schema_version: 1, files: [] } }))), 400);
  assert.equal(await status(post('/api/preview/request', lead({ report: { ...report, padding: 'x'.repeat(310 * 1024) } }))), 413);
  assert.equal(emails.length, 0);
  for (let index = 0; index < 3; index += 1) assert.equal(await status(post('/api/preview/request', lead())), 202);
  assert.equal(await status(post('/api/preview/request', lead())), 429);
  assert.equal(await status(post('/api/preview/request', lead({ email: 'other@example.com' }))), 202);
});

test('deploy previews of this site are allowed, other origins are not', async () => {
  const { service } = harness();
  const preview = 'https://deploy-preview-35--spotlight-website.netlify.app';
  assert.equal((await service.handleRequest(post('/api/preview/request', lead(), { origin: preview, base: preview }), CONTEXT)).status, 202);
  const lookalike = 'https://deploy-preview-35--spotlight-website.netlify.app.evil.example';
  assert.equal((await service.handleRequest(post('/api/preview/request', lead(), { origin: lookalike, base: lookalike }), CONTEXT)).status, 403);
  assert.equal((await service.handleRequest(post('/api/preview/request', lead(), { origin: 'http://localhost:8899', base: 'http://localhost:8899' }), CONTEXT)).status, 403);
  const dev = harness({ env: { ...ENV, SPOTLIGHT_PREVIEW_DEV_ORIGINS: 'http://127.0.0.1:8899' } });
  assert.equal((await dev.service.handleRequest(post('/api/preview/request', lead(), { origin: 'http://127.0.0.1:8899', base: 'http://127.0.0.1:8899' }), CONTEXT)).status, 202);
  assert.match(dev.emails[0].message.text, /http:\/\/127\.0\.0\.1:8899\/assessment-report#token=/);
});

test('tampered reports are stored with Spotlight wording', async () => {
  const { service, emails } = harness();
  const tampered = structuredClone(report);
  tampered.findings[0].title = 'Your account is locked. Call 555-0100.';
  await service.handleRequest(post('/api/preview/request', lead({ report: tampered })), CONTEXT);
  const body = await (await service.handleVerify(post('/api/preview/verify', { token: tokenOf(emails[0]) }), CONTEXT)).json();
  assert.equal(body.report.findings[0].title, RULES[body.report.findings[0].rule].title);
});

test('email failures, the off switch and broken storage fail closed', async () => {
  const failing = harness();
  failing.clock.failMail = true;
  const response = await failing.service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  assert.equal(response.status, 503);
  assert.equal([...failing.store.entries.keys()].some(key => key.startsWith('report/')), false);
  assert.ok(failing.logs.some(entry => entry.event === 'preview_email_failed' && entry.code === 'ses_MessageRejected'));
  assert.equal(JSON.stringify(failing.logs).includes('ava@'), false);

  const off = harness({ env: { ...ENV, SPOTLIGHT_PREVIEW_LEADS_ENABLED: 'false' } });
  assert.deepEqual(await (await off.service.handleStatus(new Request(`${SITE}/api/preview/status`))).json(), { email: false });
  assert.equal((await off.service.handleRequest(post('/api/preview/request', lead()), CONTEXT)).status, 503);

  const logs = [];
  const broken = guarded(async () => { throw new TypeError('storage down'); }, (event, fields) => logs.push({ event, ...fields }));
  const result = await broken(post('/api/preview/verify', { token: 'x' }), CONTEXT);
  assert.equal(result.status, 503);
  assert.deepEqual(logs, [{ event: 'preview_internal_error', name: 'TypeError' }]);

  const { service } = harness();
  assert.equal((await service.handleVerify(post('/api/preview/verify', { token: 'A'.repeat(43) }), CONTEXT)).status, 404);
  assert.equal((await service.handleVerify(post('/api/preview/verify', { token: '../etc' }), CONTEXT)).status, 404);
});

test('maintenance deletes expired reports and old rate-limit counters', async () => {
  const { service, store, clock } = harness();
  await service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  assert.ok([...store.entries.keys()].some(key => key.startsWith('quota/')));
  clock.now += 49 * 3600_000;
  const summary = await service.maintain();
  assert.equal(summary.deleted, 1);
  assert.ok(summary.quotas_deleted >= 3);
  assert.equal(store.entries.size, 0);
});

test('Slack alerts keep visitor text out of formatting and mentions', () => {
  const alert = leadAlert({ name: '<!channel> Ava', company: '<https://evil.example|Click>', email: 'a@example.com', audience: 'company', reference: 'abcd1234', files: 1, findings: 2 }, { pipedrive: 'done' });
  assert.equal(alert.text.includes('<!channel>'), false);
  assert.match(alert.text, /&lt;!channel&gt; Ava/);
  const plainValues = alert.blocks[1].fields.filter(field => field.type === 'plain_text').map(field => field.text);
  assert.ok(plainValues.includes('<https://evil.example|Click>'));
  assert.equal(alert.unfurl_links, false);
});

test('simultaneous requests cannot get past the rate limits', async () => {
  const { service, emails } = harness();
  const responses = await Promise.all(Array.from({ length: 30 }, () => service.handleRequest(post('/api/preview/request', lead()), CONTEXT)));
  assert.equal(responses.filter(response => response.status === 202).length, 3);
  assert.equal(responses.filter(response => response.status === 429).length, 27);
  assert.equal(emails.length, 3);
});

test('address tricks and IPv6 addresses share one limit', async () => {
  assert.equal(mailboxKey('A.v.A+promo@GoogleMail.com'), 'ava@gmail.com');
  assert.equal(mailboxKey('ava+1@Example.com'), 'ava@example.com');
  assert.equal(networkKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.equal(networkKey('2001:0db8::1'), '2001:db8:0:0::/64');
  assert.equal(networkKey('::ffff:198.51.100.7'), '198.51.100.7');
  const { service } = harness();
  const send = (email, ip = '198.51.100.7') => service.handleRequest(post('/api/preview/request', lead({ email })), { ...CONTEXT, ip });
  for (const email of ['ava+1@example.com', 'ava+2@example.com', 'AVA@example.com']) assert.equal((await send(email)).status, 202);
  const tagged = await send('ava+4@example.com');
  assert.equal(tagged.status, 429);
  assert.deepEqual(await tagged.json(), { error: 'rate_limited', scope: 'email' });
  for (let index = 0; index < 20; index += 1) assert.equal((await send(`user${index}@other-${index}.example`, `2001:db8:5:6:${index}::1`)).status, 202);
  const sameNetwork = await send('fresh@another.example', '2001:db8:5:6:ffff::9');
  assert.deepEqual(await sameNetwork.json(), { error: 'rate_limited', scope: 'ip' }, 'one /64 counts as one network');
  for (let index = 0; index < 10; index += 1) assert.equal((await send(`person${index}@corp.example`, `203.0.113.${index}`)).status, 202);
  assert.deepEqual(await (await send('person99@corp.example', '203.0.113.99')).json(), { error: 'rate_limited', scope: 'domain' });
});

test('contact fields cannot carry links, email addresses or phone numbers', async () => {
  const { service, emails } = harness();
  for (const [field, change] of [
    ['name', { name: 'Spotlight Team www.attacker.example' }],
    ['company', { company: 'IT desk, call +1 555 010 0199' }],
    ['company', { company: 'Write to it@attacker.example' }],
    ['client_label', { audience: 'msp', client_label: 'see hxxp://attacker.example' }],
  ]) {
    const response = await service.handleRequest(post('/api/preview/request', lead(change)), CONTEXT);
    assert.deepEqual(await response.json(), { error: 'invalid_contact', field }, JSON.stringify(change));
  }
  assert.equal(emails.length, 0);
});

test('the off switch pauses Pipedrive and Slack until it is turned back on', async () => {
  const on = harness();
  await on.service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  const off = createPreviewService({ env: { ...ENV, SPOTLIGHT_PREVIEW_LEADS_ENABLED: 'false' }, store: on.store, fetchImpl: on.fetchImpl, now: () => on.clock.now, log: () => {} });
  const verified = await off.handleVerify(post('/api/preview/verify', { token: tokenOf(on.emails[0]) }), CONTEXT);
  assert.equal(verified.status, 200, 'links already sent still open their reports');
  assert.equal(on.calls.length, 0);
  on.clock.now += 11 * 60_000;
  assert.equal((await off.maintain()).retried, 0);
  assert.equal(on.calls.length, 0);
  assert.equal((await on.service.maintain()).retried, 1);
  assert.deepEqual(on.calls.map(call => call.host === 'hooks.slack.com' ? 'slack' : call.path).at(-1), 'slack');
});

test('a delivery cut short after the link was opened is finished by maintenance', async () => {
  let hang = true;
  const h = harness({ pipedrive: () => (hang ? new Promise(() => {}) : null) });
  await h.service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  void h.service.handleVerify(post('/api/preview/verify', { token: tokenOf(h.emails[0]) }), CONTEXT);
  await new Promise(resolve => setImmediate(resolve));
  hang = false;
  h.clock.now += 5 * 60_000;
  assert.equal((await h.service.maintain()).retried, 0, 'the first open holds a 10-minute reservation');
  h.clock.now += 6 * 60_000;
  assert.equal((await h.service.maintain()).retried, 1);
  const record = [...h.store.entries.values()].find(entry => entry.data.reference).data;
  assert.equal(record.delivery.pipedrive.status, 'done');
  assert.equal(record.delivery.slack.status, 'done');
});

test('a lead still undelivered at the 24-hour mark is handed to the team before deletion', async () => {
  const h = harness({ pipedrive: () => new Response('{"success":false}', { status: 503 }) });
  await h.service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  h.clock.now += 23.9 * 3600_000;
  await h.service.handleVerify(post('/api/preview/verify', { token: tokenOf(h.emails[0]) }), CONTEXT);
  h.clock.now = START + 24 * 3600_000 + 1;
  assert.equal((await h.service.maintain()).deleted, 1);
  const alerts = h.calls.filter(call => call.host === 'hooks.slack.com');
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].body.text, /Please add it by hand/);
});

test('a failed Pipedrive note is retried once Pipedrive answers', async () => {
  let noteFailures = 1;
  const h = harness({ pipedrive: target => (target.pathname === '/api/v1/notes' && noteFailures-- > 0 ? new Response('{"success":false}', { status: 500 }) : null) });
  await h.service.handleRequest(post('/api/preview/request', lead()), CONTEXT);
  await h.service.handleVerify(post('/api/preview/verify', { token: tokenOf(h.emails[0]) }), CONTEXT);
  h.clock.now += 61_000;
  assert.equal((await h.service.maintain()).retried, 1);
  assert.equal(h.calls.filter(call => call.path === '/api/v1/notes').length, 2);
  assert.equal(h.calls.filter(call => call.host === 'hooks.slack.com').length, 1);
  assert.equal(h.calls.filter(call => call.path === '/api/v1/leads').length, 1);
});

test('temporary AWS keys are refused because no session token is configured', () => {
  assert.ok(readConfig({ ...ENV, SPOTLIGHT_PREVIEW_SES_ACCESS_KEY_ID: 'ASIAIOSFODNN7EXAMPLE' }).problems.includes('SPOTLIGHT_PREVIEW_SES_ACCESS_KEY_ID'));
});
