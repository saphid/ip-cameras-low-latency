#!/usr/bin/env node
/**
 * Unified Home Cameras Hub — All-at-Once Live Wall + Full Native Individual Views
 *
 * - Serves a single private page (127.0.0.1:8868 -> Tailscale HTTPS :10068) showing all
 *   3 house cameras (Driveway C660, Front Door Reolink PoE, Back Deck C210) both
 *   simultaneously via zero-buffer WebCodecs AND individually with full native controls.
 * - Zero duplicate camera connections: proxies strictly to the existing loopback viewer
 *   services on 127.0.0.1:8865, :8866, and :8867, inheriting their multiplexing & idle teardown.
 * - Strict loopback bind, Host/Origin/Sec-Fetch-Site/JSON CSRF guards, strict camera &
 *   WebSocket path allowlists, zero credential/token/MAC exposure.
 */

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIND_HOST = '127.0.0.1';
const PORT = parseInt(process.env.PORT || '8868', 10);

const MAX_PROXY_BODY_BYTES = 64 * 1024;
const UPSTREAM_HTTP_TIMEOUT_MS = 12_000;
const STATUS_FETCH_TIMEOUT_MS = 2_500;
const UPSTREAM_WS_CONNECT_TIMEOUT_MS = 5_000;

const DEFAULT_ALLOWED_ORIGINS = [];

/**
 * Extra origins allowed to frame the camera pages under /cam/ (for example a wall screen
 * served from another origin). Only plain http(s) origins are accepted, so a value cannot
 * inject other CSP directives; anything else is reported as rejected. The hub page itself
 * always stays `frame-ancestors 'self'`.
 */
export function parseFrameAncestors(raw = process.env.FRAME_ANCESTORS) {
  const accepted = [];
  const rejected = [];
  for (const origin of String(raw || '').split(/[\s,]+/).filter(Boolean)) {
    (/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) ? accepted : rejected).push(origin);
  }
  return { accepted, rejected };
}

export function frameAncestorsCsp(extraOrigins = []) {
  return ["frame-ancestors 'self'", ...extraOrigins].join(' ');
}

function loadCamerasFromEnv() {
  const raw = (process.env.CAMERAS_JSON || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {}
  }
  return [
    Object.freeze({
      id: 'front-door',
      name: 'Front Door',
      subtitle: 'Reolink PoE · 5MP',
      upstreamHost: '127.0.0.1',
      upstreamPort: parseInt(process.env.FRONT_DOOR_PORT || '8866', 10),
      standaloneUrl: (process.env.FRONT_DOOR_PUBLIC_URL || './cam/front-door/').trim(),
      aspect: '4 / 3',
      audioCodec: 'aac',
      streams: Object.freeze({ balanced: 'ext', max: 'main', eco: 'sub', fallback: 'sub' }),
      hasPtz: false,
      hasDoorbell: true,
      allowedWsPaths: new Set(['/api/raw-ws', '/api/state-ws', '/api/ws']),
    }),
    Object.freeze({
      id: 'tapo-c660',
      name: 'Tapo C660',
      subtitle: 'Tapo C660 · 4K PTZ',
      upstreamHost: '127.0.0.1',
      upstreamPort: parseInt(process.env.TAPO_C660_PORT || '8865', 10),
      standaloneUrl: (process.env.TAPO_C660_PUBLIC_URL || './cam/tapo-c660/').trim(),
      aspect: '16 / 9',
      audioCodec: 'pcmu',
      streams: Object.freeze({ balanced: '720p', max: '4k', eco: '720p', fallback: '720p' }),
      hasPtz: true,
      hasDoorbell: false,
      allowedWsPaths: new Set(['/api/raw-ws', '/api/ptz-ws', '/api/ws']),
    }),
    Object.freeze({
      id: 'back-deck',
      name: 'Tapo C210',
      subtitle: 'Tapo C210 · 2K PTZ',
      upstreamHost: '127.0.0.1',
      upstreamPort: parseInt(process.env.TAPO_C210_PORT || process.env.BACK_DECK_PORT || '8867', 10),
      standaloneUrl: (process.env.TAPO_C210_PUBLIC_URL || './cam/back-deck/').trim(),
      aspect: '16 / 9',
      audioCodec: 'pcma',
      streams: Object.freeze({ balanced: '2k', max: '2k', eco: 'sd', fallback: 'sd' }),
      hasPtz: true,
      hasDoorbell: false,
      allowedWsPaths: new Set(['/api/raw-ws', '/api/ptz-ws', '/api/ws']),
    }),
  ];
}

export const DEFAULT_CAMERAS = Object.freeze(loadCamerasFromEnv());

/**
 * Cross-camera person follow configuration.
 *  FOLLOW_CAMERAS = comma list of camera ids that take part (default: every camera)
 *  FOLLOW_LINKS   = comma list of walk-through pairs, e.g. `back-deck:tapo-c660`
 *  CAMERA_NAMES   = JSON object of display-name overrides, e.g. {"back-deck":"Garden"}
 */
export function parseFollowConfig({
  followCameras = process.env.FOLLOW_CAMERAS,
  followLinks = process.env.FOLLOW_LINKS,
} = {}) {
  const ids = String(followCameras || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(s));
  const links = [];
  for (const pair of String(followLinks || '').split(',')) {
    const [a, b] = pair.split(':').map((s) => (s || '').trim());
    if (a && b && a !== b && /^[a-z0-9_-]+$/i.test(a) && /^[a-z0-9_-]+$/i.test(b)) links.push([a, b]);
  }
  return { cameras: ids.length > 0 ? ids : null, links };
}

export function parseCameraNames(raw = process.env.CAMERA_NAMES) {
  const out = {};
  if (!raw || !String(raw).trim()) return out;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim() && v.length <= 64) out[k] = v.trim();
      }
    }
  } catch {}
  return out;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<rect width="64" height="64" rx="14" fill="#0b1018"/>
<rect x="8" y="10" width="22" height="19" rx="4" fill="#1d283a" stroke="#38bdf8" stroke-width="2.5"/>
<rect x="34" y="10" width="22" height="19" rx="4" fill="#1d283a" stroke="#22c55e" stroke-width="2.5"/>
<rect x="8" y="35" width="48" height="19" rx="4" fill="#1d283a" stroke="#f59e0b" stroke-width="2.5"/>
<circle cx="15" cy="17" r="2.5" fill="#22c55e"/>
<circle cx="41" cy="17" r="2.5" fill="#22c55e"/>
<circle cx="15" cy="42" r="2.5" fill="#22c55e"/>
</svg>`;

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
  envAllowedOrigins = process.env.ALLOWED_ORIGINS,
  defaultPublicOrigins = DEFAULT_ALLOWED_ORIGINS,
  port = PORT,
} = {}) {
  const publicOrigins = [];
  const rawList =
    typeof envAllowedOrigins === 'string' && envAllowedOrigins.trim()
      ? envAllowedOrigins.split(',')
      : defaultPublicOrigins;
  for (const raw of rawList) {
    const norm = normalizeOrigin(raw);
    if (norm) publicOrigins.push(norm);
  }

  const allowedOrigins = new Set();
  const allowedHosts = new Set();

  function rebuild(boundPort) {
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
      try {
        allowedHosts.add(new URL(o).host.toLowerCase());
      } catch {}
    }
  }

  rebuild(port);

  return {
    allowedOrigins,
    allowedHosts,
    setPort(boundPort) {
      rebuild(boundPort);
    },
    isHostAllowed(req) {
      const rawHost = String(req?.headers?.host || '').trim().toLowerCase();
      return Boolean(rawHost && allowedHosts.has(rawHost));
    },
    isOriginAllowed(req, { requireOrigin = true } = {}) {
      const rawHost = String(req?.headers?.host || '').trim().toLowerCase();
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

/**
 * Parse `/cam/:id/...` safely. Rejects path traversal (`..`), null bytes, backslashes,
 * and double-encoded traversal segments.
 */
export function parseCameraProxyRoute(rawUrl, cameraMap) {
  const raw = String(rawUrl || '/');
  const qIdx = raw.indexOf('?');
  const rawPath = qIdx === -1 ? raw : raw.slice(0, qIdx);
  const rawSearch = qIdx === -1 ? '' : raw.slice(qIdx);

  if (!rawPath.startsWith('/cam/')) return null;

  // Reject raw backslashes or null bytes before decoding
  if (raw.includes('\0') || raw.includes('\\')) {
    return { error: 400, reason: 'Invalid characters in path' };
  }

  const rawSegments = rawPath.slice('/cam/'.length).split('/');
  const camId = rawSegments[0];
  if (!camId || !cameraMap.has(camId)) {
    return { error: 404, reason: 'Unknown camera' };
  }

  // Exact `/cam/:id` without trailing slash -> redirect to `/cam/:id/` so relative URLs work
  if (rawSegments.length === 1) {
    return { redirect: `/cam/${camId}/${rawSearch}`, camera: cameraMap.get(camId) };
  }

  const subSegments = rawSegments.slice(1);
  for (const seg of subSegments) {
    let dec = seg;
    try {
      dec = decodeURIComponent(seg);
    } catch {
      return { error: 400, reason: 'Invalid segment encoding' };
    }
    if (
      dec === '..' ||
      dec === '.' ||
      dec.includes('/') ||
      dec.includes('\\') ||
      dec.includes('\0') ||
      dec.includes('%')
    ) {
      return { error: 400, reason: 'Path traversal rejected' };
    }
  }

  const upstreamPathname = '/' + subSegments.join('/');
  return {
    camera: cameraMap.get(camId),
    upstreamPathname,
    upstreamPathWithSearch: `${upstreamPathname}${rawSearch}`,
  };
}

function sendJson(res, status, obj) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBoundedBody(req, maxBytes = MAX_PROXY_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Body too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function fetchUpstreamStatus(cam) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        host: cam.upstreamHost,
        port: cam.upstreamPort,
        path: '/api/status',
        method: 'GET',
        headers: {
          Host: `${cam.upstreamHost}:${cam.upstreamPort}`,
          Accept: 'application/json',
        },
        timeout: STATUS_FETCH_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total <= 256 * 1024) chunks.push(c);
        });
        res.on('error', () => done({ ok: false, status: 502, error: 'Upstream response error' }));
        res.on('close', () => {
          if (!res.complete) done({ ok: false, status: 502, error: 'Upstream response truncated' });
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            done({ ok: false, status: res.statusCode || 0, error: `Upstream HTTP ${res.statusCode}` });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            done({ ok: true, status: 200, data: parsed });
          } catch {
            done({ ok: false, status: 502, error: 'Invalid JSON from upstream' });
          }
        });
      }
    );
    req.on('error', () => done({ ok: false, status: 503, error: 'Upstream unavailable' }));
    req.on('timeout', () => {
      req.destroy();
      done({ ok: false, status: 504, error: 'Upstream status timeout' });
    });
    req.end();
  });
}

export function createHubServer({
  cameras = DEFAULT_CAMERAS,
  envAllowedOrigins = process.env.ALLOWED_ORIGINS,
  defaultPublicOrigins = DEFAULT_ALLOWED_ORIGINS,
  port = PORT,
  indexHtmlPath = path.join(__dirname, 'index.html'),
  frameAncestors = parseFrameAncestors(),
  followEnginePath = path.join(__dirname, 'follow_engine.mjs'),
  follow = parseFollowConfig(),
  cameraNames = parseCameraNames(),
} = {}) {
  if (frameAncestors.rejected.length) {
    console.warn(`[cameras-hub] FRAME_ANCESTORS ignored invalid entries: ${frameAncestors.rejected.join(' ')}`);
  }
  const cameraFrameCsp = frameAncestorsCsp(frameAncestors.accepted);
  const cameraList = cameras.map((c) => ({
    ...c,
    name: cameraNames[c.id] || c.name,
    allowedWsPaths: c.allowedWsPaths instanceof Set ? c.allowedWsPaths : new Set(c.allowedWsPaths || []),
  }));
  const knownFollowIds = (follow?.cameras || []).filter((id) => cameraList.some((c) => c.id === id));
  // Unset, or only unknown/misspelled ids -> every camera can be followed (matches the client's fallback)
  const followIds = new Set(knownFollowIds.length ? knownFollowIds : cameraList.filter((c) => c.follow !== false).map((c) => c.id));
  const followLinks = (follow?.links || []).filter(([a, b]) => followIds.has(a) && followIds.has(b));
  const cameraMap = new Map(cameraList.map((c) => [c.id, c]));

  const originPolicy = createOriginPolicy({
    envAllowedOrigins,
    defaultPublicOrigins,
    port,
  });

  function isFetchSiteAllowed(req) {
    const sfs = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    return !sfs || sfs === 'same-origin' || sfs === 'none';
  }

  function guardMutation(req, res) {
    if (!originPolicy.isOriginAllowed(req, { requireOrigin: true })) {
      sendJson(res, 403, { ok: false, error: 'Forbidden origin' });
      return false;
    }
    if (!isFetchSiteAllowed(req)) {
      sendJson(res, 403, { ok: false, error: 'Cross-site request blocked' });
      return false;
    }
    const mediaType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return false;
    }
    return true;
  }

  function publicCameraCatalog() {
    return cameraList.map((c) => ({
      id: c.id,
      name: c.name,
      subtitle: c.subtitle,
      aspect: c.aspect,
      audioCodec: c.audioCodec,
      streams: c.streams,
      hasPtz: Boolean(c.hasPtz),
      hasDoorbell: Boolean(c.hasDoorbell),
      embedUrl: `./cam/${c.id}/`,
      snapshotUrl: `./cam/${c.id}/snapshot.jpg`,
      standaloneUrl: c.standaloneUrl,
      follow: followIds.has(c.id),
    }));
  }

  const server = http.createServer(async (req, res) => {
    if (!originPolicy.isHostAllowed(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host' });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed URL' });
      return;
    }

    // 1. Unified Hub page
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      try {
        const html = await fs.promises.readFile(indexHtmlPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "frame-ancestors 'self'",
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'same-origin',
          'Content-Length': html.length,
        });
        res.end(html);
      } catch {
        sendJson(res, 500, { ok: false, error: 'Failed to load viewer page' });
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      const buf = Buffer.from(FAVICON_SVG, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'public, max-age=3600',
        'Content-Length': buf.length,
      });
      res.end(buf);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/follow_engine.mjs') {
      try {
        const js = await fs.promises.readFile(followEnginePath);
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': js.length,
        });
        res.end(js);
      } catch {
        sendJson(res, 500, { ok: false, error: 'Failed to load follow engine' });
      }
      return;
    }

    // 2. Camera catalog & aggregated status
    if (req.method === 'GET' && url.pathname === '/api/cameras') {
      sendJson(res, 200, {
        ok: true,
        cameras: publicCameraCatalog(),
        follow: { cameras: [...followIds], links: followLinks },
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const results = await Promise.all(
        cameraList.map(async (c) => [c.id, await fetchUpstreamStatus(c)])
      );
      const camerasStatus = Object.fromEntries(results);
      sendJson(res, 200, {
        ok: true,
        hub: 'home-cameras-hub',
        ts: Date.now(),
        cameras: camerasStatus,
      });
      return;
    }

    // 3. Same-origin reverse proxy for individual cameras: /cam/:id/*
    const route = parseCameraProxyRoute(req.url || '/', cameraMap);
    if (route) {
      if (route.error) {
        sendJson(res, route.error, { ok: false, error: route.reason });
        return;
      }
      if (route.redirect) {
        res.writeHead(302, {
          Location: route.redirect,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      const method = String(req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }

      let bodyBuf = null;
      if (method === 'POST') {
        if (!guardMutation(req, res)) return;
        try {
          bodyBuf = await readBoundedBody(req, MAX_PROXY_BODY_BYTES);
        } catch (err) {
          sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
          return;
        }
      }

      const cam = route.camera;
      const upstreamOrigin = `http://${cam.upstreamHost}:${cam.upstreamPort}`;
      const fwdHeaders = {
        Host: `${cam.upstreamHost}:${cam.upstreamPort}`,
        Origin: upstreamOrigin,
        'Sec-Fetch-Site': 'same-origin',
      };
      for (const h of ['accept', 'accept-language', 'content-type', 'cache-control', 'if-none-match', 'if-modified-since']) {
        if (req.headers[h]) fwdHeaders[h] = req.headers[h];
      }
      if (bodyBuf !== null) {
        fwdHeaders['Content-Length'] = String(bodyBuf.length);
      }

      const upReq = http.request(
        {
          host: cam.upstreamHost,
          port: cam.upstreamPort,
          path: route.upstreamPathWithSearch,
          method,
          headers: fwdHeaders,
          timeout: UPSTREAM_HTTP_TIMEOUT_MS,
        },
        (upRes) => {
          const respHeaders = {};
          for (const [k, v] of Object.entries(upRes.headers)) {
            const lk = k.toLowerCase();
            if (HOP_BY_HOP_HEADERS.has(lk)) continue;
            if (lk === 'x-frame-options' || lk === 'content-security-policy') continue;
            respHeaders[k] = v;
          }
          const ct = String(upRes.headers['content-type'] || '').toLowerCase();
          if (ct.includes('text/html')) {
            respHeaders['Content-Security-Policy'] = cameraFrameCsp;
            // X-Frame-Options cannot list origins; only send it when no other framer is allowed.
            if (!frameAncestors.accepted.length) respHeaders['X-Frame-Options'] = 'SAMEORIGIN';
          }
          respHeaders['X-Content-Type-Options'] = 'nosniff';
          if (!res.headersSent) {
            res.writeHead(upRes.statusCode || 502, respHeaders);
          }
          upRes.pipe(res);
          upRes.on('error', () => {
            if (!res.writableEnded) res.destroy();
          });
        }
      );

      upReq.on('timeout', () => {
        upReq.destroy();
        if (!res.headersSent) sendJson(res, 504, { ok: false, error: 'Upstream timeout' });
      });
      upReq.on('error', () => {
        if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'Camera viewer unavailable' });
      });
      res.on('close', () => {
        if (!upReq.destroyed) upReq.destroy();
      });

      if (bodyBuf !== null && bodyBuf.length > 0) {
        upReq.end(bodyBuf);
      } else {
        upReq.end();
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  // Zero-copy raw WebSocket tunnel: /cam/:id/<allowed-ws-path> -> 127.0.0.1:<port>/<ws-path>
  server.on('upgrade', (req, clientSocket, head) => {
    const rejectWs = (code, msg) => {
      try {
        clientSocket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      } catch {}
      clientSocket.destroy();
    };

    if (!originPolicy.isHostAllowed(req)) {
      rejectWs(403, 'Forbidden');
      return;
    }
    if (!originPolicy.isOriginAllowed(req, { requireOrigin: true }) || !isFetchSiteAllowed(req)) {
      rejectWs(403, 'Forbidden');
      return;
    }

    const route = parseCameraProxyRoute(req.url || '/', cameraMap);
    if (!route || route.error || route.redirect) {
      rejectWs(route?.error || 404, 'Not Found');
      return;
    }

    const cam = route.camera;
    if (!cam.allowedWsPaths.has(route.upstreamPathname)) {
      rejectWs(404, 'Not Found');
      return;
    }

    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    const wsVer = String(req.headers['sec-websocket-version'] || '13').trim();
    if (!wsKey || wsVer !== '13') {
      rejectWs(400, 'Bad Request');
      return;
    }

    let cleaned = false;
    let connectTimer = null;
    const upstreamSocket = net.connect(cam.upstreamPort, cam.upstreamHost);

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };

    connectTimer = setTimeout(() => {
      rejectWs(504, 'Gateway Timeout');
      cleanup();
    }, UPSTREAM_WS_CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();

    upstreamSocket.setNoDelay(true);
    clientSocket.setNoDelay(true);

    upstreamSocket.on('connect', () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      const lines = [
        `GET ${route.upstreamPathWithSearch} HTTP/1.1`,
        `Host: ${cam.upstreamHost}:${cam.upstreamPort}`,
        `Origin: http://${cam.upstreamHost}:${cam.upstreamPort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        `Sec-WebSocket-Version: ${wsVer}`,
      ];
      if (req.headers['sec-websocket-protocol']) {
        const proto = String(req.headers['sec-websocket-protocol']).replace(/[\r\n]/g, '');
        if (proto) lines.push(`Sec-WebSocket-Protocol: ${proto}`);
      }
      lines.push('', '');
      upstreamSocket.write(lines.join('\r\n'));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }

      // Bidirectional zero-copy pipe with immediate teardown on either side closing
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });

    upstreamSocket.on('error', () => {
      if (!cleaned && !clientSocket.destroyed) {
        rejectWs(502, 'Bad Gateway');
      }
      cleanup();
    });
    upstreamSocket.on('end', cleanup);
    upstreamSocket.on('close', cleanup);
    clientSocket.on('error', cleanup);
    clientSocket.on('end', cleanup);
    clientSocket.on('close', cleanup);
  });

  return { server, originPolicy, cameraList };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { server, originPolicy } = createHubServer({ port: PORT });
  server.listen(PORT, BIND_HOST, () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') originPolicy.setPort(addr.port);
    console.log(`Home Cameras Hub listening on http://${BIND_HOST}:${PORT}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
