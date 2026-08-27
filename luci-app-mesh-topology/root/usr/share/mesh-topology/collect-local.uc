#!/usr/bin/env ucode
'use strict';

import * as fs from 'fs';

function trimString(value) {
return value ? trim(value) : '';
}

function readFile(path) {
let data = null;
try {
data = fs.readfile(path);
}
catch (e) {
data = null;
}
return trimString(data);
}

function runCommand(cmd) {
let handle = null;
let output = '';
try {
handle = fs.popen(cmd, 'r');
if (handle) {
output = handle.read('all');
handle.close();
}
}
catch (e) {
output = '';
}
return output ? output : '';
}

function envOr(name, fallback) {
let value = null;
try {
value = getenv(name);
}
catch (e) {
value = null;
}
return value != null && value != '' ? value : fallback;
}

function envKeyForInterface(prefix, ifname) {
return prefix + '_' + replace(ifname, /[^A-Za-z0-9]/g, '_');
}

function shellQuote(value) {
return "'" + replace(value, /'/g, "'\\''") + "'";
}

function pathExists(path) {
return trimString(runCommand('[ -e ' + shellQuote(path) + ' ] && printf 1 || printf 0')) == '1';
}

function toFloat(value) {
return value == null || value == '' ? null : +value;
}

function toInt(value) {
return value == null || value == '' ? null : int(value);
}

function getHostname() {
let cmd = envOr('MESH_TOPOLOGY_HOSTNAME_CMD', 'cat /proc/sys/kernel/hostname 2>/dev/null');
let out = trimString(runCommand(cmd));
if (out)
return out;
return readFile('/proc/sys/kernel/hostname');
}

function getNodeId() {
let bat0 = readFile(envOr('MESH_TOPOLOGY_BAT0_ADDR_PATH', '/sys/class/net/bat0/address'));
if (bat0)
return bat0;

let brlan = readFile(envOr('MESH_TOPOLOGY_BRLAN_ADDR_PATH', '/sys/class/net/br-lan/address'));
if (brlan)
return brlan;

let out = runCommand(envOr('MESH_TOPOLOGY_IP_LINK_CMD', 'ip -o link show 2>/dev/null'));
let lines = split(out, '\n');
for (let i = 0; i < length(lines); i++) {
let line = lines[i];
let m = match(line, /^\d+:\s+([^:]+):.*link\/\S+\s+([0-9a-f:]{17})/i);
if (m && m[1] != 'lo')
return m[2];
}

return 'unknown';
}

function parseBatctlHeader(header) {
let info = {
mesh_ifname: null,
main_ifname: null,
main_if_mac: null,
bat_mac: null,
algorithm: null
};
if (!header)
return info;

let m = match(header, /MainIF\/MAC:\s+([^\/]+)\/([0-9a-f:]{17})\s+\(([^\/]+)\/([0-9a-f:]{17})\s+(BATMAN_[A-Z0-9]+)\)/i);
if (m) {
info.main_ifname = m[1];
info.main_if_mac = m[2];
info.mesh_ifname = m[3];
info.bat_mac = m[4];
info.algorithm = m[5];
}
return info;
}

function parseLldp(raw) {
let result = {
available: false,
neighbors: []
};
if (!trimString(raw))
return result;

let parsed = null;
try {
parsed = json(raw);
}
catch (e) {
parsed = null;
}
if (!parsed || type(parsed) != 'object')
return result;

result.available = true;
let interfaces = parsed.lldp && parsed.lldp.interface;
if (!interfaces || type(interfaces) != 'object')
return result;

let ifnames = keys(interfaces);
for (let i = 0; i < length(ifnames); i++) {
let ifname = ifnames[i];
let iface = interfaces[ifname];
let chassis = iface.chassis;
let chassisName = null;
let chassisBlock = null;
if (chassis && type(chassis) == 'object') {
let chassisKeys = keys(chassis);
for (let j = 0; j < length(chassisKeys); j++) {
let key = chassisKeys[j];
chassisName = key;
chassisBlock = chassis[key];
break;
}
}

let neighbor = {
interface: ifname,
via: iface && iface.via ? iface.via : null,
age: iface && iface.age ? iface.age : null,
chassis_name: chassisName,
chassis_id: chassisBlock && chassisBlock.id ? chassisBlock.id.value : null,
chassis_descr: chassisBlock && chassisBlock.descr ? chassisBlock.descr : null,
port_id: iface && iface.port && iface.port.id ? iface.port.id.value : null,
port_descr: iface && iface.port && iface.port.descr ? iface.port.descr : null,
ttl: iface && iface.ttl ? toInt(iface.ttl.ttl) : null
};
push(result.neighbors, neighbor);
}

return result;
}

function parseIwDev(raw) {
let interfaces = [];
let currentPhy = null;
let current = null;

let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let line = lines[i];
if (match(line, /^phy#/)) {
currentPhy = trimString(line);
continue;
}

let ifaceMatch = match(line, /^\s*Interface\s+(\S+)/);
if (ifaceMatch) {
if (current)
push(interfaces, current);
current = {
phy: currentPhy,
ifname: ifaceMatch[1]
};
continue;
}

if (!current)
continue;

let addrMatch = match(line, /^\s*addr\s+([0-9a-f:]{17})/i);
if (addrMatch) {
current.addr = addrMatch[1];
continue;
}

let typeMatch = match(line, /^\s*type\s+(.+)/);
if (typeMatch) {
let kind = trimString(typeMatch[1]);
current.type = kind;
if (kind == 'AP')
current.mode = 'ap';
else if (kind == 'mesh point')
current.mode = 'mesh';
else
current.mode = kind;
continue;
}

let ssidMatch = match(line, /^\s*ssid\s+(.+)/);
if (ssidMatch) {
current.ssid = trimString(ssidMatch[1]);
continue;
}

let chanMatch = match(line, /^\s*channel\s+(\d+)\s+\((\d+)\s+MHz\),\s+width:\s+(\d+)\s+MHz/i);
if (chanMatch) {
current.channel = toInt(chanMatch[1]);
current.frequency = toInt(chanMatch[2]);
current.width = toInt(chanMatch[3]);
continue;
}
}

if (current)
push(interfaces, current);

return interfaces;
}

function parseStationDump(raw, mode) {
let stations = [];
let current = null;

let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let line = lines[i];
let stationMatch = match(line, /^Station\s+([0-9a-f:]{17})\s+\(on\s+(\S+)\)/i);
if (stationMatch) {
if (current)
push(stations, current);
current = {
mac: stationMatch[1],
ifname: stationMatch[2]
};
continue;
}

if (!current)
continue;

let signalMatch = match(line, /^\s*signal:\s*(-?\d+)\s+dBm/i);
if (signalMatch) {
current.signal = toInt(signalMatch[1]);
continue;
}

let txMatch = match(line, /^\s*tx bitrate:\s*([0-9.]+)\s+MBit\/s/i);
if (txMatch) {
current.tx_bitrate = toFloat(txMatch[1]);
continue;
}

let rxMatch = match(line, /^\s*rx bitrate:\s*([0-9.]+)\s+MBit\/s/i);
if (rxMatch) {
current.rx_bitrate = toFloat(rxMatch[1]);
continue;
}

let throughputMatch = match(line, /^\s*expected throughput:\s*([0-9.]+)Mbps/i);
if (throughputMatch) {
current.expected_throughput_mbps = toFloat(throughputMatch[1]);
continue;
}

let connectedMatch = match(line, /^\s*connected time:\s*(\d+)\s+seconds/i);
if (connectedMatch) {
current.connected_time = toInt(connectedMatch[1]);
continue;
}

let plinkMatch = match(line, /^\s*mesh plink:\s*(\S+)/i);
if (plinkMatch) {
current.plink_state = plinkMatch[1];
continue;
}

let airtimeMatch = match(line, /^\s*mesh airtime link metric:\s*(\d+)/i);
if (airtimeMatch) {
current.airtime_metric = toInt(airtimeMatch[1]);
continue;
}
}

if (current)
push(stations, current);

if (mode == 'mesh')
return stations;

return stations;
}

function parseMpathDump(raw) {
let paths = [];
let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let line = lines[i];
let m = match(line, /^([0-9a-f:]{17})\s+([0-9a-f:]{17})\s+(\S+)\s+\d+\s+(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\S+\s+(\d+)/i);
if (!m)
continue;
push(paths, {
dest: m[1],
next_hop: m[2],
iface: m[3],
metric: toInt(m[4]),
hop_count: toInt(m[5])
});
}
return paths;
}

function parseBridgePorts(raw) {
let bridges = {};
let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let m = match(lines[i], /^(\S+)\s+(\S+)\s+(\d+)$/);
if (!m)
continue;
if (!bridges[m[1]])
bridges[m[1]] = { ports: {} };
bridges[m[1]].ports[m[3]] = m[2];
}
return bridges;
}

function isUnicastMac(mac) {
return !!match(mac || '', /^[0-9a-f][02468ace](:[0-9a-f]{2}){5}$/i);
}

function isEthernetPort(ifname) {
return !!match(ifname || '', /^(lan|wan|eth)[0-9]*(\.\d+)?$/);
}

function parseBrctlShowmacs(raw, bridge, ports) {
let clients = [];
let localMacs = [];
let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let m = match(lines[i], /^\s*(\d+)\s+([0-9a-f:]{17})\s+(yes|no)\s+([0-9.]+)/i);
if (!m || !isUnicastMac(m[2]))
continue;
if (m[3] == 'yes') {
push(localMacs, lc(m[2]));
continue;
}
let port = ports[m[1]];
if (!isEthernetPort(port))
continue;
push(clients, {
mac: lc(m[2]),
bridge: bridge,
port: port,
ageing_timer: toFloat(m[4]),
source: 'bridge_fdb'
});
}
return {
clients: clients,
local_macs: localMacs
};
}

function parseIpNeighbors(raw) {
let byMac = {};
let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let m = match(lines[i], /^(\S+)\s+dev\s+(\S+)\s+lladdr\s+([0-9a-f:]{17})\s+(\S+)/i);
if (!m || m[4] == 'FAILED' || m[4] == 'INCOMPLETE')
continue;
let mac = lc(m[3]);
if (!byMac[mac])
byMac[mac] = { ipaddrs: [], ip6addrs: [] };
if (index(m[1], ':') >= 0)
push(byMac[mac].ip6addrs, m[1]);
else
push(byMac[mac].ipaddrs, m[1]);
}
return byMac;
}

function collectWiredClients() {
let result = {
available: false,
clients: [],
local_macs: []
};
let portCommand = 'for p in /sys/class/net/br-*/brif/*; do [ -r "$p/port_no" ] || continue; b="${p%/brif/*}"; b="${b##*/}"; i="${p##*/}"; n="$(cat "$p/port_no")"; printf "%s %s %d\\n" "$b" "$i" "$((n))"; done';
let bridges = parseBridgePorts(runCommand(envOr('MESH_TOPOLOGY_BRIDGE_PORTS_CMD', portCommand)));
let neighbors = parseIpNeighbors(runCommand(envOr('MESH_TOPOLOGY_IP_NEIGH_CMD', 'ip neigh show 2>/dev/null')));
let bridgeNames = keys(bridges);
let seenLocal = {};

for (let i = 0; i < length(bridgeNames); i++) {
let bridge = bridgeNames[i];
let command = envOr(envKeyForInterface('MESH_TOPOLOGY_BRCTL_SHOWMACS_CMD', bridge), 'brctl showmacs ' + shellQuote(bridge) + ' 2>/dev/null');
let parsed = parseBrctlShowmacs(runCommand(command), bridge, bridges[bridge].ports);
if (length(parsed.clients) || length(parsed.local_macs))
result.available = true;
for (let j = 0; j < length(parsed.local_macs); j++) {
let mac = parsed.local_macs[j];
if (!seenLocal[mac]) {
seenLocal[mac] = true;
push(result.local_macs, mac);
}
}
for (let j = 0; j < length(parsed.clients); j++) {
let client = parsed.clients[j];
let neighbor = neighbors[client.mac] || {};
client.ipaddrs = neighbor.ipaddrs || [];
client.ip6addrs = neighbor.ip6addrs || [];
push(result.clients, client);
}
}

return result;
}

function parseBatctlNeighbors(raw) {
let info = {
neighbors: [],
header: null,
header_info: parseBatctlHeader(null)
};
let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let line = lines[i];
if (!info.header && match(line, /^\[/)) {
info.header = trimString(line);
info.header_info = parseBatctlHeader(info.header);
continue;
}
let m = match(line, /^\s*(\S+)\s+([0-9a-f:]{17})\s+([0-9.]+)s/i);
if (!m || m[1] == 'IF')
continue;
push(info.neighbors, {
iface: m[1],
mac: m[2],
last_seen: toFloat(m[3])
});
}
return info;
}

function parseBatctlOriginators(raw) {
let originators = [];
let headerInfo = parseBatctlHeader(null);
let lines = split(raw, '\n');
for (let i = 0; i < length(lines); i++) {
let line = lines[i];
if (match(line, /^\[/)) {
headerInfo = parseBatctlHeader(trimString(line));
continue;
}
let m = match(line, /^\s*(\*)?\s*([0-9a-f:]{17})\s+([0-9.]+)s\s+\(\s*([0-9.]+)\)\s+([0-9a-f:]{17})\s+\[(\S+)\]/i);
if (!m)
continue;
push(originators, {
orig_mac: m[2],
last_seen: toFloat(m[3]),
metric: toFloat(m[4]),
nexthop: m[5],
iface: m[6],
best: m[1] == '*'
});
}
return {
originators: originators,
header_info: headerInfo
};
}

function collectHostHints() {
let raw = runCommand(envOr('MESH_TOPOLOGY_HOST_HINTS_CMD', 'ubus call luci-rpc getHostHints 2>/dev/null'));
if (!trimString(raw))
return {};
try {
let parsed = json(raw);
return parsed && type(parsed) == 'object' ? parsed : {};
}
catch (e) {
return {};
}
}

function collectWifi() {
let result = {
interfaces: []
};
let iwDev = runCommand(envOr('MESH_TOPOLOGY_IW_DEV_CMD', 'iw dev 2>/dev/null'));
let interfaces = parseIwDev(iwDev);

for (let i = 0; i < length(interfaces); i++) {
let iface = interfaces[i];
if (iface.mode == 'ap') {
let dump = runCommand(envOr(envKeyForInterface('MESH_TOPOLOGY_IW_STATION_CMD', iface.ifname), 'iw dev ' + iface.ifname + ' station dump 2>/dev/null'));
iface.stations = parseStationDump(dump, 'ap');
}
else if (iface.mode == 'mesh') {
let stationDump = runCommand(envOr(envKeyForInterface('MESH_TOPOLOGY_IW_STATION_CMD', iface.ifname), 'iw dev ' + iface.ifname + ' station dump 2>/dev/null'));
let mpathDump = runCommand(envOr(envKeyForInterface('MESH_TOPOLOGY_IW_MPATH_CMD', iface.ifname), 'iw dev ' + iface.ifname + ' mpath dump 2>/dev/null'));
iface.mesh_peers = parseStationDump(stationDump, 'mesh');
iface.mesh_paths = parseMpathDump(mpathDump);
}
push(result.interfaces, iface);
}

return result;
}

function collectBatman() {
let result = {
available: false,
algorithm: null,
mesh_iface: 'bat0',
local_mac: null,
neighbors: [],
originators: []
};

let bat0Path = envOr('MESH_TOPOLOGY_BAT0_PATH', '/sys/class/net/bat0');
if (!pathExists(bat0Path))
return result;

result.available = true;
let algoOut = trimString(runCommand(envOr('MESH_TOPOLOGY_BATCTL_ROUTING_ALGO_CMD', 'batctl routing_algo 2>/dev/null')));
let neighborInfo = parseBatctlNeighbors(runCommand(envOr('MESH_TOPOLOGY_BATCTL_N_CMD', 'batctl meshif bat0 n 2>/dev/null')));
let origInfo = parseBatctlOriginators(runCommand(envOr('MESH_TOPOLOGY_BATCTL_O_CMD', 'batctl meshif bat0 o 2>/dev/null')));

result.neighbors = neighborInfo.neighbors;
result.originators = origInfo.originators;
result.local_mac = neighborInfo.header_info.main_if_mac || origInfo.header_info.main_if_mac || readFile('/sys/class/net/bat0/address');
result.algorithm = neighborInfo.header_info.algorithm || origInfo.header_info.algorithm;
if (!result.algorithm) {
let algoMatch = match(algoOut, /(BATMAN_[A-Z0-9]+)/);
if (algoMatch)
result.algorithm = algoMatch[1];
else if (algoOut)
result.algorithm = algoOut;
}
for (let i = 0; i < length(result.originators); i++) {
let originator = result.originators[i];
if (result.algorithm == 'BATMAN_IV') {
originator.metric_type = 'tq';
originator.tq = toInt(originator.metric);
}
else if (result.algorithm == 'BATMAN_V') {
originator.metric_type = 'throughput_mbps';
originator.throughput_mbps = originator.metric;
}
else {
originator.metric_type = 'unknown';
}
}
return result;
}

function main() {
let lldpRaw = runCommand(envOr('MESH_TOPOLOGY_LLDP_CMD', 'lldpcli -f json show neighbors 2>/dev/null'));
let result = {
schema_version: 2,
node_id: getNodeId(),
hostname: getHostname(),
timestamp: time(),
host_hints: collectHostHints(),
lldp: parseLldp(lldpRaw),
wifi: collectWifi(),
batman: collectBatman(),
wired_clients: collectWiredClients()
};

if (result.batman && result.batman.local_mac)
result.node_id = result.batman.local_mac;

printf('%J\n', result);
}

main();
