'use strict';
'require rpc';
'require view';
'require poll';

const callGetTopology = rpc.declare({ object: 'luci.mesh-topology', method: 'get_topology' });
const callGetNodeStatus = rpc.declare({ object: 'luci.mesh-topology', method: 'get_node_status' });

// ── Constants ─────────────────────────────────────────────────────────────────

const EDGE_COLORS = {
    wired: '#3b82f6',
    manual_wired: '#60a5fa',
    mesh_80211s: '#22c55e',
    batman: '#f97316'
};
const DISTANCE_SCALE = 1 / 3;

// ── Utilities ─────────────────────────────────────────────────────────────────

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatTimestamp(epoch) {
    if (!epoch) return 'n/a';
    try { return new Date(epoch * 1000).toLocaleString(); }
    catch (e) { return String(epoch); }
}

function nodeColor(node) {
    if (node.error) return 'var(--error-color-high)';
    if (node.stale) return 'var(--text-color-low)';
    return 'var(--primary-color-high)';
}

function edgeVisible(edge, opts) {
    if ((edge.type === 'wired' || edge.type === 'manual_wired') && !opts.showWired) return false;
    if (edge.type === 'mesh_80211s' && !opts.showMesh) return false;
    if (edge.type === 'batman' && !opts.showBatman) return false;
    return true;
}

function isWiredClient(client) {
    return client.connection_type === 'wired' || client.is_wired === true;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function average(values) {
    if (!values.length) return null;
    return values.reduce(function(sum, v) { return sum + v; }, 0) / values.length;
}

function edgeMetrics(edge) {
    const values = [];
    const labels = [];
    if (edge.type === 'mesh_80211s' && edge.signal_map) {
        Object.keys(edge.signal_map).forEach(function(nodeId) {
            const rawSignal = edge.signal_map[nodeId];
            if (rawSignal == null || rawSignal === '') return;
            const signal = Number(rawSignal);
            if (!Number.isFinite(signal)) return;
            values.push(clamp((signal + 90) / 55, 0, 1));
            labels.push(nodeId + ': ' + signal + ' dBm');
        });
    } else if (edge.type === 'batman' && edge.metric_map) {
        Object.keys(edge.metric_map).forEach(function(nodeId) {
            const metric = edge.metric_map[nodeId] || {};
            if (metric.metric_type === 'tq' && metric.tq != null &&
                metric.tq !== '' && Number.isFinite(Number(metric.tq))) {
                values.push(clamp(Number(metric.tq) / 255, 0, 1));
                labels.push(nodeId + ': TQ ' + metric.tq + '/255');
            } else if (metric.metric_type === 'throughput_mbps' &&
                       metric.throughput_mbps != null && metric.throughput_mbps !== '' &&
                       Number.isFinite(Number(metric.throughput_mbps))) {
                const mbps = Number(metric.throughput_mbps);
                values.push(clamp(mbps / (mbps + 100), 0, 1));
                labels.push(nodeId + ': ' + mbps.toFixed(1) + ' Mbit/s');
            }
        });
    } else if (edge.type === 'wired' || edge.type === 'manual_wired') {
        values.push(1);
        labels.push(edge.label || 'Wired');
    }
    return {
        strength: average(values),
        asymmetric: values.length > 1 &&
            Math.max.apply(null, values) - Math.min.apply(null, values) > 0.2,
        label: labels.join(' / ')
    };
}

// ── D3 Loader ─────────────────────────────────────────────────────────────────
// Loads vendored bundle exactly once; deduplicates concurrent callers;
// never touches the network (uses L.resource → /luci-static/…).

var _d3Promise = null;

function loadD3() {
    if (window.d3) return Promise.resolve(window.d3);
    if (_d3Promise) return _d3Promise;
    _d3Promise = new Promise(function(resolve, reject) {
        const script = document.createElement('script');
        script.src = L.resource('mesh-topology/d3.min.js');
        script.onload = function() {
            if (window.d3) {
                resolve(window.d3);
            } else {
                _d3Promise = null;
                reject(new Error('D3 script loaded but window.d3 is undefined'));
            }
        };
        script.onerror = function() {
            _d3Promise = null;
            reject(new Error('Failed to load vendored D3: ' + script.src));
        };
        (document.head || document.documentElement).appendChild(script);
    });
    return _d3Promise;
}

// ── Structural Signature ──────────────────────────────────────────────────────
// Reheat the simulation only when topology structure changes; metric or
// timestamp-only changes produce an identical signature and skip reheat.

function structureSignature(topology, opts) {
    const nodes = (topology.nodes || [])
        .map(function(n) { return n.id; }).sort().join(',');
    const clients = opts.showClients
        ? (topology.clients || [])
              .map(function(c) { return c.id + '@' + c.ap_node_id; }).sort().join(',')
        : '';
    const edges = (topology.edges || [])
        .filter(function(e) { return edgeVisible(e, opts); })
        .map(function(e) {
            const a = e.src < e.dst ? e.src : e.dst;
            const b = e.src < e.dst ? e.dst : e.src;
            return e.type + ':' + a + '>' + b;
        }).sort().join(',');
    return nodes + '|' + clients + '|' + edges + '|' +
        (opts.qualitySpacing ? 'quality' : 'uniform');
}

function rssiDistance(signal, nearDistance, farDistance) {
    if (signal == null || signal === '' || !Number.isFinite(Number(signal)))
        return (nearDistance + farDistance) / 2;
    const strength = clamp((Number(signal) + 90) / 60, 0, 1);
    return farDistance - strength * (farDistance - nearDistance);
}

function pairDistance(edges, qualitySpacing) {
    if (!qualitySpacing) return 600 * DISTANCE_SCALE;

    const wirelessStrengths = [];
    let hasWired = false;
    edges.forEach(function(edge) {
        if (edge.type === 'wired' || edge.type === 'manual_wired') {
            hasWired = true;
            return;
        }
        if (edge.type !== 'mesh_80211s' && edge.type !== 'batman') return;
        const strength = edgeMetrics(edge).strength;
        if (strength != null) wirelessStrengths.push(strength);
    });

    if (wirelessStrengths.length)
        return (800 - average(wirelessStrengths) * 400) * DISTANCE_SCALE;
    return (hasWired ? 400 : 600) * DISTANCE_SCALE;
}

function clientDistance(client, qualitySpacing) {
    if (isWiredClient(client)) return 200 * DISTANCE_SCALE;
    return (qualitySpacing ? rssiDistance(client.signal, 200, 500) : 350) *
        DISTANCE_SCALE;
}

// ── Position Persistence ──────────────────────────────────────────────────────
// Best-effort localStorage; never a hard dependency; degrades gracefully.

function savePositions(hostKey, posMap) {
    try {
        const data = {};
        Object.keys(posMap).forEach(function(k) {
            const p = posMap[k];
            if (p && Number.isFinite(p.x) && Number.isFinite(p.y))
                data[k] = { x: Math.round(p.x), y: Math.round(p.y), fixed: p.fixed === true };
        });
        localStorage.setItem('mesh-topo-pos:' + hostKey, JSON.stringify(data));
    } catch (e) { /* quota exceeded or unavailable */ }
}

function loadPositions(hostKey) {
    try {
        const raw = localStorage.getItem('mesh-topo-pos:' + hostKey);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) { return {}; }
}

// ── D3 Renderer ───────────────────────────────────────────────────────────────
// One persistent SVG; keyed D3 joins; no innerHTML replacement on refresh.

function createRenderer(d3, container, topology0, opts0, onSelectCb) {
    let svgW = 900, svgH = 520;
    let svg, zoomG, edgesG, clientLinksG, clientsG, nodesG;
    let zoomBehavior, drag;
    let sim;
    let destroyed = false;
    let resizeObserver = null;
    let saveTimer = null;

    // allObjCache survives structural updates so positions persist across
    // filter toggles and through client show/hide cycles.
    const allObjCache = {};
    const pairLinkCache = {};
    const clientLinkCache = {};
    let nodeObjMap = {};           // currently visible nodes/clients keyed by sim-id
    let simNodes = [], simLinks = [], edgeData = [];
    let nodeDataMap = {}, clientDataMap = {}, edgeDataMap = {};

    let opts = opts0;
    let lastSig = '';
    const hostKey = (topology0 && topology0.local_node_id) || 'default';
    const savedPos = loadPositions(hostKey);

    // ── geometry ──

    function measure() {
        const r = container.getBoundingClientRect();
        svgW = Math.max(600, Math.round(r.width || 900));
        svgH = Math.max(400, Math.round(r.height || 520));
    }

    // ── data building ──

    function buildSimData(topology) {
        const nodes = topology.nodes || [];
        const visClients = opts.showClients ? (topology.clients || []) : [];
        const visEdges = (topology.edges || []).filter(function(e) { return edgeVisible(e, opts); });

        const newNodeDataMap = {}, newClientDataMap = {}, newEdgeDataMap = {};
        const newNodeObjMap = {};

        nodes.forEach(function(node) {
            newNodeDataMap[node.id] = node;
            const key = 'node:' + node.id;
            let obj = allObjCache[key];
            if (obj) {
                obj.data = node;
            } else {
                const sp = savedPos[key];
                obj = {
                    id: key, kind: 'ap', data: node,
                    x: sp ? sp.x : svgW / 2 + (Math.random() - 0.5) * 300,
                    y: sp ? sp.y : svgH / 2 + (Math.random() - 0.5) * 200
                };
                if (sp && sp.fixed) { obj.fx = sp.x; obj.fy = sp.y; }
                allObjCache[key] = obj;
            }
            newNodeObjMap[key] = obj;
        });

        visClients.forEach(function(client) {
            newClientDataMap[client.id] = client;
            const key = 'client:' + client.id;
            let obj = allObjCache[key];
            if (obj) {
                obj.data = client;
            } else {
                const sp = savedPos[key];
                const apObj = newNodeObjMap['node:' + client.ap_node_id];
                const angle = Math.random() * Math.PI * 2;
                const dist = 90 + Math.random() * 40;
                obj = {
                    id: key, kind: 'client', data: client,
                    x: sp ? sp.x : (apObj ? apObj.x + Math.cos(angle) * dist
                                           : svgW / 2 + (Math.random() - 0.5) * 200),
                    y: sp ? sp.y : (apObj ? apObj.y + Math.sin(angle) * dist
                                           : svgH / 2 + (Math.random() - 0.5) * 200)
                };
                if (sp && sp.fixed) { obj.fx = sp.x; obj.fy = sp.y; }
                allObjCache[key] = obj;
            }
            newNodeObjMap[key] = obj;
        });

        visEdges.forEach(function(edge) { newEdgeDataMap[edge.id] = edge; });

        nodeObjMap    = newNodeObjMap;
        nodeDataMap   = newNodeDataMap;
        clientDataMap = newClientDataMap;
        edgeDataMap   = newEdgeDataMap;
        edgeData      = visEdges;

        simNodes = Object.keys(nodeObjMap).map(function(k) { return nodeObjMap[k]; });

        // One layout link per AP pair prevents parallel wired, mesh and BATMAN
        // overlays from applying duplicate attraction.
        const pairGroups = {};
        simLinks = [];
        visEdges.forEach(function(edge) {
            const a  = edge.src < edge.dst ? edge.src : edge.dst;
            const b  = edge.src < edge.dst ? edge.dst : edge.src;
            const pk = a + '|' + b;
            if (!pairGroups[pk]) {
                pairGroups[pk] = { a: a, b: b, edges: [] };
            }
            pairGroups[pk].edges.push(edge);
        });
        let distanceChanged = false;
        Object.keys(pairGroups).forEach(function(pk) {
            const group = pairGroups[pk];
            const so = nodeObjMap['node:' + group.a];
            const to = nodeObjMap['node:' + group.b];
            if (!so || !to) return;
            const desired = pairDistance(group.edges, opts.qualitySpacing);
            let link = pairLinkCache[pk];
            if (!link) {
                link = {
                    id: pk,
                    source: so,
                    target: to,
                    layoutOnly: true,
                    targetDistance: desired,
                    qualitySpacing: opts.qualitySpacing
                };
                pairLinkCache[pk] = link;
            } else {
                link.source = so;
                link.target = to;
                const delta = desired - link.targetDistance;
                if (link.qualitySpacing !== opts.qualitySpacing) {
                    link.targetDistance = desired;
                    link.qualitySpacing = opts.qualitySpacing;
                    distanceChanged = true;
                } else if (Math.abs(delta) >= 8) {
                    link.targetDistance += delta * 0.2;
                    distanceChanged = true;
                }
            }
            link.layoutStrength = group.edges.some(function(edge) {
                return edge.type !== 'wired' && edge.type !== 'manual_wired';
            }) ? 0.35 : 0.2;
            simLinks.push(link);
        });

        // Client-AP association links
        visClients.forEach(function(client) {
            const co = nodeObjMap['client:' + client.id];
            const ao = nodeObjMap['node:' + client.ap_node_id];
            if (!co || !ao) return;
            const desired = clientDistance(client, opts.qualitySpacing);
            let link = clientLinkCache[client.id];
            if (!link) {
                link = {
                    id: 'association:' + client.id,
                    source: co,
                    target: ao,
                    isClient: true,
                    targetDistance: desired,
                    qualitySpacing: opts.qualitySpacing
                };
                clientLinkCache[client.id] = link;
            } else {
                link.source = co;
                link.target = ao;
                const delta = desired - link.targetDistance;
                if (link.qualitySpacing !== opts.qualitySpacing) {
                    link.targetDistance = desired;
                    link.qualitySpacing = opts.qualitySpacing;
                    distanceChanged = true;
                } else if (Math.abs(delta) >= 8) {
                    link.targetDistance += delta * 0.2;
                    distanceChanged = true;
                }
            }
            link.layoutStrength = isWiredClient(client) ? 0.5 : 0.35;
            simLinks.push(link);
        });
        return distanceChanged;
    }

    // ── drag factory ──

    function makeDrag() {
        return d3.drag()
            .on('start', function(event, d) {
                d._wasDragged = false;
                if (!event.active) sim.alphaTarget(0.3).restart();
                d.fx = d.x;
                d.fy = d.y;
            })
            .on('drag', function(event, d) {
                d._wasDragged = true;
                d.fx = event.x;
                d.fy = event.y;
            })
            .on('end', function(event, d) {
                // Keep node fixed at dragged position; double-click releases it.
                if (!event.active) sim.alphaTarget(0);
            });
    }

    // ── simulation tick ──

    function tick() {
        if (destroyed) return;
        const margin = 30;
        simNodes.forEach(function(d) {
            d.x = clamp(d.x, margin, svgW - margin);
            d.y = clamp(d.y, margin, svgH - margin);
            if (d.fx != null) d.fx = d.x;
            if (d.fy != null) d.fy = d.y;
        });

        // Update edge lines (positions come from nodeObjMap so they survive
        // structural rebuilds without rebinding the selection).
        edgesG.selectAll('.mesh-edge').each(function(d) {
            const s = nodeObjMap['node:' + d.src];
            const t = nodeObjMap['node:' + d.dst];
            if (!s || !t) return;
            const g = d3.select(this);
            g.select('.edge-line')
                .attr('x1', s.x).attr('y1', s.y)
                .attr('x2', t.x).attr('y2', t.y);
            g.select('.edge-label')
                .attr('x', (s.x + t.x) / 2)
                .attr('y', (s.y + t.y) / 2 - 4);
        });

        clientLinksG.selectAll('.client-link')
            .attr('x1', function(d) { return d.source.x; })
            .attr('y1', function(d) { return d.source.y; })
            .attr('x2', function(d) { return d.target.x; })
            .attr('y2', function(d) { return d.target.y; });

        clientsG.selectAll('.mesh-client')
            .attr('transform', function(d) { return 'translate(' + d.x + ',' + d.y + ')'; })
            .each(function(d) {
                const apObj = nodeObjMap['node:' + d.data.ap_node_id];
                const label = (d.data.hostname && d.data.hostname !== d.data.mac)
                    ? d.data.hostname : d.data.mac;
                const displayLength = Math.min(label.length, 20);
                const labelWidth = displayLength * 6.5;
                let toRight = !apObj || d.x >= apObj.x;
                if (toRight && d.x + 11 + labelWidth > svgW - 6)
                    toRight = false;
                else if (!toRight && d.x - 11 - labelWidth < 6)
                    toRight = true;
                d3.select(this).select('text')
                    .attr('x', toRight ? 11 : -11)
                    .attr('text-anchor', toRight ? 'start' : 'end');
            });

        nodesG.selectAll('.mesh-node')
            .attr('transform', function(d) { return 'translate(' + d.x + ',' + d.y + ')'; });

        // Throttled position save (once the simulation has settled).
        if (sim.alpha() < 0.02 && !saveTimer) {
            saveTimer = setTimeout(function() {
                saveTimer = null;
                if (!destroyed) persistPositions();
            }, 1500);
        }
    }

    function persistPositions() {
        const posMap = {};
        simNodes.forEach(function(d) {
            posMap[d.id] = { x: d.x, y: d.y, fixed: d.fx != null };
        });
        savePositions(hostKey, posMap);
    }

    // ── highlight ──

    function doHighlight(kind, id) {
        const activeNodes = {}, activeEdges = {}, activeClients = {};
        if (kind === 'node') {
            activeNodes[id] = true;
            edgeData.forEach(function(e) {
                if (e.src === id || e.dst === id) {
                    activeEdges[e.id] = true;
                    activeNodes[e.src] = true;
                    activeNodes[e.dst] = true;
                }
            });
            Object.keys(clientDataMap).forEach(function(cid) {
                if (clientDataMap[cid].ap_node_id === id) activeClients[cid] = true;
            });
        } else if (kind === 'edge') {
            const edge = edgeDataMap[id];
            if (!edge) return;
            activeEdges[id] = true;
            activeNodes[edge.src] = true;
            activeNodes[edge.dst] = true;
        } else if (kind === 'client') {
            const cl = clientDataMap[id];
            if (!cl) return;
            activeClients[id] = true;
            activeNodes[cl.ap_node_id] = true;
        }
        nodesG.selectAll('.mesh-node').style('opacity', function(d) {
            return activeNodes[d.data.id] ? 1 : 0.15;
        });
        edgesG.selectAll('.mesh-edge').style('opacity', function(d) {
            return activeEdges[d.id] ? 1 : 0.1;
        });
        clientsG.selectAll('.mesh-client').style('opacity', function(d) {
            return activeClients[d.data.id] ? 1 : 0.15;
        });
        clientLinksG.selectAll('.client-link').style('opacity', function(d) {
            return activeClients[d.source.data.id] ? 0.5 : 0.04;
        });
    }

    function doClearHighlight() {
        nodesG.selectAll('.mesh-node').style('opacity', null);
        edgesG.selectAll('.mesh-edge').style('opacity', null);
        clientsG.selectAll('.mesh-client').style('opacity', null);
        clientLinksG.selectAll('.client-link').style('opacity', null);
    }

    // ── D3 keyed joins ──

    function updateJoins() {
        const apNodes     = simNodes.filter(function(d) { return d.kind === 'ap'; });
        const clientNodes = simNodes.filter(function(d) { return d.kind === 'client'; });
        const clLinkData  = simLinks.filter(function(l) { return l.isClient; });

        // ── AP→AP rendered edges (all edge types, keyed by edge.id) ──
        const edgeSel = edgesG.selectAll('.mesh-edge')
            .data(edgeData, function(d) { return d.id; });
        const edgeEnter = edgeSel.enter().append('g')
            .attr('class', 'mesh-edge')
            .style('cursor', 'pointer');
        edgeEnter.append('line').attr('class', 'edge-line');
        edgeEnter.append('text').attr('class', 'edge-label')
            .attr('text-anchor', 'middle').attr('font-size', 9)
            .attr('fill', 'var(--text-color-high)')
            .attr('stroke', 'var(--background-color-medium)')
            .attr('stroke-width', 3).attr('paint-order', 'stroke');
        edgeEnter.append('title');
        edgeSel.exit().remove();
        const edgeMerge = edgeEnter.merge(edgeSel);
        edgeMerge.each(function(d) {
            const m     = edgeMetrics(d);
            const str   = m.strength == null ? 0.35 : m.strength;
            const color = EDGE_COLORS[d.type] || '#475569';
            const g     = d3.select(this);
            const line  = g.select('.edge-line')
                .attr('stroke', color)
                .attr('stroke-width',   (1.5 + str * 4).toFixed(2))
                .attr('stroke-opacity', (0.35 + str * 0.65).toFixed(2));
            if (d.type === 'batman') {
                line.attr('stroke-dasharray', m.asymmetric ? '2 3' : '6 3')
                    .attr('marker-end', 'url(#arrow-batman)');
            } else {
                line.attr('stroke-dasharray', null).attr('marker-end', null);
            }
            g.select('title').text(m.label || d.type);
            const showLabel = opts.showLinkLabels && !!m.label;
            g.select('.edge-label')
                .style('display', showLabel ? null : 'none')
                .text(showLabel ? m.label.replace(/^[^:]+: /, '') : '');
        });
        edgeMerge
            .on('click', function(event, d) {
                if (d._wasDragged) return;
                event.stopPropagation();
                if (onSelectCb) onSelectCb('edge', d);
            })
            .on('mouseenter', function(event, d) { doHighlight('edge', d.id); })
            .on('mouseleave', doClearHighlight);

        // ── Client association lines (keyed by source+target id pair) ──
        const clLinkSel = clientLinksG.selectAll('.client-link')
            .data(clLinkData, function(d) { return d.source.id + ':' + d.target.id; });
        clLinkSel.enter().append('line')
            .attr('class', 'client-link')
            .attr('stroke-width', 1)
            .attr('stroke-opacity', 0.18)
            .merge(clLinkSel)
            .attr('stroke', function(d) {
                return isWiredClient(d.source.data) ? '#22d3ee' : '#a78bfa';
            });
        clLinkSel.exit().remove();

        // ── Client circles (keyed by sim node id) ──
        const clientSel = clientsG.selectAll('.mesh-client')
            .data(clientNodes, function(d) { return d.id; });
        const clientEnter = clientSel.enter().append('g')
            .attr('class', 'mesh-client')
            .style('cursor', 'pointer');
        clientEnter.append('circle').attr('r', 8)
            .attr('stroke', 'var(--background-color-high)').attr('stroke-width', 2);
        clientEnter.append('text')
            .attr('dy', '0.35em').attr('font-size', 10)
            .attr('fill', 'var(--text-color-high)')
            .attr('stroke', 'var(--background-color-medium)')
            .attr('stroke-width', 3).attr('paint-order', 'stroke');
        clientEnter.append('title');
        clientSel.exit().remove();
        const clientMerge = clientEnter.merge(clientSel);
        clientMerge.each(function(d) {
            const c     = d.data;
            const wired = isWiredClient(c);
            const label = (c.hostname && c.hostname !== c.mac) ? c.hostname : c.mac;
            const disp  = label.length > 20 ? label.slice(0, 17) + '\u2026' : label;
            const g     = d3.select(this);
            // Wired clients: cyan; Wi-Fi clients: purple
            g.select('circle').attr('fill', wired ? '#0891b2' : '#7c3aed');
            g.select('text').text(disp)
                .attr('x', 11).attr('text-anchor', 'start');
            g.select('title').text(
                label + (wired ? ' [wired]' : ' [wifi]') + ' \u2192 ' + c.ap_node_id
            );
        });
        clientMerge.call(drag)
            .on('click', function(event, d) {
                if (d._wasDragged) return;
                event.stopPropagation();
                if (onSelectCb) onSelectCb('client', d.data);
            })
            .on('dblclick', function(event, d) {
                event.stopPropagation();
                d.fx = null; d.fy = null;
                sim.alpha(0.1).restart();
            })
            .on('mouseenter', function(event, d) { doHighlight('client', d.data.id); })
            .on('mouseleave', doClearHighlight);

        // ── AP node circles (drawn on top, keyed by sim node id) ──
        const nodeSel = nodesG.selectAll('.mesh-node')
            .data(apNodes, function(d) { return d.id; });
        const nodeEnter = nodeSel.enter().append('g')
            .attr('class', 'mesh-node')
            .style('cursor', 'pointer');
        nodeEnter.append('circle').attr('r', 20)
            .attr('stroke', 'var(--background-color-high)').attr('stroke-width', 3);
        nodeEnter.append('text')
            .attr('text-anchor', 'middle').attr('dy', '0.35em')
            .attr('font-size', 10).attr('fill', 'var(--on-primary-color)')
            .attr('pointer-events', 'none');
        nodeEnter.append('title');
        nodeSel.exit().remove();
        const nodeMerge = nodeEnter.merge(nodeSel);
        nodeMerge.each(function(d) {
            const n = d.data;
            const g = d3.select(this);
            g.select('circle').attr('fill', nodeColor(n));
            g.select('text').text((n.hostname || n.id).slice(0, 12));
            g.select('title').text(n.hostname || n.id);
        });
        nodeMerge.call(drag)
            .on('click', function(event, d) {
                if (d._wasDragged) return;
                event.stopPropagation();
                if (onSelectCb) onSelectCb('node', d.data);
            })
            .on('dblclick', function(event, d) {
                event.stopPropagation();
                d.fx = null; d.fy = null;
                sim.alpha(0.1).restart();
            })
            .on('mouseenter', function(event, d) { doHighlight('node', d.data.id); })
            .on('mouseleave', doClearHighlight);
    }

    // ── Public API ──

    return {
        init: function() {
            measure();

            // Build persistent SVG (never replaced on refresh)
            const svgSel = d3.select(container).append('svg')
                .attr('class', 'mesh-topology-svg')
                .attr('width', '100%').attr('height', '100%');
            svg = svgSel;

            const defs = svgSel.append('defs');
            defs.append('marker')
                .attr('id', 'arrow-batman')
                .attr('markerWidth', 6).attr('markerHeight', 6)
                .attr('refX', 5.5).attr('refY', 3)
                .attr('orient', 'auto').attr('markerUnits', 'userSpaceOnUse')
                .append('path').attr('d', 'M 0 0 L 6 3 L 0 6 z').attr('fill', EDGE_COLORS.batman);

            // Zoom group: all graph content lives here
            zoomG        = svgSel.append('g').attr('class', 'zoom-layer');
            edgesG       = zoomG.append('g').attr('class', 'edges');
            clientLinksG = zoomG.append('g').attr('class', 'client-links');
            clientsG     = zoomG.append('g').attr('class', 'clients');
            nodesG       = zoomG.append('g').attr('class', 'nodes');

            zoomBehavior = d3.zoom().scaleExtent([0.35, 3])
                .on('zoom', function(event) { zoomG.attr('transform', event.transform); });
            svgSel.call(zoomBehavior);

            // Background click clears selection
            svgSel.on('click', function(event) {
                if (event.target === svgSel.node()) {
                    if (onSelectCb) onSelectCb(null, null);
                }
            });

            buildSimData(topology0);
            lastSig = structureSignature(topology0, opts);
            drag    = makeDrag();

            sim = d3.forceSimulation(simNodes)
                .force('link', d3.forceLink(simLinks).id(function(d) { return d.id; })
                    .distance(function(l) { return l.targetDistance; })
                    .strength(function(l) { return l.layoutStrength; }))
                .force('charge', d3.forceManyBody()
                    .strength(function(d) { return d.kind === 'ap' ? -900 : -120; }))
                .force('collision', d3.forceCollide()
                    .radius(function(d) { return d.kind === 'ap' ? 58 : 48; }))
                .force('center', d3.forceCenter(svgW / 2, svgH / 2).strength(0.04))
                .on('tick', tick);

            updateJoins();
            sim.alpha(1).restart();

            // ResizeObserver: update center force and gently rewarm on size change.
            if (typeof ResizeObserver !== 'undefined') {
                resizeObserver = new ResizeObserver(function() {
                    if (destroyed) return;
                    const oldW = svgW, oldH = svgH;
                    measure();
                    if (Math.abs(svgW - oldW) < 8 && Math.abs(svgH - oldH) < 8) return;
                    sim.force('center', d3.forceCenter(svgW / 2, svgH / 2).strength(0.04));
                    sim.alpha(0.1).restart();
                });
                resizeObserver.observe(container);
            }
        },

        // Called on every poll tick.  Skips reheat when only metrics changed.
        update: function(topology, newOpts) {
            if (destroyed) return;
            opts = newOpts;
            const newSig = structureSignature(topology, opts);
            const structuralChange = newSig !== lastSig;
            lastSig = newSig;

            const distanceChanged = buildSimData(topology);
            updateJoins();

            if (structuralChange) {
                sim.nodes(simNodes);
                sim.force('link').links(simLinks);
                sim.alpha(0.5).restart();
            } else if (distanceChanged) {
                // Reinitialize cached link distances, then move only enough to
                // follow meaningful quality changes without five-second jumps.
                sim.force('link').distance(function(l) {
                    return l.targetDistance;
                }).strength(function(l) {
                    return l.layoutStrength;
                });
                sim.alpha(0.04).restart();
            }
            // Non-structural updates (metrics, colors, label text) were handled
            // inside updateJoins() via the merge path — no position reset needed.
        },

        destroy: function() {
            destroyed = true;
            if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
            if (sim) { persistPositions(); sim.stop(); }
            if (resizeObserver) resizeObserver.disconnect();
        }
    };
}

// ── LuCI View ─────────────────────────────────────────────────────────────────

return view.extend({
    handleSave: null,
    handleSaveApply: null,
    handleReset: null,

    load: function() {
        return Promise.all([callGetTopology(), callGetNodeStatus()]);
    },

    render: function(data) {
        const self = this;
        let renderer = null;

        const state = {
            topology:        data[0] || {},
            status:          data[1] || {},
            showClients:     true,
            showWired:       true,
            showMesh:        true,
            showBatman:      true,
            showLinkLabels:  false,
            qualitySpacing:  true,
            selected:        null,
            selectedKind:    null,
            refreshInterval: Math.max(1, (data[0] && data[0].refresh_interval) || 5)
        };

        let summary, lastUpdated, message, graph, details, layout, detailsShell;

        function getOpts() {
            return {
                showClients:    state.showClients,
                showWired:      state.showWired,
                showMesh:       state.showMesh,
                showBatman:     state.showBatman,
                showLinkLabels: state.showLinkLabels,
                qualitySpacing: state.qualitySpacing
            };
        }

        function updateSummary() {
            const topo = state.topology;
            const n = (topo.nodes   || []).length;
            const e = (topo.edges   || []).length;
            const c = (topo.clients || []).length;
            summary.textContent    = n + ' nodes, ' + e + ' links, ' + c + ' clients';
            lastUpdated.textContent = 'Last updated: ' + formatTimestamp(topo.timestamp);
        }

        function updateMessage() {
            if (state.topology.error) {
                message.innerHTML =
                    '<div class="alert-message warning">' +
                    escapeHtml(state.topology.error) + '</div>';
            } else if (state.topology.warning) {
                message.innerHTML =
                    '<div class="alert-message warning">' +
                    escapeHtml(state.topology.warning) + '</div>';
            } else {
                message.innerHTML = '';
            }
        }

        function renderDetails() {
            const open = !!state.selected;
            layout.classList.toggle('details-open', open);
            detailsShell.hidden = !open;
            if (!state.selected) { details.innerHTML = ''; return; }
            details.innerHTML =
                '<pre>' + escapeHtml(JSON.stringify(state.selected, null, 2)) + '</pre>';
        }

        function onSelect(kind, obj) {
            state.selected = obj;
            state.selectedKind = kind;
            renderDetails();
        }

        function refreshSelection() {
            if (!state.selected || !state.selectedKind) return;
            const id = state.selected.id;
            let records = [];
            if (state.selectedKind === 'node')
                records = state.topology.nodes || [];
            else if (state.selectedKind === 'edge')
                records = state.topology.edges || [];
            else if (state.selectedKind === 'client')
                records = state.topology.clients || [];
            state.selected = records.filter(function(record) {
                return record.id === id;
            })[0] || null;
            if (!state.selected) state.selectedKind = null;
        }

        function applyOpts() {
            updateSummary();
            updateMessage();
            if (renderer) renderer.update(state.topology, getOpts());
        }

        function toggleButton(label, key) {
            const button = E('button', { 'class': 'cbi-button' }, [ label ]);
            function sync() {
                button.className = state[key]
                    ? 'cbi-button cbi-button-positive' : 'cbi-button';
            }
            button.addEventListener('click', function(ev) {
                ev.preventDefault();
                state[key] = !state[key];
                sync();
                applyOpts();
            });
            sync();
            return button;
        }

        function refreshData() {
            return Promise.all([callGetTopology(), callGetNodeStatus()])
                .then(function(fresh) {
                    state.topology = fresh[0] || {};
                    state.status   = fresh[1] || {};
                    state.refreshInterval = Math.max(
                        1, state.topology.refresh_interval || state.refreshInterval || 5
                    );
                    refreshSelection();
                    updateSummary();
                    updateMessage();
                    renderDetails();
                    if (renderer) renderer.update(state.topology, getOpts());
                })
                .catch(function(err) {
                    message.innerHTML =
                        '<div class="alert-message warning">Refresh failed: ' +
                        escapeHtml(err && err.message ? err.message : String(err)) +
                        '</div>';
                });
        }

        const root = E('div', { 'class': 'mesh-topology-root' }, [
            E('style', [
                '.mesh-topology-root{height:calc(100vh - 5rem);min-height:600px;' +
                    'display:flex;flex-direction:column;}',
                '.mesh-topology-root .toolbar{display:flex;gap:.5rem;' +
                    'align-items:center;flex-wrap:wrap;margin-bottom:1rem;}',
                '.mesh-topology-root .toolbar-meta{margin-left:auto;color:var(--text-color-medium);' +
                    'display:flex;gap:1rem;flex-wrap:wrap;}',
                '.mesh-topology-root .layout-note{margin:-.4rem 0 .6rem;' +
                    'color:var(--text-color-medium);font-size:.85rem;}',
                '.mesh-topology-root .layout-shell{display:grid;' +
                    'grid-template-columns:minmax(0,1fr);gap:1rem;flex:1;min-height:0;}',
                '.mesh-topology-root .layout-shell.details-open{' +
                    'grid-template-columns:minmax(0,4fr) minmax(16rem,1fr);}',
                '.mesh-topology-root .graph-shell{height:100%;min-height:0;' +
                    'border:1px solid var(--border-color-medium);border-radius:8px;' +
                    'overflow:hidden;background:var(--background-color-medium);}',
                '.mesh-topology-root .graph-shell>div{display:block;width:100%;height:100%;}',
                '.mesh-topology-root .mesh-topology-svg{display:block;width:100%;height:100%;}',
                '.mesh-topology-root .details-shell{display:none;min-width:0;overflow:auto;' +
                    'border:1px solid var(--border-color-medium);border-radius:8px;' +
                    'background:var(--background-color-high);color:var(--text-color-high);padding:.75rem;}',
                '.mesh-topology-root .details-open .details-shell{display:block;}',
                '.mesh-topology-root .details-heading{display:flex;align-items:center;' +
                    'justify-content:space-between;gap:.5rem;}',
                '.mesh-topology-root pre{margin:0;white-space:pre-wrap;word-break:break-word;' +
                    'color:var(--text-color-high);}',
                '.mesh-topology-root .alert-message{padding:.75rem 1rem;margin-bottom:1rem;' +
                    'border-radius:6px;background:var(--warn-color-low);color:var(--on-warn-color);}',
                '.mesh-topology-root svg text{font-family:sans-serif;user-select:none;}',
                '.mesh-topology-root .mesh-node,.mesh-topology-root .mesh-edge,' +
                    '.mesh-topology-root .mesh-client{transition:opacity .15s ease;}',
                '@media (max-width:900px){.mesh-topology-root .layout-shell.details-open{' +
                    'grid-template-columns:1fr;grid-template-rows:minmax(0,4fr) minmax(10rem,1fr);}}'
            ].join('')),
            E('div', { 'class': 'toolbar' }, [
                toggleButton('Clients',      'showClients'),
                toggleButton('Wired',        'showWired'),
                toggleButton('Wi-Fi Mesh',   'showMesh'),
                toggleButton('BATMAN',       'showBatman'),
                toggleButton('Link metrics', 'showLinkLabels'),
                toggleButton('Quality spacing', 'qualitySpacing'),
                E('div', { 'class': 'toolbar-meta' }, [
                    (summary     = E('span', [ '' ])),
                    (lastUpdated = E('span', [ '' ]))
                ])
            ]),
            (message = E('div')),
            E('div', { 'class': 'layout-note' }, [
                'D3 force graph \u2014 drag nodes, scroll/pinch to zoom, ' +
                'click to inspect, double-click to unpin.'
            ]),
            (layout = E('div', { 'class': 'layout-shell' }, [
                E('div', { 'class': 'graph-shell' }, [ (graph = E('div')) ]),
                (detailsShell = E('aside', { 'class': 'details-shell', 'hidden': '' }, [
                    E('div', { 'class': 'details-heading' }, [
                        E('h3', [ 'JSON details' ]),
                        E('button', {
                            'class': 'cbi-button',
                            'click': function(ev) {
                                ev.preventDefault();
                                state.selected = null;
                                state.selectedKind = null;
                                renderDetails();
                            }
                        }, [ 'Close' ])
                    ]),
                    (details = E('div'))
                ]))
            ]))
        ]);

        updateSummary();
        updateMessage();

        // Load vendored D3 (script tag, offline), then initialise the renderer
        // after the DOM is attached and has real layout dimensions.
        loadD3().then(function(d3lib) {
            if (self._meshTopologyDestroyed) return;
            window.requestAnimationFrame(function() {
                if (state.topology.error) return;
                // Destroy any previous renderer left from stale navigation
                if (self._meshTopologyRenderer) self._meshTopologyRenderer.destroy();
                renderer = createRenderer(
                    d3lib, graph, state.topology, getOpts(), onSelect
                );
                renderer.init();
                self._meshTopologyRenderer = renderer;
            });
        }).catch(function(err) {
            message.innerHTML =
                '<div class="alert-message warning">Failed to load D3: ' +
                escapeHtml(err && err.message ? err.message : String(err)) + '</div>';
        });

        poll.add(function() { return refreshData(); }, state.refreshInterval);

        self._meshTopologyState = state;
        return root;
    }
});
