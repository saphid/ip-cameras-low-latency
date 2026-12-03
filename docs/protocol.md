# Tapo C660 Wire & Control Protocol Notes

This document describes the on-the-wire protocols implemented by `tapo-c660-low-latency` for ultra-low-latency 4K/720p streaming, 16 kHz audio, and direct port-443 PTZ control on TP-Link Tapo C660 solar/battery PTZ cameras.

---

## 1. Port-8800 Encrypted Stream Protocol (`src/raw_stream_hub.mjs`)

Unlike mains-powered Tapo cameras that expose standard unencrypted RTSP on port 554, the Tapo C660 serves live video and audio over an encrypted HTTP `multipart/mixed` endpoint on **TCP port 8800** (`POST /stream`).

### 1.1 Digest Authentication & Key Exchange

1. **Challenge Request**: Client opens TCP to `<host>:8800` (with `TCP_NODELAY`) and sends a `POST /stream` multipart JSON request:
   ```json
   {
     "type": "request",
     "seq": 1,
     "params": {
       "method": "get",
       "preview": {
         "channels": [0],
         "resolutions": ["HD"],
         "audio": ["default"]
       }
     }
   }
   ```
   - `"HD"` selects the **3840×2160 HEVC (H.265)** main stream.
   - `"VGA"` selects the **1280×720 H.264** sub-stream.
2. **401 Challenge**: The camera responds with `HTTP/1.1 401 Unauthorized` and a standard RFC 2617 `WWW-Authenticate: Digest realm="...", nonce="...", qop="auth", opaque="..."` header.
3. **Authenticated Request**: Client computes standard MD5 Digest credentials using the local **Camera Account** (`TAPO_STREAM_USER` / `TAPO_STREAM_PASS`) and opens a fresh TCP socket sending `POST /stream` with the `Authorization: Digest ...` header.
4. **AES-128-CBC Key Derivation**: The camera replies with `HTTP/1.1 200 OK`, `Content-Type: multipart/mixed; boundary=--device-stream-boundary--`, and a `Key-Exchange: nonce="<kNonce>"` header:
   - `key = MD5(kNonce + ":" + TAPO_STREAM_PASS)` (16 raw bytes)
   - `iv  = MD5(TAPO_STREAM_USER + ":" + kNonce)` (16 raw bytes)

### 1.2 Multipart MPEG-TS Framing & Demuxing

Each multipart part is delimited by `----device-stream-boundary--` with headers:
- `Content-Type: video/mp2t`
- `X-If-Encrypt: 1` (encrypted with AES-128-CBC + PKCS#7 padding using the session `key`/`iv` reset per part)
- `Content-Length: <bytes>`

After decrypting each part into 188-byte MPEG-TS packets:
- **PID `0x44` — Video PES**: Annex-B elementary stream (HEVC for `HD`, H.264 for `VGA`).
- **PID `0x45` — Audio PES**: Raw 16 kHz mono ITU-T G.711 μ-law (`PCMU`) audio samples.

### 1.3 Strict Access Unit Boundaries & Bitstream Normalization

- **Strict AU Flushing**: Large 4K HEVC keyframes frequently span multiple `multipart/mixed` HTTP parts inside an unbounded video PES (`PES_packet_length == 0`). `raw_stream_hub.mjs` **never** speculatively flushes an unbounded video PES at part-end; it flushes strictly on proven Access Unit boundaries (either `expectedLen` reached for bounded PES, or the next PID `0x44` packet with `PUSI=1`), preventing split-keyframe truncation.
- **Continuity-Counter Guard**: Any MPEG-TS `TEI=1` flag or continuity-counter gap on PID `0x44` discards the damaged in-progress PES, drops subsequent deltas, and cleanly waits for the next uncorrupted IDR keyframe.
- **33-bit PTS Unwrapping**: 90 kHz MPEG-TS PES timestamps wrap every $2^{33} / 90000 \approx 26.5$ hours. `PtsUnwrapper` tracks unwrapped 64-bit `BigInt` microseconds cleanly across the wrap boundary.
- **WebCodecs Decoder Config (`avcC` / `hvcC`)**:
  - Strips emulation prevention bytes (`0x00 0x00 0x03 -> 0x00 0x00`) before parsing SPS bitfields.
  - Builds ISO/IEC 14496-15 `avcC` (including the 4-byte High-profile chroma/bit-depth extension when `profile_idc` is 100/110/122/144) and `hvcC` (23-byte header + VPS/SPS/PPS arrays with 4-byte length prefixes).
  - Builds ISO/IEC 14496-15 Annex E.3 `hvc1.<profile>.<reversed-compat-hex>.<tier><level>.<constraints>` strings compatible with both Safari (macOS/iOS) and Chrome/Edge.
- **Zero-Cold-Start GOP Ring Buffer**: Warm streams cache the latest `0x01` config packet and current GOP frames (up to 60 frames) so newly connecting browser tabs receive a keyframe in < 5 ms.

---

## 2. Port-443 Direct TPAP SPAKE2+ PTZ Protocol (`src/tapo_ptz_daemon.py`)

PTZ movement and onboard tracking switches live on HTTPS **TCP port 443** using TP-Link's **TPAP (SPAKE2+ PAKE v2 + AES-128-CCM)** protocol via a persistent Python worker (`pytapo`).

### 2.1 Transport & Session Guarantees

- **Fail-Closed Discovery (`validate_discovery_response`)**: Before loading credentials, the daemon runs a fast TCP reachability check and `discover_login`. If the camera does not explicitly advertise TPAP PAKE v2 (e.g. legacy `encrypt_type=3` replying `-40413`, or an unrecognized payload), the daemon fails closed without falling back to legacy login probes.
- **Persistent TLS Keep-Alive + `TCP_NODELAY`**: Both `TCP_NODELAY` and `SO_KEEPALIVE` are applied on `urllib3` `HTTPConnection`/`HTTPSConnection` defaults so warm PTZ commands reuse the authenticated TLS socket in a single LAN round-trip (~10–30 ms).
- **Zero Background Polling**: Packets are transmitted strictly in response to explicit user/API commands so solar/battery sleep cycles are respected.
- **Auth Circuit Breaker**: Any auth/lockout error (`-40404`, `-40418`, `TPAP_AUTHENTICATION_FAILED`, `Temporary Suspension`, etc.) opens a strict cooldown breaker (minimum 300 s, or `sec_left + 30 s` on lockout) to prevent camera account lockouts.

### 2.2 The Tapo C660 `-40209` Firmware Quirk

In `pytapo/const.py`, error code `-40209` is generically labeled `"Invalid login credentials"`. On Tapo C660 TPAP firmware, however, the camera also returns `-40209` when an already-authenticated session invokes unsupported legacy `{"method": "get"}` capability probes (such as `getMotorCapability` or `getModuleSpec`).

`src/tapo_ptz_daemon.py` explicitly excludes `-40209` from `AUTH_ERROR_CODES` when it occurs outside `login` / `pake_*` handshakes and treats it as a benign unsupported-method result during capability discovery, while still tripping the auth circuit breaker on genuine TPAP authentication errors (`-40404`, `-40418`, `pake_* failed`, `Invalid authentication data`, `Temporary Suspension`, etc.).

### 2.3 Non-Idempotent Relative Move Safety

Relative `motorMove` calls (`x_coord`, `y_coord` in degrees, 1° resolution, simultaneous pan + tilt) are **non-idempotent** — retrying a dropped HTTP reply can double-pan the gimbal.

- `_send_tpap_no_retry()` constructs the exact TPAP AES-128-CCM encrypted frame (`uint32be(seq) || ciphertext || 16B_CCM_tag`), increments `transport.seq`, and executes a **single** `session.post(..., allow_redirects=False)` with zero SDK retries.
- Any network/read/redirect/malformed-reply error **after** HTTP POST dispatch returns `{ ok: false, dispatched: true, outcomeUnknown: true, errorKind: "transport_uncertain" }` and is **never** replayed on the direct transport or any Home Assistant fallback.
- Continuous `manualMove` is gated on explicit confirmation of `motor.stop` support in capability discovery, backed by a camera-wide 1.5 s server-side dead-man timer and strict `stopMove` reply validation (`error_code === 0` explicit integer on a matching `stopMove` entry).

---

## 3. Binary WebSocket Wire Framing (`/api/raw-ws`, `/api/ptz-ws`)

All multi-byte integers are **Big-Endian (network byte order)**.

### 3.1 Server → Client Binary Frames (`/api/raw-ws`)

| Type | Byte 0 | Layout | Description |
| :--- | :--- | :--- | :--- |
| **Video Config** | `0x01` | `[0x01][codecId:u8][width:u16][height:u16][codecStrLen:u16][codecStr:utf8][avcC/hvcC:bytes]` | Sent before first video frame and on parameter change. `codecId`: `1` = H.264 (`avcC`), `2` = HEVC (`hvcC`). |
| **Video Frame** | `0x02` | `[0x02][flags:u8][ptsUs:u64][serverEpochMs:u64][len0:u32][nal0]...[lenN:u32][nalN]` | `flags & 0x01` = keyframe (IDR). VCL NALs only (SPS/PPS/VPS/AUD/SEI stripped), 4-byte length-prefixed AVCC/HVCC format ready for `EncodedVideoChunk`. |
| **Audio Chunk** | `0x03` | `[0x03][audioCodec:u8][sampleRate:u16][ptsUs:u64][pcmuBytes...]` | `audioCodec`: `1` = G.711 μ-law (`PCMU`). `sampleRate`: `16000` Hz mono. |

### 3.2 Client → Server Binary Frames (`/api/raw-ws` & `/api/ptz-ws`)

| Type | Byte 0 | Layout | Description |
| :--- | :--- | :--- | :--- |
| **PTZ Step Move** | `0x10` | `[0x10][xDeg:i8][yDeg:i8][flags:u8][seq:u16]` | Signed 1°-precision relative move (`xDeg > 0` right, `yDeg > 0` up; clamped to camera motor range). `flags & 0x02 === 0` cancels active auto-follow. `seq` is echoed in the JSON `ptz_ack` reply. |

### 3.3 Bidirectional JSON Text Frames

- **Client → Server**:
  - `{ "type": "ping", "t": <clientEpochMs> }` → `{ "type": "pong", "t": ..., "serverMs": ... }` (clock-offset estimation for honest latency HUD)
  - `{ "type": "aim", "x": 0..1, "y": 0..1, "reqId": <id> }`
  - `{ "type": "follow", "id": "...", "x": 0..1, "y": 0..1, "handoffToNpu": true|false, "reqId": <id> }`
  - `{ "type": "stop", "reqId": <id> }` (stops follow & restores hardware tracking baseline)
  - `{ "type": "stop_move", "reqId": <id> }` (cancels pending moves & stops continuous motor movement)
  - `{ "type": "hw_autotrack", "enabled": true|false, "reqId": <id> }`
- **Server → Client**:
  - `ptz_ack`, `cmd_ack`, `tracker` (live person boxes + follow state), `stream_status` (resolution, codec, FPS, error state).

### 3.4 Per-Client Backpressure Budget

To keep glass-to-glass latency near zero on congested Wi-Fi/cellular links:
- Soft backpressure threshold: `256 KiB` (drops delta video frames and waits for next clean keyframe once socket drains below `64 KiB`).
- Audio / non-essential telemetry skip threshold: `128 KiB`.
- Hard queue budget: `512 KiB` (allowing a single drained keyframe up to `2 MiB`) and 5 s stall timeout before disconnecting the stalled client cleanly with close code `1008`.

---

## 4. Browser Player & AudioWorklet (`src/public/index.html`)

- **WebCodecs Zero-Buffer Decode**: `VideoDecoder` configured with `optimizeForLatency: true` and `hardwareAcceleration: 'prefer-hardware'`, keeping only the newest decoded `VideoFrame` and closing superseded frames immediately.
- **Pure-JS μ-law `AudioWorklet`**: Decodes 16 kHz G.711 μ-law via a 256-entry `Float32Array` lookup table and resamples with linear interpolation inside a lock-free 4096-sample ring buffer capped at ~128 ms (auto-trimmed to ~60 ms target latency) with gentle decay on underruns.
- **60 fps 4K Digital Micro-Pan**: When digitally zoomed (`1.6×` / `2.2×` or pinch/scroll up to `3.0×`), joystick/WASD pans the cropped 4K canvas at 60 fps with zero motor latency; pushing past the viewport edge smoothly dispatches a binary WS physical gimbal step and recenters the digital viewport.
- **Solar Battery Protection**: Automatically tears down WebSocket subscriptions and suspends audio when the browser tab becomes hidden (`visibilitychange` / `pagehide`) and reconnects cleanly on return.

---

## 5. USB-C PD Cable & Solar/Battery Power Notes

- **Solar / Battery Behavior**: The Tapo C660 aggressively sleeps its Wi-Fi and streaming subsystem when idle. Keep `IDLE_SHUTDOWN_MS` short (default `25000` ms) and avoid background polling so the battery recharges reliably.
- **USB-C Power Delivery (PD) Cable Quirk**: Like many 5 V USB-C IoT cameras, the Tapo C660 expects a 5 V supply and may **refuse to draw power from USB-C PD chargers over a C-to-C cable** if the camera lacks the required 5.1 kΩ `CC1`/`CC2` pull-down resistors. If you power the C660 continuously indoors or during bench testing, use a **USB-A to USB-C cable** (or a 5 V non-PD supply / official Tapo solar panel) so 5 V VBUS is always present.
- **Offline/Recharging UX**: When the battery is depleted or waking up, port 8800 and port 443 may return `EHOSTUNREACH` or `ETIMEDOUT`. The hub and PTZ daemon treat network unreachability separately from authentication errors — network timeouts **never** trip the 5-minute auth circuit breaker.
