'use strict';
'require rpc';
'require view';
'require poll';

const callGetTopology = rpc.declare({ object: 'luci.mesh-topology', method: 'get_topology' });
const callGetNodeStatus = rpc.declare({ object: 'luci.mesh-topology', method: 'get_node_status' });

const EDGE_COLORS = {
wired: '#2563eb',
manual_wired: '#1d4ed8',
mesh_80211s: '#16a34a',
batman: '#ea580c'
};

function escapeHtml(value) {
return String(value == null ? '' : value)
.replace(/&/g, '&amp;')
.replace(/</g, '&lt;')
.replace(/>/g, '&gt;')
.replace(/"/g, '&quot;')
.replace(/'/g, '&#39;');
}

function formatTimestamp(epoch) {
if (!epoch)
return 'n/a';
try {
return new Date(epoch * 1000).toLocaleString();
}
catch (e) {
return String(epoch);
}
}

function nodeColor(node) {
if (node.error)
return '#dc2626';
if (node.stale)
return '#6b7280';
return '#1e40af';
}

function edgeVisible(edge, opts) {
if ((edge.type === 'wired' || edge.type === 'manual_wired') && !opts.showWired)
return false;
if (edge.type === 'mesh_80211s' && !opts.showMesh)
return false;
if (edge.type === 'batman' && !opts.showBatman)
return false;
return true;
}

function clamp(value, min, max) {
return Math.max(min, Math.min(max, value));
}

function average(values) {
if (!values.length)
return null;
return values.reduce(function(sum, value) { return sum + value; }, 0) / values.length;
}

function edgeMetrics(edge) {
const values = [];
const labels = [];
if (edge.type === 'mesh_80211s' && edge.signal_map) {
Object.keys(edge.signal_map).forEach(function(nodeId) {
const signal = Number(edge.signal_map[nodeId]);
if (!Number.isFinite(signal))
return;
values.push(clamp((signal + 90) / 55, 0, 1));
labels.push(nodeId + ': ' + signal + ' dBm');
});
}
else if (edge.type === 'batman' && edge.metric_map) {
Object.keys(edge.metric_map).forEach(function(nodeId) {
const metric = edge.metric_map[nodeId] || {};
if (metric.metric_type === 'tq' && Number.isFinite(Number(metric.tq))) {
values.push(clamp(Number(metric.tq) / 255, 0, 1));
labels.push(nodeId + ': TQ ' + metric.tq + '/255');
}
else if (metric.metric_type === 'throughput_mbps' && Number.isFinite(Number(metric.throughput_mbps))) {
values.push(clamp(Number(metric.throughput_mbps) / (Number(metric.throughput_mbps) + 100), 0, 1));
labels.push(nodeId + ': ' + Number(metric.throughput_mbps).toFixed(1) + ' Mbit/s');
}
});
}
else if (edge.type === 'wired' || edge.type === 'manual_wired') {
values.push(1);
labels.push(edge.label || 'Wired');
}
return {
strength: average(values),
asymmetric: values.length > 1 && Math.max.apply(null, values) - Math.min.apply(null, values) > 0.2,
label: labels.join(' / ')
};
}

function forceLayout(nodes, edges, width, height) {
const positions = {};
if (!nodes.length)
return positions;

const cx = width / 2;
const cy = height / 2;
const radius = Math.max(80, Math.min(width, height) * 0.32);
const k = Math.sqrt((width * height) / Math.max(nodes.length, 1));
let temperature = Math.min(width, height) / 9;

nodes.forEach(function(node, index) {
const angle = (Math.PI * 2 * index) / Math.max(nodes.length, 1);
positions[node.id] = {
x: cx + Math.cos(angle) * radius,
y: cy + Math.sin(angle) * radius,
dx: 0,
dy: 0
};
});

for (let iter = 0; iter < 80; iter++) {
nodes.forEach(function(node) {
positions[node.id].dx = 0;
positions[node.id].dy = 0;
});

for (let i = 0; i < nodes.length; i++) {
for (let j = i + 1; j < nodes.length; j++) {
const a = positions[nodes[i].id];
const b = positions[nodes[j].id];
let dx = a.x - b.x;
let dy = a.y - b.y;
let dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
let force = (k * k) / dist;
let fx = (dx / dist) * force;
let fy = (dy / dist) * force;
a.dx += fx;
a.dy += fy;
b.dx -= fx;
b.dy -= fy;
}
}

edges.forEach(function(edge) {
const a = positions[edge.src];
const b = positions[edge.dst];
if (!a || !b)
return;
let dx = a.x - b.x;
let dy = a.y - b.y;
let dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
let force = (dist * dist) / k;
let fx = (dx / dist) * force;
let fy = (dy / dist) * force;
a.dx -= fx;
a.dy -= fy;
b.dx += fx;
b.dy += fy;
});

nodes.forEach(function(node) {
const p = positions[node.id];
p.dx += (cx - p.x) * 0.04;
p.dy += (cy - p.y) * 0.04;
const disp = Math.sqrt(p.dx * p.dx + p.dy * p.dy) || 0.01;
const limited = Math.min(disp, temperature);
p.x += (p.dx / disp) * limited;
p.y += (p.dy / disp) * limited;
p.x = Math.max(30, Math.min(width - 30, p.x));
p.y = Math.max(30, Math.min(height - 30, p.y));
});

temperature *= 0.92;
}

return positions;
}

function summarize(topology) {
return {
nodes: (topology.nodes || []).length,
edges: (topology.edges || []).length,
clients: (topology.clients || []).length
};
}

function renderSVG(topology, opts, state) {
const nodes = topology.nodes || [];
const edges = (topology.edges || []).filter(function(edge) { return edgeVisible(edge, opts); });
const clients = opts.showClients ? (topology.clients || []) : [];
const width = 900;
const height = 520;
const positions = forceLayout(nodes, edges, width, height);
const nodeMap = {};
const clientMap = {};
const edgeMap = {};
const parts = [];

nodes.forEach(function(node) { nodeMap[node.id] = node; });
edges.forEach(function(edge) { edgeMap[edge.id] = edge; });
clients.forEach(function(client) { clientMap[client.id] = client; });

parts.push('<svg class="mesh-topology-svg" width="100%" height="520" viewBox="0 0 900 520">');
parts.push('<defs><marker id="arrow-batman" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto" markerUnits="strokeWidth"><path d="M 0 0 L 10 5 L 0 10 z" fill="#ea580c"></path></marker></defs>');
parts.push('<rect x="0" y="0" width="900" height="520" fill="#f8fafc"></rect>');
parts.push('<g class="edges">');
edges.forEach(function(edge) {
const a = positions[edge.src];
const b = positions[edge.dst];
if (!a || !b)
return;
const color = EDGE_COLORS[edge.type] || '#475569';
const metrics = edgeMetrics(edge);
const strength = metrics.strength == null ? 0.35 : metrics.strength;
const dash = edge.type === 'batman' ? (metrics.asymmetric ? ' stroke-dasharray="2 3"' : ' stroke-dasharray="6 3"') : '';
const widthAttr = (1.5 + strength * 4).toFixed(2);
const opacityAttr = (0.35 + strength * 0.65).toFixed(2);
parts.push('<g class="mesh-edge" data-edge-id="' + escapeHtml(edge.id) + '">');
parts.push('<line x1="' + a.x.toFixed(2) + '" y1="' + a.y.toFixed(2) + '" x2="' + b.x.toFixed(2) + '" y2="' + b.y.toFixed(2) + '" stroke="' + color + '" stroke-width="' + widthAttr + '" stroke-opacity="' + opacityAttr + '"' + dash + '><title>' + escapeHtml(metrics.label || edge.type) + '</title></line>');
if (metrics.label) {
const mx = (a.x + b.x) / 2;
const my = (a.y + b.y) / 2;
parts.push('<text x="' + mx.toFixed(2) + '" y="' + (my - 4).toFixed(2) + '" text-anchor="middle" font-size="9" fill="#334155" stroke="#f8fafc" stroke-width="3" paint-order="stroke">' + escapeHtml(metrics.label.replace(/^.*?: /, '')) + '</text>');
}
parts.push('</g>');
});
parts.push('</g>');
parts.push('<g class="clients">');
const clientGroups = {};
clients.forEach(function(client) {
if (!clientGroups[client.ap_node_id])
clientGroups[client.ap_node_id] = [];
clientGroups[client.ap_node_id].push(client);
});
Object.keys(clientGroups).forEach(function(nodeId) {
const base = positions[nodeId];
if (!base)
return;
clientGroups[nodeId].forEach(function(client, idx) {
const angle = (Math.PI * 2 * idx) / Math.max(clientGroups[nodeId].length, 1);
const cx = base.x + 38 + Math.cos(angle) * 18;
const cy = base.y - 24 + Math.sin(angle) * 18;
parts.push('<g class="mesh-client" data-client-id="' + escapeHtml(client.id) + '">');
parts.push('<circle cx="' + cx.toFixed(2) + '" cy="' + cy.toFixed(2) + '" r="8" fill="#7c3aed" stroke="#ffffff" stroke-width="2"></circle>');
parts.push('<text x="' + cx.toFixed(2) + '" y="' + (cy + 18).toFixed(2) + '" text-anchor="middle" font-size="9" fill="#4c1d95">' + escapeHtml(client.mac.slice(-5)) + '</text>');
parts.push('</g>');
});
});
parts.push('</g>');
parts.push('<g class="nodes">');
nodes.forEach(function(node) {
const p = positions[node.id];
if (!p)
return;
parts.push('<g class="mesh-node" data-node-id="' + escapeHtml(node.id) + '">');
parts.push('<circle cx="' + p.x.toFixed(2) + '" cy="' + p.y.toFixed(2) + '" r="20" fill="' + nodeColor(node) + '" stroke="#ffffff" stroke-width="3"></circle>');
parts.push('<text x="' + p.x.toFixed(2) + '" y="' + (p.y + 4).toFixed(2) + '" text-anchor="middle" font-size="10" fill="#ffffff">' + escapeHtml((node.hostname || node.id).slice(0, 12)) + '</text>');
parts.push('<text x="' + p.x.toFixed(2) + '" y="' + (p.y + 34).toFixed(2) + '" text-anchor="middle" font-size="10" fill="#0f172a">' + escapeHtml((node.hostname || node.id).slice(0, 18)) + '</text>');
parts.push('</g>');
});
parts.push('</g>');
parts.push('</svg>');

state.rendered = {
nodes: nodeMap,
edges: edgeMap,
clients: clientMap,
positions: positions
};

return parts.join('');
}

return view.extend({
handleSave: null,
handleSaveApply: null,
handleReset: null,

load: function() {
return Promise.all([callGetTopology(), callGetNodeStatus()]);
},

render: function(data) {
const self = this;
let summary;
let lastUpdated;
let message;
let graph;
let details;
const state = {
topology: data[0] || {},
status: data[1] || {},
showClients: true,
showWired: true,
showMesh: true,
showBatman: true,
selected: null,
refreshInterval: Math.max(1, (data[0] && data[0].refresh_interval) || 5),
rendered: { nodes: {}, edges: {}, clients: {} }
};

function highlight(kind, id) {
const svg = root.querySelector('svg');
if (!svg)
return;
const activeNodeIds = {};
const activeEdgeIds = {};
const activeClientIds = {};
if (kind === 'node') {
activeNodeIds[id] = true;
Object.keys(state.rendered.edges).forEach(function(edgeId) {
const edge = state.rendered.edges[edgeId];
if (edge.src === id || edge.dst === id)
activeEdgeIds[edgeId] = true;
});
Object.keys(state.rendered.clients).forEach(function(clientId) {
const client = state.rendered.clients[clientId];
if (client.ap_node_id === id)
activeClientIds[clientId] = true;
});
} else if (kind === 'edge') {
const edge = state.rendered.edges[id];
if (!edge)
return;
activeEdgeIds[id] = true;
activeNodeIds[edge.src] = true;
activeNodeIds[edge.dst] = true;
} else if (kind === 'client') {
const client = state.rendered.clients[id];
if (!client)
return;
activeClientIds[id] = true;
activeNodeIds[client.ap_node_id] = true;
}

root.querySelectorAll('.mesh-node, .mesh-edge, .mesh-client').forEach(function(el) {
let keep = false;
if (el.classList.contains('mesh-node'))
keep = !!activeNodeIds[el.getAttribute('data-node-id')];
else if (el.classList.contains('mesh-edge'))
keep = !!activeEdgeIds[el.getAttribute('data-edge-id')];
else if (el.classList.contains('mesh-client'))
keep = !!activeClientIds[el.getAttribute('data-client-id')];
el.style.opacity = keep ? '1' : '0.2';
});
}

function clearHighlight() {
root.querySelectorAll('.mesh-node, .mesh-edge, .mesh-client').forEach(function(el) {
el.style.opacity = '1';
});
}

function renderDetails() {
if (!state.selected) {
details.innerHTML = '<em>Select a node, edge, or client to inspect details.</em>';
return;
}
details.innerHTML = '<pre>' + escapeHtml(JSON.stringify(state.selected, null, 2)) + '</pre>';
}

function bindInteractions() {
root.querySelectorAll('.mesh-node').forEach(function(el) {
const id = el.getAttribute('data-node-id');
el.addEventListener('click', function() {
state.selected = state.rendered.nodes[id];
renderDetails();
});
el.addEventListener('mouseenter', function() { highlight('node', id); });
el.addEventListener('mouseleave', clearHighlight);
});
root.querySelectorAll('.mesh-edge').forEach(function(el) {
const id = el.getAttribute('data-edge-id');
el.addEventListener('click', function() {
state.selected = state.rendered.edges[id];
renderDetails();
});
el.addEventListener('mouseenter', function() { highlight('edge', id); });
el.addEventListener('mouseleave', clearHighlight);
});
root.querySelectorAll('.mesh-client').forEach(function(el) {
const id = el.getAttribute('data-client-id');
el.addEventListener('click', function() {
state.selected = state.rendered.clients[id];
renderDetails();
});
el.addEventListener('mouseenter', function() { highlight('client', id); });
el.addEventListener('mouseleave', clearHighlight);
});
}

function renderGraph() {
if (state.topology.error) {
message.innerHTML = '<div class="alert-message warning">' + escapeHtml(state.topology.error) + '</div>';
graph.innerHTML = '';
summary.textContent = 'No topology data';
lastUpdated.textContent = 'Last updated: unavailable';
renderDetails();
return;
}

const counts = summarize(state.topology);
message.innerHTML = state.topology.warning ? '<div class="alert-message warning">' + escapeHtml(state.topology.warning) + '</div>' : '';
graph.innerHTML = renderSVG(state.topology, state, state);
summary.textContent = counts.nodes + ' nodes, ' + counts.edges + ' links, ' + counts.clients + ' clients';
lastUpdated.textContent = 'Last updated: ' + formatTimestamp(state.topology.timestamp);
renderDetails();
bindInteractions();
}

function toggleButton(label, key) {
const button = E('button', { 'class': 'cbi-button' }, [ label ]);
function sync() {
button.className = state[key] ? 'cbi-button cbi-button-positive' : 'cbi-button';
}
button.addEventListener('click', function(ev) {
ev.preventDefault();
state[key] = !state[key];
sync();
renderGraph();
});
sync();
return button;
}

function refreshData() {
return Promise.all([callGetTopology(), callGetNodeStatus()]).then(function(fresh) {
state.topology = fresh[0] || {};
state.status = fresh[1] || {};
state.refreshInterval = Math.max(1, state.topology.refresh_interval || state.refreshInterval || 5);
renderGraph();
}).catch(function(err) {
message.innerHTML = '<div class="alert-message warning">Refresh failed: ' + escapeHtml(err && err.message ? err.message : err) + '</div>';
});
}

const root = E('div', { 'class': 'mesh-topology-root' }, [
E('style', [
'.mesh-topology-root .toolbar{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;margin-bottom:1rem;}',
'.mesh-topology-root .toolbar-meta{margin-left:auto;color:#475569;display:flex;gap:1rem;flex-wrap:wrap;}',
'.mesh-topology-root .graph-shell{border:1px solid #cbd5e1;border-radius:8px;overflow:hidden;background:#f8fafc;}',
'.mesh-topology-root .details-shell{margin-top:1rem;border:1px solid #cbd5e1;border-radius:8px;background:#fff;padding:1rem;}',
'.mesh-topology-root pre{margin:0;white-space:pre-wrap;word-break:break-word;}',
'.mesh-topology-root .alert-message{padding:.75rem 1rem;margin-bottom:1rem;border-radius:6px;background:#fef3c7;color:#92400e;}',
'.mesh-topology-root svg text{font-family:sans-serif;user-select:none;}',
'.mesh-topology-root .mesh-node,.mesh-topology-root .mesh-edge,.mesh-topology-root .mesh-client{cursor:pointer;transition:opacity .15s ease;}'
].join('')),
E('div', { 'class': 'toolbar' }, [
toggleButton('Clients', 'showClients'),
toggleButton('Wired', 'showWired'),
toggleButton('Wi-Fi Mesh', 'showMesh'),
toggleButton('BATMAN', 'showBatman'),
E('div', { 'class': 'toolbar-meta' }, [
(summary = E('span', [ '' ])),
(lastUpdated = E('span', [ '' ]))
])
]),
(message = E('div')),
E('div', { 'class': 'graph-shell' }, [ (graph = E('div')) ]),
E('div', { 'class': 'details-shell' }, [
E('h3', [ 'Details' ]),
(details = E('div'))
])
]);

renderGraph();
poll.add(function() { return refreshData(); }, state.refreshInterval);

self._meshTopologyState = state;
return root;
}
});
