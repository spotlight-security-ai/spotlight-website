import {
  API, SAMPLE_FILES, apiErrorMessage, buildLeadPayload, observedAtIso, validateFiles, validateResponse, verificationMessage,
} from './assessment-preview-core.mjs';
import { deviceLookup } from './preview-catalog.mjs';
import { analyzeFiles, readFiles } from './preview-engine.mjs';
import { CHECK_LABELS, FORMAT_LABELS, STATUS_LABELS } from './preview-report-schema.mjs';

const byId = id => document.getElementById(id);
const text = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const list = value => Array.isArray(value) ? value : [];
const node = (tag, className = '', content = '') => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== '') element.textContent = text(content);
  return element;
};
const add = (parent, tag, className, content) => parent.appendChild(node(tag, className, content));
const label = value => STATUS_LABELS[text(value).toLowerCase()] || text(value).replaceAll('_', ' ');
const previewEnabled = window.SPOTLIGHT_PREVIEW_ENABLED === true;
const headingTag = level => `h${Math.min(6, Math.max(2, Number(level) || 4))}`;
const PREVIEW_UNAVAILABLE = 'The preview is not available right now. You can still request a tailored assessment.';

function statusBadge(value) {
  const key = text(value).toLowerCase();
  const badge = node('span', 'preview-status', label(key) || 'Not verified');
  badge.dataset.status = key;
  return badge;
}

function message(id, content, tone = 'info') {
  const element = byId(id);
  element.hidden = !content;
  element.dataset.tone = tone;
  element.textContent = content;
}

function resultGroup(parent, title, headingLevel = 5) {
  const group = node('div', 'preview-result-group');
  add(group, headingTag(headingLevel), 'preview-result-group-title', title);
  parent.appendChild(group);
  return group;
}

function card(parent, title, status, body, headingLevel = 6) {
  const element = node('article', 'preview-result-item');
  element.appendChild(statusBadge(status));
  add(element, headingTag(headingLevel), 'preview-result-item-title', title);
  if (body) add(element, 'p', '', body);
  parent.appendChild(element);
  return element;
}

function plainList(parent, heading, values, headingLevel = 5) {
  if (!list(values).length) return;
  const group = resultGroup(parent, heading, headingLevel);
  const ul = node('ul');
  for (const value of values) {
    const item = typeof value === 'object' && value !== null
      ? [value.title || value.name || value.label, value.detail || value.reason || value.action].map(text).filter(Boolean).join(': ')
      : value;
    if (text(item)) add(ul, 'li', '', item);
  }
  group.appendChild(ul);
}

function renderRoutes(parent, routes, headingLevel = 5) {
  if (!list(routes).length) return;
  const group = resultGroup(parent, 'What the evidence says about collection', headingLevel);
  for (const route of routes) {
    const itemLevel = Math.min(headingLevel + 1, 6);
    const entry = card(group, text(route.label || route.mode).replaceAll('_', ' ') || 'Collection route', route.status, text(route.reason), itemLevel);
    plainList(entry, 'Evidence', route.evidence, Math.min(itemLevel + 1, 6));
  }
}

function resetFormA11y(form) {
  form.removeAttribute('aria-busy');
  for (const field of form.querySelectorAll('[aria-invalid="true"]')) {
    field.removeAttribute('aria-invalid');
    field.removeAttribute('aria-describedby');
  }
}

function setFormBusy(form, busy) {
  form.setAttribute('aria-busy', String(busy));
}

function focusFormError(form, messageId, preferredField = null) {
  const field = form.querySelector(':invalid') || preferredField;
  if (!field) return;
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', messageId);
  field.focus();
}

export function focusRenderedResult(target) {
  const focusTarget = target.querySelector('.preview-results-title') || target;
  focusTarget.setAttribute('tabindex', '-1');
  focusTarget.focus();
}

function renderLookup(payload) {
  const target = byId('lookup-results');
  target.replaceChildren();
  target.hidden = false;
  target.appendChild(statusBadge(payload.status));
  add(target, 'h4', 'preview-results-title', 'Device lookup');
  add(target, 'p', '', payload.summary);
  for (const device of payload.devices.slice(0, 20)) {
    const name = [device.make, device.model].map(text).filter(Boolean).join(' ') || 'Device record';
    const basis = device.match_basis === 'vendor_family'
      ? 'Evidence covers a vendor or export family. This exact model is not hardware qualified.'
      : 'The entered make and model have not been verified in the public catalog.';
    const item = card(target, name, payload.status, basis, 5);
    renderRoutes(item, device.routes, 6);
    if (list(device.capabilities).length) {
      const group = resultGroup(item, 'Recorded capabilities', 6);
      for (const capability of device.capabilities.slice(0, 20)) card(group, text(capability.name) || 'Capability', capability.status, text(capability.reason), 6);
    }
  }
  plainList(target, 'What still needs verification', payload.limitations);
  if (!payload.devices.length) add(target, 'p', 'preview-result-caveat', 'No verified make and model match was returned. This does not mean the device is unsupported.');
}

export function renderPreview(payload, target = byId('preview-results'), options = {}) {
  const titleLevel = Math.min(4, Math.max(2, Number(options.headingLevel) || 4));
  const groupLevel = Math.min(titleLevel + 1, 6);
  const itemLevel = Math.min(groupLevel + 1, 6);
  target.replaceChildren();
  target.hidden = false;
  target.appendChild(statusBadge(payload.status));
  add(target, headingTag(titleLevel), 'preview-results-title', 'Your configuration preview');
  add(target, 'p', '', payload.summary);
  if (list(payload.files).length) {
    const group = resultGroup(target, 'Files reviewed', groupLevel);
    for (const file of payload.files.slice(0, 5)) {
      const format = FORMAT_LABELS[file.format] || (file.status === 'partial' || file.format === 'unknown' ? '' : file.format);
      card(group, text(file.name) || 'File', file.status, [format, file.reason].map(text).filter(Boolean).join(' · '), itemLevel);
    }
  }
  if (list(payload.findings).length) {
    const group = resultGroup(target, 'Prioritized findings', groupLevel);
    const order = { critical: 0, high: 1, medium: 2, low: 3 };
    const findings = [...payload.findings].sort((left, right) => (order[left.severity] ?? 4) - (order[right.severity] ?? 4));
    for (const finding of findings.slice(0, 50)) {
      const entry = card(group, text(finding.title) || 'Finding', finding.severity, text(finding.description), itemLevel);
      if (finding.evidence) add(entry, 'p', '', `Evidence: ${text(finding.evidence)}`);
      if (finding.recommendation) add(entry, 'p', '', `Next action: ${text(finding.recommendation)}`);
      const age = { current: 'Collected in the last 30 days', stale: 'Collected over 30 days ago', undated: 'Collection time not given' }[finding.evidence_status] || '';
      add(entry, 'p', 'preview-result-meta', [
        finding.file_name ? `Source: ${text(finding.file_name)}` : '',
        finding.source_status === 'imported_assertion' ? 'Imported assertion' : '',
        age,
      ].filter(Boolean).join(' · '));
    }
  } else {
    add(target, 'p', 'preview-result-caveat', 'No findings were produced by the completed checks. Unassessed areas remain unknown.');
  }
  if (list(payload.devices).length) {
    const group = resultGroup(target, 'Observed devices', groupLevel);
    for (const device of payload.devices.slice(0, 30)) {
      const title = [[device.make, device.model].map(text).filter(Boolean).join(' '), text(device.name)].filter(Boolean).join(' · ') || 'Observed device';
      const body = [device.version ? `Version ${text(device.version)}` : 'Version not in the file', device.source ? `From ${text(device.source)}` : ''].filter(Boolean).join(' · ');
      card(group, title, device.identity_confidence === 'reported' ? 'reported' : 'partial_identity', body, itemLevel);
    }
  }
  if (list(payload.coverage).length) {
    const group = resultGroup(target, 'Checks and coverage', groupLevel);
    for (const check of payload.coverage.slice(0, 60)) card(group, CHECK_LABELS[check.check] || text(check.check).replaceAll('_', ' ') || 'Check', check.status, text(check.reason), itemLevel);
  }
  if (list(payload.advisories).length) {
    const group = resultGroup(target, 'Advisories named in your files', groupLevel);
    for (const advisory of payload.advisories.slice(0, 40)) {
      card(group, text(advisory.id) || 'Advisory', advisory.status, [advisory.basis, advisory.source ? `Source: ${advisory.source}` : ''].map(text).filter(Boolean).join(' · '), itemLevel);
    }
  }
  plainList(target, 'Recommended next steps', payload.recommendations, groupLevel);
  plainList(target, 'Limits of this preview', payload.limitations, groupLevel);
}

const ANALYSIS_TIMEOUT_MS = 30_000;

/** Run the engine in a worker with a time limit; fall back to the page if workers are unavailable. */
function analyzeInWorker(files, options) {
  let worker;
  try {
    worker = new Worker(new URL('./preview-worker.mjs', import.meta.url), { type: 'module' });
  } catch {
    return Promise.resolve().then(() => analyzeFiles(files, options));
  }
  return new Promise((resolve, reject) => {
    let started = false;
    const finish = () => {
      window.clearTimeout(timer);
      worker.terminate();
    };
    const timer = window.setTimeout(() => {
      finish();
      reject(new Error('These files took too long to check. Try fewer or smaller files.'));
    }, ANALYSIS_TIMEOUT_MS);
    worker.addEventListener('message', event => {
      started = true;
      finish();
      if (event.data?.ok) resolve(event.data.result);
      else reject(new Error(event.data?.message || 'The files could not be checked.'));
    });
    worker.addEventListener('error', event => {
      event.preventDefault();
      finish();
      if (started) reject(new Error('The files could not be checked.'));
      else Promise.resolve().then(() => analyzeFiles(files, options)).then(resolve, reject);
    });
    // Copied, not transferred, so the page can still fall back if the worker cannot start.
    worker.postMessage({ files, options });
  });
}

export async function fetchJson(url, options = {}, purpose = 'lead') {
  let response;
  try {
    // Same-origin only. Netlify's deploy-preview login uses a cookie, so 'omit' would block testing.
    response = await fetch(url, { ...options, credentials: 'same-origin', signal: AbortSignal.timeout(45_000) });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('The request timed out. Please try again.');
    throw new Error('Spotlight could not be reached. Check your connection and try again.');
  }
  let body = {};
  try {
    body = await response.json();
  } catch {
    // Non-JSON responses fall through to the status-based message.
  }
  if (!response.ok) throw new Error(apiErrorMessage(purpose, response.status, body));
  return body;
}

const lookupForm = byId('lookup-form');
if (lookupForm) {
  const previewForm = byId('preview-form');
  const emailForm = byId('report-email-form');
  const fileInput = byId('config-files');
  const sampleButton = byId('sample-run');
  let currentReport = null;
  // Whether the email form can be offered; resolved once per page load.
  const emailAvailable = previewEnabled
    ? fetchJson(API.status, {}, 'status').then(status => status?.email === true, () => false)
    : Promise.resolve(false);

  if (previewEnabled) {
    for (const button of document.querySelectorAll('[data-preview-submit]')) button.disabled = false;
  } else {
    for (const form of document.querySelectorAll('.preview-panel form')) {
      form.setAttribute('aria-disabled', 'true');
      for (const control of form.querySelectorAll('input, select, textarea, button')) control.disabled = true;
    }
    message('lookup-message', PREVIEW_UNAVAILABLE);
    message('preview-message', PREVIEW_UNAVAILABLE);
  }

  const hideDelivery = () => {
    currentReport = null;
    byId('report-delivery').hidden = true;
  };

  async function showReport(report, notices) {
    renderPreview(validateResponse(report, 'preview'));
    currentReport = report;
    const secretFiles = [...new Set(notices.filter(notice => notice.kind === 'secrets').map(notice => notice.file))];
    message('preview-message', secretFiles.length
      ? `Preview ready. ${secretFiles.join(', ')} contained what look like passwords or keys. They stayed on this computer and are not in the results.`
      : 'Configuration preview ready. Nothing was uploaded.');
    focusRenderedResult(byId('preview-results'));
    if (await emailAvailable && report.status !== 'unsupported') {
      emailForm.hidden = false;
      byId('report-delivery').hidden = false;
      message('report-email-message', '');
    } else if (report.status !== 'unsupported') {
      add(byId('preview-results'), 'p', 'preview-result-caveat', 'Emailed copies are not available right now. These results stay on this page until you close it.');
    }
  }

  lookupForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!previewEnabled) return message('lookup-message', PREVIEW_UNAVAILABLE);
    resetFormA11y(lookupForm);
    const make = byId('device-make').value.trim();
    const model = byId('device-model').value.trim();
    if (!make || !model || make.length > 80 || model.length > 120) {
      message('lookup-message', 'Enter a make and exact model to search.', 'error');
      return focusFormError(lookupForm, 'lookup-message', [byId('device-make'), byId('device-model')].find(field => !field.value.trim()));
    }
    renderLookup(validateResponse(deviceLookup(make, model), 'lookup'));
    message('lookup-message', 'Device evidence loaded.');
    focusRenderedResult(byId('lookup-results'));
  });

  for (const choice of document.querySelectorAll('input[name=path]')) {
    choice.addEventListener('change', () => { byId('client-label-wrap').hidden = document.querySelector('input[name=path]:checked')?.value !== 'partner'; });
  }

  fileInput.addEventListener('change', () => {
    byId('preview-results').hidden = true;
    hideDelivery();
    const listElement = byId('file-list');
    listElement.replaceChildren();
    for (const file of Array.from(fileInput.files || [])) {
      const item = node('li');
      add(item, 'span', '', file.name);
      add(item, 'span', '', `${Math.max(1, Math.round(file.size / 1024))} KiB`);
      listElement.appendChild(item);
    }
    try { if (fileInput.files?.length) validateFiles(fileInput.files); message('preview-message', ''); }
    catch (error) { message('preview-message', error.message, 'error'); }
  });

  previewForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!previewEnabled) return message('preview-message', PREVIEW_UNAVAILABLE);
    const button = previewForm.querySelector('button[type=submit]');
    resetFormA11y(previewForm);
    setFormBusy(previewForm, true);
    button.disabled = true;
    byId('preview-results').hidden = true;
    hideDelivery();
    let errorField = fileInput;
    message('preview-message', 'Reading your files in this browser…');
    try {
      const files = validateFiles(fileInput.files);
      errorField = byId('observed-at');
      const observedAt = observedAtIso(byId('observed-at').value) || null;
      errorField = fileInput;
      const { report, notices } = await analyzeInWorker(await readFiles(files), { observedAt });
      await showReport(report, notices);
    } catch (error) {
      message('preview-message', error instanceof Error ? error.message : 'Configuration preview failed.', 'error');
      focusFormError(previewForm, 'preview-message', errorField);
    } finally {
      setFormBusy(previewForm, false);
      button.disabled = false;
    }
  });

  sampleButton?.addEventListener('click', async () => {
    if (!previewEnabled) return;
    sampleButton.disabled = true;
    byId('preview-results').hidden = true;
    hideDelivery();
    message('preview-message', 'Loading the synthetic sample files…');
    try {
      const files = [];
      for (const path of SAMPLE_FILES) {
        const response = await fetch(path, { credentials: 'same-origin' });
        if (!response.ok) throw new Error('The sample files could not be loaded. Please try again.');
        files.push({ name: path.split('/').at(-1), bytes: new Uint8Array(await response.arrayBuffer()) });
      }
      const listElement = byId('file-list');
      listElement.replaceChildren();
      for (const file of files) {
        const item = node('li');
        add(item, 'span', '', file.name);
        add(item, 'span', '', 'synthetic sample');
        listElement.appendChild(item);
      }
      const { report, notices } = await analyzeInWorker(files, { observedAt: null });
      await showReport(report, notices);
    } catch (error) {
      message('preview-message', error instanceof Error ? error.message : 'The sample could not be loaded.', 'error');
    } finally {
      sampleButton.disabled = false;
    }
  });

  emailForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!previewEnabled) return message('report-email-message', PREVIEW_UNAVAILABLE);
    const button = emailForm.querySelector('button[type=submit]');
    resetFormA11y(emailForm);
    setFormBusy(emailForm, true);
    button.disabled = true;
    message('report-email-message', 'Sending your private link…');
    try {
      const body = buildLeadPayload({
        report: currentReport,
        name: byId('lead-name').value,
        email: byId('lead-email').value,
        company: byId('lead-company').value,
        path: document.querySelector('input[name=path]:checked')?.value,
        clientLabel: byId('client-label').value,
        consent: byId('lead-consent').checked,
      });
      const response = await fetchJson(API.request, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }, 'lead');
      const confirmation = verificationMessage(response?.status);
      emailForm.hidden = true;
      message('report-email-message', confirmation);
    } catch (error) {
      message('report-email-message', error instanceof Error ? error.message : 'Email request failed.', 'error');
      const email = byId('lead-email');
      const invalidContact = !byId('lead-name').value.trim() ? byId('lead-name')
        : !email.value.trim() || !email.validity.valid ? email
          : !byId('lead-company').value.trim() ? byId('lead-company')
            : !byId('lead-consent').checked ? byId('lead-consent') : null;
      focusFormError(emailForm, 'report-email-message', invalidContact);
    } finally {
      setFormBusy(emailForm, false);
      button.disabled = false;
    }
  });
}
