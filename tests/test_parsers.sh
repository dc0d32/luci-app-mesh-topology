#!/bin/sh

TEST_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
PROJECT_DIR=$(CDPATH= cd -- "$TEST_DIR/.." && pwd)
PACKAGE_DIR="$PROJECT_DIR/luci-app-mesh-topology"
FIXTURES_DIR="$TEST_DIR/fixtures"

count_matches() {
pattern="$1"
file="$2"
grep -Ec "$pattern" "$file"
}

test_batctl_neighbors() {
count=$(count_matches '^[[:space:]]+phy2-mesh0[[:space:]]+ca:fe:ba:be:' "$FIXTURES_DIR/batctl-n-ares.txt")
[ "$count" -eq 7 ]
}

test_batctl_originators_best() {
count=$(count_matches '^[[:space:]]*\*[[:space:]]+ca:fe:ba:be:' "$FIXTURES_DIR/batctl-o-ares.txt")
[ "$count" -eq 2 ]
}

test_batctl_v_metric() {
grep -q 'BATMAN_V' "$FIXTURES_DIR/batctl-o-v.txt" && \
grep -Eq '\([[:space:]]*[0-9]+\.[0-9]+\)' "$FIXTURES_DIR/batctl-o-v.txt"
}

test_iw_dev_interfaces() {
grep -q 'Interface phy2-mesh0' "$FIXTURES_DIR/iw-dev-ares.txt" && \
grep -q 'type mesh point' "$FIXTURES_DIR/iw-dev-ares.txt" && \
grep -q 'Interface phy1-ap0' "$FIXTURES_DIR/iw-dev-ares.txt" && \
grep -q 'type AP' "$FIXTURES_DIR/iw-dev-ares.txt"
}

test_ap_station_clients() {
count=$(count_matches '^Station ' "$FIXTURES_DIR/iw-station-ap-ares.txt")
[ "$count" -eq 2 ] && \
grep -q -- '-44 dBm' "$FIXTURES_DIR/iw-station-ap-ares.txt" && \
grep -q -- '-63 dBm' "$FIXTURES_DIR/iw-station-ap-ares.txt"
}

test_mpath_paths() {
count=$(count_matches '^ca:fe:ba:be:' "$FIXTURES_DIR/iw-mpath-ares.txt")
[ "$count" -eq 7 ] && \
awk '$1 == "ca:fe:ba:be:40:01" { found = ($4 == 14397 && $5 == 84 && $11 == 1) } END { exit !found }' "$FIXTURES_DIR/iw-mpath-ares.txt"
}

test_lldp_fixture() {
jq -e '.lldp.interface.eth0.chassis.router1.id.value == "aa:bb:cc:dd:ee:01" and .lldp.interface.eth0.ttl.ttl == "120"' "$FIXTURES_DIR/lldp-neighbors.json" >/dev/null
}

test_json_syntax() {
jq empty \
"$FIXTURES_DIR/lldp-neighbors.json" \
"$FIXTURES_DIR/agent-response-ares.json" \
"$PACKAGE_DIR/root/usr/share/luci/menu.d/luci-app-mesh-topology.json" \
"$PACKAGE_DIR/root/usr/share/rpcd/acl.d/luci-app-mesh-topology.json" >/dev/null
}

test_shell_syntax() {
sh -n \
"$PACKAGE_DIR/root/etc/uci-defaults/80_mesh-topology" \
"$PACKAGE_DIR/root/etc/init.d/mesh-topology" \
"$PACKAGE_DIR/root/usr/share/mesh-topology/collector.sh" \
"$PACKAGE_DIR/root/www/cgi-bin/mesh-topology-agent" \
"$PROJECT_DIR/tests/run_tests.sh" \
"$PROJECT_DIR/tests/test_parsers.sh"
}

test_collector_avoids_nounset_with_openwrt_functions() {
  grep -q '^set -e$' "$PACKAGE_DIR/root/usr/share/mesh-topology/collector.sh" &&
    ! grep -q '^set -[^ ]*u' "$PACKAGE_DIR/root/usr/share/mesh-topology/collector.sh"
}

test_executable_modes() {
  test -x "$PACKAGE_DIR/root/etc/init.d/mesh-topology" &&
    test -x "$PACKAGE_DIR/root/etc/uci-defaults/80_mesh-topology" &&
    test -x "$PACKAGE_DIR/root/usr/share/mesh-topology/collect-local.uc" &&
    test -x "$PACKAGE_DIR/root/usr/share/mesh-topology/collector.sh" &&
    test -x "$PACKAGE_DIR/root/usr/share/mesh-topology/merge.uc" &&
    test -x "$PACKAGE_DIR/root/usr/share/rpcd/ucode/mesh-topology.uc" &&
    test -x "$PACKAGE_DIR/root/www/cgi-bin/mesh-topology-agent"
}

test_lf_endings() {
cr=$(printf '\r')
if find "$PROJECT_DIR" -path "$PROJECT_DIR/.git" -prune -o -type f -print | xargs grep -n "$cr" >/dev/null 2>&1; then
return 1
fi
return 0
}

test_frontend_syntax() {
command -v node >/dev/null 2>&1 || return 0
node -c "$PACKAGE_DIR/htdocs/luci-static/resources/view/mesh-topology/topology.js" >/dev/null
}

test_ucode_syntax() {
command -v ucode >/dev/null 2>&1 || return 0
# collect-local.uc and merge.uc use only portable modules (fs).
# mesh-topology.uc uses 'uci' via runtime require(); import line removed,
# so desktop ucode can syntax-check it too.
# -o /dev/null prevents ucode from writing bytecode to uc.out in cwd.
ucode -c -o /dev/null "$PACKAGE_DIR/root/usr/share/mesh-topology/collect-local.uc" >/dev/null 2>&1 && \
ucode -c -o /dev/null "$PACKAGE_DIR/root/usr/share/mesh-topology/merge.uc" >/dev/null 2>&1 && \
ucode -c -o /dev/null "$PACKAGE_DIR/root/usr/share/rpcd/ucode/mesh-topology.uc" >/dev/null 2>&1
}

test_rpc_uses_native_file_stat() {
  grep -q 'fs.stat(path)' "$PACKAGE_DIR/root/usr/share/rpcd/ucode/mesh-topology.uc" &&
    ! grep -q "runCommand('stat " "$PACKAGE_DIR/root/usr/share/rpcd/ucode/mesh-topology.uc"
}

test_ucode_fixture_parse() {
command -v ucode >/dev/null 2>&1 || return 0
out=$(mktemp)
status=0
trap 'rm -f "$out"' EXIT INT TERM
MESH_TOPOLOGY_HOSTNAME_CMD="printf ares" \
MESH_TOPOLOGY_BAT0_PATH="$FIXTURES_DIR" \
MESH_TOPOLOGY_LLDP_CMD="cat '$FIXTURES_DIR/lldp-neighbors.json'" \
MESH_TOPOLOGY_IW_DEV_CMD="cat '$FIXTURES_DIR/iw-dev-ares.txt'" \
MESH_TOPOLOGY_IW_STATION_CMD_phy1_ap0="cat '$FIXTURES_DIR/iw-station-ap-ares.txt'" \
MESH_TOPOLOGY_IW_STATION_CMD_phy2_mesh0="cat '$FIXTURES_DIR/iw-station-mesh-ares.txt'" \
MESH_TOPOLOGY_IW_MPATH_CMD_phy2_mesh0="cat '$FIXTURES_DIR/iw-mpath-ares.txt'" \
MESH_TOPOLOGY_BATCTL_N_CMD="cat '$FIXTURES_DIR/batctl-n-v.txt'" \
MESH_TOPOLOGY_BATCTL_O_CMD="cat '$FIXTURES_DIR/batctl-o-v.txt'" \
MESH_TOPOLOGY_HOST_HINTS_CMD="cat '$FIXTURES_DIR/host-hints.json'" \
ucode "$PACKAGE_DIR/root/usr/share/mesh-topology/collect-local.uc" > "$out" && \
jq -e '
  .batman.algorithm == "BATMAN_V" and
  (.batman.originators[0].metric_type == "throughput_mbps") and
  (.batman.originators[0].throughput_mbps == 100) and
  ([.wifi.interfaces[] | select(.mode == "mesh") | .mesh_paths[0].metric][0] == 84) and
  .host_hints["FC:A1:83:E1:A5:37"].name == "example-client"
' "$out" >/dev/null || status=$?
rm -f "$out"
trap - EXIT INT TERM
return "$status"
}

test_ucode_merge() {
command -v ucode >/dev/null 2>&1 || return 0
out=$(mktemp)
status=0
trap 'rm -f "$out"' EXIT INT TERM
MESH_TOPOLOGY_STANDALONE=1 \
MESH_TOPOLOGY_MANUAL_FILE="$FIXTURES_DIR/manual-links.json" \
MESH_TOPOLOGY_NODE_FILES="$FIXTURES_DIR/agent-node-a.json
$FIXTURES_DIR/agent-node-b.json" \
ucode "$PACKAGE_DIR/root/usr/share/mesh-topology/merge.uc" > "$out" && \
jq -e '
  (.nodes | length) == 2 and
  ([.edges[] | select(.type == "mesh_80211s")][0].signal_map | length) == 2 and
  ([.edges[] | select(.type == "batman")][0].metric_map | length) == 2 and
  ([.edges[] | select(.type == "manual_wired")][0] |
    ((.src == "node-a-id" and .dst == "node-b-id") or
     (.src == "node-b-id" and .dst == "node-a-id"))) and
  .clients[0].hostname == "client-one" and
  .clients[0].ssid == "example"
' "$out" >/dev/null || status=$?
rm -f "$out"
trap - EXIT INT TERM
return "$status"
}

run_parser_tests() {
run_test 'batctl neighbors parsed' test_batctl_neighbors
run_test 'batctl best routes parsed' test_batctl_originators_best
run_test 'BATMAN V metric fixture valid' test_batctl_v_metric
run_test 'iw dev interfaces parsed' test_iw_dev_interfaces
run_test 'AP stations parsed' test_ap_station_clients
run_test 'mesh paths parsed' test_mpath_paths
run_test 'LLDP fixture parsed' test_lldp_fixture
run_test 'JSON syntax valid' test_json_syntax
run_test 'shell syntax valid' test_shell_syntax
run_test 'collector avoids nounset with OpenWrt functions' test_collector_avoids_nounset_with_openwrt_functions
run_test 'runtime entrypoints executable' test_executable_modes
run_test 'LF line endings' test_lf_endings
if command -v node >/dev/null 2>&1; then
run_test 'frontend syntax valid' test_frontend_syntax
else
skip_test 'frontend syntax valid (node unavailable)'
fi
if command -v ucode >/dev/null 2>&1; then
run_test 'ucode syntax valid' test_ucode_syntax
run_test 'rpc cache age uses native file stat' test_rpc_uses_native_file_stat
run_test 'ucode fixture parsing valid' test_ucode_fixture_parse
run_test 'ucode topology merge valid' test_ucode_merge
else
skip_test 'ucode syntax valid (ucode unavailable)'
fi
}
