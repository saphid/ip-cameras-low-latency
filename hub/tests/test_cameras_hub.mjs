#!/usr/bin/env node
/**
 * Offline Unit/Proxy/WS Security Suite + Optional Live Chrome E2E Verification
 * for Unified Home Cameras Hub (server.mjs + index.html).
 *
 * Usage:
 *   node test_cameras_hub.mjs                          # Offline tests only (zero live I/O)
 *   node test_cameras_hub.mjs --live                   # + Live Chrome E2E over Tailscale HTTPS :10068
 *   node test_cameras_hub.mjs --live --screenshot-dir /path
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHubServer, parseCameraProxyRoute } from '../server.mjs';

const args = new Set(process.argv.slice(2));
const ssIdx = process.argv.indexOf('--screenshot-dir');
const screenshotDir = ssIdx !== -1 ? process.argv[ssIdx + 1] : null;
const PLAYWRIGHT_PATH = (process.env.PLAYWRIGHT_PATH || '').trim();
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome';

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const mod of PLAYWRIGHT_PATH ? [PLAYWRIGHT_PATH, 'playwright'] : ['playwright']) {
    try { return require(mod); } catch {}
  }
  return null;
}

function httpReq({ host = '127.0.0.1', port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: reqPath, headers, timeout: 4000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

function makeWsFrame(opcode, payloadBuf) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  const hdr = Buffer.allocUnsafe(2 + 4);
  hdr[0] = 0x80 | (opcode & 0x0f);
  hdr[1] = 0x80 | len;
  mask.copy(hdr, 2);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([hdr, masked]);
}

function makeServerWsFrame(opcode, payloadBuf) {
  const hdr = Buffer.allocUnsafe(2);
  hdr[0] = 0x80 | (opcode & 0x0f);
  hdr[1] = payloadBuf.length;
  return Buffer.concat([hdr, payloadBuf]);
}

// ==================== 1. OFFLINE UNIT & PROXY SECURITY TESTS ====================
{
  const camMap = new Map([['driveway', { id: 'driveway' }]]);
  assert.equal(parseCameraProxyRoute('/cam/driveway', camMap).redirect, '/cam/driveway/');
  assert.equal(parseCameraProxyRoute('/cam/driveway?q=1', camMap).redirect, '/cam/driveway/?q=1');
  assert.equal(parseCameraProxyRoute('/cam/driveway/api/status?x=1', camMap).upstreamPathWithSearch, '/api/status?x=1');
  assert.equal(parseCameraProxyRoute('/cam/unknown/', camMap).error, 404);
  assert.equal(parseCameraProxyRoute('/cam/driveway/..%2fetc/passwd', camMap).error, 400);
  assert.equal(parseCameraProxyRoute('/cam/driveway/%2e%2e/secret', camMap).error, 400);
  assert.equal(parseCameraProxyRoute('/cam/driveway/%252e%252e/secret', camMap).error, 400, 'R5: double-encoded traversal must be rejected');
  assert.equal(parseCameraProxyRoute('/cam/driveway/foo\\bar', camMap).error, 400);

  // Spin up 1 healthy mock upstream + 1 truncated-status mock upstream + 1 unreachable port
  const mockTrunc = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
    res.write('{"partial":');
    res.socket.destroy(); // Premature disconnect mid-body!
  });
  await new Promise((r) => mockTrunc.listen(0, '127.0.0.1', r));
  const truncPort = mockTrunc.address().port;

  let mockUpstreamWsClosed = false;
  let lastMockPost = null;
  const mockUp1 = http.createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, camera: 'driveway', host: req.headers.host }));
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "frame-ancestors 'none'",
        'X-Frame-Options': 'DENY',
      });
      res.end('<html><body>Mock Driveway</body></html>');
      return;
    }
    if (req.method === 'POST' && req.url === '/api/ptz/stop') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        lastMockPost = {
          host: req.headers.host,
          origin: req.headers.origin,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  mockUp1.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    // Echo first received masked frame payload back as binary frame
    socket.on('data', (buf) => {
      if (buf.length >= 6) {
        const len = buf[1] & 0x7f;
        const mask = buf.subarray(2, 6);
        const data = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) data[i] = buf[6 + i] ^ mask[i & 3];
        socket.write(makeServerWsFrame(0x02, Buffer.concat([Buffer.from('ECHO:'), data])));
      }
    });
    socket.on('end', () => {
      mockUpstreamWsClosed = true;
      socket.destroy();
    });
    socket.on('close', () => {
      mockUpstreamWsClosed = true;
    });
  });

  await new Promise((r) => mockUp1.listen(0, '127.0.0.1', r));
  const up1Port = mockUp1.address().port;

  const { server, originPolicy } = createHubServer({
    port: 0,
    cameras: [
      {
        id: 'driveway',
        name: 'Driveway',
        subtitle: 'Mock C660',
        upstreamHost: '127.0.0.1',
        upstreamPort: up1Port,
        standaloneUrl: `http://127.0.0.1:${up1Port}/`,
        aspect: '16 / 9',
        audioCodec: 'pcmu',
        streams: { balanced: '720p', max: '4k', eco: '720p', fallback: '720p' },
        hasPtz: true,
        hasDoorbell: false,
        allowedWsPaths: new Set(['/api/raw-ws']),
      },
      {
        id: 'trunc-cam',
        name: 'Truncated',
        subtitle: 'Trunc',
        upstreamHost: '127.0.0.1',
        upstreamPort: truncPort,
        standaloneUrl: `http://127.0.0.1:${truncPort}/`,
        aspect: '16 / 9',
        audioCodec: 'pcma',
        streams: { balanced: '2k', max: '2k', eco: 'sd', fallback: 'sd' },
        hasPtz: false,
        hasDoorbell: false,
        allowedWsPaths: new Set(['/api/raw-ws']),
      },
      {
        id: 'offline-cam',
        name: 'Offline',
        subtitle: 'Down',
        upstreamHost: '127.0.0.1',
        upstreamPort: 1, // unreachable
        standaloneUrl: 'http://127.0.0.1:1/',
        aspect: '16 / 9',
        audioCodec: 'pcma',
        streams: { balanced: '2k', max: '2k', eco: 'sd', fallback: 'sd' },
        hasPtz: false,
        hasDoorbell: false,
        allowedWsPaths: new Set(['/api/raw-ws']),
      },
    ],
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hubPort = server.address().port;
  originPolicy.setPort(hubPort);
  const hostHdr = `127.0.0.1:${hubPort}`;
  const originHdr = `http://127.0.0.1:${hubPort}`;

  try {
    // Host & Origin checks
    const badHost = await httpReq({ port: hubPort, reqPath: '/', headers: { Host: 'evil.example:8868' } });
    assert.equal(badHost.status, 403, 'Bad Host must be rejected');

    const rootRes = await httpReq({ port: hubPort, reqPath: '/', headers: { Host: hostHdr } });
    assert.equal(rootRes.status, 200);
    assert.ok(rootRes.body.includes('Home Cameras'));

    // Trailing slash redirect
    const redir = await httpReq({ port: hubPort, reqPath: '/cam/driveway?stream=4k', headers: { Host: hostHdr } });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.location, '/cam/driveway/?stream=4k');

    // Same-origin iframe HTML proxy rewrites frame-ancestors 'none' -> 'self'
    const embedRes = await httpReq({ port: hubPort, reqPath: '/cam/driveway/', headers: { Host: hostHdr } });
    assert.equal(embedRes.status, 200);
    assert.equal(embedRes.headers['content-security-policy'], "frame-ancestors 'self'");
    assert.equal(embedRes.headers['x-frame-options'], 'SAMEORIGIN');

    // Aggregated /api/status succeeds even when 1 upstream is down and 1 disconnects mid-body (R2)
    const stRes = await httpReq({ port: hubPort, reqPath: '/api/status', headers: { Host: hostHdr } });
    assert.equal(stRes.status, 200);
    const stJson = JSON.parse(stRes.body);
    assert.equal(stJson.cameras.driveway.ok, true);
    assert.equal(stJson.cameras['trunc-cam'].ok, false, 'R2: truncated upstream response must resolve as failure without hanging');
    assert.equal(stJson.cameras['offline-cam'].ok, false);

    // POST CSRF guards
    const badOrigPost = await httpReq({
      port: hubPort,
      method: 'POST',
      reqPath: '/cam/driveway/api/ptz/stop',
      headers: { Host: hostHdr, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badOrigPost.status, 403, 'Cross-origin POST must be blocked');

    const badCtPost = await httpReq({
      port: hubPort,
      method: 'POST',
      reqPath: '/cam/driveway/api/ptz/stop',
      headers: { Host: hostHdr, Origin: originHdr, 'Content-Type': 'text/plain; charset=application/json' },
      body: '{}',
    });
    assert.equal(badCtPost.status, 415, 'R4: spoofed Content-Type substring must be rejected 415');

    const bigPost = await httpReq({
      port: hubPort,
      method: 'POST',
      reqPath: '/cam/driveway/api/ptz/stop',
      headers: { Host: hostHdr, Origin: originHdr, 'Content-Type': 'application/json' },
      body: 'x'.repeat(70 * 1024),
    });
    assert.equal(bigPost.status, 413, 'Oversized POST must be rejected 413');

    const okPost = await httpReq({
      port: hubPort,
      method: 'POST',
      reqPath: '/cam/driveway/api/ptz/stop',
      headers: { Host: hostHdr, Origin: originHdr, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: '{"test":1}',
    });
    assert.equal(okPost.status, 200);
    assert.equal(lastMockPost.host, `127.0.0.1:${up1Port}`);
    assert.equal(lastMockPost.origin, `http://127.0.0.1:${up1Port}`);

    // WS upgrade rejects disallowed path & bad origin
    const wsBadPath = await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: hubPort,
        path: '/cam/driveway/api/not-allowed',
        headers: {
          Host: hostHdr,
          Origin: originHdr,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => resolve(res.statusCode));
      req.end();
    });
    assert.equal(wsBadPath, 404, 'Disallowed WS path must be rejected');

    // R4: WS upgrade rejects explicitly cross-site Sec-Fetch-Site
    const wsCrossSite = await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port: hubPort,
        path: '/cam/driveway/api/raw-ws?stream=720p',
        headers: {
          Host: hostHdr,
          Origin: originHdr,
          'Sec-Fetch-Site': 'cross-site',
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => resolve(res.statusCode));
      req.end();
    });
    assert.equal(wsCrossSite, 403, 'R4: cross-site Sec-Fetch-Site WS upgrade must be rejected 403');

    // WS upgrade valid binary tunnel + clean upstream teardown on client close
    const wsEcho = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: hubPort,
        path: '/cam/driveway/api/raw-ws?stream=720p',
        headers: {
          Host: hostHdr,
          Origin: originHdr,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, socket) => {
        socket.write(makeWsFrame(0x02, Buffer.from('PING123')));
        socket.once('data', (chunk) => {
          const payload = chunk.subarray(2).toString('utf8');
          socket.destroy();
          resolve(payload);
        });
      });
      req.on('response', (r) => reject(new Error(`Unexpected HTTP ${r.statusCode}`)));
      req.on('error', reject);
      req.end();
    });
    assert.equal(wsEcho, 'ECHO:PING123');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mockUpstreamWsClosed, true, 'Closing client WS must immediately close upstream WS');
  } finally {
    server.close();
    mockUp1.close();
    mockTrunc.close();
  }
  console.log('PASS offline Home Cameras Hub unit + security + HTTP/WS proxy tests');
}

// ==================== 1b. OFFLINE CHROME LIFECYCLE & SOCKET-COUNT REGRESSION (R1, R2, R3, R6) ====================
{
  const pw = loadPlaywright();
  if (!pw?.chromium) {
    console.log('SKIP offline Chrome lifecycle regression (set PLAYWRIGHT_PATH or install playwright)');
  } else {
  const { chromium } = pw;

  function packVideoConfig(w, h, codecStr, desc = Buffer.from([1, 2, 3, 4])) {
    const cBuf = Buffer.from(codecStr, 'utf8');
    const out = Buffer.allocUnsafe(8 + cBuf.length + desc.length);
    out[0] = 0x01;
    out[1] = 0x01;
    out.writeUInt16BE(w, 2);
    out.writeUInt16BE(h, 4);
    out.writeUInt16BE(cBuf.length, 6);
    cBuf.copy(out, 8);
    desc.copy(out, 8 + cBuf.length);
    return out;
  }

  function packVideoFrame(isKey, ptsUs, payload = Buffer.from([0, 0, 0, 2, 0x65, 0x88])) {
    const out = Buffer.allocUnsafe(18 + payload.length);
    out[0] = 0x02;
    out[1] = isKey ? 1 : 0;
    out.writeBigUInt64BE(BigInt(ptsUs), 2);
    out.writeBigUInt64BE(BigInt(Date.now()), 10);
    payload.copy(out, 18);
    return out;
  }

  function makeLargeServerWsFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    if (len < 126) {
      const hdr = Buffer.allocUnsafe(2);
      hdr[0] = 0x80 | (opcode & 0x0f);
      hdr[1] = len;
      return Buffer.concat([hdr, payloadBuf]);
    }
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x80 | (opcode & 0x0f);
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, payloadBuf]);
  }

  const activeSockets = new Set();
  const presetPosts = [];
  const mockUpstream = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/ptz/presets') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, preset: 'Overview', available: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/ptz/preset') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        presetPosts.push({ origin: req.headers.origin, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, preset: 'Overview' }));
      });
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><canvas width="320" height="180"></canvas></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  mockUpstream.on('upgrade', (req, socket) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const stream = u.searchParams.get('stream') || '';
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    activeSockets.add(socket);
    const cleanup = () => {
      activeSockets.delete(socket);
      clearInterval(iv);
      if (!socket.destroyed) socket.destroy();
    };
    socket.on('data', (buf) => {
      // Honor RFC 6455 Close frame (opcode 0x08) just like raw_ws.mjs
      if (buf.length >= 2 && (buf[0] & 0x0f) === 0x08) {
        try { socket.write(Buffer.from([0x88, 0x00])); } catch {}
        cleanup();
      }
    });
    socket.on('end', cleanup);
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    // For stream=4k send an intentionally unsupported codec to trigger R1 codec fallback!
    const codec = stream === '4k' ? 'unsupported.codec.test' : 'avc1.64001f';
    socket.write(makeLargeServerWsFrame(0x02, packVideoConfig(640, 360, codec)));
    let pts = 1000;
    let seq = 0;
    if (stream !== '4k') {
      socket.write(makeLargeServerWsFrame(0x02, packVideoFrame(true, pts)));
    }
    const iv = setInterval(() => {
      if (socket.destroyed) { clearInterval(iv); return; }
      pts += 40_000;
      seq++;
      if (stream !== '4k') {
        // Send realistic GOP: keyframe every 4th packet, delta frames in between (R4)
        const isKey = seq % 4 === 0;
        socket.write(makeLargeServerWsFrame(0x02, packVideoFrame(isKey, pts)));
      }
    }, 50);
    iv.unref?.();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const upPort = mockUpstream.address().port;

  const { server: mockHub, originPolicy: mockPolicy } = createHubServer({
    port: 0,
    cameras: [
      {
        id: 'front-door', name: 'Front Door', subtitle: 'Mock', upstreamHost: '127.0.0.1', upstreamPort: upPort,
        standaloneUrl: `http://127.0.0.1:${upPort}/`, aspect: '4 / 3', audioCodec: 'aac',
        streams: { balanced: 'ext', max: 'main', eco: 'sub', fallback: 'sub' },
        hasPtz: false, hasDoorbell: true, allowedWsPaths: new Set(['/api/raw-ws']),
      },
      {
        id: 'tapo-c660', name: 'Tapo C660', subtitle: 'Mock', upstreamHost: '127.0.0.1', upstreamPort: upPort,
        standaloneUrl: `http://127.0.0.1:${upPort}/`, aspect: '16 / 9', audioCodec: 'pcmu',
        streams: { balanced: '720p', max: '4k', eco: '720p', fallback: '720p' },
        hasPtz: true, hasDoorbell: false, allowedWsPaths: new Set(['/api/raw-ws']),
      },
      {
        id: 'back-deck', name: 'Back Deck', subtitle: 'Mock', upstreamHost: '127.0.0.1', upstreamPort: upPort,
        standaloneUrl: `http://127.0.0.1:${upPort}/`, aspect: '16 / 9', audioCodec: 'pcma',
        streams: { balanced: '2k', max: '2k', eco: 'sd', fallback: 'sd' },
        hasPtz: true, hasDoorbell: false, allowedWsPaths: new Set(['/api/raw-ws']),
      },
    ],
  });
  await new Promise((r) => mockHub.listen(0, '127.0.0.1', r));
  const mockHubPort = mockHub.address().port;
  mockPolicy.setPort(mockHubPort);

  const browser = await chromium.launch({
    ...(fs.existsSync(CHROME_BIN) ? { executablePath: CHROME_BIN } : {}),
    headless: true,
  });
  try {
    // R3 (Round 2): Deep-linking directly to Individual view (#back-deck) must NEVER open grid sockets!
    const deepPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    let totalWsSeenDuringDeepLink = 0;
    const onUpCheck = () => { totalWsSeenDuringDeepLink++; };
    mockUpstream.on('upgrade', onUpCheck);
    await deepPage.goto(`http://127.0.0.1:${mockHubPort}/#back-deck`, { waitUntil: 'domcontentloaded' });
    await deepPage.waitForTimeout(200);
    mockUpstream.off('upgrade', onUpCheck);
    assert.equal(totalWsSeenDuringDeepLink, 0, 'R3 (R2): Individual deep link must open 0 grid WebSockets');
    await deepPage.close();

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    // Install lightweight deterministic mock VideoDecoder inside page supporting R4 fatal-error & backpressure tests
    await page.addInitScript(() => {
      window.__mockDecInstances = [];
      window.__mockDecodedLog = [];
      window.__forceBackpressureNext = false;
      window.EncodedVideoChunk = class EncodedVideoChunk {
        constructor(init) { this.type = init.type; this.timestamp = init.timestamp; this.data = init.data; }
      };
      window.VideoDecoder = class MockVideoDecoder {
        static async isConfigSupported(cfg) {
          return { supported: cfg.codec !== 'unsupported.codec.test' };
        }
        constructor({ output, error }) {
          this._output = output;
          this._error = error;
          this.state = 'unconfigured';
          this.decodeQueueSize = 0;
          window.__mockDecInstances.push(this);
        }
        configure(cfg) { this._cfg = cfg; this.state = 'configured'; }
        triggerFatalError() {
          this.state = 'closed';
          this._error(new DOMException('Simulated fatal decode error'));
        }
        decode(chunk) {
          if (this.state !== 'configured') throw new Error('not configured');
          window.__mockDecodedLog.push({ type: chunk.type, ts: chunk.timestamp });
          const c = document.createElement('canvas');
          c.width = this._cfg.codedWidth || 640;
          c.height = this._cfg.codedHeight || 360;
          c.displayWidth = c.width;
          c.displayHeight = c.height;
          c.codedWidth = c.width;
          c.codedHeight = c.height;
          c.close = () => {};
          this._output(c);
        }
        close() { this.state = 'closed'; }
      };
    });

    await page.goto(`http://127.0.0.1:${mockHubPort}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const s = window.__camerasHub?.getState();
      return s && ['front-door', 'tapo-c660', 'back-deck'].every(
        (id) => s.tiles[id]?.connFramesDrawn >= 2 && s.tiles[id]?.placeholderHidden === true
      );
    }, null, { timeout: 6000 });
    assert.equal(activeSockets.size, 3, 'R6: exactly 3 upstream sockets open in All view');

    // One-tap preset: only the C660 tile shows it (once the viewer reports the preset), and it POSTs through the proxy
    await page.waitForFunction(() => {
      const b = document.querySelector('.cam-tile[data-cam="tapo-c660"] .btn-preset');
      return b && !b.classList.contains('hidden');
    }, null, { timeout: 3000 });
    const presetVis = await page.evaluate(() => Object.fromEntries(
      ['front-door', 'back-deck'].map((id) => [
        id, !document.querySelector(`.cam-tile[data-cam="${id}"] .btn-preset`).classList.contains('hidden'),
      ])
    ));
    assert.deepEqual(presetVis, { 'front-door': false, 'back-deck': false }, 'preset button only on cameras with presets');
    const actionBoxes = () => page.evaluate(() => {
      const tile = document.querySelector('.cam-tile[data-cam="tapo-c660"]');
      return ['.btn-audio', '.btn-pin', '.btn-snap', '.btn-solo'].map((sel) => {
        const r = tile.querySelector(sel).getBoundingClientRect();
        return [sel, Math.round(r.left), Math.round(r.top)];
      });
    });
    const boxesShown = await actionBoxes();
    await page.evaluate(() => document.querySelector('.cam-tile[data-cam="tapo-c660"] .btn-preset').classList.add('hidden'));
    const boxesHidden = await actionBoxes();
    await page.evaluate(() => document.querySelector('.cam-tile[data-cam="tapo-c660"] .btn-preset').classList.remove('hidden'));
    assert.deepEqual(boxesShown, boxesHidden, 'revealing the preset button must not move the other tile buttons');
    const viewBefore = await page.evaluate(() => window.__camerasHub.getState().view);
    await page.click('.cam-tile[data-cam="tapo-c660"] .btn-preset');
    await page.waitForFunction(() => /at Overview/.test(document.getElementById('follow-toast').textContent), null, { timeout: 3000 });
    assert.equal(presetPosts.length, 1);
    assert.deepEqual(JSON.parse(presetPosts[0].body), { name: 'Overview' });
    assert.equal(presetPosts[0].origin, `http://127.0.0.1:${upPort}`, 'hub proxy rewrites Origin for the viewer guard');
    assert.equal(await page.evaluate(() => window.__camerasHub.getState().view), viewBefore, 'preset tap must not open solo view');
    console.log('PASS hub C660 tile preset button proxies POST /api/ptz/preset {name:"Overview"}');

    // R4 (Round 2): Exercise BOTH R3 recovery paths — fatal VideoDecoder error + backpressure delta drop!
    const recoveryCheck = await page.evaluate(async () => {
      const dec0 = window.__mockDecInstances[window.__mockDecInstances.length - 1];
      const beforeCount = window.__mockDecInstances.length;
      const beforeFrames = window.__camerasHub.getState().tiles['back-deck'].framesDrawn;

      // 1) Inject fatal decoder error -> decoder closes; next decoded frame MUST be a keyframe on a recreated decoder!
      window.__mockDecodedLog.length = 0;
      dec0.triggerFatalError();
      await new Promise((r) => setTimeout(r, 320));
      const afterFatalCount = window.__mockDecInstances.length;
      const afterFatalFrames = window.__camerasHub.getState().tiles['back-deck'].framesDrawn;

      // 2) Inject backpressure (decodeQueueSize = 5) on the newest decoder -> drops delta & skips intervening deltas until keyframe!
      const dec1 = window.__mockDecInstances[window.__mockDecInstances.length - 1];
      window.__mockDecodedLog.length = 0;
      dec1.decodeQueueSize = 5;
      await new Promise((r) => setTimeout(r, 90));
      dec1.decodeQueueSize = 0;
      await new Promise((r) => setTimeout(r, 260));
      const afterBpFrames = window.__camerasHub.getState().tiles['back-deck'].framesDrawn;
      return {
        recreated: afterFatalCount > beforeCount,
        resumedAfterFatal: afterFatalFrames > beforeFrames,
        resumedAfterBp: afterBpFrames > afterFatalFrames,
        decodeErrors: window.__camerasHub.getState().tiles['back-deck'].decodeErrors,
      };
    });
    assert.equal(recoveryCheck.recreated, true, 'R4 (R2): fatal VideoDecoder error must recreate decoder');
    assert.equal(recoveryCheck.resumedAfterFatal, true, 'R4 (R2): drawing must resume on next keyframe after fatal error');
    assert.equal(recoveryCheck.resumedAfterBp, true, 'R4 (R2): drawing must resume on next keyframe after backpressure drop');
    assert.ok(recoveryCheck.decodeErrors >= 1, 'R4 (R2): fatal error recorded');

    // R1: Trigger Max quality -> tapo-c660 requests stream=4k (unsupported) -> falls back to 720p with ZERO leaked sockets!
    await page.click('#btn-q-max');
    await page.waitForFunction(() => {
      const s = window.__camerasHub?.getState();
      return s?.quality === 'max' &&
        s.tiles['tapo-c660']?.streamKey === '720p' &&
        ['front-door', 'tapo-c660', 'back-deck'].every(
          (id) => s.tiles[id]?.connFramesDrawn >= 1 && s.tiles[id]?.placeholderHidden === true
        );
    }, null, { timeout: 6000 });
    await page.waitForTimeout(100);
    assert.equal(activeSockets.size, 3, 'R1/R6: codec fallback must NOT leak an extra upstream WebSocket');

    // R2/R6: Switch to Solo -> 0 grid sockets open; return to All -> fresh frames AND hidden placeholders!
    await page.click('#tab-back-deck');
    await page.waitForTimeout(150);
    assert.equal(activeSockets.size, 0, 'R6: solo mode must close all 3 grid upstream sockets');

    await page.click('#btn-back-all');
    await page.waitForFunction(() => {
      const s = window.__camerasHub?.getState();
      return s?.view === 'all' && ['front-door', 'tapo-c660', 'back-deck'].every(
        (id) => s.tiles[id]?.connFramesDrawn >= 1 && s.tiles[id]?.placeholderHidden === true
      );
    }, null, { timeout: 6000 });
    assert.equal(activeSockets.size, 3, 'R2/R6: return to All resumes 3 sockets with fresh frames & hidden placeholders');

    // R6: Simulate visibilitychange hidden -> 0 upstream sockets!
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(150);
    assert.equal(activeSockets.size, 0, 'R6: hiding tab must close all upstream sockets');

    // Resume visible -> 3 sockets, then fire pagehide -> 0 sockets!
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => {
      const s = window.__camerasHub?.getState();
      return ['front-door', 'tapo-c660', 'back-deck'].every((id) => s?.tiles[id]?.connFramesDrawn >= 1 && s?.tiles[id]?.placeholderHidden === true);
    }, null, { timeout: 6000 });
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await page.waitForTimeout(150);
    assert.equal(activeSockets.size, 0, 'R6: pagehide must close all upstream sockets');
  } finally {
    await browser.close();
    for (const s of activeSockets) s.destroy();
    mockHub.close();
    mockUpstream.close();
  }
  console.log('PASS offline Chrome lifecycle + R1/R2/R3/R6 socket-count regressions');
  }
}

// ==================== 2. OPTIONAL LIVE CHROME E2E ====================
if (args.has('--live')) {
  const pw = loadPlaywright();
  if (!pw?.chromium) {
    throw new Error('Playwright required for --live mode (install playwright or set PLAYWRIGHT_PATH)');
  }
  const { chromium } = pw;
  const url = process.env.LIVE_URL || 'http://127.0.0.1:8868/';

  const browser = await chromium.launch({
    ...(fs.existsSync(CHROME_BIN) ? { executablePath: CHROME_BIN } : {}),
    headless: true,
    args: ['--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });

  // Wait until ALL 3 live tiles decode & draw real video frames!
  await page.waitForFunction(
    () => {
      const s = window.__camerasHub?.getState();
      if (!s || s.view !== 'all') return false;
      return ['front-door', 'tapo-c660', 'back-deck'].every(
        (id) => s.tiles[id]?.framesDrawn >= 5 && s.tiles[id]?.width > 0
      );
    },
    null,
    { timeout: 18_000 }
  );

  const gridState = await page.evaluate(() => window.__camerasHub.getState());
  for (const id of ['front-door', 'tapo-c660', 'back-deck']) {
    assert.ok(gridState.tiles[id].framesDrawn >= 5, `${id} should draw live frames in All view`);
    assert.equal(gridState.tiles[id].decodeErrors, 0, `${id} should have 0 decode errors`);
  }

  let gridShot = null;
  let soloShot = null;
  if (screenshotDir) {
    fs.mkdirSync(screenshotDir, { recursive: true });
    gridShot = path.join(screenshotDir, 'cameras-hub-all.png');
    await page.screenshot({ path: gridShot });
  }

  // Test Individual view for each camera: verify Grid WS stop AND same-origin iframe renders!
  const soloChecks = {};
  for (const id of ['back-deck', 'front-door', 'tapo-c660']) {
    await page.click(`#tab-${id}`);
    await page.waitForFunction(
      (targetId) => {
        const s = window.__camerasHub?.getState();
        return s?.view === targetId && s?.soloIframeSrc === `./cam/${targetId}/`;
      },
      id,
      { timeout: 6000 }
    );
    const s = await page.evaluate(() => window.__camerasHub.getState());
    for (const tid of ['front-door', 'tapo-c660', 'back-deck']) {
      assert.equal(s.tiles[tid].active, false, `Grid tile ${tid} must stop when in solo ${id}`);
      assert.equal(s.tiles[tid].wsOpen, false, `Grid WS ${tid} must close when in solo ${id}`);
    }
    const frame = page.frameLocator('iframe.solo-frame');
    await frame.locator('canvas').first().waitFor({ state: 'visible', timeout: 10_000 });
    // Give iframe a moment to decode first live frame
    await page.waitForTimeout(1800);
    soloChecks[id] = { iframeLoaded: true, src: s.soloIframeSrc };
    if (screenshotDir && id === 'back-deck') {
      soloShot = path.join(screenshotDir, 'cameras-hub-solo-back-deck.png');
      await page.screenshot({ path: soloShot });
    }
  }

  // Return to All view and verify iframe destroyed, fresh frames drawn, AND placeholders hidden!
  await page.click('#btn-back-all');
  await page.waitForFunction(
    () => {
      const s = window.__camerasHub?.getState();
      if (!s || s.view !== 'all' || s.soloIframeSrc !== null) return false;
      return ['front-door', 'tapo-c660', 'back-deck'].every(
        (id) => s.tiles[id]?.wsOpen === true && s.tiles[id]?.connFramesDrawn >= 2 && s.tiles[id]?.placeholderHidden === true
      );
    },
    null,
    { timeout: 15_000 }
  );

  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);
  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join('; ')}`);

  await browser.close();
  console.log('=== LIVE HOME CAMERAS HUB E2E OVER TAILSCALE HTTPS ===');
  console.log(
    JSON.stringify(
      {
        url,
        gridTiles: gridState.tiles,
        soloChecks,
        consoleErrors: consoleErrors.length,
        pageErrors: pageErrors.length,
        gridShot,
        soloShot,
      },
      null,
      2
    )
  );
}
