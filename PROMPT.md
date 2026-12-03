# Agent Prompt: Add a New Ultra-Low-Latency Camera Viewer

Copy and paste the prompt below into your coding agent (Claude, Codex, Gemini, etc.) inside this repository, filling in the `[bracketed]` camera details at the top.

This prompt is designed to push an agent **far past** generic RTSP/FFmpeg wrappers — forcing empirical LAN protocol discovery, creative zero-copy demuxing, sub-50 ms glass-to-glass WebCodecs + AudioWorklet playback, fastest-possible native PTZ/device controls, occupied-home safety, and seamless integration into the unified Multi-Camera Hub.

---

```markdown
Add a new ultra-low-latency live camera viewer for my **[CAMERA MAKE / MODEL / NAME]** at **[CAMERA LAN IP]** into this repository (`cameras/<vendor-model>/`) and wire it into the unified Multi-Camera Hub (`hub/`).

Existing cameras / NVR consumers on this LAN that MUST stay healthy and undisturbed: **[e.g., Frigate on RTSP sub-stream, BirdNET-Go, Home Assistant — or "none"]**.
Target local port: **[e.g., 8869]**.

---

## Mindset: Dig Deep, Go Wild, Measure Everything

Do **NOT** settle for the lazy default (generic RTSP → FFmpeg re-encode → HLS/MSE, or proxying Home Assistant's slow camera entity). Treat this camera like a reverse-engineering and systems-performance challenge:

- **Explore every protocol the camera actually speaks.** Stock RTSP is frequently 150–800 ms slower than native LAN transports and often caps concurrent slots (starving Frigate/NVRs).
  - Examples already proven in this repo:
    - **Tapo C660 (`cameras/tapo-c660/`)**: bypassed RTSP completely → decrypted proprietary port-8800 AES-128-CBC MPEG-TS (`4K` HEVC + `16 kHz` PCMU) in pure Node.js + persistent port-443 TPAP SPAKE2+ keep-alive PTZ (`~15–30 ms` vs ~1.5 s through Home Assistant).
    - **Tapo C210 (`cameras/tapo-c210/`)**: discovered port-443 closes TLS on every request (`220–630 ms`), whereas ONVIF port-2020 runs in **`8–16 ms`** (~30× faster!), and port-8800 delivers `2K` H.264 + `8 kHz` PCMA using **zero RTSP slots**.
    - **Reolink Doorbell PoE (`cameras/reolink-doorbell/`)**: empirically raced direct HTTP-FLV (`/flv?port=1935&app=bcs&stream=channel0_main.bcs`) against local go2rtc RTSP and beat RTSP by **`146–256 ms`** on every single IDR keyframe with zero FFmpeg and native `5MP` AVCC + `16 kHz` AAC-LC.
- **Think creatively and test multiple hypotheses on real hardware.** Don't guess latency, codec profiles, or keep-alive behavior from docs — probe, capture real frames, race transports side-by-side, and let measured milliseconds pick the architecture!

---

## Phase 1: Relentless Read-Only Reconnaissance & Transport Racing

Before writing viewer code, audit the real camera thoroughly (strictly read-only — zero motor movement, zero config writes, zero alarms):

1. **Port & service discovery:** Probe open TCP/UDP ports on the camera (`80`, `443`, `554`, `1935`, `2020`, `8000`, `8080`, `8554`, `8800`, `8899`, `9000`, vendor binary ports such as Tapo `Streamd`, Reolink Baichuan/HTTP-FLV, Hikvision ISAPI, Dahua/Amcrest RPC2/HTTP-FLV, Ubiquiti UniFi raw FLV/WS, ONVIF, MJPEG, native WebRTC, RTMP).
2. **Stream inventory & codec dissection:** For EVERY available stream (main 4K/5MP/2K, balanced/ext, sub/fluent):
   - Measure actual resolution, FPS, bitrate, GOP/IDR interval, exact codec profile/level (`avcC`/`hvcC` + RFC 6381 codec strings that work natively in Chrome, Safari, AND iOS Safari).
   - Inspect exact audio codec, sample rate, channel count, and framing (`PCMU`, `PCMA`, `AAC-LC`, `Opus`, `PCM`).
   - Check concurrent connection/RTSP slot limits so existing NVR/Frigate/audio consumers are never starved.
   - **Race the candidate transports side-by-side** (e.g., direct HTTP-FLV vs proprietary port-8800 vs RTSP TCP vs RTSP UDP vs vendor binary) and record real IDR arrival delta, first-frame time, and CPU overhead.
3. **Control & capability discovery (read-only):**
   - Benchmark every available control transport (ONVIF SOAP, vendor HTTP/HTTPS/JSON/XML/binary API, Home Assistant entities). Explicitly test whether the camera honors HTTP keep-alive or sends `Connection: close`!
   - Discover every useful capability: PTZ (`RelativeMove`, `ContinuousMove` + camera-side `Timeout`, `Stop`, `AbsoluteMove`, `GetStatus`, presets), auto-track / smart-track switches, floodlight / spotlight, IR / night vision modes, doorbell visitor/ring/chime/quick-reply, RSSI, battery/solar state, audio alerts, AI detections/zones (e.g. Frigate).
   - Check if any existing Home Assistant / Frigate entities are broken or suboptimal and note the root cause without making unbacked changes.

---

## Phase 2: Build the Fastest Possible Zero-Copy Viewer (`cameras/<vendor-model>/`)

Match the quality, simplicity, and zero-npm-dependency philosophy of the existing cameras in `cameras/`:

1. **Zero-buffer server-side streaming hub (pure Node.js >= 22 ESM):**
   - Demux raw video NALUs and audio chunks directly in pure JS — **no FFmpeg in the live hot path** unless a camera truly requires it.
   - Strict Access Unit boundary flushing (never split or corrupt keyframes; drop damaged packets cleanly on continuity/framing errors).
   - **Warm GOP ring buffer** so new viewers receive config (`0x01`/`0x04`) + latest keyframe + trailing deltas in `< 5 ms` without waiting for the next camera IDR.
   - Multiplex all browser viewers onto a single upstream connection per stream quality; enforce strict backpressure (drop non-keyframes & wait for next IDR under load; disconnect stalled clients).
   - Wire protocol compatible with `hub/`:
     - `0x01`: Video Config (`[0x01][codecId][w:u16][h:u16][codecLen:u16][codecStr][avcC/hvcC]`)
     - `0x02`: Video Frame (`[0x02][isKey][ptsUs:u64][serverEpochMs:u64][avcc/hvcc payload]`)
     - `0x03`: Audio Chunk (`[0x03][codec][sampleRate:u16][ptsUs:u64][payload]`)
     - `0x04`: Audio Config (if needed, e.g. AAC `AudioSpecificConfig`)
   - **Standalone `/snapshot.jpg`** grabbed directly from the latest keyframe (zero external server required).
   - **Optional fallback** (WebRTC/MSE) only if needed, strictly isolated/on-demand (never mutate a shared NVR/Frigate `go2rtc` config!).

2. **Browser UI (`index.html`, single self-contained file, zero external CDNs):**
   - Native **WebCodecs `VideoDecoder`** (`optimizeForLatency: true`, `hardwareAcceleration: 'prefer-hardware'`, automatic fallback if a codec like HEVC isn't supported on a client browser, plus fatal-error decoder recreation on next keyframe).
   - Low-latency **`AudioWorklet` ring buffer** with rate-adaptive jitter trimming (~60–100 ms target) supporting the camera's exact audio codec (G.711 μ-law/A-law LUT, WebCodecs `AudioDecoder` AAC/Opus, or fallback).
   - Mobile-first full-bleed dark UI: instant stream-quality pills, live FPS/latency HUD, **60 fps digital zoom & micro-pan** (with edge-push PTZ if motorized), tap-to-aim / virtual joystick / WASD / presets / device controls, live Frigate/AI overlay boxes if configured.
   - **100% relative asset & API URLs (`./api/...`, `./snapshot.jpg`)** so it embeds seamlessly inside `hub/` on the same origin!

---

## Phase 3: Occupied-Home Safety, Security & Zero-Idle Hygiene

- **Physical & family-home safety:**
  - Read-only discovery must send **zero motor commands**.
  - Never trigger sirens, alarms, camera reboots, factory calibrations, or SD formats.
  - Gate continuous PTZ on explicit-action `Stop` confirmation, camera-side bounded timeout (e.g. `PT2S`), server deadman timer, fenced Stop-before-preset, auth circuit breaker (≥ 5 min cooldown on 401/403), and single-queue serialization for hardware auto-track overrides/restores.
  - Any live physical PTZ test must be opt-in (`--live --actuate`), strictly daytime-guarded (`09:00–17:00` in `ACTUATION_TZ`), tiny nudge + measured exact restore.
- **Zero idle camera connections:**
  - Tear down upstream camera streams and any HA/Frigate sessions cleanly when the last viewer disconnects or hides (`visibilitychange` / `pagehide`).
- **Hardened defaults:**
  - Bind strictly to `127.0.0.1` by default (reverse-proxy HTTPS via `ALLOWED_ORIGINS`).
  - Enforce `Host`, `Origin`, `Sec-Fetch-Site`, exact `application/json` `Content-Type`, and bounded request bodies on all mutations and WebSocket upgrades.
  - Never log, expose, or commit credentials, tokens, passwords, private IPs, tailnet hostnames, personal names, or MAC addresses. Parameterize everything cleanly via `.env` / environment variables.

---

## Phase 4: Wire into the Multi-Camera Hub & Repo

1. Add the new camera to `hub/server.mjs` and `hub/index.html` (and `.env.example`, `deploy/<vendor-model>-viewer.service.example`, `package.json` `start:*` / `test:*` / `check`, `README.md`, and `docs/protocol.md`).
2. Verify it works cleanly in **both** All-at-Once Mosaic/Grid mode (live WebCodecs video + solo audio + AI overlay) and Individual full-control mode (closing unwatched grid streams immediately).

---

## Phase 5: Proof, Adversarial Review & Privacy Audit

Do not call it done until ALL of the following pass:

1. **Offline automated test suite (`cameras/<vendor-model>/tests/`):**
   - Synthetic video/audio fixtures + mock camera/control/HA servers — **zero live LAN I/O by default**.
   - Cover demuxing, split keyframes, continuity/framing errors, warm catch-up, idle teardown, security guards (Host/Origin/Sec-Fetch-Site/JSON/traversal/redaction), PTZ/control concurrency races, and decoder error/backpressure recovery.
   - Optional real headless Chrome Playwright E2E verifying live WebCodecs canvas rendering, non-silent AudioWorklet samples, controls, and clean teardown.
2. **Live verification (when a real camera is available):**
   - Run read-only live stream + control benchmarks and visually inspect screenshots of both the individual viewer and the Multi-Camera Hub.
   - Confirm any existing NVR/Frigate/audio services remain completely healthy with zero dropped frames.
3. **Adversarial review loop:** Have an independent reviewer audit concurrency, motor/control safety, WebSocket lifecycle, and security; fix all confirmed blockers/shoulds and add regression tests.
4. **Repo gates:**
   ```bash
   npm run check
   npm run audit:privacy
   npm test
   ```
   All three MUST pass with **0 errors and 0 privacy findings** before reporting back with measured benchmarks (cold/warm first frame, latency, control RTT, audio stats, idle teardown).
```
