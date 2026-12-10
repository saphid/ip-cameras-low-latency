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
- If the browser's autoplay rules refuse an unmute (no user gesture yet; in Chrome, `allow="autoplay"` on the iframe lets a gesture on the parent page count), the viewer stays muted and reports `muted: true, audioBlocked: true`. The next `muted: false` or a tap on the tile retries.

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

## Verification & Testing

Every test suite runs **100% offline** by default using synthetic FFmpeg H.264/HEVC/FLV/fMP4 fixtures and loopback mock servers — **zero LAN packets** unless `--live` is explicitly passed.

```bash
# Syntax check all JS modules, all 4 embedded HTML scripts, and Python daemon
npm run check

# Automated privacy & secret leak audit across all tracked files
npm run audit:privacy

# Run ALL offline test suites (C660 + Tapo C210 + Reolink Doorbell + Multi-Camera Hub)
npm test

# Or run a single module (set PLAYWRIGHT_PATH to include headless Chrome WebCodecs E2E):
npm run test:c660
npm run test:c210
npm run test:reolink
npm run test:hub
```

## Security & Privacy Highlights

- **Loopback-only by default (`127.0.0.1`)** with strict `Host`, `Origin`, `Sec-Fetch-Site`, exact `application/json` `Content-Type`, path-traversal rejection, and bounded bodies.
- **Same-origin framing by default:** camera pages under `/cam/` can only be framed by the hub unless you opt other origins in with `FRAME_ANCESTORS`; the hub page itself is never framable cross-origin.
- **Zero idle connections:** Multiplexed streams tear down automatically when viewers disconnect or background tabs.
- **Physical PTZ safety:** Read-only discovery, explicit-action `Stop` verification, camera-side `PT2S` timeout + server deadman fencing, auth circuit breakers, and single-queue hardware auto-track serialization.
- **Automated leak gate:** `npm run audit:privacy` blocks private IPs, tailnet/Nabu Casa domains, home paths, secret-manager URIs, MACs, tokens, and media captures.

## Deep Dive & License

- Wire-level protocol notes: [`docs/protocol.md`](docs/protocol.md)
- License: [MIT](LICENSE)
