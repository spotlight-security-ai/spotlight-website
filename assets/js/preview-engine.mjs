// Assessment preview engine. It runs in the visitor's browser (and in Node for
// tests): files are read locally and nothing here makes a network request.
//
// The checks port Sentinel's public preview (sentinel.public_preview.analysis and
// sentinel.intelligence.imports) plus a subset of the SonicWall export rules.
// Formats Sentinel reads in depth but this preview does not are recognized by
// conservative markers and reported as "partial".

import { canonicalMake } from './preview-catalog.mjs';
import {
  EARLIEST_OBSERVED_AT, ENGINE_VERSION, LIMITATION_TEXT, LIMITS, RECOMMENDATIONS, RULES, SCHEMA_VERSION, SEVERITIES,
  cleanFileName, cleanText, evidenceStatus, reportStatus, reportSummary, stableId,
} from './preview-report-schema.mjs';

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const ALLOWED_SUFFIXES = new Set(['.txt', '.cfg', '.conf', '.json', '.xml', '.csv', '.tsv', '.rsc', '.exp', '.nessus', '.log']);
const MAX_PARSE_CHARS = 4_000_000;
const MAX_CONFIG_LINES = 50_000;
const MAX_NESSUS_HOSTS = 20;
const MAX_NESSUS_ITEMS = 10_000;
const MAX_MAPPED_ROWS = 5_000;
const CVE = /^CVE-\d{4}-\d{4,7}$/;
const VENDOR_LABEL = Object.freeze({ cisco_ios: 'Cisco IOS', fortios: 'FortiOS' });

// ---------------------------------------------------------------------------------
// Text handling

/** Decode UTF-8 (BOM optional) or UTF-16 with a BOM. Returns null for anything else. */
export function decodeText(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  try {
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2));
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      const swapped = new Uint8Array(bytes.length - 2 - (bytes.length % 2));
      for (let index = 0; index < swapped.length; index += 2) {
        swapped[index] = bytes[index + 3];
        swapped[index + 1] = bytes[index + 2];
      }
      return new TextDecoder('utf-16le', { fatal: true }).decode(swapped);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function looksBinary(text) {
  const head = text.slice(0, 4096);
  if (head.includes('\0')) return true;
  let controls = 0;
  for (const char of head) {
    const code = char.charCodeAt(0);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) controls += 1;
  }
  return head.length > 0 && controls / head.length > 0.02;
}

function redacted(value) {
  return /^(?:<redacted>|redacted|removed|masked|x{4,}|\*{3,}|\[redacted\])$/i.test(value.replace(/^['"]|['"]$/g, ''));
}

/** Kinds of credential that appear to be present. Used only for a local notice. */
export function secretWarnings(content) {
  const warnings = new Set();
  if (/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/i.test(content)) warnings.add('private key');
  if (/\bAuthorization[ \t]*:[ \t]*Bearer[ \t]+\S/i.test(content)) warnings.add('bearer token');
  const assignments = /\b(password|passwd|passphrase|secret|community|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|pre[_-]?shared[_-]?key|shared[_-]?secret|psk|token)\b["']?[ \t]*[=:][ \t]*["']?([^\s,;"']+)/gi;
  for (const match of content.matchAll(assignments)) if (!redacted(match[2])) warnings.add('password or key');
  const commands = /(?:^|\n)[ \t]*(?:enable[ \t]+(?:secret|password)|username[ \t]+\S+(?:[ \t]+\S+){0,3}?[ \t]+(?:password|secret)|snmp-server[ \t]+community|set[ \t]+(?:psksecret|secret)|set[ \t]+(?=\S*passw)\S+)[ \t]+(?:\d[ \t]+)?(\S+)/gi;
  for (const match of content.matchAll(commands)) if (!redacted(match[1])) warnings.add('password or key');
  return [...warnings];
}

const lines = text => text.split(/\r\n|\r|\n/);
const suffixOf = name => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
};

function percentDecode(value) {
  if (!value.includes('%')) return value;
  const bytes = [];
  for (let index = 0; index < value.length; index += 1) {
    const hex = value.slice(index + 1, index + 3);
    if (value[index] === '%' && /^[0-9a-f]{2}$/i.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      for (const byte of new TextEncoder().encode(value[index])) bytes.push(byte);
    }
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
}

// XML helpers for Nessus files. Everything below scans with indexOf, never with open-ended
// regular expressions, so crafted files cannot make the browser work in quadratic time.

function stripCdata(value) {
  let out = '';
  let index = 0;
  for (;;) {
    const start = value.indexOf('<![CDATA[', index);
    const end = start < 0 ? -1 : value.indexOf(']]>', start + 9);
    if (start < 0 || end < 0) return out + value.slice(index);
    out += value.slice(index, start) + value.slice(start + 9, end);
    index = end + 3;
  }
}

function decodeXml(value) {
  return stripCdata(value).replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(lt|gt|amp|quot|apos));/gi, (match, dec, hex, name) => {
    if (name) return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[name.toLowerCase()];
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

function xmlAttributes(source) {
  const attributes = {};
  for (const match of source.slice(0, 4096).matchAll(/([A-Za-z_:][-A-Za-z0-9_:.]{0,63})[ \t\r\n]{0,8}=[ \t\r\n]{0,8}(?:"([^"]{0,2048})"|'([^']{0,2048})')/g)) {
    attributes[match[1]] = decodeXml(match[2] ?? match[3] ?? '');
  }
  return attributes;
}

/** End of a start tag, ignoring '>' inside quoted attribute values; -1 if the tag never closes. */
function tagEnd(text, from) {
  let quote = '';
  for (let index = from; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return index;
  }
  return -1;
}

/** Elements named `tag` in order: { attributes, body }. Stops at the first unclosed element. */
function xmlElements(text, tag, limit) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const found = [];
  let total = 0;
  let index = 0;
  for (;;) {
    const start = text.indexOf(open, index);
    if (start < 0) break;
    const next = text[start + open.length] ?? '';
    if (next !== '>' && next !== '/' && next !== ' ' && next !== '\t' && next !== '\r' && next !== '\n') {
      index = start + open.length;
      continue;
    }
    const end = tagEnd(text, start + open.length);
    if (end < 0) break;
    const selfClosing = text[end - 1] === '/';
    let body = '';
    let after = end + 1;
    if (!selfClosing) {
      const closeAt = text.indexOf(close, end + 1);
      if (closeAt < 0) break;
      body = text.slice(end + 1, closeAt);
      after = closeAt + close.length;
    }
    total += 1;
    if (found.length < limit) found.push({ attributes: text.slice(start + open.length, selfClosing ? end - 1 : end), body });
    index = after;
  }
  return { found, total };
}

function xmlChildren(body, tag, limit = 50) {
  return xmlElements(body, tag, limit).found.map(element => decodeXml(element.body).trim());
}

/** True when the document element is NessusClientData_v2 (after an XML declaration and comments). */
function isNessusDocument(text) {
  let index = 0;
  const skipSpace = () => {
    while (index < text.length && ' \t\r\n'.includes(text[index])) index += 1;
  };
  skipSpace();
  if (text.startsWith('<?xml', index)) {
    const end = text.indexOf('?>', index);
    if (end < 0) return false;
    index = end + 2;
    skipSpace();
  }
  while (text.startsWith('<!--', index)) {
    const end = text.indexOf('-->', index + 4);
    if (end < 0) return false;
    index = end + 3;
    skipSpace();
  }
  const marker = '<NessusClientData_v2';
  return text.startsWith(marker, index) && ' \t\r\n>'.includes(text[index + marker.length] ?? '');
}

/** Minimal RFC 4180 reader: quoted fields, escaped quotes, embedded newlines. */
function parseDelimited(text, delimiter, maxRows) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === delimiter) { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      row.push(field);
      field = '';
      if (row.some(value => value !== '')) rows.push(row);
      row = [];
      if (rows.length > maxRows + 1) return rows;
    } else field += char;
  }
  row.push(field);
  if (row.some(value => value !== '')) rows.push(row);
  return rows;
}

// ---------------------------------------------------------------------------------
// Report assembly

function addDevice(result, { make, model = '', version = '', name = '', source, identity }) {
  const display = { make: canonicalMake(cleanText(make, 80)), model: cleanText(model, 120), version: cleanText(version, 80), name: cleanText(name, 80) };
  if (!display.make && !display.model) return;
  const id = stableId(`${source}|${identity || display.name || display.model}`);
  if (result.devices.some(device => device.id === id)) return;
  if (result.devices.length >= LIMITS.devices) {
    result.limitations.push(LIMITATION_TEXT.devices_cap);
    return;
  }
  result.devices.push({ id, ...display, source, identity_confidence: display.make && display.model ? 'reported' : 'partial' });
}

function addFinding(result, context, finding) {
  if (result.findings.length >= LIMITS.findings) {
    result.limitations.push(LIMITATION_TEXT.findings_cap);
    return;
  }
  const definition = finding.rule ? RULES[finding.rule] : null;
  const title = definition ? definition.title : cleanText(finding.title, 180);
  const evidence = cleanText(finding.evidence, 220);
  result.findings.push({
    id: stableId(`${finding.file_name}|${finding.kind}|${title}|${evidence}`),
    rule: finding.rule || null,
    kind: finding.kind,
    severity: SEVERITIES.includes(finding.severity) ? finding.severity : definition?.severity || 'medium',
    title,
    description: definition ? definition.description : cleanText(finding.description, 360),
    evidence,
    recommendation: definition ? definition.recommendation : cleanText(finding.recommendation, 360),
    file_name: finding.file_name,
    source_status: finding.kind === 'configuration' ? (context.observedAt ? 'observed' : 'undated') : 'imported_assertion',
    evidence_status: evidenceStatus(context.observedAt, context.now),
  });
}

function addAdvisory(result, advisory) {
  if (result.advisories.some(item => item.id === advisory.id && item.file_name === advisory.file_name)) return;
  if (result.advisories.length >= LIMITS.advisories) {
    result.limitations.push(LIMITATION_TEXT.advisories_cap);
    return;
  }
  result.advisories.push({ status: 'reported_by_source', source_status: 'imported_assertion', ...advisory });
}

function addCoverage(result, row) {
  if (result.coverage.length < LIMITS.coverage) result.coverage.push({ ...row, reason: cleanText(row.reason, 200) });
}

// ---------------------------------------------------------------------------------
// Cisco IOS and FortiOS: explicit settings only (port of intelligence.imports.parse_config)

function configFacts(text, kind) {
  const all = lines(text);
  if (all.length > MAX_CONFIG_LINES) return null;
  const facts = new Map();
  let hostname = '';
  let model = '';
  let version = '';
  const add = (rule, unsafe, evidence, location = 'device') => facts.set(`${rule}|${location}`, { rule, status: unsafe ? 'fail' : 'pass', evidence, location });
  if (kind === 'cisco_ios') {
    let section = 'device';
    for (const line of all) {
      const value = line.trim();
      if (value.startsWith('hostname ')) hostname = value.slice(9);
      if (value.startsWith('version ')) continue;
      if (line && !/\s/.test(line[0])) section = value.startsWith('line vty ') ? value : 'device';
      if (value === 'ip http server' || value === 'no ip http server') add('management_http', value === 'ip http server', value);
      else if (section.startsWith('line vty ') && value.startsWith('transport input ')) {
        const protocols = value.split(/\s+/).slice(2);
        add('management_telnet', protocols.includes('telnet') || protocols.includes('all'), value, section);
      } else if (value === 'ip ssh version 1' || value === 'ip ssh version 2') add('ssh_v1', value.endsWith('1'), value);
      else if (value.startsWith('snmp-server community ')) add('snmp_legacy', true, 'SNMP community authentication is configured (credential omitted)');
      else if (value === 'logging on' || value === 'no logging on') add('audit_logging', value === 'no logging on', value);
    }
  } else {
    const header = /^#config-version=([A-Za-z0-9]+)-(\d+\.\d+\.\d+)/m.exec(text.slice(0, 2000));
    if (header) [, model, version] = header;
    const stack = [];
    let iface = 'device';
    for (const line of all) {
      const value = line.trim();
      if (value.startsWith('config ')) stack.push(value);
      else if (value === 'end') { stack.pop(); iface = 'device'; }
      else if (value.startsWith('edit ') && stack.at(-1) === 'config system interface') iface = value.slice(5).replace(/^"+|"+$/g, '');
      else if (value === 'next') iface = 'device';
      else if (value.startsWith('set allowaccess ') && stack.at(-1) === 'config system interface') {
        const protocols = value.split(/\s+/).slice(2);
        const evidence = `Interface management protocols: ${protocols.join(' ')}`;
        add('management_http', protocols.includes('http'), evidence, iface);
        add('management_telnet', protocols.includes('telnet'), evidence, iface);
      } else if (value.startsWith('set hostname ') && stack.at(-1) === 'config system global') hostname = value.slice(13).replace(/^"+|"+$/g, '');
    }
  }
  return facts.size ? { facts: [...facts.values()], hostname, model, version } : null;
}

function parseConfig(result, context, name, text, kind) {
  if (text.length > MAX_PARSE_CHARS) {
    addCoverage(result, { check: 'configuration_posture', status: 'not_run', reason: 'Config exceeds the 4 MB posture parser limit.' });
    return false;
  }
  const parsed = configFacts(text, kind);
  if (!parsed) {
    addCoverage(result, { check: 'configuration_posture', status: 'partial', reason: 'No supported explicit settings could be evaluated.' });
    return false;
  }
  const age = evidenceStatus(context.observedAt, context.now);
  for (const fact of parsed.facts) {
    const where = fact.location === 'device' ? '' : ` on ${cleanText(fact.location, 80)}`;
    addCoverage(result, { check: fact.rule, status: age === 'current' ? fact.status : age, reason: `Explicit ${VENDOR_LABEL[kind]} setting${where}.` });
    if (fact.status === 'fail') {
      const evidence = fact.location === 'device' ? fact.evidence : `${fact.location}: ${fact.evidence}`;
      addFinding(result, context, { rule: fact.rule, kind: 'configuration', evidence, file_name: name });
    }
  }
  addCoverage(result, { check: 'configuration_posture', status: 'partial', reason: 'Only supported explicit settings were checked; absent settings remain unknown.' });
  addDevice(result, { make: kind === 'cisco_ios' ? 'Cisco' : 'Fortinet', model: parsed.model, version: parsed.version, name: parsed.hostname, source: name, identity: parsed.hostname || kind });
  return true;
}

// ---------------------------------------------------------------------------------
// SonicWall: E-CLI management commands and .exp policy rules

function parseSonicwallCli(result, context, name, text) {
  let iface = 'device';
  let seen = false;
  const age = evidenceStatus(context.observedAt, context.now);
  for (const line of lines(text).slice(0, MAX_CONFIG_LINES)) {
    const value = line.trim().toLowerCase();
    if (value.startsWith('interface x')) {
      iface = cleanText(line.trim(), 80);
      seen = true;
    } else if (seen && ['management http', 'management telnet', 'management https', 'management ssh'].includes(value)) {
      const protocol = value.split(' ')[1];
      const unsafe = protocol === 'http' || protocol === 'telnet';
      addCoverage(result, { check: `management_${protocol}`, status: age !== 'current' ? age : unsafe ? 'fail' : 'observed', reason: `Explicit command on ${iface}.` });
      if (unsafe) addFinding(result, context, { rule: `management_${protocol}`, kind: 'configuration', evidence: `${iface}: management ${protocol}`, file_name: name });
    }
  }
  if (seen) {
    addCoverage(result, { check: 'configuration_posture', status: 'partial', reason: 'Only explicit SonicOS E-CLI management commands were checked.' });
    const firmware = /firmware-version\s+"([^"]{1,60})"/.exec(text.slice(0, 1000));
    addDevice(result, { make: 'SonicWall', version: firmware ? firmware[1] : '', source: name, identity: 'sonicwall-cli' });
  }
  return seen;
}

function decodeSonicwallExp(text) {
  const compact = text.replace(/\s+/g, '');
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  let decoded;
  try {
    const binary = atob(compact);
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)));
  } catch {
    return null;
  }
  return /(?:^|&)(?:checksumVersion|buildNum|shortProdName|policyAction_\d+)=/m.test(decoded) ? decoded : null;
}

const RISKY_PORTS = [[22, 'SSH'], [23, 'Telnet'], [3389, 'RDP'], [445, 'SMB'], [135, 'RPC'], [139, 'NetBIOS'], [1433, 'MS SQL'], [3306, 'MySQL'], [5432, 'PostgreSQL']];
const MANAGEMENT_PORTS = [22, 23, 80, 443, 161, 162, 8080, 8443];
const ANY = new Set(['', 'Any', 'any']);

function sonicwallPolicies(decoded) {
  const settings = {};
  const raw = new Map();
  for (const line of decoded.replaceAll('&', '\n').split('\n')) {
    const equals = line.indexOf('=');
    if (equals < 1) continue;
    const key = line.slice(0, equals).trim();
    const value = line.slice(equals + 1).trim();
    if ((key.startsWith('policy') || key.startsWith('perPolicy')) && key.includes('_')) {
      const parts = key.split('_');
      if (!/^\d+$/.test(parts.at(-1))) continue;
      const id = Number(parts.at(-1));
      if (!raw.has(id)) raw.set(id, {});
      raw.get(id)[parts.slice(0, -1).join('_')] = value;
    } else if (['shortProdName', 'buildNum'].includes(key)) settings[key] = percentDecode(value);
  }
  const policies = [...raw.entries()].map(([id, fields]) => ({
    id,
    action: fields.policyAction || '',
    src: fields.policySrcZone || '',
    dst: fields.policyDstZone || '',
    srcNet: percentDecode(fields.policySrcNet || ''),
    dstNet: percentDecode(fields.policyDstNet || ''),
    service: percentDecode(fields.policyDstSvc || ''),
    comment: fields.policyComment || '',
    management: fields.policyManagement || '0',
    enabled: fields.policyEnabled || '1',
    geo: fields.perPolicyGeoIpBitmap || '',
  }));
  return { settings, policies };
}

function sonicwallChecks(policies) {
  const issues = [];
  const active = policies.filter(policy => policy.enabled !== '0');
  const allow = policy => policy.action === '2';
  const fromWan = policy => policy.src === 'WAN';
  const anyAnyAny = policy => ANY.has(policy.srcNet) && ANY.has(policy.dstNet) && ANY.has(policy.service);
  const evidence = policy => `Policy ${policy.id}: ${policy.src || 'any zone'} to ${policy.dst || 'any zone'}, service ${policy.service || 'Any'}`;
  for (const policy of active) {
    if (fromWan(policy) && policy.dst === 'LAN' && allow(policy)) {
      if (anyAnyAny(policy)) issues.push({ rule: 'sonicwall_wan_lan_any', policy });
      else if (ANY.has(policy.service)) issues.push({ rule: 'sonicwall_wan_lan_all_services', policy });
    }
    if (fromWan(policy) && allow(policy) && policy.geo === '0'.repeat(64)) issues.push({ rule: 'sonicwall_geo_unrestricted', policy });
    if (allow(policy) && anyAnyAny(policy)) issues.push({ rule: 'sonicwall_any_any_allow', policy, severity: fromWan(policy) ? 'high' : 'medium' });
    if (fromWan(policy) && allow(policy)) {
      const exposed = RISKY_PORTS.filter(([port, label]) => policy.service.includes(String(port)) || policy.service.toLowerCase().includes(label.toLowerCase()) || policy.comment.toLowerCase().includes(label.toLowerCase()));
      if (exposed.length) issues.push({ rule: 'sonicwall_risky_port_forward', policy, detail: exposed.map(([port, label]) => `${label} (${port})`).join(', ') });
    }
    const guestTargets = new Set(policy.dst.toLowerCase().split(/[^a-z0-9]+/).flatMap(part => {
      const hits = ['lan', 'dmz', 'vpn', 'wlan', 'multicast'].filter(zone => part.includes(zone));
      return hits.length ? [hits.reduce((longest, zone) => (zone.length > longest.length ? zone : longest))] : [];
    }));
    if (policy.src.toLowerCase().includes('guest') && allow(policy) && guestTargets.size) {
      issues.push({ rule: 'sonicwall_guest_access', policy, severity: guestTargets.has('lan') || guestTargets.has('vpn') ? 'high' : 'medium' });
    }
    if (policy.management === '1' && fromWan(policy) && allow(policy)) issues.push({ rule: 'sonicwall_wan_management', policy });
    if ((policy.comment.includes('Auto-added management rule') || policy.comment.includes('Auto-added%20management%20rule')) && fromWan(policy) && allow(policy) && ['WAN', 'LAN'].includes(policy.dst)) {
      issues.push({ rule: 'sonicwall_auto_management_rule', policy });
    }
    const comment = policy.comment.toLowerCase();
    if (fromWan(policy) && allow(policy) && (comment.includes('management') || policy.dstNet.toLowerCase().includes('management') || policy.service.toLowerCase().includes('management'))) {
      const portExposed = MANAGEMENT_PORTS.some(port => policy.service.includes(String(port)) || policy.comment.includes(String(port)));
      if (portExposed || comment.includes('management')) issues.push({ rule: 'sonicwall_nat_management', policy });
    }
  }
  const wanToLan = active.filter(policy => fromWan(policy) && policy.dst === 'LAN').sort((left, right) => left.id - right.id);
  if (wanToLan.length && wanToLan.at(-1).action !== '0') issues.push({ rule: 'sonicwall_no_default_deny', policy: wanToLan.at(-1) });
  return issues.map(issue => ({ ...issue, evidence: issue.detail ? `${evidence(issue.policy)}; ${issue.detail}` : evidence(issue.policy) }));
}

function parseSonicwallExp(result, context, name, text) {
  const decoded = decodeSonicwallExp(text);
  if (!decoded) return false;
  const { settings, policies } = sonicwallPolicies(decoded);
  for (const issue of sonicwallChecks(policies)) {
    addFinding(result, context, { rule: issue.rule, kind: 'configuration', severity: issue.severity, evidence: issue.evidence, file_name: name });
  }
  addCoverage(result, { check: 'configuration_posture', status: 'partial', reason: 'Supported SonicWall rule checks ran; this is not a complete configuration audit.' });
  addDevice(result, { make: 'SonicWall', model: settings.shortProdName || '', version: settings.buildNum || '', source: name, identity: 'sonicwall-exp' });
  return true;
}

// ---------------------------------------------------------------------------------
// Nessus v2 (port of intelligence.imports.parse_nessus without an XML parser)

function parseNessus(result, context, name, text) {
  if (text.length > MAX_PARSE_CHARS) {
    addCoverage(result, { check: 'vulnerabilities', status: 'not_run', reason: 'Nessus file exceeds the 4 MB parser limit.' });
    return false;
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return false;
  if (!isNessusDocument(text)) return false;
  const hosts = xmlElements(text, 'ReportHost', MAX_NESSUS_HOSTS);
  if (hosts.total > MAX_NESSUS_HOSTS) result.limitations.push(LIMITATION_TEXT.nessus_hosts);
  const ranks = ['low', 'medium', 'high', 'critical'];
  for (const { attributes: hostAttributes, body } of hosts.found) {
    const host = cleanText(xmlAttributes(hostAttributes).name || '', 120);
    if (!host) continue;
    const merged = new Map();
    for (const { attributes: itemAttributes, body: itemBody } of xmlElements(body, 'ReportItem', MAX_NESSUS_ITEMS).found) {
      const attributes = xmlAttributes(itemAttributes);
      const severity = { 1: 'low', 2: 'medium', 3: 'high', 4: 'critical' }[attributes.severity];
      if (!severity) continue;
      const port = /^\d{1,5}$/.test(attributes.port || '') ? attributes.port : '0';
      const protocol = cleanText((attributes.protocol || 'unknown').toLowerCase(), 12);
      const key = `${attributes.pluginID}|${port}|${protocol}`;
      const cves = xmlChildren(itemBody, 'cve').map(value => value.toUpperCase()).filter(value => CVE.test(value));
      const previous = merged.get(key);
      if (previous) {
        previous.cves = [...new Set([...previous.cves, ...cves])].sort();
        if (ranks.indexOf(severity) > ranks.indexOf(previous.severity)) previous.severity = severity;
        continue;
      }
      merged.set(key, {
        pluginId: cleanText(attributes.pluginID || '', 20),
        port,
        protocol,
        severity,
        title: attributes.pluginName || 'Nessus finding',
        description: xmlChildren(itemBody, 'description')[0] || xmlChildren(itemBody, 'synopsis')[0] || '',
        solution: xmlChildren(itemBody, 'solution')[0] || '',
        cves: [...new Set(cves)].sort(),
      });
    }
    for (const finding of merged.values()) {
      const where = finding.port === '0' ? host : `${host}:${finding.port}/${finding.protocol}`;
      addFinding(result, context, {
        kind: 'imported_scanner',
        severity: finding.severity,
        title: finding.title,
        description: finding.description,
        evidence: `Nessus plugin ${finding.pluginId} on ${where}; scanner assertion, not independently verified.`,
        recommendation: finding.solution || 'Validate the scanner result with the device owner.',
        file_name: name,
      });
      for (const cve of finding.cves) addAdvisory(result, { id: cve, source: 'Nessus v2', basis: `Nessus plugin ${finding.pluginId}`, file_name: name });
    }
  }
  addCoverage(result, { check: 'vulnerabilities', status: 'source_reported', reason: 'Nessus results are scanner assertions and may require validation.' });
  return true;
}

// ---------------------------------------------------------------------------------
// JSON and CSV exports (port of analysis._parse_json and _parse_mapped_csv)

function parseJson(result, name, text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return { kind: null };
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) return { kind: null };
  const rowsOf = value => (Array.isArray(value) && value.length && value.every(row => row && typeof row === 'object' && !Array.isArray(row)) ? value : null);
  const unifi = rowsOf(document.data);
  if (unifi && unifi.some(row => 'firmwareVersion' in row && 'model' in row)) {
    for (const row of unifi.slice(0, LIMITS.devices)) {
      addDevice(result, { make: 'Ubiquiti', model: String(row.model ?? ''), version: String(row.firmwareVersion ?? ''), name: String(row.name ?? ''), source: name, identity: String(row.id ?? row.macAddress ?? '') });
    }
    addCoverage(result, { check: 'inventory', status: 'observed', reason: 'UniFi device API rows; supported and firmwareUpdatable flags are source claims.' });
    return { kind: 'unifi_devices_api' };
  }
  const resources = rowsOf(document.resources);
  if (resources && resources.some(row => 'system_manufacturer' in row && 'system_product_name' in row)) {
    for (const row of resources.slice(0, LIMITS.devices)) {
      addDevice(result, { make: String(row.system_manufacturer ?? ''), model: String(row.system_product_name ?? ''), version: String(row.os_version ?? ''), name: String(row.hostname ?? ''), source: name, identity: String(row.id ?? '') });
    }
    addCoverage(result, { check: 'inventory', status: 'observed', reason: 'CrowdStrike Discover API response; host identity is source-reported.' });
    return { kind: 'crowdstrike_discover_api' };
  }
  if (resources && resources.some(row => 'cve' in row && 'aid' in row)) {
    for (const row of resources.slice(0, LIMITS.advisories)) {
      const cve = row.cve && typeof row.cve === 'object' ? row.cve.id : row.cve;
      if (typeof cve === 'string' && CVE.test(cve)) {
        addAdvisory(result, { id: cve, source: 'CrowdStrike Spotlight API', basis: 'Source-reported CVE; Spotlight has not independently confirmed applicability.', file_name: name });
      }
    }
    addCoverage(result, { check: 'vulnerabilities', status: 'source_reported', reason: 'CrowdStrike Spotlight API findings were imported as external assertions.' });
    return { kind: 'crowdstrike_spotlight_api' };
  }
  if (Object.values(document).some(Array.isArray) && ['firewall_rules', 'port_forward', 'wlanconf', 'networkconf'].some(key => key in document)) {
    return { kind: null, format: 'unifi.config' };
  }
  return { kind: null };
}

function parseMappedCsv(result, context, name, text, delimiter) {
  const rows = parseDelimited(text, delimiter, MAX_MAPPED_ROWS);
  if (rows.length < 2 || rows.length > MAX_MAPPED_ROWS + 1) return null;
  const header = rows[0].map(value => value.trim());
  const records = rows.slice(1).map(values => Object.fromEntries(header.map((key, index) => [key, values[index] ?? ''])));
  const has = columns => columns.every(column => header.includes(column));
  if (has(['source_product', 'asset_id', 'vendor', 'model', 'firmware_version'])) {
    for (const row of records.slice(0, LIMITS.devices)) {
      addDevice(result, { make: row.vendor, model: row.model, version: row.firmware_version, name: row.name || '', source: name, identity: row.asset_id });
    }
    addCoverage(result, { check: 'inventory', status: 'source_reported', reason: 'Spotlight mapped CSV fields; this is not a native Dragos export schema.' });
    return 'spotlight_mapped_assets_csv';
  }
  if (has(['source_product', 'asset_id', 'finding_id', 'title', 'severity'])) {
    for (const row of records.slice(0, LIMITS.findings)) {
      addFinding(result, context, {
        kind: 'imported_finding',
        severity: String(row.severity || 'medium').trim().toLowerCase(),
        title: row.title || 'Imported finding',
        description: row.description || '',
        evidence: 'Spotlight mapped source assertion; original evidence was not independently verified.',
        recommendation: 'Validate this finding in the source platform and on the affected device.',
        file_name: name,
      });
    }
    addCoverage(result, { check: 'vulnerabilities', status: 'source_reported', reason: 'Spotlight mapped CSV findings; native source schema was not verified.' });
    return 'spotlight_mapped_findings_csv';
  }
  return null;
}

// ---------------------------------------------------------------------------------
// Recognition only: formats a full assessment reads in depth

const RECOGNIZERS = [
  { format: 'cisco_asa.running_config', vendor: 'Cisco', label: 'Cisco ASA running configuration', test: text => /^ASA Version \d/m.test(text) },
  { format: 'cisco_config.nxos', vendor: 'Cisco', label: 'Cisco NX-OS configuration', test: text => /^feature \S+/m.test(text) && /^(?:version \d|!Command: show running-config|hostname \S+)/m.test(text) },
  { format: 'cisco_config.ios', vendor: 'Cisco', label: 'Cisco IOS configuration', test: text => /^hostname \S+/m.test(text) && /^(?:version \d+\.\d+|interface \S+|line (?:con|vty) )/m.test(text) },
  { format: 'fortigate.config', vendor: 'Fortinet', label: 'FortiGate configuration', test: text => /^#config-version=F/m.test(text) || /^[ \t]*config system (?:global|interface)\b/m.test(text) },
  { format: 'panos.config_xml', vendor: 'Palo Alto', label: 'Palo Alto PAN-OS configuration (XML)', test: text => /<config\b[^>]*\bversion="[^"]+"/.test(text) && /<(?:devices|deviceconfig|mgt-config)>/.test(text) },
  { format: 'panos.config_set', vendor: 'Palo Alto', label: 'Palo Alto PAN-OS configuration (set commands)', test: text => /^set deviceconfig system /m.test(text) },
  { format: 'junos.config_set', vendor: 'Juniper', label: 'Juniper Junos configuration (set commands)', test: text => /^set (?:system|interfaces|security|protocols|routing-options|snmp|vlans) /m.test(text) && /^set interfaces (?:ge|xe|et|fxp|em|irb|lo|vlan|ae|me)[-.\d]/m.test(text) },
  { format: 'junos.config_text', vendor: 'Juniper', label: 'Juniper Junos configuration', test: text => /^system \{/m.test(text) && /^interfaces \{/m.test(text) && (/^## Last commit:|^version \d+\.\d+R/m.test(text) || /\b(?:ge|xe|et)-\d+\/\d+\/\d+ \{/.test(text)) },
  { format: 'edgeos.config_tree', vendor: 'Ubiquiti', label: 'Ubiquiti EdgeOS configuration', test: text => /^interfaces \{/m.test(text) && (/vyatta-config-version|ethernet eth\d+ \{/.test(text)) },
  { format: 'edgeos.config_commands', vendor: 'Ubiquiti', label: 'Ubiquiti EdgeOS configuration (set commands)', test: text => /^set interfaces ethernet eth\d+ /m.test(text) },
  { format: 'pfsense.config_xml', vendor: 'pfSense', label: 'pfSense configuration (XML)', test: text => /<pfsense>/.test(text) },
  { format: 'opnsense.config_xml', vendor: 'OPNsense', label: 'OPNsense configuration (XML)', test: text => /<opnsense>/.test(text) },
  { format: 'mikrotik.export', vendor: 'MikroTik', label: 'MikroTik RouterOS export', test: text => /^#.* by RouterOS /m.test(text) || (text.match(/^\/(?:ip|interface|system|routing) [a-z]/gm) || []).length >= 2 },
  { format: 'sophos.config_xml', vendor: 'Sophos', label: 'Sophos firewall configuration (XML)', test: text => /<Configuration\b[^>]*\bAPIVersion=/.test(text) },
  { format: 'watchguard.config_xml', vendor: 'WatchGuard', label: 'WatchGuard configuration (XML)', test: text => /<profile\b/.test(text) && /<(?:policy-list|alias-list|system-parameters)>/.test(text) },
  { format: 'checkpoint.config', vendor: 'Check Point', label: 'Check Point Gaia configuration', test: text => [/^set hostname \S+/m, /^set interface \S+ (?:ipv4-address|state|comments|link-speed) /m, /^set static-route /m, /^add allowed-client /m].filter(pattern => pattern.test(text)).length >= 2 },
  { format: 'aruba_cx.config', vendor: 'Aruba', label: 'Aruba CX configuration', test: text => /^!Version ArubaOS-CX/m.test(text) },
  { format: 'arubaos_switch.config', vendor: 'Aruba', label: 'ArubaOS-Switch configuration', test: text => /^; \S+ Configuration Editor; Created on release #/m.test(text) },
  { format: 'h3c.config', vendor: 'H3C', label: 'H3C Comware configuration', test: text => /^[ \t]*sysname \S+/m.test(text) && /^ ?version \d+\.\d+\.\d+, (?:ESS|Release)/m.test(text) },
  { format: 'huawei.config', vendor: 'Huawei', label: 'Huawei VRP configuration', test: text => /^[ \t]*sysname \S+/m.test(text) && /!Software Version V\d{3}R/.test(text) },
  { format: 'nmap.xml', vendor: '', label: 'Nmap scan (XML)', test: text => /<nmaprun\b/.test(text) },
];

const RECOGNIZED_LABELS = Object.freeze({ 'unifi.config': 'UniFi network configuration', ...Object.fromEntries(RECOGNIZERS.map(item => [item.format, item.label])) });

function recognize(result, name, text, preset) {
  const head = text.slice(0, 200_000);
  const found = preset ? [{ format: preset, vendor: 'Ubiquiti' }] : RECOGNIZERS.filter(item => item.test(head)).slice(0, 1);
  for (const item of found) {
    if (item.vendor) {
      const hostname = /^[ \t]*(?:hostname|sysname|set (?:system )?host-?name)[ \t]+"?([^\s"]{1,63})/m.exec(head);
      addDevice(result, { make: item.vendor, name: hostname ? hostname[1] : '', source: name, identity: hostname ? hostname[1] : item.format });
    }
  }
  if (found.length) addCoverage(result, { check: 'network_inventory', status: 'observed', reason: 'Recognized the export format; detailed parsing for this format runs in a full assessment.' });
  return found.map(item => item.format);
}

// ---------------------------------------------------------------------------------

function analyzeOne(result, context, file) {
  const name = cleanFileName(file.name);
  const suffix = suffixOf(name);
  const entry = { name, format: 'unknown', status: 'unsupported', reason: 'No recognized parser produced evidence.' };
  result.files.push(entry);
  const reject = reason => Object.assign(entry, { status: 'rejected', reason });
  if (!ALLOWED_SUFFIXES.has(suffix)) return reject('Unsupported file type.');
  if (!(file.bytes instanceof Uint8Array) || !file.bytes.length || file.bytes.length > MAX_FILE_BYTES) return reject('Empty or oversized file.');
  const text = decodeText(file.bytes);
  if (text === null || looksBinary(text)) return reject('The file is not readable text. Use a UTF-8 or UTF-16 text export.');
  const nessus = suffix === '.nessus' || text.slice(0, 1000).includes('<NessusClientData_v2');
  if (!nessus && secretWarnings(text.slice(0, MAX_PARSE_CHARS)).length) context.notices.push({ file: name, kind: 'secrets' });

  let kind = null;
  let preset = null;
  if (nessus) kind = parseNessus(result, context, name, text) ? 'nessus_v2' : null;
  else if (suffix === '.json') ({ kind, format: preset = null } = parseJson(result, name, text));
  else if (suffix === '.csv' || suffix === '.tsv') kind = parseMappedCsv(result, context, name, text, suffix === '.tsv' ? '\t' : ',');
  if (!kind && !nessus) {
    if (/^[ \t]*config system (?:global|interface)\b/m.test(text) && parseConfig(result, context, name, text, 'fortios')) kind = 'fortios';
    else if (/^hostname[ \t]+\S/m.test(text) && /^[ \t]*(?:interface|line vty|ip http|snmp-server)\b/m.test(text) && parseConfig(result, context, name, text, 'cisco_ios')) kind = 'cisco_ios';
    else if ((text.slice(0, 1000).includes('firmware-version "SonicOS') || text.slice(0, 1000).includes('interface X0')) && parseSonicwallCli(result, context, name, text)) kind = 'sonicwall_cli';
    else if (suffix === '.exp' && parseSonicwallExp(result, context, name, text)) kind = 'sonicwall_exp';
  }
  const formats = kind || nessus ? [] : recognize(result, name, text, preset);
  if (kind) Object.assign(entry, { format: kind, status: 'recognized', reason: 'Recognized export; displayed results are limited to supported fields and checks.' });
  else if (formats.length) {
    Object.assign(entry, { format: formats.join(', '), status: 'partial', reason: `Recognized ${RECOGNIZED_LABELS[formats[0]] || 'the export format'}. Detailed checks for this format are part of a full assessment.` });
  }
}

/**
 * Analyze up to five files entirely in memory.
 * @param {{name: string, bytes: Uint8Array}[]} files
 * @param {{observedAt?: string|null, now?: number}} options
 * @returns {{report: object, notices: {file: string, kind: string}[]}}
 */
export function analyzeFiles(files, { observedAt = null, now = Date.now() } = {}) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) throw new Error(`Choose 1 to ${MAX_FILES} files.`);
  if (files.reduce((total, file) => total + (file?.bytes?.length || 0), 0) > MAX_TOTAL_BYTES) throw new Error('The files exceed the combined 20 MiB limit.');
  const observed = typeof observedAt === 'string' ? Date.parse(observedAt) : Number.NaN;
  if (observedAt !== null && (!Number.isFinite(observed) || observed > now + 5 * 60 * 1000 || observed < EARLIEST_OBSERVED_AT)) {
    throw new Error('Enter a collection time between January 1, 2000 and now, or leave it blank.');
  }
  const context = { observedAt: observedAt ? new Date(Date.parse(observedAt)).toISOString() : null, now, notices: [] };
  const result = {
    schema_version: SCHEMA_VERSION,
    engine_version: ENGINE_VERSION,
    status: 'unsupported',
    summary: '',
    observed_at: context.observedAt,
    files: [],
    devices: [],
    findings: [],
    advisories: [],
    coverage: [],
    recommendations: [],
    limitations: [],
  };
  for (const file of files) analyzeOne(result, context, file);
  result.status = reportStatus(result.files);
  result.summary = reportSummary(result.files, result.findings);
  if (result.status !== 'unsupported') {
    addCoverage(result, { check: 'advisory_matching', status: 'unavailable', reason: 'Vulnerability feeds are matched in a full assessment, not in this browser preview.' });
    result.recommendations = RECOMMENDATIONS.map(item => ({ ...item }));
  }
  if (!context.observedAt) result.limitations.push(LIMITATION_TEXT.undated);
  else if (evidenceStatus(context.observedAt, now) === 'stale') result.limitations.push(LIMITATION_TEXT.stale);
  result.limitations.push(LIMITATION_TEXT.scope);
  result.limitations = [...new Set(result.limitations)].slice(0, LIMITS.limitations);
  return { report: result, notices: context.notices };
}

/** Browser helper: read File objects into memory. Nothing leaves the browser. */
export async function readFiles(fileList) {
  const files = [];
  for (const file of Array.from(fileList || [])) files.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  return files;
}
