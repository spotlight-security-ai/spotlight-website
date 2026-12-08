// Website preview lead flow, used by the Netlify functions in netlify/functions.
//
// 1. POST /api/preview/request  stores the visitor's normalized report and contact
//    details for 24 hours and emails a private link. Nothing goes to Pipedrive or Slack.
// 2. POST /api/preview/verify   opens the report from that link. The first open confirms
//    the address, then creates the Pipedrive person and lead and posts one Slack alert.
// 3. The scheduled maintenance function deletes expired records and retries deliveries.
//
// Only a SHA-256 hash of each link token is stored. Logs carry codes and references,
// never names, email addresses or report content.

import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import { cleanText, normalizeReport } from '../../assets/js/preview-report-schema.mjs';
import { MailError, sendEmail } from './mailer.mjs';
import { readConfig, validEmail } from './preview-config.mjs';
import { addLeadNote, syncPipedriveLead } from './pipedrive.mjs';
import { leadAlert, manualFollowUpAlert, postSlack } from './slack.mjs';

export const REPORT_TTL_MS = 24 * 60 * 60 * 1000;
export const CONSENT_TEXT = 'Please email me a private link to this report. Spotlight will keep the report for 24 hours, store my contact details, and may follow up about the results. My files never leave this computer.';
const MAX_BODY_BYTES = 300 * 1024;
const MAX_DELIVERY_ATTEMPTS = 8;
const QUOTAS = [
  { kind: 'email', limit: 3, windowMs: 60 * 60 * 1000 },
  { kind: 'ip', limit: 20, windowMs: 60 * 60 * 1000 },
  { kind: 'site', limit: 300, windowMs: 24 * 60 * 60 * 1000 },
];
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
const reportKey = id => `report/${id}`;

function contactField(value, max, { required = true } = {}) {
  if (value === undefined || value === null || value === '') return required ? null : '';
  if (typeof value !== 'string') return null;
  const text = cleanText(value, max + 1);
  if ((required && !text) || text.length > max || /[<>]|:\/\//.test(text)) return null;
  return text;
}

function backoffMs(attempts) {
  return Math.min(60 * 60 * 1000, 60 * 1000 * 2 ** Math.max(0, attempts - 1));
}

export function createPreviewService({
  env = process.env,
  store,
  fetchImpl = fetch,
  sendMail = sendEmail,
  now = () => Date.now(),
  randomBytes = nodeRandomBytes,
  log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields })),
} = {}) {
  const config = readConfig(env);

  function originAllowed(origin, context) {
    if (!origin) return false;
    let url;
    try {
      url = new URL(origin);
    } catch {
      return false;
    }
    if (url.origin !== origin) return false;
    if (config.devOrigins.includes(origin)) return true;
    if (url.protocol !== 'https:') return false;
    const known = [config.siteUrl, context?.site?.url].filter(Boolean).map(value => {
      try {
        return new URL(value).origin;
      } catch {
        return null;
      }
    });
    if (known.includes(origin)) return true;
    const siteName = context?.site?.name;
    return Boolean(siteName) && (url.hostname === `${siteName}.netlify.app` || (url.hostname.endsWith(`--${siteName}.netlify.app`) && /^[a-z0-9-]+$/.test(url.hostname.slice(0, -`--${siteName}.netlify.app`.length))));
  }

  async function overQuota(ip, email) {
    const time = now();
    for (const quota of QUOTAS) {
      const subject = quota.kind === 'email' ? email : quota.kind === 'ip' ? ip : 'all';
      const window = Math.floor(time / quota.windowMs) * quota.windowMs;
      const key = `quota/${quota.kind}/${sha256(`${quota.kind}:${subject}`).slice(0, 32)}/${window}`;
      const entry = await store.getWithMetadata(key, { type: 'json' });
      const count = Number(entry?.data?.count) || 0;
      if (count >= quota.limit) return quota.kind;
      await store.setJSON(key, { count: count + 1, expires: window + quota.windowMs });
    }
    return null;
  }

  async function deliver(record) {
    const delivery = record.delivery;
    const lead = {
      name: record.contact.name,
      email: record.contact.email,
      company: record.contact.company,
      audience: record.contact.audience,
      client_label: record.contact.client_label,
      reference: record.reference,
      files: record.report.files.length,
      findings: record.report.findings.length,
    };
    if (delivery.pipedrive.status !== 'done') {
      delivery.pipedrive.attempts += 1;
      try {
        const { personId, leadId } = await syncPipedriveLead(config.pipedrive, lead, { fetchImpl, personId: delivery.pipedrive.person_id, leadId: delivery.pipedrive.lead_id });
        Object.assign(delivery.pipedrive, { status: 'done', person_id: personId, lead_id: leadId, error: null });
      } catch (error) {
        Object.assign(delivery.pipedrive, { status: delivery.pipedrive.attempts >= MAX_DELIVERY_ATTEMPTS ? 'gave_up' : 'failed', error: error.code || 'pipedrive_failed' });
        log('preview_pipedrive_failed', { reference: record.reference, code: delivery.pipedrive.error, attempt: delivery.pipedrive.attempts });
      }
    }
    if (delivery.pipedrive.status === 'done' && !delivery.pipedrive.note_added) {
      const route = lead.audience === 'msp' ? `MSP, for a client${lead.client_label ? `: ${lead.client_label}` : ''}` : 'Their own company';
      try {
        await addLeadNote(config.pipedrive, delivery.pipedrive.lead_id, `Website assessment preview. Route: ${route}. Files: ${lead.files}. Findings: ${lead.findings}. Reference: ${lead.reference}. The visitor confirmed their email by opening the report link.`, { fetchImpl });
        delivery.pipedrive.note_added = true;
      } catch (error) {
        log('preview_pipedrive_note_failed', { reference: record.reference, code: error.code || 'note_failed' });
      }
    }
    if (delivery.slack.status !== 'done') {
      delivery.slack.attempts += 1;
      try {
        await postSlack(config.slack, leadAlert(lead, { pipedrive: delivery.pipedrive.status }), { fetchImpl });
        Object.assign(delivery.slack, { status: 'done', error: null });
      } catch (error) {
        Object.assign(delivery.slack, { status: delivery.slack.attempts >= MAX_DELIVERY_ATTEMPTS ? 'gave_up' : 'failed', error: error.code || 'slack_failed' });
        log('preview_slack_failed', { reference: record.reference, code: delivery.slack.error, attempt: delivery.slack.attempts });
      }
    } else if (delivery.pipedrive.status === 'gave_up' && !delivery.manual_alert_sent) {
      try {
        await postSlack(config.slack, manualFollowUpAlert(lead), { fetchImpl });
        delivery.manual_alert_sent = true;
      } catch (error) {
        log('preview_slack_failed', { reference: record.reference, code: error.code || 'slack_failed' });
      }
    }
    const pending = delivery.pipedrive.status === 'failed' || delivery.slack.status === 'failed' ||
      (delivery.pipedrive.status === 'gave_up' && delivery.slack.status === 'done' && !delivery.manual_alert_sent);
    delivery.next_attempt_at = pending ? now() + backoffMs(Math.max(delivery.pipedrive.attempts, delivery.slack.attempts)) : null;
    if (delivery.pipedrive.status === 'done' && delivery.slack.status === 'done') log('preview_lead_delivered', { reference: record.reference });
  }

  async function handleStatus(request) {
    if (request.method !== 'GET') return reply(405, { error: 'method_not_allowed' });
    if (!config.ready && config.enabled) log('preview_config_incomplete', { missing: config.problems });
    return reply(200, { email: config.ready });
  }

  async function handleRequest(request, context) {
    if (request.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
    if (!config.ready) {
      if (config.enabled) log('preview_config_incomplete', { missing: config.problems });
      return reply(503, { error: 'unavailable' });
    }
    const origin = request.headers.get('origin');
    if (!originAllowed(origin, context) || origin !== new URL(request.url).origin) return reply(403, { error: 'origin_not_allowed' });
    if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) return reply(415, { error: 'json_required' });
    if (Number(request.headers.get('content-length') || 0) > MAX_BODY_BYTES) return reply(413, { error: 'too_large' });
    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return reply(413, { error: 'too_large' });
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply(400, { error: 'invalid_json' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'invalid_json' });
    const audience = body.audience === 'msp' ? 'msp' : body.audience === 'company' ? 'company' : null;
    const contact = {
      name: contactField(body.name, 100),
      email: typeof body.email === 'string' ? body.email.trim() : '',
      company: contactField(body.company, 120),
      audience,
      client_label: audience === 'msp' ? contactField(body.client_label, 100, { required: false }) : '',
    };
    const invalid = !contact.name ? 'name' : !validEmail(contact.email) ? 'email' : !contact.company ? 'company' : !audience ? 'audience'
      : contact.client_label === null ? 'client_label' : body.consent !== true ? 'consent' : null;
    if (invalid) return reply(400, { error: 'invalid_contact', field: invalid });
    contact.email = contact.email.replace(/@(.+)$/, (match, domain) => `@${domain.toLowerCase()}`);
    let report;
    try {
      report = normalizeReport(body.report, { now: now() });
    } catch {
      return reply(400, { error: 'invalid_report' });
    }
    const ip = context?.ip || request.headers.get('x-nf-client-connection-ip') || 'unknown';
    const limited = await overQuota(ip, contact.email.toLowerCase());
    if (limited) {
      log('preview_rate_limited', { quota: limited });
      return reply(429, { error: 'rate_limited' });
    }
    const token = randomBytes(32).toString('base64url');
    const id = sha256(token);
    const created = now();
    const record = {
      version: 1,
      reference: id.slice(0, 8),
      created_at: new Date(created).toISOString(),
      expires_at: new Date(created + REPORT_TTL_MS).toISOString(),
      consent: { text: CONSENT_TEXT, at: new Date(created).toISOString() },
      contact,
      report,
      verified_at: null,
      delivery: {
        pipedrive: { status: 'pending', attempts: 0, person_id: null, lead_id: null, note_added: false, error: null },
        slack: { status: 'pending', attempts: 0, error: null },
        manual_alert_sent: false,
        next_attempt_at: null,
      },
    };
    await store.setJSON(reportKey(id), record, { metadata: { expires_at: record.expires_at } });
    const link = `${origin}/assessment-report#token=${token}`;
    try {
      await sendMail(config.email, {
        to: contact.email,
        id: `${record.reference}.${created}`,
        subject: 'Your Spotlight preview report',
        text: [
          'Hello,',
          '',
          'Here is the private link to the Spotlight preview report you asked for:',
          '',
          link,
          '',
          'The link works for 24 hours. Opening it confirms this email address, and our team may follow up about the results.',
          '',
          'If you did not ask for this report, you can ignore this email. Nothing else will happen.',
          '',
          'Spotlight Security',
          'https://spotlightsecurity.ai',
          '',
        ].join('\n'),
      }, { fetchImpl, now });
    } catch (error) {
      await store.delete(reportKey(id));
      log('preview_email_failed', { reference: record.reference, code: error instanceof MailError ? error.code : 'email_failed' });
      return reply(503, { error: 'email_failed' });
    }
    log('preview_email_sent', { reference: record.reference, audience });
    return reply(202, { status: 'verification_sent' });
  }

  async function handleVerify(request) {
    if (request.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
    let token = '';
    try {
      const body = JSON.parse(await request.text());
      token = typeof body?.token === 'string' ? body.token : '';
    } catch {
      return reply(400, { error: 'invalid_json' });
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return reply(404, { error: 'not_found' });
    const key = reportKey(sha256(token));
    let entry = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
    if (!entry?.data) return reply(404, { error: 'not_found' });
    if (Date.parse(entry.data.expires_at) <= now()) {
      await store.delete(key);
      return reply(404, { error: 'not_found' });
    }
    if (!entry.data.verified_at) {
      const claimed = { ...entry.data, verified_at: new Date(now()).toISOString() };
      const result = await store.setJSON(key, claimed, { metadata: { expires_at: claimed.expires_at }, onlyIfMatch: entry.etag });
      if (result?.modified !== false) {
        log('preview_email_confirmed', { reference: claimed.reference });
        if (config.problems.length) {
          claimed.delivery.next_attempt_at = now() + backoffMs(1);
          log('preview_config_incomplete', { missing: config.problems });
        } else {
          await deliver(claimed);
        }
        await store.setJSON(key, claimed, { metadata: { expires_at: claimed.expires_at } });
        entry = { data: claimed };
      } else {
        entry = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
        if (!entry?.data) return reply(404, { error: 'not_found' });
      }
    }
    const { contact, report, expires_at: expiresAt } = entry.data;
    return reply(200, {
      status: 'verified',
      report,
      contact: { name: contact.name, company: contact.company, audience: contact.audience, client_label: contact.client_label },
      expires_at: expiresAt,
    });
  }

  async function maintain({ budgetMs = 20_000 } = {}) {
    const started = now();
    const summary = { deleted: 0, retried: 0, quotas_deleted: 0, remaining: 0 };
    const { blobs = [] } = await store.list({ prefix: 'report/' });
    for (const { key } of blobs) {
      if (now() - started > budgetMs) {
        summary.remaining += 1;
        continue;
      }
      const entry = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
      const record = entry?.data;
      if (!record) continue;
      if (Date.parse(record.expires_at) <= now()) {
        await store.delete(key);
        summary.deleted += 1;
        if (record.delivery?.pipedrive?.status !== 'done' && record.verified_at) log('preview_lead_expired_undelivered', { reference: record.reference });
        continue;
      }
      const due = record.verified_at && record.delivery?.next_attempt_at && record.delivery.next_attempt_at <= now();
      if (due && !config.problems.length) {
        await deliver(record);
        const saved = await store.setJSON(key, record, { metadata: { expires_at: record.expires_at }, onlyIfMatch: entry.etag });
        if (saved?.modified === false) log('preview_retry_conflict', { reference: record.reference });
        summary.retried += 1;
      }
    }
    const quotas = await store.list({ prefix: 'quota/' });
    for (const { key } of quotas.blobs || []) {
      const window = Number(key.split('/').at(-1));
      const length = QUOTAS.find(quota => key.startsWith(`quota/${quota.kind}/`))?.windowMs || 0;
      if (!Number.isFinite(window) || window + length < now() - 60 * 60 * 1000) {
        await store.delete(key);
        summary.quotas_deleted += 1;
      }
    }
    log('preview_maintenance', summary);
    return summary;
  }

  return { config, handleStatus, handleRequest, handleVerify, maintain };
}

/** Turn unexpected failures (for example a storage outage) into a plain 503 without details. */
export function guarded(handler, log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }))) {
  return async (request, context) => {
    try {
      return await handler(request, context);
    } catch (error) {
      log('preview_internal_error', { name: error?.name || 'Error' });
      return reply(503, { error: 'unavailable' });
    }
  };
}

/** In-memory stand-in for a Netlify Blobs store (tests and the local dev server). */
export function memoryStore() {
  const entries = new Map();
  let version = 0;
  return {
    entries,
    async getWithMetadata(key) {
      const entry = entries.get(key);
      return entry ? { data: structuredClone(entry.data), etag: entry.etag, metadata: { ...entry.metadata } } : null;
    },
    async get(key) {
      return entries.has(key) ? structuredClone(entries.get(key).data) : null;
    },
    async setJSON(key, data, { metadata = {}, onlyIfMatch, onlyIfNew } = {}) {
      const existing = entries.get(key);
      if ((onlyIfMatch && existing?.etag !== onlyIfMatch) || (onlyIfNew && existing)) return { modified: false };
      version += 1;
      const etag = `"${version}"`;
      entries.set(key, { data: structuredClone(data), etag, metadata });
      return { modified: true, etag };
    },
    async delete(key) {
      entries.delete(key);
    },
    async list({ prefix = '' } = {}) {
      return { blobs: [...entries.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, entry]) => ({ key, etag: entry.etag })), directories: [] };
    },
  };
}
