// Pipedrive: find or create the person, then find or create one lead per preview.
// Mirrors sentinel.public_preview.lead_delivery.sync_pipedrive.

export class DeliveryError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** `timeout` is a number of milliseconds or a function returning one (it may throw to stop). */
export const timeoutOf = timeout => (typeof timeout === 'function' ? timeout() : timeout ?? 8_000);

async function call(settings, fetchImpl, timeout, method, path, { params, json } = {}) {
  const url = new URL(path, `https://${settings.domain}.pipedrive.com`);
  for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, String(value));
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: { 'x-api-token': settings.token, accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutOf(timeout)),
    });
  } catch (error) {
    throw error instanceof DeliveryError ? error : new DeliveryError('pipedrive_unreachable');
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON bodies are treated as a failure below.
  }
  if (!response.ok || !payload || payload.success !== true) throw new DeliveryError(`pipedrive_${response.status}`);
  return payload.data;
}

const items = data => (data && Array.isArray(data.items) ? data.items.map(found => found?.item).filter(item => item && typeof item === 'object') : null);

export function leadTitle(reference, company) {
  return `Website preview ${reference} · ${company.slice(0, 100)}`;
}

/**
 * Returns { personId, leadId }; safe to call again after a partial failure.
 * `onPerson` and `onLead` are told each id as soon as it is known, so a retry can skip that step.
 */
export async function syncPipedriveLead(settings, lead, { fetchImpl = fetch, personId = null, leadId = null, onPerson = () => {}, onLead = () => {}, timeout } = {}) {
  let person = personId;
  if (!person) {
    const found = items(await call(settings, fetchImpl, timeout, 'GET', '/api/v2/persons/search', { params: { term: lead.email, fields: 'email', exact_match: 'true', limit: 10 } }));
    if (!found) throw new DeliveryError('pipedrive_unexpected');
    for (const item of found) {
      const emails = Array.isArray(item.emails) ? item.emails : [];
      const match = emails.some(entry => (typeof entry === 'string' ? entry : entry?.value)?.toLowerCase?.() === lead.email.toLowerCase());
      if (match && Number.isInteger(item.id)) {
        person = item.id;
        break;
      }
    }
  }
  if (!person) {
    const created = await call(settings, fetchImpl, timeout, 'POST', '/api/v2/persons', { json: { name: lead.name, emails: [{ value: lead.email, primary: true }] } });
    if (!created || !Number.isInteger(created.id)) throw new DeliveryError('pipedrive_unexpected');
    person = created.id;
  }
  onPerson(person);
  const title = leadTitle(lead.reference, lead.company);
  let leadRef = leadId;
  if (!leadRef) {
    const found = items(await call(settings, fetchImpl, timeout, 'GET', '/api/v2/leads/search', { params: { term: title, fields: 'title', exact_match: 'true', person_id: person, limit: 10 } }));
    if (!found) throw new DeliveryError('pipedrive_unexpected');
    leadRef = found.find(item => item.title === title && item.id)?.id ?? null;
  }
  if (!leadRef) {
    const created = await call(settings, fetchImpl, timeout, 'POST', '/api/v1/leads', { json: { title, person_id: person, origin_id: lead.reference } });
    if (!created || !created.id) throw new DeliveryError('pipedrive_unexpected');
    leadRef = created.id;
  }
  onLead(String(leadRef));
  return { personId: person, leadId: String(leadRef) };
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

/** A short context note on the lead: counts and route only, never findings. Notes are HTML. */
export async function addLeadNote(settings, leadId, content, { fetchImpl = fetch, timeout } = {}) {
  await call(settings, fetchImpl, timeout, 'POST', '/api/v1/notes', { json: { lead_id: leadId, content: escapeHtml(content) } });
}
