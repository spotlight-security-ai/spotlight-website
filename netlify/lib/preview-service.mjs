// Website preview lead flow, used by the Netlify functions in netlify/functions.
//
// 1. POST /api/preview/request  stores the visitor's normalized report and contact
//    details for 24 hours and emails a private link. Nothing goes to Pipedrive or Slack.
// 2. POST /api/preview/verify   is called when the visitor opens that link and chooses to
//    open the report. The first call confirms the address, then creates the Pipedrive person
//    and lead and posts one Slack alert.
// 3. The scheduled maintenance function deletes expired records and retries deliveries.
//
// Only a SHA-256 hash of each link token is stored. Logs carry codes and references,
// never names, email addresses or report content.

import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import { cleanText, normalizeReport } from '../../assets/js/preview-report-schema.mjs';
import { MailError, sendEmail } from './mailer.mjs';
import { readConfig, validEmail } from './preview-config.mjs';
import { DeliveryError, addLeadNote, syncPipedriveLead } from './pipedrive.mjs';
import { leadAlert, manualFollowUpAlert, postSlack } from './slack.mjs';

export const REPORT_TTL_MS = 24 * 60 * 60 * 1000;
export const CONSENT_TEXT = 'Please email me a private link to this report. Spotlight will keep the report for 24 hours, store my contact details, and may follow up about the results. My files never leave this computer.';
const MAX_BODY_BYTES = 300 * 1024;
const MAX_DELIVERY_ATTEMPTS = 8;
const MAX_NOTE_ATTEMPTS = 3;
const MAX_MANUAL_ALERT_ATTEMPTS = 5;
const RESERVATION_MS = 10 * 60 * 1000;
const VERIFY_DELIVERY_BUDGET_MS = 20_000;
const HOUR = 60 * 60 * 1000;
// Checked before anything is counted, then counted most-shared first.
const QUOTAS = [
  { kind: 'site', limit: 300, windowMs: 24 * HOUR },
  { kind: 'domain', limit: 10, windowMs: HOUR },
  { kind: 'ip', limit: 20, windowMs: HOUR },
  { kind: 'email', limit: 3, windowMs: HOUR },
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

/** One mailbox per address for rate limits: no +tags, and Gmail ignores dots. */
export function mailboxKey(email) {
  const [local, domain] = email.toLowerCase().split('@');
  const base = local.split('+')[0];
  if (domain === 'gmail.com' || domain === 'googlemail.com') return `${base.replaceAll('.', '')}@gmail.com`;
  return `${base}@${domain}`;
}

/** One network per client for rate limits: IPv4 address, or the IPv6 /64 prefix. */
export function networkKey(ip) {
  const value = String(ip || '').trim().toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return mapped[1];
  if (!value.includes(':')) return value || 'unknown';
  const [head, tail = ''] = value.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = value.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function contactField(value, max, { required = true } = {}) {
  if (value === undefined || value === null || value === '') return required ? null : '';
  if (typeof value !== 'string') return null;
  const text = cleanText(value, max + 1);
  if ((required && !text) || text.length > max) return null;
  // Contact fields are names, not a place for links, addresses or phone numbers.
  if (/[<>@]|:\/\/|\bwww\.|\[(?:link|email) removed\]/i.test(text) || (text.match(/\d/g) || []).length >= 7) return null;
  return text;
}

function backoffMs(attempts) {
  return Math.min(HOUR, 60 * 1000 * 2 ** Math.max(0, attempts - 1));
}

function freshDelivery() {
  return {
    pipedrive: { status: 'pending', attempts: 0, person_id: null, lead_id: null, note_added: false, note_attempts: 0, error: null },
    slack: { status: 'pending', attempts: 0, error: null },
    manual_alert_sent: false,
    manual_alert_attempts: 0,
    next_attempt_at: null,
  };
}

const recordMetadata = record => ({ expires_at: record.expires_at, next_attempt_at: record.delivery?.next_attempt_at ?? null, verified: Boolean(record.verified_at) });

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
  const canDeliver = () => config.enabled && config.problems.length === 0;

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
    if (!siteName) return false;
    const suffix = `--${siteName}.netlify.app`;
    return url.hostname === `${siteName}.netlify.app` || (url.hostname.endsWith(suffix) && /^[a-z0-9-]+$/.test(url.hostname.slice(0, -suffix.length)));
  }

  async function limitHit(ip, email) {
    const time = now();
    const subjects = { site: 'all', domain: email.split('@')[1], ip: networkKey(ip), email: mailboxKey(email) };
    const counters = QUOTAS.map(quota => {
      const window = Math.floor(time / quota.windowMs) * quota.windowMs;
      return { quota, window, key: `quota/${quota.kind}/${sha256(`${quota.kind}:${subjects[quota.kind]}`).slice(0, 32)}/${window}` };
    });
    for (const counter of counters) {
      const entry = await store.getWithMetadata(counter.key, { type: 'json' });
      if ((Number(entry?.data?.count) || 0) >= counter.quota.limit) return counter.quota.kind;
    }
    // Count with compare-and-swap so simultaneous requests cannot overwrite each other's counts.
    for (const counter of counters) {
      let counted = false;
      for (let attempt = 0; attempt < 6 && !counted; attempt += 1) {
        const entry = await store.getWithMetadata(counter.key, { type: 'json' });
        const count = Number(entry?.data?.count) || 0;
        if (count >= counter.quota.limit) return counter.quota.kind;
        const value = { count: count + 1, expires: counter.window + counter.quota.windowMs };
        const result = await store.setJSON(counter.key, value, entry ? { onlyIfMatch: entry.etag } : { onlyIfNew: true });
        counted = result?.modified !== false;
      }
      if (!counted) return counter.quota.kind;
    }
    return null;
  }

  /** Deliver what is still due, within `deadline`. Mutates record.delivery; never throws. */
  async function deliver(record, deadline) {
    const delivery = record.delivery;
    const timeout = () => {
      const left = deadline - now();
      if (left < 1_500) throw new DeliveryError('deadline');
      return Math.min(8_000, left - 500);
    };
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
    const pipedrive = delivery.pipedrive;
    if (pipedrive.status === 'pending' || pipedrive.status === 'failed') {
      pipedrive.attempts += 1;
      try {
        await syncPipedriveLead(config.pipedrive, lead, {
          fetchImpl, timeout, personId: pipedrive.person_id, leadId: pipedrive.lead_id,
          onPerson: id => { pipedrive.person_id = id; },
          onLead: id => { pipedrive.lead_id = id; },
        });
        Object.assign(pipedrive, { status: 'done', error: null });
      } catch (error) {
        Object.assign(pipedrive, { status: pipedrive.attempts >= MAX_DELIVERY_ATTEMPTS ? 'gave_up' : 'failed', error: error.code || 'pipedrive_failed' });
        log('preview_pipedrive_failed', { reference: record.reference, code: pipedrive.error, attempt: pipedrive.attempts });
      }
    }
    if (pipedrive.status === 'done' && !pipedrive.note_added && pipedrive.note_attempts < MAX_NOTE_ATTEMPTS) {
      pipedrive.note_attempts += 1;
      const route = lead.audience === 'msp' ? `MSP, for a client${lead.client_label ? `: ${lead.client_label}` : ''}` : 'Their own company';
      try {
        await addLeadNote(config.pipedrive, pipedrive.lead_id, `Website assessment preview. Route: ${route}. Files: ${lead.files}. Findings: ${lead.findings}. Reference: ${lead.reference}. The visitor confirmed their email by opening the report link.`, { fetchImpl, timeout });
        pipedrive.note_added = true;
      } catch (error) {
        log('preview_pipedrive_note_failed', { reference: record.reference, code: error.code || 'note_failed' });
      }
    }
    const slack = delivery.slack;
    if (slack.status === 'pending' || slack.status === 'failed') {
      slack.attempts += 1;
      try {
        await postSlack(config.slack, leadAlert(lead, { pipedrive: pipedrive.status }), { fetchImpl, timeout });
        Object.assign(slack, { status: 'done', error: null });
        // An alert sent after Pipedrive gave up already asks the team to add the lead by hand.
        if (pipedrive.status === 'gave_up') delivery.manual_alert_sent = true;
      } catch (error) {
        Object.assign(slack, { status: slack.attempts >= MAX_DELIVERY_ATTEMPTS ? 'gave_up' : 'failed', error: error.code || 'slack_failed' });
        log('preview_slack_failed', { reference: record.reference, code: slack.error, attempt: slack.attempts });
      }
    } else if (slack.status === 'done' && pipedrive.status === 'gave_up' && !delivery.manual_alert_sent && delivery.manual_alert_attempts < MAX_MANUAL_ALERT_ATTEMPTS) {
      delivery.manual_alert_attempts += 1;
      try {
        await postSlack(config.slack, manualFollowUpAlert(lead), { fetchImpl, timeout });
        delivery.manual_alert_sent = true;
      } catch (error) {
        log('preview_slack_failed', { reference: record.reference, code: error.code || 'slack_failed' });
      }
    }
    const pending = pipedrive.status === 'failed' || slack.status === 'failed' ||
      (pipedrive.status === 'done' && !pipedrive.note_added && pipedrive.note_attempts < MAX_NOTE_ATTEMPTS) ||
      (pipedrive.status === 'gave_up' && slack.status === 'done' && !delivery.manual_alert_sent && delivery.manual_alert_attempts < MAX_MANUAL_ALERT_ATTEMPTS);
    delivery.next_attempt_at = pending ? now() + backoffMs(Math.max(pipedrive.attempts, slack.attempts)) : null;
    if (pipedrive.status === 'done' && slack.status === 'done') log('preview_lead_delivered', { reference: record.reference });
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
    const limited = await limitHit(ip, contact.email);
    if (limited) {
      log('preview_rate_limited', { quota: limited });
      return reply(429, { error: 'rate_limited', scope: limited });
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
      delivery: freshDelivery(),
    };
    await store.setJSON(reportKey(id), record, { metadata: recordMetadata(record) });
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
          'The link works for 24 hours. Opening the report confirms this email address, and our team may follow up about the results.',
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
      // Claim the first open and reserve a retry slot in the same write, so a delivery cut short
      // by a timeout or crash is picked up by maintenance instead of being lost.
      const claimed = structuredClone(entry.data);
      claimed.verified_at = new Date(now()).toISOString();
      claimed.delivery.next_attempt_at = now() + RESERVATION_MS;
      const claim = await store.setJSON(key, claimed, { metadata: recordMetadata(claimed), onlyIfMatch: entry.etag });
      if (claim?.modified !== false) {
        log('preview_email_confirmed', { reference: claimed.reference });
        if (canDeliver()) {
          await deliver(claimed, now() + VERIFY_DELIVERY_BUDGET_MS);
          const saved = await store.setJSON(key, claimed, { metadata: recordMetadata(claimed), ...(claim?.etag ? { onlyIfMatch: claim.etag } : {}) });
          if (saved?.modified === false) log('preview_save_conflict', { reference: claimed.reference });
        } else {
          log(config.enabled ? 'preview_config_incomplete' : 'preview_delivery_paused', { reference: claimed.reference, missing: config.problems });
        }
        entry = { data: claimed };
      } else {
        entry = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
        if (!entry?.data) return reply(404, { error: 'not_found' });
      }
    }
    return reply(200, { status: 'verified', report: entry.data.report, expires_at: entry.data.expires_at });
  }

  async function maintain({ budgetMs = 20_000 } = {}) {
    const started = now();
    const deadline = started + budgetMs;
    const summary = { deleted: 0, retried: 0, quotas_deleted: 0, skipped: 0 };
    const { blobs = [] } = await store.list({ prefix: 'report/' });
    // Start somewhere different each run so a long list cannot starve its tail.
    const offset = blobs.length ? Math.floor(started / (10 * 60 * 1000)) % blobs.length : 0;
    const ordered = [...blobs.slice(offset), ...blobs.slice(0, offset)];
    for (const { key } of ordered) {
      if (deadline - now() < 3_000) {
        summary.skipped += 1;
        continue;
      }
      const meta = await store.getMetadata(key, { consistency: 'strong' });
      if (!meta) continue;
      const expiresAt = Date.parse(meta.metadata?.expires_at);
      const nextAttempt = meta.metadata?.next_attempt_at;
      const expired = Number.isFinite(expiresAt) && expiresAt <= now();
      const due = typeof nextAttempt === 'number' && nextAttempt <= now();
      if (!expired && !due && Number.isFinite(expiresAt)) continue;
      const entry = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
      const record = entry?.data;
      if (!record) continue;
      if (Date.parse(record.expires_at) <= now()) {
        const undelivered = record.verified_at && record.delivery?.pipedrive?.status !== 'done' && !record.delivery?.manual_alert_sent;
        if (undelivered && canDeliver()) {
          // Last chance before the 24-hour deletion: ask the team to add the lead by hand.
          try {
            await postSlack(config.slack, manualFollowUpAlert({ ...record.contact, reference: record.reference }), { fetchImpl, timeout: Math.min(8_000, deadline - now()) });
          } catch (error) {
            log('preview_slack_failed', { reference: record.reference, code: error.code || 'slack_failed' });
          }
        }
        await store.delete(key);
        summary.deleted += 1;
        if (undelivered) log('preview_lead_expired_undelivered', { reference: record.reference });
        continue;
      }
      if (!record.verified_at || !record.delivery?.next_attempt_at || record.delivery.next_attempt_at > now() || !canDeliver()) continue;
      // Claim before delivering, so two overlapping runs cannot both deliver the same record.
      record.delivery.next_attempt_at = now() + RESERVATION_MS;
      const claim = await store.setJSON(key, record, { metadata: recordMetadata(record), onlyIfMatch: entry.etag });
      if (claim?.modified === false) continue;
      await deliver(record, Math.min(deadline, now() + 15_000));
      await store.setJSON(key, record, { metadata: recordMetadata(record), ...(claim?.etag ? { onlyIfMatch: claim.etag } : {}) });
      summary.retried += 1;
    }
    const quotas = await store.list({ prefix: 'quota/' });
    for (const { key } of quotas.blobs || []) {
      const window = Number(key.split('/').at(-1));
      const length = QUOTAS.find(quota => key.startsWith(`quota/${quota.kind}/`))?.windowMs || 0;
      if (!Number.isFinite(window) || window + length < now() - HOUR) {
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
    async getMetadata(key) {
      const entry = entries.get(key);
      return entry ? { etag: entry.etag, metadata: { ...entry.metadata } } : null;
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
