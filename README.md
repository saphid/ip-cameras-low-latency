# IP Cameras Low-Latency Suite & Multi-Camera Hub

Zero-buffer **WebCodecs + AudioWorklet** ultra-low-latency live viewers, direct LAN PTZ/device controllers, and a unified **Multi-Camera Hub** (All-at-Once live wall + full native Individual views) built with **zero npm runtime dependencies** on Node.js >= 22.

Instead of settling for slow RTSP re-encoding or cloud apps, each camera module talks directly to the **fastest native LAN transport** the hardware supports — demuxing raw NALUs and audio in pure Node.js, caching a warm GOP for `< 5 ms` catch-up, and streaming straight into browser WebCodecs + AudioWorklet.

## Supported Cameras & Hub

| Module | Directory | Native Stream Transport & Video | Native Audio | Direct Control Path | Default Port |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tapo C660** | [`cameras/tapo-c660/`](cameras/tapo-c660/) | Port-8800 AES-128-CBC MPEG-TS (`4K` HEVC / `720p` H.264) | `PCMU` 16 kHz | Direct port-443 TPAP SPAKE2+ keep-alive PTZ (`~15–30 ms`) | `8865` |
| **Reolink Doorbell PoE** | [`cameras/reolink-doorbell/`](cameras/reolink-doorbell/) | Direct HTTP-FLV (`5MP` / `896×672` / `640×480` H.264 — beats RTSP by `146–256 ms`) | `AAC-LC` 16 kHz | Doorbell visitor/AI/safe controls + playback-only MSE fallback | `8866` |
| **Tapo C210** | [`cameras/tapo-c210/`](cameras/tapo-c210/) | Port-8800 AES-128-CBC MPEG-TS (`2K 2304×1296` / `SD` H.264 — uses **0 RTSP slots**) | `PCMA` 8 kHz | Pure-Node ONVIF port-2020 PTZ (`~8–20 ms`), presets, floodlight, IR | `8867` |
| **Multi-Camera Hub** | [`hub/`](hub/) | Same-origin reverse proxy + zero-copy RFC 6455 WS tunnel to all viewers | Unified solo audio (`PCMU` + `PCMA` + `AAC-LC`) | **All-at-Once** Mosaic/Grid live wall + **Individual** full native views | `8868` |

Every camera viewer works **100% standalone** (no go2rtc, Frigate, or Home Assistant required) — with optional drop-in integrations for **Frigate**, **go2rtc**, and **Home Assistant**.

---

## Add Any New Camera with an AI Agent

Want to add a **Hikvision, Dahua, Amcrest, Reolink, Tapo, Ubiquiti, Wyze, or generic ONVIF** camera and squeeze every last millisecond out of it?

Use our battle-tested deep-discovery prompt in **[`PROMPT.md`](PROMPT.md)**!

It instructs a coding agent to:
1. **Dig deep & race transports empirically** on your real hardware (proprietary binary ports, HTTP-FLV, encrypted MPEG-TS, RTSP TCP/UDP, ONVIF vs vendor HTTPS keep-alive vs binary control APIs) rather than falling back to slow RTSP/FFmpeg wrappers.
2. **Build a zero-copy WebCodecs + AudioWorklet viewer** with `< 5 ms` warm GOP catch-up, 60 fps digital zoom/micro-pan, and standalone keyframe snapshots.
3. **Enforce occupied-home physical safety & zero-idle hygiene** (read-only discovery, verified `Stop` + deadman timers, zero idle connections, strict CSRF/Host/Origin guards, zero secret/MAC leaks).
4. **Plug straight into `hub/`** so your new camera appears immediately in both All-at-Once and Individual views, gated by offline + headless Chrome E2E tests and `npm run audit:privacy`.

👉 **[Open `PROMPT.md` to copy the full prompt](PROMPT.md)**

---

## Repository Layout

```text
ip-cameras-low-latency/
├── PROMPT.md                       # Copy-pasteable deep-digging agent prompt to add any new camera
├── cameras/
│   ├── tapo-c660/                  # Tapo C660 (4K HEVC / 720p H.264 + port-443 TPAP PTZ)
│   │   ├── public/index.html
│   │   └── tests/
│   ├── tapo-c210/                  # Tapo C210 (2K / SD H.264 + pure-Node ONVIF port-2020 PTZ)
│   │   └── tests/
│   └── reolink-doorbell/           # Reolink Video Doorbell PoE (5MP HTTP-FLV + AAC-LC + controls)
│       └── tests/
├── hub/                            # Unified Multi-Camera Hub (All-at-Once Mosaic/Grid + Solo views)
│   ├── server.mjs
│   ├── index.html
│   └── tests/
├── deploy/                         # Dockerfile, docker-compose.yml & systemd .service.example units
├── docs/protocol.md                # Byte-level protocol deep dive (MPEG-TS, TPAP, binary WS)
└── scripts/privacy-audit.mjs       # Automated secret / private IP / tailnet / MAC leak auditor
```

---

## Key Engineering Highlights

- **Sub-50 ms LAN Glass-to-Glass WebCodecs:** Pure-Node demuxers push spec-compliant `avcC`/`hvcC` + AVCC/HVCC NAL units over zero-copy RFC 6455 WebSockets straight into browser `VideoDecoder` (`optimizeForLatency: true`) and a rate-adaptive `AudioWorklet` ring buffer.
- **Instant Warm Catch-Up (`< 1 ms`):** GOP ring buffers deliver video/audio config + latest IDR keyframe to new viewers immediately without waiting for the camera's next keyframe interval.
- **All-at-Once + Individual Multi-Camera Hub:** View all cameras simultaneously in a responsive Mosaic/Grid wall with per-tile solo audio and live AI detection overlays; click any camera (or press `1`/`2`/`3`) to tear down unwatched grid sockets immediately and open that camera's full native control UI on the same origin.
- **Zero Idle Footprint:** Multiplexed on-demand camera connections tear down cleanly when the last viewer disconnects or backgrounds the tab (`visibilitychange` / `pagehide`) — ideal for solar/battery cameras and NVR/Frigate coexistence.
- **Hardened Security Defaults:** Loopback-only (`127.0.0.1`) bind by default, strict `Host` + `Origin` + `Sec-Fetch-Site` + exact `application/json` CSRF checks, path-traversal rejection, bounded request bodies, zero credentials in process `argv`/env, and automatic MAC/secret redaction.

---

## Quick Start

### Requirements

- **Node.js >= 22** (zero npm runtime dependencies)
- **FFmpeg** on `PATH` (for standalone JPEG snapshots, offline test fixtures, and optional go2rtc publishing)
- **Python >= 3.11** with `pytapo>=3.4.43` and `requests>=2.31` *(optional — only needed for Tapo C660 direct port-443 TPAP PTZ)*

### Configure & Run

```bash
# 1. Copy example config and fill in your camera credentials
cp .env.example .env
chmod 600 .env

# 2. (Optional, Tapo C660 PTZ only) Create local Python venv
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

# 3. Start any camera viewer(s) and the unified Multi-Camera Hub
npm run start:c660     # Tapo C660              -> http://127.0.0.1:8865/
npm run start:reolink  # Reolink Doorbell PoE   -> http://127.0.0.1:8866/
npm run start:c210     # Tapo C210              -> http://127.0.0.1:8867/
npm run start:hub      # Unified Cameras Hub    -> http://127.0.0.1:8868/
```

Open `http://127.0.0.1:8868/` for the unified All-at-Once + Individual hub (or any individual viewer port directly).

> **Tip (HEVC WebCodecs support):** Safari (macOS/iOS) and Chrome/Edge with hardware HEVC decode play Tapo C660 **4K Ultra** natively. Browsers without HEVC decode automatically fall back to **720p H.264 WebCodecs**.

### Controls & Shortcuts

| Context | Input | Action |
| :--- | :--- | :--- |
| **Multi-Camera Hub** | `0` / `Esc`, `1` / `2` / `3` | Switch between **All** grid and individual cameras |
| **Multi-Camera Hub** | `M` / `F` | Mute all audio / toggle fullscreen |
| **PTZ Cameras (C660 / C210)** | Virtual Joystick / `WASD` / Arrows | Pan & tilt (or 60 fps digital micro-pan + edge-push gimbal when zoomed `> 1.0×`) |
| **PTZ Cameras (C660 / C210)** | Double-tap / `+` / `-` / Scroll / Pinch | Aim at point / digital zoom (`1.0×` – `3.0×`) |
| **PTZ Cameras (C660 / C210)** | `Space` / `STOP` | Immediately halt motor movement and tracking |

---

## Deployment

### systemd

Example units are provided in [`deploy/`](deploy/):
- [`deploy/tapo-c660-viewer.service.example`](deploy/tapo-c660-viewer.service.example) (`127.0.0.1:8865`)
- [`deploy/reolink-doorbell-viewer.service.example`](deploy/reolink-doorbell-viewer.service.example) (`127.0.0.1:8866`)
- [`deploy/tapo-c210-viewer.service.example`](deploy/tapo-c210-viewer.service.example) (`127.0.0.1:8867`)
- [`deploy/cameras-hub.service.example`](deploy/cameras-hub.service.example) (`127.0.0.1:8868`)

When exposing behind an HTTPS reverse proxy (Tailscale Serve, Caddy, nginx), set `ALLOWED_ORIGINS=https://your-host.example` in `.env` so Host/Origin checks accept your public origin.

### Docker Compose

```bash
cp .env.example .env
chmod 600 .env
docker compose -f deploy/docker-compose.yml up -d --build
```

---

## Optional Integrations

All external integrations are **disabled by default** and activate only when configured in `.env`:

- **Frigate Live Detections & Tap-to-Follow / NPU Handoff:** Set `FRIGATE_URL` / `FRIGATE_HTTP` and `FRIGATE_CAMERA` for smoothed bounding boxes, zone overlays, audio alerts, and tap-to-follow.
- **Home Assistant Controls & PTZ Fallback:** Set `HA_URL` and a Long-Lived Access Token (`HA_TOKEN`) for Tapo hardware auto-track/floodlight/IR toggles, Reolink doorbell controls, and safe pre-dispatch PTZ fallback.
- **go2rtc WebRTC / MSE Fallback:** Set `GO2RTC_HTTP_URL` (C660/Reolink) or place an isolated `go2rtc` + `go2rtc.yaml` in `cameras/tapo-c210/` (see `go2rtc.yaml.example`).

---

## Verification & Testing

All automated suites run **100% offline** by default using synthetic FFmpeg H.264/HEVC/FLV/fMP4 fixtures and loopback mock servers — **zero LAN packets** are sent unless `--live` is explicitly passed.

```bash
# Syntax check all JS modules, all 4 embedded HTML scripts, and Python daemon
npm run check

# Automated privacy & secret leak audit across all tracked files
npm run audit:privacy

# Run ALL offline test suites (C660 + Tapo C210 + Reolink Doorbell + Multi-Camera Hub)
npm test

# Or run individual suites (set PLAYWRIGHT_PATH to include headless Chrome WebCodecs E2E):
npm run test:c660
npm run test:c210
npm run test:reolink
npm run test:hub
```

## Deep Dive

Read [`docs/protocol.md`](docs/protocol.md) for byte-level protocol documentation (port-8800 Digest + AES-128-CBC MPEG-TS framing, port-443 TPAP SPAKE2+, and binary WebSocket wire packets).

## License

[MIT](LICENSE)
