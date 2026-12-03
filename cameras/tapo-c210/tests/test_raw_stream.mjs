#!/usr/bin/env node
/**
 * Unit & Mock-Server Integration Tests for Back Deck Tapo C210 Raw Stream Hub & RFC 6455 WS
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  AUDIO_CODEC_PCMA,
  PtsUnwrapper,
  RawTapoStreamHub,
  buildAvcC,
  buildAvcCodecString,
  packAudioChunkPacket,
  parseH264Sps,
  parsePesPts,
  splitAnnexB,
} from '../raw_stream_hub.mjs';
import { WebSocketConnection, upgradeWebSocket } from '../raw_ws.mjs';

const md5hex = (s) => crypto.createHash('md5').update(s).digest('hex');
const md5buf = (s) => crypto.createHash('md5').update(s).digest();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Real Tapo C210 SD SPS/PPS from go2rtc SDP (640x360 High@L3.0)
const C210_SD_SPS = Buffer.from('Z2QAHqzSAoC/5YQAAA+kAAMOChA=', 'base64');
const C210_SD_PPS = Buffer.from('aOqPLA==', 'base64');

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

function buildTsPackets(pid, pesPayload, ccState, { bounded = true, pts90k = 90000n } = {}) {
  const ptsBuf = encodePesPts(pts90k);
  const pesLen = bounded ? (3 + 5 + pesPayload.length) : 0;
  const pesHdr = Buffer.alloc(14);
  pesHdr[0] = 0x00;
  pesHdr[1] = 0x00;
  pesHdr[2] = 0x01;
  pesHdr[3] = pid === 0x44 ? 0xe0 : 0xc0;
  pesHdr.writeUInt16BE(pesLen > 65535 ? 0 : pesLen, 4);
  pesHdr[6] = 0x80;
  pesHdr[7] = 0x80; // PTS present
  pesHdr[8] = 5;
  ptsBuf.copy(pesHdr, 9);

  const full = Buffer.concat([pesHdr, pesPayload]);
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
      if (padTotal === 1) {
        pkt[4] = 0;
      } else {
        pkt[4] = padTotal - 1;
        pkt[5] = 0x00;
      }
      full.copy(pkt, 4 + padTotal, off, off + rem);
      off += rem;
    }
    pkts.push(pkt);
    first = false;
  }
  return Buffer.concat(pkts);
}

// 1. Unit tests: H.264 SPS parser, avcC, codec string, Annex-B split, PTS wrap, PCMA audio packet
{
  const info = parseH264Sps(C210_SD_SPS);
  assert.equal(info.width, 640, 'C210 SD SPS width must be 640');
  assert.equal(info.height, 360, 'C210 SD SPS height must be 360');
  assert.equal(info.profileIdc, 100, 'C210 SD profile must be High (100)');
  assert.equal(buildAvcCodecString(C210_SD_SPS), 'avc1.64001e');
  const avcC = buildAvcC(C210_SD_SPS, C210_SD_PPS, info);
  assert.equal(avcC[0], 0x01);
  assert.equal(avcC[1], 0x64);
  assert.equal(avcC[4], 0xff); // 4-byte NAL lengths

  // Trailing 0x00 in NAL must not be stripped
  const nalA = Buffer.from([0x68, 0xaa, 0x00]);
  const nalB = Buffer.from([0x65, 0x88, 0x84]);
  const annex = Buffer.concat([Buffer.from([0, 0, 0, 1]), nalA, Buffer.from([0, 0, 0, 1]), nalB]);
  const split = splitAnnexB(annex);
  assert.equal(split.length, 2);
  assert.deepEqual(split[0], nalA);
  assert.deepEqual(split[1], nalB);

  // 33-bit PTS unwrapping across wrap boundary
  const unwrap = new PtsUnwrapper();
  const nearMax = (1n << 33n) - 9000n;
  const u1 = unwrap.unwrapUs(nearMax);
  const u2 = unwrap.unwrapUs(9000n); // wrapped by 18000 ticks = 200,000 us
  assert.equal(u2 - u1, 200000n, '33-bit PTS wrap delta must be exact 200ms');

  // Parse PES PTS round-trip
  const encPts = encodePesPts(123456789n);
  assert.equal(parsePesPts(encPts, 0), 123456789n);

  // PCMA 8kHz audio packet header
  const apkt = packAudioChunkPacket(500000n, Buffer.from([0x55, 0xd5, 0x54]));
  assert.equal(apkt[0], 0x03);
  assert.equal(apkt[1], AUDIO_CODEC_PCMA);
  assert.equal(apkt.readUInt16BE(2), 8000);
  assert.equal(apkt.readBigUInt64BE(4), 500000n);
  assert.equal(apkt.length, 15);
}

// 2. Mock port-8800 AES-128-CBC MPEG-TS server test (split keyframe AU boundary + PCMA + warm GOP catch-up + idle shutdown)
const MOCK_USER = 'admin';
const MOCK_PASS = 'A'.repeat(64);
const REALM = 'TP-Link IP-Camera';
const DIGEST_NONCE = 'deadbeef12345678';
const KX_NONCE = 'kexnonce98765432';

function makeMultipart(tsBuf, key, iv) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const enc = Buffer.concat([cipher.update(tsBuf), cipher.final()]);
  return Buffer.concat([
    Buffer.from(
      `----device-stream-boundary--\r\nContent-Type: video/mp2t\r\nContent-Length: ${enc.length}\r\nX-If-Encrypt: 1\r\n\r\n`,
      'latin1'
    ),
    enc,
    Buffer.from('\r\n', 'latin1'),
  ]);
}

const mockServer = net.createServer((sock) => {
  let reqBuf = '';
  let responded = false;
  sock.on('data', (chunk) => {
    if (responded) return;
    reqBuf += chunk.toString('latin1');
    if (!reqBuf.includes('\r\n\r\n')) return;
    responded = true;

    if (!reqBuf.includes('Authorization: Digest')) {
      sock.end(
        `HTTP/1.0 401 Unauthorized\r\n` +
        `WWW-Authenticate: Digest realm="${REALM}",algorithm="MD5",encrypt_type="3",qop="auth",nonce="${DIGEST_NONCE}",opaque="op1"\r\n` +
        `Content-Length: 0\r\nConnection: close\r\n\r\n`
      );
      return;
    }

    const key = md5buf(`${KX_NONCE}:${MOCK_PASS}`);
    const iv = md5buf(`${MOCK_USER}:${KX_NONCE}`);
    sock.write(
      `HTTP/1.0 200 OK\r\n` +
      `Content-Type: multipart/mixed; boundary=--device-stream-boundary--\r\n` +
      `Key-Exchange: nonce="${KX_NONCE}"\r\n\r\n`
    );

    const cc = {};
    // Build a split unbounded keyframe (SPS+PPS+big IDR split across 2 multipart parts) + delta + audio
    const idrPayload = Buffer.concat([
      Buffer.from([0, 0, 0, 1]), C210_SD_SPS,
      Buffer.from([0, 0, 0, 1]), C210_SD_PPS,
      Buffer.from([0, 0, 0, 1, 0x65]), Buffer.alloc(600, 0xab),
    ]);
    const keyTs = buildTsPackets(0x44, idrPayload, cc, { bounded: false, pts90k: 90000n });
    const splitAt = 188 * 2;
    const part1 = keyTs.subarray(0, splitAt);
    const part2 = keyTs.subarray(splitAt);
    const pFrame = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x41]), Buffer.alloc(120, 0xcd)]);
    const deltaTs = buildTsPackets(0x44, pFrame, cc, { bounded: false, pts90k: 93600n });
    const pFrame2 = Buffer.concat([Buffer.from([0, 0, 0, 1, 0x41]), Buffer.alloc(90, 0xef)]);
    const delta2Ts = buildTsPackets(0x44, pFrame2, cc, { bounded: false, pts90k: 97200n });
    const audioTs = buildTsPackets(0x45, Buffer.alloc(1024, 0x55), cc, { bounded: true, pts90k: 90000n });

    sock.write(makeMultipart(part1, key, iv));
    setTimeout(() => {
      if (sock.destroyed) return;
      sock.write(makeMultipart(Buffer.concat([part2, audioTs]), key, iv));
    }, 15);
    setTimeout(() => {
      if (sock.destroyed) return;
      sock.write(makeMultipart(deltaTs, key, iv));
    }, 35);
    setTimeout(() => {
      if (sock.destroyed) return;
      sock.write(makeMultipart(delta2Ts, key, iv));
    }, 55);
  });
});

await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
const mockPort = mockServer.address().port;

const hub = new RawTapoStreamHub({
  host: '127.0.0.1',
  port: mockPort,
  user: MOCK_USER,
  pass: MOCK_PASS,
  idleShutdownMs: 200,
  allowOpFallback: false,
});

const received1 = [];
const unsub1 = hub.subscribe('sd', (buf, meta) => {
  received1.push({ type: meta.type, isKey: meta.isKey, len: buf.length, buf: Buffer.from(buf) });
});

await sleep(160);
const configs1 = received1.filter((p) => p.type === 'config');
const videos1 = received1.filter((p) => p.type === 'video');
const audios1 = received1.filter((p) => p.type === 'audio');
assert.equal(configs1.length, 1, 'Must emit 1 config packet');
assert.ok(videos1.length >= 2, `Expected >=2 video frames (got ${videos1.length})`);
assert.equal(videos1[0].isKey, true, 'First video frame must be keyframe');
// Verify split keyframe was NOT truncated (payload must contain full 601-byte IDR NAL + 4-byte length + 18-byte header)
assert.equal(videos1[0].len, 18 + 4 + 601, 'Split keyframe must be intact and untruncated');
assert.ok(audios1.length >= 1, 'Must emit PCMA audio chunk');
assert.equal(audios1[0].buf[1], AUDIO_CODEC_PCMA, 'Audio chunk must be PCMA (0x02)');
assert.equal(audios1[0].buf.readUInt16BE(2), 8000, 'Audio sample rate must be 8000 Hz');

// Test warm GOP instant catch-up for second subscriber (< 20ms!)
const tWarm = performance.now();
const received2 = [];
const unsub2 = hub.subscribe('sd', (buf, meta) => {
  received2.push({ type: meta.type, isKey: meta.isKey });
});
const warmMs = performance.now() - tWarm;
assert.ok(warmMs < 20, `Warm catch-up should be synchronous/<20ms (got ${warmMs.toFixed(2)}ms)`);
assert.equal(received2[0]?.type, 'config', 'Warm subscriber must immediately receive config');
assert.equal(received2[1]?.type, 'video');
assert.equal(received2[1]?.isKey, true, 'Warm subscriber first frame must be keyframe');

// Test strict idle shutdown when all subscribers leave
unsub1();
unsub2();
await sleep(320);
assert.equal(hub.getStatus().sd.running, false, 'Stream must stop cleanly after idleShutdownMs');

// R4: Subscriber leaving during async credential lookup must leave running=false so next subscriber reconnects
{
  let credCalls = 0;
  let resolveCred;
  const hubR4 = new RawTapoStreamHub({
    host: '127.0.0.1',
    port: mockPort,
    user: MOCK_USER,
    pass: MOCK_PASS,
    idleShutdownMs: 2000,
    allowOpFallback: false,
  });
  hubR4._getCredsAsync = () => {
    credCalls++;
    if (credCalls === 1) {
      return new Promise((r) => { resolveCred = () => r({ host: '127.0.0.1', port: mockPort, user: MOCK_USER, pass: MOCK_PASS }); });
    }
    return Promise.resolve({ host: '127.0.0.1', port: mockPort, user: MOCK_USER, pass: MOCK_PASS });
  };
  const unsubEarly = hubR4.subscribe('sd', () => {});
  assert.equal(credCalls, 1);
  unsubEarly(); // last subscriber leaves while _getCredsAsync() is still pending
  resolveCred();
  await sleep(30);
  assert.equal(hubR4.getStatus().sd.running, false, 'R4: stream must set running=false on zero-subscriber return');
  const gotAfter = [];
  const unsubNext = hubR4.subscribe('sd', (_b, m) => gotAfter.push(m.type));
  await sleep(160);
  assert.equal(credCalls, 2, 'R4: next subscriber must initiate a fresh connect');
  assert.ok(gotAfter.includes('video'), 'R4: next subscriber must receive live video');
  unsubNext();
  hubR4.stopAll();
}

hub.stopAll();
mockServer.close();
console.log(`PASS test_raw_stream.mjs (split-KF intact, PCMA 8kHz ok, warm catch-up ${warmMs.toFixed(2)}ms, idle teardown ok, R4 async-unsub ok)`);
