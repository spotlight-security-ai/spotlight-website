import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  API, SAMPLE_FILES, apiErrorMessage, buildLeadPayload, observedAtIso, tokenFromHash, validateFiles, validateResponse, verificationMessage,
} from '../assets/js/assessment-preview-core.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const file = (name, size) => ({ name, size });
const report = { schema_version: 1, summary: 'Recognized 1 of 1 export(s); found 0 review item(s).', files: [], findings: [] };

test('static preview configuration holds only the boolean master switch', () => {
  const sandbox = { window: {} };
  runInNewContext(read('assets/js/preview-config.js'), sandbox);
  assert.deepEqual(Object.keys(sandbox.window), ['SPOTLIGHT_PREVIEW_ENABLED']);
  assert.equal(sandbox.window.SPOTLIGHT_PREVIEW_ENABLED, true);
});

test('the pages call only same-origin preview functions and same-origin sample files', () => {
  for (const path of Object.values(API)) assert.match(path, /^\/api\/preview\/[a-z]+$/);
  for (const path of SAMPLE_FILES) {
    assert.match(path, /^assets\/samples\/[a-z0-9.-]+$/);
    assert.ok(read(path).includes('SPOTLIGHT SYNTHETIC DEMO'));
  }
  for (const name of ['status', 'request', 'verify']) {
    assert.match(read(`netlify/functions/preview-${name}.mjs`), new RegExp(`path: '/api/preview/${name}'`));
  }
});

test('file selection enforces text formats, count, size, and aggregate limit', () => {
  assert.equal(validateFiles([file('switch.CFG', 50)]).length, 1);
  assert.throws(() => validateFiles([]), /Choose 1 to 5/);
  assert.throws(() => validateFiles(Array.from({ length: 6 }, (_, i) => file(`${i}.txt`, 1))), /Choose 1 to 5/);
  assert.throws(() => validateFiles([file('archive.zip', 1024)]), /not a supported text export/);
  assert.throws(() => validateFiles([file('config.txt', 5 * 1024 * 1024 + 1)]), /5 MiB/);
  assert.throws(() => validateFiles(Array.from({ length: 5 }, (_, i) => file(`${i}.txt`, 5 * 1024 * 1024))), /20 MiB/);
});

test('collection time is optional but must fall between 2000 and now', () => {
  assert.equal(observedAtIso(''), '');
  assert.equal(observedAtIso('2026-11-20T10:00', Date.parse('2026-11-21T12:00:00Z')).endsWith('Z'), true);
  assert.throws(() => observedAtIso('not-a-date'), /between January 1, 2000 and now/);
  assert.throws(() => observedAtIso('2030-01-01T10:00', Date.parse('2026-11-21T12:00:00Z')), /between January 1, 2000 and now/);
  assert.throws(() => observedAtIso('1999-12-31T10:00', Date.parse('2026-11-21T12:00:00Z')), /between January 1, 2000 and now/);
});

test('response validation fails closed on missing core fields', () => {
  assert.equal(validateResponse({ schema_version: 1, summary: 'No match', devices: [] }, 'lookup').summary, 'No match');
  assert.equal(validateResponse(report, 'preview').summary, report.summary);
  assert.throws(() => validateResponse({ schema_version: 2, summary: '', devices: [] }, 'lookup'), /unsupported response/);
  assert.throws(() => validateResponse({ schema_version: 1, summary: '', files: [] }, 'preview'), /incomplete/);
});

test('lead payload carries the browser report and maps direct and partner paths', () => {
  const values = { report, name: ' Ava ', email: 'ava@example.com', company: ' Example Utility ', consent: true };
  assert.deepEqual(buildLeadPayload({ ...values, path: 'direct', clientLabel: 'Ignored' }), {
    name: 'Ava', email: 'ava@example.com', company: 'Example Utility', audience: 'company', consent: true, report,
  });
  assert.equal(buildLeadPayload({ ...values, path: 'partner', clientLabel: ' Plant A ' }).client_label, 'Plant A');
  assert.equal(buildLeadPayload({ ...values, path: 'partner' }).audience, 'msp');
});

test('lead requires a report, a valid contact and explicit consent', () => {
  const values = { report, name: 'Ava', email: 'ava@example.com', company: 'Utility', path: 'direct', consent: true };
  assert.throws(() => buildLeadPayload({ ...values, report: null }), /Run a configuration preview/);
  assert.throws(() => buildLeadPayload({ ...values, email: 'invalid' }), /valid work email/);
  assert.throws(() => buildLeadPayload({ ...values, name: 'See https://example.com' }), /Remove links/);
  assert.throws(() => buildLeadPayload({ ...values, consent: false }), /Consent is required/);
});

test('email and verification responses map to clear messages', () => {
  assert.match(verificationMessage('verification_sent'), /sales@spotlightsecurity\.ai/);
  assert.throws(() => verificationMessage('unexpected'), /could not be confirmed/);
  assert.match(apiErrorMessage('lead', 429, { scope: 'email' }), /This email address .* try again in an hour/);
  assert.match(apiErrorMessage('lead', 429, { scope: 'site' }), /try again tomorrow/);
  assert.match(apiErrorMessage('lead', 429), /Too many report requests right now/);
  assert.match(apiErrorMessage('lead', 400, { error: 'invalid_contact' }), /Check your name/);
  assert.match(apiErrorMessage('lead', 503), /unavailable right now/);
  assert.match(apiErrorMessage('verify', 404), /invalid or has expired/);
});

test('report token is read only from the URL fragment and must look like a link token', () => {
  const token = 'A'.repeat(43);
  assert.equal(tokenFromHash(`#token=${token}`), token);
  assert.equal(tokenFromHash('#other=abc'), '');
  assert.equal(tokenFromHash('#token=short'), '');
  assert.equal(tokenFromHash(`#token=${'x'.repeat(4097)}`), '');
});

test('preview and report pages expose concise accessibility state instead of live-reading full reports', () => {
  const preview = read('assessment-preview.html');
  const report = read('assessment-report.html');
  const interactions = read('assets/js/main.js');
  const renderer = read('assets/js/assessment-preview.mjs');
  assert.match(preview, /<noscript>/);
  assert.match(report, /<noscript>/);
  assert.equal(preview.match(/data-preview-submit disabled/g)?.length, 4);
  assert.doesNotMatch(preview, /id="(?:lookup|preview)-results"[^>]*aria-live/);
  assert.match(report, /id="verified-report"[^>]*aria-busy="true"[^>]*tabindex="-1"/);
  assert.match(preview, /aria-controls="preview-primary-navigation"/);
  assert.match(report, /aria-controls="report-primary-navigation"/);
  assert.match(interactions, /setAttribute\("aria-expanded", String\(open\)\)/);
  assert.match(renderer, /Configuration preview ready\./);
  assert.match(renderer, /focusRenderedResult/);
});

test('page copy matches the browser-only design and links the privacy notice', () => {
  const preview = read('assessment-preview.html');
  const report = read('assessment-report.html');
  const service = read('netlify/lib/preview-service.mjs');
  assert.doesNotMatch(preview, /sanitized-confirm|sample-contribution|Before upload/);
  assert.match(preview, /never leave this computer/);
  assert.match(preview, /href="preview-privacy\.html"/);
  assert.match(report, /href="preview-privacy\.html"/);
  assert.match(report, /id="report-open-button"/, 'the report waits for a click so link scanners do not confirm the address');
  assert.match(report, /never ask you to sign in, pay, or call a number/);
  assert.doesNotMatch(report, /report-contact/);
  const consent = preview.match(/<input id="lead-consent"[^>]*\/><span>([^<]+)<\/span>/)[1];
  assert.ok(service.includes(`'${consent}'`), 'the stored consent text matches the checkbox text');
  const privacy = read('preview-privacy.html');
  assert.match(privacy, /24 hours/);
  assert.match(privacy, /Pipedrive/);
});

test('static preview activation, CI, scoped CSP and served folders fail closed', () => {
  const previewScript = read('assets/js/assessment-preview.mjs');
  const reportScript = read('assets/js/assessment-report.mjs');
  const netlify = read('netlify.toml');
  const workflow = read('.github/workflows/assessment-preview.yml');
  const pkg = JSON.parse(read('package.json'));
  assert.match(previewScript, /window\.SPOTLIGHT_PREVIEW_ENABLED === true/);
  assert.match(previewScript, /if \(!previewEnabled\)/);
  assert.match(reportScript, /SPOTLIGHT_PREVIEW_ENABLED !== true/);
  assert.match(netlify, /for = "\/assessment-preview\*"/);
  assert.match(netlify, /for = "\/assessment-report\*"/);
  assert.doesNotMatch(netlify, /for = "\/assessment-(?:preview|report)\.html"/);
  const policies = [...netlify.matchAll(/^\s*Content-Security-Policy = "([^"]+)"/gm)].map(match => match[1]);
  assert.equal(policies.length, 2);
  for (const policy of policies) {
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /connect-src 'self'/);
    assert.match(policy, /worker-src 'self'/);
    assert.match(policy, /object-src 'none'/);
    assert.match(policy, /base-uri 'none'/);
    assert.match(policy, /form-action 'none'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /unsafe-inline|\*/);
  }
  for (const folder of ['netlify', 'node_modules', 'tests', 'tools', 'docs']) {
    assert.match(netlify, new RegExp(`from = "/${folder}/\\*"\\s+to = "/404\\.html"\\s+status = 404\\s+force = true`));
  }
  assert.match(netlify, /NPM_FLAGS = "--ignore-scripts/);
  assert.deepEqual(Object.keys(pkg.dependencies), ['@netlify/blobs']);
  assert.match(pkg.dependencies['@netlify/blobs'], /^\d+\.\d+\.\d+$/);
  assert.match(workflow, /npm test/);
  assert.match(workflow, /node --check assets\/js\/assessment-preview\.mjs/);
  assert.match(workflow, /assets\/js\/assessment-report\.mjs/);
  assert.match(workflow, /netlify\/functions/);
  assert.match(workflow, /git diff --check/);
});
