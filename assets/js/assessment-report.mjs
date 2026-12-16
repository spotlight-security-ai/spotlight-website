import { API, tokenFromHash, validateResponse } from './assessment-preview-core.mjs';
import { fetchJson, focusRenderedResult, renderPreview } from './assessment-preview.mjs';

const status = document.getElementById('report-status');
const target = document.getElementById('verified-report');
const openPanel = document.getElementById('report-open');
const openButton = document.getElementById('report-open-button');
const TOKEN_KEY = 'spotlight-preview-report-token';
const OPENED_KEY = 'spotlight-preview-report-opened';

const storage = {
  get: key => { try { return window.sessionStorage.getItem(key) || ''; } catch { return ''; } },
  set: (key, value) => { try { window.sessionStorage.setItem(key, value); } catch { /* storage may be blocked */ } },
  clear: () => { try { window.sessionStorage.removeItem(TOKEN_KEY); window.sessionStorage.removeItem(OPENED_KEY); } catch { /* ignore */ } },
};

// Take the token out of the address bar at once (history, screenshots, shared tabs), but keep it
// for this tab so a reload can still open the report.
const linkHadToken = new URLSearchParams(window.location.hash.replace(/^#/, '')).has('token');
let token = tokenFromHash(window.location.hash);
if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
if (token) {
  if (storage.get(TOKEN_KEY) !== token) storage.clear();
  storage.set(TOKEN_KEY, token);
} else if (linkHadToken) {
  storage.clear();
} else {
  token = tokenFromHash(`#token=${storage.get(TOKEN_KEY)}`);
}
// Only a new, well-formed link pasted into this tab reloads it (not in-page links such as "Skip to main content").
window.addEventListener('hashchange', () => {
  if (tokenFromHash(window.location.hash)) window.location.reload();
});

function fail(text) {
  target.setAttribute('aria-busy', 'false');
  status.dataset.tone = 'error';
  status.textContent = text;
  status.setAttribute('tabindex', '-1');
  status.focus();
}

async function loadReport() {
  openPanel.hidden = true;
  status.dataset.tone = 'info';
  status.textContent = 'Opening your report…';
  try {
    const response = await fetchJson(API.verify, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
    }, 'verify');
    if (response?.status !== 'verified') throw new Error('This report could not be opened. Start a new preview.');
    renderPreview(validateResponse(response.report, 'preview'), target, { headingLevel: 2 });
    storage.set(OPENED_KEY, '1');
    const expires = Date.parse(response.expires_at);
    target.setAttribute('aria-busy', 'false');
    status.textContent = Number.isFinite(expires)
      ? `Email confirmed. This copy is deleted after ${new Date(expires).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`
      : 'Email confirmed.';
    focusRenderedResult(target);
  } catch (error) {
    if (error instanceof Error && /invalid or has expired/.test(error.message)) storage.clear();
    fail(error instanceof Error ? error.message : 'This report could not be opened. Start a new preview.');
  }
}

if (window.SPOTLIGHT_PREVIEW_ENABLED !== true) {
  fail('The preview report is not available right now.');
} else if (!token) {
  fail(linkHadToken
    ? 'This report link is incomplete. Copy the whole link from the email, or start a new preview.'
    : 'Open the link from your email, or start a new preview.');
} else if (storage.get(OPENED_KEY) === '1') {
  void loadReport();
} else {
  // Wait for a person: email security scanners that open links should not confirm the address.
  target.setAttribute('aria-busy', 'false');
  status.textContent = 'Your report is ready to open.';
  openPanel.hidden = false;
  openButton.addEventListener('click', () => void loadReport(), { once: true });
}
