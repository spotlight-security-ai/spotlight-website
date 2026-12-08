import { API, tokenFromHash, validateResponse } from './assessment-preview-core.mjs';
import { fetchJson, focusRenderedResult, renderPreview } from './assessment-preview.mjs';

const status = document.getElementById('report-status');
const target = document.getElementById('verified-report');
const contactTarget = document.getElementById('report-contact');
const STORAGE_KEY = 'spotlight-preview-report-token';

// Take the token out of the address bar at once (history, screenshots, shared tabs), but keep
// it for this tab so a reload after a network error can still open the report.
let token = tokenFromHash(window.location.hash);
if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
// A different link pasted into this open tab only changes the fragment; load it properly.
window.addEventListener('hashchange', () => window.location.reload());
try {
  if (token) window.sessionStorage.setItem(STORAGE_KEY, token);
  else token = tokenFromHash(`#token=${window.sessionStorage.getItem(STORAGE_KEY) || ''}`);
} catch {
  // Storage can be unavailable (private modes); the token from the link is still used.
}

function fail(text) {
  target.setAttribute('aria-busy', 'false');
  status.dataset.tone = 'error';
  status.textContent = text;
  status.setAttribute('tabindex', '-1');
  status.focus();
}

async function loadReport() {
  if (window.SPOTLIGHT_PREVIEW_ENABLED !== true) return fail('The preview report is not available right now.');
  if (!token) return fail('Open the link from your email, or start a new preview.');
  try {
    const response = await fetchJson(API.verify, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    }, 'verify');
    if (response?.status !== 'verified') throw new Error('This report could not be opened. Start a new preview.');
    renderPreview(validateResponse(response.report, 'preview'), target, { headingLevel: 2 });
    const contact = response.contact;
    if (contact && typeof contact === 'object') {
      const parts = [contact.name, contact.company, contact.client_label].filter(value => typeof value === 'string' && value.trim());
      if (parts.length) {
        contactTarget.textContent = `Prepared for ${parts.join(' · ')}`;
        contactTarget.hidden = false;
      }
    }
    const expires = Date.parse(response.expires_at);
    target.setAttribute('aria-busy', 'false');
    status.dataset.tone = 'info';
    status.textContent = Number.isFinite(expires)
      ? `Email confirmed. This copy is deleted after ${new Date(expires).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`
      : 'Email confirmed.';
    focusRenderedResult(target);
  } catch (error) {
    if (error instanceof Error && /invalid or has expired/.test(error.message)) {
      try { window.sessionStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
    }
    fail(error instanceof Error ? error.message : 'This report could not be opened. Start a new preview.');
  }
}

void loadReport();
