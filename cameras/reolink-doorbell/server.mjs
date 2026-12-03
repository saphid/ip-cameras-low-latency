#!/usr/bin/env node
/**
 * Front Door (Reolink Video Doorbell PoE) Ultra-Low-Latency 5MP + AAC Live Viewer Server
 *
 * - Direct HTTP-FLV -> Raw WebCodecs WebSocket (/api/raw-ws?stream=main|ext|sub)
 *   beating RTSP by 146–256 ms with zero FFmpeg/transcode overhead and <1 ms warm GOP catch-up.
 * - Playback-only go2rtc MSE fallback (/api/ws?src=front_door|front_door_sub) terminating the
 *   client WS locally and relaying ONLY bounded `{ type: "mse" }` requests and fMP4 chunks.
 * - On-demand Frigate live detection/face/zone/sound tracker + self-revoking HA doorbell status/controls.
 * - Strict zero-connection immediate idle teardown (IDLE_SHUTDOWN_MS=0 default), 127.0.0.1 bind only,
 *   Origin/Host/Sec-Fetch-Site/JSON CSRF guards, and zero credential or MAC exposure.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RawReolinkFlvHub } from './raw_flv_hub.mjs';
import { FrontDoorStateHub, HomeAssistantClient } from './doorbell_state.mjs';
import { upgradeWebSocket } from './raw_ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT !== undefined ? parseInt(process.env.PORT, 10) : 8866;
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
const GO2RTC_HOST = '127.0.0.1';
const GO2RTC_HTTP_PORT = parseInt(process.env.GO2RTC_HTTP_PORT || '1984', 10);
const FRIGATE_HTTP = process.env.FRIGATE_HTTP || process.env.FRIGATE_URL || 'http://127.0.0.1:5000';
const FRIGATE_CONFIG = process.env.FRIGATE_CONFIG || '';
const IDLE_SHUTDOWN_MS = process.env.IDLE_SHUTDOWN_MS !== undefined ? parseInt(process.env.IDLE_SHUTDOWN_MS, 10) : 0;
const ENV_CAMERA_HOST = (process.env.REOLINK_HOST || process.env.CAMERA_HOST || '').trim() || null;
const ENV_CAMERA_PORT = (process.env.REOLINK_PORT || process.env.CAMERA_PORT) ? parseInt(process.env.REOLINK_PORT || process.env.CAMERA_PORT, 10) : null;
const ENV_CAMERA_USER = (process.env.REOLINK_USER || '').trim() || null;
const ENV_CAMERA_PASS = process.env.REOLINK_PASS ?? null;

const RAW_ALLOWED_STREAMS = new Set(['main', 'ext', 'sub']);
const GO2RTC_ALLOWED_STREAMS = new Set(['front_door', 'front_door_sub']);

// Tuned for 5MP Reolink H.264 keyframes (400–800 KB IDR)
const WS_SOFT_BACKPRESSURE_BYTES = 768 * 1024;
const WS_RESUME_BYTES = 128 * 1024;
const WS_NON_ESSENTIAL_SKIP_BYTES = 256 * 1024;
const WS_HARD_LIMIT_BYTES = 1536 * 1024;
const WS_MAX_SINGLE_FRAME_BYTES = 3 * 1024 * 1024;
const WS_STALL_TIMEOUT_MS = 5000;
const WS_STALL_CHECK_INTERVAL_MS = 1000;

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
    for (const o of publicOrigins) allowedOrigins.add(o);
    if (Number.isInteger(boundPort) && boundPort > 0) {
      const loopIp = normalizeOrigin(`http://127.0.0.1:${boundPort}`);
      const loopHost = normalizeOrigin(`http://localhost:${boundPort}`);
      if (loopIp) allowedOrigins.add(loopIp);
      if (loopHost) allowedOrigins.add(loopHost);
    }
    for (const o of allowedOrigins) {
      try { allowedHosts.add(new URL(o).host.toLowerCase()); } catch {}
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

function hasJsonContentType(req) {
  const ct = String(req.headers['content-type'] || '').trim().toLowerCase();
  return /^application\/json(?:\s*;|$)/i.test(ct);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function guardMutationRequest(req, res) {
  if (!originPolicy.isOriginAllowed(req, { requireOrigin: true })) {
    sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
    return false;
  }
  if (!hasJsonContentType(req)) {
    sendJson(res, 415, { ok: false, error: 'Unsupported Media Type: application/json required' });
    return false;
  }
  return true;
}

function readJsonBody(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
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

const indexHtmlPath = path.join(__dirname, 'index.html');

const rawHub = new RawReolinkFlvHub({
  configPath: FRIGATE_CONFIG,
  host: ENV_CAMERA_HOST,
  port: ENV_CAMERA_PORT,
  user: ENV_CAMERA_USER,
  pass: ENV_CAMERA_PASS,
  idleShutdownMs: IDLE_SHUTDOWN_MS,
});

const haClient = new HomeAssistantClient({
  haUrl: (process.env.HA_URL || '').trim(),
  disabled: process.env.HA_DISABLED === '1' || !(process.env.HA_URL || '').trim(),
});

const stateHub = new FrontDoorStateHub({
  haClient,
  frigateHttp: FRIGATE_HTTP,
  frigateWs: process.env.FRIGATE_WS || 'ws://127.0.0.1:5000/ws',
  frigateCamera: process.env.FRIGATE_CAMERA || 'front_door',
  frigateDisabled: process.env.FRIGATE_TRACKER_DISABLED === '1' || !(process.env.FRIGATE_HTTP || process.env.FRIGATE_URL),
  idleShutdownMs: IDLE_SHUTDOWN_MS,
});

const activeWsClients = new Set();

function createWsClient(ws) {
  return {
    ws,
    awaitingKey: false,
    backpressured: false,
    oversizedDrainPending: false,
    backpressuredSince: 0,
  };
}

function disconnectStalledClient(client, reason = 'backpressure') {
  if (!client || !client.ws || client.ws.closed) return;
  try { client.ws.close(1008, reason); } catch {}
}

function enforceClientBackpressure(client, now = Date.now()) {
  if (!client || !client.ws || !client.ws.isOpen) return false;
  const buffered = client.ws.bufferedBytes;
  if (buffered >= WS_HARD_LIMIT_BYTES) {
    if (client.oversizedDrainPending) {
      if (client.backpressuredSince === 0) client.backpressuredSince = now;
      if (now - client.backpressuredSince >= WS_STALL_TIMEOUT_MS) {
        disconnectStalledClient(client, 'stalled');
        return false;
      }
      return true;
    }
    disconnectStalledClient(client, 'backpressure');
    return false;
  }
  if (client.oversizedDrainPending && buffered < WS_RESUME_BYTES) {
    client.oversizedDrainPending = false;
  }
  if (client.backpressured) {
    if (buffered < WS_RESUME_BYTES) {
      client.backpressuredSince = 0;
    } else {
      if (client.backpressuredSince === 0) client.backpressuredSince = now;
      if (now - client.backpressuredSince >= WS_STALL_TIMEOUT_MS) {
        disconnectStalledClient(client, 'stalled');
        return false;
      }
    }
  }
  return true;
}

function sendWsJson(client, obj, { nonEssential = false } = {}) {
  if (!enforceClientBackpressure(client)) return false;
  if (nonEssential && client.ws.bufferedBytes > WS_NON_ESSENTIAL_SKIP_BYTES) {
    return false;
  }
  const ok = client.ws.sendText(JSON.stringify(obj));
  if (!ok && client.ws.isOpen) disconnectStalledClient(client, 'backpressure');
  return ok;
}

function attachStateChannel(client) {
  const { ws } = client;
  let detached = false;
  let pendingState = null;

  const trySendState = (state) => {
    if (detached || !ws.isOpen) return;
    const sent = sendWsJson(client, { type: 'state', state }, { nonEssential: true });
    if (sent) {
      pendingState = null;
    } else if (ws.isOpen) {
      // Retain the latest state so a transient backpressure skip never loses a state transition
      pendingState = state;
    }
  };

  const onDrain = () => {
    if (detached || !pendingState || !ws.isOpen) return;
    if (ws.bufferedBytes <= WS_NON_ESSENTIAL_SKIP_BYTES) {
      const next = pendingState;
      pendingState = null;
      trySendState(next);
    }
  };
  ws.socket?.on?.('drain', onDrain);

  const removeStateListener = stateHub.addWsListener((state) => {
    trySendState(state);
  });

  ws.onMessage(async (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const reqId = msg.reqId ?? null;

    if (msg.type === 'ping') {
      sendWsJson(client, { type: 'pong', t: msg.t ?? null, serverMs: Date.now() });
    } else if (msg.type === 'control') {
      try {
        const res = await stateHub.executeControl({
          control: msg.control,
          value: msg.value,
          confirm: msg.confirm === true,
          isCancelled: () => detached || !ws.isOpen,
        });
        if (!detached && ws.isOpen) {
          sendWsJson(client, { ...res, type: 'cmd_ack', cmd: 'control', reqId });
        }
      } catch (err) {
        if (!detached && ws.isOpen) {
          sendWsJson(client, { type: 'cmd_ack', cmd: 'control', reqId, ok: false, error: err?.message || 'Control failed' });
        }
      }
    }
  });

  const detach = () => {
    if (detached) return;
    detached = true;
    pendingState = null;
    ws.socket?.off?.('drain', onDrain);
    removeStateListener();
  };
  ws.onClose(() => detach());
  return detach;
}

/**
 * Playback-only go2rtc MSE bridge: terminates the client WS locally, constructs the upstream
 * go2rtc URL solely from the allowlisted `src`, allows ONLY a bounded `{ type: "mse" }` playback
 * handshake from client -> upstream, and closes both sides cleanly on disconnect/error.
 */
function attachMsePlaybackBridge(ws, src) {
  const client = createWsClient(ws);
  let closed = false;
  let handshakeSent = false;
  let pendingHandshake = null;

  const upstream = new WebSocket(`ws://${GO2RTC_HOST}:${GO2RTC_HTTP_PORT}/api/ws?src=${encodeURIComponent(src)}`);
  upstream.binaryType = 'arraybuffer';

  const closeBoth = (code = 1000, reason = '') => {
    if (closed) return;
    closed = true;
    try {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
        upstream.close();
      }
    } catch {}
    if (ws.isOpen) {
      try { ws.close(code, reason); } catch {}
    }
  };

  const stallTimer = setInterval(() => {
    if (!enforceClientBackpressure(client)) {
      closeBoth(1008, 'backpressure');
    }
  }, WS_STALL_CHECK_INTERVAL_MS);

  upstream.onopen = () => {
    if (closed) { closeBoth(); return; }
    if (pendingHandshake && !handshakeSent) {
      handshakeSent = true;
      try { upstream.send(pendingHandshake); } catch { closeBoth(1011, 'upstream send failed'); }
      pendingHandshake = null;
    }
  };

  upstream.onmessage = (ev) => {
    if (closed || !ws.isOpen) return;
    if (!enforceClientBackpressure(client)) {
      closeBoth(1008, 'backpressure');
      return;
    }
    if (typeof ev.data === 'string') {
      // Allow only MSE codec negotiation or a redacted fixed playback error (never forward raw upstream errors)
      let parsed;
      try { parsed = JSON.parse(ev.data); } catch { return; }
      if (parsed && parsed.type === 'mse' && typeof parsed.value === 'string') {
        ws.sendText(JSON.stringify({ type: 'mse', value: parsed.value.slice(0, 256) }));
      } else if (parsed && parsed.type === 'error') {
        ws.sendText(JSON.stringify({ type: 'error', value: 'MSE stream unavailable' }));
      }
      return;
    }
    const buf = Buffer.from(ev.data);
    if (buf.length === 0) return;
    const allowOversizedIfDrained = !client.backpressured && ws.bufferedBytes < WS_RESUME_BYTES;
    const ok = ws.sendBinary(buf, { allowOversizedIfDrained });
    if (!ok) closeBoth(1008, 'backpressure');
  };

  upstream.onerror = () => closeBoth(1011, 'upstream error');
  upstream.onclose = () => closeBoth(1000, 'upstream closed');

  ws.onMessage((data, isBinary) => {
    if (closed) return;
    if (isBinary) {
      closeBoth(1008, 'playback-only');
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch {
      closeBoth(1008, 'invalid json');
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.type !== 'mse' || typeof msg.value !== 'string' || msg.value.length > 512) {
      closeBoth(1008, 'only mse playback allowed');
      return;
    }
    if (handshakeSent || pendingHandshake !== null) {
      closeBoth(1008, 'duplicate mse handshake');
      return;
    }
    // Validate codec list characters strictly
    if (!/^[a-zA-Z0-9.,_\- ]*$/.test(msg.value)) {
      closeBoth(1008, 'invalid mse codecs');
      return;
    }
    const sanitized = JSON.stringify({ type: 'mse', value: msg.value });
    if (upstream.readyState === WebSocket.OPEN) {
      handshakeSent = true;
      try { upstream.send(sanitized); } catch { closeBoth(1011, 'upstream send failed'); }
    } else if (upstream.readyState === WebSocket.CONNECTING) {
      pendingHandshake = sanitized;
    } else {
      closeBoth(1011, 'upstream unavailable');
    }
  });

  ws.onClose(() => {
    clearInterval(stallTimer);
    closeBoth(1000, 'client closed');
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
      const html = fs.readFileSync(indexHtmlPath);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Viewer HTML missing');
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/snapshot.jpg') {
    try {
      const snapRes = await fetch(`${FRIGATE_HTTP}/api/${encodeURIComponent(stateHub.frigateCamera)}/latest.jpg?h=960`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!snapRes.ok) {
        res.writeHead(502, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end('Snapshot unavailable');
        return;
      }
      const buf = Buffer.from(await snapRes.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'no-store',
        'Content-Length': buf.length,
      });
      res.end(buf);
    } catch {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end('Snapshot unavailable');
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    sendJson(res, 200, {
      ok: true,
      camera: 'front_door',
      rawStreams: rawHub.getStatus(),
      state: stateHub.getRedactedStatus(),
      twoWayTalk: {
        supportedByHardware: true,
        protocol: 'onvif-rtsp-backchannel-pcmu-8000',
        enabled: false,
        reason: 'Deferred pending daytime voice test; Frigate keeps #backchannel=0',
      },
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/doorbell/state') {
    sendJson(res, 200, stateHub.getState());
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/doorbell/control') {
    if (shuttingDown) {
      sendJson(res, 503, { ok: false, error: 'Server shutting down' });
      return;
    }
    if (!guardMutationRequest(req, res)) return;
    let callerGone = false;
    req.on('aborted', () => { callerGone = true; });
    res.on('close', () => { if (!res.writableFinished) callerGone = true; });
    try {
      const body = await readJsonBody(req);
      if (shuttingDown) {
        if (!callerGone && !res.writableEnded) {
          sendJson(res, 503, { ok: false, error: 'Server shutting down' });
        }
        return;
      }
      const result = await stateHub.executeControl({
        control: body.control,
        value: body.value,
        confirm: body.confirm === true,
        isCancelled: () => callerGone || shuttingDown,
      });
      if (!callerGone && !res.writableEnded) {
        sendJson(res, result.status || (result.ok ? 200 : 400), result);
      }
    } catch (err) {
      if (!callerGone && !res.writableEnded) {
        const code = err?.message === 'Body too large' ? 413 : 400;
        sendJson(res, code, { ok: false, error: err?.message || 'Bad request' });
      }
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
  res.end('Not Found');
});

// Scoped WebSocket upgrade router:
//  1) /api/raw-ws?stream=main|ext|sub        -> Direct HTTP-FLV raw WebCodecs H.264 + AAC-LC + state/control
//  2) /api/state-ws                          -> Lightweight state/control WS for MSE fallback mode
//  3) /api/ws?src=front_door|front_door_sub  -> Playback-only go2rtc MSE bridge
server.on('upgrade', (req, clientSocket, head) => {
  if (shuttingDown) {
    clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }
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

  if (url.pathname !== '/api/raw-ws' && url.pathname !== '/api/state-ws' && url.pathname !== '/api/ws') {
    clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  if (!originPolicy.isOriginAllowed(req, { requireOrigin: true })) {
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
    const streamKey = url.searchParams.get('stream') || 'main';
    if (!RAW_ALLOWED_STREAMS.has(streamKey)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const ws = upgradeWebSocket(req, clientSocket, head, wsBudgetOpts);
    if (!ws) return;
    activeWsClients.add(ws);

    const client = createWsClient(ws);
    const detachState = attachStateChannel(client);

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
      if (meta.type === 'config' || meta.type === 'audio_config') {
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
        audioCodec: st.audioCodec,
        fps: st.fps,
        avgParseMs: st.avgParseMs,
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
      detachState();
    });
    return;
  }

  if (url.pathname === '/api/state-ws') {
    const ws = upgradeWebSocket(req, clientSocket, head, wsBudgetOpts);
    if (!ws) return;
    activeWsClients.add(ws);
    const client = createWsClient(ws);
    const detachState = attachStateChannel(client);
    const stallTimer = setInterval(() => {
      enforceClientBackpressure(client);
    }, WS_STALL_CHECK_INTERVAL_MS);
    ws.onClose(() => {
      activeWsClients.delete(ws);
      clearInterval(stallTimer);
      detachState();
    });
    return;
  }

  // Playback-only go2rtc MSE bridge (/api/ws?src=front_door|front_door_sub)
  const src = url.searchParams.get('src') || 'front_door';
  if (!GO2RTC_ALLOWED_STREAMS.has(src)) {
    clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const ws = upgradeWebSocket(req, clientSocket, head, {
    ...wsBudgetOpts,
    maxPayloadBytes: 2048,
  });
  if (!ws) return;
  activeWsClients.add(ws);
  ws.onClose(() => activeWsClients.delete(ws));
  attachMsePlaybackBridge(ws, src);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  // Stop accepting new HTTP/WS connections and apply forced-close deadline ONLY to lingering sockets,
  // never cutting off HA credential/control cleanup.
  const closeServer = new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try { server.close(done); } catch { done(); }
    const sockDeadline = setTimeout(() => {
      try { server.closeAllConnections?.(); } catch {}
      done();
    }, 1500);
    sockDeadline.unref();
  });

  for (const ws of activeWsClients) {
    try { ws.close(1001, 'server shutdown'); } catch {}
  }
  activeWsClients.clear();
  rawHub.stopAll();

  await Promise.all([
    closeServer,
    stateHub.shutdown().catch(() => {}),
  ]);
  process.exit(0);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.listen(PORT, BIND_HOST, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    originPolicy.setBoundPort(actualPort);
    console.log(`Front Door viewer listening on http://${BIND_HOST}:${actualPort}`);
  });
}

export { server, rawHub, stateHub, originPolicy };
