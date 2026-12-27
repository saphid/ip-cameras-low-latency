#!/usr/bin/env node
/**
 * Full End-to-End Verification Suite for the Back Deck (Tapo C210) Viewer
 *
 * Modes:
 *   node tests/test_viewer_e2e.mjs        # Fully isolated offline server (mock port-8800, mock ONVIF,
 *                                         # mock HA, mock go2rtc — ZERO touches to live HA/Frigate/go2rtc!)
 *                                         # + optional real headless Chrome Playwright E2E
 *   node tests/test_viewer_e2e.mjs --live # Live read-only Chrome E2E against LIVE_URL
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { upgradeWebSocket } from '../raw_ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PLAYWRIGHT_PATH = (process.env.PLAYWRIGHT_PATH || '').trim();
const LIVE_URL = process.env.LIVE_URL || 'http://127.0.0.1:8867/';
const SCREENSHOT_DIR = (process.env.SCREENSHOT_DIR || '').trim();

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const mod of PLAYWRIGHT_PATH ? [PLAYWRIGHT_PATH, 'playwright'] : ['playwright']) {
    try { return require(mod); } catch {}
  }
  return null;
}
const pw = loadPlaywright();
const chromium = pw?.chromium || null;

const md5buf = (s) => crypto.createHash('md5').update(s).digest();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isLive = process.argv.includes('--live');

function encodePesPts(pts90k) {
  const p = BigInt(pts90k) & ((1n << 33n) - 1n);
  const out = Buffer.alloc(5);
  out[0] = 0x21 | (Number((p >> 30n) & 0x07n) << 1);
  out[1] = Number((p >> 22n) & 0xffn);
  out[2] = 0x01 | (Number((p >> 15n) & 0x7fn) << 1);
  out[3] = Number((p >> 7n) & 0xffn);
  out[4] = 0x01 | (Number(p & 0x7fn) << 1);
  return out;
}

function packPesIntoTs(pid, payload, ccState, pts90k) {
  const ptsBuf = encodePesPts(pts90k);
  const pesLen = pid === 0x45 ? (3 + 5 + payload.length) : 0;
  const hdr = Buffer.alloc(14);
  hdr[0] = 0; hdr[1] = 0; hdr[2] = 1;
  hdr[3] = pid === 0x44 ? 0xe0 : 0xc0;
  hdr.writeUInt16BE(pesLen > 65535 ? 0 : pesLen, 4);
  hdr[6] = 0x80; hdr[7] = 0x80; hdr[8] = 5;
  ptsBuf.copy(hdr, 9);
  const full = Buffer.concat([hdr, payload]);
  const pkts = [];
  let off = 0;
  let first = true;
  while (off < full.length) {
    const pkt = Buffer.alloc(188, 0xff);
    pkt[0] = 0x47;
    pkt[1] = (first ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    const cc = ccState[pid] = ((ccState[pid] ?? -1) + 1) & 0x0f;
    const rem = full.length - off;
    if (rem >= 184) {
      pkt[3] = 0x10 | cc;
      full.copy(pkt, 4, off, off + 184);
      off += 184;
    } else {
      const padTotal = 184 - rem;
      pkt[3] = 0x30 | cc;
      if (padTotal === 1) pkt[4] = 0;
      else { pkt[4] = padTotal - 1; pkt[5] = 0; }
      full.copy(pkt, 4 + padTotal, off, off + rem);
      off += rem;
    }
    pkts.push(pkt);
    first = false;
  }
  return Buffer.concat(pkts);
}

function generateTestClip() {
  const h264 = execFileSync(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=1.2',
    '-c:v', 'libx264', '-profile:v', 'high', '-level:v', '4.0',
    '-g', '15', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-f', 'h264', 'pipe:1',
  ]);
  const alaw = execFileSync(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000:duration=1.2',
    '-f', 'alaw', '-ar', '8000', '-ac', '1', 'pipe:1',
  ]);
  const start4 = Buffer.from([0, 0, 0, 1]);
  const nals = [];
  let pos = 0;
  while (pos < h264.length) {
    const i = h264.indexOf(start4, pos);
    if (i === -1) break;
    const next = h264.indexOf(start4, i + 4);
    nals.push(h264.subarray(i, next === -1 ? h264.length : next));
    pos = next === -1 ? h264.length : next;
  }
  const aus = [];
  let cur = [];
  for (const n of nals) {
    const nt = n[4] & 0x1f;
    if ((nt === 7 || nt === 1) && cur.length > 0) {
      aus.push(Buffer.concat(cur));
      cur = [];
    }
    cur.push(n);
  }
  if (cur.length > 0) aus.push(Buffer.concat(cur));
  return { aus, alaw };
}

async function runOfflineE2E() {
  const { aus, alaw } = generateTestClip();
  const MOCK_USER = 'admin';
  const MOCK_PASS = 'B'.repeat(64);
  const ONVIF_USER = 'camuser';
  const ONVIF_PASS = 'campass123';
  const KX_NONCE = 'offlinekex123456';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backdeck-e2e-'));
  const mockCfgPath = path.join(tmpDir, 'config.yaml');
  fs.writeFileSync(
    mockCfgPath,
    `go2rtc:\n  streams:\n    back_deck:\n    - rtsp://${ONVIF_USER}:${ONVIF_PASS}@127.0.0.1:554/stream2\n    tapo_c660:\n    - ${['tapo', '://', MOCK_USER, ':', MOCK_PASS, '@127.0.0.1?subtype=1'].join('')}\n`,
    { mode: 0o600 }
  );

  // 1. Mock Tapo port-8800 server
  const activeCamConns = new Set();
  const mockStreamServer = net.createServer((sock) => {
    let reqBuf = '';
    let started = false;
    let timer = null;
    sock.on('data', (d) => {
      if (started) return;
      reqBuf += d.toString('latin1');
      if (!reqBuf.includes('\r\n\r\n')) return;
      started = true;
      if (!reqBuf.includes('Authorization: Digest')) {
        sock.end('HTTP/1.0 401 Unauthorized\r\nWWW-Authenticate: Digest realm="TP-Link IP-Camera",nonce="n1",qop="auth",opaque="o1"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      activeCamConns.add(sock);
      const key = md5buf(`${KX_NONCE}:${MOCK_PASS}`);
      const iv = md5buf(`${MOCK_USER}:${KX_NONCE}`);
      sock.write(`HTTP/1.0 200 OK\r\nContent-Type: multipart/mixed; boundary=--device-stream-boundary--\r\nKey-Exchange: nonce="${KX_NONCE}"\r\n\r\n`);
      const cc = {};
      let fi = 0;
      let aOff = 0;
      let pts = 90000n;
      const sendFrame = () => {
        if (sock.destroyed) return;
        const vTs = packPesIntoTs(0x44, aus[fi % aus.length], cc, pts);
        let ts = vTs;
        if (fi % 3 === 0) {
          const aChunk = alaw.subarray(aOff, Math.min(aOff + 1024, alaw.length));
          aOff = (aOff + 1024) >= alaw.length ? 0 : aOff + 1024;
          ts = Buffer.concat([vTs, packPesIntoTs(0x45, aChunk, cc, pts)]);
        }
        const c = crypto.createCipheriv('aes-128-cbc', key, iv);
        const encPart = Buffer.concat([c.update(ts), c.final()]);
        sock.write(Buffer.concat([
          Buffer.from(`----device-stream-boundary--\r\nContent-Type: video/mp2t\r\nContent-Length: ${encPart.length}\r\nX-If-Encrypt: 1\r\n\r\n`, 'latin1'),
          encPart,
          Buffer.from('\r\n', 'latin1'),
        ]));
        fi++;
        pts += 3600n;
      };
      sendFrame();
      timer = setInterval(sendFrame, 40);
    });
    sock.on('close', () => {
      clearInterval(timer);
      activeCamConns.delete(sock);
    });
  });

  // 2. Mock ONVIF port-2020 server (with valid ONVIF PTZ namespace per R8)
  const SOAP_NS = 'xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema"';
  const soapOk = (inner) => `<?xml version="1.0" encoding="utf-8"?><s:Envelope ${SOAP_NS}><s:Body>${inner}</s:Body></s:Envelope>`;
  const onvifActions = [];
  const mockOnvifServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const xml = Buffer.concat(chunks).toString('utf8');
      const act = (xml.match(/<tptz:([A-Za-z]+)/) || [])[1] || 'unknown';
      onvifActions.push({ action: act, ts: Date.now() });
      res.writeHead(200, { 'Content-Type': 'application/soap+xml' });
      if (act === 'GetNodes') {
        res.end(soapOk('<tptz:GetNodesResponse><tptz:PTZNode><tt:SupportedPTZSpaces><tt:PositionGenericSpace/><tt:TranslationGenericSpace/><tt:VelocityGenericSpace/></tt:SupportedPTZSpaces></tptz:PTZNode></tptz:GetNodesResponse>'));
      } else if (act === 'GetStatus') {
        res.end(soapOk('<tptz:GetStatusResponse><tptz:PTZStatus><tt:Position><tt:PanTilt x="-0.445708" y="0.140704"/></tt:Position></tptz:PTZStatus></tptz:GetStatusResponse>'));
      } else if (act === 'GetPresets') {
        res.end(soapOk('<tptz:GetPresetsResponse><tptz:Preset token="3"><tt:Name>preset-1</tt:Name></tptz:Preset></tptz:GetPresetsResponse>'));
      } else {
        res.end(soapOk(`<tptz:${act}Response/>`));
      }
    });
  });

  // 3. R5: Test-owned loopback Mock HA server (never touches production HA!)
  const haRequests = [];
  const mockHaServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      haRequests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/auth/login_flow') {
        res.end(JSON.stringify({ flow_id: 'f1', data_schema: [{ name: 'user', options: [['u1', 'Owner']] }] }));
      } else if (req.url === '/auth/login_flow/f1') {
        res.end(JSON.stringify({ result: 'code1' }));
      } else if (req.url === '/auth/token') {
        res.end(JSON.stringify({ access_token: 'mock_at', refresh_token: 'mock_rt', expires_in: 1800 }));
      } else if (req.url?.startsWith('/api/states/switch.')) {
        res.end(JSON.stringify({ state: 'off' }));
      } else if (req.url?.startsWith('/api/states/light.')) {
        res.end(JSON.stringify({ state: 'off' }));
      } else if (req.url?.startsWith('/api/states/select.back_deck_night_vision')) {
        res.end(JSON.stringify({ state: 'auto' }));
      } else if (req.url?.startsWith('/api/states/number.')) {
        res.end(JSON.stringify({ state: '15' }));
      } else if (req.url?.startsWith('/api/states/sensor.')) {
        res.end(JSON.stringify({ state: '-65' }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });

  // 3b. Test-owned loopback mock Frigate REST: no detections until the visual-follow phase publishes a person.
  //     The box drifts by <1 px per poll so the viewer sees genuinely new detections (as a real detector would).
  let frigatePerson = null;
  let frigatePolls = 0;
  const mockFrigateServer = http.createServer((req, res) => {
    res.writeHead(req.url?.startsWith('/api/events') ? 200 : 404, { 'Content-Type': 'application/json' });
    if (!req.url?.startsWith('/api/events') || !frigatePerson) { res.end('[]'); return; }
    frigatePolls++;
    const [x, y, w, h] = frigatePerson.box;
    const jitter = (frigatePolls % 2) * 0.0015;
    res.end(JSON.stringify([{ id: frigatePerson.id, label: 'person', data: { box: [x + jitter, y, w, h], score: 0.9 } }]));
  });
  // Mock Frigate WS: 'events' updates with frame_time (as real Frigate sends), pixel boxes at 640x360, 2 fps like the
  // live pipeline, each box describing a frame captured FRIGATE_E2E_LAG_MS before it arrives. (The mock camera's video
  // does not pan when the PTZ moves, so the 1.1 s-lag walk with a moving camera is covered by test_visual_walk_sim.mjs.)
  const FRIGATE_E2E_LAG_MS = 300;
  const frigateWsClients = new Set();
  mockFrigateServer.on('upgrade', (req, sock, head) => {
    const ws = upgradeWebSocket(req, sock, head);
    if (!ws) return;
    frigateWsClients.add(ws);
    ws.onClose(() => frigateWsClients.delete(ws));
  });
  const frigateWsTimer = setInterval(() => {
    if (!frigatePerson) return;
    const [x, y, w, h] = frigatePerson.box;
    const after = {
      id: frigatePerson.id, camera: 'tapo_c210', label: 'person', score: 0.9, current_zones: [],
      frame_time: (Date.now() - FRIGATE_E2E_LAG_MS) / 1000,
      box: [Math.round(x * 640), Math.round(y * 360), Math.round((x + w) * 640), Math.round((y + h) * 360)],
    };
    const msg = JSON.stringify({ topic: 'events', payload: JSON.stringify({ type: 'update', before: after, after }) });
    for (const ws of frigateWsClients) { try { ws.sendText(msg); } catch {} }
  }, 500);

  // 4. R5: Test-owned loopback Mock go2rtc server — assert ZERO calls during raw-only startup + shutdown!
  const go2rtcRequests = [];
  const mockGo2rtcServer = http.createServer((req, res) => {
    go2rtcRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });

  await Promise.all([
    new Promise((r) => mockStreamServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockOnvifServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockHaServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockGo2rtcServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockFrigateServer.listen(0, '127.0.0.1', r)),
  ]);
  const streamPort = mockStreamServer.address().port;
  const onvifPort = mockOnvifServer.address().port;
  const haPort = mockHaServer.address().port;
  const go2rtcPort = mockGo2rtcServer.address().port;
  const frigatePort = mockFrigateServer.address().port;

  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.mjs')], {
    env: {
      ...process.env,
      PORT: '0',
      BIND_HOST: '127.0.0.1',
      TAPO_HOST: '127.0.0.1',
      RAW_STREAM_PORT: String(streamPort),
      ONVIF_PORT: String(onvifPort),
      HA_URL: `http://127.0.0.1:${haPort}`,
      HA_USER_LABEL: 'Owner',
      GO2RTC_HTTP_PORT: String(go2rtcPort),
      GO2RTC_RTSP_PORT: '1',
      GO2RTC_MANAGED: '0',
      FRIGATE_CONFIG: mockCfgPath,
      FRIGATE_TRACKER_DISABLED: '0',
      FRIGATE_HTTP: `http://127.0.0.1:${frigatePort}`,
      FRIGATE_WS: `ws://127.0.0.1:${frigatePort}/ws`,
      VISUAL_FOLLOW: '1',
      DISABLE_CMD_FALLBACK: '1',
      IDLE_SHUTDOWN_MS: '350',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const serverPort = await new Promise((resolve, reject) => {
    let out = '';
    const t = setTimeout(() => reject(new Error('server start timeout')), 5000);
    srv.stdout.on('data', (d) => {
      out += d.toString();
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(t); resolve(parseInt(m[1], 10)); }
    });
    srv.on('exit', (c) => { clearTimeout(t); reject(new Error(`server exited ${c}`)); });
  });

  const baseUrl = `http://127.0.0.1:${serverPort}`;

  // Security & hygiene HTTP checks
  {
    const st = await fetch(`${baseUrl}/api/status`);
    assert.equal(st.status, 200);
    const stText = await st.text();
    assert.ok(!stText.includes(MOCK_PASS) && !stText.includes(ONVIF_PASS), 'No secrets in /api/status');

    assert.equal((await fetch(`${baseUrl}/api/config`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/ptz/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/ptz/stop`, { method: 'POST', headers: { Origin: baseUrl, 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await fetch(`${baseUrl}/api/ptz/stop`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  }

  // Verify direct zero-go2rtc /snapshot.jpg works even without Playwright!
  const snapRes = await fetch(`${baseUrl}/snapshot.jpg?stream=2k`);
  assert.equal(snapRes.status, 200);
  const snapBuf = Buffer.from(await snapRes.arrayBuffer());
  assert.equal(snapBuf[0], 0xff);
  assert.equal(snapBuf[1], 0xd8, 'Snapshot must be valid JPEG');

  if (!chromium) {
    assert.equal(go2rtcRequests.length, 0, 'Offline raw-only mode must make 0 calls to go2rtc');
    console.log(`PASS offline Tapo C210 HTTP/security/snapshot E2E: snapJpeg=${snapBuf.length}B go2rtcCalls=0 (SKIP browser: set PLAYWRIGHT_PATH)`);
    for (const sock of activeCamConns) sock.destroy();
    srv.kill('SIGTERM');
    mockStreamServer.close();
    mockOnvifServer.close();
    mockHaServer.close();
    mockGo2rtcServer.close();
    mockFrigateServer.close();
    clearInterval(frigateWsTimer);
    for (const ws of frigateWsClients) { try { ws.close(); } catch {} }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  // Headless Chrome E2E
  const browser = await chromium.launch({
    ...(fs.existsSync(CHROME_BIN) ? { executablePath: CHROME_BIN } : {}),
    headless: true,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(e.message));

  await page.goto(`${baseUrl}/?stream=2k`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__viewerState && window.__viewerState().framesPresented >= 10, { timeout: 8000 });

  // Unmute and confirm G.711 A-law 8kHz AudioWorklet renders audio samples
  await page.click('#unmute-banner');
  await page.waitForFunction(() => window.__tapoStats.audioChunksReceived >= 3 && window.__tapoStats.renderedSamples > 0, { timeout: 5000 });

  // R2: Cold viewer load must NOT send any ONVIF Stop or ContinuousMove commands
  assert.equal(onvifActions.filter((a) => a.action === 'Stop' || a.action === 'ContinuousMove').length, 0, 'R2: cold viewer load must be strictly read-only');

  // Check preset chip rendered & clickable
  await page.waitForSelector('.preset-chip', { timeout: 4000 });
  await page.click('.preset-chip');
  await sleep(150);
  assert.ok(onvifActions.some((a) => a.action === 'GotoPreset'), 'Clicking preset chip must dispatch ONVIF GotoPreset');

  // Toggle Yard Watch zone overlay
  await page.click('#zone-btn');
  assert.equal(await page.evaluate(() => window.__viewerState().showZones), true);

  // R9: Test keyboard continuous PTZ + NEW Stop strictly AFTER final ContinuousMove and well before 1500ms deadman!
  await page.keyboard.down('KeyD');
  await sleep(180);
  const idxBeforeKeyup = onvifActions.length;
  const tKeyup = Date.now();
  await page.keyboard.up('KeyD');
  await sleep(200);
  const afterKeyup = onvifActions.slice(idxBeforeKeyup);
  assert.ok(onvifActions.some((a) => a.action === 'ContinuousMove'), 'Holding WASD must trigger ONVIF ContinuousMove');
  const stopAfterKeyup = afterKeyup.find((a) => a.action === 'Stop');
  assert.ok(stopAfterKeyup, `R9: releasing WASD must trigger a NEW Stop (afterKeyup=${JSON.stringify(afterKeyup)})`);
  assert.ok(stopAfterKeyup.ts - tKeyup < 500, `R9: keyup Stop must fire promptly (<500ms, got ${stopAfterKeyup.ts - tKeyup}ms)`);
  const lastCmIdx = onvifActions.map((a) => a.action).lastIndexOf('ContinuousMove');
  const lastStopIdx = onvifActions.map((a) => a.action).lastIndexOf('Stop');
  assert.ok(lastStopIdx > lastCmIdx, 'R9: final Stop must occur strictly after final ContinuousMove');

  // Test digital 1.6x zoom
  await page.click('button[data-zoom="1.6"]');
  assert.equal(await page.evaluate(() => window.__viewerState().zoom), 1.6);

  // Verify non-blank canvas pixels
  const nonZeroPixels = await page.evaluate(() => {
    const c = document.getElementById('canvas');
    const ctx = c.getContext('2d');
    const data = ctx.getImageData(0, 0, Math.min(c.width, 64), Math.min(c.height, 64)).data;
    let nz = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] + data[i + 1] + data[i + 2] > 15) nz++;
    }
    return nz;
  });
  assert.ok(nonZeroPixels > 50, `Expected non-blank canvas pixels, got ${nonZeroPixels}`);

  // Visual follow: a published person -> software follow -> the page's mean-shift tracker reports boxes over the
  // control WS -> the server steers from them (RelativeMove) -> viewer closes -> Frigate fallback.
  await page.click('button[data-zoom="1"]').catch(() => {});
  frigatePerson = { id: 'e2e_person', box: [0.05, 0.2, 0.12, 0.35] }; // a testsrc2 region the contrast guard accepts
  await page.waitForFunction(() => {
    const s = window.__viewerState();
    return s.visualFollow && s.visualFollow.active === false;
  }, undefined, { timeout: 3000 });
  // Keep an extra tracker listener (SSE) so follow survives the page closing, like a second viewer would.
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/tracker/events`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const sseDrain = (async () => { try { for await (const _ of sseRes.body) { /* drain */ } } catch {} })();
  await page.waitForFunction(() => document.querySelectorAll('.person-box').length > 0, undefined, { timeout: 8000 });
  await page.waitForFunction(async () => {
    const r = await fetch('./api/tracker/state').then((x) => x.json());
    return r.objects.some((o) => o.id === 'e2e_person');
  }, undefined, { timeout: 6000, polling: 250 });
  const relBefore = onvifActions.filter((a) => a.action === 'RelativeMove').length;
  // With visual follow enabled the viewer keeps a short frame history (full rate once a person is in view), so a follow
  // can seed from the frame its lagged Frigate box describes.
  await page.waitForFunction(() => window.__viewerState().visualFollow.armed === true, undefined, { timeout: 6000 });
  const followClickAt = Date.now();
  await page.evaluate(() => document.getElementById('pad-follow').click());
  await page.waitForFunction(() => /Following|Searching/.test(document.getElementById('follow-text').textContent)
    && !document.getElementById('follow-banner').classList.contains('hidden'), undefined, { timeout: 4000 });
  try {
    await page.waitForFunction(() => window.__viewerState().visualFollow.active === true, undefined, { timeout: 4000 });
  } catch (err) {
    const dbg = await page.evaluate(() => ({ vf: window.__viewerState().visualFollow, banner: document.getElementById('follow-text').textContent }));
    const srvState = await fetch(`${baseUrl}/api/tracker/state`).then((r) => r.json());
    throw new Error(`visual follow never activated: page=${JSON.stringify(dbg)} server.follow=${JSON.stringify(srvState.follow)} server.vf=${JSON.stringify(srvState.visualFollow)} lastAck=${JSON.stringify(await page.evaluate(() => window.__viewerState().lastPtzAck))}`);
  }
  assert.equal(await page.evaluate(() => window.__viewerState().visualFollow.loadFailed), false, 'follow_engine.mjs must load');
  const waitVf = async (fn, label) => {
    try {
      await page.waitForFunction(fn, undefined, { timeout: 12000, polling: 200 });
    } catch {
      const vf = await page.evaluate(() => window.__viewerState().visualFollow);
      const srvState = await fetch(`${baseUrl}/api/tracker/state`).then((r) => r.json());
      throw new Error(`${label}: page=${JSON.stringify(vf)} server.follow=${JSON.stringify(srvState.follow)} objects=${JSON.stringify(srvState.objects)}`);
    }
  };
  await waitVf(() => {
    const v = window.__viewerState().visualFollow;
    return v.sent >= 1 && v.server && v.server.accepted >= 1;
  }, 'viewer never reported an accepted visual box');
  await waitVf(() => {
    const v = window.__viewerState().visualFollow;
    return v.server && v.server.visualSteps >= 1;
  }, 'server never stepped from a visual box');
  const engagedMs = Date.now() - followClickAt;
  const vfOpen = await page.evaluate(() => window.__viewerState().visualFollow);
  // Checks the page wiring (module load, frame history, time-aligned seed, reports). Mapping a lock across a camera
  // move cannot be checked here because the mock video never pans; test_visual_walk_sim.mjs covers that.
  assert.ok(engagedMs < 4000, `visual steering engaged ${engagedMs} ms after follow start (2 fps, ${FRIGATE_E2E_LAG_MS} ms-late boxes)`);
  assert.ok(vfOpen.alignedSeeds >= 1, 'seeded on the history frame matching the lagged box');
  assert.ok(Math.abs(vfOpen.server.frigateLagMs - FRIGATE_E2E_LAG_MS) < 200, `server measured Frigate lag ${vfOpen.server.frigateLagMs}`);
  assert.equal(vfOpen.server.viewer?.seeded, true, 'leader reports it is tracking');
  assert.ok(onvifActions.filter((a) => a.action === 'RelativeMove').length > relBefore, 'visual follow must dispatch ONVIF RelativeMove');
  assert.ok(vfOpen.motionSeq >= 1, 'viewer tracked the motion epoch');
  assert.equal(vfOpen.server.leader, true);

  const st = await page.evaluate(() => window.__viewerState());
  assert.equal(st.decodeErrorCount, 0);
  assert.equal(st.audioCodec, 'pcma');
  assert.equal(st.audioSampleRate, 8000);
  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);

  await page.close();
  await browser.close();
  // Viewer gone: leadership released, follow continues on the remaining listener using Frigate boxes.
  {
    const deadline = Date.now() + 8000;
    let vs = null;
    while (Date.now() < deadline) {
      vs = (await fetch(`${baseUrl}/api/tracker/state`).then((r) => r.json())).visualFollow;
      if (vs.source === 'frigate' && vs.frigateSteps > 0 && vs.leader === false) break;
      await sleep(200);
    }
    assert.ok(vs && vs.source === 'frigate' && vs.leader === false, `fallback to Frigate after viewer close: ${JSON.stringify(vs)}`);
    var vfClosed = vs;
  }
  sseAbort.abort();
  await sseDrain;
  frigatePerson = null;
  await sleep(600);
  assert.equal(activeCamConns.size, 0, 'Camera stream connection must close cleanly after idle');

  srv.kill('SIGTERM');
  await new Promise((r) => srv.once('exit', r));

  // R5: Raw-only startup + snapshot + shutdown MUST make ZERO go2rtc calls, and HA calls hit ONLY our local mock!
  assert.equal(go2rtcRequests.length, 0, `R5: raw-only lifecycle must make 0 go2rtc requests (got ${JSON.stringify(go2rtcRequests)})`);
  assert.ok(haRequests.length > 0, 'R5: HA state reads must route to local test mock');

  mockStreamServer.close();
  mockOnvifServer.close();
  mockHaServer.close();
  mockGo2rtcServer.close();
  mockFrigateServer.close();
  clearInterval(frigateWsTimer);
  for (const ws of frigateWsClients) { try { ws.close(); } catch {} }
  fs.rmSync(tmpDir, { recursive: true, force: true });

  console.log(`PASS offline visual-follow E2E: engagedMs=${engagedMs} viewerSent=${vfOpen.sent} accepted=${vfOpen.server.accepted} visualSteps=${vfOpen.server.visualSteps} alignedSeeds=${vfOpen.alignedSeeds} frigateLagMs=${vfOpen.server.frigateLagMs} motionSeq=${vfOpen.motionSeq} afterClose source=${vfClosed.source} frigateSteps=${vfClosed.frigateSteps}`);
  console.log(`PASS offline E2E Chrome test: frames=${st.framesPresented} ${st.width}x${st.height} audio=${st.audioCodec}/${st.audioSampleRate}Hz mode=${st.audioMode} rendered=${st.renderedSamples} snapJpeg=${snapBuf.length}B go2rtcCalls=0 errors=0 idleTeardown=ok`);
}

async function runLiveE2E() {
  if (SCREENSHOT_DIR) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const browser = await chromium.launch({
    executablePath: CHROME_BIN,
    headless: true,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(e.message));

  const t0 = performance.now();
  await page.goto(`${LIVE_URL}?stream=2k`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__viewerState && window.__viewerState().framesPresented >= 1, { timeout: 10000 });
  const coldFirstFrameMs = Math.round(performance.now() - t0);

  await page.click('#unmute-banner');
  await page.waitForFunction(() => window.__viewerState().framesPresented >= 25 && window.__tapoStats.audioChunksReceived >= 4, { timeout: 10000 });
  await sleep(600);

  const st2k = await page.evaluate(() => window.__viewerState());
  let shot2k = null;
  if (SCREENSHOT_DIR) {
    shot2k = path.join(SCREENSHOT_DIR, 'live-back-deck-2k.png');
    await page.screenshot({ path: shot2k });
  }

  // Verify live zero-go2rtc /snapshot.jpg
  const tSnap = performance.now();
  const snapRes = await fetch(`${LIVE_URL}snapshot.jpg?stream=2k`);
  assert.equal(snapRes.status, 200);
  const snapBuf = Buffer.from(await snapRes.arrayBuffer());
  const snapMs = Math.round(performance.now() - tSnap);
  assert.equal(snapBuf[0], 0xff);
  assert.equal(snapBuf[1], 0xd8);

  // Switch to SD Ultra (640x360) and verify
  const tSd = performance.now();
  await page.click('button[data-stream="sd"]');
  await page.waitForFunction(() => window.__viewerState().mode === 'sd' && window.__viewerState().width === 640 && window.__viewerState().framesPresented >= 5, { timeout: 10000 });
  const sdSwitchMs = Math.round(performance.now() - tSd);
  const stSd = await page.evaluate(() => window.__viewerState());

  // Switch back to 2K Ultra (warm GOP catch-up)
  const tWarm = performance.now();
  await page.click('button[data-stream="2k"]');
  await page.waitForFunction(() => window.__viewerState().mode === '2k' && window.__viewerState().width === 2304 && window.__viewerState().framesPresented >= 1, { timeout: 10000 });
  const warmBackMs = Math.round(performance.now() - tWarm);

  const srvStatus = await (await fetch(`${LIVE_URL}api/status`)).json();

  await page.close();
  await browser.close();

  assert.equal(st2k.width, 2304);
  assert.equal(st2k.height, 1296);
  assert.equal(st2k.decodeErrorCount, 0);
  assert.equal(st2k.audioCodec, 'pcma');
  assert.equal(st2k.audioSampleRate, 8000);
  assert.ok(st2k.renderedSamples > 0);
  assert.equal(stSd.width, 640);
  assert.equal(stSd.height, 360);
  assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);

  console.log('=== LIVE CHROME E2E OVER TAILSCALE HTTPS ===');
  console.log(JSON.stringify({
    url: LIVE_URL,
    coldFirstFrameMs,
    warmReturnTo2kMs: warmBackMs,
    sdSwitchMs,
    snap2kMs: snapMs,
    snap2kBytes: snapBuf.length,
    res2k: `${st2k.width}x${st2k.height}`,
    fps2k: st2k.fps,
    netLatencyMs: st2k.lastNetLatencyMs,
    decLatencyMs: st2k.lastDecodePresentMs,
    serverAvgDecryptMs: srvStatus.rawStreams['2k'].avgDecryptMs,
    audio: `${st2k.audioCodec}/${st2k.audioSampleRate}Hz mode=${st2k.audioMode} chunks=${st2k.audioChunks} rendered=${st2k.renderedSamples}`,
    ptzTransport: st2k.ptzTransport,
    ptzWarmRttMs: st2k.lastPtzRttMs,
    stopVerified: st2k.stopSupported,
    presets: st2k.presets.map((p) => p.name),
    consoleErrors: consoleErrors.length,
    decodeErrors: st2k.decodeErrorCount,
    screenshot: shot2k,
  }, null, 2));
}

if (isLive) await runLiveE2E();
else await runOfflineE2E();
