#!/usr/bin/env node
/**
 * Back Deck (Tapo C210) Ultra-Low-Latency 2K H.264 + 8kHz G.711 A-law Audio
 * & Direct Port-2020 ONVIF PTZ Viewer Server
 *
 * - Primary path: Zero-buffer raw Tapo port-8800 AES-128-CBC MPEG-TS -> pure-JS demuxer ->
 *   RFC 6455 WebSocket (/api/raw-ws?stream=2k|sd) -> Browser WebCodecs VideoDecoder + AudioWorklet.
 *     * 2k (HD):  2304x1296 H.264 High@L5.0 @ 25 fps + 8000 Hz G.711 A-law (PCMA) mono
 *     * sd (VGA):  640x360  H.264 High@L3.0 @ 25 fps + 8000 Hz G.711 A-law (PCMA) mono
 * - Fallback path (WebRTC / MSE): Spawns a viewer-owned isolated go2rtc child process
 *   (127.0.0.1:1985 / 127.0.0.1:8557) strictly on demand from ./go2rtc.yaml (0 MB when idle,
 *   ZERO calls or mutations to Frigate's go2rtc or shared config files).
 * - Snapshots: Grabbed directly from RawTapoStreamHub H.264 keyframes (zero go2rtc dependency).
 * - Direct PTZ: Port-2020 ONVIF SOAP (~7-15 ms LAN RTT) with verified StopResponse gating,
 *   camera-side PT2S ContinuousMove timeout, fenced Stop-vs-ContinuousMove ordering,
 *   preset stop-before-dispatch guard, auth circuit breaker, and safe HA fallback.
 * - Security: Unconditional 127.0.0.1 bind only, strict Host & ALLOWED_ORIGINS allowlists,
 *   application/json CSRF guard on mutations, bounded JSON bodies, zero secrets/MACs exposed.
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { HomeAssistantPTZ, FrigatePersonTracker } from './ptz_tracker.mjs';
import { RawTapoStreamHub, loadBackDeckPort8800CredsAsync } from './raw_stream_hub.mjs';
import { DirectOnvifPTZ } from './direct_onvif_ptz.mjs';
import { upgradeWebSocket } from './raw_ws.mjs';
import { FastDetectorClient, fastDetectorConfigFromEnv, fastDetectorUnavailableReason } from './fast_detector.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT !== undefined ? parseInt(process.env.PORT, 10) : 8867;

// R8: Enforce strictly loopback-only listener; reject any non-127.0.0.1 BIND_HOST override
const RAW_BIND_HOST = (process.env.BIND_HOST || '127.0.0.1').trim();
if (RAW_BIND_HOST !== '127.0.0.1') {
  throw new Error(`Refusing non-loopback BIND_HOST "${RAW_BIND_HOST}"; only 127.0.0.1 is allowed`);
}
const BIND_HOST = '127.0.0.1';

// R4: Viewer-owned isolated go2rtc defaults (never touches Frigate's 1984/8554 or shared config)
const GO2RTC_HOST = '127.0.0.1';
const GO2RTC_HTTP_PORT = parseInt(process.env.GO2RTC_HTTP_PORT || '1985', 10);
const GO2RTC_RTSP_PORT = parseInt(process.env.GO2RTC_RTSP_PORT || '8557', 10);
const GO2RTC_MANAGED = process.env.GO2RTC_MANAGED !== '0';
const GO2RTC_BIN = process.env.GO2RTC_BIN || path.join(__dirname, 'go2rtc');
const GO2RTC_CONFIG = process.env.GO2RTC_CONFIG || path.join(__dirname, 'go2rtc.yaml');

const FRIGATE_CONFIG_PATH = process.env.TAPO_CONFIG_PATH || process.env.FRIGATE_CONFIG || '';
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const IDLE_SHUTDOWN_MS = parseInt(process.env.IDLE_SHUTDOWN_MS || '25000', 10);

const CAMERA_HOST = (process.env.TAPO_HOST || '').trim();
const RAW_STREAM_PORT = process.env.RAW_STREAM_PORT ? parseInt(process.env.RAW_STREAM_PORT, 10) : 8800;
const ONVIF_PORT = process.env.ONVIF_PORT ? parseInt(process.env.ONVIF_PORT, 10) : 2020;

const ALLOWED_STREAMS = new Set(['back_deck_2k', 'back_deck_sd']);
const RAW_ALLOWED_STREAMS = new Set(['2k', 'sd']);
const BOUNDARY = Buffer.from('----device-stream-boundary--');

const WS_SOFT_BACKPRESSURE_BYTES = 256 * 1024;
const WS_RESUME_BYTES = 64 * 1024;
const WS_NON_ESSENTIAL_SKIP_BYTES = 128 * 1024;
const WS_HARD_LIMIT_BYTES = 512 * 1024;
const WS_MAX_SINGLE_FRAME_BYTES = 2 * 1024 * 1024;
const WS_STALL_TIMEOUT_MS = 5000;
const WS_STALL_CHECK_INTERVAL_MS = 1000;
const MANUAL_MOVE_DEADMAN_MS = 1500;
const MANUAL_STOP_MAX_ATTEMPTS = 2;
const MANUAL_STOP_RETRY_DELAY_MS = 180;
const MANUAL_FENCE_WAIT_MS = 1800;
const PIPE_BACKPRESSURE_STALL_MS = 5000;

export function normalizeOrigin(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

const DEFAULT_ALLOWED_ORIGINS = [];

export function createOriginPolicy({
  envAllowedOrigins = process.env.ALLOWED_ORIGINS,
  defaultPublicOrigins = DEFAULT_ALLOWED_ORIGINS,
  actualPort = null,
} = {}) {
  const publicOrigins = [];
  const rawList = (typeof envAllowedOrigins === 'string' && envAllowedOrigins.trim())
    ? envAllowedOrigins.split(',')
    : defaultPublicOrigins;
  for (const raw of rawList) {
    const norm = normalizeOrigin(raw);
    if (norm) publicOrigins.push(norm);
  }

  let boundPort = Number.isInteger(actualPort) && actualPort > 0 ? actualPort : null;
  const allowedOrigins = new Set();
  const allowedHosts = new Set();

  const rebuild = () => {
    allowedOrigins.clear();
    allowedHosts.clear();
    for (const o of publicOrigins) {
      allowedOrigins.add(o);
    }
    if (Number.isInteger(boundPort) && boundPort > 0) {
      const loopIp = normalizeOrigin(`http://127.0.0.1:${boundPort}`);
      const loopHost = normalizeOrigin(`http://localhost:${boundPort}`);
      if (loopIp) allowedOrigins.add(loopIp);
      if (loopHost) allowedOrigins.add(loopHost);
    }
    for (const o of allowedOrigins) {
      try {
        allowedHosts.add(new URL(o).host.toLowerCase());
      } catch {}
    }
  };
  rebuild();

  return {
    allowedOrigins,
    allowedHosts,
    setBoundPort(port) {
      if (Number.isInteger(port) && port > 0) {
        boundPort = port;
        rebuild();
      }
    },
    isHostAllowed(req) {
      const rawHost = String(req?.headers?.host || '').trim().toLowerCase();
      return Boolean(rawHost && allowedHosts.has(rawHost));
    },
    isOriginAllowed(req, { requireOrigin = true } = {}) {
      const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (secFetchSite === 'cross-site') return false;

      const rawHost = String(req.headers['host'] || '').trim().toLowerCase();
      if (!rawHost || !allowedHosts.has(rawHost)) return false;

      const rawOrigin = req.headers['origin'];
      if (rawOrigin === undefined || rawOrigin === null || String(rawOrigin).trim() === '') {
        return !requireOrigin;
      }
      const normOrigin = normalizeOrigin(String(rawOrigin));
      if (!normOrigin) return false;
      return allowedOrigins.has(normOrigin);
    },
  };
}

const originPolicy = createOriginPolicy({
  envAllowedOrigins: process.env.ALLOWED_ORIGINS,
  defaultPublicOrigins: DEFAULT_ALLOWED_ORIGINS,
  actualPort: Number.isInteger(PORT) && PORT > 0 ? PORT : null,
});

function isOriginAllowed(req, opts) {
  return originPolicy.isOriginAllowed(req, opts);
}

function hasJsonContentType(req) {
  const ct = String(req.headers['content-type'] || '').trim().toLowerCase();
  return /^application\/json(?:\s*;|$)/i.test(ct);
}

function guardMutationRequest(req, res) {
  if (!isOriginAllowed(req, { requireOrigin: true })) {
    sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
    return false;
  }
  if (!hasJsonContentType(req)) {
    sendJson(res, 415, { ok: false, error: 'Unsupported Media Type: application/json required' });
    return false;
  }
  return true;
}

const md5hex = (s) => crypto.createHash('md5').update(s).digest('hex');
const md5buf = (s) => crypto.createHash('md5').update(s).digest();

function go2rtcReq(method, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: GO2RTC_HOST, port: GO2RTC_HTTP_PORT, path: reqPath, method, timeout: 4000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('go2rtc timeout')); });
    req.end();
  });
}

/**
 * R4: Viewer-owned isolated go2rtc child supervisor.
 * Spawned lazily ONLY when a WebRTC/MSE fallback client requests a stream,
 * and terminated cleanly when all fallback publishers stop. Never mutates Frigate's go2rtc.
 */
class ManagedGo2rtc {
  constructor({ onExit = null } = {}) {
    this.proc = null;
    this.startPromise = null;
    this._onExit = onExit;
  }

  isRunning() {
    return Boolean(this.proc && this.proc.exitCode === null && this.proc.signalCode === null);
  }

  async ensureRunning() {
    if (!GO2RTC_MANAGED) return true;
    if (this.isRunning()) {
      try {
        const r = await go2rtcReq('GET', '/api');
        if (r.status === 200) return true;
      } catch {}
    }
    if (!this.startPromise) {
      this.startPromise = this._spawnAndWait().finally(() => {
        this.startPromise = null;
      });
    }
    return this.startPromise;
  }

  async _spawnAndWait() {
    if (!fs.existsSync(GO2RTC_BIN) || !fs.existsSync(GO2RTC_CONFIG)) {
      throw new Error('Isolated fallback go2rtc binary or config missing');
    }
    this.stop();
    const child = spawn(GO2RTC_BIN, ['-config', GO2RTC_CONFIG], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.proc = child;
    child.stderr.on('data', () => {});
    child.on('exit', () => {
      if (this.proc === child) {
        this.proc = null;
        this._onExit?.();
      }
    });
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (this.proc !== child) throw new Error('Isolated go2rtc exited early');
      try {
        const r = await go2rtcReq('GET', '/api');
        if (r.status === 200) return true;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    this.stop();
    throw new Error('Isolated go2rtc failed to become ready');
  }

  stop() {
    if (!this.proc) return;
    const child = this.proc;
    this.proc = null;
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 800).unref();
  }
}

const managedGo2rtc = new ManagedGo2rtc({
  onExit: () => {
    // R6: If viewer-owned go2rtc exits unexpectedly, tear down any unreferenced publishers immediately
    for (const p of Object.values(publishers)) {
      if (p.running && p.refCount === 0) {
        p.stop();
      }
    }
  },
});

function maybeStopManagedGo2rtc() {
  if (!GO2RTC_MANAGED) return;
  const anyActive = Object.values(publishers).some((p) => p.running || p.refCount > 0);
  if (!anyActive) {
    managedGo2rtc.stop();
  }
}

async function isRtspProducerActive(name) {
  try {
    const res = await go2rtcReq('GET', `/api/streams?src=${encodeURIComponent(name)}`);
    if (res.status !== 200) return false;
    const data = JSON.parse(res.body);
    return (data.producers || []).some((p) => p.format_name === 'rtsp' && Array.isArray(p.medias) && p.medias.length >= 1);
  } catch {
    return false;
  }
}

/**
 * R9/R6: Return integer consumer count on verified HTTP 200, 0 when the managed go2rtc
 * child is confirmed not running, or null on transient query failure while running.
 */
async function getGo2rtcConsumerCount(name) {
  if (GO2RTC_MANAGED && !managedGo2rtc.isRunning()) {
    return 0;
  }
  try {
    const res = await go2rtcReq('GET', `/api/streams?src=${encodeURIComponent(name)}`);
    if (res.status !== 200) return null;
    const data = JSON.parse(res.body);
    if (!data || typeof data !== 'object') return null;
    return Array.isArray(data.consumers) ? data.consumers.length : 0;
  } catch {
    if (GO2RTC_MANAGED && !managedGo2rtc.isRunning()) return 0;
    return null;
  }
}

function getPort8800CredsAsync() {
  return loadBackDeckPort8800CredsAsync({
    configPath: FRIGATE_CONFIG_PATH,
    host: CAMERA_HOST,
    port: RAW_STREAM_PORT,
    allowCmdFallback: Boolean(process.env.TAPO_CLOUD_PASS_CMD) && process.env.DISABLE_CMD_FALLBACK !== '1',
  });
}

/**
 * On-demand port-8800 -> FFmpeg -> viewer-owned isolated go2rtc RTSP publisher for WebRTC/MSE fallback.
 * Copies H.264 natively (zero video re-encode) and transcodes 8kHz G.711 A-law -> Opus (WebRTC) + AAC (MSE).
 * Respects video pipe backpressure with bounded stall recovery (R10) and generation-fenced idle checks (R9).
 */
export class TapoPublisher {
  constructor(streamName, resolution, {
    idleShutdownMs = IDLE_SHUTDOWN_MS,
    getConsumerCountFn = getGo2rtcConsumerCount,
    ensureGo2rtcFn = () => managedGo2rtc.ensureRunning(),
    onStopped = maybeStopManagedGo2rtc,
  } = {}) {
    this.streamName = streamName;
    this.resolution = resolution; // 'HD' | 'VGA'
    this.videoCodec = 'h264';
    this.idleShutdownMs = idleShutdownMs;
    this._getConsumerCount = getConsumerCountFn;
    this._ensureGo2rtc = ensureGo2rtcFn;
    this._onStopped = onStopped;
    this.refCount = 0;
    this.acquireGen = 0;
    this.pipelineGen = 0;
    this.idleTimer = null;
    this.running = false;
    this.stopping = false;
    this.ff = null;
    this.sock = null;
    this.pipeStallTimer = null;
    this.reconnectTimer = null;
    this.startPromise = null;
    this.lastError = null;
  }

  acquire() {
    this.refCount++;
    this.acquireGen++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    return this.ensureStarted();
  }

  release() {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount === 0) {
      if (this.running && !this.idleTimer) {
        this._scheduleIdleCheck();
      } else if (!this.running) {
        // R6: Clean up managed go2rtc when final reference leaves an already-failed/stopped publisher
        this._onStopped?.();
      }
    }
  }

  _scheduleIdleCheck() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const checkGen = this.acquireGen;
    this.idleTimer = setTimeout(async () => {
      this.idleTimer = null;
      if (this.refCount > 0 || this.acquireGen !== checkGen || !this.running) return;
      const consumers = await this._getConsumerCount(this.streamName);
      // R9: Re-verify refCount and acquireGen AFTER awaiting; treat unknown (null) as active
      if (this.refCount > 0 || this.acquireGen !== checkGen || !this.running) return;
      if (consumers === null || consumers > 0) {
        this._scheduleIdleCheck();
        return;
      }
      console.log(`[${this.streamName}] idle timeout (0 consumers); stopping publisher`);
      this.stop();
    }, this.idleShutdownMs);
  }

  async ensureStarted() {
    if (this.running && await isRtspProducerActive(this.streamName)) {
      return true;
    }
    if (!this.startPromise) {
      this.startPromise = this._startAndWait().finally(() => {
        this.startPromise = null;
      });
    }
    return this.startPromise;
  }

  async _startAndWait() {
    await this._ensureGo2rtc();
    if (!this.running) {
      this.stopping = false;
      this.running = true;
      await this._spawnPipeline();
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && this.running) {
      if (await isRtspProducerActive(this.streamName)) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return await isRtspProducerActive(this.streamName);
  }

  _clearPipeStallTimer() {
    if (this.pipeStallTimer) {
      clearTimeout(this.pipeStallTimer);
      this.pipeStallTimer = null;
    }
  }

  _cleanupPipeline() {
    this._clearPipeStallTimer();
    if (this.sock) {
      try { this.sock.destroy(); } catch {}
      this.sock = null;
    }
    if (this.ff) {
      const proc = this.ff;
      this.ff = null;
      try { proc.stdio[3]?.end(); proc.stdio[3]?.destroy(); } catch {}
      try { proc.stdio[4]?.end(); proc.stdio[4]?.destroy(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch {}
        }
      }, 800).unref();
    }
  }

  _scheduleReconnect() {
    if (this.stopping) {
      this.running = false;
      this._onStopped?.();
      return;
    }
    if (this.reconnectTimer) return;
    const reconnectGen = this.acquireGen;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopping) {
        this.running = false;
        this._onStopped?.();
        return;
      }
      // R5: WebRTC clients close their signaling WS after ICE connects, so refCount may be 0
      // while media consumers are still playing — consult consumer count before shutting down!
      if (this.refCount === 0) {
        const consumers = await this._getConsumerCount(this.streamName);
        if (this.stopping) return;
        if (this.refCount === 0 && this.acquireGen === reconnectGen && consumers === 0) {
          this.running = false;
          this._onStopped?.();
          return;
        }
      }
      console.log(`[${this.streamName}] reconnecting to Back Deck C210 (${this.resolution})`);
      this._spawnPipeline().catch(() => {});
    }, 1500);
  }

  async _spawnPipeline() {
    this._cleanupPipeline();
    const myGen = ++this.pipelineGen;
    let creds;
    try {
      creds = await getPort8800CredsAsync();
    } catch (err) {
      if (this.pipelineGen !== myGen || this.stopping) return;
      this.lastError = err.message;
      this.running = false;
      this._onStopped?.();
      return;
    }
    if (this.pipelineGen !== myGen || this.stopping || !this.running) return;

    const ff = spawn(
      FFMPEG_BIN,
      [
        '-hide_banner', '-loglevel', 'warning',
        '-fflags', '+nobuffer+discardcorrupt', '-flags', 'low_delay',
        '-probesize', '32768', '-analyzeduration', '80000',
        '-f', 'mpegts', '-i', 'pipe:3',
        '-fflags', '+nobuffer', '-probesize', '32', '-analyzeduration', '0',
        '-f', 'alaw', '-ar', '8000', '-ac', '1', '-i', 'pipe:4',
        '-map', '0:v:0', '-map', '1:a:0', '-map', '1:a:0',
        '-fps_mode', 'passthrough',
        '-c:v', 'copy',
        '-c:a:0', 'libopus', '-ar:a:0', '48000', '-ac:a:0', '1', '-b:a:0', '48k',
        '-application', 'lowdelay', '-frame_duration', '20',
        '-c:a:1', 'aac', '-ar:a:1', '16000', '-ac:a:1', '1', '-b:a:1', '48k',
        '-max_interleave_delta', '0', '-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1',
        '-f', 'rtsp', '-rtsp_transport', 'tcp',
        `rtsp://${GO2RTC_HOST}:${GO2RTC_RTSP_PORT}/${this.streamName}`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] }
    );
    this.ff = ff;
    const vPipe = ff.stdio[3];
    const aPipe = ff.stdio[4];
    vPipe.on('error', () => {});
    aPipe.on('error', () => {});

    ff.stderr.on('data', (d) => {
      const msg = d.toString().trim();
      if (msg && !/not enough frames to estimate rate|Timestamps are unset|Guessed Channel Layout/i.test(msg)) {
        console.warn(`[${this.streamName}:ff] ${msg}`);
      }
    });

    ff.on('exit', (code, sig) => {
      if (this.ff === ff) {
        this.ff = null;
        this._clearPipeStallTimer();
        if (this.sock) { try { this.sock.destroy(); } catch {} this.sock = null; }
        if (!this.stopping) {
          console.warn(`[${this.streamName}] ffmpeg exited (code=${code} sig=${sig})`);
          this._scheduleReconnect();
        }
      }
    });

    const body = JSON.stringify({
      params: { preview: { audio: ['default'], channels: [0], resolutions: [this.resolution] }, method: 'get' },
      seq: 1,
      type: 'request',
    });
    const buildReq = (auth = '') =>
      `POST /stream HTTP/1.1\r\nHost: ${creds.host}:${creds.port}\r\nContent-Type: multipart/mixed; boundary=--client-stream-boundary--\r\nConnection: keep-alive\r\n${auth}\r\n` +
      `----client-stream-boundary--\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}\r\n`;

    const s1 = net.connect(creds.port, creds.host, () => s1.write(buildReq()));
    s1.setNoDelay(true);
    s1.setTimeout(5000, () => s1.destroy());
    let h1 = '';
    s1.on('error', (err) => {
      this.lastError = `tapo challenge failed: ${err.code || err.message}`;
    });
    s1.on('data', (d) => {
      h1 += d.toString('latin1');
      if (h1.includes('\r\n\r\n')) s1.destroy();
    });
    s1.on('close', () => {
      if (this.stopping || this.ff !== ff || this.pipelineGen !== myGen) return;
      const realm = (h1.match(/realm="([^"]+)"/) || [])[1];
      const nonce = (h1.match(/nonce="([^"]+)"/) || [])[1];
      const opaque = (h1.match(/opaque="([^"]+)"/) || [])[1] || '';
      if (!realm || !nonce) {
        this.lastError = 'tapo digest challenge missing';
        this._cleanupPipeline();
        this._scheduleReconnect();
        return;
      }

      const cnonce = crypto.randomBytes(8).toString('hex');
      const nc = '00000001';
      const ha1 = md5hex(`${creds.user}:${realm}:${creds.pass}`);
      const ha2 = md5hex('POST:/stream');
      const resp = md5hex(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
      const auth =
        `Authorization: Digest username="${creds.user}", realm="${realm}", nonce="${nonce}", ` +
        `uri="/stream", qop=auth, nc=${nc}, cnonce="${cnonce}", response="${resp}", opaque="${opaque}"\r\n`;

      const s2 = net.connect(creds.port, creds.host, () => s2.write(buildReq(auth)));
      this.sock = s2;
      s2.setNoDelay(true);
      s2.setTimeout(15000, () => s2.destroy());

      let buf = Buffer.alloc(0);
      let headerParsed = false;
      let key = null;
      let iv = null;
      let videoStarted = false;
      let vPipePaused = false;
      const kfNal = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67]); // H.264 SPS
      let patPmtPkts = [];

      // R10: Bound video pipe write backpressure so stalled FFmpeg never causes unbounded memory growth
      const applyVideoBackpressure = () => {
        if (vPipePaused || s2.destroyed) return;
        vPipePaused = true;
        try { s2.pause(); } catch {}
        this._clearPipeStallTimer();
        this.pipeStallTimer = setTimeout(() => {
          this.pipeStallTimer = null;
          if (this.ff === ff && !this.stopping) {
            this.lastError = 'fallback ffmpeg video pipe stalled';
            this._cleanupPipeline();
            this._scheduleReconnect();
          }
        }, PIPE_BACKPRESSURE_STALL_MS);
        vPipe.once('drain', () => {
          vPipePaused = false;
          this._clearPipeStallTimer();
          if (this.sock === s2 && !s2.destroyed && !this.stopping) {
            try { s2.resume(); } catch {}
          }
        });
      };

      s2.on('error', (err) => {
        this.lastError = `tapo stream error: ${err.code || err.message}`;
      });

      s2.on('data', (chunk) => {
        if (this.ff !== ff || this.pipelineGen !== myGen) { s2.destroy(); return; }
        buf = Buffer.concat([buf, chunk]);
        if (!headerParsed) {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) return;
          const hdrStr = buf.subarray(0, idx).toString('latin1');
          const kx = (hdrStr.match(/Key-Exchange:\s*([^\r\n]+)/i) || [])[1] || '';
          const kNonce = (kx.match(/nonce="([^"]+)"/) || [])[1];
          if (!kNonce) {
            this.lastError = 'tapo Key-Exchange nonce missing';
            s2.destroy();
            return;
          }
          key = md5buf(`${kNonce}:${creds.pass}`);
          iv = md5buf(`${creds.user}:${kNonce}`);
          buf = buf.subarray(idx + 4);
          headerParsed = true;
          this.lastError = null;
          console.log(`[${this.streamName}] connected to Back Deck C210 (${this.resolution}/h264)`);
        }

        while (true) {
          const bIdx = buf.indexOf(BOUNDARY);
          if (bIdx === -1) break;
          const pStart = bIdx + BOUNDARY.length + 2;
          const pHdrEnd = buf.indexOf('\r\n\r\n', pStart);
          if (pHdrEnd === -1) break;
          const pHdr = buf.subarray(pStart, pHdrEnd).toString('latin1');
          const cl = parseInt((pHdr.match(/Content-Length:\s*(\d+)/i) || [])[1] || '0', 10);
          const ct = ((pHdr.match(/Content-Type:\s*([^\r\n]+)/i) || [])[1] || '').trim();
          const enc = ((pHdr.match(/X-If-Encrypt:\s*(\d+)/i) || [])[1] || '0').trim();
          const payStart = pHdrEnd + 4;
          if (payStart + cl > buf.length) break;
          const pay = buf.subarray(payStart, payStart + cl);
          buf = buf.subarray(payStart + cl);

          if (ct === 'video/mp2t' && cl > 0) {
            let ts = pay;
            if (enc === '1') {
              try {
                const dec = crypto.createDecipheriv('aes-128-cbc', key, iv);
                ts = Buffer.concat([dec.update(pay), dec.final()]);
              } catch {
                continue;
              }
            }
            const vOut = [];
            const aOut = [];
            for (let off = 0; off + 188 <= ts.length; off += 188) {
              if (ts[off] !== 0x47) continue;
              const pid = ((ts[off + 1] & 0x1F) << 8) | ts[off + 2];
              if (pid === 0x45) {
                const pusi = (ts[off + 1] & 0x40) !== 0;
                const afc = (ts[off + 3] >> 4) & 3;
                let p = off + 4;
                if (afc === 2) continue;
                if (afc === 3) p += 1 + ts[p];
                if (p >= off + 188) continue;
                const pl = ts.subarray(p, off + 188);
                const data = (pusi && pl[0] === 0 && pl[1] === 0 && pl[2] === 1)
                  ? pl.subarray(9 + pl[8])
                  : (!pusi ? pl : null);
                if (data && data.length) aOut.push(data);
              } else {
                const pkt = ts.subarray(off, off + 188);
                if (!videoStarted) {
                  if (pid === 0x0000 || pid === 0x1000) {
                    if (patPmtPkts.length < 4) patPmtPkts.push(Buffer.from(pkt));
                  } else if (pid === 0x44 && pkt.includes(kfNal)) {
                    videoStarted = true;
                    for (const hdrPkt of patPmtPkts) vOut.push(hdrPkt);
                    patPmtPkts = [];
                    vOut.push(pkt);
                  }
                } else {
                  vOut.push(pkt);
                }
              }
            }
            if (videoStarted && vOut.length && !vPipe.destroyed) {
              const ok = vPipe.write(Buffer.concat(vOut));
              if (!ok) {
                applyVideoBackpressure();
              }
            }
            if (videoStarted && aOut.length && !aPipe.destroyed && aPipe.writableLength < 16 * 1024) {
              aPipe.write(Buffer.concat(aOut));
            }
          }
        }
        if (buf.length > 8 * 1024 * 1024) {
          buf = buf.subarray(buf.length - 1024 * 1024);
        }
      });

      s2.on('close', () => {
        if (this.sock === s2) {
          this.sock = null;
          if (!this.stopping) {
            this._cleanupPipeline();
            this._scheduleReconnect();
          }
        }
      });
    });
  }

  stop() {
    this.stopping = true;
    this.running = false;
    this.pipelineGen++;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this._cleanupPipeline();
    this._onStopped?.();
  }
}

const publishers = {
  back_deck_2k: new TapoPublisher('back_deck_2k', 'HD'),
  back_deck_sd: new TapoPublisher('back_deck_sd', 'VGA'),
};

export async function acquireStream(streamName, pubMap = publishers) {
  const pub = pubMap[streamName];
  if (!pub) throw new Error('Unknown stream');
  let ok = false;
  try {
    ok = await pub.acquire();
  } catch (err) {
    // R6: Always release refCount on startup rejection so failed attempts never leak references
    pub.release();
    throw err;
  }
  if (!ok) {
    pub.release();
    throw new Error(`${streamName} failed to start`);
  }
  return () => pub.release();
}

const indexHtmlPath = path.join(__dirname, 'index.html');

/**
 * CAMERA_NAME: display name shown on the viewer page instead of "Back Deck". Letters, digits, spaces and
 * . _ - ( ) only (safe in HTML text and JS string literals); anything else is ignored with a warning.
 */
export const DEFAULT_CAMERA_NAME = 'Back Deck';
export function parseCameraName(raw) {
  const name = String(raw || '').trim();
  if (!name) return null;
  return /^[\p{L}\p{N} ._()-]{1,40}$/u.test(name) ? name : null;
}
export function applyCameraName(html, name, defaultName = DEFAULT_CAMERA_NAME) {
  const text = Buffer.isBuffer(html) ? html.toString('utf8') : String(html);
  return name ? text.split(defaultName).join(name) : text;
}
const CAMERA_NAME = parseCameraName(process.env.CAMERA_NAME);
if ((process.env.CAMERA_NAME || '').trim() && !CAMERA_NAME) {
  console.warn('[viewer] CAMERA_NAME ignored (letters, digits, spaces and . _ - ( ) only, up to 40 characters)');
}

/**
 * Browser visual tracker module (MeanShiftTracker). Served same-origin so the viewer can import it lazily.
 * Lookup: FOLLOW_ENGINE_PATH, then a copy beside this server (deployed layout), then the repo hub copy.
 */
export function resolveFollowEnginePath(env = process.env, baseDir = __dirname) {
  const candidates = [
    (env.FOLLOW_ENGINE_PATH || '').trim(),
    path.join(baseDir, 'follow_engine.mjs'),
    path.join(baseDir, '..', '..', 'hub', 'follow_engine.mjs'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}
const followEnginePath = resolveFollowEnginePath();
// Viewer-side visual follow controller (DOM-free; the page imports it next to follow_engine.mjs)
const visualClientPath = path.join(__dirname, 'visual_follow_client.mjs');
const visualClientAvailable = (() => {
  try { return fs.statSync(visualClientPath).isFile(); } catch { return false; }
})();
let controlChannelSeq = 0;

const rawHub = new RawTapoStreamHub({
  configPath: FRIGATE_CONFIG_PATH,
  host: CAMERA_HOST,
  port: RAW_STREAM_PORT,
  idleShutdownMs: IDLE_SHUTDOWN_MS,
  allowOpFallback: process.env.DISABLE_OP_FALLBACK !== '1',
});

const haPtz = new HomeAssistantPTZ();
const ptz = new DirectOnvifPTZ({
  host: CAMERA_HOST,
  port: ONVIF_PORT,
  configPath: FRIGATE_CONFIG_PATH,
  fallbackPtz: haPtz,
});
// Fast person detector child (FAST_DETECTOR=1): steers software follow from ~12 fps boxes ~50 ms after each frame.
const fastCfg = fastDetectorConfigFromEnv(process.env, __dirname);
const fastWhyNot = fastDetectorUnavailableReason(fastCfg);
if (fastCfg.enabled && fastWhyNot) console.log(`[fast-detector] disabled: ${fastWhyNot}`);
const fastDetector = fastWhyNot ? null : new FastDetectorClient({ rawHub, ...fastCfg });
// Without the tracker modules the viewer cannot report boxes; disable visual follow so Frigate steps are never held.
const tracker = new FrigatePersonTracker(ptz, {
  ...(followEnginePath && visualClientAvailable ? {} : { visualFollow: { enabled: false } }),
  fastDetector,
  fastFollow: { enabled: Boolean(fastDetector) },
});

export function createMotorControl() {
  return {
    gen: 0,
    manualMoveSessionId: 0,
    stopConfirmId: 0,
    active: false,
    stopPending: false,
    ownerClient: null,
    deadManTimer: null,
    deadManDeadlineMs: 0,
    inFlightManualMoves: new Set(),
  };
}

const serverMotorControl = createMotorControl();

function getRedactedPtzStatus() {
  const circuitOpen = Boolean(ptz.circuitOpen);
  const connected = Boolean(ptz._connected);
  const transport = connected && !circuitOpen
    ? 'direct-onvif'
    : (ptz.fallbackPtz ? 'ha-fallback' : 'none');
  return {
    transport,
    connected,
    lastRttMs: typeof ptz._lastRttMs === 'number' ? ptz._lastRttMs : null,
    circuitOpen,
    stopSupported: Boolean(ptz.stopSupported),
    manualMoveSupported: Boolean(ptz._manualMoveSupported),
    continuousAvailable: Boolean(ptz.continuousAvailable),
    ...ptz.positionTelemetry(),
    presets: Array.isArray(ptz._presets) ? ptz._presets : [],
  };
}

function readJsonBody(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/**
 * Grab one H.264 Annex-B keyframe directly from RawTapoStreamHub (zero go2rtc dependency).
 */
function acquireKeyframeAnnexB(streamKey, timeoutMs = 6000) {
  const cached = rawHub.getLatestKeyframeAnnexB(streamKey);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsub = () => {};
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsub();
      reject(new Error('Snapshot keyframe timeout'));
    }, timeoutMs);
    unsub = rawHub.subscribe(streamKey, (_buf, meta) => {
      if (settled) return;
      if (meta.type === 'video' && meta.isKey) {
        const kf = rawHub.getLatestKeyframeAnnexB(streamKey);
        if (kf) {
          settled = true;
          clearTimeout(timer);
          unsub();
          resolve(kf);
        }
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  if (!originPolicy.isHostAllowed(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('Forbidden host');
    return;
  }

  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad Request');
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    try {
      const html = applyCameraName(fs.readFileSync(indexHtmlPath), CAMERA_NAME);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    } catch {
      res.writeHead(500);
      res.end('Viewer HTML missing');
    }
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/follow_engine.mjs' || url.pathname === '/visual_follow_client.mjs')) {
    try {
      const modPath = url.pathname === '/follow_engine.mjs' ? followEnginePath : (visualClientAvailable ? visualClientPath : null);
      if (!modPath) throw new Error('missing');
      const js = fs.readFileSync(modPath);
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(js);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('Follow engine unavailable');
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    const out = {};
    for (const [name, pub] of Object.entries(publishers)) {
      out[name] = {
        running: pub.running,
        viewers: pub.refCount,
        resolution: pub.resolution,
        codec: pub.videoCodec,
        lastError: pub.lastError,
      };
    }
    sendJson(res, 200, {
      ok: true,
      camera: 'back_deck',
      model: 'Tapo C210',
      streams: out,
      rawStreams: rawHub.getStatus(),
      ptz: getRedactedPtzStatus(),
      tracker: tracker.getState(),
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/tracker/state') {
    sendJson(res, 200, tracker.getState());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/tracker/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const keepalive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { clearInterval(keepalive); }
    }, 20_000);
    res.on('close', () => clearInterval(keepalive));
    tracker.addSseClient(res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/ptz/move') {
    if (!guardMutationRequest(req, res)) return;
    let clientGone = false;
    req.on('aborted', () => { clientGone = true; });
    res.on('close', () => { if (!res.writableFinished) clientGone = true; });
    try {
      const body = await readJsonBody(req);
      let xDeg = null;
      let yDeg = null;
      if (body.xDeg !== undefined || body.yDeg !== undefined) {
        xDeg = Math.max(-120, Math.min(120, Math.round(Number(body.xDeg) || 0)));
        yDeg = Math.max(-60, Math.min(60, Math.round(Number(body.yDeg) || 0)));
        if (xDeg === 0 && yDeg === 0) {
          sendJson(res, 200, { ok: true, moved: [], x: 0, y: 0, rttMs: 0, transport: getRedactedPtzStatus().transport });
          return;
        }
      } else {
        const dx = Math.max(-1, Math.min(1, Number(body.dx) || 0));
        const dy = Math.max(-1, Math.min(1, Number(body.dy) || 0));
        const mag = Math.hypot(dx, dy);
        if (mag < 0.18) {
          sendJson(res, 200, { ok: true, moved: [], x: 0, y: 0, rttMs: 0, transport: getRedactedPtzStatus().transport });
          return;
        }
        const maxStep = Number(body.angle) || (mag > 0.82 ? 40 : mag > 0.48 ? 22 : 10);
        xDeg = Math.round(dx * maxStep);
        yDeg = Math.round(-dy * maxStep);
      }
      const moveGen = ++serverMotorControl.gen;
      // R3: Always invalidate any in-flight startFollow() even if tracker.follow is still null
      await tracker.stopFollow({ restoreHw: false });
      if (clientGone || res.destroyed || moveGen !== serverMotorControl.gen) {
        if (!res.destroyed && !res.headersSent) {
          sendJson(res, 409, { ok: false, cancelled: true, error: 'Superseded by stop or disconnect' });
        }
        return;
      }
      const result = await ptz.move({
        xDeg,
        yDeg,
        isCancelled: () => clientGone || res.destroyed || moveGen !== serverMotorControl.gen,
      });
      tracker.broadcast();
      if (!clientGone && !res.destroyed && !res.headersSent) {
        sendJson(res, result?.cancelled ? 409 : 200, result);
      }
    } catch (err) {
      if (!clientGone && !res.destroyed && !res.headersSent) {
        const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
        sendJson(res, code, { ok: false, error: err.message });
      }
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/ptz/stop') {
    if (!guardMutationRequest(req, res)) return;
    try {
      await readJsonBody(req);
      serverMotorControl.gen++;
      clearMotorDeadmanTimer(serverMotorControl);
      const result = await confirmManualStop(serverMotorControl, ptz, 'http-stop');
      sendJson(res, 200, { ...result, ok: result?.ok === true });
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, stopUnconfirmed: true, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/ptz/aim') {
    if (!guardMutationRequest(req, res)) return;
    let clientGone = false;
    req.on('aborted', () => { clientGone = true; });
    res.on('close', () => { if (!res.writableFinished) clientGone = true; });
    try {
      const body = await readJsonBody(req);
      const x = Number(body.x);
      const y = Number(body.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        if (!clientGone && !res.destroyed && !res.headersSent) {
          sendJson(res, 400, { ok: false, error: 'x and y required' });
        }
        return;
      }
      const aimGen = ++serverMotorControl.gen;
      const result = await tracker.aimAtPoint(x, y, true, {
        isCancelled: () => aimGen !== serverMotorControl.gen || clientGone || res.destroyed,
      });
      if (!clientGone && !res.destroyed && !res.headersSent) {
        sendJson(res, result?.cancelled ? 409 : 200, result);
      }
    } catch (err) {
      if (!clientGone && !res.destroyed && !res.headersSent) {
        const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
        sendJson(res, code, { ok: false, error: err.message });
      }
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/ptz/preset') {
    if (!guardMutationRequest(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const target = String(body.token || body.name || '').trim();
      if (!target) {
        sendJson(res, 400, { ok: false, error: 'Preset token or name required' });
        return;
      }
      // R1: Require confirmed Stop before dispatching a preset if continuous motion is active/pending/in-flight
      const result = await dispatchPresetSafely(serverMotorControl, ptz, tracker, target);
      const status = result.ok ? 200 : (result.stopUnconfirmed ? 503 : 502);
      sendJson(res, status, result);
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/tracker/follow') {
    if (!guardMutationRequest(req, res)) return;
    try {
      const body = await readJsonBody(req);
      // R5: Require an active viewer session so follow cannot be orphaned with no disconnect lifecycle
      const state = await tracker.startFollow({
        id: typeof body.id === 'string' ? body.id : null,
        x: typeof body.x === 'number' ? body.x : null,
        y: typeof body.y === 'number' ? body.y : null,
        handoffToNpu: !!body.handoffToNpu,
        requireActiveListener: true,
      });
      sendJson(res, 200, { ok: true, state });
    } catch (err) {
      const code = err.statusCode || (err.message === 'Body too large' ? 413 : 400);
      sendJson(res, code, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/tracker/stop') {
    if (!guardMutationRequest(req, res)) return;
    try {
      await readJsonBody(req);
      const state = await tracker.stopFollow({ restoreHw: true });
      sendJson(res, 200, { ok: true, state });
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/tracker/hw-autotrack') {
    if (!guardMutationRequest(req, res)) return;
    try {
      const body = await readJsonBody(req);
      // R3/R5: Serialize manual HW override behind any follow rollback; retain baseline on failure
      const result = await tracker.setManualHwAutoTrack(!!body.enabled);
      sendJson(res, 200, { ok: result?.ok === true, ...result });
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/camera/floodlight') {
    if (!guardMutationRequest(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const result = await ptz.setFloodlight(!!body.enabled);
      if (typeof result.floodlight === 'boolean') {
        tracker.cameraControls.floodlight = result.floodlight;
      }
      tracker.broadcast(true);
      sendJson(res, result?.ok ? 200 : 502, result);
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/camera/night-vision') {
    if (!guardMutationRequest(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const result = await ptz.setNightVision(body.mode);
      if (result.nightVision) {
        tracker.cameraControls.nightVision = result.nightVision;
      }
      tracker.broadcast(true);
      sendJson(res, result?.ok ? 200 : 400, result);
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/snapshot.jpg') {
    const streamKey = url.searchParams.get('stream') === 'sd' ? 'sd' : '2k';
    let ff = null;
    let timer = null;
    let clientGone = false;
    const onDisconnect = () => {
      clientGone = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (ff && ff.exitCode === null && ff.signalCode === null) {
        try { ff.kill('SIGKILL'); } catch {}
      }
    };
    res.on('close', onDisconnect);
    req.on('aborted', onDisconnect);

    try {
      const annexB = await acquireKeyframeAnnexB(streamKey, 6000);
      if (clientGone || res.destroyed || req.aborted) return;
      ff = spawn(FFMPEG_BIN, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'h264', '-i', 'pipe:0',
        '-frames:v', '1', '-q:v', '2', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'ignore'] });
      const chunks = [];
      timer = setTimeout(() => {
        if (ff && ff.exitCode === null && ff.signalCode === null) {
          try { ff.kill('SIGKILL'); } catch {}
        }
      }, 5000);
      ff.stdout.on('data', (c) => chunks.push(c));
      ff.stdin.on('error', () => {});
      ff.stdin.end(annexB);
      ff.on('error', () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!clientGone && !res.destroyed && !res.headersSent) {
          res.writeHead(500);
          res.end('Snapshot error');
        }
      });
      ff.on('close', () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (clientGone || res.destroyed || res.headersSent) return;
        const img = Buffer.concat(chunks);
        if (img.length > 1000) {
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Content-Length': img.length,
            'Cache-Control': 'no-store',
          });
          res.end(img);
        } else {
          res.writeHead(503);
          res.end('Snapshot failed');
        }
      });
    } catch {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!clientGone && !res.destroyed && !res.headersSent) {
        res.writeHead(503);
        res.end('Snapshot unavailable');
      }
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stream.mp4') {
    const src = url.searchParams.get('src') || 'back_deck_2k';
    if (!ALLOWED_STREAMS.has(src)) {
      res.writeHead(403); res.end('Forbidden stream'); return;
    }
    let release = null;
    let up = null;
    let clientGone = false;
    const cleanup = () => {
      if (release) { const r = release; release = null; r(); }
    };
    const onDisconnect = () => {
      clientGone = true;
      if (up) { try { up.destroy(); } catch {} up = null; }
      cleanup();
    };
    res.on('close', onDisconnect);
    req.on('aborted', onDisconnect);

    try {
      release = await acquireStream(src);
    } catch {
      cleanup();
      if (!clientGone && !res.destroyed && !res.headersSent) {
        res.writeHead(503); res.end('Stream unavailable');
      }
      return;
    }

    if (clientGone || res.destroyed || req.aborted || req.socket?.destroyed) {
      cleanup();
      return;
    }

    const qs = new URLSearchParams(url.searchParams);
    qs.set('src', src);
    up = http.get(`http://${GO2RTC_HOST}:${GO2RTC_HTTP_PORT}/api/stream.mp4?${qs}`, (upRes) => {
      if (clientGone || res.destroyed || req.aborted || req.socket?.destroyed) {
        upRes.destroy();
        cleanup();
        return;
      }
      res.writeHead(upRes.statusCode || 200, upRes.headers);
      upRes.pipe(res);
      upRes.on('end', cleanup);
      upRes.on('close', cleanup);
    });
    up.on('error', () => {
      cleanup();
      if (!clientGone && !res.destroyed && !res.headersSent) {
        res.writeHead(502); res.end('Bad gateway');
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

const activeWsClients = new Set();

export function createWsClient(ws) {
  return {
    ws,
    awaitingKey: false,
    backpressured: false,
    backpressuredSince: 0,
    oversizedDrainPending: false,
  };
}

export function disconnectStalledClient(client, reason = 'backpressure') {
  const { ws } = client;
  if (!ws || ws.closed) return;
  try { ws.close(1008, reason); } catch {}
  try { ws.socket?.destroy(); } catch {}
}

export function enforceClientBackpressure(client) {
  const { ws } = client;
  if (!ws || !ws.isOpen) return false;
  const buffered = ws.bufferedBytes;
  const now = Date.now();
  if (client.oversizedDrainPending && buffered < WS_HARD_LIMIT_BYTES) {
    client.oversizedDrainPending = false;
  }
  const hardLimit = client.oversizedDrainPending ? WS_MAX_SINGLE_FRAME_BYTES : WS_HARD_LIMIT_BYTES;
  if (buffered >= hardLimit) {
    disconnectStalledClient(client, 'backpressure');
    return false;
  }
  if (buffered >= WS_SOFT_BACKPRESSURE_BYTES) {
    client.backpressured = true;
    if (client.backpressuredSince === 0) {
      client.backpressuredSince = now;
    } else if (now - client.backpressuredSince > WS_STALL_TIMEOUT_MS) {
      disconnectStalledClient(client, 'backpressure');
      return false;
    }
  } else if (buffered < WS_RESUME_BYTES) {
    client.backpressured = false;
    client.backpressuredSince = 0;
  }
  return true;
}

export function sendWsJson(client, obj, { nonEssential = false } = {}) {
  if (!enforceClientBackpressure(client)) return false;
  if (nonEssential && client.ws.bufferedBytes > WS_NON_ESSENTIAL_SKIP_BYTES) {
    return false;
  }
  try {
    const ok = client.ws.sendText(JSON.stringify(obj));
    if (!ok && client.ws.isOpen) {
      disconnectStalledClient(client, 'backpressure');
    }
    return ok;
  } catch {
    return false;
  }
}

function isPtzStopSupported(ptzInst = ptz) {
  return (ptzInst.stopSupported !== undefined ? ptzInst.stopSupported : ptzInst._stopSupported) === true;
}

function clearMotorDeadmanTimer(mc) {
  if (mc.deadManTimer) {
    clearTimeout(mc.deadManTimer);
    mc.deadManTimer = null;
  }
  mc.deadManDeadlineMs = 0;
}

async function waitForInFlightManualMoves(mc, timeoutMs = MANUAL_FENCE_WAIT_MS) {
  if (!mc.inFlightManualMoves || mc.inFlightManualMoves.size === 0) return { settled: true };
  const snapshot = [...mc.inFlightManualMoves];
  let timedOut = false;
  let timer = null;
  await Promise.race([
    Promise.allSettled(snapshot),
    new Promise((r) => {
      timer = setTimeout(() => {
        timedOut = true;
        r();
      }, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  const settled = !timedOut && mc.inFlightManualMoves.size === 0;
  return { settled };
}

/**
 * R1/R2: Fence any outstanding ContinuousMove dispatches before issuing final Stop.
 * If the fence times out before all in-flight moves settle, send a best-effort Stop,
 * keep stopPending/active set, and return ok: false / stopUnconfirmed: true so callers
 * (like dispatchPresetSafely) refuse to proceed while an older move is still unresolved.
 */
export async function confirmManualStop(
  mc,
  ptzInst = ptz,
  reason = 'stop',
  { maxAttempts = MANUAL_STOP_MAX_ATTEMPTS, retryDelayMs = MANUAL_STOP_RETRY_DELAY_MS, fenceWaitMs = MANUAL_FENCE_WAIT_MS } = {}
) {
  const stopManualSession = mc.manualMoveSessionId;
  const startStopConfirmId = mc.stopConfirmId;
  const wasActiveOrPending = Boolean(mc.active || mc.stopPending || (mc.inFlightManualMoves && mc.inFlightManualMoves.size > 0));
  mc.stopPending = true;
  clearMotorDeadmanTimer(mc);

  if (mc.inFlightManualMoves && mc.inFlightManualMoves.size > 0) {
    const fence = await waitForInFlightManualMoves(mc, fenceWaitMs);
    if (mc.manualMoveSessionId !== stopManualSession) {
      return { ok: false, cancelled: true, error: 'Superseded by newer manual_move' };
    }
    if (!fence.settled) {
      // Best-effort Stop on fence timeout, but MUST NOT report confirmed stopped while move is still unresolved
      if (typeof ptzInst?.stopMove === 'function') {
        await ptzInst.stopMove().catch(() => {});
      }
      // R1: Recheck session and confirmation IDs after awaiting best-effort Stop so a late
      // timed-out fence never clobbers a newer manual_move or a later confirmed trailing Stop.
      if (mc.manualMoveSessionId !== stopManualSession) {
        return { ok: false, cancelled: true, error: 'Superseded by newer manual_move' };
      }
      if (
        mc.stopConfirmId !== startStopConfirmId &&
        !mc.active &&
        !mc.stopPending &&
        (!mc.inFlightManualMoves || mc.inFlightManualMoves.size === 0)
      ) {
        return { ok: true, alreadyStopped: true };
      }
      mc.active = true;
      mc.stopPending = true;
      return {
        ok: false,
        stopUnconfirmed: true,
        error: `In-flight continuous move did not settle before stop fence timed out (${reason})`,
      };
    }
  }

  let lastRes = null;
  let lastErr = null;
  const attempts = Math.max(1, Number(maxAttempts) || 1);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      if (mc.manualMoveSessionId !== stopManualSession || (mc.inFlightManualMoves && mc.inFlightManualMoves.size > 0)) {
        return { ok: false, cancelled: true, error: 'Superseded by newer manual_move' };
      }
      if (
        mc.stopConfirmId !== startStopConfirmId &&
        !mc.active &&
        !mc.stopPending &&
        (!mc.inFlightManualMoves || mc.inFlightManualMoves.size === 0)
      ) {
        return { ok: true, alreadyStopped: true };
      }
    }
    try {
      if (typeof ptzInst?.stopMove !== 'function') {
        lastRes = { ok: false, error: 'stopMove unavailable' };
      } else {
        lastRes = await ptzInst.stopMove();
      }
      lastErr = null;
      if (lastRes?.ok === true) {
        // R2: If a newer manual_move started or succeeded while Stop was pending, do NOT report ok: true
        if (mc.manualMoveSessionId !== stopManualSession || (mc.inFlightManualMoves && mc.inFlightManualMoves.size > 0)) {
          return { ok: false, cancelled: true, error: 'Superseded by newer manual_move' };
        }
        mc.stopConfirmId++;
        mc.active = false;
        mc.stopPending = false;
        mc.ownerClient = null;
        clearMotorDeadmanTimer(mc);
        return lastRes;
      }
    } catch (err) {
      lastErr = err;
      lastRes = null;
    }

    if (lastRes?.supported === false) break;
    if (attempt < attempts) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  const errMsg = lastErr?.message || lastRes?.error || `stopMove failed (${reason})`;
  if (mc.manualMoveSessionId !== stopManualSession || (mc.inFlightManualMoves && mc.inFlightManualMoves.size > 0)) {
    return { ok: false, cancelled: true, error: 'Superseded by newer manual_move' };
  }
  if (
    mc.stopConfirmId !== startStopConfirmId &&
    !mc.active &&
    !mc.stopPending &&
    (!mc.inFlightManualMoves || mc.inFlightManualMoves.size === 0)
  ) {
    return { ok: true, alreadyStopped: true };
  }
  if (lastRes?.supported === false && !wasActiveOrPending && lastRes?.stopUnconfirmed !== true) {
    mc.stopPending = false;
    mc.ownerClient = null;
    return { ...lastRes, ok: false, error: errMsg };
  }

  mc.active = true;
  mc.stopPending = true;
  return {
    ...(lastRes && typeof lastRes === 'object' ? lastRes : {}),
    ok: false,
    stopUnconfirmed: true,
    error: errMsg,
  };
}

/**
 * R1: Require confirmed Stop before dispatching a preset whenever continuous motion is active/pending/in-flight.
 * Shared by both HTTP POST /api/ptz/preset and WS { type: 'preset' }.
 */
export async function dispatchPresetSafely(
  mc,
  ptzInst,
  trackerInst,
  target,
  { stopRetryDelayMs = MANUAL_STOP_RETRY_DELAY_MS, fenceWaitMs = MANUAL_FENCE_WAIT_MS } = {}
) {
  const needStop = Boolean(
    mc.active || mc.stopPending || (mc.inFlightManualMoves && mc.inFlightManualMoves.size > 0)
  );
  const presetGen = ++mc.gen;
  if (needStop) {
    const stopRes = await confirmManualStop(mc, ptzInst, 'preset', { retryDelayMs: stopRetryDelayMs, fenceWaitMs });
    if (stopRes?.ok !== true) {
      return {
        ...stopRes,
        ok: false,
        stopUnconfirmed: true,
        error: stopRes?.error || 'Could not confirm motor stop before preset',
      };
    }
  }
  // R3: Always invalidate any in-flight startFollow() even when trackerInst.follow is still null
  if (typeof trackerInst?.stopFollow === 'function') {
    await trackerInst.stopFollow({ restoreHw: false });
  }
  const isCancelled = () => mc.gen !== presetGen;
  if (isCancelled()) {
    return { ok: false, cancelled: true, error: 'Preset superseded' };
  }
  const result = await ptzInst.gotoPreset(target, { isCancelled });
  if (result?.cancelled) {
    return { ...result, ok: false, cancelled: true };
  }
  trackerInst?.broadcast?.(true);
  return { ...result, ok: result?.ok === true };
}

function armManualMoveDeadman(
  mc,
  client,
  ptzInst = ptz,
  deadmanMs = MANUAL_MOVE_DEADMAN_MS,
  stopRetryDelayMs = MANUAL_STOP_RETRY_DELAY_MS
) {
  clearMotorDeadmanTimer(mc);
  mc.active = true;
  mc.ownerClient = client;
  mc.deadManDeadlineMs = Date.now() + deadmanMs;
  mc.deadManTimer = setTimeout(() => {
    mc.deadManTimer = null;
    mc.deadManDeadlineMs = 0;
    if (!mc.active && !mc.stopPending) return;
    mc.gen++;
    mc.stopPending = true;
    const notifyClient = mc.ownerClient || client;
    confirmManualStop(mc, ptzInst, 'deadman', { retryDelayMs: stopRetryDelayMs })
      .then((res) => {
        if (res && res.ok !== true && res.stopUnconfirmed && notifyClient?.ws?.isOpen) {
          sendWsJson(notifyClient, {
            ...res,
            type: 'ptz_ack',
            cmd: 'stop_move',
            reason: 'deadman',
            ok: false,
            stopUnconfirmed: true,
          });
        }
      })
      .catch(() => {});
  }, deadmanMs);
}

export function attachControlChannel(
  client,
  {
    ptz: ptzInst = ptz,
    tracker: trackerInst = tracker,
    motorControl = serverMotorControl,
    deadmanMs = MANUAL_MOVE_DEADMAN_MS,
    stopRetryDelayMs = MANUAL_STOP_RETRY_DELAY_MS,
  } = {}
) {
  const { ws } = client;
  const mc = motorControl;
  // Identity for visual-follow leadership (one reporting viewer at a time)
  const channelId = ++controlChannelSeq;

  let closed = false;
  let detached = false;
  let removeCloseListener = () => {};

  const removeTrackerListener = typeof trackerInst.addWsListener === 'function'
    ? trackerInst.addWsListener((state) => {
        sendWsJson(client, { type: 'tracker', state }, { nonEssential: true });
      })
    : () => {};

  const detach = () => {
    if (detached) return;
    detached = true;
    closed = true;
    removeCloseListener();
    if (mc.ownerClient === client && (mc.active || mc.stopPending || mc.inFlightManualMoves.size > 0)) {
      mc.gen++;
      clearMotorDeadmanTimer(mc);
      mc.stopPending = true;
      confirmManualStop(mc, ptzInst, 'disconnect', { retryDelayMs: stopRetryDelayMs }).catch(() => {});
    }
    trackerInst.releaseVisualSource?.(channelId);
    removeTrackerListener();
  };

  if (typeof ws.onClose === 'function') {
    removeCloseListener = ws.onClose(() => detach());
  }

  // Lazily warm up direct ONVIF port-2020 capabilities/presets/position on viewer connect
  Promise.resolve(ptzInst.warmUp?.({ probeCapabilities: true }))
    .then(() => trackerInst.broadcast?.(true))
    .catch(() => {});

  ws.onMessage(async (data, isBinary) => {
    if (isBinary) {
      if (!Buffer.isBuffer(data) || data.length < 4 || data[0] !== 0x10) return;
      const xDeg = Math.max(-120, Math.min(120, data.readInt8(1)));
      const yDeg = Math.max(-60, Math.min(60, data.readInt8(2)));
      const flags = data[3];
      const seq = data.length >= 6 ? data.readUInt16BE(4) : null;
      if (xDeg === 0 && yDeg === 0) {
        if (!closed && client.ws.isOpen) {
          sendWsJson(client, {
            type: 'ptz_ack',
            seq,
            ok: true,
            rttMs: 0,
            transport: getRedactedPtzStatus().transport,
            moved: [],
            coalesced: false,
          });
        }
        return;
      }
      const stepGen = ++mc.gen;
      const shouldCancelFollow = (flags & 0x02) === 0;
      try {
        if (shouldCancelFollow && typeof trackerInst?.stopFollow === 'function') {
          await trackerInst.stopFollow({ restoreHw: false });
        }
        if (closed || !client.ws.isOpen || stepGen !== mc.gen) {
          if (!closed && client.ws.isOpen) {
            sendWsJson(client, {
              type: 'ptz_ack',
              seq,
              ok: false,
              cancelled: true,
              error: 'Superseded by stop or disconnect',
            });
          }
          return;
        }
        const res = await ptzInst.move({
          xDeg,
          yDeg,
          isCancelled: () => closed || !client.ws.isOpen || stepGen !== mc.gen,
        });
        if (!closed && client.ws.isOpen) {
          sendWsJson(client, {
            type: 'ptz_ack',
            seq,
            ok: res.ok !== false,
            ...(res.cancelled ? { cancelled: true } : {}),
            rttMs: typeof res.rttMs === 'number' ? res.rttMs : 0,
            transport: res.transport || getRedactedPtzStatus().transport,
            moved: Array.isArray(res.moved) ? res.moved : [],
            coalesced: !!res.coalesced,
          });
        }
        trackerInst.broadcast?.();
      } catch (err) {
        if (!closed && client.ws.isOpen) {
          sendWsJson(client, {
            type: 'ptz_ack',
            seq,
            ok: false,
            rttMs: 0,
            transport: getRedactedPtzStatus().transport,
            moved: [],
            coalesced: false,
            error: err.message,
          });
        }
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const reqId = msg.reqId ?? null;

    try {
      if (msg.type === 'ping') {
        sendWsJson(client, { type: 'pong', t: msg.t ?? null, serverMs: Date.now() });
      } else if (msg.type === 'visual_box') {
        // High-rate (~10 Hz) fire-and-forget visual target report; no ack. Origin was checked at WS upgrade.
        if (!closed) trackerInst.ingestVisualBox?.(channelId, msg);
      } else if (msg.type === 'aim') {
        const x = Number(msg.x);
        const y = Number(msg.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          sendWsJson(client, { type: 'cmd_ack', cmd: 'aim', reqId, ok: false, error: 'x and y required' });
          return;
        }
        const aimGen = ++mc.gen;
        const result = await trackerInst.aimAtPoint(x, y, true, {
          isCancelled: () => aimGen !== mc.gen || closed || !client.ws.isOpen,
        });
        if (!closed && client.ws.isOpen) {
          sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'aim', reqId, ok: result?.ok !== false });
        }
      } else if (msg.type === 'preset') {
        const target = String(msg.token || msg.name || '').trim();
        if (!target) {
          sendWsJson(client, { type: 'cmd_ack', cmd: 'preset', reqId, ok: false, error: 'Preset token required' });
          return;
        }
        // R1: Same confirmed-stop-before-preset invariant as HTTP path
        const result = await dispatchPresetSafely(mc, ptzInst, trackerInst, target, { stopRetryDelayMs });
        if (!closed && client.ws.isOpen) {
          sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'preset', reqId, ok: result?.ok === true });
        }
      } else if (msg.type === 'follow') {
        const state = await trackerInst.startFollow({
          id: typeof msg.id === 'string' ? msg.id : null,
          x: typeof msg.x === 'number' ? msg.x : null,
          y: typeof msg.y === 'number' ? msg.y : null,
          handoffToNpu: !!msg.handoffToNpu,
          requireActiveListener: true,
        });
        sendWsJson(client, { type: 'cmd_ack', cmd: 'follow', reqId, ok: true, state });
      } else if (msg.type === 'stop') {
        const state = await trackerInst.stopFollow({ restoreHw: true });
        sendWsJson(client, { type: 'cmd_ack', cmd: 'stop', reqId, ok: true, state });
      } else if (msg.type === 'hw_autotrack') {
        // R3/R5: Serialize manual HW override behind any follow rollback; retain baseline on failure
        const result = typeof trackerInst?.setManualHwAutoTrack === 'function'
          ? await trackerInst.setManualHwAutoTrack(!!msg.enabled)
          : await ptzInst.setHwAutoTrack(!!msg.enabled);
        sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'hw_autotrack', reqId, ok: result?.ok === true });
      } else if (msg.type === 'floodlight') {
        const result = await ptzInst.setFloodlight(!!msg.enabled);
        if (typeof result.floodlight === 'boolean' && trackerInst.cameraControls) {
          trackerInst.cameraControls.floodlight = result.floodlight;
        }
        trackerInst.broadcast?.(true);
        sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'floodlight', reqId, ok: result?.ok === true });
      } else if (msg.type === 'night_vision') {
        const result = await ptzInst.setNightVision(msg.mode);
        if (result.nightVision && trackerInst.cameraControls) {
          trackerInst.cameraControls.nightVision = result.nightVision;
        }
        trackerInst.broadcast?.(true);
        sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'night_vision', reqId, ok: result?.ok === true });
      } else if (msg.type === 'manual_move') {
        const xSpeed = Number(msg.xSpeed) || 0;
        const ySpeed = Number(msg.ySpeed) || 0;
        if (xSpeed === 0 && ySpeed === 0) {
          mc.gen++;
          clearMotorDeadmanTimer(mc);
          const result = await confirmManualStop(mc, ptzInst, 'manual_move_zero', { retryDelayMs: stopRetryDelayMs });
          if (!closed && client.ws.isOpen) {
            sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'manual_move', reqId, ok: result?.ok === true });
          }
          return;
        }

        // R1: Reserve moveGen synchronously BEFORE awaiting first-use Stop verification or stopFollow!
        const moveGen = ++mc.gen;
        const startManualSession = mc.manualMoveSessionId;

        if (!isPtzStopSupported(ptzInst) && typeof ptzInst.ensureStopVerified === 'function') {
          const verifyRes = await ptzInst.ensureStopVerified();
          trackerInst.broadcast?.(true);
          if (closed || !client.ws.isOpen || moveGen !== mc.gen) {
            if (!closed && client.ws.isOpen) {
              sendWsJson(client, {
                type: 'cmd_ack',
                cmd: 'manual_move',
                reqId,
                ok: false,
                cancelled: true,
                error: 'Superseded by stop',
              });
            }
            return;
          }
          if (!verifyRes?.ok) {
            sendWsJson(client, {
              type: 'ptz_ack',
              cmd: 'manual_move',
              reqId,
              ok: false,
              error: verifyRes?.error || 'Continuous manual_move disabled: stop support not confirmed',
            });
            return;
          }
        }
        if (!isPtzStopSupported(ptzInst)) {
          sendWsJson(client, {
            type: 'ptz_ack',
            cmd: 'manual_move',
            reqId,
            ok: false,
            error: 'Continuous manual_move disabled: stop support not confirmed',
          });
          return;
        }

        // R3: Always invalidate any in-flight startFollow() even if follow is still null
        if (typeof trackerInst?.stopFollow === 'function') {
          await trackerInst.stopFollow({ restoreHw: false });
        }
        if (closed || !client.ws.isOpen || moveGen !== mc.gen) {
          if (!closed && client.ws.isOpen) {
            sendWsJson(client, {
              type: 'cmd_ack',
              cmd: 'manual_move',
              reqId,
              ok: false,
              cancelled: true,
              error: 'Superseded by stop',
            });
          }
          return;
        }

        const wasActive = Boolean(mc.active || mc.stopPending);
        const prevOwner = mc.ownerClient;
        if (!wasActive) {
          armManualMoveDeadman(mc, client, ptzInst, deadmanMs, stopRetryDelayMs);
        }

        let result;
        const movePromise = Promise.resolve().then(() => ptzInst.manualMove(xSpeed, ySpeed));
        mc.inFlightManualMoves.add(movePromise);
        try {
          result = await movePromise;
        } catch (err) {
          const preDispatch = err?.dispatched === false || err?.preDispatch === true;
          if (closed || !client.ws.isOpen || mc.gen !== moveGen) {
            // R2: Issue trailing confirmed Stop unless a newer manual_move already took ownership
            if (!preDispatch && mc.manualMoveSessionId === startManualSession) {
              mc.stopPending = true;
              confirmManualStop(mc, ptzInst, 'late_error_after_stop', { retryDelayMs: stopRetryDelayMs }).catch(() => {});
            }
            if (!closed && client.ws.isOpen) {
              sendWsJson(client, {
                type: 'cmd_ack',
                cmd: 'manual_move',
                reqId,
                ok: false,
                cancelled: true,
                error: 'Superseded by stop',
              });
            }
            return;
          }
          if (preDispatch && mc.gen === moveGen) {
            if (!wasActive && !mc.stopPending) {
              clearMotorDeadmanTimer(mc);
              mc.active = false;
              mc.ownerClient = null;
            } else if (wasActive && prevOwner && prevOwner.ws?.isOpen) {
              mc.ownerClient = prevOwner;
            }
          } else if (!preDispatch && wasActive && !mc.deadManTimer && mc.gen === moveGen) {
            armManualMoveDeadman(mc, prevOwner?.ws?.isOpen ? prevOwner : client, ptzInst, deadmanMs, stopRetryDelayMs);
          }
          sendWsJson(client, {
            type: 'cmd_ack',
            cmd: 'manual_move',
            reqId,
            ok: false,
            error: err?.message || String(err),
          });
          return;
        } finally {
          mc.inFlightManualMoves.delete(movePromise);
        }

        const failedBeforeDispatch = result?.dispatched === false || result?.supported === false;
        if (closed || !client.ws.isOpen) {
          if (!failedBeforeDispatch && mc.manualMoveSessionId === startManualSession) {
            mc.gen++;
            clearMotorDeadmanTimer(mc);
            mc.stopPending = true;
            confirmManualStop(mc, ptzInst, 'disconnect_late_settle', { retryDelayMs: stopRetryDelayMs }).catch(() => {});
          }
          return;
        }

        // R2: When a superseded/timed-out move finally settles, ALWAYS issue a trailing confirmed Stop
        // unless a newer manual_move already took ownership (mc.manualMoveSessionId !== startManualSession),
        // even if a prior fence timeout left active=true and stopPending=true!
        if (mc.gen !== moveGen) {
          if (!failedBeforeDispatch && mc.manualMoveSessionId === startManualSession) {
            confirmManualStop(mc, ptzInst, 'late_move_after_stop', { retryDelayMs: stopRetryDelayMs }).catch(() => {});
          }
          sendWsJson(client, {
            type: 'cmd_ack',
            cmd: 'manual_move',
            reqId,
            ok: false,
            cancelled: true,
            error: 'Superseded by stop',
          });
          return;
        }

        if (failedBeforeDispatch && mc.gen === moveGen) {
          if (!wasActive && !mc.stopPending) {
            clearMotorDeadmanTimer(mc);
            mc.active = false;
            mc.ownerClient = null;
          } else if (wasActive && prevOwner && prevOwner.ws?.isOpen) {
            mc.ownerClient = prevOwner;
          }
        } else if (result?.ok === true && mc.gen === moveGen) {
          mc.manualMoveSessionId++;
          mc.stopPending = false;
          armManualMoveDeadman(mc, client, ptzInst, deadmanMs, stopRetryDelayMs);
        } else if (!failedBeforeDispatch && wasActive && !mc.deadManTimer && mc.gen === moveGen) {
          armManualMoveDeadman(mc, prevOwner?.ws?.isOpen ? prevOwner : client, ptzInst, deadmanMs, stopRetryDelayMs);
        }
        sendWsJson(client, {
          ...result,
          type: 'cmd_ack',
          cmd: 'manual_move',
          reqId,
          ok: result?.ok !== false,
        });
      } else if (msg.type === 'stop_move') {
        mc.gen++;
        clearMotorDeadmanTimer(mc);
        const result = await confirmManualStop(mc, ptzInst, 'stop_move', { retryDelayMs: stopRetryDelayMs });
        if (!closed && client.ws.isOpen) {
          sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'stop_move', reqId, ok: result?.ok === true });
        }
      }
    } catch (err) {
      sendWsJson(client, { type: 'cmd_ack', cmd: msg.type, reqId, ok: false, error: err?.message || String(err) });
    }
  });

  return detach;
}

server.on('upgrade', async (req, clientSocket, head) => {
  if (!originPolicy.isHostAllowed(req)) {
    clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (url.pathname !== '/api/raw-ws' && url.pathname !== '/api/ptz-ws' && url.pathname !== '/api/ws') {
    clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (!isOriginAllowed(req, { requireOrigin: true })) {
    clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const wsBudgetOpts = {
    maxBufferedBytes: WS_HARD_LIMIT_BYTES,
    oversizedDrainThreshold: WS_RESUME_BYTES,
    maxSingleFrameBytes: WS_MAX_SINGLE_FRAME_BYTES,
  };

  if (url.pathname === '/api/raw-ws') {
    const streamKey = url.searchParams.get('stream') || '';
    if (!RAW_ALLOWED_STREAMS.has(streamKey)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const ws = upgradeWebSocket(req, clientSocket, head, wsBudgetOpts);
    if (!ws) return;
    activeWsClients.add(ws);

    const client = createWsClient(ws);
    const detachControl = attachControlChannel(client);

    const sendBinWithBudget = (buf, { allowOversizedIfDrained = false } = {}) => {
      const ok = ws.sendBinary(buf, { allowOversizedIfDrained });
      if (!ok) {
        if (ws.isOpen) disconnectStalledClient(client, 'backpressure');
        return false;
      }
      if (allowOversizedIfDrained && ws.bufferedBytes >= WS_HARD_LIMIT_BYTES) {
        client.oversizedDrainPending = true;
        client.backpressured = true;
        if (client.backpressuredSince === 0) client.backpressuredSince = Date.now();
      }
      return true;
    };

    const unsubscribeRaw = rawHub.subscribe(streamKey, (buf, meta) => {
      if (!enforceClientBackpressure(client)) return;
      const buffered = ws.bufferedBytes;
      if (meta.type === 'config') {
        const allowOversizedIfDrained = !client.backpressured && buffered < WS_RESUME_BYTES;
        sendBinWithBudget(buf, { allowOversizedIfDrained });
      } else if (meta.type === 'video') {
        if (buffered >= WS_SOFT_BACKPRESSURE_BYTES) {
          client.awaitingKey = true;
          client.backpressured = true;
          if (client.backpressuredSince === 0) client.backpressuredSince = Date.now();
          return;
        }
        if (client.backpressured || client.awaitingKey) {
          if (meta.isKey && buffered < WS_RESUME_BYTES) {
            client.backpressured = false;
            client.backpressuredSince = 0;
            client.awaitingKey = false;
            sendBinWithBudget(buf, { allowOversizedIfDrained: true });
          } else {
            client.awaitingKey = true;
            if (buffered >= WS_RESUME_BYTES) client.backpressured = true;
          }
          return;
        }
        const allowOversizedIfDrained = Boolean(meta.isKey) && !client.backpressured && buffered < WS_RESUME_BYTES;
        sendBinWithBudget(buf, { allowOversizedIfDrained });
      } else if (meta.type === 'audio') {
        if (buffered <= WS_NON_ESSENTIAL_SKIP_BYTES) {
          sendBinWithBudget(buf, { allowOversizedIfDrained: false });
        }
      }
    });

    const stallTimer = setInterval(() => {
      enforceClientBackpressure(client);
    }, WS_STALL_CHECK_INTERVAL_MS);

    let lastStatusSig = '';
    const emitStreamStatus = () => {
      if (!ws.isOpen) return;
      const st = rawHub.getStatus()[streamKey];
      if (!st) return;
      const sig = `${st.running}|${st.lastError || ''}|${st.width}x${st.height}|${st.codecString || ''}`;
      if (sig === lastStatusSig) return;
      lastStatusSig = sig;
      sendWsJson(client, {
        type: 'stream_status',
        stream: streamKey,
        running: st.running,
        width: st.width,
        height: st.height,
        codec: st.codec,
        codecString: st.codecString,
        fps: st.fps,
        lastError: st.lastError,
      }, { nonEssential: true });
    };
    emitStreamStatus();
    const statusTimer = setInterval(emitStreamStatus, 1500);

    ws.onClose(() => {
      activeWsClients.delete(ws);
      clearInterval(stallTimer);
      clearInterval(statusTimer);
      unsubscribeRaw();
      detachControl();
    });
    return;
  }

  if (url.pathname === '/api/ptz-ws') {
    const ws = upgradeWebSocket(req, clientSocket, head, wsBudgetOpts);
    if (!ws) return;
    activeWsClients.add(ws);
    const client = createWsClient(ws);
    const detachControl = attachControlChannel(client);
    const stallTimer = setInterval(() => {
      enforceClientBackpressure(client);
    }, WS_STALL_CHECK_INTERVAL_MS);
    ws.onClose(() => {
      activeWsClients.delete(ws);
      clearInterval(stallTimer);
      detachControl();
    });
    return;
  }

  const src = url.searchParams.get('src') || 'back_deck_2k';
  if (!ALLOWED_STREAMS.has(src)) {
    clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  let release = null;
  let closed = false;
  clientSocket.on('close', () => {
    closed = true;
    if (release) { const r = release; release = null; r(); }
  });

  try {
    release = await acquireStream(src);
  } catch {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (closed || clientSocket.destroyed) {
    if (release) { const r = release; release = null; r(); }
    return;
  }

  const upstream = net.connect(GO2RTC_HTTP_PORT, GO2RTC_HOST, () => {
    const qs = new URLSearchParams();
    qs.set('src', src);
    for (const [k, v] of url.searchParams.entries()) {
      if (k !== 'src') qs.append(k, v);
    }
    const lines = [`GET /api/ws?${qs.toString()} HTTP/1.1`, `Host: ${GO2RTC_HOST}:${GO2RTC_HTTP_PORT}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      if (k.toLowerCase() === 'host') continue;
      lines.push(`${k}: ${v}`);
    }
    lines.push('', '');
    upstream.write(lines.join('\r\n'));
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  upstream.on('error', () => { try { clientSocket.destroy(); } catch {} });
  clientSocket.on('error', () => { try { upstream.destroy(); } catch {} });
  upstream.on('close', () => {
    if (release) { const r = release; release = null; r(); }
  });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (serverMotorControl.active || serverMotorControl.stopPending || serverMotorControl.inFlightManualMoves.size > 0) {
    serverMotorControl.gen++;
    clearMotorDeadmanTimer(serverMotorControl);
    await confirmManualStop(serverMotorControl, ptz, 'shutdown', { maxAttempts: 1 }).catch(() => {});
  }
  for (const ws of activeWsClients) {
    try { ws.close(1001, 'server shutdown'); } catch {}
  }
  activeWsClients.clear();
  rawHub.stopAll();
  for (const pub of Object.values(publishers)) pub.stop();
  managedGo2rtc.stop();

  let restoreTimer = null;
  try {
    await Promise.race([
      tracker.stopFollow({ restoreHw: true }),
      new Promise((r) => {
        restoreTimer = setTimeout(r, 2000);
        restoreTimer.unref?.();
      }),
    ]);
  } catch {} finally {
    if (restoreTimer) clearTimeout(restoreTimer);
  }

  tracker.stop();
  await ptz.revoke().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  tracker.start();
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.listen(PORT, BIND_HOST, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    originPolicy.setBoundPort(actualPort);
    console.log(`Back Deck C210 viewer listening on http://${BIND_HOST}:${actualPort}`);
  });
}
