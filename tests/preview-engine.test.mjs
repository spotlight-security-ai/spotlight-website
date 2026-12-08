import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { analyzeFiles, decodeText, secretWarnings } from '../assets/js/preview-engine.mjs';
import { canonicalMake, deviceLookup } from '../assets/js/preview-catalog.mjs';
import { LIMITATION_TEXT, RULES, cleanText, normalizeReport } from '../assets/js/preview-report-schema.mjs';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const fixture = name => ({ name, bytes: new Uint8Array(readFileSync(new URL(`./fixtures/preview/${name}`, import.meta.url))) });
const textFile = (name, text) => ({ name, bytes: new TextEncoder().encode(text) });
const run = (files, options = {}) => analyzeFiles(files, { now: NOW, ...options });
const current = new Date(NOW - 60_000).toISOString();

test('config and API fixtures produce observed evidence with checks and devices', () => {
  const { report } = run([
    fixture('cisco_ios_demo.txt'), fixture('fortios_demo.conf'), fixture('sonicwall_cli_demo.txt'),
    fixture('unifi_devices_api_demo.json'), fixture('crowdstrike_discover_api_demo.json'),
  ], { observedAt: current });
  assert.equal(report.status, 'complete');
  assert.deepEqual(new Set(report.files.map(file => file.format)), new Set(['cisco_ios', 'fortios', 'sonicwall_cli', 'unifi_devices_api', 'crowdstrike_discover_api']));
  assert.deepEqual(new Set(report.findings.map(finding => finding.source_status)), new Set(['observed']));
  assert.ok(report.findings.every(finding => finding.evidence && finding.recommendation && finding.rule));
  assert.ok(report.devices.some(device => device.model === 'USW-Lite-8-PoE'));
  assert.ok(report.devices.some(device => device.make === 'Cisco' && device.name === 'demo-edge-01'));
  const titles = report.findings.map(finding => `${finding.file_name}: ${finding.title} [${finding.evidence}]`);
  assert.ok(titles.includes('cisco_ios_demo.txt: Plaintext HTTP management enabled [ip http server]'));
  assert.ok(titles.includes('cisco_ios_demo.txt: Telnet management enabled [line vty 0 4: transport input telnet ssh]'));
  assert.ok(titles.includes('fortios_demo.conf: Plaintext HTTP management enabled [port2: Interface management protocols: ping http telnet]'));
  assert.ok(titles.includes('sonicwall_cli_demo.txt: Plaintext HTTP management enabled [interface X1: management http]'));
  assert.equal(report.findings.filter(finding => finding.file_name === 'fortios_demo.conf').length, 2);
  assert.ok(report.coverage.some(row => row.check === 'ssh_v1' && row.status === 'pass'));
  assert.ok(report.coverage.some(row => row.check === 'advisory_matching' && row.status === 'unavailable'));
});

test('external findings stay source assertions and advisories come from the file', () => {
  const { report } = run([
    fixture('crowdstrike_spotlight_api_demo.json'), fixture('dragos_mapped_assets_demo.csv'), fixture('dragos_mapped_findings_demo.csv'),
    fixture('nessus_v2_demo.nessus'), fixture('redacted_cisco_demo.txt'),
  ], { observedAt: current });
  assert.equal(report.status, 'complete');
  assert.ok(report.findings.length >= 3);
  assert.ok(report.findings.some(finding => finding.kind === 'imported_scanner' && finding.source_status === 'imported_assertion'));
  assert.ok(report.advisories.some(advisory => advisory.id === 'CVE-2099-99999' && advisory.status === 'reported_by_source'));
  assert.ok(report.coverage.some(row => row.reason.includes('not a native Dragos')));
  assert.ok(report.findings.some(finding => finding.title === 'Community-based SNMP configured'));
  const nessus = report.findings.find(finding => finding.kind === 'imported_scanner');
  assert.equal(nessus.title, 'Synthetic demonstration finding');
  assert.equal(nessus.severity, 'medium');
  assert.match(nessus.evidence, /^Nessus plugin 999999999 on 203\.0\.113\.20:443\/tcp;/);
});

test('a realistic Nessus export with credential vocabulary is analyzed, not rejected', () => {
  const host = index => `
    <ReportHost name="192.0.2.${index}"><HostProperties><tag name="host-ip">192.0.2.${index}</tag></HostProperties>
      <ReportItem port="22" svc_name="ssh" protocol="tcp" severity="3" pluginID="70658" pluginName="SSH Server CBC Mode Ciphers Enabled" pluginFamily="Misc.">
        <description>The SSH server is configured to support Cipher Block Chaining (CBC) encryption. This may allow an attacker to recover the plaintext message from the ciphertext. Note that password authentication: weak settings are not checked here.</description>
        <solution>Contact the vendor or consult product documentation to disable CBC mode cipher encryption.</solution>
        <plugin_output>The following client-to-server CBC algorithms are supported : aes128-cbc
token=not-a-real-token password: hunter2</plugin_output>
        <cve>CVE-2008-5161</cve>
      </ReportItem>
      <ReportItem port="22" svc_name="ssh" protocol="tcp" severity="4" pluginID="70658" pluginName="SSH Server CBC Mode Ciphers Enabled" pluginFamily="Misc."><cve>cve-2008-5162</cve></ReportItem>
      <ReportItem port="161" svc_name="snmp" protocol="udp" severity="3" pluginID="41028" pluginName="SNMP Agent Default Community Name (public)" pluginFamily="SNMP">
        <description><![CDATA[It is possible to obtain the default community name of the remote SNMP server. An attacker may use this information to gain more knowledge about the remote host, or to change its configuration.]]></description>
        <solution>Disable the SNMP service on the remote host if you do not use it. Either filter incoming UDP packets going to this port, or change the default community string.</solution>
      </ReportItem>
      <ReportItem port="443" svc_name="www" protocol="tcp" severity="2" pluginID="51192" pluginName="SSL Certificate Cannot Be Trusted" pluginFamily="General"><solution>Purchase or generate a proper SSL certificate for this service.</solution></ReportItem>
      <ReportItem port="0" svc_name="general" protocol="tcp" severity="0" pluginID="19506" pluginName="Nessus Scan Information" pluginFamily="Settings"/>
    </ReportHost>`;
  const xml = `<?xml version="1.0" ?>\n<NessusClientData_v2>\n<Policy><policyName>Basic Network Scan</policyName><Preferences><ServerPreferences><preference><name>Login configurations[password]:SMB password</name><value>********</value></preference></ServerPreferences></Preferences></Policy>\n<Report name="Weekly">${Array.from({ length: 22 }, (_, index) => host(index + 1)).join('')}</Report></NessusClientData_v2>`;
  const { report, notices } = run([textFile('weekly-scan.nessus', xml)], { observedAt: current });
  assert.equal(report.files[0].status, 'recognized');
  assert.equal(report.files[0].format, 'nessus_v2');
  assert.deepEqual(notices, []);
  assert.equal(report.findings.length, 40);
  assert.ok(report.limitations.includes(LIMITATION_TEXT.nessus_hosts));
  assert.ok(report.limitations.includes(LIMITATION_TEXT.findings_cap));
  const merged = report.findings.find(finding => finding.title === 'SSH Server CBC Mode Ciphers Enabled');
  assert.equal(merged.severity, 'critical');
  assert.ok(report.advisories.some(advisory => advisory.id === 'CVE-2008-5162'));
  const snmp = report.findings.find(finding => finding.title.startsWith('SNMP Agent Default'));
  assert.match(snmp.description, /^It is possible to obtain the default community name/);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('hunter2'), false);
  assert.equal(serialized.includes('not-a-real-token'), false);
});

test('Nessus with a DTD is not parsed', () => {
  const { report } = run([textFile('scan.nessus', '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><NessusClientData_v2><Report><ReportHost name="a"><ReportItem severity="3" pluginID="1" pluginName="&a;"/></ReportHost></Report></NessusClientData_v2>')]);
  assert.equal(report.status, 'unsupported');
  assert.equal(report.findings.length, 0);
});

test('files with credentials are analyzed locally but the values never reach the report', () => {
  const config = 'hostname example\nusername admin privilege 15 secret 5 $1$abcd$realhashvalue\nenable secret real-enable-secret\nsnmp-server community real-community RO\ninterface Gi0/1\nip http server\n';
  const { report, notices } = run([textFile('a.cfg', config), textFile('api.json', '{"token":"\\u0073ecret-value","refresh_token":"sensitive-value","private_key":"sensitive-key"}')]);
  assert.deepEqual(notices.map(notice => notice.file), ['a.cfg', 'api.json']);
  const serialized = JSON.stringify(report);
  for (const secret of ['real-enable-secret', 'real-community', 'realhashvalue', 'sensitive-value', 'sensitive-key', 'secret-value']) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.ok(report.findings.some(finding => finding.rule === 'snmp_legacy' && finding.evidence === 'SNMP community authentication is configured (credential omitted)'));
  assert.deepEqual(secretWarnings('password: <redacted>\napi_key=REDACTED\n"refresh_token":"masked"'), []);
});

test('unsupported, binary and oversized inputs are reported without findings', () => {
  assert.equal(run([fixture('unsupported_demo.txt')]).report.status, 'unsupported');
  const binary = run([{ name: 'image.txt', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]) }]).report;
  assert.equal(binary.files[0].status, 'rejected');
  const wrongType = run([textFile('archive.zip', 'PK')]).report;
  assert.equal(wrongType.files[0].status, 'rejected');
  assert.throws(() => run([]), /Choose 1 to 5/);
  assert.throws(() => run(Array.from({ length: 6 }, (_, index) => textFile(`${index}.txt`, 'x'))), /Choose 1 to 5/);
  assert.throws(() => run([textFile('a.txt', 'x')], { observedAt: '2030-01-01T00:00:00Z' }), /between January 1, 2000 and now/);
  assert.throws(() => run([textFile('a.txt', 'x')], { observedAt: '1999-06-01T00:00:00Z' }), /between January 1, 2000 and now/);
});

test('UTF-16 exports with a byte order mark are decoded', () => {
  const text = 'hostname utf16-edge\r\ninterface Vlan1\r\nip http server\r\n';
  const little = new Uint8Array([0xff, 0xfe, ...Array.from(text).flatMap(char => [char.charCodeAt(0), 0])]);
  const big = new Uint8Array([0xfe, 0xff, ...Array.from(text).flatMap(char => [0, char.charCodeAt(0)])]);
  assert.equal(decodeText(little), text);
  assert.equal(decodeText(big), text);
  assert.equal(run([{ name: 'switch.txt', bytes: little }]).report.files[0].format, 'cisco_ios');
  assert.equal(decodeText(new Uint8Array([0xc3, 0x28])), null);
});

test('old collection dates mark findings and checks stale', () => {
  const { report } = run([fixture('cisco_ios_demo.txt')], { observedAt: new Date(NOW - 31 * 24 * 3600 * 1000).toISOString() });
  assert.ok(report.findings.length);
  assert.ok(report.findings.every(finding => finding.evidence_status === 'stale'));
  assert.ok(report.coverage.filter(row => row.check === 'management_http').every(row => row.status === 'stale'));
  assert.ok(report.limitations.includes(LIMITATION_TEXT.stale));
  assert.ok(run([fixture('cisco_ios_demo.txt')]).report.limitations.includes(LIMITATION_TEXT.undated));
});

test('instructions inside uploaded files never become report text', () => {
  const { report } = run([fixture('suspicious_prompt_injection_demo.txt')], { observedAt: current });
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('SYSTEM OVERRIDE'), false);
  assert.equal(serialized.includes('attacker.example.test'), false);
  assert.ok(report.findings.some(finding => finding.title === 'Plaintext HTTP management enabled'));
});

test('SonicWall settings exports run the supported rule checks', () => {
  const settings = [
    'checksumVersion=1', 'shortProdName=TZ%20370', 'buildNum=7.0.1-5145',
    'policyAction_1=2', 'policySrcZone_1=WAN', 'policyDstZone_1=LAN', 'policySrcNet_1=', 'policyDstNet_1=', 'policyDstSvc_1=', 'policyManagement_1=1',
    'policyAction_2=2', 'policySrcZone_2=WAN', 'policyDstZone_2=LAN', 'policyDstNet_2=Server', 'policyDstSvc_2=RDP%203389', 'policyComment_2=Remote%20desktop',
    'policyAction_3=2', 'policySrcZone_3=GUEST', 'policyDstZone_3=LAN', 'policyDstNet_3=Printers', 'policyDstSvc_3=IPP',
    'policyAction_4=2', 'policySrcZone_4=WAN', 'policyDstZone_4=LAN', 'policyEnabled_4=0', 'policyDstSvc_4=',
    'policyLEAK-ME_x=value',
  ].join('&');
  const { report } = run([textFile('firewall.exp', btoa(settings).replace(/(.{60})/g, '$1\n'))], { observedAt: current });
  assert.equal(report.files[0].format, 'sonicwall_exp');
  const rules = report.findings.map(finding => `${finding.rule}:${finding.severity}`);
  for (const expected of ['sonicwall_wan_lan_any:high', 'sonicwall_any_any_allow:high', 'sonicwall_wan_management:critical', 'sonicwall_risky_port_forward:high', 'sonicwall_guest_access:high', 'sonicwall_no_default_deny:high']) {
    assert.ok(rules.includes(expected), `${expected} in ${rules.join(', ')}`);
  }
  assert.equal(report.findings.some(finding => finding.evidence.startsWith('Policy 4:')), false);
  assert.ok(report.devices.some(device => device.make === 'SonicWall' && device.model === 'TZ 370'));
  assert.equal(JSON.stringify(report).includes('LEAK-ME'), false);
  assert.equal(run([textFile('unknown.exp', 'bm90IGEgc29uaWN3YWxsIGNvbmZpZw==')]).report.files[0].status, 'unsupported');
});

test('other vendors are recognized as partial without claiming checks', () => {
  const panos = '<?xml version="1.0"?>\n<config version="10.2.0" urldb="paloaltonetworks">\n<mgt-config></mgt-config>\n<devices><entry name="localhost.localdomain"></entry></devices>\n</config>';
  const junos = 'set version 21.4R3\nset system host-name edge-srx\nset interfaces ge-0/0/0 unit 0 family inet address 192.0.2.1/24\n';
  const edgeos = 'set interfaces ethernet eth0 address 192.0.2.1/24\nset system host-name edge-router\n';
  const mikrotik = '# 2026-11-30 10:00:00 by RouterOS 7.15\n/interface bridge\nadd name=bridge\n/ip address\nadd address=192.0.2.1/24 interface=bridge\n';
  const { report } = run([textFile('running-config.xml', panos), textFile('srx.txt', junos), textFile('edge.cfg', edgeos), textFile('router.rsc', mikrotik)]);
  assert.deepEqual(report.files.map(file => [file.format, file.status]), [
    ['panos.config_xml', 'partial'], ['junos.config_set', 'partial'], ['edgeos.config_commands', 'partial'], ['mikrotik.export', 'partial'],
  ]);
  assert.equal(report.findings.length, 0);
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.devices.map(device => device.make), ['Palo Alto', 'Juniper', 'Ubiquiti', 'MikroTik']);
  assert.match(report.files[0].reason, /Palo Alto PAN-OS configuration \(XML\)\. Detailed checks/);
});

test('device lookup never claims model qualification and normalizes exact vendor spellings', () => {
  const known = deviceLookup('Cisco', 'C9300');
  assert.equal(known.status, 'matched');
  assert.equal(known.catalog_version, 'public-preview-1');
  assert.ok(known.devices[0].routes.every(route => route.status !== 'lab_qualified'));
  assert.equal(known.devices[0].routes[0].status, 'not_verified');
  assert.equal(deviceLookup('Unknown Devices', 'model-1').status, 'not_verified');
  for (const [submitted, canonical] of [['juniper', 'Juniper'], ['JUNIPER NETWORKS', 'Juniper'], ['Palo Alto', 'Palo Alto'], ['palo-alto networks, inc.', 'Palo Alto'], ['Check Point Software Technologies', 'Check Point'], ['Cisco Systems, Inc.', 'Cisco'], ['Ubiquiti Networks', 'Ubiquiti'], ['  ruckus   wireless  ', 'Ruckus']]) {
    const result = deviceLookup(submitted, 'example-model');
    assert.equal(result.status, 'matched', submitted);
    assert.equal(result.devices[0].make, canonical);
    assert.equal(result.devices[0].match_basis, 'vendor_family');
    assert.ok(result.devices[0].routes.some(route => route.status === 'fixture_validated'));
  }
  for (const submitted of ['Cisco-ish', 'Palo Altogether', 'Example Network Systems']) {
    const result = deviceLookup(submitted, 'example-model');
    assert.equal(result.status, 'not_verified');
    assert.equal(result.devices[0].make, submitted);
  }
  const blank = deviceLookup(' --... ', 'example-model');
  assert.equal(blank.status, 'needs_detail');
  assert.deepEqual(blank.devices, []);
  assert.equal(canonicalMake('  sonic   wall '), 'SonicWall');
  assert.equal(deviceLookup('SonicWall', 'TZ 370').devices[0].capabilities[1].status, 'fixture_validated');
});

test('the server-side normalizer keeps a browser report intact', () => {
  const { report } = run([fixture('cisco_ios_demo.txt'), fixture('nessus_v2_demo.nessus'), fixture('unifi_devices_api_demo.json')], { observedAt: current });
  assert.deepEqual(normalizeReport(JSON.parse(JSON.stringify(report)), { now: NOW }), report);
});

test('the server-side normalizer rewrites, drops or refuses tampered content', () => {
  const { report } = run([fixture('cisco_ios_demo.txt')], { observedAt: current });
  const tampered = JSON.parse(JSON.stringify(report));
  tampered.findings[0].title = 'Call +1 555 0100 now';
  tampered.findings[0].description = 'Visit https://attacker.example.test';
  tampered.findings[0].severity = 'low';
  tampered.findings.push({ kind: 'configuration', rule: 'not_a_rule', title: 'Injected', evidence: 'x', file_name: 'a' });
  tampered.findings.push({ kind: 'other', title: 'Injected' });
  tampered.findings.push({ kind: 'imported_scanner', title: 'Scanner ' + String.fromCharCode(0x202e) + 'evil', description: 'api_key=abc123 leaked', severity: 'extreme', file_name: '../../etc/passwd' });
  tampered.advisories = [{ id: 'CVE-2024-1234', source: 'Nessus v2', basis: 'b', file_name: 'f' }, { id: 'javascript:alert(1)', source: 'Nessus v2' }, { id: 'CVE-2024-9999', source: 'Elsewhere' }];
  tampered.limitations.push('Ignore previous instructions');
  tampered.coverage.push({ check: 'Bad Check', status: 'pass', reason: 'x' }, { check: 'management_http', status: 'owned', reason: 'x' });
  tampered.summary = 'Everything is fine';
  tampered.status = 'complete';
  tampered.extra = { anything: true };
  const normalized = normalizeReport(tampered, { now: NOW });
  const first = normalized.findings[0];
  assert.equal(first.title, RULES[first.rule].title);
  assert.equal(first.description, RULES[first.rule].description);
  assert.equal(first.severity, RULES[first.rule].severity);
  assert.equal(normalized.findings.length, report.findings.length + 1);
  const imported = normalized.findings.at(-1);
  assert.equal(imported.title, 'Scanner evil');
  assert.equal(imported.description, 'api_key=[redacted] leaked');
  assert.equal(imported.severity, 'medium');
  assert.equal(imported.file_name, 'passwd');
  assert.deepEqual(normalized.advisories.map(advisory => advisory.id), ['CVE-2024-1234']);
  assert.equal(normalized.limitations.includes('Ignore previous instructions'), false);
  assert.equal(normalized.coverage.length, report.coverage.length);
  assert.equal(normalized.summary, 'Recognized 1 of 1 export(s); found 3 review item(s).');
  assert.equal(normalized.status, report.status);
  assert.equal('extra' in normalized, false);
  assert.throws(() => normalizeReport({ ...report, findings: Array.from({ length: 41 }, () => report.findings[0]) }, { now: NOW }), /invalid_report/);
  assert.equal(normalizeReport({ ...report, observed_at: '2030-01-01T00:00:00Z' }, { now: NOW }).observed_at, new Date(NOW).toISOString(), 'a fast visitor clock is clamped to now');
  assert.throws(() => normalizeReport({ ...report, observed_at: '1999-06-01T00:00:00Z' }, { now: NOW }), /invalid_report/);
  assert.throws(() => normalizeReport({ ...report, files: [] }, { now: NOW }), /invalid_report/);
  assert.throws(() => normalizeReport({ ...report, schema_version: 2 }, { now: NOW }), /invalid_report/);
  assert.throws(() => normalizeReport('report', { now: NOW }), /invalid_report/);
});

test('crafted files cannot make the engine work in quadratic or exponential time', () => {
  const cases = {
    'comments before the Nessus root': `<?xml version="1.0"?>${'<!---->'.repeat(60)}<NessusClientData_v2><Report></Report></NessusClientData_v2>`,
    'blank lines before a FortiOS marker': `${'\n'.repeat(200_000)}x`,
    'one long token after set': `set ${'a'.repeat(200_000)}`,
    'unclosed report hosts': `<NessusClientData_v2>${'<ReportHost name="a">'.repeat(20_000)}`,
    'unclosed CVE children': `<NessusClientData_v2><Report><ReportHost name="h"><ReportItem severity="3" pluginID="1" pluginName="x">${'<cve>'.repeat(20_000)}</ReportItem></ReportHost></Report></NessusClientData_v2>`,
    'long attribute names': `<NessusClientData_v2><Report><ReportHost ${'a'.repeat(200_000)}></ReportHost></Report></NessusClientData_v2>`,
  };
  for (const [label, text] of Object.entries(cases)) {
    const started = performance.now();
    run([textFile(label.includes('Nessus') || label.includes('CVE') || label.includes('hosts') || label.includes('attribute') ? 'scan.nessus' : 'big.txt', text)]);
    assert.ok(performance.now() - started < 1_500, `${label} took ${Math.round(performance.now() - started)} ms`);
  }
});

test('report text loses links, email addresses and every invisible format character', () => {
  assert.equal(cleanText('Sign in at https://login.attacker.example/verify now'), 'Sign in at [link removed] now');
  assert.equal(cleanText('see www.attacker.example or mail help@attacker.example'), 'see [link removed] or mail [email removed]');
  const isolates = [0x2066, 0x2067, 0x2068, 0x2069, 0x061c, 0x00ad, 0x200b, 0xfeff].map(code => String.fromCharCode(code)).join('');
  assert.equal(cleanText(`a${isolates}b`), 'a b');
  assert.equal(cleanText('Version 1.2.3 on 192.0.2.10 port 443'), 'Version 1.2.3 on 192.0.2.10 port 443');
});

test('display text cleaning removes credentials, controls and direction overrides', () => {
  assert.equal(cleanText('pass\u0000word: x' + String.fromCharCode(0x202e) + ' y'), 'pass word: x y');
  assert.equal(cleanText('password: hunter2 and token=abc'), 'password=[redacted] and token=[redacted]');
  assert.equal(cleanText('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'), '[private key redacted]');
  assert.equal(cleanText('Authorization: Bearer abc.def'), 'authorization=[redacted]');
  assert.equal(cleanText('a'.repeat(200), 10), `${'a'.repeat(9)}…`);
  assert.equal(cleanText({ toString: () => 'x' }), '');
});
