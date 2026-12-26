#!/usr/bin/env node
/**
 * Full Offline End-to-End Browser Verification Suite for Front Door Viewer
 *
 * Verifies every invariant including R1, R4, R6, R8, R10, R11:
 * - Security: Host/Origin/CSRF/JSON 403/415, SSE route removed (404, R8), playback-only MSE bridge
 *   rejecting non-MSE commands & stripping extra query params (R6), allowlists, zero secret/MAC leaks.
 * - 5MP (2560x1920) WebCodecs VideoDecoder canvas rendering + AAC AudioDecoder -> AudioWorklet non-silent audio.
 * - R10: Sustained non-silent ADTS fallback audio at 48kHz when `window.AudioDecoder` is unavailable!
 * - R4: Intervening HA `privacy_mode` change cancels pending 2-tap confirmation (cannot invert target!).
 * - R1: Immediate upstream FLV & HA teardown when sole tab hides; 2nd visible tab uninterrupted while 1st hides!
 * - R11: Real fragmented MP4 (fMP4) fixture over MSE verifying advancing video frames & real 640x480 dimensions!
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
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { upgradeWebSocket } from '../raw_ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PLAYWRIGHT_PATH = (process.env.PLAYWRIGHT_PATH || '').trim();
const MOCK_USER = 'mockreolink';
const MOCK_PASS = 'mockdoorbellpass99';

function buildFlvTag(tagType, tsMs, payload) {
  const buf = Buffer.allocUnsafe(11 + payload.length + 4);
  buf[0] = tagType & 0x1f;
  buf[1] = (payload.length >> 16) & 0xff;
  buf[2] = (payload.length >> 8) & 0xff;
  buf[3] = payload.length & 0xff;
  buf[4] = (tsMs >> 16) & 0xff;
  buf[5] = (tsMs >> 8) & 0xff;
  buf[6] = tsMs & 0xff;
  buf[7] = (tsMs >>> 24) & 0xff;
  buf[8] = 0; buf[9] = 0; buf[10] = 0;
  payload.copy(buf, 11);
  buf.writeUInt32BE(11 + payload.length, 11 + payload.length);
  return buf;
}

function generate5MpFlvTags() {
  const flvBuf = execFileSync(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=2560x1920:rate=20:duration=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=1.5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'high', '-level:v', '5.1', '-g', '20', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '32k',
    '-f', 'flv', 'pipe:1',
  ], { maxBuffer: 64 * 1024 * 1024 });

  const hdrLen = flvBuf.readUInt32BE(5);
  let off = hdrLen + 4;
  const tags = [];
  while (off + 11 <= flvBuf.length) {
    const tagType = flvBuf[off] & 0x1f;
    const dataSize = (flvBuf[off + 1] << 16) | (flvBuf[off + 2] << 8) | flvBuf[off + 3];
    const tsMs = ((flvBuf[off + 7] << 24) | (flvBuf[off + 4] << 16) | (flvBuf[off + 5] << 8) | flvBuf[off + 6]) >>> 0;
    if (off + 11 + dataSize + 4 > flvBuf.length) break;
    tags.push({ tagType, tsMs, payload: Buffer.from(flvBuf.subarray(off + 11, off + 11 + dataSize)) });
    off += 11 + dataSize + 4;
  }
  return tags;
}

function generateFmp4Fixture() {
  // Real fragmented MP4 (640x480 H.264 Baseline/Constrained + AAC-LC 16kHz) for R11 MSE verification
  return execFileSync(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=15:duration=2.0',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=2.0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline', '-level:v', '3.0', '-g', '15', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '32k',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', 'pipe:1',
  ], { maxBuffer: 16 * 1024 * 1024 });
}

function startMockFlvServer(tags) {
  const flvHdr = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);
  const seqVideo = tags.find((t) => t.tagType === 9 && t.payload[1] === 0);
  const seqAudio = tags.find((t) => t.tagType === 8 && t.payload[1] === 0);
  const mediaTags = tags.filter((t) => (t.tagType === 9 && t.payload[1] === 1) || (t.tagType === 8 && t.payload[1] === 1));
  let paused = false;
  const sockets = new Set();
  const timers = new Set();

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname !== '/flv' || u.searchParams.get('user') !== MOCK_USER || u.searchParams.get('password') !== MOCK_PASS) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    sockets.add(res.socket);
    res.socket.on('close', () => sockets.delete(res.socket));
    res.writeHead(200, { 'Content-Type': 'video/x-flv' });
    res.write(flvHdr);
    res.write(buildFlvTag(9, 0, seqVideo.payload));
    res.write(buildFlvTag(8, 0, seqAudio.payload));

    let idx = 0;
    let loop = 0;
    const span = Math.max(1500, mediaTags[mediaTags.length - 1]?.tsMs || 1500);
    const sendTick = () => {
      if (paused || res.destroyed || res.writableEnded) return;
      for (let k = 0; k < 2; k++) {
        const t = mediaTags[idx % mediaTags.length];
        const ts = (t.tsMs + loop * span) >>> 0;
        res.write(buildFlvTag(t.tagType, ts, t.payload));
        idx++;
        if (idx % mediaTags.length === 0) loop++;
      }
    };
    sendTick();
    const timer = setInterval(sendTick, 30);
    timers.add(timer);
    res.on('close', () => { clearInterval(timer); timers.delete(timer); });
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        port: srv.address().port,
        setPaused: (v) => { paused = !!v; },
        activeConnections: () => sockets.size,
        close: () => new Promise((r) => {
          for (const t of timers) clearInterval(t);
          for (const s of sockets) { try { s.destroy(); } catch {} }
          srv.close(() => r());
        }),
      });
    });
  });
}

function startMockHaFrigateAndGo2rtc(fmp4Buf) {
  const haStates = {
    'binary_sensor.reolink_video_doorbell_poe_visitor': { state: 'on', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_person': { state: 'on', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_motion': { state: 'on', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_pet': { state: 'off', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_vehicle': { state: 'off', attributes: {} },
    'sensor.reolink_video_doorbell_poe_day_night_state': { state: 'day', attributes: {} },
    'select.reolink_video_doorbell_poe_day_night_mode': { state: 'auto', attributes: { options: ['auto', 'color', 'blackwhite'] } },
    'select.reolink_video_doorbell_poe_status_led': { state: 'alwaysonatnight', attributes: { options: ['stayoff', 'auto', 'alwaysonatnight', 'alwayson'] } },
    'select.reolink_video_doorbell_poe_play_quick_reply_message': {
      state: 'unknown',
      attributes: { options: ['Hi, please leave the package at the door.'] },
    },
    'switch.reolink_video_doorbell_poe_infra_red_lights_in_night_mode': { state: 'on', attributes: {} },
    'switch.reolink_video_doorbell_poe_doorbell_button_sound': { state: 'on', attributes: {} },
    'switch.reolink_video_doorbell_poe_record_audio': { state: 'on', attributes: {} },
    'switch.reolink_video_doorbell_poe_privacy_mode': { state: 'off', attributes: {} },
    'switch.reolink_video_doorbell_poe_siren_on_event': { state: 'off', attributes: {} },
    'number.reolink_chime_volume': { state: '4', attributes: {} },
    'number.reolink_chime_silent_time': { state: '0', attributes: {} },
    'sensor.front_door_last_recognized_face': { state: 'Owner', attributes: {} },
    'sensor.front_door_sound_level': { state: '-58', attributes: {} },
  };
  let haStateReads = 0;
  let haSwitchWriteLog = [];
  let haRevokes = 0;
  let haOffline = false;
  let go2rtcErrorPayload = null;

  const haSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (haOffline && req.url.startsWith('/api/')) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (req.url === '/auth/login_flow') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ flow_id: 'f1', data_schema: [{ name: 'user', options: [['u1', 'Owner']] }] }));
        return;
      }
      if (req.url === '/auth/login_flow/f1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'http://127.0.0.1/?code=xyz' }));
        return;
      }
      if (req.url === '/auth/token') {
        if (bodyStr.includes('action=revoke')) haRevokes++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'acc', refresh_token: 'ref', expires_in: 1800 }));
        return;
      }
      if (req.url.startsWith('/api/states/')) {
        haStateReads++;
        const eid = decodeURIComponent(req.url.slice('/api/states/'.length));
        const st = haStates[eid];
        if (!st) { res.writeHead(404); res.end('{}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ entity_id: eid, ...st }));
        return;
      }
      if (req.url.startsWith('/api/services/switch/')) {
        const b = JSON.parse(bodyStr);
        const turnOn = req.url.endsWith('turn_on');
        haSwitchWriteLog.push({ entity_id: b.entity_id, on: turnOn });
        if (haStates[b.entity_id]) haStates[b.entity_id].state = turnOn ? 'on' : 'off';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
        return;
      }
      if (req.url === '/api/services/select/select_option') {
        const b = JSON.parse(bodyStr);
        if (haStates[b.entity_id] && b.entity_id !== 'select.reolink_video_doorbell_poe_play_quick_reply_message') {
          haStates[b.entity_id].state = b.option;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
        return;
      }
      res.writeHead(404); res.end('not found');
    });
  });

  const tinyJpg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64'
  );
  const frigateWsClients = new Set();
  const frigateSrv = http.createServer((req, res) => {
    if (req.url.startsWith('/api/config')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        cameras: {
          front_door: {
            zones: {
              zone_1: { friendly_name: 'Zone 1', coordinates: '0.1,0.5,0.4,0.5,0.4,0.9,0.1,0.9' },
              zone_2: { friendly_name: 'Zone 2', coordinates: '0.3,0.4,0.6,0.4,0.7,0.9,0.3,0.9' },
            },
          },
        },
      }));
      return;
    }
    if (req.url.startsWith('/api/events')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { id: 'ev1', label: 'person', sub_label: ['Owner', 0.96], zones: ['doorstep'], data: { box: [0.22, 0.40, 0.20, 0.45], score: 0.93 } },
      ]));
      return;
    }
    if (req.url.startsWith('/api/front_door/latest.jpg')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(tinyJpg);
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  frigateSrv.on('upgrade', (req, sock, head) => {
    const ws = upgradeWebSocket(req, sock, head);
    if (!ws) return;
    frigateWsClients.add(ws);
    ws.onClose(() => frigateWsClients.delete(ws));
  });

  // Mock go2rtc MSE server serving real fMP4 fixture and recording received URLs/messages (R6, R11)
  const go2rtcClients = new Set();
  const go2rtcUrls = [];
  const go2rtcReceivedMsgs = [];
  const go2rtcSrv = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });
  go2rtcSrv.on('upgrade', (req, sock, head) => {
    go2rtcUrls.push(req.url);
    const ws = upgradeWebSocket(req, sock, head);
    if (!ws) return;
    go2rtcClients.add(ws);
    ws.onMessage((data, isBinary) => {
      go2rtcReceivedMsgs.push({ isBinary, data: isBinary ? `<bin:${data.length}>` : data });
      if (!isBinary) {
        try {
          const msg = JSON.parse(data);
          if (msg.type === 'mse') {
            if (go2rtcErrorPayload) {
              ws.sendText(JSON.stringify({ type: 'error', value: go2rtcErrorPayload }));
              return;
            }
            ws.sendText(JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"' }));
            // Send the full fragmented MP4 fixture in chunks
            const chunkSize = 32768;
            for (let off = 0; off < fmp4Buf.length; off += chunkSize) {
              ws.sendBinary(fmp4Buf.subarray(off, Math.min(fmp4Buf.length, off + chunkSize)));
            }
          }
        } catch {}
      }
    });
    ws.onClose(() => go2rtcClients.delete(ws));
  });

  return Promise.all([
    new Promise((r) => haSrv.listen(0, '127.0.0.1', () => r(haSrv.address().port))),
    new Promise((r) => frigateSrv.listen(0, '127.0.0.1', () => r(frigateSrv.address().port))),
    new Promise((r) => go2rtcSrv.listen(0, '127.0.0.1', () => r(go2rtcSrv.address().port))),
  ]).then(([haPort, frigatePort, go2rtcPort]) => ({
    haPort,
    frigatePort,
    go2rtcPort,
    setHaState: (eid, st) => { if (haStates[eid]) haStates[eid].state = st; },
    setHaOffline: (v) => { haOffline = !!v; },
    setGo2rtcError: (msg) => { go2rtcErrorPayload = msg; },
    getStats: () => ({
      haStateReads,
      haSwitchWriteLog,
      haRevokes,
      frigateWsCount: frigateWsClients.size,
      go2rtcUrls,
      go2rtcReceivedMsgs,
    }),
    close: async () => {
      for (const ws of frigateWsClients) { try { ws.close(); } catch {} }
      for (const ws of go2rtcClients) { try { ws.close(); } catch {} }
      await Promise.all([
        new Promise((r) => haSrv.close(() => r())),
        new Promise((r) => frigateSrv.close(() => r())),
        new Promise((r) => go2rtcSrv.close(() => r())),
      ]);
    },
  }));
}

function rawUpgradeStatus(port, reqPath, origin = null, hostHeader = null) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const originHdr = origin ? `Origin: ${origin}\r\n` : '';
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
        `Host: ${hostHeader || `127.0.0.1:${port}`}\r\n` +
        originHdr +
        `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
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

async function main() {
  console.log('=== 1. Generating 5MP FLV + Real Fragmented MP4 (fMP4) Fixtures ===');
  const tags = generate5MpFlvTags();
  const fmp4Buf = generateFmp4Fixture();
  assert(tags.length > 30 && fmp4Buf.length > 10_000);

  const tmpCfg = path.join(os.tmpdir(), `front-door-e2e-cfg-${process.pid}.yaml`);
  let mockFlv = null;
  let mocks = null;
  let serverProc = null;
  let browser = null;

  try {
    mockFlv = await startMockFlvServer(tags);
    mocks = await startMockHaFrigateAndGo2rtc(fmp4Buf);

    fs.writeFileSync(
      tmpCfg,
      `go2rtc:\n  streams:\n    front_door:\n      - rtsp://${MOCK_USER}:${MOCK_PASS}@127.0.0.1:554/Preview_01_main#backchannel=0\n`,
      { mode: 0o600 }
    );

    console.log('\n=== 2. Starting Isolated server.mjs (Default Zero-Idle Mode) ===');
    serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.mjs')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PORT: '0',
        BIND_HOST: '127.0.0.1',
        FRIGATE_CONFIG: tmpCfg,
        CAMERA_HOST: '127.0.0.1',
        CAMERA_PORT: String(mockFlv.port),
        HA_URL: `http://127.0.0.1:${mocks.haPort}`,
        FRIGATE_HTTP: `http://127.0.0.1:${mocks.frigatePort}`,
        FRIGATE_WS: `ws://127.0.0.1:${mocks.frigatePort}/ws`,
        GO2RTC_HTTP_PORT: String(mocks.go2rtcPort),
      },
    });

    const serverPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server startup timeout')), 8000);
      let out = '', errOut = '';
      serverProc.stdout.on('data', (d) => {
        out += d.toString();
        const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(timer); resolve(parseInt(m[1], 10)); }
      });
      serverProc.stderr.on('data', (d) => { errOut += d.toString(); });
      serverProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited (${code}): ${errOut}`)); });
    });
    const baseUrl = `http://127.0.0.1:${serverPort}`;
    console.log(`  Isolated viewer listening on ${baseUrl}`);

    console.log('\n=== 3. Security, R6 Playback-Only Bridge, R8 SSE Removal & Redaction ===');
    assert.equal((await fetch(`${baseUrl}/api/config`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/doorbell/events`)).status, 404, 'R8: unused SSE route must be removed');
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=main', null), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=main', 'https://evil.example'), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=main', `https://127.0.0.1:${serverPort}`), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=evil', baseUrl), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/ws?src=tapo_c660', baseUrl), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/state-ws', 'https://evil.example'), 403);
    assert.equal(await rawUpgradeStatus(serverPort, '/api/raw-ws?stream=main', baseUrl, 'evil.example:8866'), 403);

    // R6: Playback-only /api/ws strips extra query params and rejects non-MSE client messages (e.g. webrtc/offer)
    const r6CloseCode = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${serverPort}/api/ws?src=front_door&injected=1`, {
        headers: { Origin: baseUrl },
      });
      const t = setTimeout(() => reject(new Error('R6 close timeout')), 3000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'webrtc/offer', value: 'v=0' }));
      ws.onclose = (ev) => { clearTimeout(t); resolve(ev.code); };
      ws.onerror = () => {};
    });
    assert.equal(r6CloseCode, 1008, `R6: non-MSE message must close with 1008, got ${r6CloseCode}`);
    await sleep(80);
    assert(mocks.getStats().go2rtcUrls.every((u) => u === '/api/ws?src=front_door'), `R6: upstream URL leaked params: ${JSON.stringify(mocks.getStats().go2rtcUrls)}`);
    assert.equal(mocks.getStats().go2rtcReceivedMsgs.length, 0, 'R6: non-MSE message must never reach go2rtc');

    // Round 2 R7: Upstream MSE error containing credentials must be redacted to fixed message
    mocks.setGo2rtcError('rtsp://admin:leakedsecret99@192.0.2.182:554/Preview_01_main dial failed');
    const redactedErrMsg = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${serverPort}/api/ws?src=front_door`, {
        headers: { Origin: baseUrl },
      });
      const t = setTimeout(() => { ws.close(); reject(new Error('R7 error timeout')); }, 3000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'mse', value: 'avc1.42E01E,mp4a.40.2' }));
      ws.onmessage = (ev) => {
        clearTimeout(t);
        ws.close();
        resolve(typeof ev.data === 'string' ? ev.data : '');
      };
      ws.onerror = () => {};
    });
    mocks.setGo2rtcError(null);
    assert.equal(redactedErrMsg.includes('leakedsecret99'), false, 'Round 2 R7: upstream credential leaked in MSE error');
    assert.equal(JSON.parse(redactedErrMsg).value, 'MSE stream unavailable');

    assert.equal((await fetch(`${baseUrl}/api/doorbell/control`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ control: 'ir_lights', value: false }),
    })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/doorbell/control`, {
      method: 'POST', headers: { Origin: baseUrl, 'Content-Type': 'text/plain' }, body: '{}',
    })).status, 415);
    assert.equal((await fetch(`${baseUrl}/api/doorbell/control`, {
      method: 'POST', headers: { Origin: baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify({ control: 'siren', value: true, confirm: true }),
    })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/doorbell/control`, {
      method: 'POST', headers: { Origin: baseUrl, 'Content-Type': 'application/json' }, body: JSON.stringify({ control: 'privacy_mode', value: true }),
    })).status, 400);

    const statusText = await (await fetch(`${baseUrl}/api/status`)).text();
    assert.equal(statusText.includes(MOCK_USER), false);
    assert.equal(statusText.includes(MOCK_PASS), false);
    assert.equal(/([0-9A-F]{2}[:-]){5}[0-9A-F]{2}/i.test(statusText), false);
    console.log('  [PASS] Security, R6 playback-only MSE bridge, R8 SSE removed, redaction clean');

    console.log('\n=== 4. Headless Chrome E2E: 5MP WebCodecs + AAC + R4 Confirm Race + R1 Multi-Tab Idle + R10 ADTS + R11 fMP4 MSE ===');
    const require = createRequire(import.meta.url);
    let pw = null;
    for (const mod of PLAYWRIGHT_PATH ? [PLAYWRIGHT_PATH, 'playwright'] : ['playwright']) {
      try { pw = require(mod); break; } catch {}
    }
    if (!pw?.chromium) {
      console.log('  [SKIP] Playwright not installed (set PLAYWRIGHT_PATH or install playwright to run Chrome E2E)');
      return;
    }
    const { chromium } = pw;
    browser = await chromium.launch({
      ...(fs.existsSync(CHROME_BIN) ? { executablePath: CHROME_BIN } : {}),
      headless: true,
      args: ['--no-sandbox', '--disable-gpu-sandbox', '--autoplay-policy=no-user-gesture-required'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      const OrigWS = window.WebSocket;
      window.__testWsList = [];
      window.WebSocket = function (...args) {
        const ws = new OrigWS(...args);
        window.__testWsList.push(ws);
        return ws;
      };
      window.WebSocket.prototype = OrigWS.prototype;
      Object.assign(window.WebSocket, OrigWS);
    });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    let browserControlPostCount = 0;
    page.on('pageerror', (e) => pageErrors.push(e.message || String(e)));
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/doorbell/control')) {
        browserControlPostCount++;
      }
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const s = window.__viewerState?.();
      return s && s.framesDecoded >= 8 && s.framesPresented >= 6 && s.audioChunks >= 4 && s.haConnected && s.objectCount >= 1;
    }, null, { timeout: 12_000 });

    await page.click('#mute-btn');
    await page.waitForFunction(() => {
      const s = window.__frontDoorStats;
      return s && s.audioContextState === 'running' && s.audioFramesDecoded >= 3 && s.renderedSamples > 0 && s.outputPeakAbs > 0.05;
    }, null, { timeout: 6_000 });

    const st5mp = await page.evaluate(() => {
      const s = window.__viewerState();
      const canvas = document.getElementById('canvas');
      const ctx = canvas.getContext('2d');
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonBlack = 0, samples = 0;
      for (let i = 0; i < img.length; i += 4 * 53) {
        if (img[i] * 0.299 + img[i + 1] * 0.587 + img[i + 2] * 0.114 > 8) nonBlack++;
        samples++;
      }
      return { ...s, nonBlackRatio: samples > 0 ? nonBlack / samples : 0 };
    });
    assert.equal(st5mp.width, 2560);
    assert.equal(st5mp.height, 1920);
    assert(st5mp.nonBlackRatio > 0.3 && st5mp.outputPeakAbs > 0.05 && st5mp.decodeErrorCount === 0);
    console.log(`  [PASS] 5MP WebCodecs (${st5mp.width}x${st5mp.height}) + ${st5mp.audioMode} peak=${st5mp.outputPeakAbs.toFixed(3)}`);

    // R4: Privacy 2-tap confirm cancellation on intervening HA state change!
    await page.click('#controls-btn');
    await page.click('#toggle-privacy'); // 1st tap while privacy_mode='off' -> arms "Tap to ENABLE"
    const armedTxt = await page.locator('#toggle-privacy').textContent();
    assert(armedTxt.includes('ENABLE'), `expected armed ENABLE prompt, got "${armedTxt}"`);
    // External HA state flips to 'on' BEFORE second tap!
    mocks.setHaState('switch.reolink_video_doorbell_poe_privacy_mode', 'on');
    await page.waitForFunction(() => document.getElementById('toggle-privacy').textContent === 'ON (Masked)', null, { timeout: 5000 });
    const writesBeforeSecondTap = mocks.getStats().haSwitchWriteLog.length;
    await page.click('#toggle-privacy'); // Must ONLY arm "Tap to DISABLE", NEVER immediately fire!
    await sleep(150);
    assert.equal(mocks.getStats().haSwitchWriteLog.length, writesBeforeSecondTap, 'R4: cancelled confirmation must NOT write on tap');
    const rearmedTxt = await page.locator('#toggle-privacy').textContent();
    assert(rearmedTxt.includes('DISABLE'), `expected fresh DISABLE arm, got "${rearmedTxt}"`);
    // Round 2 R3: HA disconnect cancels armed privacy confirmation and prevents acting on stale cached state!
    mocks.setHaOffline(true);
    await page.waitForFunction(() => document.getElementById('toggle-privacy').textContent === '—', null, { timeout: 5000 });
    const writesWhileOffline = mocks.getStats().haSwitchWriteLog.length;
    await page.click('#toggle-privacy');
    await sleep(150);
    assert.equal(mocks.getStats().haSwitchWriteLog.length, writesWhileOffline, 'Round 2 R3: must not arm or write privacy when HA offline');
    mocks.setHaOffline(false);
    await page.waitForFunction(() => window.__viewerState?.()?.haConnected === true, null, { timeout: 5000 });
    // Round 3 R1 + Round 4 R2: Closing browser WS AND tapping #toggle-privacy in the EXACT SAME task (while WS is CLOSING, before onclose fires)
    // must NOT fall back to HTTP POST and must issue 0 control writes!
    await page.click('#toggle-privacy'); // arms fresh confirmation while connected
    const armedBeforeWsDrop = await page.locator('#toggle-privacy').textContent();
    assert(armedBeforeWsDrop.includes('Tap to'), `expected armed prompt before WS drop, got "${armedBeforeWsDrop}"`);
    const writesBeforeWsDrop = mocks.getStats().haSwitchWriteLog.length;
    const postsBeforeWsDrop = browserControlPostCount;
    await page.evaluate(() => {
      for (const ws of window.__testWsList || []) {
        if (ws.readyState === WebSocket.OPEN) ws.close();
      }
      // Same JS turn while socket is CLOSING (before onclose event fires!)
      document.getElementById('toggle-privacy').click();
    });
    await sleep(200);
    assert.equal(browserControlPostCount, postsBeforeWsDrop, 'Round 5 R3: same-task close+tap must issue 0 browser POST /api/doorbell/control requests');
    assert.equal(mocks.getStats().haSwitchWriteLog.length, writesBeforeWsDrop, 'Round 4 R2: same-task close+tap must NOT fire HTTP fallback write');
    await page.waitForFunction(() => document.getElementById('toggle-privacy').textContent === '—' && window.__frontDoorStats?.wsOpen === false, null, { timeout: 3000 });
    await page.click('#toggle-privacy'); // still blocked after onclose
    await sleep(150);
    assert.equal(browserControlPostCount, postsBeforeWsDrop, 'Round 5 R3: post-close tap must issue 0 browser POST /api/doorbell/control requests');
    assert.equal(mocks.getStats().haSwitchWriteLog.length, writesBeforeWsDrop, 'Round 3 R1: closed WS must invalidate state and block stale HTTP fallback write');
    // Wait for automatic reconnect + fresh HA state snapshot before continuing
    await page.waitForFunction(() => window.__viewerState?.()?.haConnected === true && window.__frontDoorStats?.wsOpen === true, null, { timeout: 6000 });
    await page.click('#controls-btn'); // close drawer
    console.log('  [PASS] R4, Round 2 R3, Round 3 R1 & Round 4 R2: Privacy confirm blocked on HA change, disconnect, same-task WS CLOSING, and WS close');

    // R1: Visibility hidden on sole tab IMMEDIATELY closes upstream FLV & stops HA polls!
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.__frontDoorStats?.wsOpen === false, null, { timeout: 3000 });
    await sleep(150);
    assert.equal(mockFlv.activeConnections(), 0, 'R1: upstream FLV socket must close immediately when sole tab hides');
    assert.equal(mocks.getStats().frigateWsCount, 0, 'R1: Frigate WS must close immediately when sole tab hides');
    const readsAtHidden = mocks.getStats().haStateReads;
    await sleep(400);
    assert.equal(mocks.getStats().haStateReads, readsAtHidden, 'R1: zero HA polls while tab stays hidden');

    // Restore tab 1 AND open tab 2 -> hide tab 1 -> verify tab 2 remains completely uninterrupted!
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => window.__frontDoorStats?.framesPresented >= 2, null, { timeout: 6000 });

    const page2 = await context.newPage();
    await page2.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await page2.waitForFunction(() => (window.__frontDoorStats?.framesPresented || 0) >= 4, null, { timeout: 6000 });
    const p2Before = await page2.evaluate(() => window.__frontDoorStats.framesPresented);
    // Hide tab 1 while tab 2 is visible
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
    assert.equal(mockFlv.activeConnections(), 1, 'R1: upstream FLV must stay alive for visible 2nd tab');
    const p2After = await page2.evaluate(() => window.__frontDoorStats.framesPresented);
    assert(p2After > p2Before, `R1: 2nd visible tab must keep advancing frames (${p2Before} -> ${p2After})`);
    await page2.close();
    await sleep(150);
    assert.equal(mockFlv.activeConnections(), 0, 'R1: upstream FLV must close once 2nd tab closes');
    console.log('  [PASS] R1: Immediate zero-idle upstream teardown verified + 2nd visible tab uninterrupted');

    // R10: Sustained non-silent ADTS fallback audio when window.AudioDecoder is unavailable!
    const adtsCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await adtsCtx.addInitScript(() => { delete window.AudioDecoder; });
    const adtsPage = await adtsCtx.newPage();
    adtsPage.on('pageerror', (e) => pageErrors.push(e.message || String(e)));
    adtsPage.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    await adtsPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await adtsPage.waitForFunction(() => (window.__frontDoorStats?.framesPresented || 0) >= 4, null, { timeout: 8000 });
    await adtsPage.click('#mute-btn');
    await adtsPage.waitForFunction(() => {
      const s = window.__frontDoorStats;
      return s && s.audioMode === 'adts-worklet' && s.audioFramesDecoded >= 5 && s.renderedSamples >= 6000 && s.outputPeakAbs > 0.05;
    }, null, { timeout: 8000 });
    const stAdts = await adtsPage.evaluate(() => window.__viewerState());
    console.log(`  [PASS] R10: ADTS fallback (${stAdts.audioMode}) decoded ${stAdts.audioFramesDecoded} frames, rendered=${stAdts.renderedSamples} samples, peak=${stAdts.outputPeakAbs.toFixed(3)}`);
    await adtsCtx.close();

    // R11: Real fMP4 fixture over playback-only MSE bridge verifying advancing presented frames & real 640x480 dimensions!
    const msePage = await context.newPage();
    msePage.on('pageerror', (e) => pageErrors.push(e.message || String(e)));
    msePage.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    await msePage.goto(`${baseUrl}/?stream=main-mse`, { waitUntil: 'domcontentloaded' });
    await msePage.waitForFunction(() => {
      const s = window.__viewerState?.();
      return s && s.mode === 'main-mse' && s.videoVisible === true && s.framesPresented >= 3 && s.width === 640 && s.height === 480;
    }, null, { timeout: 10_000 });
    const stMse = await msePage.evaluate(() => window.__viewerState());
    console.log(`  [PASS] R11: Real fMP4 MSE playback verified (${stMse.width}x${stMse.height}, framesPresented=${stMse.framesPresented})`);
    await msePage.close();

    // R12: A page that keeps the viewer hidden can show it with video already playing, and a visible
    // viewer draws each picture once instead of on every screen refresh.
    const parentSrv = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      `<body style="margin:0"><iframe id="cam" src="${baseUrl}/?bare=1" style="border:0;width:640px;height:480px;visibility:hidden"></iframe>
      <script>window.states=[];addEventListener('message',(e)=>{if(e.data?.type==='viewer:state')states.push(e.data.live)});</script>`));
    await new Promise((r) => parentSrv.listen(0, '127.0.0.1', r));
    try {
      const wallPage = await context.newPage();
      wallPage.on('pageerror', (e) => pageErrors.push(e.message || String(e)));
      await wallPage.addInitScript(() => {
        window.draws = 0;
        const { drawImage } = CanvasRenderingContext2D.prototype;
        CanvasRenderingContext2D.prototype.drawImage = function (...args) { window.draws++; return drawImage.apply(this, args); };
      });
      await wallPage.goto(`http://localhost:${parentSrv.address().port}/`, { waitUntil: 'domcontentloaded' });
      await wallPage.waitForFunction(() => window.states.at(-1) === true, null, { timeout: 10_000 });
      const cam = wallPage.frames().find((f) => f.url().startsWith(baseUrl));
      const read = () => cam.evaluate(() => ({ ...window.__viewerState(), draws: window.draws }));
      const hidden1 = await read(); await sleep(1200); const hidden2 = await read();
      assert(hidden2.framesDecoded > hidden1.framesDecoded, 'R12: a hidden viewer keeps decoding');
      assert.equal(hidden2.draws, hidden1.draws, 'R12: a hidden viewer draws nothing');
      assert.equal(await wallPage.evaluate(() => window.states.at(-1)), true, 'R12: a hidden viewer that is playing stays live');
      await wallPage.evaluate(() => { window.states.length = 0; document.getElementById('cam').style.visibility = 'visible'; });
      await cam.waitForFunction((n) => window.__viewerState().framesPresented > n, hidden2.framesPresented, { timeout: 2000 });
      const shown1 = await read(); await sleep(1200); const shown2 = await read();
      assert(shown2.framesPresented > shown1.framesPresented, 'R12: a shown viewer keeps presenting');
      assert(shown2.draws - shown1.draws <= 2 * (shown2.framesPresented - shown1.framesPresented) + 2, `R12: one draw per picture (${shown2.draws - shown1.draws} draws for ${shown2.framesPresented - shown1.framesPresented})`);
      assert(!(await wallPage.evaluate(() => window.states)).includes(false), 'R12: showing it never reports a gap');
      console.log(`  [PASS] R12: hidden viewer stays live without drawing; shown, it draws once per picture (${shown2.framesPresented - shown1.framesPresented} pictures, ${shown2.draws - shown1.draws} draws)`);
      await wallPage.close();
    } finally { parentSrv.close(); }

    assert.equal(pageErrors.length, 0, `pageerrors: ${pageErrors.join('; ')}`);
    assert.equal(consoleErrors.length, 0, `console errors: ${consoleErrors.join('; ')}`);
    await context.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverProc && serverProc.exitCode === null) {
      const exitP = new Promise((r) => serverProc.once('exit', r));
      serverProc.kill('SIGTERM');
      await Promise.race([exitP, sleep(3000, undefined, { ref: false })]);
      if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
    }
    if (mockFlv) await mockFlv.close();
    if (mocks) await mocks.close();
    try { fs.unlinkSync(tmpCfg); } catch {}
  }

  console.log('\nALL E2E CHECKS PASSED (0 errors).');
}

main().catch((err) => {
  console.error('\nE2E FAILED:', err);
  process.exit(1);
});
