# Zigbee network 3D map

An external extension for Zigbee2MQTT that renders your Zigbee mesh as an
interactive, force-directed **3D graph** — a floating constellation of devices
and the links between them, in the spirit of
<https://secondbrainos.dev/>.

![Zigbee network 3D map](screenshot.jpg)

The regular `/network` page of the Zigbee2MQTT frontend draws the same data in
2D. This extension serves a separate, self-contained page with:

- 3D nodes for the coordinator, routers and end devices
- links coloured by link quality (LQI), with weak links visible at a glance
- orbit / zoom / pan controls, auto-rotate, and a “fit view” reset
- hover tooltips, click-through detail panel and neighbour list
- search, per-device-type filters and optional labels for every node
- the same network scan as the built-in network map, cached between restarts

Everything is bundled: no CDN, no internet connection and no extra npm packages
are needed at runtime. Three.js (MIT) is vendored in `network-map-3d-web/vendor`.

## Requirements

- Zigbee2MQTT 2.x (tested against 2.14)
- External JavaScript enabled:

    ```yaml
    advanced:
        enable_external_js: true
    ```

    External extensions/converters are disabled by default in installations
    created with Zigbee2MQTT 2.11.0 and later. See the
    [external extensions documentation](https://www.zigbee2mqtt.io/advanced/more/external_extensions.html).

- Zigbee2MQTT availability feature enabled (optional, but required for offline devices to appear off):

    ```yaml
    availability:
        enabled: true
    ```

    This is a built-in Zigbee2MQTT setting (disabled by default), not an extension configuration. A per-device `availability: false` setting opts that device out.

- A free TCP port for the small web server (default `8099`)

## Install

### With the install script

```bash
cd external_extensions/network-map-3d
./install.sh
```

If you downloaded a ZIP archive and the script lost its executable bit, run `bash install.sh` instead.

If Zigbee2MQTT uses a data directory outside this repository:

```bash
ZIGBEE2MQTT_DATA=/opt/zigbee2mqtt/data ./install.sh
```

(For Home Assistant OS and the official app, see the [Home Assistant OS / official app](#home-assistant-os--official-app) section.)

### Manually

Copy the contents of this directory into `data/external_extensions/` so that
the result looks like this:

```
data/external_extensions/
├── network-map-3d.mjs            # the extension itself
├── network-map-3d.config.json    # optional, created by install.sh
├── network-map-3d.cache.json     # created at runtime
└── network-map-3d-web/           # bundled UI (index.html, app.js, style.css, vendor/)
```

Then restart Zigbee2MQTT. On startup the log shows:

```
Loaded external extension 'network-map-3d.mjs'.
Loaded NetworkMap3D v1.0.0
Network map 3D available at http://localhost:8099/
```

Open <http://localhost:8099/> (or `http://<zigbee2mqtt-host>:8099/`). On first
load the extension runs a network scan and draws the map.

## From the frontend

The UI can also be saved/removed at runtime through the normal external
extension API, e.g. publish to
`zigbee2mqtt/bridge/request/extension/save`. The extension source is small;
the `network-map-3d-web` folder still has to be copied next to it.

## Home Assistant OS / official app

The extension serves its own web interface on a separate port. This is the current design, and while it works well for Docker or standalone Zigbee2MQTT setups, the official Home Assistant app (`zigbee2mqtt/hassio-zigbee2mqtt`) requires a workaround to expose this extra port.

The app's default data path is `/config/zigbee2mqtt`. To install and configure the extension:

- Add `enable_external_js: true` under `advanced` in `/config/zigbee2mqtt/configuration.yaml` (this key is not exposed in the app's configuration UI).
- The `network-map-3d-web/` folder must be copied to `/config/zigbee2mqtt/external_extensions/` manually via Samba, the File editor app, or SSH. (The frontend API only writes the `.mjs` file).
- Alternatively, if this repository is available on the Home Assistant host (e.g., under `/config` or `/share`), you can run `ZIGBEE2MQTT_DATA=/config/zigbee2mqtt ./install.sh`.

By default, the app sets the Zigbee2MQTT frontend port to `8099`. Because the extension also defaults to `8099`, it will fail to start with `EADDRINUSE`. You must change the `port` in `network-map-3d.config.json`.

However, the app only declares port `8099` (for Home Assistant ingress) and `8485` (for socat). Custom ports are not published, and ingress only proxies port `8099` to the main Zigbee2MQTT frontend. The extension has no ingress or base-path support. To view the map, use one of these workarounds:

1. **Repurpose the socat port:** If the app's socat option is disabled (the default), set the extension `port` to `8485`. Host port `8485` is published by default, so the map will be reachable at `http://<home-assistant-host>:8485/`. *(Note: This conflicts if socat is enabled, and exposes the unauthenticated map on the LAN unless a non-empty `token` is set.)*
2. **SSH tunnel:** If your SSH app can reach the Zigbee2MQTT container, create an SSH tunnel to the extension's custom port. This is an advanced setup but avoids public exposure.
3. **Standalone / Docker:** Run Zigbee2MQTT outside the official app with the extension port published. This is the normal path.

## Configuration

The extension reads `network-map-3d.config.json` from the same directory as
`network-map-3d.mjs`. All keys are optional:

```json
{
    "host": "0.0.0.0",
    "port": 8099,
    "token": "",
    "routes": false,
    "autoScan": true,
    "scanTimeoutMs": 600000,
    "cache": true
}
```

| Key             | Default        | Description                                                                                                      |
| --------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `host`          | `"0.0.0.0"`    | Address to bind. Use `"127.0.0.1"` to restrict access to the local machine (e.g. behind a reverse proxy).         |
| `port`          | `8099`         | HTTP port of the map UI.                                                                                          |
| `token`         | `""`           | Optional shared secret (disabled by default). When set, open the page as `http://host:8099/?token=...`; API calls also require it. |
| `routes`        | `false`        | Default for the “routes” checkbox. Asking for routing tables makes the scan slower and puts more load on the mesh. |
| `autoScan`      | `true`         | Scan automatically when the page is opened and no cached topology exists.                                         |
| `scanTimeoutMs` | `600000`       | How long to wait for a scan to finish before reporting an error.                                                  |
| `cache`         | `true`         | Persist the last topology to `network-map-3d.cache.json` so a restart shows the map immediately.                  |

Environment variables override the file:
`NETWORK_MAP_3D_HOST`, `NETWORK_MAP_3D_PORT`, `NETWORK_MAP_3D_TOKEN`,
`NETWORK_MAP_3D_ROUTES`, and `NETWORK_MAP_3D_CONFIG` (path to the config file).

Note: This extension has no availability option; it reads Zigbee2MQTT's built-in
`availability` setting (see [Requirements](#requirements)).

## Using the map

| Action                     | Control                                              |
| -------------------------- | ---------------------------------------------------- |
| Orbit                      | drag                                                 |
| Zoom                       | mouse wheel / pinch                                  |
| Pan                        | right-drag, middle-drag or shift-drag                |
| Select a device            | click a node                                         |
| Center on a device         | select it, then the ⌖ button (or click a neighbour)  |
| Show every label           | `L` or the tag button                                |
| Toggle auto-rotate         | `R` or the orbit button                              |
| Reset / fit view           | `F`, the crosshair button, or double-click           |
| Search                     | type in the search field; `Enter` selects the first match |
| Hide a device type         | click a row in the legend                            |
| Clear selection            | `Esc`                                                |

After a search, matching devices keep their labels and glow while the rest dim.
The details panel lists all neighbours with their LQI and (when route scanning
was enabled) the number of routes through each neighbour.

The map reflects the last known Zigbee2MQTT state of supported devices (lights,
switches, and fans with a top-level state feature). Nodes that are **on** appear
brighter, with emissive intensity increasing with brightness, while **off** nodes
are dimmed (multi-endpoint devices are on if any endpoint is on). The details panel
includes a live **State** row showing `On · N%`, `Off`, or `Unknown`.

A device Zigbee2MQTT reports offline is shown **exactly as off** (dark node, details
`Off`); the map does not distinguish offline from off. When it returns online, its
last known state is shown again; if it returns with no known state, details shows
`Unknown`. This relies on the Zigbee2MQTT availability feature (see Requirements).

Devices with no known state, or unsupported types like covers and sensors, show
`Unknown` and keep their default material. State is read-only; the UI provides
no control.

## Refresh / scan

The map topology is a snapshot (device state updates live between scans). Press
**Scan** to run a new scan. The extension does no
Zigbee I/O itself; it asks the built-in network map extension for a raw topology
(`bridge/request/networkmap` with `{"type": "raw", "routes": false}`) over MQTT
and waits for `bridge/response/networkmap`.

The built-in scan walks the coordinator and routers and sleeps about one second
between each, so:

- 20 routers ≈ 25 seconds
- 60 routers ≈ 1–2 minutes

The default timeout before the extension gives up is 10 minutes (`scanTimeoutMs: 600000`).

The scan is deduplicated: if several browsers press **Scan** at once, only one
scan runs. The topology is cached in memory and, with `cache: true`, also on
disk.

## Architecture

```
browser ──HTTP──▶ network-map-3d.mjs (node:http on port 8099)
                        │  MQTT bridge/request/networkmap
                        ▼
              Zigbee2MQTT network map extension ── zigbee-herdsman scan
                        │  MQTT bridge/response/networkmap
                        ▼
              topology JSON ──▶ browser (Three.js force graph)
```

The browser never talks to MQTT or the Zigbee2MQTT frontend directly; the
extension is a same-origin API proxy:

- `GET /api/config` – version, cache/scan state
- `GET /api/topology` – last cached topology, or `{"status":"empty"}`
- `GET /api/events` – SSE stream: initial state snapshot, then live state updates
- `GET /api/state` – current state snapshot
- `POST /api/scan` – request a fresh scan (`{"routes": true|false}`), then
  return the topology
- `GET /api/health` – health check

The UI itself is plain ES modules + a vendored Three.js. No build step.

## Security

The map server is **not authenticated by default**; anyone who can reach port
8099 can see your device names, IEEE addresses and link topology and can
trigger network scans. That is usually acceptable on a trusted LAN. To be safe:

- set `"host": "127.0.0.1"` and use a reverse proxy, or
- set a `token` in the config and open the page with `?token=...`.

The UI and live state stream are read-only: they cannot control devices or change
Zigbee2MQTT settings. The UI sends no data anywhere except to its own server.

*(Note: `EventSource` cannot send HTTP headers, so when a token is configured, the
page passes it as `?token=...` to the `api/events` endpoint.)*

Example nginx location (set a `token` in the config to require a secret). Buffering
proxies can delay or drop Server-Sent Events; `proxy_buffering off;` ensures live
state updates arrive immediately (the server also sends `X-Accel-Buffering: no`):

```nginx
location /zigbee-3d/ {
    proxy_pass http://127.0.0.1:8099/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_buffering off;
}
```

The extension's web server has no base-path support and must be served at the root
of its host, or the proxy must strip the prefix before forwarding the request (it
ignores `X-Forwarded-Prefix`). Because the frontend uses relative URLs, you must
include a trailing slash when opening a sub-path (`/zigbee-3d/`, not `/zigbee-3d`),
otherwise API requests will fail.

Example Traefik configuration to strip the prefix:

```yaml
http:
  middlewares:
    strip-zigbee-3d:
      stripPrefix:
        prefixes:
          - "/zigbee-3d"
  routers:
    zigbee-3d:
      rule: "PathPrefix(`/zigbee-3d`)"
      middlewares:
        - "strip-zigbee-3d"
      service: "zigbee-3d"
```

The map server itself speaks plain HTTP: terminate TLS in a reverse proxy if you need
`https://`.

## Troubleshooting

| Symptom                                                    | Fix                                                                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `Failed to load external extension 'network-map-3d.mjs'`   | `advanced.enable_external_js` must be `true`. Check the Zigbee2MQTT log for the exact syntax error.                    |
| `Network map 3D: server error: listen EADDRINUSE`          | Port 8099 is taken. Change `port` in the config (and restart).                                                         |
| Returns `{"status":"error","error":"Not found"}`           | Web assets (`network-map-3d-web/`) are missing, permissions are wrong, or a proxy is not stripping the sub-path prefix. |
| Page loads, scan returns “timed out”                       | The mesh is very slow/busy, or a router does not answer. Increase `scanTimeoutMs`; ordinary MQTT/network use still works. |
| Page is empty after a restart                              | No cached scan yet and `autoScan` is disabled. Press **Scan network**.                                                 |
| Devices are missing                                        | Zigbee end devices only appear in the map after they have reported to the network; Green Power devices are excluded by Zigbee2MQTT. |
| An offline device still looks on                           | `availability.enabled` is probably off, or the device has `availability: false`; enable it in Zigbee2MQTT and check the device's availability config. The map cannot infer offline without Zigbee2MQTT availability. |
| A reachable device looks off                               | Zigbee2MQTT may have marked it offline (sleeping battery device or passive/active timeout); increase the relevant `availability` timeout in Zigbee2MQTT; this is not a map bug. |
| State shows `Unknown`                                      | Device has not published a state yet, is not a tracked light/switch/fan, or the property is filtered; operate the device or wait for it to report. This is different from offline, which is shown as `Off`. `Unknown` is not inferred as off. |
| State does not update / stalls                             | Reverse proxy buffering may be delaying the stream; disable buffering (`proxy_buffering off`) for the route, and check `/api/state` directly. |
| “Access token required”                                    | Config has a `token`; open `http://host:8099/?token=<token>`, or clear it. (Also appears on any HTTP 401 from a proxy.)|

## Uninstall

Delete `network-map-3d.mjs`, `network-map-3d-web/`, `network-map-3d.config.json`
and `network-map-3d.cache.json` from `data/external_extensions/`, then restart
Zigbee2MQTT.

## Credits

- [Three.js](https://threejs.org/) r170, MIT licence (vendored).
- The visual language is inspired by [secondbrainos.dev](https://secondbrainos.dev/).
- Zigbee2MQTT's built-in network map extension provides the topology.

## Licence

GPL-3.0, matching Zigbee2MQTT. The vendored Three.js build is MIT.
