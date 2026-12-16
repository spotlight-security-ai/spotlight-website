// Public device lookup catalog: a static copy of Sentinel's public preview catalog
// (sentinel.public_preview.catalog). Vendor-family evidence only: no exact model is
// ever claimed as qualified.

export const CATALOG_VERSION = 'public-preview-1';

const ALIASES = Object.freeze({
  aruba: 'Aruba',
  arubanetworks: 'Aruba',
  checkpoint: 'Check Point',
  checkpointsoftware: 'Check Point',
  checkpointsoftwaretechnologies: 'Check Point',
  cisco: 'Cisco',
  ciscomeraki: 'Meraki',
  ciscosystems: 'Cisco',
  ciscosystemsinc: 'Cisco',
  dell: 'Dell',
  dellemc: 'Dell',
  delltechnologies: 'Dell',
  extreme: 'Extreme',
  extremenetworks: 'Extreme',
  fortigate: 'Fortinet',
  fortinet: 'Fortinet',
  hewlettpackardenterprise: 'HPE',
  hpe: 'HPE',
  juniper: 'Juniper',
  junipernetworks: 'Juniper',
  meraki: 'Meraki',
  mikrotik: 'MikroTik',
  moxa: 'Moxa',
  paloalto: 'Palo Alto',
  paloaltonetworks: 'Palo Alto',
  paloaltonetworksinc: 'Palo Alto',
  ruckus: 'Ruckus',
  ruckuswireless: 'Ruckus',
  sonicwall: 'SonicWall',
  ubiquiti: 'Ubiquiti',
  ubiquitinetworks: 'Ubiquiti',
  unifi: 'Ubiquiti',
  watchguard: 'WatchGuard',
  watchguardtechnologies: 'WatchGuard',
});

const CONFIG_FAMILIES = Object.freeze({ Cisco: 'Cisco IOS', Fortinet: 'FortiOS', SonicWall: 'SonicOS', Ubiquiti: 'UniFi' });

// Export readers in Sentinel's network_export registry, by vendor (format ids only).
const READERS = Object.freeze({
  aruba: ['arubaos_switch.arp', 'arubaos_switch.mac_table', 'arubaos_switch.lldp_neighbors', 'arubaos_switch.lldp_neighbors_detail', 'arubaos_switch.lldp_local_device', 'aruba_cx.arp', 'aruba_cx.mac_table', 'aruba_cx.lldp_neighbors', 'aruba_cx.lldp_neighbors_detail', 'arubaos_switch.config', 'aruba_cx.config'],
  bsd: ['bsd.arp', 'bsd.openbsd_arp', 'bsd.ndp'],
  checkpoint: ['checkpoint.arp', 'checkpoint.config', 'checkpoint.interfaces', 'checkpoint.hosts_json'],
  cisco: ['cisco_asa.running_config', 'cisco_asa.arp', 'cisco_asa.dhcpd_bindings', 'cisco_config.ios', 'cisco_config.nxos', 'cisco_ios.arp', 'cisco_ios.mac_table', 'cisco_ios.mac_table_legacy', 'cisco_ios.mac_table_cat4500', 'cisco_ios.mac_table_cat6500', 'cisco_ios.cdp_neighbors', 'cisco_ios.lldp_neighbors', 'cisco_ios.dhcp_bindings', 'cisco_ios.vlans', 'cisco_ios.interfaces_status', 'cisco_ios.ipv6_neighbors', 'cisco_nxos.arp', 'cisco_nxos.mac_table', 'cisco_nxos.lldp_neighbors', 'cisco_nxos.cdp_neighbors', 'cisco_nxos.interfaces_status'],
  dell: ['dell_os10.arp', 'dell_os10.ipv6_neighbors', 'dell_os10.mac_table', 'dell_os10.lldp_neighbors', 'dell_os10.lldp_detail', 'dell_os6.mac_table', 'dell_os6.arp', 'dell_os6.lldp_neighbors', 'dell_powerconnect.bridge_table', 'dell_os9.arp', 'dell_os9.mac_table'],
  isc: ['isc_dhcp.leases', 'isc_dhcp.conf', 'kea.leases4_csv', 'kea.config'],
  dnsmasq: ['dnsmasq.leases', 'dnsmasq.dhcp_hosts'],
  busybox: ['busybox.dumpleases'],
  openwrt: ['openwrt.dhcp_hosts'],
  ubiquiti: ['edgeos.config_commands', 'edgeos.config_tree', 'edgeos.arp', 'edgeos.dhcp_leases'],
  vyos: ['edgeos.vyos_arp', 'edgeos.vyos_dhcp_leases'],
  extreme: ['extreme_exos.fdb', 'extreme_exos.iparp', 'extreme_exos.lldp_detail', 'extreme_exos.lldp_neighbors', 'extreme_voss.arp', 'extreme_voss.mac_table', 'extreme_voss.lldp_neighbors', 'extreme_ers.mac_table'],
  fortinet: ['fortigate.config', 'fortigate.show_config', 'fortigate.arp', 'fortigate.arp_list', 'fortigate.dhcp_leases', 'fortigate.device_list', 'fortigate.interfaces', 'fortigate.lldp_neighbors', 'fortiswitch.mac_table'],
  generic: ['generic.address_pairs', 'generic.spreadsheet'],
  h3c: ['h3c.arp', 'h3c.mac_table', 'h3c.lldp_neighbors', 'h3c.lldp_detail', 'h3c.ipv6_neighbors', 'h3c.dhcp_snooping', 'h3c.dhcp_leases', 'h3c.config'],
  hirschmann: ['hirschmann.mac_table', 'hirschmann.ip_arp', 'hirschmann.arp', 'hirschmann.lldp_remote', 'hirschmann.network_parms', 'hirschmann.system_info'],
  huawei: ['huawei.arp', 'huawei.mac_table', 'huawei.lldp_neighbors', 'huawei.lldp_detail', 'huawei.ipv6_neighbors', 'huawei.dhcp_leases', 'huawei.config'],
  angryip: ['angry_ip_scanner.csv', 'angry_ip_scanner.txt', 'angry_ip_scanner.xml'],
  arpscan: ['arp_scan.output'],
  nbtscan: ['nbtscan.table', 'nbtscan.verbose'],
  tenable: ['nessus.xml'],
  juniper: ['junos.arp', 'junos.ipv6_neighbors', 'junos.ethernet_switching', 'junos.ethernet_switching_detail', 'junos.vlans', 'junos.lldp_neighbors', 'junos.lldp_neighbors_detail', 'junos.dhcp_bindings', 'junos.dhcp_bindings_detail', 'junos.dhcp_bindings_legacy', 'junos.dhcp_security_bindings', 'junos.config_set', 'junos.config_text'],
  linux: ['linux.ip_neigh', 'linux.ip_neigh_json', 'linux.arp', 'linux.proc_arp', 'linux.ip_addr', 'linux.ifconfig', 'linux.bridge_fdb'],
  lldpd: ['lldpd.neighbors', 'lldpd.keyvalue', 'lldpd.json', 'lldpd.xml'],
  meraki: ['meraki.clients_csv', 'meraki.clients_json'],
  mikrotik: ['mikrotik.arp', 'mikrotik.bridge_hosts', 'mikrotik.dhcp_leases', 'mikrotik.neighbors', 'mikrotik.export'],
  moxa: ['moxa.mac_table', 'moxa.lldp_entry', 'moxa.mgmt_interface', 'moxa.system', 'moxa.ipv6_neighbors', 'moxa.ip_arp'],
  nmap: ['nmap.xml', 'nmap.normal', 'nmap.grepable'],
  masscan: ['masscan.xml', 'masscan.grepable', 'masscan.list', 'masscan.json', 'masscan.ndjson', 'masscan.console'],
  paloalto: ['panos.arp', 'panos.mac_table', 'panos.dhcp_leases', 'panos.lldp_neighbors', 'panos.interfaces', 'panos.system_info', 'panos.config_xml', 'panos.config_text', 'panos.config_set'],
  pfsense: ['pfsense.config_xml'],
  opnsense: ['opnsense.config_xml'],
  ruckus: ['ruckus_icx.arp', 'ruckus_icx.mac_table', 'ruckus_icx.lldp_detail'],
  sophos: ['sophos.config_xml'],
  watchguard: ['watchguard.arp', 'watchguard.config_xml'],
  westermo: ['westermo.fdb', 'westermo.iface', 'westermo.lldp'],
  microsoft: ['windows.arp', 'windows.net_neighbor', 'windows.net_neighbor_csv', 'windows.dhcp_leases', 'windows.dhcp_reservations', 'windows.dhcp_csv', 'windows.dhcp_export_xml', 'windows.netsh_dhcp_dump', 'windows.dhcp_audit_log'],
});

/** Exact comparison key that ignores case, punctuation and spacing. */
export function vendorKey(value) {
  return Array.from(String(value ?? '').toLowerCase()).filter(char => /[\p{L}\p{N}]/u.test(char)).join('');
}

/** Normalize only exact registered aliases, leaving unknown products unclaimed. */
export function canonicalMake(make) {
  const display = String(make ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  const key = vendorKey(display);
  if (!key) return '';
  return ALIASES[key] || display;
}

/** Estimate collection routes from vendor-family adapters without claiming a model was tested. */
export function deviceLookup(rawMake, rawModel = '') {
  const make = canonicalMake(rawMake);
  const model = String(rawModel ?? '').trim();
  const formats = READERS[vendorKey(make)] || [];
  const recognized = Boolean(formats.length || Object.hasOwn(CONFIG_FAMILIES, make));
  const status = !make || !model ? 'needs_detail' : recognized ? 'matched' : 'not_verified';
  const routes = [
    {
      mode: 'native_agent',
      status: 'not_verified',
      label: 'Native agent',
      reason: 'No model-specific agent qualification is recorded in the public catalog.',
      evidence: [],
    },
    {
      mode: 'sidecar',
      status: recognized ? 'candidate' : 'not_verified',
      label: 'Sidecar or gateway',
      reason: 'Potential collection path; network access, permissions, and protocol support require review.',
      evidence: recognized ? ['Vendor-family import adapters exist'] : [],
    },
    {
      mode: 'agentless',
      status: formats.length ? 'fixture_validated' : recognized ? 'candidate' : 'not_verified',
      label: 'Configuration or inventory export',
      reason: recognized
        ? 'Offline export parsing is available for this vendor family; this exact model is not qualified.'
        : 'No vendor-family export adapter was identified.',
      evidence: formats.slice(0, 8),
    },
  ];
  const capabilities = [
    {
      name: 'Inventory from uploaded exports',
      status: formats.length ? 'fixture_validated' : 'not_verified',
      reason: 'Format-level parsing only; available fields depend on the submitted export.',
    },
    {
      name: 'Explicit configuration checks',
      status: Object.hasOwn(CONFIG_FAMILIES, make) ? 'fixture_validated' : 'not_verified',
      reason: 'Supported settings are checked when an eligible configuration is supplied.',
    },
    {
      name: 'Model-specific live management',
      status: 'not_verified',
      reason: 'No target-bound lab qualification is recorded.',
    },
  ];
  return {
    schema_version: 1,
    catalog_version: CATALOG_VERSION,
    status,
    summary: recognized
      ? 'A vendor-family import route is available for review.'
      : 'This model needs a sample export and qualification review.',
    devices: make ? [{ make, model, match_basis: recognized ? 'vendor_family' : 'unverified_input', identity_confidence: 'user_supplied', routes, capabilities }] : [],
    limitations: ['Format-level fixture validation does not establish model compatibility or a deployed sidecar.'],
  };
}
