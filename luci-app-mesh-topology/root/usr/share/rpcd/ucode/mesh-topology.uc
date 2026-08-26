#!/usr/bin/env ucode
'use strict';

import * as fs from 'fs';

/* uci module is OpenWrt-specific; load it at runtime so desktop syntax
 * checks (nix run nixpkgs#ucode -- -c ...) still pass. */
let cursor = null;
try { cursor = require('uci').cursor; } catch(e) {}

const CACHE_FILE = '/tmp/run/mesh-topology/topology.json';
const LOCAL_CACHE = '/tmp/run/mesh-topology/local.json';

function trimString(value) {
return value ? trim(value) : '';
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

function shellQuote(value) {
return "'" + replace(value, /'/g, "'\\''") + "'";
}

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

function getConfig() {
let stale = null, refresh = null;
try {
let uci = cursor ? cursor() : null;
if (uci) {
stale = uci.get('mesh-topology', 'global', 'stale_threshold');
refresh = uci.get('mesh-topology', 'global', 'refresh_interval');
uci.unload();
}
} catch(e) {}
return {
stale_threshold: stale ? int(stale) : 120,
refresh_interval: refresh ? int(refresh) : 5
};
}

function fileMtime(path) {
let out = trimString(runCommand('stat -c %Y ' + shellQuote(path) + ' 2>/dev/null'));
return out ? int(out) : 0;
}

function fileAge(path) {
let mtime = fileMtime(path);
if (!mtime)
return 999999999;
return time() - mtime;
}

function annotateTopology(data, staleThreshold, refreshInterval) {
if (!data || type(data) != 'object')
return data;
data.refresh_interval = refreshInterval;
if (data.nodes && type(data.nodes) == 'array') {
for (let i = 0; i < length(data.nodes); i++) {
let node = data.nodes[i];
let ts = node.timestamp || 0;
node.stale = node.error ? true : (ts ? (time() - ts > staleThreshold) : true);
}
}
return data;
}

function localFallback(config, warning) {
if (!readJsonFile(LOCAL_CACHE))
return null;
let raw = runCommand('MESH_TOPOLOGY_STANDALONE=1 MESH_TOPOLOGY_REFRESH_INTERVAL=' + config.refresh_interval + ' MESH_TOPOLOGY_NODE_FILES=' + shellQuote(LOCAL_CACHE) + ' ucode /usr/share/mesh-topology/merge.uc 2>/dev/null');
if (!trimString(raw))
return null;
try {
let merged = json(raw);
merged.warning = warning;
return annotateTopology(merged, config.stale_threshold, config.refresh_interval);
}
catch (e) {
return null;
}
}

function statusNodes(data) {
let result = [];
if (!data || !data.nodes)
	return result;
for (let i = 0; i < length(data.nodes); i++) {
	let node = data.nodes[i];
	push(result, {
		id: node.id,
		hostname: node.hostname,
		timestamp: node.timestamp,
		stale: node.stale,
		error: node.error
	});
}
return result;
}

const methods = {
get_topology: {
call: function() {
let config = getConfig();
let data = readJsonFile(CACHE_FILE);
if (data && fileAge(CACHE_FILE) < config.stale_threshold)
return annotateTopology(data, config.stale_threshold, config.refresh_interval);

let warning = data ? 'Cached topology is stale; showing local data only.' : 'No merged topology cache; showing local data only.';
let fallback = localFallback(config, warning);
if (fallback)
return fallback;

return {
error: 'No topology data available. Is the collector configured and running?',
schema_version: 1
};
}
},

get_node_status: {
call: function() {
let config = getConfig();
let data = readJsonFile(CACHE_FILE);
if (data) {
annotateTopology(data, config.stale_threshold, config.refresh_interval);
return {
collector_timestamp: data.timestamp || 0,
cache_age: fileAge(CACHE_FILE),
nodes: statusNodes(data)
};
}

let local = readJsonFile(LOCAL_CACHE);
if (local) {
return {
collector_timestamp: local.timestamp || 0,
cache_age: fileAge(LOCAL_CACHE),
nodes: [ {
id: local.node_id,
hostname: local.hostname,
timestamp: local.timestamp,
stale: time() - (local.timestamp || 0) > config.stale_threshold,
error: local.error || null
} ]
};
}

return { error: 'No cache' };
}
},

get_local_data: {
call: function() {
let raw = runCommand('ucode /usr/share/mesh-topology/collect-local.uc 2>/dev/null');
if (!trimString(raw))
return { error: 'collect-local.uc returned no data' };
try {
return json(raw);
}
catch (e) {
return { error: 'collect-local.uc returned invalid JSON' };
}
}
}
};

return { 'luci.mesh-topology': methods };
