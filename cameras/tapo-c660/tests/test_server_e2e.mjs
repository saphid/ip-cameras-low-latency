#!/usr/bin/env node
/**
 * Full End-to-End Verification Suite for Tapo C660 Ultra-Low-Latency Viewer
 * (src/raw_ws.mjs + src/raw_stream_hub.mjs + src/direct_tapo_ptz.mjs +
 *  src/ptz_tracker.mjs + src/server.mjs + src/public/index.html)
 *
 * - Runs 100% OFFLINE using synthetic 720p H.264 + 4K HEVC fixtures generated via ffmpeg.
 * - Spawns an isolated src/server.mjs in standalone camera-only mode (ZERO go2rtc, Frigate, or HA)
 *   against a local Tapo port-8800 AES-128-CBC mock server and DirectTapoPTZ (`--mock ok`).
 * - Verifies:
 *     1. Tracker signed axes, cooldowns, NPU handoff, and standalone zero-Frigate mode.
 *     2. Origin/Host/CSRF/Content-Type guards, stream allowlists, WS backpressure budget,
 *        go2rtc-disabled 503 responses, and /api/status redaction + feature flags.
 *     3. Standalone /snapshot.jpg JPEG capture directly from raw_stream_hub + ffmpeg (720p + 4K).
 *     4. Optional headless Chrome E2E (runs automatically when Playwright + Chrome are available;
 *        skips browser phase cleanly with an informative message when Playwright is absent).
 *     5. Zero orphan child processes on shutdown.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../config.mjs';
import { splitAnnexB } from '../raw_stream_hub.mjs';
import { FrigatePersonTracker } from '../ptz_tracker.mjs';
import {
  createMotorControl,
  createOriginPolicy,
  createPresetControl,
  createWsClient,
  enforceClientBackpressure,
  sendWsJson,
} from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const SERVER_PATH = path.join(__dirname, '..', 'server.mjs');
const cfg = loadConfig();
const FFMPEG_BIN = cfg.ffmpegBin;

const MOCK_USER = 'mocktapouser';
const MOCK_PASS = 'mocksecret123xyz';

const md5hex = (s) => crypto.createHash('md5').update(s).digest('hex');
const md5buf = (s) => crypto.createHash('md5').update(s).digest();

function resolveChromiumLaunch() {
  const require = createRequire(import.meta.url);
  const candidates = [];
  if (process.env.PLAYWRIGHT_PATH) candidates.push(process.env.PLAYWRIGHT_PATH);
  candidates.push('playwright', 'playwright-core');

  let pw = null;
  for (const mod of candidates) {
    try {
      pw = require(mod);
      if (pw?.chromium) break;
    } catch {}
  }
  if (!pw?.chromium) return null;

  let executablePath = (process.env.CHROME_BIN || '').trim() || undefined;
  if (!executablePath) {
    for (const p of [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ]) {
      if (fs.existsSync(p)) {
        executablePath = p;
        break;
      }
    }
  }
  return { chromium: pw.chromium, executablePath };
}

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

function packetizePesToTs(pid, streamId, pts90k, payload, ccState, unboundedPes = true) {
  const ptsBytes = encodePesPts(pts90k);
  const pesHdr = Buffer.alloc(14);
  pesHdr[0] = 0x00;
  pesHdr[1] = 0x00;
  pesHdr[2] = 0x01;
  pesHdr[3] = streamId;
  const pesLen = (!unboundedPes && payload.length + 8 <= 0xffff) ? (payload.length + 8) : 0;
  pesHdr.writeUInt16BE(pesLen, 4);
  pesHdr[6] = 0x80;
  pesHdr[7] = 0x80;
  pesHdr[8] = 5;
  ptsBytes.copy(pesHdr, 9);

  const pes = Buffer.concat([pesHdr, payload]);
  const pkts = [];
  let off = 0;
  let first = true;
  while (off < pes.length) {
    const pkt = Buffer.alloc(188, 0xff);
    pkt[0] = 0x47;
    pkt[1] = (first ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    const cc = ccState.get(pid) || 0;
    ccState.set(pid, (cc + 1) & 0x0f);
    const rem = pes.length - off;
    if (rem >= 184) {
      pkt[3] = 0x10 | cc;
      pes.copy(pkt, 4, off, off + 184);
      off += 184;
    } else {
      const pad = 184 - rem;
      pkt[3] = 0x30 | cc;
      pkt[4] = pad - 1;
      if (pad >= 2) pkt[5] = 0x00;
      pes.copy(pkt, 4 + pad, off, off + rem);
      off += rem;
    }
    pkts.push(pkt);
    first = false;
  }
  return Buffer.concat(pkts);
}

function extractAnnexBAusFromMp4(mp4Path, isHevc, maxFrames = 36) {
  const bsf = isHevc ? 'hevc_mp4toannexb' : 'h264_mp4toannexb';
  const fmt = isHevc ? 'hevc' : 'h264';
  const raw = execFileSync(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error',
    '-i', mp4Path,
    '-c:v', 'copy',
    '-bsf:v', bsf,
    '-frames:v', String(maxFrames),
    '-f', fmt,
    'pipe:1',
  ], { maxBuffer: 64 * 1024 * 1024 });

  const nals = splitAnnexB(raw);
  const aus = [];
  let cur = [];
  let hasVcl = false;
  const sc4 = Buffer.from([0x00, 0x00, 0x00, 0x01]);
  for (const nal of nals) {
    const t = isHevc ? ((nal[0] >> 1) & 0x3f) : (nal[0] & 0x1f);
    const isVcl = isHevc ? (t <= 31) : (t >= 1 && t <= 5);
    const isParamOrAud = isHevc
      ? (t === 32 || t === 33 || t === 34 || t === 35)
      : (t === 7 || t === 8 || t === 9);
    if (hasVcl && (isVcl || isParamOrAud)) {
      aus.push(Buffer.concat(cur));
      cur = [];
      hasVcl = false;
    }
    cur.push(sc4, nal);
    if (isVcl) hasVcl = true;
  }
  if (hasVcl && cur.length) aus.push(Buffer.concat(cur));
  return aus;
}

function startMockTapoServer({ user, pass, aus720p, aus4k, frameIntervalMs = 35 }) {
  const realm = 'TP-Link IP-Camera';
  const digestNonce = crypto.randomBytes(8).toString('hex');
  const opaque = crypto.randomBytes(8).toString('hex');
  const kxNonce = crypto.randomBytes(8).toString('hex');
  const key = md5buf(`${kxNonce}:${pass}`);
  const iv = md5buf(`${user}:${kxNonce}`);
  const activeTimers = new Set();
  const activeSockets = new Set();

  const encryptPart = (tsBuf) => {
    const enc = crypto.createCipheriv('aes-128-cbc', key, iv);
    const ct = Buffer.concat([enc.update(tsBuf), enc.final()]);
    const hdr =
      `----device-stream-boundary--\r\n` +
      `Content-Type: video/mp2t\r\n` +
      `X-If-Encrypt: 1\r\n` +
      `Content-Length: ${ct.length}\r\n\r\n`;
    return Buffer.concat([Buffer.from(hdr, 'latin1'), ct]);
  };

  // 60ms of 16 kHz non-silent PCMU (440 Hz tone)
  const pcmChunk = Buffer.alloc(960);
  for (let i = 0; i < pcmChunk.length; i++) {
    const s = Math.sin((2 * Math.PI * 440 * i) / 16000);
    pcmChunk[i] = s >= 0 ? 0x90 : 0x10;
  }
  let paused = false;

  const server = net.createServer((sock) => {
    activeSockets.add(sock);
    sock.setNoDelay(true);
    let reqBuf = '';
    let handled = false;
    sock.on('close', () => activeSockets.delete(sock));
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      if (handled) return;
      reqBuf += chunk.toString('latin1');
      if (!reqBuf.includes('"type":"request"')) return;
      handled = true;

      if (!reqBuf.includes('Authorization: Digest')) {
        sock.end(
          `HTTP/1.1 401 Unauthorized\r\n` +
          `WWW-Authenticate: Digest realm="${realm}", nonce="${digestNonce}", qop="auth", opaque="${opaque}"\r\n` +
          `Content-Length: 0\r\n\r\n`
        );
        return;
      }

      const cnonce = (reqBuf.match(/cnonce="([^"]+)"/) || [])[1] || '';
      const nc = (reqBuf.match(/nc=([^,\s]+)/) || [])[1] || '';
      const gotResp = (reqBuf.match(/response="([^"]+)"/) || [])[1] || '';
      const ha1 = md5hex(`${user}:${realm}:${pass}`);
      const ha2 = md5hex('POST:/stream');
      const wantResp = md5hex(`${ha1}:${digestNonce}:${nc}:${cnonce}:auth:${ha2}`);
      if (gotResp !== wantResp) {
        sock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
        return;
      }

      const isHd = reqBuf.includes('"HD"');
      const aus = isHd ? aus4k : aus720p;
      sock.write(
        `HTTP/1.1 200 OK\r\n` +
        `Content-Type: multipart/mixed; boundary=--device-stream-boundary--\r\n` +
        `Key-Exchange: nonce="${kxNonce}"\r\n\r\n`
      );

      const ccState = new Map();
      let pts = 9000000n;
      let idx = 0;

      const sendNext = () => {
        if (sock.destroyed || paused) return;
        const au = aus[idx % aus.length];
        const vTs = packetizePesToTs(0x44, 0xe0, pts, au, ccState, true);
        const aTs = packetizePesToTs(0x45, 0xc0, pts, pcmChunk, ccState, false);
        sock.write(encryptPart(vTs));
        sock.write(encryptPart(aTs));
        pts += 5400n;
        idx++;
      };

      sendNext();
      const timer = setInterval(sendNext, frameIntervalMs);
      activeTimers.add(timer);
      sock.on('close', () => {
        clearInterval(timer);
        activeTimers.delete(timer);
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        setPaused: (v) => { paused = !!v; },
        close: () =>
          new Promise((res) => {
            for (const t of activeTimers) clearInterval(t);
            activeTimers.clear();
            for (const s of activeSockets) { try { s.destroy(); } catch {} }
            activeSockets.clear();
            server.close(() => res());
          }),
      });
    });
  });
}

function rawUpgradeStatus(port, reqPath, origin = null, hostHeader = null) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const originHdr = origin ? `Origin: ${origin}\r\n` : '';
    const host = hostHeader || `127.0.0.1:${port}`;
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        originHdr +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`
      );
    });
    let buf = '';
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error('upgrade timeout')); });
    sock.on('error', reject);
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        const m = buf.match(/^HTTP\/1\.1\s+(\d+)/);
        sock.destroy();
        resolve(m ? parseInt(m[1], 10) : 0);
      }
    });
  });
}

function rawHttpStatus(port, reqPath, hostHeader) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET ${reqPath} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
    });
    let buf = '';
    sock.setTimeout(3000, () => { sock.destroy(); reject(new Error('http timeout')); });
    sock.on('error', reject);
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        const m = buf.match(/^HTTP\/1\.1\s+(\d+)/);
        sock.destroy();
        resolve(m ? parseInt(m[1], 10) : 0);
      }
    });
  });
}

async function runUnitChecks() {
  console.log('=== 1. Unit Tests: Origin Policy, WS Backpressure & Tracker Standalone ===');

  // Origin policy tests
  const policy = createOriginPolicy({
    envAllowedOrigins: 'https://camera.example.com',
    actualPort: 8865,
  });
  assert.equal(policy.isHostAllowed({ headers: { host: '127.0.0.1:8865' } }), true);
  assert.equal(policy.isHostAllowed({ headers: { host: 'localhost:8865' } }), true);
  assert.equal(policy.isHostAllowed({ headers: { host: 'camera.example.com' } }), true);
  assert.equal(policy.isHostAllowed({ headers: { host: 'evil.example' } }), false);
  assert.equal(
    policy.isOriginAllowed({ headers: { host: 'camera.example.com', origin: 'https://camera.example.com' } }),
    true
  );
  assert.equal(
    policy.isOriginAllowed({ headers: { host: '127.0.0.1:8865', origin: 'https://evil.example' } }),
    false
  );

  // Backpressure tests
  let closedReason = null;
  const fakeWs = {
    isOpen: true,
    closed: false,
    bufferedBytes: 0,
    sendText() { return true; },
    close(_code, reason) { closedReason = reason; this.isOpen = false; this.closed = true; },
  };
  const client = createWsClient(fakeWs);
  assert.equal(enforceClientBackpressure(client), true);
  fakeWs.bufferedBytes = 200 * 1024;
  assert.equal(sendWsJson(client, { type: 'tracker' }, { nonEssential: true }), false);
  fakeWs.bufferedBytes = 600 * 1024;
  assert.equal(enforceClientBackpressure(client), false);
  assert.equal(closedReason, 'backpressure');

  // Tracker unit tests
  const moves = [];
  const mockPtz = {
    _connected: true,
    _lastRttMs: 14,
    circuitOpen: false,
    fallbackPtz: null,
    busy: false,
    hwAutoTrack: false,
    async move(arg) {
      moves.push(arg);
      return { ok: true, moved: [], x: arg.xDeg, y: arg.yDeg, rttMs: 14, transport: 'direct-443' };
    },
    async readTrackSwitches() {
      return { hwAutoTrack: this.hwAutoTrack };
    },
    async setHwAutoTrack(enabled) {
      this.hwAutoTrack = !!enabled;
      return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack };
    },
  };

  const tr = new FrigatePersonTracker(mockPtz);
  assert.equal(tr.frigateEnabled, false, 'tracker without frigateUrl must run cleanly in standalone mode');
  assert.equal(tr._followCooldownMs(), 450);
  mockPtz._connected = false;
  assert.equal(tr._followCooldownMs(), 900);
  mockPtz._connected = true;

  await tr.aimAtPoint(0.8, 0.8, false);
  assert(moves[0].xDeg > 0 && moves[0].yDeg < 0);
  await tr.aimAtPoint(0.2, 0.2, false);
  assert(moves[1].xDeg < 0 && moves[1].yDeg > 0);

  tr.objects.set('p1', { id: 'p1', label: 'person', sub_label: 'Visitor', score: 0.94, box: [0.65, 0.60, 0.2, 0.3], updatedAt: Date.now() });
  const prevMoveCount = moves.length;
  const stHandoff = await tr.startFollow({ id: 'p1', handoffToNpu: true });
  assert.equal(moves.length, prevMoveCount + 1);
  assert.equal(mockPtz.hwAutoTrack, true);
  assert.equal(stHandoff.follow?.status, 'npu-handoff');
  tr._stepAutoFollow(true);
  assert.equal(moves.length, prevMoveCount + 1);

  await tr.stopFollow({ restoreHw: true });
  assert.equal(tr.follow, null);
  tr.stop();
  console.log('  [PASS] Origin policy, WS backpressure, standalone tracker, signed axes & NPU handoff');

  // Preset control: availability cache, motor ownership, name validation & status codes
  {
    let t = 1000;
    let reads = 0;
    let presets = ['Overview'];
    const moveCalls = [];
    let moveImpl = async (name) => (presets.includes(name)
      ? { ok: true, preset: name, presets, transport: 'ha' }
      : { ok: false, unknownPreset: true, error: `Unknown preset "${name}"`, presets });
    const fakeHa = {
      async readPresetNames() { reads++; return presets; },
      async moveToPreset(name, opts) { moveCalls.push({ name, opts }); return moveImpl(name, opts); },
    };
    let stopCalls = 0;
    const fakeTracker = { follow: { id: 'p1' }, async stopFollow() { stopCalls++; this.follow = null; } };
    const mc = createMotorControl();
    const pc = createPresetControl({ ha: fakeHa, tracker: fakeTracker, motorControl: mc, presetName: 'Overview', cacheMs: 500, now: () => t });

    assert.deepEqual(await pc.list(), { ok: true, preset: 'Overview', available: true }, 'list exposes only availability, not every preset name');
    await pc.list();
    assert.equal(reads, 1, 'preset list is cached');
    t += 600;
    presets = ['Gate'];
    assert.equal((await pc.list()).available, false, 'missing configured preset hides the button');
    assert.equal(reads, 2);
    presets = ['Overview'];

    assert.equal((await pc.move('')).status, 400);
    assert.equal((await pc.move({ name: 'Overview' })).status, 400);
    assert.equal((await pc.move('x'.repeat(65))).status, 400);
    assert.equal(moveCalls.length, 0);

    const genBefore = mc.gen;
    const ok = await pc.move(' Overview ');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true, preset: 'Overview', transport: 'ha' });
    assert.equal(mc.gen, genBefore + 1, 'preset bumps motor generation like a manual move');
    assert.equal(stopCalls, 1, 'preset stops software follow first');
    assert.equal(moveCalls[0].name, 'Overview');
    assert.equal(moveCalls[0].opts.isCancelled(), false);
    mc.gen++;
    assert.equal(moveCalls[0].opts.isCancelled(), true, 'a newer motor command supersedes the preset');

    assert.equal((await pc.move('Garage')).status, 404);
    assert.equal((await pc.move('Overview', { isCancelled: () => true })).status, 409);
    moveImpl = async (_n, opts) => { mc.gen++; return opts.isCancelled() ? { ok: false, cancelled: true, error: 'Superseded' } : { ok: true }; };
    assert.equal((await pc.move('Overview')).status, 409);
    moveImpl = async () => ({ ok: false, outcomeUnknown: true, error: 'Home Assistant timed out' });
    const unknownOutcome = await pc.move('Overview');
    assert.equal(unknownOutcome.status, 504);
    assert.equal(unknownOutcome.body.outcomeUnknown, true, 'a timed-out HA call is reported as outcome unknown, not failed');

    const noHa = createPresetControl({ ha: null, tracker: fakeTracker, motorControl: mc, presetName: 'Overview' });
    assert.deepEqual(await noHa.list(), { ok: true, preset: 'Overview', available: false });
    assert.equal((await noHa.move('Overview')).status, 503);

    // HA failures: shared in-flight read, short error cache, thrown move -> 502
    let brokenReads = 0;
    let bt = 0;
    const brokenHa = createPresetControl({
      ha: {
        async readPresetNames() { brokenReads++; await sleep(5); throw new Error('HA down'); },
        async moveToPreset() { throw new Error('HA /api/services/select/select_option failed (500)'); },
      },
      tracker: fakeTracker, motorControl: mc, presetName: 'Overview', errorCacheMs: 100, now: () => bt,
    });
    const [b1, b2] = await Promise.all([brokenHa.list(), brokenHa.list()]);
    assert.equal(brokenReads, 1, 'concurrent list() calls share one HA read');
    assert.equal(b1.available, false);
    assert.equal(b1.ok, false);
    assert.equal(b2.error, 'HA down');
    await brokenHa.list();
    assert.equal(brokenReads, 1, 'HA errors are cached briefly');
    bt += 150;
    await brokenHa.list();
    assert.equal(brokenReads, 2, 'error cache expires');
    const thrown = await brokenHa.move('Overview');
    assert.equal(thrown.status, 502);
    assert.match(thrown.body.error, /select_option failed/);
  }
  console.log('  [PASS] Preset control: cached availability, follow stop, generation cancel, 400/404/409/503');
}

function countChildDaemons(parentPid) {
  try {
    const out = execFileSync('pgrep', ['-P', String(parentPid)], { encoding: 'utf8' });
    return out.trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function main() {
  await runUnitChecks();

  console.log('\n=== 2. Generating Synthetic 720p H.264 + 4K HEVC Fixtures ===');
  const tmpH264Mp4 = path.join(os.tmpdir(), `tapo-e2e-720p-${process.pid}.mp4`);
  const tmpHevcMp4 = path.join(os.tmpdir(), `tapo-e2e-4k-${process.pid}.mp4`);
  const tmpEnv = path.join(os.tmpdir(), `tapo-e2e-empty-${process.pid}.env`);
  let mockTapo = null;
  let serverProc = null;
  let browser = null;

  try {
    execFileSync(FFMPEG_BIN, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=16.4:duration=2.2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-level:v', '4.1',
      '-x264-params', 'keyint=30:min-keyint=30:bframes=0:repeat-headers=1',
      '-pix_fmt', 'yuv420p',
      tmpH264Mp4,
    ]);
    const aus720p = extractAnnexBAusFromMp4(tmpH264Mp4, false, 36);
    assert(aus720p.length >= 15);

    execFileSync(FFMPEG_BIN, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=16.4:duration=1.5',
      '-c:v', 'libx265', '-preset', 'ultrafast',
      '-x265-params', 'keyint=30:min-keyint=30:bframes=0:repeat-headers=1:log-level=error',
      '-pix_fmt', 'yuv420p',
      tmpHevcMp4,
    ]);
    const aus4k = extractAnnexBAusFromMp4(tmpHevcMp4, true, 20);
    assert(aus4k.length >= 5);
    console.log(`  Generated ${aus720p.length} synthetic 720p H.264 AUs + ${aus4k.length} 4K HEVC AUs`);

    mockTapo = await startMockTapoServer({
      user: MOCK_USER,
      pass: MOCK_PASS,
      aus720p,
      aus4k,
      frameIntervalMs: 35,
    });

    fs.writeFileSync(tmpEnv, '# isolated test env\n', { mode: 0o600 });

    console.log('\n=== 3. Starting Isolated Standalone src/server.mjs (Zero go2rtc / Frigate / HA) ===');
    const cleanEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LANG: process.env.LANG || 'C.UTF-8',
      ENV_FILE: tmpEnv,
      PORT: '0',
      BIND_HOST: '127.0.0.1',
      TAPO_HOST: '127.0.0.1',
      TAPO_STREAM_PORT: String(mockTapo.port),
      TAPO_STREAM_USER: MOCK_USER,
      TAPO_STREAM_PASS: MOCK_PASS,
      IDLE_SHUTDOWN_MS: '1500',
      PTZ_DAEMON_ARGS: '--mock ok',
      ...(process.env.PYTHON_BIN ? { PYTHON_BIN: process.env.PYTHON_BIN } : {}),
      ...(process.env.FFMPEG_BIN ? { FFMPEG_BIN: process.env.FFMPEG_BIN } : {}),
    };
    serverProc = spawn(process.execPath, [SERVER_PATH], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv,
    });

    const serverPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server.mjs startup timeout')), 8000);
      let out = '';
      let errOut = '';
      serverProc.stdout.on('data', (d) => {
        out += d.toString();
        const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(parseInt(m[1], 10));
        }
      });
      serverProc.stderr.on('data', (d) => { errOut += d.toString(); });
      serverProc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server.mjs exited early (${code}): ${errOut}`));
      });
    });
    const baseUrl = `http://127.0.0.1:${serverPort}`;
    console.log(`  Standalone viewer listening on ${baseUrl}`);

    console.log('\n=== 4. Security, Origin/Host/CSRF, Redaction & Standalone Snapshot Checks ===');
    assert.equal(await rawHttpStatus(serverPort, '/api/status', 'evil.example'), 403, 'Bad Host header must be 403');
    const cfgRes = await fetch(`${baseUrl}/api/config`);
    assert.equal(cfgRes.status, 404, '/api/config must return 404');

    // go2rtc-disabled endpoints return clean 503
    assert.equal((await fetch(`${baseUrl}/video-rtc.js`)).status, 503, '/video-rtc.js without go2rtc must return 503');
    assert.equal((await fetch(`${baseUrl}/api/stream.mp4?src=tapo_c660_4k`)).status, 503, '/api/stream.mp4 without go2rtc must return 503');
    assert.equal(await rawUpgradeStatus(serverPort, '/api/ws?src=tapo_c660_4k', baseUrl), 503, '/api/ws without go2rtc must return 503');

    // Origin & CSRF guards
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=720p', null), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=720p', 'https://evil.example'), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=720p', `https://127.0.0.1:${serverPort}`), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/ptz-ws', 'https://evil.example'), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=evil', baseUrl), 403);

    const postNoOrigin = await fetch(`${baseUrl}/api/ptz/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ xDeg: 0, yDeg: 0 }),
    });
    assert.equal(postNoOrigin.status, 403);
    const postBadCt = await fetch(`${baseUrl}/api/ptz/move`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.equal(postBadCt.status, 415);
    const postGood = await fetch(`${baseUrl}/api/ptz/move`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dx: 0, dy: 0 }),
    });
    assert.equal(postGood.status, 200);
    const postStop = await fetch(`${baseUrl}/api/ptz/stop`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(postStop.status, 200);

    // Preset endpoints: CSRF guard, and standalone (no HA) reports unavailable / 503
    const presetNoOrigin = await fetch(`${baseUrl}/api/ptz/preset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Overview' }),
    });
    assert.equal(presetNoOrigin.status, 403);
    const presetEvil = await fetch(`${baseUrl}/api/ptz/preset`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Overview' }),
    });
    assert.equal(presetEvil.status, 403);
    const presetBadJson = await fetch(`${baseUrl}/api/ptz/preset`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.equal(presetBadJson.status, 400);
    const presetNoHa = await fetch(`${baseUrl}/api/ptz/preset`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Overview' }),
    });
    assert.equal(presetNoHa.status, 503);
    assert.deepEqual(await (await fetch(`${baseUrl}/api/ptz/presets`)).json(), {
      ok: true, preset: 'Overview', available: false,
    });

    const statusRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    const statusJson = JSON.parse(statusText);
    assert.equal(statusJson.ok, true);
    assert.deepEqual(statusJson.features, {
      go2rtc: false,
      frigate: false,
      homeAssistant: false,
      haMqtt: false,
      haStreamHold: false,
      ptzDirect: true,
    });
    assert.equal(statusText.includes(MOCK_PASS), false, 'password leaked in /api/status');
    assert.equal(statusText.includes(MOCK_USER), false, 'username leaked in /api/status');
    assert.equal(/([0-9A-F]{2}[:-]){5}[0-9A-F]{2}/i.test(statusText), false, 'MAC address leaked in /api/status');

    // Standalone JPEG snapshots (720p H.264 & 4K HEVC) with ZERO go2rtc!
    for (const q of ['720p', '4k']) {
      const snapRes = await fetch(`${baseUrl}/snapshot.jpg?stream=${q}`);
      assert.equal(snapRes.status, 200, `/snapshot.jpg?stream=${q} must return 200 standalone`);
      assert.equal(snapRes.headers.get('content-type'), 'image/jpeg');
      const jpeg = Buffer.from(await snapRes.arrayBuffer());
      assert(jpeg.length > 2000, `standalone ${q} JPEG too small (${jpeg.length}B)`);
      assert.equal(jpeg[0], 0xff);
      assert.equal(jpeg[1], 0xd8);
      console.log(`  [PASS] Standalone /snapshot.jpg?stream=${q} captured valid JPEG (${jpeg.length}B, zero go2rtc)`);
    }
    console.log('  [PASS] Host/Origin/CSRF guards, go2rtc-disabled 503s, and /api/status redaction clean');

    console.log('\n=== 5. Optional Headless Chrome E2E Verification ===');
    const launch = resolveChromiumLaunch();
    if (!launch) {
      console.log('  [SKIP] Playwright not installed (set PLAYWRIGHT_PATH or install playwright to run browser E2E)');
    } else {
      browser = await launch.chromium.launch({
        ...(launch.executablePath ? { executablePath: launch.executablePath } : {}),
        headless: true,
        args: ['--no-sandbox', '--disable-gpu-sandbox', '--autoplay-policy=no-user-gesture-required'],
      });

      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message || String(e)));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });

      await page.goto(`${baseUrl}/?stream=720p`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const s = window.__viewerState?.();
        return s && s.framesDecoded >= 12 && s.framesPresented >= 10 && s.audioChunks >= 5;
      }, null, { timeout: 10_000 });

      // Verify standalone feature flags hide go2rtc & Frigate UI cleanly
      const uiFlags = await page.evaluate(() => ({
        features: window.__viewerState().features,
        btn1080Hidden: document.querySelector('button[data-stream="1080p"]').classList.contains('feature-hidden'),
        btnMseHidden: document.querySelector('button[data-stream="4k-mse"]').classList.contains('feature-hidden'),
        peopleHidden: document.getElementById('people-pill').classList.contains('feature-hidden'),
        presetHidden: document.getElementById('pad-preset').classList.contains('feature-hidden'),
      }));
      assert.equal(uiFlags.presetHidden, true, 'preset button hidden when the preset is unavailable');

      // hidePopout=1 (embedders with their own pop-out, e.g. the Lovelace card) hides the viewer's pop-out button
      {
        const embedPage = await context.newPage();
        const popoutDisplay = async (query) => {
          await embedPage.goto(`${baseUrl}/?stream=720p&${query}`, { waitUntil: 'domcontentloaded' });
          return embedPage.evaluate(() => getComputedStyle(document.getElementById('popout-btn')).display);
        };
        assert.notEqual(await popoutDisplay('embed=1'), 'none', 'embedded: pop-out shown by default');
        assert.equal(await popoutDisplay('embed=1&hidePopout=1'), 'none', 'embedded + hidePopout=1: pop-out hidden');
        assert.equal(await popoutDisplay('hidePopout=1'), 'none', 'standalone page never shows the embed pop-out');
        await embedPage.close();
        console.log('  [PASS] Chrome hidePopout=1 hides the embedded pop-out button (default unchanged)');
      }

      // A slow /api/status (> 800 ms) no longer leaves the go2rtc fallback and Frigate controls off for good
      {
        const slowPage = await context.newPage();
        await slowPage.route('**/api/status', async (route) => {
          const real = await (await fetch(`${baseUrl}/api/status`)).json();
          await sleep(1500);
          route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...real, features: { ...real.features, go2rtc: true, frigate: true } }) });
        });
        await slowPage.goto(`${baseUrl}/?stream=720p`, { waitUntil: 'domcontentloaded' });
        await slowPage.waitForFunction(() => window.__viewerState?.().features?.go2rtc === true, null, { timeout: 5_000 });
        assert.equal(await slowPage.evaluate(() => document.getElementById('people-pill').classList.contains('feature-hidden')), false);
        await slowPage.close();
        console.log('  [PASS] Chrome slow /api/status: features applied when the answer arrives');
      }

      // WebRTC fallback: go2rtc closes signaling once ICE connects; before the first frame has a size that close
      // must not be treated as a failure (no OFFLINE, no reconnect loop)
      {
        const rtcPage = await context.newPage();
        await rtcPage.route('**/api/status', async (route) => {
          const real = await (await fetch(`${baseUrl}/api/status`)).json();
          route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...real, features: { ...real.features, go2rtc: true } }) });
        });
        await rtcPage.addInitScript(() => {
          window.__signalingOpened = 0;
          const RealWS = window.WebSocket;
          class FakeSignalingWS {
            constructor(url) {
              this.url = url;
              this.readyState = 0;
              window.__signalingOpened++;
              setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 10);
            }
            send(data) {
              const msg = JSON.parse(data);
              if (msg.type === 'webrtc/offer') {
                setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: 'webrtc/answer', value: 'v=0' }) }), 10);
              }
            }
            close() {
              if (this.readyState === 3) return;
              this.readyState = 3;
              setTimeout(() => this.onclose?.({ code: 1000 }), 0);
            }
          }
          window.WebSocket = function (url, ...rest) {
            return String(url).includes('/api/ws?src=') ? new FakeSignalingWS(url) : new RealWS(url, ...rest);
          };
          Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
          window.RTCPeerConnection = class {
            constructor() { this.connectionState = 'new'; }
            addTransceiver() {}
            async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
            async setLocalDescription() {}
            async setRemoteDescription() {
              // ICE connects, but no video track has arrived yet (videoWidth stays 0)
              setTimeout(() => { this.connectionState = 'connected'; this.onconnectionstatechange?.(); }, 20);
            }
            async addIceCandidate() {}
            close() { this.connectionState = 'closed'; }
          };
        });
        await rtcPage.goto(`${baseUrl}/?stream=720p-webrtc`, { waitUntil: 'domcontentloaded' });
        await rtcPage.waitForFunction(() => window.__signalingOpened >= 1, null, { timeout: 5_000 });
        await sleep(3_500); // longer than the 2.5 s reconnect a spurious close would schedule
        assert.equal(await rtcPage.evaluate(() => window.__signalingOpened), 1, 'expected signaling close must not reconnect');
        assert.equal(/OFFLINE/.test(await rtcPage.locator('#mode-label').textContent()), false, 'must not show OFFLINE');
        await rtcPage.close();
        console.log('  [PASS] Chrome WebRTC: expected signaling close after ICE connect does not reconnect or show OFFLINE');
      }
      const stopBoxNoPreset = await page.locator('#pad-stop').boundingBox();

      // Preset available (HA mocked at the route level): button shows, STOP keeps its place, tap POSTs the name
      {
        const presetPage = await context.newPage();
        const presetBodies = [];
        await presetPage.route('**/api/ptz/presets', (route) => route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, preset: 'Overview', available: true }),
        }));
        await presetPage.route('**/api/ptz/preset', (route) => {
          presetBodies.push(route.request().postDataJSON());
          route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, preset: 'Overview', transport: 'ha' }) });
        });
        await presetPage.goto(`${baseUrl}/?stream=720p`, { waitUntil: 'domcontentloaded' });
        await presetPage.waitForFunction(() => !document.getElementById('pad-preset').classList.contains('feature-hidden'), null, { timeout: 5_000 });
        assert.equal(await presetPage.locator('#pad-preset span').textContent(), 'Overview');
        assert.deepEqual(await presetPage.locator('#pad-stop').boundingBox(), stopBoxNoPreset, 'STOP must not move when the preset button appears');
        // Short landscape phones: the button must stay tappable (not under the top HUD bar)
        for (const vp of [{ width: 667, height: 375 }, { width: 844, height: 340 }]) {
          await presetPage.setViewportSize(vp);
          const hit = await presetPage.evaluate(() => {
            const r = document.getElementById('pad-preset').getBoundingClientRect();
            return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('#pad-preset') !== null;
          });
          assert.equal(hit, true, `preset button covered at ${vp.width}x${vp.height}`);
        }
        await presetPage.setViewportSize({ width: 1280, height: 800 });
        await presetPage.click('#pad-preset');
        await presetPage.waitForFunction(() => /Overview/.test(document.getElementById('toast').textContent) && !document.getElementById('pad-preset').disabled, null, { timeout: 3_000 });
        assert.deepEqual(presetBodies, [{ name: 'Overview' }]);
        await presetPage.close();
        console.log('  [PASS] Chrome preset button: shown when available, STOP position stable, POSTs {name:"Overview"}');
      }
      assert.equal(uiFlags.features.go2rtc, false);
      assert.equal(uiFlags.features.frigate, false);
      assert.equal(uiFlags.btn1080Hidden, true);
      assert.equal(uiFlags.btnMseHidden, true);
      assert.equal(uiFlags.peopleHidden, true);

      // AudioWorklet unmute verification
      const preUnmute = await page.evaluate(() => window.__tapoStats?.renderedSamples ?? -1);
      assert.equal(preUnmute, 0);
      await page.click('#mute-btn');
      await page.waitForFunction(() => {
        const t = window.__tapoStats;
        return t && t.audioContextState === 'running' && t.renderedSamples > 0 && t.outputPeakAbs > 0.05;
      }, null, { timeout: 5_000 });

      const st720 = await page.evaluate(() => {
        const s = window.__viewerState();
        const t = window.__tapoStats;
        const canvas = document.getElementById('canvas');
        const ctx = canvas.getContext('2d');
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let nonBlack = 0;
        let samples = 0;
        for (let i = 0; i < img.length; i += 4 * 47) {
          const y = img[i] * 0.299 + img[i + 1] * 0.587 + img[i + 2] * 0.114;
          if (y > 8) nonBlack++;
          samples++;
        }
        return {
          ...s,
          audioMode: t.audioMode,
          renderedSamples: t.renderedSamples,
          outputPeakAbs: t.outputPeakAbs,
          nonBlackRatio: samples > 0 ? nonBlack / samples : 0,
        };
      });
      assert.equal(st720.mode, '720p');
      assert.equal(st720.canvasVisible, true);
      assert.equal(st720.width, 1280);
      assert.equal(st720.height, 720);
      assert(st720.nonBlackRatio > 0.3);
      console.log(
        `  [PASS] Chrome 720p WebCodecs + Audio (${st720.audioMode}): ${st720.framesDecoded} frames, ` +
        `renderedSamples=${st720.renderedSamples}, outputPeakAbs=${st720.outputPeakAbs.toFixed(3)}`
      );

      // 1.6x Digital Micro-Pan + edge-push binary WS PTZ
      await page.click('button[data-zoom="1.6"]');
      await sleep(80);
      const stickBox = await page.locator('#stick-base').boundingBox();
      assert(stickBox);
      const sx = stickBox.x + stickBox.width / 2;
      const sy = stickBox.y + stickBox.height / 2;
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      await page.mouse.move(sx + 52, sy - 10, { steps: 6 });
      await sleep(650);
      const midPanState = await page.evaluate(() => window.__viewerState());
      await page.mouse.up();
      await sleep(100);
      assert(Math.abs(midPanState.zoom - 1.6) < 0.05);
      assert(midPanState.panX > 0.03);
      assert.equal(midPanState.lastPtzAck?.ok, true);
      assert.equal(midPanState.lastPtzAck?.transport, 'direct-443');
      assert(midPanState.lastPtzAck.rttMs < 50);
      console.log(
        `  [PASS] Chrome 1.6x Digital Micro-Pan (panX=${midPanState.panX.toFixed(3)}) + binary WS PTZ (rtt=${midPanState.lastPtzAck.rttMs}ms)`
      );

      // Staleness freeze detection + recovery
      mockTapo.setPaused(true);
      await page.waitForFunction(() => window.__tapoStats?.stale === true, null, { timeout: 6_500 });
      mockTapo.setPaused(false);
      await page.waitForFunction(() => window.__tapoStats?.stale === false, null, { timeout: 5_000 });
      console.log('  [PASS] Chrome staleness watchdog detected freeze & recovered cleanly');

      // Visibility hidden teardown + visible reconnect
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(() => window.__tapoStats?.pausedByVisibility === true && window.__tapoStats?.wsOpen === false, null, { timeout: 3_000 });
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(() => window.__tapoStats?.pausedByVisibility === false && window.__tapoStats?.wsOpen === true && window.__tapoStats?.framesPresented >= 2, null, { timeout: 6_000 });
      console.log('  [PASS] Chrome visibility battery saver tore down & reconnected cleanly');

      // Open '/' (4K Ultra in standalone mode without go2rtc) -> auto-fallback to 720p WebCodecs on non-HEVC Linux Chrome
      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const s = window.__viewerState?.();
        return s && s.framesDecoded >= 3 && s.wsOpen;
      }, null, { timeout: 8_000 });
      const st4k = await page.evaluate(() => window.__viewerState());
      console.log(`  [PASS] Chrome '/' standalone mode active on ${st4k.mode} (${st4k.framesDecoded} decoded frames, 0 errors)`);

      assert.equal(pageErrors.length, 0, `pageerrors: ${pageErrors.join('; ')}`);
      assert.equal(consoleErrors.length, 0, `console errors: ${consoleErrors.join('; ')}`);
      await context.close();
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverProc && serverProc.exitCode === null) {
      const srvPid = serverProc.pid;
      const exitP = new Promise((res) => serverProc.once('exit', res));
      serverProc.kill('SIGTERM');
      await Promise.race([exitP, sleep(3500, undefined, { ref: false })]);
      if (serverProc.exitCode === null) {
        serverProc.kill('SIGKILL');
        await Promise.race([exitP, sleep(1000, undefined, { ref: false })]);
      }
      assert.equal(countChildDaemons(srvPid), 0, 'orphan child processes left behind by server.mjs');
    }
    if (mockTapo) await mockTapo.close();
    try { fs.unlinkSync(tmpH264Mp4); } catch {}
    try { fs.unlinkSync(tmpHevcMp4); } catch {}
    try { fs.unlinkSync(tmpEnv); } catch {}
  }

  console.log('\nALL SERVER E2E CHECKS PASSED (0 errors, 0 orphans).');
}

main().catch((err) => {
  console.error('\nE2E FAILED:', err);
  process.exit(1);
});
