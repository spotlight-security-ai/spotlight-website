// Pure helpers for the assessment preview pages (tested in Node).

export { ALLOWED_SUFFIXES, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from './preview-engine.mjs';
import { ALLOWED_SUFFIXES, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from './preview-engine.mjs';
import { EARLIEST_OBSERVED_AT } from './preview-report-schema.mjs';

// Same-origin Netlify functions; the page's CSP allows connect-src 'self' only.
export const API = Object.freeze({
  status: '/api/preview/status',
  request: '/api/preview/request',
  verify: '/api/preview/verify',
});

export const SAMPLE_FILES = Object.freeze([
  'assets/samples/spotlight-sample-cisco-ios.txt',
  'assets/samples/spotlight-sample-fortios.conf',
]);

export function validateFiles(input) {
  const files = Array.from(input || []);
  if (files.length < 1 || files.length > MAX_FILES) throw new Error(`Choose 1 to ${MAX_FILES} files.`);
  let total = 0;
  for (const file of files) {
    const name = String(file.name || '');
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? name.slice(dot).toLowerCase() : '';
    if (!name || name.length > 180 || !ALLOWED_SUFFIXES.has(extension)) throw new Error(`${name || 'A file'} is not a supported text export.`);
    if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_FILE_BYTES) throw new Error(`${name} must be between 1 byte and 5 MiB.`);
    total += file.size;
  }
  if (total > MAX_TOTAL_BYTES) throw new Error('The files exceed the combined 20 MiB limit.');
  return files;
}

export function observedAtIso(localValue, nowMs = Date.now()) {
  if (!localValue) return '';
  const parsed = new Date(localValue);
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() > nowMs + 5 * 60 * 1000 || parsed.getTime() < EARLIEST_OBSERVED_AT) {
    throw new Error('Enter a collection time between January 1, 2000 and now, or leave it blank.');
  }
  return parsed.toISOString();
}

export function validateResponse(payload, kind) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.schema_version !== 1) {
    throw new Error('The preview returned an unsupported response.');
  }
  if (typeof payload.summary !== 'string') throw new Error('The preview response is missing its summary.');
  if (kind === 'lookup' && !Array.isArray(payload.devices)) throw new Error('The device lookup response is incomplete.');
  if (kind === 'preview' && (!Array.isArray(payload.files) || !Array.isArray(payload.findings))) {
    throw new Error('The configuration preview response is incomplete.');
  }
  return payload;
}

const EMAIL = /^[^\s@<>()",;:]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function buildLeadPayload({ report, name, email, company, path, clientLabel = '', consent }) {
  const trimmedName = String(name || '').trim();
  const trimmedEmail = String(email || '').trim();
  const trimmedCompany = String(company || '').trim();
  const trimmedClient = String(clientLabel || '').trim();
  if (!report || typeof report !== 'object' || report.schema_version !== 1) {
    throw new Error('Run a configuration preview before requesting an email report.');
  }
  if (!trimmedName || trimmedName.length > 100 || !trimmedCompany || trimmedCompany.length > 120 ||
      !EMAIL.test(trimmedEmail) || trimmedEmail.length > 254) {
    throw new Error('Enter your name, organization, and a valid work email.');
  }
  if (/[<>]|:\/\//.test(`${trimmedName} ${trimmedCompany} ${trimmedClient}`)) {
    throw new Error('Remove links and angle brackets from your name, organization, and client label.');
  }
  if (!consent) throw new Error('Consent is required to email this report.');
  if (trimmedClient.length > 100) throw new Error('Use a client label of 100 characters or fewer.');
  const audience = path === 'partner' ? 'msp' : 'company';
  return {
    name: trimmedName, email: trimmedEmail, company: trimmedCompany, audience, consent: true,
    ...(audience === 'msp' && trimmedClient ? { client_label: trimmedClient } : {}),
    report,
  };
}

export function verificationMessage(status) {
  if (status === 'verification_sent') {
    return 'Check your inbox. The email comes from sales@spotlightsecurity.ai; open its link within 24 hours to view the full report.';
  }
  throw new Error('The email request status could not be confirmed. Check your inbox before trying again.');
}

/** Map a failed API response to a message for the visitor. */
export function apiErrorMessage(purpose, status, body = {}) {
  if (purpose === 'verify') {
    if (status === 404) return 'This report link is invalid or has expired. Start a new preview to request another.';
    return 'The report could not be opened right now. Please try the link again in a few minutes.';
  }
  if (status === 429) {
    return {
      email: 'This email address has asked for several reports in the last hour. Please try again in an hour.',
      ip: 'Too many report requests from your network. Please try again in an hour.',
      domain: 'Too many report requests for this email domain right now. Please try again in an hour.',
      site: 'We have sent the most report links we can for today. Please try again tomorrow, or email sales@spotlightsecurity.ai.',
    }[body.scope] || 'Too many report requests right now. Please try again later.';
  }
  if (status === 400 && body.error === 'invalid_contact') return 'Check your name, work email, organization, and consent, then try again.';
  if (status === 400 || status === 413) return 'This report could not be sent. Run the preview again, then request the email.';
  if (status === 403) return 'Email reports can only be requested from spotlightsecurity.ai.';
  return 'Email delivery is unavailable right now. Your on-page results remain available.';
}

export function tokenFromHash(hash) {
  const token = new URLSearchParams(String(hash || '').replace(/^#/, '')).get('token') || '';
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : '';
}
