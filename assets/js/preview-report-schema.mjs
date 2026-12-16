// Shared report contract for the assessment preview.
//
// The browser builds a report with preview-engine.mjs. When a visitor asks for an
// emailed copy, the Netlify function runs normalizeReport() on what the browser
// sent: unknown fields are dropped, every string is cleaned and capped, and the
// wording of Spotlight's own checks always comes from RULES below, never from
// the request. The report page renders the stored, normalized copy.

export const SCHEMA_VERSION = 1;
export const ENGINE_VERSION = 'website-preview-1';
export const SEVERITIES = ['low', 'medium', 'high', 'critical'];
export const LIMITS = Object.freeze({ files: 5, devices: 30, findings: 40, advisories: 40, coverage: 60, limitations: 12 });
export const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const EARLIEST_OBSERVED_AT = Date.UTC(2000, 0, 1);

// Spotlight's own checks. Cisco IOS and FortiOS rules are the Sentinel
// intelligence rules; the SonicWall rules port sentinel.vendors.sonicwall.detect.
export const RULES = Object.freeze({
  management_http: {
    title: 'Plaintext HTTP management enabled',
    severity: 'high',
    description: 'Web management is turned on over plain HTTP, so administrator sign-ins and settings can cross the network unencrypted.',
    recommendation: 'Disable HTTP management and use HTTPS on a restricted management network.',
  },
  management_telnet: {
    title: 'Telnet management enabled',
    severity: 'high',
    description: 'Telnet is allowed for administration. Telnet sends sign-ins and commands unencrypted.',
    recommendation: 'Use SSH and restrict administrative access to approved management hosts.',
  },
  ssh_v1: {
    title: 'SSH version 1 enabled',
    severity: 'high',
    description: 'The configuration selects SSH version 1, which has known cryptographic weaknesses.',
    recommendation: "Require SSH version 2 using the device vendor's supported configuration.",
  },
  snmp_legacy: {
    title: 'Community-based SNMP configured',
    severity: 'medium',
    description: 'SNMP uses community strings, which work like shared passwords and travel unencrypted in SNMPv1 and v2c.',
    recommendation: 'Use SNMPv3 with authentication and privacy where supported; restrict collectors.',
  },
  audit_logging: {
    title: 'Audit logging disabled',
    severity: 'medium',
    description: 'Logging is explicitly turned off, so administrative and security events may not be recorded.',
    recommendation: 'Enable audit logging and forward events to an approved log collector.',
  },
  sonicwall_wan_lan_any: {
    title: 'Unrestricted WAN to LAN rule',
    severity: 'high',
    description: 'An enabled allow rule lets internet (WAN) traffic reach the internal network (LAN) from any source, to any destination, on any service.',
    recommendation: 'Replace the rule with specific sources, destinations and services, or remove it.',
  },
  sonicwall_wan_lan_all_services: {
    title: 'WAN to LAN rule allows every service',
    severity: 'high',
    description: 'An enabled allow rule from WAN to LAN does not limit services, which exposes every port, including SSH, RDP and databases.',
    recommendation: 'Limit the rule to the services that must be reachable, or remove it.',
  },
  sonicwall_any_any_allow: {
    title: 'Any-to-any allow rule',
    severity: 'medium',
    severities: ['high', 'medium'],
    description: 'An enabled allow rule permits any source to reach any destination on any service between two zones.',
    recommendation: 'Narrow the rule to the sources, destinations and services that are required.',
  },
  sonicwall_no_default_deny: {
    title: 'No explicit deny at the end of WAN to LAN rules',
    severity: 'high',
    description: 'The last enabled WAN to LAN rule is not a deny rule, so the rule set relies on implicit behaviour for everything else.',
    recommendation: 'Add an explicit deny-all rule at the end of the WAN to LAN rules and review the rules above it.',
  },
  sonicwall_geo_unrestricted: {
    title: 'Internet-facing rule accepts every country',
    severity: 'medium',
    description: 'An enabled allow rule from WAN has geographic filtering turned off.',
    recommendation: 'Restrict internet-facing rules to the countries where legitimate traffic is expected.',
  },
  sonicwall_risky_port_forward: {
    title: 'Risky service reachable from the internet',
    severity: 'high',
    description: 'An enabled allow rule from WAN appears to expose a commonly attacked service such as SSH, RDP, SMB or a database.',
    recommendation: 'Reach these services through a VPN instead of exposing them to the internet.',
  },
  sonicwall_guest_access: {
    title: 'Guest network can reach internal zones',
    severity: 'high',
    severities: ['high', 'medium'],
    description: 'An enabled allow rule lets a guest zone reach internal zones such as LAN, VPN, DMZ or WLAN.',
    recommendation: 'Isolate guest zones from internal networks and allow only internet access.',
  },
  sonicwall_wan_management: {
    title: 'Management access allowed from the internet',
    severity: 'critical',
    description: 'An enabled WAN allow rule has management access turned on, which exposes the administrative interface to the internet.',
    recommendation: 'Disable WAN management and administer the firewall over a VPN or a restricted management network.',
  },
  sonicwall_auto_management_rule: {
    title: 'Auto-added WAN management rule',
    severity: 'critical',
    description: 'A firewall-generated management rule exposes the administrative interface from WAN.',
    recommendation: 'Disable WAN management so the auto-added rule is removed, and use a VPN for remote administration.',
  },
  sonicwall_nat_management: {
    title: 'Management service forwarded from the internet',
    severity: 'critical',
    description: 'An enabled WAN allow rule appears to forward management services such as SSH, HTTPS or SNMP.',
    recommendation: 'Remove the forwarding rule and use a VPN for remote administration.',
  },
});

// Fixed wording; the server keeps only limitations that appear in this list.
export const LIMITATION_TEXT = Object.freeze({
  devices_cap: 'Device display reached the 30-device preview limit.',
  findings_cap: 'Finding display reached the 40-finding preview limit.',
  advisories_cap: 'Advisory display reached the 40-advisory preview limit.',
  nessus_hosts: 'Nessus preview is limited to 20 hosts.',
  undated: 'Collection time was not supplied; current posture and advisory applicability are unverified.',
  stale: 'Collection time is older than 30 days; current posture and advisory applicability are unverified.',
  scope: 'A preview is limited to imported evidence; it does not verify remediation or establish live device support.',
});
const LIMITATION_SET = new Set(Object.values(LIMITATION_TEXT));

export const RECOMMENDATIONS = Object.freeze([
  { title: 'Review explicit findings', detail: 'Validate source assertions and configuration findings with the device owner.' },
  { title: 'Qualify the collection route', detail: 'Confirm exact model, firmware, export format, and access path before deployment.' },
]);

export const CHECK_LABELS = Object.freeze({
  management_http: 'HTTP management',
  management_https: 'HTTPS management',
  management_telnet: 'Telnet management',
  management_ssh: 'SSH management',
  ssh_v1: 'SSH version',
  snmp_legacy: 'SNMP authentication',
  audit_logging: 'Audit logging',
  configuration_posture: 'Configuration checks',
  vulnerabilities: 'Scanner and vulnerability results',
  inventory: 'Device inventory',
  network_inventory: 'Network inventory',
  advisory_matching: 'Advisory matching',
  unrecognized_sections: 'Unrecognized sections',
});

export const FORMAT_LABELS = Object.freeze({
  cisco_ios: 'Cisco IOS configuration',
  fortios: 'FortiOS configuration',
  sonicwall_cli: 'SonicOS command-line export',
  sonicwall_exp: 'SonicWall settings export',
  nessus_v2: 'Nessus scan (.nessus)',
  unifi_devices_api: 'UniFi device list',
  crowdstrike_discover_api: 'CrowdStrike Discover hosts',
  crowdstrike_spotlight_api: 'CrowdStrike Spotlight vulnerabilities',
  spotlight_mapped_assets_csv: 'Spotlight asset mapping (CSV)',
  spotlight_mapped_findings_csv: 'Spotlight findings mapping (CSV)',
});

export const STATUS_LABELS = Object.freeze({
  partial_identity: 'Partial identity',
  complete: 'Complete', partial: 'Partial', unsupported: 'Unsupported', recognized: 'Recognized', rejected: 'Not read',
  pass: 'Pass', fail: 'Fail', observed: 'Observed', not_run: 'Not run', failed: 'Could not run', stale: 'Stale',
  undated: 'Undated', current: 'Current', source_reported: 'Reported by source', reported_by_source: 'Reported by source',
  unavailable: 'Not in preview', reported: 'Reported by file', matched: 'Matched', not_verified: 'Not verified',
  needs_detail: 'Needs detail', candidate: 'Candidate', fixture_validated: 'Fixture validated',
  imported_assertion: 'Imported assertion', low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical',
});

const FILE_STATUSES = new Set(['recognized', 'partial', 'unsupported', 'rejected']);
const FINDING_KINDS = new Set(['configuration', 'imported_scanner', 'imported_finding']);
const COVERAGE_STATUSES = new Set(['pass', 'fail', 'observed', 'partial', 'not_run', 'failed', 'stale', 'undated', 'source_reported', 'unavailable']);
const ADVISORY_SOURCES = new Set(['Nessus v2', 'CrowdStrike Spotlight API']);
const CVE = /^CVE-\d{4}-\d{4,7}$/;

const SECRET_WORDS = 'password|passwd|passphrase|secret|community|token|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|pre[_-]?shared[_-]?key|shared[_-]?secret|psk';
const ASSIGNMENT = new RegExp(`\\b(${SECRET_WORDS})\\b(["']?[ \\t]*[:=][ \\t]*)(["']?)[^\\s,;"'<>]+`, 'gi');
// Control and format characters (zero-width, soft hyphen, bidirectional overrides and isolates) and line separators.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
// Text in a report can come from a visitor's files. Links and email addresses are removed so a
// report link cannot be used to put someone else's contact details on a Spotlight page.
const LINK = /\b(?:[a-z][a-z0-9+.-]{1,15}:\/\/|www\.)[^\s<>"']+/gi;
const EMAIL_ADDRESS = /[^\s@<>()"',;:]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+/gi;

/** Remove credentials written as assignments, private keys and authorization headers. */
export function redactSecrets(value) {
  return String(value)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[private key redacted]')
    .replace(/\bauthorization[ \t]*[:=][^\r\n]*/gi, 'authorization=[redacted]')
    .replace(ASSIGNMENT, '$1=[redacted]');
}

/** Bound display text: redact secrets and links, drop invisible characters, collapse whitespace. */
export function cleanText(value, limit = 160) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  // Only `limit` characters survive, so bound the regex work on large inputs first.
  const bounded = String(value).slice(0, Math.max(limit * 4, 1024));
  const text = redactSecrets(bounded)
    .replace(INVISIBLE, ' ')
    .replace(LINK, '[link removed]')
    .replace(EMAIL_ADDRESS, '[email removed]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** Display-only file name; never used as a path. */
export function cleanFileName(value) {
  const base = String(value ?? '').replaceAll('\\', '/').split('/').at(-1) || '';
  return cleanText(base, 120).replace(/[^A-Za-z0-9._ -]/g, '_') || 'unnamed';
}

export function evidenceStatus(observedAt, now = Date.now()) {
  if (!observedAt) return 'undated';
  return now - Date.parse(observedAt) > STALE_AFTER_MS ? 'stale' : 'current';
}

export function reportStatus(files) {
  const read = files.filter(file => file.status === 'recognized' || file.status === 'partial').length;
  if (!read) return 'unsupported';
  return read === files.length && files.every(file => file.status === 'recognized') ? 'complete' : 'partial';
}

export function reportSummary(files, findings) {
  const read = files.filter(file => file.status === 'recognized' || file.status === 'partial').length;
  if (!read) return 'No supported evidence was recognized.';
  return `Recognized ${read} of ${files.length} export(s); found ${findings.length} review item(s).`;
}

/** Stable 16-hex identifier for de-duplication (not a security boundary). */
export function stableId(value) {
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (const char of String(value)) {
    const code = char.codePointAt(0);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x5bd1e995) >>> 0;
    b ^= b >>> 15;
  }
  a = Math.imul(a ^ (a >>> 16), 0x85ebca6b) >>> 0;
  b = Math.imul(b ^ (b >>> 13), 0xc2b2ae35) >>> 0;
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function bounded(value, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) throw new Error('invalid_report');
  return value;
}

function normalizeObservedAt(value, now) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < EARLIEST_OBSERVED_AT) throw new Error('invalid_report');
  // The visitor's clock may run ahead of the server's: a collection time "in the future" means now.
  return new Date(Math.min(parsed, now)).toISOString();
}

function normalizeFile(file) {
  if (!isObject(file) || !FILE_STATUSES.has(file.status)) return null;
  const format = typeof file.format === 'string' && /^[a-z0-9_.:, -]{1,80}$/.test(file.format) ? file.format : 'unknown';
  return { name: cleanFileName(file.name), format, status: file.status, reason: cleanText(file.reason, 200) };
}

function normalizeDevice(device) {
  if (!isObject(device)) return null;
  const make = cleanText(device.make, 80);
  const model = cleanText(device.model, 120);
  const name = cleanText(device.name, 80);
  if (!make && !model && !name) return null;
  return {
    id: typeof device.id === 'string' && /^[0-9a-f]{16}$/.test(device.id) ? device.id : stableId(`${make}|${model}|${name}`),
    make, model, name,
    version: cleanText(device.version, 80),
    source: cleanFileName(device.source),
    identity_confidence: make && model ? 'reported' : 'partial',
  };
}

function normalizeFinding(finding, observedAt, now) {
  if (!isObject(finding) || !FINDING_KINDS.has(finding.kind)) return null;
  let title;
  let description;
  let recommendation;
  let severity;
  let rule = null;
  if (finding.kind === 'configuration') {
    if (typeof finding.rule !== 'string' || !Object.hasOwn(RULES, finding.rule)) return null;
    rule = finding.rule;
    const definition = RULES[rule];
    ({ title, description, recommendation } = definition);
    severity = (definition.severities || [definition.severity]).includes(finding.severity) ? finding.severity : definition.severity;
  } else {
    title = cleanText(finding.title, 180) || (finding.kind === 'imported_scanner' ? 'Scanner finding' : 'Imported finding');
    description = cleanText(finding.description, 360);
    recommendation = cleanText(finding.recommendation, 360) || 'Validate this finding in the source platform and on the affected device.';
    severity = SEVERITIES.includes(finding.severity) ? finding.severity : 'medium';
  }
  const evidence = cleanText(finding.evidence, 220);
  const fileName = cleanFileName(finding.file_name);
  return {
    id: typeof finding.id === 'string' && /^[0-9a-f]{16}$/.test(finding.id) ? finding.id : stableId(`${fileName}|${finding.kind}|${title}|${evidence}`),
    rule,
    kind: finding.kind,
    severity,
    title,
    description,
    evidence,
    recommendation,
    file_name: fileName,
    source_status: finding.kind === 'configuration' ? (observedAt ? 'observed' : 'undated') : 'imported_assertion',
    evidence_status: evidenceStatus(observedAt, now),
  };
}

function normalizeAdvisory(advisory) {
  if (!isObject(advisory) || typeof advisory.id !== 'string' || !CVE.test(advisory.id)) return null;
  if (!ADVISORY_SOURCES.has(advisory.source)) return null;
  return {
    id: advisory.id,
    status: 'reported_by_source',
    source: advisory.source,
    source_status: 'imported_assertion',
    basis: cleanText(advisory.basis, 160),
    file_name: cleanFileName(advisory.file_name),
  };
}

function normalizeCoverage(row) {
  if (!isObject(row) || typeof row.check !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(row.check)) return null;
  if (!COVERAGE_STATUSES.has(row.status)) return null;
  return { check: row.check, status: row.status, reason: cleanText(row.reason, 200) };
}

/**
 * Validate a browser-built report before it is stored or rendered.
 * Throws Error('invalid_report') for anything that is not a report.
 */
export function normalizeReport(input, { now = Date.now() } = {}) {
  if (!isObject(input) || input.schema_version !== SCHEMA_VERSION) throw new Error('invalid_report');
  const observedAt = normalizeObservedAt(input.observed_at, now);
  const files = bounded(input.files, LIMITS.files).map(normalizeFile).filter(Boolean);
  if (!files.length) throw new Error('invalid_report');
  const devices = bounded(input.devices, LIMITS.devices).map(normalizeDevice).filter(Boolean);
  const findings = bounded(input.findings, LIMITS.findings).map(item => normalizeFinding(item, observedAt, now)).filter(Boolean);
  const advisories = bounded(input.advisories, LIMITS.advisories).map(normalizeAdvisory).filter(Boolean);
  const coverage = bounded(input.coverage, LIMITS.coverage).map(normalizeCoverage).filter(Boolean);
  const limitations = [...new Set(bounded(input.limitations, 20).filter(text => LIMITATION_SET.has(text)))].slice(0, LIMITS.limitations);
  const status = reportStatus(files);
  return {
    schema_version: SCHEMA_VERSION,
    engine_version: cleanText(input.engine_version, 40) || ENGINE_VERSION,
    status,
    summary: reportSummary(files, findings),
    observed_at: observedAt,
    files,
    devices,
    findings,
    advisories,
    coverage,
    recommendations: status === 'unsupported' ? [] : RECOMMENDATIONS.map(item => ({ ...item })),
    limitations,
  };
}
