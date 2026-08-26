#!/usr/bin/env ucode
'use strict';

import * as fs from 'fs';

function readJsonFile(path) {
let raw = null;
try {
raw = fs.readfile(path);
}
catch (e) {
raw = null;
}
if (!raw)
return null;
try {
return json(raw);
}
catch (e) {
return null;
}
}

function sortedPairKey(a, b, type) {
if (a <= b)
	return a + '|' + b + '|' + type;
return b + '|' + a + '|' + type;
}

function addAlias(aliases, alias, id) {
if (alias)
aliases[lc(alias)] = id;
}

function resolveId(aliases, id) {
if (!id)
return id;
return aliases[lc(id)] || id;
}

function ensureNode(nodesById, nodes, id, attrs) {
if (!id)
return null;
let node = nodesById[id];
if (!node) {
node = {
id: id,
hostname: attrs && attrs.hostname ? attrs.hostname : id,
timestamp: attrs && attrs.timestamp ? attrs.timestamp : null,
error: attrs && attrs.error ? attrs.error : null,
external: attrs && attrs.external ? true : false,
raw: attrs && attrs.raw ? attrs.raw : null
};
nodesById[id] = node;
push(nodes, node);
return node;
}

if (attrs) {
if (attrs.hostname && (!node.hostname || node.hostname == node.id))
node.hostname = attrs.hostname;
if (attrs.timestamp)
node.timestamp = attrs.timestamp;
if (attrs.error)
node.error = attrs.error;
if (attrs.raw)
node.raw = attrs.raw;
if (!attrs.external)
node.external = false;
}

return node;
}

function mergeEdge(existing, edge) {
if (!existing)
return edge;

if (!existing.reports)
existing.reports = [];
if (edge.report)
push(existing.reports, edge.report);

if (edge.type == 'batman') {
if (!existing.metric_map)
existing.metric_map = {};
if (edge.metric_map) {
let metricKeys = keys(edge.metric_map);
for (let i = 0; i < length(metricKeys); i++) {
let id = metricKeys[i];
existing.metric_map[id] = edge.metric_map[id];
}
}
}
else if (edge.type == 'mesh_80211s') {
if (!existing.signal_map)
existing.signal_map = {};
if (edge.signal_map) {
let signalKeys = keys(edge.signal_map);
for (let i = 0; i < length(signalKeys); i++) {
let id = signalKeys[i];
existing.signal_map[id] = edge.signal_map[id];
}
}
if (edge.metric != null && (existing.metric == null || edge.metric < existing.metric))
existing.metric = edge.metric;
}
else if (edge.label && !existing.label) {
existing.label = edge.label;
}

return existing;
}

function addEdge(edgesByKey, edges, edge) {
let key = sortedPairKey(edge.src, edge.dst, edge.type);
let existing = edgesByKey[key];
if (!existing) {
edge.id = key;
edge.reports = edge.report ? [ edge.report ] : [];
edge.report = null;
edgesByKey[key] = edge;
push(edges, edge);
return edge;
}
mergeEdge(existing, edge);
return existing;
}

function mergeTopology(nodeDataArray, manualLinks) {
let nodes = [];
let edges = [];
let clients = [];
let nodesById = {};
let edgesByKey = {};
let hostHints = {};
let aliases = {};
let topologyTimestamp = 0;

for (let i = 0; i < length(nodeDataArray); i++) {
let nodeData = nodeDataArray[i];
if (!nodeData || type(nodeData) != 'object')
continue;
let nodeId = nodeData.node_id || nodeData.id || nodeData.hostname;
if (!nodeId)
continue;
addAlias(aliases, nodeId, nodeId);
addAlias(aliases, nodeData.hostname, nodeId);
if (nodeData.batman)
addAlias(aliases, nodeData.batman.local_mac, nodeId);
let interfaces = nodeData.wifi && nodeData.wifi.interfaces ? nodeData.wifi.interfaces : [];
for (let j = 0; j < length(interfaces); j++)
addAlias(aliases, interfaces[j].addr, nodeId);
let hints = nodeData.host_hints;
if (!hints || type(hints) != 'object')
continue;
let hintMacs = keys(hints);
for (let j = 0; j < length(hintMacs); j++)
hostHints[lc(hintMacs[j])] = hints[hintMacs[j]];
}

for (let i = 0; i < length(nodeDataArray); i++) {
let nodeData = nodeDataArray[i];
if (!nodeData || type(nodeData) != 'object')
continue;
let nodeId = nodeData.node_id || nodeData.id || nodeData.hostname;
if (!nodeId)
continue;
let hostname = nodeData.hostname || nodeId;
let timestamp = nodeData.timestamp || null;
if (timestamp && timestamp > topologyTimestamp)
topologyTimestamp = timestamp;
ensureNode(nodesById, nodes, nodeId, {
hostname: hostname,
timestamp: timestamp,
error: nodeData.error || null,
raw: nodeData,
external: false
});

if (nodeData.lldp && nodeData.lldp.neighbors) {
for (let j = 0; j < length(nodeData.lldp.neighbors); j++) {
let neighbor = nodeData.lldp.neighbors[j];
let targetId = resolveId(aliases, neighbor.chassis_id || neighbor.chassis_name || neighbor.port_id);
if (!targetId)
continue;
ensureNode(nodesById, nodes, targetId, {
hostname: neighbor.chassis_name || targetId,
external: true
});
addEdge(edgesByKey, edges, {
type: 'wired',
src: nodeId,
dst: targetId,
interface: neighbor.interface,
port_id: neighbor.port_id,
label: neighbor.port_descr,
report: {
node_id: nodeId,
neighbor: neighbor
}
});
}
}

let interfaces = nodeData.wifi && nodeData.wifi.interfaces ? nodeData.wifi.interfaces : [];
for (let j = 0; j < length(interfaces); j++) {
let iface = interfaces[j];
if (iface.mode == 'ap' && iface.stations) {
for (let k = 0; k < length(iface.stations); k++) {
let station = iface.stations[k];
let hint = hostHints[lc(station.mac)] || {};
push(clients, {
id: station.mac,
mac: station.mac,
ap_node_id: nodeId,
ap_ifname: iface.ifname,
hostname: hint.name || station.mac,
ipaddrs: hint.ipaddrs || [],
ip6addrs: hint.ip6addrs || [],
ssid: iface.ssid || null,
channel: iface.channel || null,
frequency: iface.frequency || null,
signal: station.signal,
tx_bitrate: station.tx_bitrate,
rx_bitrate: station.rx_bitrate,
expected_throughput_mbps: station.expected_throughput_mbps,
connected_time: station.connected_time,
raw: station
});
}
}

if (iface.mode == 'mesh' && iface.mesh_peers) {
for (let k = 0; k < length(iface.mesh_peers); k++) {
let peer = iface.mesh_peers[k];
let peerId = resolveId(aliases, peer.mac);
ensureNode(nodesById, nodes, peerId, {
hostname: peerId,
external: true
});
let signalMap = {};
signalMap[nodeId] = peer.signal;
addEdge(edgesByKey, edges, {
type: 'mesh_80211s',
src: nodeId,
dst: peerId,
iface: iface.ifname,
metric: peer.airtime_metric,
plink_state: peer.plink_state,
signal_map: signalMap,
report: {
node_id: nodeId,
peer: peer,
iface: iface.ifname
}
});
}
}
}

if (nodeData.batman && nodeData.batman.neighbors) {
let originators = nodeData.batman.originators || [];
for (let j = 0; j < length(nodeData.batman.neighbors); j++) {
let neighbor = nodeData.batman.neighbors[j];
let neighborId = resolveId(aliases, neighbor.mac);
let directMetric = null;
for (let k = 0; k < length(originators); k++) {
let originator = originators[k];
if (originator.best && originator.orig_mac == neighbor.mac && originator.nexthop == neighbor.mac) {
directMetric = originator;
break;
}
}
ensureNode(nodesById, nodes, neighborId, {
hostname: neighborId,
external: true
});
let metricMap = {};
metricMap[nodeId] = {
algorithm: nodeData.batman.algorithm || null,
metric_type: directMetric ? directMetric.metric_type : null,
metric: directMetric ? directMetric.metric : null,
tq: directMetric ? directMetric.tq : null,
throughput_mbps: directMetric ? directMetric.throughput_mbps : null,
last_seen: neighbor.last_seen,
iface: neighbor.iface
};
addEdge(edgesByKey, edges, {
type: 'batman',
src: nodeId,
dst: neighborId,
metric_map: metricMap,
report: {
node_id: nodeId,
neighbor: neighbor,
direct_metric: directMetric
}
});
}
}
}

manualLinks = manualLinks || [];
for (let i = 0; i < length(manualLinks); i++) {
let link = manualLinks[i];
if (!link || !link.src || !link.dst)
continue;
let src = resolveId(aliases, link.src);
let dst = resolveId(aliases, link.dst);
ensureNode(nodesById, nodes, src, {
hostname: src,
external: true
});
ensureNode(nodesById, nodes, dst, {
hostname: dst,
external: true
});
addEdge(edgesByKey, edges, {
type: link.type || 'manual_wired',
src: src,
dst: dst,
label: link.label || null,
report: {
manual: true,
link: link
}
});
}

return {
schema_version: 1,
timestamp: topologyTimestamp || time(),
nodes: nodes,
edges: edges,
clients: clients
};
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

function standaloneMain() {
if (envOr('MESH_TOPOLOGY_STANDALONE', '') != '1')
	return;

let manualLinks = readJsonFile(envOr('MESH_TOPOLOGY_MANUAL_FILE', '')) || [];
let nodeData = [];
let files = split(envOr('MESH_TOPOLOGY_NODE_FILES', ''), '\n');
for (let i = 0; i < length(files); i++) {
let path = trim(files[i]);
if (!path)
continue;
let parsed = readJsonFile(path);
if (parsed)
push(nodeData, parsed);
}

let merged = mergeTopology(nodeData, manualLinks);
let refresh = envOr('MESH_TOPOLOGY_REFRESH_INTERVAL', '5');
merged.refresh_interval = int(refresh);
printf('%J\n', merged);
}

standaloneMain();
