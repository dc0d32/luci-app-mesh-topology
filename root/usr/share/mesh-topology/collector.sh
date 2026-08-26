#!/bin/sh
set -eu

RUN_DIR=/tmp/run/mesh-topology
NODES_DIR=$RUN_DIR/nodes
LOCAL_CACHE=$RUN_DIR/local.json
TOPOLOGY_CACHE=$RUN_DIR/topology.json
MANUAL_CACHE=$RUN_DIR/manual-links.json

. /lib/functions.sh

json_escape() {
printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

now_epoch() {
date +%s
}

build_node_url() {
local section="$1"
local url host protocol port path listen_port
config_get url "$section" url ''
[ -n "$url" ] && {
printf '%s\n' "$url"
return 0
}
config_get host "$section" host ''
[ -n "$host" ] || return 1
config_get protocol "$section" protocol 'http'
config_get port "$section" port ''
config_get path "$section" path '/cgi-bin/mesh-topology-agent'
listen_port=$(uci -q get mesh-topology.global.listen_port 2>/dev/null || echo 19210)
[ -n "$port" ] || port="$listen_port"
printf '%s://%s:%s%s\n' "$protocol" "$host" "$port" "$path"
}

write_manual_links() {
local first=1
: > "$MANUAL_CACHE"
printf '[' > "$MANUAL_CACHE"
config_foreach _append_manual_link manual_link
printf ']\n' >> "$MANUAL_CACHE"
}

_append_manual_link() {
local section="$1" src dst label type
config_get src "$section" src ''
config_get dst "$section" dst ''
config_get label "$section" label ''
config_get type "$section" type 'manual_wired'
[ -n "$src" ] || return 0
[ -n "$dst" ] || return 0
[ "$first" = 1 ] || printf ',' >> "$MANUAL_CACHE"
first=0
printf '{"src":"%s","dst":"%s","label":"%s","type":"%s"}' \
"$(json_escape "$src")" \
"$(json_escape "$dst")" \
"$(json_escape "$label")" \
"$(json_escape "$type")" >> "$MANUAL_CACHE"
}

collect_local() {
local tmpfile="$LOCAL_CACHE.new"
if ucode /usr/share/mesh-topology/collect-local.uc > "$tmpfile" 2>/dev/null; then
mv "$tmpfile" "$LOCAL_CACHE"
else
rm -f "$tmpfile"
fi
}

fetch_node() {
local section="$1" enabled label url out tmp now verify_flag insecure
config_get enabled "$section" enabled '1'
[ "$enabled" = '1' ] || return 0
config_get label "$section" label "$section"
url=$(build_node_url "$section") || return 0
out="$NODES_DIR/$section.json"
tmp="$out.new"
now=$(now_epoch)
verify_flag=''
[ "$TLS_VERIFY" = '1' ] || verify_flag='-k'
config_get insecure "$section" insecure '0'
[ "$insecure" = '1' ] && verify_flag='-k'
if printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | \
curl -fsS $verify_flag --connect-timeout "$CONNECT_TIMEOUT" --max-time "$REQUEST_TIMEOUT" \
--config - \
"$url" > "$tmp" 2>/dev/null; then
mv "$tmp" "$out"
else
rm -f "$tmp"
printf '{"schema_version":1,"node_id":"%s","hostname":"%s","timestamp":%s,"error":"connection failed","source_url":"%s"}\n' \
"$(json_escape "$section")" \
"$(json_escape "$label")" \
"$now" \
"$(json_escape "$url")" > "$out"
fi
}

fetch_node_async() {
fetch_node "$1" &
FETCH_PIDS="$FETCH_PIDS $!"
}

merge_topology() {
local tmpfile="$TOPOLOGY_CACHE.new" node_files path
node_files="$LOCAL_CACHE"
for path in "$NODES_DIR"/*.json; do
[ -f "$path" ] || continue
node_files="$node_files
$path"
done
MESH_TOPOLOGY_STANDALONE=1 \
MESH_TOPOLOGY_REFRESH_INTERVAL="$REFRESH_INTERVAL" \
MESH_TOPOLOGY_MANUAL_FILE="$MANUAL_CACHE" \
MESH_TOPOLOGY_NODE_FILES="$node_files" \
ucode /usr/share/mesh-topology/merge.uc > "$tmpfile" 2>/dev/null && mv "$tmpfile" "$TOPOLOGY_CACHE"
}

collect_once() {
local pid fetch_failed=0
mkdir -p "$RUN_DIR" "$NODES_DIR"
collect_local
write_manual_links
FETCH_PIDS=''
config_foreach fetch_node_async node
for pid in $FETCH_PIDS; do
wait "$pid" || fetch_failed=1
done
[ "$fetch_failed" = 0 ] || logger -t mesh-topology 'one or more node collectors failed'
merge_topology
}

while :; do
STARTED_AT=$(now_epoch)
config_load mesh-topology
TOKEN=$(uci -q get mesh-topology.global.token 2>/dev/null || echo '')
TLS_VERIFY=$(uci -q get mesh-topology.global.tls_verify 2>/dev/null || echo 1)
REFRESH_INTERVAL=$(uci -q get mesh-topology.global.refresh_interval 2>/dev/null || echo 5)
POLL_INTERVAL=$(uci -q get mesh-topology.collector.poll_interval 2>/dev/null || echo 5)
CONNECT_TIMEOUT=$(uci -q get mesh-topology.collector.connect_timeout 2>/dev/null || echo 2)
REQUEST_TIMEOUT=$(uci -q get mesh-topology.collector.request_timeout 2>/dev/null || echo 4)
collect_once || logger -t mesh-topology 'collector iteration failed'
ELAPSED=$(( $(now_epoch) - STARTED_AT ))
SLEEP_FOR=$(( POLL_INTERVAL - ELAPSED ))
[ "$SLEEP_FOR" -gt 0 ] || SLEEP_FOR=1
sleep "$SLEEP_FOR"
done
