#!/usr/bin/env node
/**
 * Offline Unit & Integration Test Suite for Front Door Viewer
 * (raw_flv_hub.mjs + doorbell_state.mjs + raw_ws.mjs)
 *
 * Covers R1–R9 invariants:
 * - Fail-closed front_door credential matching (R5)
 * - Bounded SPS BitReader against EOF & out-of-range counts (R9)
 * - Immediate zero-idle FLV teardown on last unsubscribe (R1)
 * - Generation-guarded HA deactivation revoking late in-flight grants with 0 post-deactivate reads (R2)
 * - Standalone HTTP control session cleanup + expired/cancelled queue rejection (R3)
 * - Transient 5xx refresh preserving token + unconfirmed revoke retry retention (R7)
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  RawReolinkFlvHub,
  FlvTimestampUnwrapper,
  loadReolinkCreds,
  parseH264Sps,
  parseAvcC,
  parseAudioSpecificConfig,
  inspectAvccPayload,
} from '../raw_flv_hub.mjs';
import {
  FrontDoorStateHub,
  HomeAssistantClient,
  normalizeBox,
  parseZoneCoords,
} from '../doorbell_state.mjs';

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function generateTestFlvBuffer() {
  return execFileSync(FFMPEG_BIN, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=20:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'high', '-g', '20', '-bf', '0', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '32k',
    '-f', 'flv', 'pipe:1',
  ], { maxBuffer: 32 * 1024 * 1024 });
}

function parseFlvTags(flvBuf) {
  assert.equal(flvBuf.subarray(0, 3).toString('ascii'), 'FLV');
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

function startMockFlvServer(tags, { injectCorruptAfter = -1 } = {}) {
  const flvHdr = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);
  const seqVideo = tags.find((t) => t.tagType === 9 && t.payload[1] === 0);
  const seqAudio = tags.find((t) => t.tagType === 8 && t.payload[1] === 0);
  const mediaTags = tags.filter((t) => (t.tagType === 9 && t.payload[1] === 1) || (t.tagType === 8 && t.payload[1] === 1));
  const sockets = new Set();
  const timers = new Set();

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname !== '/flv' || u.searchParams.get('user') !== 'testuser' || u.searchParams.get('password') !== 'testpass') {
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
    let loopCount = 0;
    const baseSpan = Math.max(2000, mediaTags[mediaTags.length - 1]?.tsMs || 2000);
    const sendBatch = () => {
      if (res.destroyed || res.writableEnded) return;
      for (let k = 0; k < 2; k++) {
        const t = mediaTags[idx % mediaTags.length];
        const ts = (t.tsMs + loopCount * baseSpan) >>> 0;
        if (injectCorruptAfter >= 0 && idx === injectCorruptAfter) {
          const bad = Buffer.from([0x27, 0x01, 0x00, 0x00, 0x00, 0x7f, 0xff, 0xff, 0xff, 0x41]);
          res.write(buildFlvTag(9, ts, bad));
        }
        res.write(buildFlvTag(t.tagType, ts, t.payload));
        idx++;
        if (idx % mediaTags.length === 0) loopCount++;
      }
    };
    sendBatch();
    const timer = setInterval(sendBatch, 20);
    timers.add(timer);
    res.on('close', () => { clearInterval(timer); timers.delete(timer); });
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        port: srv.address().port,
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

function startMockHaServer({
  tokenDelayMs = 0,
  failRefreshStatus = 0,
  failRevokeCount = 0,
  switchDelayMs = 0,
} = {}) {
  const states = {
    'binary_sensor.reolink_video_doorbell_poe_visitor': { state: 'off', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_person': { state: 'off', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_motion': { state: 'off', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_pet': { state: 'off', attributes: {} },
    'binary_sensor.reolink_video_doorbell_poe_vehicle': { state: 'off', attributes: {} },
    'sensor.reolink_video_doorbell_poe_day_night_state': { state: 'day', attributes: {} },
    'select.reolink_video_doorbell_poe_day_night_mode': { state: 'auto', attributes: { options: ['auto', 'color', 'blackwhite'] } },
    'select.reolink_video_doorbell_poe_status_led': { state: 'alwaysonatnight', attributes: { options: ['stayoff', 'auto', 'alwaysonatnight', 'alwayson'] } },
    'select.reolink_video_doorbell_poe_play_quick_reply_message': {
      state: 'unknown',
      attributes: { options: ['Please leave the package at the door.', 'Be right there.'] },
    },
    'switch.reolink_video_doorbell_poe_infra_red_lights_in_night_mode': { state: 'on', attributes: {} },
    'switch.reolink_video_doorbell_poe_doorbell_button_sound': { state: 'on', attributes: {} },
    'switch.reolink_video_doorbell_poe_record_audio': { state: 'on', attributes: {} },
    'switch.reolink_video_doorbell_poe_privacy_mode': { state: 'off', attributes: {} },
    'switch.reolink_video_doorbell_poe_siren_on_event': { state: 'off', attributes: {} },
    'number.reolink_chime_volume': { state: '4', attributes: {} },
    'number.reolink_chime_silent_time': { state: '0', attributes: {} },
    'sensor.front_door_last_recognized_face': { state: 'Owner', attributes: {} },
    'sensor.front_door_sound_level': { state: '-62', attributes: {} },
  };
  let revokedTokens = [];
  let revokeFailuresLeft = failRevokeCount;
  let tokenIssued = 0;
  let stateReads = 0;
  let quickReplyCalls = 0;
  let switchCalls = 0;
  let tokenStartedResolvers = [];

  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/auth/login_flow') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ flow_id: 'f1', data_schema: [{ name: 'user', options: [['uid1', 'Owner']] }] }));
        return;
      }
      if (req.url === '/auth/login_flow/f1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'http://127.0.0.1/?code=abc123' }));
        return;
      }
      if (req.url === '/auth/token') {
        if (bodyStr.includes('action=revoke')) {
          if (revokeFailuresLeft > 0) {
            revokeFailuresLeft--;
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end('{}');
            return;
          }
          const tok = new URLSearchParams(bodyStr).get('token');
          revokedTokens.push(tok);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        if (bodyStr.includes('grant_type=refresh_token')) {
          if (failRefreshStatus > 0) {
            res.writeHead(failRefreshStatus, { 'Content-Type': 'application/json' });
            res.end('{}');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: `acc-refreshed-${tokenIssued}`, expires_in: 1800 }));
          return;
        }
        if (tokenDelayMs > 0) {
          while (tokenStartedResolvers.length > 0) tokenStartedResolvers.shift()();
          await sleep(tokenDelayMs);
        }
        tokenIssued++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: `acc-${tokenIssued}`, refresh_token: `ref-${tokenIssued}`, expires_in: 1800 }));
        return;
      }
      if (req.url.startsWith('/api/states/')) {
        stateReads++;
        const eid = decodeURIComponent(req.url.slice('/api/states/'.length));
        const st = states[eid];
        if (!st) { res.writeHead(404); res.end('{}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ entity_id: eid, ...st }));
        return;
      }
      if (req.url === '/api/services/switch/turn_on' || req.url === '/api/services/switch/turn_off') {
        if (switchDelayMs > 0) await sleep(switchDelayMs);
        switchCalls++;
        const body = JSON.parse(bodyStr);
        const on = req.url.endsWith('turn_on');
        if (states[body.entity_id]) states[body.entity_id].state = on ? 'on' : 'off';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
        return;
      }
      if (req.url === '/api/services/select/select_option') {
        const body = JSON.parse(bodyStr);
        if (body.entity_id === 'select.reolink_video_doorbell_poe_play_quick_reply_message') {
          quickReplyCalls++;
        } else if (states[body.entity_id]) {
          states[body.entity_id].state = body.option;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({
        port: srv.address().port,
        waitForTokenStart: () => new Promise((r) => tokenStartedResolvers.push(r)),
        stats: () => ({ revokedCount: revokedTokens.length, revokedTokens, tokenIssued, stateReads, quickReplyCalls, switchCalls }),
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

async function runUnitTests() {
  console.log('=== 1. Unit Tests: SPS/avcC/AAC/Wrap/Fail-Closed Creds (R5) & Bounded BitReader (R9) ===');
  const mainAvcC = Buffer.from('01640033ffe1000c67640033ac1514a02800f19001000468ee3cb0', 'hex');
  const extAvcC = Buffer.from('01640033ffe1000b67640033ac1514a0e0156401000468ee3cb0', 'hex');
  const subAvcC = Buffer.from('01640033ffe1000b67640033ac1514a0a03d9001000468ee3cb0', 'hex');
  const m = parseAvcC(mainAvcC);
  assert.equal(m.width, 2560); assert.equal(m.height, 1920); assert.equal(m.codecString, 'avc1.640033');
  const e = parseAvcC(extAvcC);
  assert.equal(e.width, 896); assert.equal(e.height, 672); assert.equal(e.codecString, 'avc1.640033');
  const s = parseAvcC(subAvcC);
  assert.equal(s.width, 640); assert.equal(s.height, 480); assert.equal(s.codecString, 'avc1.640033');

  const asc = parseAudioSpecificConfig(Buffer.from([0x14, 0x08]));
  assert.equal(asc.sampleRate, 16000);
  assert.equal(asc.channels, 1);
  assert.equal(asc.codecString, 'mp4a.40.2');

  const unwrap2 = new FlvTimestampUnwrapper();
  const t1 = unwrap2.unwrapUs(0xfffffff0);
  const t2 = unwrap2.unwrapUs(0x00000010);
  assert.equal(t2 - t1, 32_000n, '32-bit FLV wrap delta must be +32ms (32000us)');

  assert.equal(inspectAvccPayload(Buffer.from([0x00, 0x00, 0x00, 0x03, 0x65, 0x88, 0x84]), 4).isKey, true);
  assert.equal(inspectAvccPayload(Buffer.from([0x00, 0x00, 0x00, 0x03, 0x41, 0x9a, 0x01]), 4).isKey, false);
  assert.equal(inspectAvccPayload(Buffer.from([0x00, 0x00, 0x01, 0x00, 0x65, 0x88]), 4).valid, false);

  // R9: Corrupt / truncated / hostile SPS with pic_order_cnt_type=1 and huge cycle count must throw fast
  const tSps0 = performance.now();
  assert.throws(() => parseH264Sps(Buffer.from([0x67, 0x42, 0x00, 0x1e, 0xff])), /EOF|range|truncated/i);
  // Crafted Baseline (profile 66): sps_id=0 (1), log2_max_frame_num=0 (1), poc_type=1 (010),
  // delta_pic_order_always_zero=0 (0), offset_non_ref=0 (1), offset_top_bot=0 (1),
  // num_ref_frames_in_poc_cycle = large (0000000000000001 + 15 bits = 65535)
  const hostileSps = Buffer.from([0x67, 0x42, 0x00, 0x1e, 0xd4, 0xc0, 0x00, 0x3f, 0xff, 0xff]);
  assert.throws(() => parseH264Sps(hostileSps), /range|EOF|truncated/i);
  assert(performance.now() - tSps0 < 10, 'hostile SPS rejection must be instantaneous');

  // R5: Fail-closed credential lookup — MUST NOT fall back to another Reolink camera!
  const tmpOther = path.join(os.tmpdir(), `reolink-other-cam-${process.pid}.yaml`);
  try {
    fs.writeFileSync(
      tmpOther,
      `go2rtc:\n  streams:\n    back_deck:\n      - rtsp://admin:otherpass@192.0.2.199:554/Preview_01_main#backchannel=0\n`,
      { mode: 0o600 }
    );
    assert.throws(
      () => loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door'),
      /Front door stream credentials not found in config/
    );
    // Even if hostHint is omitted, missing `front_door:` key must still fail closed!
    assert.throws(
      () => loadReolinkCreds(tmpOther, null, 'front_door'),
      /Front door stream credentials not found in config/
    );
    // R4 (Round 2): Matching `cameras.front_door` input with NO `go2rtc.streams.front_door` MUST fail closed!
    fs.writeFileSync(
      tmpOther,
      `go2rtc:\n  streams:\n    back_deck:\n    - rtsp://admin:other@192.0.2.199:554/Preview_01_main#backchannel=0\ncameras:\n  front_door:\n    ffmpeg:\n      inputs:\n      - path: rtsp://admin:camsecret@192.0.2.182:554/Preview_01_main\n`,
      { mode: 0o600 }
    );
    assert.throws(
      () => loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door'),
      /Front door stream credentials not found in config/
    );
    // R4 (Round 3): Nested `go2rtc` or intervening mapping under `go2rtc.streams` MUST fail closed!
    fs.writeFileSync(
      tmpOther,
      `other:\n  go2rtc:\n    streams:\n      front_door:\n      - rtsp://admin:nested@192.0.2.182:554/Preview_01_main\n`,
      { mode: 0o600 }
    );
    assert.throws(
      () => loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door'),
      /Front door stream credentials not found in config/
    );
    fs.writeFileSync(
      tmpOther,
      `go2rtc:\n  streams:\n    nested:\n      front_door:\n      - rtsp://admin:nested2@192.0.2.182:554/Preview_01_main\n`,
      { mode: 0o600 }
    );
    assert.throws(
      () => loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door'),
      /Front door stream credentials not found in config/
    );
    fs.writeFileSync(
      tmpOther,
      `go2rtc:\n  streams:\n    front_door:\n      url: rtsp://admin:badshape@192.0.2.182:554/Preview_01_main\n`,
      { mode: 0o600 }
    );
    assert.throws(
      () => loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door'),
      /Front door stream credentials not found in config/
    );
    // Round 4 R3: Deeper dash-prefixed entry inside a mapping item MUST fail closed!
    fs.writeFileSync(
      tmpOther,
      `go2rtc:\n  streams:\n    front_door:\n    - nested:\n      - rtsp://admin:deeper@192.0.2.182:554/Preview_01_main\n`,
      { mode: 0o600 }
    );
    assert.throws(
      () => loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door'),
      /Front door stream credentials not found in config/
    );
    // Round 5 R1 & R2: Mixed go2rtc sources (`ffmpeg:front_door#audio=opus`) alongside RTSP must succeed;
    // dash-prefixed non-list key (`-rtsp://...` without space) must fail closed.
    fs.writeFileSync(
      tmpOther,
      `go2rtc:\n  streams:\n    front_door:\n    -rtsp://admin:nospace@192.0.2.182:554/Preview_01_main\n`,
      { mode: 0o600 }
    );
    assert.throws(
      () => loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door'),
      /Front door stream credentials not found in config/
    );
    fs.writeFileSync(
      tmpOther,
      `go2rtc:\n  streams:\n    front_door: # main doorbell stream\n    - rtsp://admin:pass%21@192.0.2.182:554/Preview_01_main#backchannel=0 # inline comment\n    - ffmpeg:front_door#audio=opus\n    back_deck:\n    - rtsp://admin:other@192.0.2.199:554/Preview_01_main#backchannel=0\n`,
      { mode: 0o600 }
    );
    const parsedCreds = loadReolinkCreds(tmpOther, '192.0.2.182', 'front_door');
    assert.equal(parsedCreds.user, 'admin');
    assert.equal(parsedCreds.pass, 'pass!');
    assert.equal(parsedCreds.host, '192.0.2.182');
  } finally {
    try { fs.unlinkSync(tmpOther); } catch {}
  }

  assert.deepEqual(normalizeBox([640, 480, 1280, 960]), [0.5, 0.5, 0.5, 0.5]);
  assert.equal(parseZoneCoords('0.0,0.58,0.37,0.56,0.48,0.71').length, 3);
  console.log('  [PASS] SPS/avcC, AAC-LC, 32-bit wrap, R5 fail-closed creds, R9 bounded BitReader');
}

function testFragmentedFlv(flv, tags) {
  const req = Object.assign(new EventEmitter(), { setNoDelay() {}, setTimeout() {}, end() {}, destroy() {} });
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  const request = mock.method(http, 'request', () => req);
  const hub = new RawReolinkFlvHub({ host: '127.0.0.1', user: '', pass: '' });
  const packets = [];
  try {
    hub.subscribe('main', (pkt, meta) => {
      if (meta.type === 'video' || meta.type === 'audio') packets.push(pkt);
    });
    req.emit('response', res);
    for (let i = 0; i < 13; i++) res.emit('data', flv.subarray(i, i + 1));
    for (let i = 13; i < flv.length; i += 257) res.emit('data', flv.subarray(i, i + 257));

    const media = tags.filter(t => (t.tagType === 8 || t.tagType === 9) && t.payload[1] === 1);
    assert.equal(packets.length, media.length);
    for (const [i, { tagType, payload }] of media.entries()) {
      const video = tagType === 9;
      assert.equal(packets[i][0], video ? 2 : 3);
      assert.deepEqual(packets[i].subarray(video ? 18 : 12), payload.subarray(video ? 5 : 2));
    }
    assert.equal(hub.getStatus().main.corruptTagsDropped, 0);
  } finally {
    request.mock.restore();
    hub.stopAll();
  }
}

async function runFlvHubIntegration() {
  console.log('\n=== 2. Integration Tests: RawReolinkFlvHub (Warm Catch-Up, Corrupt Drop, R1 Immediate Zero-Idle) ===');
  const flvBuf = generateTestFlvBuffer();
  const tags = parseFlvTags(flvBuf);
  testFragmentedFlv(flvBuf, tags);
  const mockSrv = await startMockFlvServer(tags, { injectCorruptAfter: 4 });
  // Default idleShutdownMs = 0 (R1: immediate teardown on last unsubscribe!)
  const hub = new RawReolinkFlvHub({
    host: '127.0.0.1',
    port: mockSrv.port,
    user: 'testuser',
    pass: 'testpass',
  });

  try {
    let vCfg = 0, aCfg = 0, vFrames = 0, aFrames = 0, keys = 0;
    const unsub1 = hub.subscribe('main', (pkt, meta) => {
      if (meta.type === 'config') { assert.equal(pkt[0], 0x01); vCfg++; }
      else if (meta.type === 'audio_config') { assert.equal(pkt[0], 0x04); aCfg++; }
      else if (meta.type === 'video') { assert.equal(pkt[0], 0x02); vFrames++; if (meta.isKey) keys++; }
      else if (meta.type === 'audio') { assert.equal(pkt[0], 0x03); aFrames++; }
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (vFrames < 10 || aFrames < 5)) await sleep(25);
    assert(vCfg >= 1 && aCfg >= 1 && keys >= 1 && vFrames >= 10 && aFrames >= 5);
    assert.equal(mockSrv.activeConnections(), 1, 'upstream FLV must have exactly 1 connection');

    // Warm GOP catch-up (< 5 ms)
    const tWarm = performance.now();
    let warmCfg = false, warmKey = false, warmCount = 0;
    const unsub2 = hub.subscribe('main', (_pkt, meta) => {
      if (meta.type === 'config') warmCfg = true;
      if (meta.type === 'video') {
        if (meta.isKey) warmKey = true;
        warmCount++;
      }
    });
    const warmElapsed = performance.now() - tWarm;
    assert(warmCfg && warmKey && warmCount >= 1 && warmElapsed < 10);

    // Unsubscribing 1 of 2 keeps upstream alive!
    unsub1();
    await sleep(60);
    assert.equal(hub.getStatus().main.running, true);
    assert.equal(mockSrv.activeConnections(), 1, 'upstream FLV must stay open while 2nd subscriber active');

    // Unsubscribing last subscriber tears down upstream IMMEDIATELY (R1)
    unsub2();
    assert.equal(hub.getStatus().main.running, false, 'hub must stop synchronously on last unsubscribe');
    await sleep(60);
    assert.equal(mockSrv.activeConnections(), 0, 'upstream FLV socket must be closed immediately');
    console.log(`  [PASS] Hub emitted ${vFrames}v/${aFrames}a, warm catch-up ${warmElapsed.toFixed(2)}ms, immediate R1 upstream teardown`);
  } finally {
    hub.stopAll();
    await mockSrv.close();
  }
}

async function runDoorbellStateTests() {
  console.log('\n=== 3. Integration Tests: FrontDoorStateHub (R2 Late Login Race, R3 Standalone Control, R7 Refresh/Revoke) ===');

  // 3a. R2: In-flight delayed HA login completes AFTER deactivate() -> MUST revoke late grant & issue 0 state reads!
  const slowHa = await startMockHaServer({ tokenDelayMs: 250 });
  const slowClient = new HomeAssistantClient({ haUrl: `http://127.0.0.1:${slowHa.port}` });
  const slowHub = new FrontDoorStateHub({ haClient: slowClient, frigateDisabled: true });
  try {
    const tokenStarted = slowHa.waitForTokenStart();
    const unsub = slowHub.addWsListener(() => {});
    await tokenStarted; // login_flow steps done; /auth/token is in-flight (event, not timing: no flake under load)
    unsub(); // R1: immediately calls deactivate() while /auth/token is still in-flight!
    // Wait for the delayed /auth/token to arrive and its revoke to land, with a generous deadline.
    const revokeDeadline = Date.now() + 5000;
    while (slowHa.stats().revokedCount < 1 && Date.now() < revokeDeadline) await sleep(10);
    await sleep(50); // a stray post-deactivate state read would land here
    assert.equal(slowHub.active, false);
    assert.equal(slowClient.refreshToken, null, 'R2: late refresh token must NOT be retained');
    assert.equal(slowHa.stats().tokenIssued, 1);
    assert.equal(slowHa.stats().revokedCount, 1, 'R2: late refresh token must be immediately revoked');
    assert.equal(slowHa.stats().stateReads, 0, 'R2: 0 state reads may fire after deactivation');
    console.log('  [PASS] R2: Delayed in-flight login revoked immediately after deactivation (0 post-deactivate reads)');
  } finally {
    await slowHub.deactivate();
    await slowHa.close();
  }

  // 3b. R3: Standalone HTTP control (0 listeners) revokes HA session in finally; cancelled queued control never dispatches
  const ctrlHa = await startMockHaServer({ switchDelayMs: 120 });
  const ctrlClient = new HomeAssistantClient({ haUrl: `http://127.0.0.1:${ctrlHa.port}` });
  const ctrlHub = new FrontDoorStateHub({ haClient: ctrlClient, frigateDisabled: true });
  try {
    assert.equal(ctrlHub.active, false);
    let cancelled = false;
    const p1 = ctrlHub.executeControl({ control: 'ir_lights', value: false });
    const p2 = ctrlHub.executeControl({ control: 'button_sound', value: false, isCancelled: () => cancelled });
    cancelled = true; // caller disconnects while p2 is queued behind p1!
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r1.verified, true);
    assert.equal(r2.ok, false);
    assert.equal(r2.cancelled, true, 'R3: cancelled queued control must not dispatch');
    assert.equal(ctrlHa.stats().switchCalls, 1, 'R3: only 1 switch call dispatched');
    assert.equal(ctrlClient.refreshToken, null, 'R3: standalone control must release HA session in finally');
    assert.equal(ctrlHa.stats().revokedCount, 1, 'R3: standalone control refresh token revoked');
    console.log('  [PASS] R3: Standalone control revoked HA session in finally & skipped cancelled queued command');
  } finally {
    await ctrlHub.deactivate();
    await ctrlHa.close();
  }

  // 3b2. Round 2 R1: Control cancelled DURING delayed HA login must issue 0 service POSTs and revoke token!
  const midLoginHa = await startMockHaServer({ tokenDelayMs: 200 });
  const midLoginClient = new HomeAssistantClient({ haUrl: `http://127.0.0.1:${midLoginHa.port}` });
  const midLoginHub = new FrontDoorStateHub({ haClient: midLoginClient, frigateDisabled: true });
  try {
    let callerGone = false;
    const ctrlPromise = midLoginHub.executeControl({
      control: 'ir_lights',
      value: false,
      isCancelled: () => callerGone,
    });
    await sleep(60); // login in progress
    callerGone = true; // caller disconnects BEFORE login finishes!
    const res = await ctrlPromise;
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true, 'Round 2 R1: control cancelled during login must return cancelled=true');
    assert.equal(midLoginHa.stats().switchCalls, 0, 'Round 2 R1: 0 service POSTs may be sent after mid-login cancel');
    assert.equal(midLoginHa.stats().revokedCount, 1, 'Round 2 R1: standalone token minted during cancelled login must be revoked');
    console.log('  [PASS] Round 2 R1: Cancellation during delayed HA login dispatched 0 service POSTs and revoked token');
  } finally {
    await midLoginHub.deactivate();
    await midLoginHa.close();
  }

  // 3b3. Round 2 R2 + Round 3 R3: SIGTERM during delayed HA /auth/token grant + initial 503 revoke retry awaits all cleanup!
  const sigtermHa = await startMockHaServer({ tokenDelayMs: 300, failRevokeCount: 1 });
  const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');
  let srvProc = null;
  try {
    srvProc = spawn(process.execPath, [serverPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PORT: '0',
        BIND_HOST: '127.0.0.1',
        HA_URL: `http://127.0.0.1:${sigtermHa.port}`,
        FRIGATE_TRACKER_DISABLED: '1',
      },
    });
    const port = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('sigterm server start timeout')), 5000);
      let out = '';
      srvProc.stdout.on('data', (d) => {
        out += d.toString();
        const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(t); resolve(parseInt(m[1], 10)); }
      });
    });
    const tokenStarted = sigtermHa.waitForTokenStart();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/state-ws`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    await new Promise((r) => { ws.onopen = r; });
    await tokenStarted; // deterministically wait until /auth/token exchange is in flight!
    const exitCode = await new Promise((resolve) => {
      srvProc.once('exit', (code) => resolve(code));
      srvProc.kill('SIGTERM');
    });
    ws.close();
    assert.equal(exitCode, 0, 'Round 2 R2 / Round 3 R3: SIGTERM should exit cleanly with 0');
    assert.equal(sigtermHa.stats().tokenIssued, 1);
    assert.equal(sigtermHa.stats().revokedCount, 1, 'Round 3 R3: SIGTERM must await late grant AND retry initial 503 revoke');
    console.log('  [PASS] Round 2 R2 & Round 3 R3: SIGTERM awaited late grant + retried 503 revoke before exiting');
  } finally {
    if (srvProc && srvProc.exitCode === null) srvProc.kill('SIGKILL');
    await sigtermHa.close();
  }

  // 3b3b. Round 4 R1: Already-open HTTP POST control whose body finishes DURING shutdown MUST NOT mint an HA session!
  const postShutdownHa = await startMockHaServer();
  let postSrvProc = null;
  try {
    postSrvProc = spawn(process.execPath, [serverPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PORT: '0',
        BIND_HOST: '127.0.0.1',
        HA_URL: `http://127.0.0.1:${postShutdownHa.port}`,
        FRIGATE_TRACKER_DISABLED: '1',
      },
    });
    const port = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('post-shutdown server start timeout')), 5000);
      let out = '';
      postSrvProc.stdout.on('data', (d) => {
        out += d.toString();
        const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) { clearTimeout(t); resolve(parseInt(m[1], 10)); }
      });
    });
    const body = JSON.stringify({ control: 'ir_lights', value: false });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/doorbell/control',
      method: 'POST',
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    });
    const statusPromise = new Promise((resolve) => {
      req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve(0));
    });
    req.write(body.slice(0, 10)); // request opened & partially written BEFORE SIGTERM
    await sleep(60);
    const exitP = new Promise((resolve) => postSrvProc.once('exit', resolve));
    postSrvProc.kill('SIGTERM');
    await sleep(40);
    try { req.end(body.slice(10)); } catch {} // finish body AFTER SIGTERM
    const [statusCode, exitCode] = await Promise.all([statusPromise, exitP]);
    assert.equal(exitCode, 0);
    assert(statusCode === 503 || statusCode === 0, `Round 4 R1: expected 503 or closed, got ${statusCode}`);
    assert.equal(postShutdownHa.stats().tokenIssued, 0, 'Round 4 R1: POST finishing during shutdown must NOT mint HA grant');
    assert.equal(postShutdownHa.stats().switchCalls, 0, 'Round 4 R1: POST finishing during shutdown must NOT dispatch HA write');
    console.log('  [PASS] Round 4 R1: Open POST finishing during SIGTERM rejected with 0 HA grants');
  } finally {
    if (postSrvProc && postSrvProc.exitCode === null) postSrvProc.kill('SIGKILL');
    await postShutdownHa.close();
  }

  // 3b4. Round 3 R2: Rapid reconnect replaces authPromise while earlier generation is still exchanging token -> shutdown drains ALL generations!
  const multiGenHa = await startMockHaServer({ tokenDelayMs: 250 });
  const multiGenClient = new HomeAssistantClient({ haUrl: `http://127.0.0.1:${multiGenHa.port}` });
  const multiGenHub = new FrontDoorStateHub({ haClient: multiGenClient, frigateDisabled: true });
  try {
    const u1 = multiGenHub.addWsListener(() => {});
    await sleep(70); // gen 1 /auth/token now in flight
    u1(); // triggers deactivate (gen 1 invalidated, still in-flight!)
    const u2 = multiGenHub.addWsListener(() => {});
    await sleep(70); // gen 2 /auth/token also in flight!
    u2();
    await multiGenHub.shutdown();
    assert.equal(multiGenHa.stats().tokenIssued, 2);
    assert.equal(multiGenHa.stats().revokedCount, 2, 'Round 3 R2: BOTH generation grants must be drained and revoked');
    console.log('  [PASS] Round 3 R2: Rapid reconnect drained & revoked ALL generation auth promises (2/2)');
  } finally {
    await multiGenHub.shutdown();
    await multiGenHa.close();
  }

  // 3b5. Round 3 R5: Rapid reactivation — old poll finally must NOT clear new generation haSyncOwner!
  let resolveOld = null;
  let newGenConcurrent = 0;
  let newGenMaxConcurrent = 0;
  let newGenCallCount = 0;
  const fakeHa = {
    disabled: false,
    pendingRevokes: new Set(),
    lastRevokeError: null,
    async _getToken() {
      if (!resolveOld) {
        await new Promise((r) => { resolveOld = r; });
        return 'old-tok';
      }
      newGenCallCount++;
      newGenConcurrent++;
      newGenMaxConcurrent = Math.max(newGenMaxConcurrent, newGenConcurrent);
      await sleep(60);
      newGenConcurrent--;
      return 'new-tok';
    },
    async request() { return { entity_id: 'sensor.reolink_video_doorbell_poe_day_night_state', state: 'day', attributes: {} }; },
    async revoke() {},
  };
  const r5Hub = new FrontDoorStateHub({ haClient: fakeHa, frigateDisabled: true });
  try {
    const uA = r5Hub.addWsListener(() => {});
    await sleep(15); // old poll is blocked in _getToken
    uA(); // deactivate (clears haSyncOwner)
    const uB = r5Hub.addWsListener(() => {}); // starts new generation poll #1 (sets new haSyncOwner)
    await sleep(10);
    resolveOld(); // finish old poll -> its finally MUST NOT clear new generation's haSyncOwner!
    await sleep(5);
    // Trigger an overlapping poll in the new generation while poll #1 is still in flight
    const overlapP = r5Hub._syncHaState();
    await sleep(90);
    await overlapP;
    assert.equal(newGenMaxConcurrent, 1, `Round 3 R5: new-gen polls overlapped (maxConcurrent=${newGenMaxConcurrent})`);
    assert(newGenCallCount >= 1);
    uB();
    console.log('  [PASS] Round 3 R5: Old poll finally preserved new generation haSyncOwner (maxConcurrent=1)');
  } finally {
    await r5Hub.shutdown();
  }

  // 3c. R7: Transient 503 on refresh preserves refresh token; failed revoke retains token until retry succeeds
  const flakyHa = await startMockHaServer({ failRefreshStatus: 503, failRevokeCount: 1 });
  const flakyClient = new HomeAssistantClient({ haUrl: `http://127.0.0.1:${flakyHa.port}` });
  try {
    await flakyClient._getToken();
    const originalRt = flakyClient.refreshToken;
    assert(originalRt, 'initial refresh token minted');
    // Expire access token to force refresh -> hits 503 transient error
    flakyClient.accessToken = null;
    flakyClient.expiresAt = 0;
    await assert.rejects(() => flakyClient._getToken(), /transient error \(503\)/);
    assert.equal(flakyClient.refreshToken, originalRt, 'R7: transient 503 must preserve existing refresh token');
    assert.equal(flakyHa.stats().tokenIssued, 1, 'R7: must not mint a duplicate session on 503');

    // First revoke hits 503 -> token retained in pendingRevokes; second revoke succeeds -> cleared!
    await flakyClient.revoke();
    assert.equal(flakyClient.pendingRevokes.size, 1, 'R7: unconfirmed revoke retained for retry');
    await flakyClient.revoke();
    assert.equal(flakyClient.pendingRevokes.size, 0, 'R7: retry confirmed revoke and cleared pending set');
    assert.equal(flakyHa.stats().revokedCount, 1);
    console.log('  [PASS] R7: Transient 503 preserved refresh token; failed revoke retained and cleared on retry');
  } finally {
    await flakyHa.close();
  }

  // 3d. Allowlist & confirm gates
  const baseHa = await startMockHaServer();
  const baseClient = new HomeAssistantClient({ haUrl: `http://127.0.0.1:${baseHa.port}` });
  const baseHub = new FrontDoorStateHub({ haClient: baseClient, frigateDisabled: true });
  try {
    assert.equal((await baseHub.executeControl({ control: 'siren', value: true, confirm: true })).status, 400);
    assert.equal((await baseHub.executeControl({ control: 'privacy_mode', value: true })).status, 400);
    assert.equal((await baseHub.executeControl({ control: 'play_quick_reply', value: 'Be right there.' })).status, 400);
    assert.equal(baseHa.stats().quickReplyCalls, 0);
    const qrOk = await baseHub.executeControl({ control: 'play_quick_reply', value: 'Be right there.', confirm: true });
    assert.equal(qrOk.ok, true);
    assert.equal(baseHa.stats().quickReplyCalls, 1);
    console.log('  [PASS] Allowlist & confirm gates verified');
  } finally {
    await baseHub.deactivate();
    await baseHa.close();
  }
}

async function main() {
  await runUnitTests();
  await runFlvHubIntegration();
  await runDoorbellStateTests();
  console.log('\nALL OFFLINE UNIT & INTEGRATION TESTS PASSED.');
}

main().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
