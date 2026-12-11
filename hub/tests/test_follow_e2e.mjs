#!/usr/bin/env node
/**
 * Offline tests for cross-camera person follow in the Multi-Camera Hub.
 *
 *  1. Server: follow config / camera-name parsing, /api/cameras follow block, /follow_engine.mjs route.
 *  2. Headless Chrome (optional, needs Playwright): mock cameras stream synthetic frames that contain colored
 *     "people" plus Frigate-style tracker messages. A runner is tapped on the Garden tile, walks off the right
 *     edge, and re-appears on the C660 next to a differently dressed visitor — the hub must auto-switch to the C660
 *     and keep following the runner (not the visitor). Zero LAN I/O.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createHubServer, parseFollowConfig, parseCameraNames } from '../server.mjs';

const PLAYWRIGHT_PATH = (process.env.PLAYWRIGHT_PATH || '').trim();
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome';

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  for (const mod of PLAYWRIGHT_PATH ? [PLAYWRIGHT_PATH, 'playwright'] : ['playwright']) {
    try { return require(mod); } catch {}
  }
  return null;
}

function getJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: reqPath, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

function cams(upPort) {
  const base = { upstreamHost: '127.0.0.1', upstreamPort: upPort, standaloneUrl: `http://127.0.0.1:${upPort}/`, allowedWsPaths: new Set(['/api/raw-ws']) };
  return [
    { ...base, id: 'front-door', name: 'Front Door', subtitle: 'Mock', aspect: '4 / 3', audioCodec: 'aac', streams: { balanced: 'ext', max: 'main', eco: 'sub', fallback: 'sub' }, hasPtz: false, hasDoorbell: true },
    { ...base, id: 'tapo-c660', name: 'Tapo C660', subtitle: 'Mock', aspect: '16 / 9', audioCodec: 'pcmu', streams: { balanced: '720p', max: '4k', eco: '720p', fallback: '720p' }, hasPtz: true, hasDoorbell: false },
    { ...base, id: 'back-deck', name: 'Tapo C210', subtitle: 'Mock', aspect: '16 / 9', audioCodec: 'pcma', streams: { balanced: '2k', max: '2k', eco: 'sd', fallback: 'sd' }, hasPtz: true, hasDoorbell: false },
  ];
}

// ==================== 1. Server config + routes ====================
{
  assert.deepEqual(parseFollowConfig({ followCameras: 'back-deck, tapo-c660 ,bad id!', followLinks: 'back-deck:tapo-c660,x:x,nope' }), {
    cameras: ['back-deck', 'tapo-c660'],
    links: [['back-deck', 'tapo-c660']],
  });
  assert.deepEqual(parseFollowConfig({ followCameras: '', followLinks: '' }), { cameras: null, links: [] });
  assert.deepEqual(parseCameraNames('{"back-deck":"Garden","x":5,"y":""}'), { 'back-deck': 'Garden' });
  assert.deepEqual(parseCameraNames('not json'), {});

  const { server, originPolicy } = createHubServer({
    port: 0,
    cameras: cams(1),
    follow: { cameras: ['back-deck', 'tapo-c660', 'ghost'], links: [['back-deck', 'tapo-c660'], ['back-deck', 'front-door']] },
    cameraNames: { 'back-deck': 'Garden' },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  originPolicy.setPort(port);
  try {
    const cat = await getJson(port, '/api/cameras');
    const body = JSON.parse(cat.body);
    assert.equal(body.cameras.find((c) => c.id === 'back-deck').name, 'Garden');
    assert.equal(body.cameras.find((c) => c.id === 'back-deck').follow, true);
    assert.equal(body.cameras.find((c) => c.id === 'front-door').follow, false);
    assert.deepEqual(body.follow, { cameras: ['back-deck', 'tapo-c660'], links: [['back-deck', 'tapo-c660']] }, 'unknown cameras and links outside the group are dropped');

    const js = await getJson(port, '/follow_engine.mjs');
    assert.equal(js.status, 200);
    assert.match(js.headers['content-type'], /^text\/javascript/);
    assert.equal(js.headers['x-content-type-options'], 'nosniff');
    assert.match(js.body, /export class CrossCameraFollower/);

    // Default (no FOLLOW_CAMERAS): every camera takes part
    const { server: s2, originPolicy: p2 } = createHubServer({ port: 0, cameras: cams(1), follow: { cameras: null, links: [] }, cameraNames: {} });
    await new Promise((r) => s2.listen(0, '127.0.0.1', r));
    p2.setPort(s2.address().port);
    const cat2 = JSON.parse((await getJson(s2.address().port, '/api/cameras')).body);
    assert.deepEqual(cat2.follow.cameras, ['front-door', 'tapo-c660', 'back-deck']);
    s2.close();

    // Only unknown/misspelled ids: fall back to every camera instead of an empty (dead) follow group
    const { server: s3, originPolicy: p3 } = createHubServer({ port: 0, cameras: cams(1), follow: { cameras: ['back_deck'], links: [] }, cameraNames: {} });
    await new Promise((r) => s3.listen(0, '127.0.0.1', r));
    p3.setPort(s3.address().port);
    const cat3 = JSON.parse((await getJson(s3.address().port, '/api/cameras')).body);
    assert.deepEqual(cat3.follow.cameras, ['front-door', 'tapo-c660', 'back-deck']);
    s3.close();
  } finally {
    server.close();
  }
  console.log('PASS follow config parsing, /api/cameras follow block + names, /follow_engine.mjs route');
}

// ==================== 2. Headless Chrome cross-camera follow ====================
const pw = loadPlaywright();
if (!pw?.chromium) {
  console.log('SKIP offline Chrome follow E2E (set PLAYWRIGHT_PATH or install playwright)');
  process.exit(0);
}

function wsFrame(opcode, payload) {
  const len = payload.length;
  let hdr;
  if (len < 126) {
    hdr = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    hdr = Buffer.allocUnsafe(4);
    hdr[0] = 0x80 | opcode;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
  } else {
    throw new Error('frame too large for test');
  }
  return Buffer.concat([hdr, payload]);
}

function packVideoConfig(w, h, codec, desc) {
  const c = Buffer.from(codec, 'utf8');
  const out = Buffer.allocUnsafe(8 + c.length + desc.length);
  out[0] = 0x01;
  out[1] = 0x01;
  out.writeUInt16BE(w, 2);
  out.writeUInt16BE(h, 4);
  out.writeUInt16BE(c.length, 6);
  c.copy(out, 8);
  desc.copy(out, 8 + c.length);
  return out;
}

function packVideoFrame(isKey, ptsUs) {
  const payload = Buffer.from([0, 0, 0, 2, 0x65, 0x88]);
  const out = Buffer.allocUnsafe(18 + payload.length);
  out[0] = 0x02;
  out[1] = isKey ? 1 : 0;
  out.writeBigUInt64BE(BigInt(ptsUs), 2);
  out.writeBigUInt64BE(BigInt(Date.now()), 10);
  payload.copy(out, 18);
  return out;
}

const sockets = new Map(); // stream -> Set(socket)
const trackerObjects = { ext: [], '720p': [], '2k': [] };

const mockUpstream = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{"ok":true}');
});
mockUpstream.on('upgrade', (req, socket) => {
  const stream = new URL(req.url || '/', 'http://x').searchParams.get('stream') || '';
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  if (!sockets.has(stream)) sockets.set(stream, new Set());
  sockets.get(stream).add(socket);
  let pts = 1000;
  let seq = 0;
  // The stream name rides in the decoder description so the in-page mock decoder knows which scene to paint.
  socket.write(wsFrame(0x02, packVideoConfig(640, 360, 'avc1.64001f', Buffer.from(stream))));
  socket.write(wsFrame(0x02, packVideoFrame(true, pts)));
  const iv = setInterval(() => {
    if (socket.destroyed) return;
    pts += 40_000;
    seq++;
    socket.write(wsFrame(0x02, packVideoFrame(seq % 8 === 0, pts)));
  }, 50);
  const cleanup = () => {
    clearInterval(iv);
    sockets.get(stream)?.delete(socket);
    if (!socket.destroyed) socket.destroy();
  };
  socket.on('data', (buf) => {
    if (buf.length >= 2 && (buf[0] & 0x0f) === 0x08) cleanup();
  });
  socket.on('close', cleanup);
  socket.on('error', cleanup);
});
await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
const upPort = mockUpstream.address().port;

// Frigate-style tracker broadcasts (the per-camera viewers send these every ~1.5 s, or on change).
function pushTracker(stream) {
  const msg = Buffer.from(JSON.stringify({ type: 'tracker', state: { objects: trackerObjects[stream] } }));
  for (const s of sockets.get(stream) || []) {
    try { s.write(wsFrame(0x01, msg)); } catch {}
  }
}
const trackerIv = setInterval(() => { for (const k of Object.keys(trackerObjects)) pushTracker(k); }, 400);

const { server: hub, originPolicy } = createHubServer({
  port: 0,
  cameras: cams(upPort),
  follow: { cameras: ['back-deck', 'tapo-c660'], links: [['back-deck', 'tapo-c660']] },
  cameraNames: { 'back-deck': 'Garden' },
});
await new Promise((r) => hub.listen(0, '127.0.0.1', r));
const hubPort = hub.address().port;
originPolicy.setPort(hubPort);

const browser = await pw.chromium.launch({ ...(fs.existsSync(CHROME_BIN) ? { executablePath: CHROME_BIN } : {}), headless: true });
const pageErrors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.addInitScript(() => {
    // Scene per stream: people = { box:[x,y,w,h], torso:'#rrggbb', legs:'#rrggbb' }
    window.__scene = { ext: [], '720p': [], '2k': [] };
    window.EncodedVideoChunk = class { constructor(i) { Object.assign(this, i); } };
    window.VideoDecoder = class {
      static async isConfigSupported() { return { supported: true }; }
      constructor({ output }) { this._output = output; this.state = 'unconfigured'; this.decodeQueueSize = 0; }
      configure(cfg) {
        this._cfg = cfg;
        this._stream = new TextDecoder().decode(cfg.description || new Uint8Array());
        this.state = 'configured';
      }
      decode() {
        const c = document.createElement('canvas');
        c.width = 640;
        c.height = 360;
        const g = c.getContext('2d');
        g.fillStyle = '#3c783c';
        g.fillRect(0, 0, 640, 360);
        for (const p of window.__scene[this._stream] || []) {
          const [x, y, w, h] = p.box;
          g.fillStyle = p.torso;
          g.fillRect(x * 640, y * 360, w * 640, (h * 360) / 2);
          g.fillStyle = p.legs;
          g.fillRect(x * 640, y * 360 + (h * 360) / 2, w * 640, (h * 360) / 2);
        }
        Object.assign(c, { displayWidth: 640, displayHeight: 360, codedWidth: 640, codedHeight: 360, close() {} });
        this._output(c);
      }
      close() { this.state = 'closed'; }
    };
  });

  const setScene = (stream, people) => page.evaluate(([s, p]) => { window.__scene[s] = p; }, [stream, people]);
  const hubState = () => page.evaluate(() => window.__camerasHub.getState());

  await page.goto(`http://127.0.0.1:${hubPort}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const s = window.__camerasHub?.getState();
    return s && ['front-door', 'tapo-c660', 'back-deck'].every((id) => s.tiles[id]?.connFramesDrawn >= 2);
  }, null, { timeout: 8000 });

  // Rename: the back deck camera is shown as "Garden" everywhere in the UI
  await page.waitForFunction(() => window.__camerasHub.getState().names['back-deck'] === 'Garden', null, { timeout: 4000 });
  assert.equal((await page.textContent('#tab-back-deck')).trim(), 'Garden');
  assert.equal((await page.textContent('.cam-tile[data-cam="back-deck"] .tile-name')).trim(), 'Garden');

  // "Open standalone" follows the server's *_PUBLIC_URL (from /api/cameras), not the page's built-in ./cam/<id>/
  {
    const standalonePage = await browser.newPage();
    await standalonePage.goto(`http://127.0.0.1:${hubPort}/#back-deck`, { waitUntil: 'domcontentloaded' });
    await standalonePage.waitForFunction(
      (want) => document.getElementById('btn-open-standalone').getAttribute('href') === want,
      `http://127.0.0.1:${upPort}/`, { timeout: 4000 }
    );
    await standalonePage.close();
    console.log('PASS Chrome hub: open-standalone uses the server-configured URL');
  }

  // Scene: runner (red/blue) in the garden, visitor (yellow/black) already on the C660
  const RUNNER = { torso: '#dc2828', legs: '#283cd2' };
  const VISITOR = { torso: '#e6d228', legs: '#141414' };
  const runnerBox = [0.4, 0.28, 0.08, 0.5];
  const visitorBox = [0.62, 0.22, 0.11, 0.6];
  await setScene('2k', [{ box: runnerBox, ...RUNNER }]);
  await setScene('720p', [{ box: visitorBox, ...VISITOR }]);
  trackerObjects['2k'] = [{ id: 'runner1', label: 'person', score: 81, box: runnerBox }];
  trackerObjects['720p'] = [{ id: 'visitor', label: 'person', score: 90, box: visitorBox }];
  pushTracker('2k');
  pushTracker('720p');
  await page.waitForTimeout(300);

  const heroBefore = (await hubState()).heroCamId;
  assert.notEqual(heroBefore, 'tapo-c660', 'test needs a pre-follow hero that differs from where the follow ends');

  // 1) Follow button: finds someone, switches to the follow layout
  await page.click('#btn-follow');
  await page.waitForFunction(() => window.__camerasHub.getState().follow.status === 'locked', null, { timeout: 4000 });
  let st = await hubState();
  assert.equal(st.follow.mode, true);
  assert.equal(st.follow.layoutFollow, true);
  assert.deepEqual(st.follow.cameras.sort(), ['back-deck', 'tapo-c660']);
  assert.equal(st.heroCamId, st.follow.cameraId, 'hero shows whoever is followed');

  // 2) Tap the runner on the Garden tile -> follow the runner
  const svg = await page.$('.cam-tile[data-cam="back-deck"] .follow-overlay-svg');
  const r = await svg.boundingBox();
  await page.mouse.click(r.x + (runnerBox[0] + runnerBox[2] / 2) * r.width, r.y + (runnerBox[1] + runnerBox[3] / 2) * r.height);
  await page.waitForFunction(() => {
    const f = window.__camerasHub.getState().follow;
    return f.objectId === 'runner1' && f.cameraId === 'back-deck' && f.status === 'locked' && f.trackerReady;
  }, null, { timeout: 4000 });
  st = await hubState();
  assert.equal(st.heroCamId, 'back-deck');
  assert.match(st.follow.bannerText, /Following person · Garden/);

  // 3) Runner runs right and off the frame. Frigate keeps the stale box (as it does for ~5 s); only pixels show the exit.
  for (let i = 1; i <= 12; i++) {
    await setScene('2k', [{ box: [0.4 + i * 0.045, 0.28, 0.08, 0.5], ...RUNNER }]);
    await page.waitForTimeout(110);
    if (process.env.FOLLOW_DEBUG) { const d = (await hubState()).follow; console.log(i, d.status, d.box?.map((n) => n.toFixed(3)).join(','), d.visualConfidence, d.trackerReady); }
  }
  st = await hubState();
  assert.equal(st.follow.status, 'locked', 'still locked while visible at the edge');
  assert.ok(st.follow.box[0] > 0.75, `visual tracker followed the runner to the edge (x=${st.follow.box[0].toFixed(2)})`);
  await setScene('2k', []);
  await page.waitForFunction(() => window.__camerasHub.getState().follow.status === 'searching', null, { timeout: 4000 });
  st = await hubState();
  assert.equal(st.follow.exitSide, 'right');
  assert.match(st.follow.bannerText, /left Garden \(right\)/);
  assert.equal(st.heroCamId, 'back-deck', 'no switch before the runner shows up elsewhere');

  // 4) Runner enters the C660 from the left (new Frigate id) while the visitor is still there -> auto switch to the runner
  const runnerC660 = [0.03, 0.3, 0.07, 0.45];
  await setScene('720p', [{ box: visitorBox, ...VISITOR }, { box: runnerC660, ...RUNNER }]);
  await page.waitForTimeout(120);
  trackerObjects['720p'] = [
    { id: 'visitor', label: 'person', score: 90, box: visitorBox },
    { id: 'runner2', label: 'person', score: 77, box: runnerC660 },
  ];
  pushTracker('720p');
  await page.waitForFunction(() => window.__camerasHub.getState().follow.cameraId === 'tapo-c660', null, { timeout: 4000 });
  st = await hubState();
  assert.equal(st.follow.objectId, 'runner2', 'followed the runner, not the visitor');
  assert.equal(st.heroCamId, 'tapo-c660', 'UI auto-switched the large view to the C660');
  assert.equal(st.follow.switchCount, 1);
  assert.equal(st.follow.lastSwitch.from, 'back-deck');
  assert.match(st.follow.bannerText, /Following person · Tapo C660/);
  // Frigate drops the stale garden object afterwards — must not bounce back
  trackerObjects['2k'] = [];
  pushTracker('2k');
  await page.waitForTimeout(600);
  st = await hubState();
  assert.equal(st.heroCamId, 'tapo-c660');
  console.log(`PASS Chrome follow: tap-to-follow on Garden -> exit right -> auto-switch to C660 (reason=${st.follow.lastSwitch.reason}), visitor ignored`);

  // 5) Esc stops following and restores the previous layout/hero
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !window.__camerasHub.getState().follow.mode, null, { timeout: 2000 });
  st = await hubState();
  assert.equal(st.follow.layoutFollow, false);
  assert.equal(st.heroCamId, heroBefore, 'Esc restores the pre-follow hero');
  assert.equal(st.view, 'all');
  assert.equal(await page.isHidden('#follow-banner'), true);

  // 6) Opening a solo camera view ends following (its grid sockets close)
  await page.keyboard.press('t');
  await page.waitForFunction(() => window.__camerasHub.getState().follow.mode, null, { timeout: 2000 });
  await page.click('#tab-back-deck');
  await page.waitForFunction(() => window.__camerasHub.getState().view === 'back-deck', null, { timeout: 2000 });
  st = await hubState();
  assert.equal(st.follow.mode, false);
  assert.equal(st.follow.layoutFollow, false);
  assert.equal(st.heroCamId, heroBefore, 'leaving follow via solo view also restores the pre-follow hero');
  assert.deepEqual(pageErrors, []);
  console.log('PASS Chrome follow: Esc restores layout; solo view ends follow; 0 page errors');
} finally {
  clearInterval(trackerIv);
  await browser.close();
  for (const set of sockets.values()) for (const s of set) s.destroy();
  hub.close();
  mockUpstream.close();
}
