// Sends the one verification email, through Amazon SES (API v2, signed with AWS
// Signature Version 4) or Google Workspace SMTP. No third-party packages.

import { createHash, createHmac } from 'node:crypto';
import { connect as tlsConnect } from 'node:tls';

export class MailError extends Error {
  constructor(code, { retryable = false } = {}) {
    super(code);
    this.code = code;
    this.retryable = retryable;
  }
}

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value, 'utf8').digest();
const encodeRfc3986 = value => encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS Signature Version 4 headers for one request (host is signed but left for fetch to send). */
export function signAwsRequest({ method, url, headers = {}, body = '', region, service, accessKeyId, secretAccessKey, now = Date.now() }) {
  const target = new URL(url);
  const amzDate = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const signed = { host: target.host, 'x-amz-date': amzDate };
  for (const [name, value] of Object.entries(headers)) signed[name.toLowerCase()] = String(value).trim().replace(/\s+/g, ' ');
  const names = Object.keys(signed).sort();
  const query = [...target.searchParams]
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const canonical = [method, target.pathname || '/', query, names.map(name => `${name}:${signed[name]}\n`).join(''), names.join(';'), sha256(body)].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex');
  const { host, ...sendable } = signed;
  return { ...sendable, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`, canonical };
}

async function sendWithSes(ses, message, { fetchImpl, now }) {
  const url = `https://email.${ses.region}.amazonaws.com/v2/email/outbound-emails`;
  const body = JSON.stringify({
    FromEmailAddress: `${message.fromName} <${message.from}>`,
    Destination: { ToAddresses: [message.to] },
    ReplyToAddresses: [message.from],
    Content: { Simple: { Subject: { Data: message.subject, Charset: 'UTF-8' }, Body: { Text: { Data: message.text, Charset: 'UTF-8' } } } },
  });
  const { canonical, ...headers } = signAwsRequest({
    method: 'POST', url, body, region: ses.region, service: 'ses',
    headers: { 'content-type': 'application/json' }, accessKeyId: ses.accessKeyId, secretAccessKey: ses.secretAccessKey, now: now(),
  });
  let response;
  try {
    response = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new MailError('ses_unreachable', { retryable: true });
  }
  if (response.ok) return;
  const type = (response.headers.get('x-amzn-errortype') || '').split(':')[0];
  await response.body?.cancel().catch(() => {});
  if (response.status === 429 || response.status >= 500) throw new MailError(`ses_${response.status}`, { retryable: true });
  throw new MailError(type ? `ses_${type}` : `ses_${response.status}`);
}

/** Minimal SMTP over implicit TLS (port 465), enough for one plain-text message. */
export function sendWithSmtp(smtp, message, { connectImpl = tlsConnect, timeoutMs = 20_000, now = Date.now } = {}) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let waiting = null;
    let settled = false;
    let accepted = false;
    const socket = connectImpl({ host: smtp.host, port: smtp.port, servername: smtp.host }, () => {});
    // Once the server has accepted the message, a problem while saying goodbye is not a failure.
    const finish = error => {
      if (settled) return;
      settled = true;
      if (error && !accepted) {
        socket.destroy();
        reject(error);
      } else {
        socket.end();
        resolve();
      }
    };
    // A reply ends with a line whose code is followed by a space (or nothing); "250-" lines continue it.
    const drain = () => {
      let end;
      while (waiting && (end = buffer.search(/^\d{3}(?:[ \t][^\n]*)?\r?\n/m)) !== -1) {
        const lineEnd = buffer.indexOf('\n', end);
        const code = Number(buffer.slice(end, end + 3));
        buffer = buffer.slice(lineEnd + 1);
        const handler = waiting;
        waiting = null;
        handler(code);
      }
    };
    socket.setTimeout?.(timeoutMs, () => finish(new MailError('smtp_timeout', { retryable: true })));
    socket.on('error', () => finish(new MailError('smtp_unreachable', { retryable: true })));
    socket.on('close', () => finish(new MailError('smtp_closed', { retryable: true })));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      drain();
    });
    const expect = codes => new Promise((done, fail) => {
      waiting = code => (codes.includes(code) ? done(code) : fail(code));
      drain();
    });
    const step = async (command, codes, failure, retryableCodes = true) => {
      if (command !== null) socket.write(`${command}\r\n`);
      try {
        return await expect(codes);
      } catch (code) {
        throw new MailError(`${failure}_${code}`, { retryable: retryableCodes && code >= 400 && code < 500 });
      }
    };
    const domain = message.from.split('@')[1];
    const body = message.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    const headers = [
      `From: ${message.fromName} <${message.from}>`,
      `To: <${message.to}>`,
      `Subject: ${message.subject}`,
      `Date: ${new Date(now()).toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${message.id}@${domain}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
    ].join('\r\n');
    (async () => {
      await step(null, [220], 'smtp_greeting');
      await step(`EHLO ${domain}`, [250], 'smtp_ehlo');
      await step(`AUTH PLAIN ${Buffer.from(`\u0000${smtp.username}\u0000${smtp.password}`, 'utf8').toString('base64')}`, [235], 'smtp_auth', false);
      await step(`MAIL FROM:<${message.from}>`, [250], 'smtp_from');
      await step(`RCPT TO:<${message.to}>`, [250, 251], 'smtp_rcpt', false);
      await step('DATA', [354], 'smtp_data');
      await step(`${headers}\r\n\r\n${body}\r\n.`, [250], 'smtp_message');
      accepted = true;
      await step('QUIT', [221], 'smtp_quit');
    })().then(() => finish(), error => finish(error instanceof MailError ? error : new MailError('smtp_failed', { retryable: true })));
  });
}

/** Send the verification email with the configured transport. */
export async function sendEmail(config, message, { fetchImpl = fetch, now = Date.now, connectImpl } = {}) {
  const full = { ...message, from: config.from, fromName: config.fromName };
  if (config.transport === 'ses') return sendWithSes(config.ses, full, { fetchImpl, now });
  if (config.transport === 'google') return sendWithSmtp(config.smtp, full, { connectImpl, now });
  throw new MailError('transport_unknown');
}
