<div align="center">

# IP Cameras Low-Latency

**Sub-50 ms LAN WebCodecs viewers, direct PTZ/device controls, and a unified Multi-Camera Hub — zero npm runtime dependencies.**

[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-22c55e?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/npm%20deps-0-38bdf8?style=flat-square)](#)
[![WebCodecs + AudioWorklet](https://img.shields.io/badge/playback-WebCodecs%20%2B%20AudioWorklet-a855f7?style=flat-square)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square)](LICENSE)

[Why This Exists](#why-this-exists) · [Supported Cameras](#supported-cameras--benchmarks) · [Add Your Camera with AI](#add-any-camera-with-an-ai-agent) · [Quick Start](#quick-start) · [Architecture](#architecture) · [Testing](#verification--testing)

</div>

---

## Why This Exists

Most IP camera setups suffer from **1–5 seconds of glass-to-glass lag**, sluggish PTZ controls, and RTSP slot limits that starve Frigate or your NVR whenever someone opens a live view.

The culprit is rarely the camera hardware — it's the stack in between (cloud relays, RTSP → FFmpeg transcoding, HLS/MSE chunk buffering, or Home Assistant entity round-trips).

Instead of wrapping stock RTSP, every viewer in this repository talks directly to the **fastest native LAN protocol the camera actually speaks**, demuxes raw H.264/HEVC NAL units and audio in pure Node.js, caches a warm GOP for **`< 1 ms` catch-up**, and pushes frames over a zero-copy WebSocket straight into browser **WebCodecs (`VideoDecoder`)** and an **AudioWorklet** ring buffer.

> **What happens when you actually probe the hardware:**
> - **Tapo C660:** Bypassed RTSP completely → decrypted proprietary port-8800 AES-128-CBC MPEG-TS (`4K` HEVC + `16 kHz` PCMU) in pure JS, paired with persistent port-443 TPAP SPAKE2+ PTZ (**`~15–30 ms`** vs ~1.5 s through Home Assistant).
> - **Tapo C210:** Discovered port-443 drops TLS on every request (`220–630 ms`), whereas ONVIF port-2020 responds in **`8–16 ms`** (~30× faster) — while port-8800 streams `2K` H.264 + `8 kHz` PCMA using **zero RTSP slots**, leaving Frigate & BirdNET-Go untouched.
> - **Reolink Doorbell PoE:** Raced direct HTTP-FLV against local RTSP and beat RTSP by **`146–256 ms` on every IDR keyframe** with native `5MP` AVCC + `16 kHz` AAC-LC and zero FFmpeg.

---

## Supported Cameras & Benchmarks

| Module | Directory | Native Stream Transport | Video & Audio | Direct Control Path | Measured Highlights |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tapo C660** | [`cameras/tapo-c660/`](cameras/tapo-c660/) | Port-8800 AES-128-CBC MPEG-TS | `4K` HEVC / `720p` H.264 · `PCMU` 16 kHz | Direct port-443 TPAP SPAKE2+ PTZ (keep-alive) | `< 1 ms` warm catch-up · `~15–30 ms` PTZ · 60 fps 4K micro-pan |
| **Reolink Doorbell PoE** | [`cameras/reolink-doorbell/`](cameras/reolink-doorbell/) | Direct HTTP-FLV (`channel0_{main,ext,sub}.bcs`) | `5MP` / `896×672` / `640×480` H.264 · `AAC-LC` 16 kHz | Doorbell visitor/AI/safe controls + MSE fallback | **146–256 ms faster** than RTSP · `0` FFmpeg · instant idle teardown |
| **Tapo C210** | [`cameras/tapo-c210/`](cameras/tapo-c210/) | Port-8800 AES-128-CBC MPEG-TS (`0` RTSP slots) | `2K` (`2304×1296`) / `SD` H.264 · `PCMA` 8 kHz | Pure-Node ONVIF port-2020 PTZ + presets/light/IR | `~11–26 ms` net latency · `8–16 ms` ONVIF PTZ · `0.17 ms` decrypt |
| **Multi-Camera Hub** | [`hub/`](hub/) | Same-origin reverse proxy + zero-copy WS tunnel | All cameras live at once + unified solo audio | **All-at-Once** Mosaic/Grid + **Individual** full UI | `22–32 ms` simultaneous live wall · `0` duplicate camera conns |

All viewers work **100% standalone** (zero go2rtc, Frigate, or Home Assistant required) — with optional drop-in integrations for **Frigate** (live AI boxes, zones, tap-to-follow), **Home Assistant** (hardware auto-track, floodlight, IR, doorbell controls), and **go2rtc** (WebRTC/MSE fallback).

---

## Add Any Camera with an AI Agent

Have a **Hikvision, Dahua, Amcrest, Reolink, Tapo, Ubiquiti, Wyze, or ONVIF** camera you want running at sub-50 ms?

We put our exact deep-discovery playbook into **[`PROMPT.md`](PROMPT.md)** — copy-paste it into your coding agent (Claude, Codex, Gemini, etc.) with your camera's model and LAN IP.

It pushes the agent to **dig deep and go wild** instead of taking shortcuts:
- **Probe every open port & proprietary binary stream** on the real camera and **race transports side-by-side** (HTTP-FLV, raw MPEG-TS, vendor binary ports, RTSP TCP/UDP, ONVIF vs vendor HTTPS keep-alive).
- **Build a pure-Node zero-copy demuxer + warm GOP ring + WebCodecs/AudioWorklet UI** with 60 fps digital zoom/micro-pan and keyframe `/snapshot.jpg`.
- **Enforce occupied-home physical safety & zero-idle hygiene** (read-only discovery, verified `Stop` + camera-side timeout + deadman fencing, auth circuit breakers, immediate tab-hide teardown, strict CSRF/Host/Origin guards).
- **Wire the new camera straight into `hub/`** and verify it with synthetic offline tests, headless Chrome WebCodecs E2E, an adversarial review loop, and `npm run audit:privacy`.

> 👉 **[Read and copy `PROMPT.md`](PROMPT.md)**

---

## Architecture

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                           LAN IP Cameras                                   │
│  Tapo C660 (8800/443) · Reolink Doorbell (80 FLV) · Tapo C210 (8800/2020)  │
└───────────────┬──────────────────────┬───────────────────────┬─────────────┘
                │ AES-CBC MPEG-TS      │ Direct HTTP-FLV       │ AES-CBC + ONVIF
                ▼                      ▼                       ▼
┌───────────────────────┐  ┌───────────────────────┐  ┌───────────────────────┐
│  cameras/tapo-c660/   │  │ cameras/reolink-door/ │  │  cameras/tapo-c210/   │
│  127.0.0.1:8865       │  │  127.0.0.1:8866       │  │  127.0.0.1:8867       │
│  4K HEVC + TPAP PTZ   │  │  5MP AVCC + AAC-LC    │  │  2K H.264 + ONVIF PTZ │
└───────────┬───────────┘  └───────────┬───────────┘  └───────────┬───────────┘
            └──────────────────────────┼──────────────────────────┘
                                       │ Zero-copy WS + Same-Origin Proxy
                                       ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                       hub/ (127.0.0.1:8868)                                │
│  • All-at-Once Mode : Multi-canvas WebCodecs Mosaic/Grid + Solo Audio      │
│  • Individual Mode  : Closes unwatched grid sockets -> Full native camera  │
│  • Zero Idle Policy : visibilitychange / pagehide tears down all streams   │
└────────────────────────────────────────────────────────────────────────────┘
```

### Repository Layout

```text
ip-cameras-low-latency/
├── PROMPT.md                       # Copy-pasteable deep-discovery agent prompt
├── cameras/
│   ├── tapo-c660/                  # Tapo C660 (4K HEVC / 720p H.264 + TPAP PTZ)
│   ├── tapo-c210/                  # Tapo C210 (2K / SD H.264 + direct ONVIF PTZ)
│   └── reolink-doorbell/           # Reolink Doorbell PoE (5MP HTTP-FLV + AAC-LC)
├── hub/                            # Unified Multi-Camera Hub (All + Individual)
├── deploy/                         # Dockerfile, docker-compose.yml & systemd units
├── docs/protocol.md                # Byte-level wire protocol deep dive
└── scripts/privacy-audit.mjs       # Automated secret / IP / tailnet / MAC auditor
```

---

## Quick Start

### Requirements

- **Node.js >= 22** (zero npm runtime dependencies)
- **FFmpeg** on `PATH` (standalone JPEG snapshots, offline test fixtures, optional go2rtc publishing)
- **Python >= 3.11** *(optional — only required for Tapo C660 port-443 TPAP PTZ: `pytapo>=3.4.43`, `requests>=2.31`)*

### Run Locally

```bash
# 1. Configure your camera(s)
cp .env.example .env
chmod 600 .env

# 2. (Optional, Tapo C660 PTZ only) Create local Python venv
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

# 3. Start any camera viewer(s) and the unified Multi-Camera Hub
npm run start:c660     # Tapo C660            -> http://127.0.0.1:8865/
npm run start:reolink  # Reolink Doorbell PoE -> http://127.0.0.1:8866/
npm run start:c210     # Tapo C210            -> http://127.0.0.1:8867/
npm run start:hub      # Unified Cameras Hub  -> http://127.0.0.1:8868/
```

Open **`http://127.0.0.1:8868/`** to see all cameras at once and click any tile (or press `1`/`2`/`3`) to open its full native control UI.

> **HEVC note:** Safari (macOS/iOS) and Chrome/Edge with hardware HEVC decode play Tapo C660 **4K Ultra** natively; browsers without HEVC decode automatically fall back to **720p H.264 WebCodecs**.

---

<details>
<summary><strong>Controls, Shortcuts & Deployment (systemd / Docker / Reverse Proxy)</strong></summary>

### Keyboard & Touch Controls

| Context | Input | Action |
| :--- | :--- | :--- |
| **Multi-Camera Hub** | `0` / `Esc`, `1` / `2` / `3` | Switch between **All** grid and individual cameras |
| **Multi-Camera Hub** | `M` / `F` | Mute all audio / toggle fullscreen |
| **Multi-Camera Hub** | `T` / 🎯 Follow, tap a person, `Esc` | Find & follow a person across cameras (auto-switches the large view) / stop |
| **Multi-Camera Hub** | Tap 📌 / Mosaic · Grid / Eco · HD · Max | Pin hero camera / toggle layout / switch stream tier |
| **PTZ Cameras (C660 / C210)** | Joystick / `WASD` / Arrows | Pan & tilt (or 60 fps digital micro-pan + edge-push gimbal when zoomed `> 1.0×`) |
| **PTZ Cameras (C660 / C210)** | Double-tap / `+` / `-` / Scroll / Pinch | Aim at point / digital zoom (`1.0×` – `3.0×`) |
| **PTZ Cameras (C660 / C210)** | `Space` / `STOP` | Immediately halt motor movement and tracking |

### systemd

Ready-to-adapt units live in [`deploy/`](deploy/):
- [`deploy/tapo-c660-viewer.service.example`](deploy/tapo-c660-viewer.service.example)
- [`deploy/reolink-doorbell-viewer.service.example`](deploy/reolink-doorbell-viewer.service.example)
- [`deploy/tapo-c210-viewer.service.example`](deploy/tapo-c210-viewer.service.example)
- [`deploy/cameras-hub.service.example`](deploy/cameras-hub.service.example)

Behind an HTTPS reverse proxy (Tailscale Serve, Caddy, nginx), set `ALLOWED_ORIGINS=https://your-host.example` in `.env` so Host/Origin/WebSocket checks accept your public origin.

### Embedding Camera Pages in Another Origin

By default the hub only lets its own origin frame the camera pages it proxies under `/cam/:id/` (`frame-ancestors 'self'` + `X-Frame-Options: SAMEORIGIN`). To embed one in a page served from another origin (for example a wall screen's sandboxed iframe), list that origin in `.env`:

```bash
FRAME_ANCESTORS=https://screen.example.com
```

- Space- or comma-separated plain `http(s)://host[:port]` origins only; anything else is ignored with a startup warning, so the value cannot inject other CSP directives.
- Only the proxied camera pages gain the extra `frame-ancestors` entries (and drop `X-Frame-Options`, which cannot list origins). The hub page `/` always stays `frame-ancestors 'self'`.
- Use an `https` embedder so the viewer keeps a secure context; WebCodecs needs one.
- A sandboxed iframe needs `allow-scripts allow-same-origin`; without `allow-same-origin` the viewer's WebSocket and API requests carry `Origin: null` and the hub's origin checks reject them.
- If the embedding frame is sandboxed without downloads, add `noSnap=1` to the camera URL (for example `/cam/tapo-c660/?noSnap=1`) to hide the 📷 Snap button, which cannot save files there. It is opt-in and independent of `embed=1`.
- If the frame has no `fullscreen` permission (`allow="fullscreen"`), the viewer hides its ⛶ Fullscreen button, so a kiosk never gets a button that does nothing.

#### Bare tiles and the message API

Add `bare=1` to show only the video (and the snapshot poster while connecting): no bars, buttons, stats, status chips, unmute prompt, PTZ pad, zones or detection boxes. The stream, transport and audio are the same as the full viewer. The hidden controls keep their layout box, so the video does not move, and in bare mode the viewer ignores taps, clicks, wheel and keys, so a tap on the tile presses nothing.

The page that frames the viewer can change it live with `postMessage`, with no reload or reconnect:

```js
const cam = document.querySelector('iframe#cam').contentWindow;
cam.postMessage({ type: 'viewer:set', bare: false }, '*'); // enlarge: full controls at once
cam.postMessage({ type: 'viewer:set', bare: true }, '*');  // back to a bare tile
cam.postMessage({ type: 'viewer:set', muted: false }, '*'); // sound on (autoplay rules apply)

addEventListener('message', (e) => {
  if (e.source !== cam || e.data?.type !== 'viewer:state') return;
  const { bare, muted, live, hasAudio, audioBlocked } = e.data;
});
```

- The viewer accepts messages only from `window.parent` and ignores unknown types and non-boolean values. Every `viewer:set` (even one with no fields) gets a `viewer:state` reply.
- It posts `viewer:state` to the parent (target `'*'`; the message holds no secrets) on load, on every change and when the stream goes live or drops: `live` means frames are arriving, `hasAudio` that the stream carries audio.
- To show a camera instantly, load its frame ahead of time with `visibility: hidden` and make it visible when it is wanted. The browser pauses drawing in a hidden cross-site frame, but the stream plays on, `live` stays true, and the newest picture is drawn on the next tick after the frame is shown. Use a small stream (`stream=ext`, `720p` or `sd`) for frames kept ready like this.
- If the browser's autoplay rules refuse an unmute (no user gesture yet; in Chrome, `allow="autoplay"` on the iframe lets a gesture on the parent page count), the viewer stays muted and reports `muted: true, audioBlocked: true`. The next `muted: false` or a tap on the tile retries.

### Home Assistant Integration (Tapo C660, opt-in)

Everything below is off unless you set it, so a plain C660 viewer behaves exactly as before.

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `HA_URL` + `HA_TOKEN` | — | HA PTZ fallback, HW auto-track switches and the preset button through a long-lived token |
| `HA_USER_LABEL` | — | Instead of `HA_TOKEN`: HA's `trusted_networks` login as the user with this display name (short-lived session, revoked after 15 min idle and on shutdown) |
| `HA_MQTT` | `0` | `1` starts the MQTT discovery bridge (`cameras/tapo-c660/ha_mqtt_bridge.mjs`): PTZ buttons, step angle, follow / NPU / stop-follow buttons, verified HW auto-track switch, HA live-stream switch, PTZ transport/latency, tracker mode and people-count sensors, and JSON command topics (`<prefix>/cmd/move`, `aim`, `follow`). Retained commands are ignored. `HA_MQTT_DISABLED=1` always wins |
| `HA_MQTT_HOST` / `HA_MQTT_PORT` / `HA_MQTT_USER` | — / `1883` / — | Broker. With `HA_MQTT_HOST` unset the `mqtt:` block of `FRIGATE_CONFIG` is read (in memory) |
| `HA_MQTT_PASS` or `HA_MQTT_PASS_CMD` | — | Broker password, or a command that prints it (run without a shell, once per process; re-run after the broker rejects it). Never logged |
| `HA_MQTT_PREFIX` / `HA_MQTT_DISCOVERY_PREFIX` | `tapo_c660_direct` / `homeassistant` | Topic and entity-id prefix; HA discovery prefix |
| `HA_MQTT_DEVICE_NAME` / `HA_MQTT_VIEWER_URL` | `Tapo C660 Direct` / — | HA device name and its "Visit" link |
| `HA_STREAM_HOLD` | `0` | `1` keeps the 720p go2rtc publisher (`tapo_c660_720p`) running with no viewer open, so an HA camera reading that go2rtc stream always has a low-latency feed. Needs `GO2RTC_HTTP_URL`. The bridge's live-stream switch toggles the same hold |
| `FRAME_ANCESTORS` | — | Origins allowed to frame the viewer page (for example the HA frontend). Unset sends no framing header |
| `CAMERA_NAME` | — | Display name on the viewer page (also on the C210 viewer). Letters, digits, spaces and `. _ - ( )` only |

The go2rtc publishers report readiness (`producerReady`, used by the bridge's switch state) and reconnect with an exponential back-off (1.5 s, ×1.6, capped at 15 s, reset on connect). `/api/status` shows `features.haMqtt`, `features.haStreamHold`, `haBridge` and `haStream`.

**Lovelace card.** [`cameras/tapo-c660/home-assistant/tapo-c660-viewer-card.js`](cameras/tapo-c660/home-assistant/tapo-c660-viewer-card.js) embeds the viewer in a dashboard, with a one-tap switch to a native HA camera and a pop-out. Copy it to `<HA config>/www/`, add `/local/tapo-c660-viewer-card.js` as a **JavaScript module** resource, then:

```yaml
type: custom:tapo-c660-viewer-card
viewer_url: https://c660.example.com/      # required
fallback_camera: camera.tapo_c660_direct   # optional
entity_prefix: tapo_c660_direct            # optional, = HA_MQTT_PREFIX
```

The card loads the viewer with `embed=1&hidePopout=1` (the card has its own pop-out), so set the HA origin in the viewer's `FRAME_ANCESTORS` (and `ALLOWED_ORIGINS` if needed).

### Docker Compose

```bash
cp .env.example .env
chmod 600 .env
docker compose -f deploy/docker-compose.yml up -d --build
```

</details>

<details>
<summary><strong>Optional Integrations (Frigate, Home Assistant, go2rtc)</strong></summary>

All integrations are **off by default** and activate only when configured in `.env`:

- **Frigate (`FRIGATE_URL` / `FRIGATE_HTTP`, `FRIGATE_CAMERA`):** 60 fps smoothed object boxes (`person`, `dog`, `car`, faces), zone overlays, audio alerts, tap-to-follow, and single-step aim + onboard NPU handoff.
- **Home Assistant (`HA_URL`, `HA_TOKEN`):** Hardware auto-track toggles, floodlight, IR night vision, Reolink doorbell visitor/chime/quick-reply controls, and safe pre-dispatch PTZ fallback.
- **go2rtc (`GO2RTC_HTTP_URL` or isolated `cameras/tapo-c210/go2rtc.yaml`):** Optional on-demand WebRTC / MSE fallback without ever mutating a shared NVR config.

</details>

---

## Cross-Camera Person Follow

Press **🎯 Follow** (or `T`) in the hub, then tap anyone in a live tile — or let it pick the most prominent person. The hub switches to a follow layout (the camera that sees the person is large, the rest form a side strip) and **automatically switches the large view** as the person walks from one camera to the next. `Esc` stops and restores your layout.

It needs **no on-camera TPU/NPU** and no extra server process. Everything runs in the hub page ([`hub/follow_engine.mjs`](hub/follow_engine.mjs)):

- **Detections:** the person boxes each viewer already streams from its host-side Frigate tracker (whatever detector Frigate runs: CPU/OpenVINO, Coral, GPU). The camera's own AI is never used.
- **Continuous tracking:** a background-weighted color-histogram **mean-shift tracker** follows the person at 10 Hz on the already-decoded WebCodecs frames (256 px downscale). It bridges sparse or lagging detections, notices the moment the person walks out of frame, and refuses to lock onto a person who doesn't stand out from the background.
- **Handoff / re-identification:** Frigate face sub-labels when available, a torso/legs color signature (Bhattacharyya similarity), entry timing, exit edge and optional camera links. Anti-flap hysteresis prevents bouncing, and a recognized *different* person is never adopted. After 30 s out of sight, only strong identity evidence re-locks.

| Variable | Example | Meaning |
| :--- | :--- | :--- |
| `FOLLOW_CAMERAS` | `back-deck,tapo-c660` | Cameras that take part (default: all) |
| `FOLLOW_LINKS` | `back-deck:tapo-c660` | Walk-through pairs that get a handoff bonus |
| `CAMERA_NAMES` | `{"back-deck":"Garden"}` | Display-name overrides for tabs and tiles |

### Visual PTZ follow (Tapo C210)

The C210 viewer's own **🎯 Follow** (software mode, not the NPU handoff) steers the motor from the same mean-shift tracker instead of from raw Frigate boxes, which arrive at ~2 fps and often lag the live frame by a second or more:

- While a follow is active, the open viewer tracks the person at ≤10 Hz on its decoded frames (seeded and corrected by Frigate boxes) and sends the box over its origin-checked control WebSocket. The server steers from it while it is fresh (≤ 700 ms) and confident, with the same deadband, cooldown and max step as before. The controller lives in `cameras/tapo-c210/visual_follow_client.mjs` (DOM-free, so the Node tests run the same code).
- **Lagging Frigate boxes:** a Frigate box describes the frame Frigate captured `frameAgeMs` ago (from `frame_time`), not the live frame. While visual follow is enabled and the page is visible, the viewer keeps ~3 s of small (256 px) frames in memory (4 Hz with nobody in view, every frame once someone is; frames never leave the page). It seeds on the frame that matches the box's capture time, maps it across any follow moves since then by their commanded angles, re-acquires the person locally and replays the newer frames to reach the present. So a follow started on the very first, second-old Frigate box can be steered visually within about a second. Boxes captured while the camera was turning are never matched.
- **Moving camera:** every follow move opens a motion epoch. The viewer pauses until the motor settles and shifts its box by the commanded angle. The server needs a new post-settle observation for each step, so it never re-steps the same error. Viewers heartbeat whether they are tracking. While one is, Frigate re-steps wait up to `VISUAL_FOLLOW_HOLD_MS`; while it is not, they wait only `VISUAL_FOLLOW_SETTLE_VIEW_MS` (or `VISUAL_FOLLOW_UNSEEDED_HOLD_MS` if it has a seed pending) after the settle.
- **Fallback:** with no viewer reporting (closed, stale, low confidence), follow uses the Frigate box exactly as before. Several viewers do not fight: one leads, and another takes over only when it goes silent or disconnects.

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `VISUAL_FOLLOW` | `1` | `0` disables visual steering (viewers never load the tracker) |
| `VISUAL_FOLLOW_STALE_MS` | `700` | Visual box older than this is ignored |
| `VISUAL_FOLLOW_MIN_CONF` | `0.5` | Minimum tracker confidence to steer |
| `VISUAL_FOLLOW_HOLD_MS` | `2000` | After a move settles, how long a tracking viewer may re-lock before Frigate re-steps |
| `VISUAL_FOLLOW_UNSEEDED_HOLD_MS` | `500` | Same, for a viewer that is not tracking but has a seed pending |
| `VISUAL_FOLLOW_SETTLE_VIEW_MS` | `400` | Same, for a viewer that is not tracking and has nothing pending (it still sees the settled image) |
| `VISUAL_FOLLOW_FAST_FRIGATE_MS` | `600` | If Frigate's measured lag is at most this, also wait for its first post-move box |
| `VISUAL_FOLLOW_FRIGATE_TO_VIEW_MS` | `0` | Viewer presentation time minus Frigate `frame_time` for the same frame. Viewers report each seed's `seedOffsetMs` (journal, `visualFollow.viewer`): the residual after the current setting, within ±250 ms and only meaningful for a moving person. A steady non-zero residual means add it to this setting |
| `VISUAL_FOLLOW_LEAD_S` | `0.35` | Velocity lead (seconds), capped; only sharpens a step that is already due |
| `FOLLOW_ENGINE_PATH` | — | Path to `follow_engine.mjs` (default: beside `server.mjs`, then `../../hub/`) |

Frigate's `frame_time` is compared with the viewer server's clock, so run both on the same host or keep them NTP-synced. Without `follow_engine.mjs` or `visual_follow_client.mjs` the server disables visual follow by itself. `/api/tracker/state` → `visualFollow` shows `source` (`visual` / `frigate` / `hold`), `visualSteps`, `frigateSteps`, `accepted`, the leader's `viewer` report (`seeded`, `seedFail`) and the measured `frigateLagMs`.

### Fast person detector (Tapo C210, optional)

With `FAST_DETECTOR=1` the C210 server steers software follow from its own person detector instead of waiting for Frigate (whose boxes arrive ~1 s late at 2 fps) or for an open viewer. Frigate keeps recording, face recognition and the hub's cross-camera handoff; only steering changes.

- **Process:** `fast_detector/detector.py` (Python, OpenVINO, PyAV) runs as a child of the server. The server feeds it the camera's 640×360 sub-stream straight from the raw hub (port 8800, no RTSP slot) over the child's stdin and reads boxes from its stdout: no socket, no secret, frames are decoded in memory and never written anywhere. The child gets a minimal environment (no tokens).
- **Load:** the child is *armed* (stream warm, model compiled, no inference) only while a viewer or the hub is connected and Frigate sees a person; it is *active* (detecting at up to `FAST_DETECTOR_FPS`, on the newest frame) only during a software follow, and exits `FAST_DETECTOR_DISARM_MS` after the last reason to be armed.
- **Model:** any fixed-input YOLO person model in ONNX, e.g. the `yolo11n` 160×160 model Frigate already uses (read-only). Each frame gets a square crop around the followed person (enough pixels at range) and every third frame, or when the crop finds no one, a letterboxed full-frame pass.
- **Steering:** fresh boxes (≤ `FAST_DETECTOR_STALE_MS` from capture) steer first, then the viewer's visual box, then Frigate, with the same deadband, cooldown, max step, settle handling and motion epochs. At follow start a ready detector replaces the immediate (lagged) Frigate step: the server waits up to `FAST_DETECTOR_FIRST_WAIT_MS` for its first box. NPU handoff never uses it.
- **Identity:** the followed person is picked by predicted position (velocity), size and the torso/legs colour signature of `hub/follow_engine.mjs`. If two people fit about equally well, or after a gap, it does not guess: it re-acquires only on decisive colour, as the only person in view, or from a Frigate box of the followed object aligned on the detector frame with the same capture time (which also corrects a wrong lock after two disagreements). Until then the visual or Frigate path steers. Frames where only the crop was searched never re-acquire anyone and only extend a track that had a clear full-frame view (nobody else near) in the last 350 ms; the detector searches the full frame whenever the track is not confident. Known limit: with no usable colour difference, a person hidden behind a bystander who stands on their predicted spot cannot be told apart by position; Frigate's aligned boxes correct that after two disagreements (about a second).

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `FAST_DETECTOR` | `0` | `1` enables the detector (no code rollback needed to turn it off) |
| `FAST_DETECTOR_MODEL` | — | Path to the ONNX model (required) |
| `FAST_DETECTOR_PYTHON` / `FAST_DETECTOR_SCRIPT` | `fast_detector/.venv/bin/python`, `fast_detector/detector.py` beside `server.mjs` | Interpreter (venv from `fast_detector/requirements.txt`) and script |
| `FAST_DETECTOR_DEVICE` | `CPU` | OpenVINO device (`GPU` needs the service user in the render-node group) |
| `FAST_DETECTOR_THREADS` / `FAST_DETECTOR_FPS` | `1` / `12` | Inference threads and maximum detection rate |
| `FAST_DETECTOR_STALE_MS` | `250` | Boxes older than this (from capture) never steer |
| `FAST_DETECTOR_FIRST_WAIT_MS` | `300` | Follow start: wait this long for the first fast box instead of stepping on Frigate's |
| `FAST_DETECTOR_HOLD_MS` | `350` | After a move settles, wait this long for a fast box before visual/Frigate may step |
| `FAST_DETECTOR_ONLY_MS` | `10000` | Stop fast-only steering once Frigate has not seen the target for this long |
| `FAST_DETECTOR_DISARM_MS` | `60000` | Idle time before the child exits and the stream is released |

`/api/tracker/state` → `fastDetector` shows `state` (`off` / `starting` / `ready` / `active` / `down`), `fps`, `inferMs`, `cpuPct`, latency (`latencyMs`, `latencyP50Ms`, `latencyP90Ms`: frame arrival → box at the server), `steps`, `firstBoxMs`, `firstStepMs` and the association `track` counters; `visualFollow.source` becomes `fast` while it steers. Journal lines start with `[fast-detector]`, and its moves with `[visual-follow] step src=fast`.

**Reported position:** `position` in `/api/tracker/state` and `/api/status` is the last ONVIF `GetStatus` reading. It now comes with `positionAt` (epoch ms of the reading), `positionAgeMs` and `positionStale` (true while a move sent after the reading has not been re-measured). The server re-reads it with a read-only, rate-limited `GetStatus` after each follow, manual, aim and preset move settles, and when a follow ends.

## Verification & Testing

Every test suite runs **100% offline** by default using synthetic FFmpeg H.264/HEVC/FLV/fMP4 fixtures and loopback mock servers — **zero LAN packets** unless `--live` is explicitly passed.

GitHub Actions runs `npm run audit:privacy`, `npm run check`, and `npm test` on pull requests and pushes to `main`. The Ubuntu job uses Node.js 24, FFmpeg, and the Python packages in `requirements.txt`. Playwright browser checks and the separate Python detector suite remain optional local checks.

```bash
# Syntax check all JS modules, all 4 embedded HTML scripts, and Python daemon
npm run check

# Automated privacy & secret leak audit across all tracked files
npm run audit:privacy

# Replay two offline test-writing tasks with baseline and reference answers
npm run eval:timing

# Check C210 tracking repairs against a simulated camera
npm run eval:follow

# Run ALL offline test suites (C660 + Tapo C210 + Reolink Doorbell + Multi-Camera Hub)
npm test

# Or run a single module (set PLAYWRIGHT_PATH to include headless Chrome WebCodecs E2E):
npm run test:c660
npm run test:c210
npm run test:reolink
npm run test:hub
```

The [timing evals](scripts/evals/timing/README.md) score proposed tests against delayed successes and deliberately broken camera behavior. They use a virtual clock and run separately from the camera suites.

The [C210 follow exercise](scripts/evals/follow/README.md) scores tracker patches against six command sequences. It catches an extra switch write even when the final camera state looks correct.

## Security & Privacy Highlights

- **Loopback-only by default (`127.0.0.1`)** with strict `Host`, `Origin`, `Sec-Fetch-Site`, exact `application/json` `Content-Type`, path-traversal rejection, and bounded bodies.
- **Same-origin framing by default:** camera pages under `/cam/` can only be framed by the hub unless you opt other origins in with `FRAME_ANCESTORS`; the hub page itself is never framable cross-origin.
- **Zero idle connections:** Multiplexed streams tear down automatically when viewers disconnect or background tabs.
- **Physical PTZ safety:** Read-only discovery, explicit-action `Stop` verification, camera-side `PT2S` timeout + server deadman fencing, auth circuit breakers, and single-queue hardware auto-track serialization.
- **Automated leak gate:** `npm run audit:privacy` blocks private IPs, tailnet/Nabu Casa domains, home paths, secret-manager URIs, MACs, tokens, and media captures.

## Deep Dive & License

- Wire-level protocol notes: [`docs/protocol.md`](docs/protocol.md)
- License: [MIT](LICENSE)
