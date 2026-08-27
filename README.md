# luci-app-mesh-topology

LuCI app and lightweight collector for visualizing OpenWrt mesh topologies from BATMAN-adv, 802.11s and optional LLDP data.

## Features

- LuCI status page with an offline D3 force graph, stable incremental updates, drag, pan and zoom
- Local node collection in `ucode`
- Optional multi-node collector with cached merged topology
- Token-protected CGI agent endpoint for remote polling
- BATMAN neighbor and originator parsing
- 802.11s peer/path parsing from `iw`
- Wi-Fi and locally attached wired-client inventory rendering
- Manual wired-link overlays through UCI
- Automatic LLDP collection through the required `lldpd` runtime dependency

## Repository layout

- `luci-app-mesh-topology/` - feed package directory
- `luci-app-mesh-topology/htdocs/` - LuCI frontend
- `luci-app-mesh-topology/root/etc/` - init script, defaults and UCI config
- `luci-app-mesh-topology/root/usr/share/mesh-topology/` - collector and merge logic
- `luci-app-mesh-topology/root/usr/share/rpcd/` - rpcd backend and ACL
- `luci-app-mesh-topology/root/www/cgi-bin/mesh-topology-agent` - remote polling endpoint
- `tests/` - parser fixtures and smoke tests

## Runtime model

Each node can expose a local JSON snapshot through the CGI agent. A designated collector polls peer nodes, merges the snapshots, and writes `/tmp/run/mesh-topology/topology.json`. The LuCI app reads cached data through rpcd for fast, non-blocking page loads.

## UCI configuration

Default config:

```uci
config mesh-topology 'global'
option role 'both'
option token ''
option refresh_interval '5'
option listen_port '19210'
option tls_verify '1'
option stale_threshold '30'

config mesh-topology 'collector'
option enabled '0'
option poll_interval '5'
option connect_timeout '2'
option request_timeout '8'
```

Optional peer definitions for the collector:

```uci
config node
option enabled '1'
option label 'ap-1'
option host '192.168.10.41'
option protocol 'http'
option port '80'
option path '/cgi-bin/mesh-topology-agent'
option insecure '0'

config manual_link
option src 'switch-core'
option dst 'ca:fe:ba:be:a2:01'
option label 'uplink'
option type 'manual_wired'
```

You may also set `option url 'http://host/cgi-bin/mesh-topology-agent'` on a `config node` section instead of `host`/`protocol`/`port`/`path`.

The collector polls nodes concurrently and targets the configured
`poll_interval` as a wall-clock cadence. The LuCI D3 graph refreshes from its
cache every `refresh_interval`; both default to five seconds. Existing graph
positions survive metric-only refreshes, so the topology does not jump every
poll. Set
`option insecure '1'` only on an individual HTTPS node whose certificate cannot
be verified. TLS verification remains enabled by default.

## Security

- The CGI agent requires `Authorization: Bearer <token>`.
- A random token is generated on first install.
- Remote collection is read-only.
- LLDP is optional; if `lldpcli` is absent the provider is reported unavailable.

## Wired-client attribution

Each node reads the Linux bridge forwarding database through BusyBox `brctl`
and maps numeric bridge ports through sysfs. Only dynamic entries learned on
Ethernet-facing ports are candidates. During fleet merge, ports carrying
another known topology node are classified as infrastructure/backhaul and all
client candidates on those ports are suppressed. Wi-Fi associations take
precedence over duplicate FDB observations; remaining wired observations are
assigned to the AP with the freshest FDB entry.

This deliberately favors avoiding false attribution. Clients behind a shared
backhaul switch cannot be located precisely without switch telemetry and may
therefore be omitted.

## Testing

Run the parser smoke tests from the repository root:

```sh
sh tests/run_tests.sh
```

The tests validate fixture parsing, JSON syntax, shell syntax, and frontend syntax when optional local tooling is present.

## Notes

- `ucode` is used for all JSON-heavy processing.
- Shell entrypoints are POSIX `/bin/sh` for OpenWrt compatibility.
- D3 7.9.0 is vendored for offline use under its ISC license; no CDN or
  third-party runtime service is used.
- `batctl` is optional; BATMAN overlays appear automatically when it is installed.
