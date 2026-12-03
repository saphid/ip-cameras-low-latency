# Tapo & Reolink Ultra-Low-Latency Camera Suite + Multi-Camera Hub

Zero-buffer **WebCodecs + AudioWorklet** live viewers and a **Unified Multi-Camera Hub** (All-at-Once live wall + full native Individual views) built with zero npm runtime dependencies on Node.js >= 22:

| Module | Path | Stream Protocol & Media | Control / Audio | Default Port |
| :--- | :--- | :--- | :--- | :--- |
| **Tapo C660** | [`src/`](src/) | Port-8800 AES-128-CBC MPEG-TS (`4K` HEVC / `720p` H.264) | Direct port-443 TPAP SPAKE2+ PTZ (`~15–30 ms`) · `PCMU` 16 kHz | `8865` |
| **Reolink Doorbell PoE** | [`cameras/reolink-doorbell/`](cameras/reolink-doorbell/) | Direct HTTP-FLV (`5MP` / `896×672` / `640×480` H.264) | Doorbell visitor/AI/safe controls + playback-only MSE · `AAC-LC` 16 kHz | `8866` |
| **Tapo C210** | [`cameras/tapo-c210/`](cameras/tapo-c210/) | Port-8800 AES-128-CBC MPEG-TS (`2K 2304×1296` / `SD` H.264) | Pure-Node ONVIF port-2020 PTZ (`~8–20 ms`), presets, floodlight, IR · `PCMA` 8 kHz | `8867` |
| **Multi-Camera Hub** | [`hub/`](hub/) | Same-origin reverse proxy + zero-copy WS tunnel to all viewers | **All-at-Once** Mosaic/Grid WebCodecs wall + **Individual** full native views | `8868` |

Every camera viewer works **100% standalone** (zero go2rtc, Frigate, or Home Assistant required) — with optional drop-in integrations for **Frigate**, **go2rtc**, and **Home Assistant**.

## Highlights

- **Sub-100 ms LAN Glass-to-Glass Streaming**: Connects directly to the Tapo C660's encrypted port-8800 `multipart/mixed` AES-128-CBC MPEG-TS stream, demuxes PID `0x44` (HEVC/H.264) and PID `0x45` (16 kHz μ-law audio) in pure Node.js, and pushes AVCC/HVCC NAL units over a zero-copy RFC 6455 WebSocket straight into browser **WebCodecs** (`VideoDecoder`) and a low-latency **AudioWorklet** ring buffer.
- **Instant Warm Catch-Up**: GOP ring buffer delivers config (`0x01`) + keyframe (`0x02`) to new viewers in `< 5 ms` without waiting for the next camera IDR interval.
- **Direct Port-443 TPAP SPAKE2+ PTZ (~15–30 ms Warm RTT)**: Persistent Python `pytapo` keep-alive worker with `TCP_NODELAY`, simultaneous diagonal 1°-precision pan/tilt, fail-closed TPAP discovery, non-idempotent zero-retry `motorMove` safety, strict `stopMove` confirmation, and an auth circuit breaker to prevent camera lockouts.
- **60 fps 4K Digital Micro-Pan + Edge-Push Gimbal**: Zoom into the 4K canvas (`1.0×` / `1.6×` / `2.2×` / pinch / scroll) and pan at 60 fps with zero motor latency; pushing past the viewport edge seamlessly triggers a physical gimbal step.
- **Solar & Battery Friendly**: On-demand streaming with configurable idle shutdown (`IDLE_SHUTDOWN_MS`), zero background polling, and automatic browser tab `visibilitychange` teardown.
- **Standalone Snapshots**: `/snapshot.jpg?stream=4k|720p` extracts a keyframe directly from the raw stream hub and encodes JPEG via `ffmpeg` — no RTSP server needed.
- **Hardened Security Defaults**: Loopback bind by default, strict `Host` + `Origin` + `Content-Type: application/json` CSRF checks, zero credentials in process `argv`/child env, and automatic MAC/secret redaction in all API status responses.

## Architecture

```
                         ┌──────────────────────────────────────────────┐
                         │           Tapo C660 Camera (LAN)             │
                         │  Port 8800: AES-128-CBC MPEG-TS (4K / 720p)  │
                         │  Port 443 : TPAP SPAKE2+ HTTPS (PTZ / Track) │
                         └──────────────┬───────────────┬───────────────┘
                                        │               │
                        Digest + AES-CBC│               │Persistent TLS (TCP_NODELAY)
                                        ▼               ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│                      tapo-c660-low-latency (Node >= 22 ESM)                       │
│                                                                                   │
│  src/raw_stream_hub.mjs ──► GOP Ring + avcC/hvcC ──► /api/raw-ws (0x01/0x02/0x03) │
│                         └──► /snapshot.jpg (ffmpeg)                               │
│                                                                                   │
│  src/direct_tapo_ptz.mjs ◄─► src/tapo_ptz_daemon.py (stdin JSON, zero argv creds) │
│                         └──► /api/raw-ws & /api/ptz-ws (0x10 binary PTZ + JSON)   │
│                                                                                   │
│  Optional: go2rtc (/api/ws, /api/stream.mp4) | Frigate (person boxes) | HA PTZ    │
└───────────────────────────────────────┬───────────────────────────────────────────┘
                                        │ WebSocket (Binary Video/Audio/PTZ)
                                        ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│                 Browser UI (src/public/index.html — single file)                  │
│  WebCodecs VideoDecoder ─► 60fps Canvas Micro-Pan ─► Virtual Joystick / WASD      │
│  Pure-JS G.711 μ-law LUT ─► AudioWorklet Ring Buffer (~60ms target latency)       │
└───────────────────────────────────────────────────────────────────────────────────┘
```

## Requirements

- **Node.js >= 22** (zero npm runtime dependencies)
- **Python >= 3.11** with `pytapo>=3.4.43` and `requests>=2.31` (for direct port-443 PTZ)
- **FFmpeg** on `PATH` (for standalone `/snapshot.jpg`, offline tests, and optional go2rtc publishing)
- A Tapo C660 camera with a **Camera Account** enabled in the Tapo app (*Device Settings → Advanced Settings → Camera Account*)

## Quick Start (Standalone Camera-Only)

```bash
# 1. Create a local Python virtual environment for the port-443 PTZ daemon
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

# 2. Configure your camera credentials
cp .env.example .env
chmod 600 .env
# Edit .env and set TAPO_HOST, TAPO_STREAM_USER, TAPO_STREAM_PASS, and TAPO_CLOUD_PASS (or TAPO_CLOUD_PASS_CMD)

# 3. Start the viewer
npm start
```

Open `http://127.0.0.1:8865/` in Chrome, Edge, or Safari.

> **Tip (HEVC WebCodecs support):** Safari (macOS/iOS) and Windows/macOS Chrome with hardware HEVC decode play native **4K Ultra** directly. On Linux browsers without HEVC WebCodecs, the viewer automatically falls back to **720p Ultra (H.264 WebCodecs)** in standalone mode, or **1080p WebRTC** if `GO2RTC_HTTP_URL` is configured.

### Controls

| Input | Action |
| :--- | :--- |
| **Virtual Joystick / WASD / Arrow Keys** | Pan & tilt (or 60 fps digital micro-pan + edge-push gimbal when zoomed `> 1.0×`) |
| **Double-tap / Double-click video** | Aim camera directly at tapped point |
| **`+` / `-` / Scroll / Pinch** | Digital zoom (`1.0×` – `3.0×`) |
| **`Space` / `Escape` / STOP button** | Immediately halt joystick, continuous motor movement, and tracking |
| **`M`** | Mute / unmute 16 kHz AudioWorklet audio |
| **`F` / `G` / `R`** | Fullscreen / toggle on-screen controls / reconnect |

## Deployment

### Docker Compose

```bash
cp .env.example .env
chmod 600 .env
# Edit .env with your camera IP and credentials
docker compose -f deploy/docker-compose.yml up -d --build
```

If deploying behind an HTTPS reverse proxy (Caddy, nginx, etc.), set `ALLOWED_ORIGINS=https://camera.example.com` in `.env` so HTTP/WebSocket Origin and Host checks accept your public origin.

### systemd

Example units are provided in [`deploy/`](deploy/):
- [`deploy/tapo-c660-viewer.service.example`](deploy/tapo-c660-viewer.service.example) (`127.0.0.1:8865`)
- [`deploy/reolink-doorbell-viewer.service.example`](deploy/reolink-doorbell-viewer.service.example) (`127.0.0.1:8866`)
- [`deploy/tapo-c210-viewer.service.example`](deploy/tapo-c210-viewer.service.example) (`127.0.0.1:8867`)
- [`deploy/cameras-hub.service.example`](deploy/cameras-hub.service.example) (`127.0.0.1:8868` — unified All-at-Once + Individual hub)

### Starting Individual Modules

```bash
npm run start:c660     # Tapo C660 (127.0.0.1:8865)
npm run start:reolink  # Reolink Doorbell PoE (127.0.0.1:8866)
npm run start:c210     # Tapo C210 (127.0.0.1:8867)
npm run start:hub      # Unified Multi-Camera Hub (127.0.0.1:8868)
```

## Optional Integrations

All external integrations are **disabled by default** and activate automatically only when their environment variables are configured in `.env`:

- **go2rtc WebRTC / MSE Fallback**: Set `GO2RTC_HTTP_URL` (and optionally `GO2RTC_RTSP_URL`) to enable the `1080p WebRTC` and `4K MSE` buttons in the UI along with `/api/ws`, `/api/stream.mp4`, and `/video-rtc.js`.
- **Frigate Person Boxes & Tap-to-Follow / NPU Handoff**: Set `FRIGATE_URL` (and `FRIGATE_CAMERA`) to overlay 60 fps smoothed Frigate bounding boxes and enable tap-to-follow or single-step aim + onboard NPU handoff.
- **Home Assistant PTZ Fallback**: Set `HA_URL` and a Home Assistant Long-Lived Access Token (`HA_TOKEN`) plus optional `HA_ENTITY_PREFIX` (default `tapo_c660`) to automatically fall back to Home Assistant entities if direct port-443 TPAP is unavailable before dispatch.

## Verification & Testing

All automated tests run **100% offline** by default using synthetic 720p H.264 High and 4K HEVC Main streams generated via `ffmpeg` plus an encrypted loopback TPAP stub — **zero LAN packets** are sent unless `--live` is explicitly passed.

```bash
# Syntax check all JS modules, embedded HTML scripts, and Python daemon
npm run check

# Automated privacy & secret leak audit
npm run audit:privacy

# Run ALL offline test suites (C660 + Tapo C210 + Reolink Doorbell + Multi-Camera Hub)
npm test

# Or run individual suites:
npm run test:c660
npm run test:c210
npm run test:reolink
npm run test:hub
```

If Playwright and Chrome/Chromium are installed (or `PLAYWRIGHT_PATH` is set), `npm test` also runs a real headless Chrome E2E pass verifying WebCodecs decoding, AudioWorklet rendering, 1.6× digital micro-pan, binary WS PTZ, staleness detection, and visibility teardown.

### Opt-In Live Camera Tests

```bash
# Strictly read-only live stream verification (uses .env)
node tests/test_raw_stream.mjs --live

# Strictly read-only port-443 TPAP capability & track-switch probe (zero motor movement)
node tests/test_direct_ptz.mjs --live

# Tiny daytime pan/tilt nudge (+10°/-10°, +5°/-5°) guarded to 09:00-17:00 ACTUATION_TZ
ACTUATION_TZ=UTC node tests/test_direct_ptz.mjs --live --actuate
```

## Deep Dive

Read [`docs/protocol.md`](docs/protocol.md) for byte-level protocol documentation:
- Port-8800 Digest + Key-Exchange + AES-128-CBC MPEG-TS framing
- Port-443 TPAP SPAKE2+ session management and the Tapo C660 `-40209` firmware quirk
- Binary WebSocket wire protocol (`0x01` / `0x02` / `0x03` / `0x10`)
- USB-C PD cable & solar battery notes

## License

[MIT](LICENSE)
