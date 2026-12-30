#!/usr/bin/env node
/**
 * Tapo C660 Ultra-Low-Latency 4K + 16kHz Audio Viewer & Direct Port-443 TPAP PTZ Server
 *
 * Works 100% STANDALONE (camera-only mode with ZERO Frigate, go2rtc, or Home Assistant required!):
 * - Direct Tapo port-8800 AES-128-CBC MPEG-TS -> zero-buffer WebCodecs NAL + PCMU/16000 over `/api/raw-ws`.
 * - Direct Tapo port-443 TPAP SPAKE2+ PTZ + onboard HW auto-track over `/api/raw-ws` and `/api/ptz-ws`.
 * - Standalone `/snapshot.jpg` captured directly from `raw_stream_hub` + `ffmpeg`.
 * - Optional go2rtc WebRTC/MSE fallback (`/api/ws`, `/api/stream.mp4`, `/video-rtc.js`) when `GO2RTC_HTTP_URL` is set.
 * - Optional Frigate person boxes & tap-to-follow when `FRIGATE_URL` is set.
 * - Optional Home Assistant PTZ fallback when `HA_URL` + `HA_TOKEN` are set.
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { applyCameraName, frameAncestorsCsp, loadConfig } from './config.mjs';
import { HomeAssistantMqttBridge, loadMqttBridgeEnv } from './ha_mqtt_bridge.mjs';
import { HomeAssistantPTZ, FrigatePersonTracker } from './ptz_tracker.mjs';
import { RawTapoStreamHub } from './raw_stream_hub.mjs';
import { DirectTapoPTZ } from './direct_tapo_ptz.mjs';
import { upgradeWebSocket } from './raw_ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig();

const PORT = cfg.port;
const BIND_HOST = cfg.bindHost;
const FFMPEG_BIN = cfg.ffmpegBin;
const IDLE_SHUTDOWN_MS = cfg.idleShutdownMs;

const GO2RTC_ENABLED = Boolean(cfg.go2rtcHttpUrl);
const GO2RTC_HTTP_PARSED = GO2RTC_ENABLED ? new URL(cfg.go2rtcHttpUrl) : null;
const GO2RTC_RTSP_BASE = cfg.go2rtcRtspUrl || null;

// Optional viewer framing (FRAME_ANCESTORS) and display name (CAMERA_NAME); unset = previous behaviour
const VIEWER_FRAME_CSP = frameAncestorsCsp(cfg.frameAncestors.accepted);
const DEFAULT_CAMERA_NAME = 'Tapo C660';
// Optional Home Assistant MQTT bridge (HA_MQTT=1); assigned at startup
let haBridge = null;

const ALLOWED_STREAMS = new Set(['tapo_c660_4k', 'tapo_c660_4k_h264', 'tapo_c660_720p']);
const RAW_ALLOWED_STREAMS = new Set(['4k', '720p']);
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
const MANUAL_STOP_RETRY_DELAY_MS = 200;
// go2rtc publisher reconnect back-off: 1.5 s, x1.6 per failure, capped at 15 s
export const RECONNECT_MIN_MS = 1500;
export const RECONNECT_MAX_MS = 15_000;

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

export function createOriginPolicy({
  envAllowedOrigins = cfg.allowedOriginsRaw,
  defaultPublicOrigins = [],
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

export const originPolicy = createOriginPolicy({
  envAllowedOrigins: cfg.allowedOriginsRaw,
  defaultPublicOrigins: [],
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
  if (!GO2RTC_HTTP_PARSED) {
    return Promise.reject(new Error('go2rtc not configured'));
  }
  const client = GO2RTC_HTTP_PARSED.protocol === 'https:' ? https : http;
  const port = GO2RTC_HTTP_PARSED.port
    ? parseInt(GO2RTC_HTTP_PARSED.port, 10)
    : (GO2RTC_HTTP_PARSED.protocol === 'https:' ? 443 : 80);
  return new Promise((resolve, reject) => {
    const req = client.request(
      { hostname: GO2RTC_HTTP_PARSED.hostname, port, path: reqPath, method, timeout: 4000 },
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

async function isRtspProducerActive(name) {
  if (!GO2RTC_ENABLED) return false;
  try {
    const res = await go2rtcReq('GET', `/api/streams?src=${encodeURIComponent(name)}`);
    if (res.status !== 200) return false;
    const data = JSON.parse(res.body);
    return (data.producers || []).some((p) => p.format_name === 'rtsp' && Array.isArray(p.medias) && p.medias.length >= 2);
  } catch {
    return false;
  }
}

async function getGo2rtcConsumerCount(name) {
  if (!GO2RTC_ENABLED) return 0;
  try {
    const res = await go2rtcReq('GET', `/api/streams?src=${encodeURIComponent(name)}`);
    if (res.status !== 200) return 0;
    const data = JSON.parse(res.body);
    return (data.consumers || []).length;
  } catch {
    return 0;
  }
}

export class TapoPublisher {
  constructor(streamName, resolution, videoCodec, extraVideoArgs = ['-c:v', 'copy']) {
    this.streamName = streamName;
    this.resolution = resolution; // 'HD' | 'VGA'
    this.videoCodec = videoCodec; // 'hevc' | 'h264'
    this.extraVideoArgs = extraVideoArgs;
    this.refCount = 0;
    this.idleTimer = null;
    this.running = false;
    this.producerReady = false; // go2rtc reports this stream's RTSP producer as active
    this.stopping = false;
    this.ff = null;
    this.sock = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = RECONNECT_MIN_MS;
    this.readyTimer = null;
    this.startPromise = null;
    this.lastError = null;
  }

  acquire() {
    this.refCount++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    return this.ensureStarted();
  }

  release() {
    this.refCount = Math.max(0, this.refCount - 1);
    if (this.refCount === 0 && !this.idleTimer) {
      this._scheduleIdleCheck();
    }
  }

  _scheduleIdleCheck() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(async () => {
      this.idleTimer = null;
      if (this.refCount > 0) return;
      // WebRTC closes the signaling WS after ICE connects, so ask go2rtc for its real consumer count
      const consumers = await getGo2rtcConsumerCount(this.streamName);
      if (this.refCount > 0) return;
      if (consumers > 0) {
        this._scheduleIdleCheck();
        return;
      }
      console.log(`[${this.streamName}] idle timeout (0 consumers); stopping publisher`);
      this.stop();
    }, IDLE_SHUTDOWN_MS);
  }

  async ensureStarted() {
    if (!GO2RTC_ENABLED || !GO2RTC_RTSP_BASE) return false;
    if (this.running && await isRtspProducerActive(this.streamName)) {
      this.producerReady = true;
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
    if (!this.running) {
      this.stopping = false;
      this.running = true;
      this._spawnPipeline();
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && this.running) {
      if (await isRtspProducerActive(this.streamName)) {
        this.producerReady = true;
        return true;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const active = await isRtspProducerActive(this.streamName);
    this.producerReady = active;
    return active;
  }

  /** Camera stream connected: reset the reconnect back-off and re-check go2rtc readiness shortly after. */
  _onConnected(readyDelayMs = 500) {
    this.reconnectDelayMs = RECONNECT_MIN_MS;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      this.refreshProducerReady().then(() => haBridge?.publishState()).catch(() => {});
    }, readyDelayMs);
    this.readyTimer.unref?.();
  }

  /** Re-check go2rtc for an active producer (false while stopped or between reconnects). */
  async refreshProducerReady() {
    if (!this.running || this.stopping || !this.ff) {
      this.producerReady = false;
      return false;
    }
    const active = await isRtspProducerActive(this.streamName).catch(() => false);
    this.producerReady = Boolean(active && this.running && !this.stopping && this.ff);
    return this.producerReady;
  }

  _cleanupPipeline() {
    this.producerReady = false;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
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
    if (this.stopping || this.refCount === 0) {
      this.running = false;
      return;
    }
    if (this.reconnectTimer) return;
    // Exponential back-off (reset on a successful connect) so a camera that keeps refusing is not hammered
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(RECONNECT_MAX_MS, Math.round(this.reconnectDelayMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopping && this.refCount > 0) {
        console.log(`[${this.streamName}] reconnecting to Tapo C660 (${this.resolution})`);
        this._spawnPipeline();
      } else {
        this.running = false;
      }
    }, delay);
  }

  _spawnPipeline() {
    this._cleanupPipeline();
    let creds;
    try {
      creds = rawHub._getCreds();
    } catch (err) {
      this.lastError = err.message;
      console.error(`[${this.streamName}] creds error:`, err.message);
      this.running = false;
      return;
    }

    const rtspTarget = `${GO2RTC_RTSP_BASE.replace(/\/+$/, '')}/${this.streamName}`;
    const ff = spawn(
      FFMPEG_BIN,
      [
        '-hide_banner', '-loglevel', 'warning',
        '-thread_type', 'slice', '-threads', '4',
        '-fflags', '+nobuffer+discardcorrupt', '-flags', 'low_delay',
        '-probesize', '32768', '-analyzeduration', '80000',
        '-f', 'mpegts', '-i', 'pipe:3',
        '-fflags', '+nobuffer', '-probesize', '32', '-analyzeduration', '0',
        '-f', 'mulaw', '-ar', '16000', '-ac', '1', '-i', 'pipe:4',
        '-map', '0:v:0', '-map', '1:a:0', '-map', '1:a:0',
        ...(this.extraVideoArgs.includes('copy') ? ['-fps_mode', 'passthrough'] : ['-fps_mode', 'vfr']),
        ...this.extraVideoArgs,
        '-c:a:0', 'libopus', '-ar:a:0', '48000', '-ac:a:0', '1', '-b:a:0', '64k',
        '-application', 'lowdelay', '-frame_duration', '20',
        '-c:a:1', 'aac', '-ar:a:1', '16000', '-ac:a:1', '1', '-b:a:1', '48k',
        '-max_interleave_delta', '0', '-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1',
        '-f', 'rtsp', '-rtsp_transport', 'tcp',
        rtspTarget,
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
        this.producerReady = false;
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
    s1.setTimeout(5000, () => s1.destroy());
    let h1 = '';
    s1.on('error', (err) => {
      this.lastError = `tapo challenge failed: ${err.message}`;
    });
    s1.on('data', (d) => {
      h1 += d.toString('latin1');
      if (h1.includes('\r\n\r\n')) s1.destroy();
    });
    s1.on('close', () => {
      if (this.stopping || this.ff !== ff) return;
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
      s2.setTimeout(15000, () => {
        console.warn(`[${this.streamName}] tapo stream read timeout`);
        s2.destroy();
      });

      let buf = Buffer.alloc(0);
      let headerParsed = false;
      let key = null;
      let iv = null;
      let videoStarted = false;
      const kfNal = this.videoCodec === 'hevc'
        ? Buffer.from([0x00, 0x00, 0x00, 0x01, 0x40])
        : Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67]);
      let patPmtPkts = [];

      s2.on('error', (err) => {
        this.lastError = `tapo stream error: ${err.message}`;
      });

      s2.on('data', (chunk) => {
        if (this.ff !== ff) { s2.destroy(); return; }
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
          console.log(`[${this.streamName}] connected to Tapo C660 (${this.resolution}/${this.videoCodec})`);
          this._onConnected();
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
              } catch (e) {
                console.warn(`[${this.streamName}] decrypt error: ${e.message}`);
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
              vPipe.write(Buffer.concat(vOut));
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
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this._cleanupPipeline();
  }
}

const publishers = {
  tapo_c660_4k: new TapoPublisher('tapo_c660_4k', 'HD', 'hevc', ['-c:v', 'copy']),
  tapo_c660_4k_h264: new TapoPublisher('tapo_c660_4k_h264', 'HD', 'hevc', [
    '-vf', 'scale=1920:1080:flags=fast_bilinear,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'superfast', '-tune', 'zerolatency',
    '-profile:v', 'main', '-level:v', '4.0',
    '-x264-params', 'sliced-threads=1:rc-lookahead=0:sync-lookahead=0:bframes=0:repeat-headers=1:deblock=0,0',
    '-threads', '4', '-g', '30', '-crf', '23', '-maxrate', '8000k', '-bufsize', '3500k',
  ]),
  tapo_c660_720p: new TapoPublisher('tapo_c660_720p', 'VGA', 'h264', ['-c:v', 'copy']),
};

async function acquireStream(streamName) {
  if (!GO2RTC_ENABLED) throw new Error('go2rtc not configured');
  const pub = publishers[streamName];
  if (!pub) throw new Error('Unknown stream');
  const ok = await pub.acquire();
  if (!ok) {
    pub.release();
    throw new Error(`${streamName} failed to start`);
  }
  return () => pub.release();
}

const indexHtmlPath = path.join(__dirname, 'public', 'index.html');

// Credentials from FRIGATE_CONFIG are re-read on every connect (a password changed there needs no restart);
// credentials given in env are used as given.
export function rawHubOptions(c, idleShutdownMs) {
  return {
    configPath: c.frigateConfig,
    idleShutdownMs,
    ...(c.tapoStreamCredsFromFile ? {} : {
      host: c.tapoHost,
      port: c.tapoStreamPort,
      user: c.tapoStreamUser,
      pass: c.tapoStreamPass,
    }),
  };
}
const rawHub = new RawTapoStreamHub(rawHubOptions(cfg, IDLE_SHUTDOWN_MS));

const haPtz = (cfg.haUrl && (cfg.haToken || cfg.haUserLabel))
  ? new HomeAssistantPTZ({
      url: cfg.haUrl,
      token: cfg.haToken,
      userLabel: cfg.haUserLabel,
      entityPrefix: cfg.haEntityPrefix,
    })
  : null;

const ptz = new DirectTapoPTZ({
  host: cfg.tapoHost || '',
  port: cfg.tapoControlPort,
  cloudPassword: cfg.tapoCloudPass,
  cloudPassCmd: cfg.tapoCloudPassCmd,
  fallbackPtz: haPtz,
  pythonBin: cfg.pythonBin,
  daemonArgs: cfg.ptzDaemonArgs,
});

export const tracker = new FrigatePersonTracker(ptz, {
  frigateUrl: cfg.frigateUrl,
  frigateWsUrl: cfg.frigateWsUrl,
  camera: cfg.frigateCamera,
  detectWidth: cfg.frigateDetectWidth,
  detectHeight: cfg.frigateDetectHeight,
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
  };
}

const serverMotorControl = createMotorControl();

const PRESET_LIST_CACHE_MS = 60_000;
const PRESET_LIST_ERROR_CACHE_MS = 10_000;

/**
 * One-tap "go to saved preset" through Home Assistant's move-to-preset select.
 * `list()` says whether the configured preset exists (cached so page loads do not hit HA each time);
 * `move()` takes motor ownership like /api/ptz/move: bumps the generation, stops software follow,
 * then lets HA check the name against the select's options before calling select_option.
 */
export function createPresetControl({
  ha,
  tracker: trackerInst,
  motorControl,
  presetName,
  cacheMs = PRESET_LIST_CACHE_MS,
  errorCacheMs = PRESET_LIST_ERROR_CACHE_MS,
  now = Date.now,
}) {
  let cache = null; // { at, presets } or { at, error }
  let inflight = null;

  async function refresh() {
    try {
      cache = { at: now(), presets: await ha.readPresetNames() };
    } catch (err) {
      cache = { at: now(), error: err.message };
    }
  }

  async function list() {
    if (!ha) return { ok: true, preset: presetName, available: false };
    const ttl = cache?.error ? errorCacheMs : cacheMs;
    if (!cache || now() - cache.at > ttl) {
      inflight ??= refresh().finally(() => { inflight = null; });
      await inflight;
    }
    if (cache.error) return { ok: false, preset: presetName, available: false, error: cache.error };
    return { ok: true, preset: presetName, available: cache.presets.includes(presetName) };
  }

  async function move(rawName, { isCancelled = () => false } = {}) {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name || name.length > 64) return { status: 400, body: { ok: false, error: 'name must be 1-64 characters' } };
    if (!ha) return { status: 503, body: { ok: false, error: 'Home Assistant not configured' } };
    const gen = ++motorControl.gen;
    const cancelled = () => isCancelled() || gen !== motorControl.gen;
    if (trackerInst.follow) await trackerInst.stopFollow({ restoreHw: false });
    if (cancelled()) {
      return { status: 409, body: { ok: false, cancelled: true, error: 'Superseded by stop or disconnect' } };
    }
    let result;
    try {
      result = await ha.moveToPreset(name, { isCancelled: cancelled });
    } catch (err) {
      cache = { at: now(), error: err.message };
      return { status: 502, body: { ok: false, error: err.message } };
    }
    if (Array.isArray(result?.presets)) cache = { at: now(), presets: result.presets };
    const status = result?.ok ? 200
      : result?.cancelled ? 409
        : result?.unknownPreset ? 404
          : result?.outcomeUnknown ? 504 : 502;
    const { presets: _omit, unknownPreset: _u, ...body } = result || { ok: false, error: 'No result' };
    return { status, body };
  }

  return { list, move };
}

const presetControl = createPresetControl({
  ha: haPtz,
  tracker,
  motorControl: serverMotorControl,
  presetName: cfg.ptzPresetName,
});

/**
 * HA live-stream hold (HA_STREAM_HOLD=1, or the bridge's switch): keeps the 720p go2rtc publisher running
 * with no viewer open, so a Home Assistant camera that reads that go2rtc stream always has a feed.
 * Needs go2rtc (GO2RTC_HTTP_URL); without it enabling is refused.
 */
const haStreamState = {
  enabled: false,
  holdingRef: false,
  probeTimer: null,
};

function stopHaStreamProbeTimer() {
  if (haStreamState.probeTimer) {
    clearInterval(haStreamState.probeTimer);
    haStreamState.probeTimer = null;
  }
}

export async function setHaStreamEnabled(want, { pub = publishers.tapo_c660_720p, go2rtcEnabled = GO2RTC_ENABLED, probeMs = 5000 } = {}) {
  const next = Boolean(want) && go2rtcEnabled;
  haStreamState.enabled = next;
  if (next && !haStreamState.holdingRef) {
    haStreamState.holdingRef = true;
    // Start without blocking; the publisher reconnects by itself while it holds a reference
    pub.acquire()
      .then(() => pub.refreshProducerReady())
      .then(() => haBridge?.publishState())
      .catch(() => {});
    stopHaStreamProbeTimer();
    haStreamState.probeTimer = setInterval(() => {
      if (!haStreamState.enabled) {
        stopHaStreamProbeTimer();
        return;
      }
      pub.refreshProducerReady().then(() => haBridge?.publishState()).catch(() => {});
    }, probeMs);
    haStreamState.probeTimer.unref?.();
  } else if (!next && haStreamState.holdingRef) {
    haStreamState.holdingRef = false;
    stopHaStreamProbeTimer();
    pub.release();
  }
  return haStreamState.enabled;
}

export function getHaStreamEnabled() {
  return haStreamState.enabled;
}

export function getHaStreamRunning() {
  return Boolean(publishers.tapo_c660_720p?.producerReady);
}

function getFeatures() {
  return {
    go2rtc: GO2RTC_ENABLED,
    frigate: tracker.frigateEnabled,
    homeAssistant: haPtz !== null,
    haMqtt: haBridge !== null,
    haStreamHold: haStreamState.enabled,
    ptzDirect: Boolean(cfg.tapoHost || cfg.ptzDaemonArgs.includes('--mock')),
  };
}

function getRedactedPtzStatus() {
  const circuitOpen = Boolean(ptz.circuitOpen);
  const connected = Boolean(ptz._connected);
  const transport = connected && !circuitOpen
    ? 'direct-443'
    : (ptz.fallbackPtz ? 'ha-fallback' : 'none');
  return {
    transport,
    connected,
    lastRttMs: typeof ptz._lastRttMs === 'number' ? ptz._lastRttMs : null,
    circuitOpen,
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

function encodeAnnexBKeyframeToJpeg({ codec, annexB }, { signal = null, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Snapshot aborted'));
      return;
    }
    const ff = spawn(
      FFMPEG_BIN,
      [
        '-hide_banner', '-loglevel', 'error',
        '-f', codec === 'hevc' ? 'hevc' : 'h264',
        '-i', 'pipe:0',
        '-frames:v', '1',
        '-q:v', '2',
        '-f', 'image2pipe',
        '-vcodec', 'mjpeg',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    const chunks = [];
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };

    const killFf = () => {
      if (ff.exitCode === null && ff.signalCode === null) {
        try { ff.kill('SIGKILL'); } catch {}
      }
    };

    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(buf);
    };

    const onAbort = () => {
      killFf();
      finish(new Error('Snapshot aborted'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      killFf();
      finish(new Error('Snapshot ffmpeg timeout'));
    }, timeoutMs);

    ff.stdout.on('data', (c) => chunks.push(c));
    ff.stdin.on('error', () => {});
    ff.on('error', (err) => finish(err));
    ff.on('close', () => {
      const img = Buffer.concat(chunks);
      if (img.length > 500 && img[0] === 0xff && img[1] === 0xd8) {
        finish(null, img);
      } else {
        finish(new Error('Snapshot decode produced no JPEG'));
      }
    });

    try {
      ff.stdin.end(annexB);
    } catch (err) {
      killFf();
      finish(err);
    }
  });
}

// Compare the actual encoder input. Warm captures produce distinct Buffers for the same frame.
const snapshotJobs = new Set();

function shareSnapshotEncode(streamKey, frame, signal) {
  let job;
  for (const active of snapshotJobs) {
    if (active.streamKey === streamKey && active.frame.codec === frame.codec &&
        active.frame.annexB.equals(frame.annexB)) {
      job = active;
      break;
    }
  }
  if (!job) {
    const controller = new AbortController();
    job = { streamKey, frame, controller, clients: new Set() };
    snapshotJobs.add(job);
    const finish = (err, jpeg) => {
      snapshotJobs.delete(job);
      for (const client of job.clients) client(err, jpeg);
    };
    encodeAnnexBKeyframeToJpeg(frame, { signal: controller.signal }).then(
      jpeg => finish(null, jpeg),
      err => finish(err)
    );
  }

  return new Promise((resolve, reject) => {
    const complete = (err, jpeg) => {
      signal.removeEventListener('abort', onAbort);
      job.clients.delete(complete);
      if (err) reject(err);
      else resolve(jpeg);
    };
    const onAbort = () => {
      complete(new Error('Snapshot aborted'));
      if (!job.clients.size) {
        // A retry can arrive before the killed child settles.
        snapshotJobs.delete(job);
        job.controller.abort();
      }
    };
    job.clients.add(complete);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Exported (with tracker and originPolicy) for in-process tests; it only listens when run directly.
export const server = http.createServer(async (req, res) => {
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
      const html = applyCameraName(fs.readFileSync(indexHtmlPath), cfg.cameraName, DEFAULT_CAMERA_NAME);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...(VIEWER_FRAME_CSP ? { 'Content-Security-Policy': VIEWER_FRAME_CSP } : {}),
      });
      res.end(html);
    } catch {
      res.writeHead(500);
      res.end('Viewer HTML missing');
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/video-rtc.js') {
    if (!GO2RTC_ENABLED || !GO2RTC_HTTP_PARSED) {
      sendJson(res, 503, { ok: false, error: 'go2rtc not configured; set GO2RTC_HTTP_URL to enable WebRTC/MSE fallback' });
      return;
    }
    const client = GO2RTC_HTTP_PARSED.protocol === 'https:' ? https : http;
    const up = client.get(`${cfg.go2rtcHttpUrl}/video-rtc.js`, (upRes) => {
      res.writeHead(upRes.statusCode || 200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
      });
      upRes.pipe(res);
    });
    up.on('error', () => { res.writeHead(502); res.end('go2rtc unreachable'); });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    const out = {};
    if (GO2RTC_ENABLED) {
      for (const [name, pub] of Object.entries(publishers)) {
        out[name] = {
          running: pub.running,
          viewers: pub.refCount,
          resolution: pub.resolution,
          codec: pub.videoCodec,
          lastError: pub.lastError,
        };
      }
    }
    sendJson(res, 200, {
      ok: true,
      features: getFeatures(),
      streams: out,
      rawStreams: rawHub.getStatus(),
      ptz: getRedactedPtzStatus(),
      tracker: tracker.getState(),
      haBridge: haBridge ? haBridge.getStatus() : null,
      haStream: { enabled: getHaStreamEnabled(), running: getHaStreamRunning() },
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
        yDeg = Math.max(-120, Math.min(120, Math.round(Number(body.yDeg) || 0)));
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
        const maxStep = Number(body.angle) || (mag > 0.82 ? 45 : mag > 0.48 ? 25 : 10);
        xDeg = Math.round(dx * maxStep);
        yDeg = Math.round(-dy * maxStep);
      }
      const moveGen = ++serverMotorControl.gen;
      // Unconditionally: also cancels a follow still starting (awaiting its switch read), not only a locked one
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
      haBridge?.publishState();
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
      // Send the motor stop first, then end any follow so it cannot steer the camera again
      const stopPromise = confirmManualStop(serverMotorControl, ptz, 'http-stop');
      tracker.stopFollow({ restoreHw: false }).catch(() => {});
      const result = await stopPromise;
      haBridge?.publishState();
      sendJson(res, 200, { ...result, ok: result?.ok === true });
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, stopUnconfirmed: true, error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/ptz/presets') {
    sendJson(res, 200, await presetControl.list());
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/ptz/preset') {
    if (!guardMutationRequest(req, res)) return;
    let clientGone = false;
    req.on('aborted', () => { clientGone = true; });
    res.on('close', () => { if (!res.writableFinished) clientGone = true; });
    try {
      const body = await readJsonBody(req);
      const { status, body: out } = await presetControl.move(body?.name, {
        isCancelled: () => clientGone || res.destroyed,
      });
      tracker.broadcast();
      if (!clientGone && !res.destroyed && !res.headersSent) sendJson(res, status, out);
    } catch (err) {
      if (!clientGone && !res.destroyed && !res.headersSent) {
        const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 502;
        sendJson(res, code, { ok: false, error: err.message });
      }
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

  if (req.method === 'POST' && url.pathname === '/api/tracker/follow') {
    if (!guardMutationRequest(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const state = await tracker.startFollow({
        id: typeof body.id === 'string' ? body.id : null,
        x: typeof body.x === 'number' ? body.x : null,
        y: typeof body.y === 'number' ? body.y : null,
        handoffToNpu: !!body.handoffToNpu,
      });
      sendJson(res, 200, { ok: true, state });
    } catch (err) {
      const code = err.message === 'Body too large' ? 413 : 400;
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
      // Cancels any follow/NPU handoff and orders explicit writes (a newer toggle always wins)
      const result = await tracker.setExplicitHwAutoTrack(!!body.enabled);
      haBridge?.publishState();
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const code = err.message === 'Invalid JSON' ? 400 : err.message === 'Body too large' ? 413 : 500;
      sendJson(res, code, { ok: false, error: err.message });
    }
    return;
  }

  // Standalone JPEG snapshot directly from raw_stream_hub + ffmpeg (zero go2rtc required!)
  if (req.method === 'GET' && url.pathname === '/snapshot.jpg') {
    const streamKey = url.searchParams.get('stream') === '720p' ? '720p' : '4k';
    const abortCtrl = new AbortController();
    let clientGone = false;
    const onDisconnect = () => {
      clientGone = true;
      abortCtrl.abort();
    };
    res.on('close', () => {
      if (!res.writableFinished) onDisconnect();
    });
    req.on('aborted', onDisconnect);

    try {
      const kf = await rawHub.captureKeyframe(streamKey, { timeoutMs: 8000, signal: abortCtrl.signal });
      if (clientGone || res.destroyed || req.aborted) return;
      const img = await shareSnapshotEncode(streamKey, kf, abortCtrl.signal);
      if (clientGone || res.destroyed || res.headersSent) return;
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': img.length,
        'Cache-Control': 'no-store',
      });
      res.end(img);
    } catch (err) {
      if (!clientGone && !res.destroyed && !res.headersSent) {
        res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end(`Snapshot unavailable: ${err.message}`);
      }
    }
    return;
  }

  // Optional scoped MP4/MSE fallback endpoint (requires GO2RTC_HTTP_URL)
  if (req.method === 'GET' && url.pathname === '/api/stream.mp4') {
    if (!GO2RTC_ENABLED || !GO2RTC_HTTP_PARSED) {
      sendJson(res, 503, { ok: false, error: 'go2rtc not configured; set GO2RTC_HTTP_URL to enable MSE fallback' });
      return;
    }
    const src = url.searchParams.get('src') || 'tapo_c660_4k';
    if (!ALLOWED_STREAMS.has(src)) {
      res.writeHead(403); res.end('Forbidden stream'); return;
    }
    let release = null;
    let up = null;
    let clientGone = false;
    const cleanup = () => {
      if (release) {
        const r = release;
        release = null;
        r();
      }
    };
    const onDisconnect = () => {
      clientGone = true;
      if (up) {
        try { up.destroy(); } catch {}
        up = null;
      }
      cleanup();
    };
    res.on('close', onDisconnect);
    req.on('aborted', onDisconnect);

    try {
      release = await acquireStream(src);
    } catch {
      cleanup();
      if (!clientGone && !res.destroyed && !res.headersSent) {
        res.writeHead(503);
        res.end('Stream unavailable');
      }
      return;
    }

    if (clientGone || res.destroyed || req.aborted || req.socket?.destroyed) {
      cleanup();
      return;
    }

    const qs = new URLSearchParams(url.searchParams);
    qs.set('src', src);
    const client = GO2RTC_HTTP_PARSED.protocol === 'https:' ? https : http;
    up = client.get(`${cfg.go2rtcHttpUrl}/api/stream.mp4?${qs}`, (upRes) => {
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
        res.writeHead(502);
        res.end('Bad gateway');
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

async function confirmManualStop(
  mc,
  ptzInst = ptz,
  reason = 'stop',
  { maxAttempts = MANUAL_STOP_MAX_ATTEMPTS, retryDelayMs = MANUAL_STOP_RETRY_DELAY_MS } = {}
) {
  const stopManualSession = mc.manualMoveSessionId;
  const startStopConfirmId = mc.stopConfirmId;
  const wasActiveOrPending = Boolean(mc.active || mc.stopPending);
  mc.stopPending = true;
  clearMotorDeadmanTimer(mc);

  let lastRes = null;
  let lastErr = null;
  const attempts = Math.max(1, Number(maxAttempts) || 1);

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      if (mc.manualMoveSessionId !== stopManualSession) {
        return { ok: false, cancelled: true, error: 'Superseded by newer manual_move' };
      }
      if (mc.stopConfirmId !== startStopConfirmId && !mc.active && !mc.stopPending) {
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
        if (mc.manualMoveSessionId === stopManualSession) {
          mc.stopConfirmId++;
          mc.active = false;
          mc.stopPending = false;
          mc.ownerClient = null;
          clearMotorDeadmanTimer(mc);
        }
        return lastRes;
      }
    } catch (err) {
      lastErr = err;
      lastRes = null;
    }

    if (lastRes?.supported === false) {
      break;
    }

    if (attempt < attempts) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  const errMsg = lastErr?.message || lastRes?.error || `stopMove failed (${reason})`;
  if (mc.manualMoveSessionId !== stopManualSession) {
    return { ok: false, cancelled: true, error: 'Superseded by newer manual_move' };
  }
  if (mc.stopConfirmId !== startStopConfirmId && !mc.active && !mc.stopPending) {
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

/**
 * Attach bidirectional binary PTZ + JSON command handler + live tracker push
 * to either /api/raw-ws or /api/ptz-ws.
 */
export function attachControlChannel(
  client,
  {
    ptz: ptzInst = ptz,
    tracker: trackerInst = tracker,
    motorControl = serverMotorControl,
    deadmanMs = MANUAL_MOVE_DEADMAN_MS,
    stopRetryDelayMs = MANUAL_STOP_RETRY_DELAY_MS,
    haBridge: bridgeInst = haBridge,
  } = {}
) {
  const { ws } = client;
  const mc = motorControl;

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
    if (mc.ownerClient === client && (mc.active || mc.stopPending)) {
      mc.gen++;
      clearMotorDeadmanTimer(mc);
      mc.stopPending = true;
      confirmManualStop(mc, ptzInst, 'disconnect', { retryDelayMs: stopRetryDelayMs }).catch(() => {});
    }
    removeTrackerListener();
  };

  if (typeof ws.onClose === 'function') {
    removeCloseListener = ws.onClose(() => detach());
  }

  const ensureCapabilitiesDiscovered = () => {
    if (typeof ptzInst.getCapabilities !== 'function') return Promise.resolve();
    if (ptzInst._capabilities !== null && ptzInst._capabilities !== undefined) {
      return Promise.resolve();
    }
    if (!ptzInst._capDiscoveryPromise) {
      ptzInst._capDiscoveryPromise = Promise.resolve(ptzInst.getCapabilities())
        .catch(() => {})
        .finally(() => { ptzInst._capDiscoveryPromise = null; });
    }
    return ptzInst._capDiscoveryPromise;
  };

  Promise.resolve(ptzInst.warmUp?.())
    .then((res) => {
      if (res?.ok !== false) {
        return ensureCapabilitiesDiscovered();
      }
    })
    .then(() => trackerInst.broadcast?.())
    .catch(() => {});

  ws.onMessage(async (data, isBinary) => {
    if (isBinary) {
      // Binary PTZ move frame: [0x10, xDeg_i8, yDeg_i8, flags, seqHi?, seqLo?]
      if (!Buffer.isBuffer(data) || data.length < 4 || data[0] !== 0x10) return;
      const xDeg = Math.max(-120, Math.min(120, data.readInt8(1)));
      const yDeg = Math.max(-120, Math.min(120, data.readInt8(2)));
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
        if (shouldCancelFollow && typeof trackerInst.stopFollow === 'function') {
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
        bridgeInst?.publishState();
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
      } else if (msg.type === 'follow') {
        const state = await trackerInst.startFollow({
          id: typeof msg.id === 'string' ? msg.id : null,
          x: typeof msg.x === 'number' ? msg.x : null,
          y: typeof msg.y === 'number' ? msg.y : null,
          handoffToNpu: !!msg.handoffToNpu,
        });
        sendWsJson(client, { type: 'cmd_ack', cmd: 'follow', reqId, ok: true, state });
      } else if (msg.type === 'stop') {
        const state = await trackerInst.stopFollow({ restoreHw: true });
        sendWsJson(client, { type: 'cmd_ack', cmd: 'stop', reqId, ok: true, state });
      } else if (msg.type === 'hw_autotrack') {
        let result;
        if (typeof trackerInst.setExplicitHwAutoTrack === 'function') {
          result = await trackerInst.setExplicitHwAutoTrack(!!msg.enabled);
        } else {
          if (msg.enabled && trackerInst.follow) {
            await trackerInst.stopFollow({ restoreHw: false });
          }
          result = await ptzInst.setHwAutoTrack(!!msg.enabled);
          trackerInst.broadcast?.(true);
        }
        bridgeInst?.publishState();
        sendWsJson(client, { ...result, type: 'cmd_ack', cmd: 'hw_autotrack', reqId, ok: result?.ok !== false });
      } else if (msg.type === 'manual_move') {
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

        const moveGen = ++mc.gen;
        if (typeof trackerInst.stopFollow === 'function') await trackerInst.stopFollow({ restoreHw: false });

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
        try {
          result = await ptzInst.manualMove(xSpeed, ySpeed);
        } catch (err) {
          const preDispatch = err?.dispatched === false || err?.preDispatch === true;
          if (closed || !client.ws.isOpen) {
            if (!preDispatch && (mc.ownerClient === client || mc.ownerClient === null)) {
              mc.gen++;
              clearMotorDeadmanTimer(mc);
              mc.stopPending = true;
              confirmManualStop(mc, ptzInst, 'disconnect_late_error', { retryDelayMs: stopRetryDelayMs }).catch(() => {});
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
        }

        const failedBeforeDispatch =
          result?.dispatched === false || result?.supported === false;

        if (closed || !client.ws.isOpen) {
          if (!failedBeforeDispatch && (mc.ownerClient === client || mc.ownerClient === null || result?.ok === true)) {
            mc.gen++;
            clearMotorDeadmanTimer(mc);
            mc.stopPending = true;
            confirmManualStop(mc, ptzInst, 'disconnect_late_settle', { retryDelayMs: stopRetryDelayMs }).catch(() => {});
          }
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
        const stopPromise = confirmManualStop(mc, ptzInst, 'stop_move', { retryDelayMs: stopRetryDelayMs });
        if (typeof trackerInst.stopFollow === 'function') trackerInst.stopFollow({ restoreHw: false }).catch(() => {});
        const result = await stopPromise;
        bridgeInst?.publishState();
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

// Scoped WebSocket upgrade router:
//  1) /api/raw-ws?stream=4k|720p  -> zero-buffer WebCodecs NAL + PCMU + binary PTZ (standalone)
//  2) /api/ptz-ws                 -> binary PTZ + JSON control + tracker push (standalone)
//  3) /api/ws?src=...             -> optional go2rtc proxy (only when GO2RTC_HTTP_URL is set)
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

  // Optional go2rtc WebSocket proxy (/api/ws)
  if (!GO2RTC_ENABLED || !GO2RTC_HTTP_PARSED) {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\ngo2rtc not configured; set GO2RTC_HTTP_URL to enable WebRTC/MSE fallback');
    clientSocket.destroy();
    return;
  }

  const src = url.searchParams.get('src') || 'tapo_c660_4k';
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
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (closed || clientSocket.destroyed) {
    if (release) { const r = release; release = null; r(); }
    return;
  }

  const go2rtcPort = GO2RTC_HTTP_PARSED.port
    ? parseInt(GO2RTC_HTTP_PARSED.port, 10)
    : (GO2RTC_HTTP_PARSED.protocol === 'https:' ? 443 : 80);
  const go2rtcHost = GO2RTC_HTTP_PARSED.hostname;

  const upstream = net.connect(go2rtcPort, go2rtcHost, () => {
    const qs = new URLSearchParams();
    qs.set('src', src);
    for (const [k, v] of url.searchParams.entries()) {
      if (k !== 'src') qs.append(k, v);
    }
    const lines = [`GET /api/ws?${qs.toString()} HTTP/1.1`, `Host: ${go2rtcHost}:${go2rtcPort}`];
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

  upstream.on('error', () => {
    try { clientSocket.destroy(); } catch {}
  });
  clientSocket.on('error', () => {
    try { upstream.destroy(); } catch {}
  });
  upstream.on('close', () => {
    if (release) { const r = release; release = null; r(); }
  });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (haBridge) {
    try { haBridge.stop(); } catch {}
  }
  if (haStreamState.holdingRef) {
    haStreamState.enabled = false;
    haStreamState.holdingRef = false;
    stopHaStreamProbeTimer();
    publishers.tapo_c660_720p.release();
  }
  for (const ws of activeWsClients) {
    try { ws.close(1001, 'server shutdown'); } catch {}
  }
  activeWsClients.clear();
  rawHub.stopAll();
  for (const pub of Object.values(publishers)) pub.stop();

  let restoreTimer = null;
  try {
    const restoreOutcome = await Promise.race([
      tracker.stopFollow({ restoreHw: true }).then(() => 'restored'),
      new Promise((r) => {
        restoreTimer = setTimeout(() => r('timeout'), 2000);
        restoreTimer.unref?.();
      }),
    ]);
    if (restoreOutcome === 'timeout') {
      console.warn('[shutdown] hardware tracking switch restore timed out (unconfirmed)');
    }
  } catch (err) {
    console.warn('[shutdown] hardware tracking switch restore unconfirmed:', err?.message || err);
  } finally {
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
  if (cfg.frameAncestors.rejected.length) {
    console.warn(`[viewer] FRAME_ANCESTORS ignored invalid entries: ${cfg.frameAncestors.rejected.join(' ')}`);
  }
  if (cfg.cameraNameRejected) {
    console.warn('[viewer] CAMERA_NAME ignored (letters, digits, spaces and . _ - ( ) only, up to 40 characters)');
  }
  if (cfg.haStreamHold) {
    if (GO2RTC_ENABLED) setHaStreamEnabled(true).catch(() => {});
    else console.warn('[ha-stream] HA_STREAM_HOLD=1 ignored: set GO2RTC_HTTP_URL to publish into go2rtc');
  }
  let mqttEnv = null;
  try {
    mqttEnv = loadMqttBridgeEnv(cfg.env); // process.env over the optional .env file, like every other setting
  } catch (err) {
    console.warn(`[ha-mqtt] bridge disabled: ${err.message}`);
  }
  if (mqttEnv) {
    try {
      haBridge = new HomeAssistantMqttBridge({
        configPath: mqttEnv.broker ? null : mqttEnv.frigateConfigPath,
        mqttConfig: mqttEnv.broker,
        passwordCmd: mqttEnv.broker?.passwordCmd || null,
        prefix: mqttEnv.prefix,
        discoveryPrefix: mqttEnv.discoveryPrefix,
        deviceName: mqttEnv.deviceName,
        viewerUrl: mqttEnv.viewerUrl,
        ptz,
        tracker,
        motorControl: serverMotorControl,
        confirmStop: (reason) => {
          clearMotorDeadmanTimer(serverMotorControl);
          return confirmManualStop(serverMotorControl, ptz, reason);
        },
        getPtzStatus: getRedactedPtzStatus,
        getViewerCount: () => activeWsClients.size,
        getHaStreamEnabled,
        setHaStreamEnabled: (want) => {
          if (want && !GO2RTC_ENABLED) console.warn('[ha-stream] switch ignored: GO2RTC_HTTP_URL is not set');
          return setHaStreamEnabled(want);
        },
        getHaStreamRunning,
      });
      haBridge.start();
    } catch (err) {
      haBridge = null;
      console.warn(`[ha-mqtt] bridge disabled: ${err.message}`);
    }
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.listen(PORT, BIND_HOST, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    originPolicy.setBoundPort(actualPort);
    const feat = getFeatures();
    console.log(
      `Tapo C660 viewer listening on http://${BIND_HOST}:${actualPort} ` +
      `(standalone WebCodecs + direct PTZ; go2rtc=${feat.go2rtc}, frigate=${feat.frigate}, ha=${feat.homeAssistant}, ` +
      `haMqtt=${feat.haMqtt}, haStreamHold=${feat.haStreamHold})`
    );
  });
}
