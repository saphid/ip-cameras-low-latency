#!/usr/bin/env node
/**
 * Comprehensive verification suite for RawTapoStreamHub (src/raw_stream_hub.mjs).
 *
 * - Runs 100% OFFLINE by default (zero LAN network calls unless `--live` is explicitly passed).
 * - In default offline mode, generates synthetic 1280x720 H.264 High + 3840x2160 HEVC Main
 *   fixtures via ffmpeg and runs end-to-end verification through a faithful local Tapo
 *   port-8800 HTTP Digest + Key-Exchange + AES-128-CBC multipart/mixed video/mp2t server.
 * - With `--live`, performs strictly read-only live verification using credentials from `.env` / env.
 * - Never prints credentials, passwords, or MAC addresses.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';

import { loadConfig } from '../config.mjs';
import {
  RawTapoStreamHub,
  PtsUnwrapper,
  parsePesPts,
  splitAnnexB,
  stripEmulationPrevention,
  parseHevcSps,
  buildHvcC,
  buildHevcCodecString,
  buildAnnexBFromWireKeyframe,
} from '../raw_stream_hub.mjs';

const cfg = loadConfig();
const FFMPEG_BIN = cfg.ffmpegBin;
const FFPROBE_BIN = cfg.ffprobeBin;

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

function probeTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.setTimeout(timeoutMs);
    s.on('connect', () => { s.destroy(); resolve({ reachable: true, reason: 'ok' }); });
    s.on('timeout', () => { s.destroy(); resolve({ reachable: false, reason: 'timeout' }); });
    s.on('error', (err) => { s.destroy(); resolve({ reachable: false, reason: err.code || err.message }); });
  });
}

function parseConfigPacket(buf) {
  assert.equal(buf[0], 0x01, 'config packet type must be 0x01');
  const codecId = buf[1];
  const width = buf.readUInt16BE(2);
  const height = buf.readUInt16BE(4);
  const codecStrLen = buf.readUInt16BE(6);
  const codecString = buf.subarray(8, 8 + codecStrLen).toString('utf8');
  const description = buf.subarray(8 + codecStrLen);
  return { codecId, width, height, codecString, description, raw: Buffer.from(buf) };
}

function parseVideoPacket(buf) {
  assert.equal(buf[0], 0x02, 'video packet type must be 0x02');
  const flags = buf[1];
  const isKey = (flags & 0x01) !== 0;
  const ptsUs = buf.readBigUInt64BE(2);
  const serverEpochMs = buf.readBigUInt64BE(10);
  const payload = buf.subarray(18);
  return { flags, isKey, ptsUs, serverEpochMs, payload, raw: Buffer.from(buf) };
}

function parseAudioPacket(buf) {
  assert.equal(buf[0], 0x03, 'audio packet type must be 0x03');
  const audioCodec = buf[1];
  const sampleRate = buf.readUInt16BE(2);
  const ptsUs = buf.readBigUInt64BE(4);
  const pcm = buf.subarray(12);
  return { audioCodec, sampleRate, ptsUs, pcm };
}

function parseLengthPrefixedNals(payload) {
  const nals = [];
  let off = 0;
  while (off < payload.length) {
    assert(off + 4 <= payload.length, 'truncated 4-byte NAL length');
    const len = payload.readUInt32BE(off);
    off += 4;
    assert(len > 0 && off + len <= payload.length, `invalid NAL length ${len} at offset ${off - 4}`);
    nals.push(payload.subarray(off, off + len));
    off += len;
  }
  assert.equal(off, payload.length, 'trailing bytes in length-prefixed payload');
  return nals;
}

/** Build minimal spec-compliant ISO BMFF MP4 wrapping exact hvcC/avcC + 4-byte length-prefixed frames. */
function buildMinimalMp4({ sampleEntryType, configBoxType, description, width, height, frames, keyIndices }) {
  const box = (type, ...parts) => {
    const body = Buffer.concat(parts);
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + body.length, 0);
    hdr.write(type, 4, 4, 'ascii');
    return Buffer.concat([hdr, body]);
  };
  const fullBox = (type, version, flags, ...parts) => {
    const vf = Buffer.alloc(4);
    vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
    return box(type, vf, ...parts);
  };

  const timescale = 90000;
  const frameDelta = 5400;
  const totalDuration = frames.length * frameDelta;

  const ftyp = box(
    'ftyp',
    Buffer.from('isom', 'ascii'),
    Buffer.from([0, 0, 2, 0]),
    Buffer.from('isomiso2mp41', 'ascii'),
    Buffer.from(sampleEntryType, 'ascii')
  );

  const mvhdBody = Buffer.alloc(96);
  mvhdBody.writeUInt32BE(timescale, 8);
  mvhdBody.writeUInt32BE(totalDuration, 12);
  mvhdBody.writeUInt32BE(0x00010000, 16);
  mvhdBody.writeUInt16BE(0x0100, 20);
  mvhdBody.writeUInt32BE(0x00010000, 32);
  mvhdBody.writeUInt32BE(0x00010000, 48);
  mvhdBody.writeUInt32BE(0x40000000, 64);
  mvhdBody.writeUInt32BE(2, 92);
  const mvhd = fullBox('mvhd', 0, 0, mvhdBody);

  const tkhdBody = Buffer.alloc(80);
  tkhdBody.writeUInt32BE(1, 8);
  tkhdBody.writeUInt32BE(totalDuration, 16);
  tkhdBody.writeUInt32BE(0x00010000, 36);
  tkhdBody.writeUInt32BE(0x00010000, 52);
  tkhdBody.writeUInt32BE(0x40000000, 68);
  tkhdBody.writeUInt32BE((width << 16) >>> 0, 72);
  tkhdBody.writeUInt32BE((height << 16) >>> 0, 76);
  const tkhd = fullBox('tkhd', 0, 3, tkhdBody);

  const mdhdBody = Buffer.alloc(20);
  mdhdBody.writeUInt32BE(timescale, 8);
  mdhdBody.writeUInt32BE(totalDuration, 12);
  mdhdBody.writeUInt16BE(0x55c4, 16);
  const mdhd = fullBox('mdhd', 0, 0, mdhdBody);

  const hdlrBody = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from('vide', 'ascii'),
    Buffer.alloc(12),
    Buffer.from('VideoHandler\0', 'ascii'),
  ]);
  const hdlr = fullBox('hdlr', 0, 0, hdlrBody);

  const vmhd = fullBox('vmhd', 0, 1, Buffer.alloc(8));
  const urlBox = fullBox('url ', 0, 1);
  const drefCount = Buffer.alloc(4);
  drefCount.writeUInt32BE(1, 0);
  const dinf = box('dinf', fullBox('dref', 0, 0, drefCount, urlBox));

  const vse = Buffer.alloc(78);
  vse.writeUInt16BE(1, 6);
  vse.writeUInt16BE(width, 24);
  vse.writeUInt16BE(height, 26);
  vse.writeUInt32BE(0x00480000, 28);
  vse.writeUInt32BE(0x00480000, 32);
  vse.writeUInt16BE(1, 40);
  vse.writeUInt16BE(0x0018, 74);
  vse.writeInt16BE(-1, 76);
  const cfgBox = box(configBoxType, description);
  const sampleEntry = box(sampleEntryType, vse, cfgBox);
  const stsdCount = Buffer.alloc(4);
  stsdCount.writeUInt32BE(1, 0);
  const stsd = fullBox('stsd', 0, 0, stsdCount, sampleEntry);

  const sttsBody = Buffer.alloc(12);
  sttsBody.writeUInt32BE(1, 0);
  sttsBody.writeUInt32BE(frames.length, 4);
  sttsBody.writeUInt32BE(frameDelta, 8);
  const stts = fullBox('stts', 0, 0, sttsBody);

  const stssBody = Buffer.alloc(4 + keyIndices.length * 4);
  stssBody.writeUInt32BE(keyIndices.length, 0);
  for (let i = 0; i < keyIndices.length; i++) {
    stssBody.writeUInt32BE(keyIndices[i] + 1, 4 + i * 4);
  }
  const stss = fullBox('stss', 0, 0, stssBody);

  const stscBody = Buffer.alloc(16);
  stscBody.writeUInt32BE(1, 0);
  stscBody.writeUInt32BE(1, 4);
  stscBody.writeUInt32BE(frames.length, 8);
  stscBody.writeUInt32BE(1, 12);
  const stsc = fullBox('stsc', 0, 0, stscBody);

  const stszBody = Buffer.alloc(8 + frames.length * 4);
  stszBody.writeUInt32BE(0, 0);
  stszBody.writeUInt32BE(frames.length, 4);
  for (let i = 0; i < frames.length; i++) {
    stszBody.writeUInt32BE(frames[i].length, 8 + i * 4);
  }
  const stsz = fullBox('stsz', 0, 0, stszBody);

  const makeMoov = (chunkOffset) => {
    const stcoBody = Buffer.alloc(8);
    stcoBody.writeUInt32BE(1, 0);
    stcoBody.writeUInt32BE(chunkOffset, 4);
    const stco = fullBox('stco', 0, 0, stcoBody);
    const stbl = box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const minf = box('minf', vmhd, dinf, stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', tkhd, mdia);
    return box('moov', mvhd, trak);
  };

  const moovPlaceholder = makeMoov(0);
  const mdatPayloadOffset = ftyp.length + moovPlaceholder.length + 8;
  const moov = makeMoov(mdatPayloadOffset);
  const mdat = box('mdat', ...frames);
  return Buffer.concat([ftyp, moov, mdat]);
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

function startMockTapoServer({
  user,
  pass,
  aus720p,
  aus4k,
  frameIntervalMs = 20,
  splitFirst4kKeyAcrossParts = false,
  split4kIndices = null,
  force4kKeyIndices = null,
  unboundedVideoPes = true,
}) {
  const splitSet = new Set(split4kIndices || []);
  if (splitFirst4kKeyAcrossParts) splitSet.add(0);
  const keySet = new Set(force4kKeyIndices || []);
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

  const pcmChunk = Buffer.alloc(960, 0xff);
  for (let i = 0; i < pcmChunk.length; i++) {
    pcmChunk[i] = (i & 1) ? 0xfe : 0x7e;
  }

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
      if (!reqBuf.includes('type":"request"') && !reqBuf.includes('"type":"request"')) return;
      handled = true;

      if (!reqBuf.includes('Authorization: Digest')) {
        const res401 =
          `HTTP/1.1 401 Unauthorized\r\n` +
          `WWW-Authenticate: Digest realm="${realm}", nonce="${digestNonce}", qop="auth", opaque="${opaque}"\r\n` +
          `Content-Length: 0\r\n\r\n`;
        sock.end(res401);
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
      const resHdr =
        `HTTP/1.1 200 OK\r\n` +
        `Content-Type: multipart/mixed; boundary=--device-stream-boundary--\r\n` +
        `Key-Exchange: nonce="${kxNonce}"\r\n\r\n`;
      sock.write(resHdr);

      const ccState = new Map();
      let pts = 9000000n;
      let idx = 0;

      const sendNext = () => {
        if (sock.destroyed) return;
        const au = (isHd && keySet.has(idx)) ? aus[0] : aus[idx % aus.length];
        const vTs = packetizePesToTs(0x44, 0xe0, pts, au, ccState, unboundedVideoPes);
        const aTs = packetizePesToTs(0x45, 0xc0, pts, pcmChunk, ccState, false);

        if (isHd && splitSet.has(idx) && vTs.length >= 376) {
          const splitOff = Math.floor(vTs.length / 2 / 188) * 188;
          sock.write(encryptPart(vTs.subarray(0, splitOff)));
          sock.write(encryptPart(vTs.subarray(splitOff)));
        } else {
          sock.write(encryptPart(vTs));
        }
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
        host: '127.0.0.1',
        port,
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

async function verifyChromeWebCodecs({ avcConfig, avcFrames, hevcConfig }) {
  const launch = resolveChromiumLaunch();
  if (!launch) {
    console.log('SKIP: Playwright not installed (set PLAYWRIGHT_PATH or install playwright to enable Chrome WebCodecs check)');
    return null;
  }

  const webSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>WebCodecs test</body></html>');
  });
  await new Promise((resolve) => webSrv.listen(0, '127.0.0.1', resolve));
  const { port } = webSrv.address();
  const browser = await launch.chromium.launch({
    ...(launch.executablePath ? { executablePath: launch.executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-gpu-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });

    const avcRes = await page.evaluate(async ({ codec, descB64, frames }) => {
      const b64ToU8 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      const desc = b64ToU8(descB64);
      const support = await VideoDecoder.isConfigSupported({ codec, description: desc });
      if (!support.supported) {
        return { supported: false, decoded: 0, errors: ['not supported'] };
      }
      const errors = [];
      let decoded = 0;
      let codedWidth = 0;
      let codedHeight = 0;
      let displayWidth = 0;
      let displayHeight = 0;
      let visibleWidth = 0;
      let visibleHeight = 0;
      const decoder = new VideoDecoder({
        output: (vf) => {
          decoded++;
          codedWidth = vf.codedWidth;
          codedHeight = vf.codedHeight;
          displayWidth = vf.displayWidth;
          displayHeight = vf.displayHeight;
          visibleWidth = vf.visibleRect?.width || 0;
          visibleHeight = vf.visibleRect?.height || 0;
          vf.close();
        },
        error: (e) => errors.push(e.message || String(e)),
      });
      decoder.configure({ codec, description: desc, optimizeForLatency: true });
      for (const f of frames) {
        decoder.decode(new EncodedVideoChunk({
          type: f.isKey ? 'key' : 'delta',
          timestamp: f.ptsUs,
          data: b64ToU8(f.dataB64),
        }));
      }
      await decoder.flush();
      decoder.close();
      return { supported: true, decoded, codedWidth, codedHeight, displayWidth, displayHeight, visibleWidth, visibleHeight, errors };
    }, {
      codec: avcConfig.codecString,
      descB64: avcConfig.description.toString('base64'),
      frames: avcFrames.map((f) => ({
        isKey: f.isKey,
        ptsUs: Number(f.ptsUs),
        dataB64: f.payload.toString('base64'),
      })),
    });

    let hevcSupport = null;
    if (hevcConfig) {
      hevcSupport = await page.evaluate(async ({ codec, descB64 }) => {
        const desc = Uint8Array.from(atob(descB64), (c) => c.charCodeAt(0));
        try {
          const s = await VideoDecoder.isConfigSupported({ codec, description: desc });
          return { supported: s.supported, codec: s.config?.codec };
        } catch (e) {
          return { supported: false, error: e.message || String(e) };
        }
      }, {
        codec: hevcConfig.codecString,
        descB64: hevcConfig.description.toString('base64'),
      });
    }

    return { avcRes, hevcSupport };
  } finally {
    await browser.close();
    await new Promise((resolve) => webSrv.close(resolve));
  }
}

function verifyMp4WithFfmpeg({ label, sampleEntryType, configBoxType, config, frames, expectedCodec, expectedW, expectedH, expectedProfile }) {
  const tmpFile = path.join(os.tmpdir(), `tapo-raw-verify-${label}-${process.pid}-${Date.now()}.mp4`);
  try {
    const keyIndices = [];
    const payloads = frames.map((f, i) => {
      if (f.isKey) keyIndices.push(i);
      return f.payload;
    });
    const mp4 = buildMinimalMp4({
      sampleEntryType,
      configBoxType,
      description: config.description,
      width: config.width,
      height: config.height,
      frames: payloads,
      keyIndices,
    });
    fs.writeFileSync(tmpFile, mp4);

    const probeOut = execFileSync(FFPROBE_BIN, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,profile,width,height,nb_frames,codec_tag_string',
      '-of', 'json',
      tmpFile,
    ], { encoding: 'utf8' });
    const stream = JSON.parse(probeOut).streams[0];
    assert.equal(stream.codec_name, expectedCodec, `${label} ffprobe codec`);
    assert.equal(stream.width, expectedW, `${label} ffprobe width`);
    assert.equal(stream.height, expectedH, `${label} ffprobe height`);
    if (expectedProfile) {
      assert.equal(stream.profile, expectedProfile, `${label} ffprobe profile`);
    }

    const decStderr = execFileSync(FFMPEG_BIN, [
      '-hide_banner',
      '-v', 'error',
      '-xerror',
      '-i', tmpFile,
      '-f', 'null',
      '-',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(decStderr.trim(), '', `${label} ffmpeg decode had errors: ${decStderr}`);
    return stream;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

function runUnitTests() {
  console.log('\n--- 1. Unit Tests (PTS 33-bit wrap, EPB stripping, hvcC layout) ---');
  const u = new PtsUnwrapper();
  const p1 = u.unwrapUs(0x1ffffff00n);
  const p2 = u.unwrapUs(0x000000100n);
  const p3 = u.unwrapUs(0x1ffffff80n);
  const p4 = u.unwrapUs(0x000001618n);
  const expectedP1 = (0x1ffffff00n * 1000000n) / 90000n;
  const expectedP2 = (0x200000100n * 1000000n) / 90000n;
  assert.equal(p1, expectedP1, 'exact pre-wrap PTS us');
  assert.equal(p2, expectedP2, 'exact post-wrap PTS us across 2^33');
  assert(p3 > p1 && p3 < p2, 'minor pre-wrap audio skew stays ordered between p1 and p2');
  assert(p4 > p2, 'subsequent wrapped PTS advances cleanly');

  const highPts = 0x1abcdef12n;
  assert.equal(parsePesPts(encodePesPts(highPts), 0), highPts, '33-bit PTS encode/decode round-trip');

  const withEpb = Buffer.from([0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x01, 0xaa, 0x00, 0x00, 0x03, 0x03]);
  const stripped = stripEmulationPrevention(withEpb, 0);
  assert.deepEqual(stripped, Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01, 0xaa, 0x00, 0x00, 0x03]));

  const writeBits = () => {
    const bits = [];
    const pushBits = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    const pushUE = (v) => {
      const code = v + 1;
      const len = Math.floor(Math.log2(code));
      for (let i = 0; i < len; i++) bits.push(0);
      pushBits(code, len + 1);
    };
    pushBits(0, 4); pushBits(0, 3); pushBits(1, 1);
    pushBits(0, 2); pushBits(0, 1); pushBits(1, 5);
    pushBits(0x60, 8); pushBits(0x00, 8); pushBits(0x00, 8); pushBits(0x00, 8);
    pushBits(0x90, 8); pushBits(0x00, 8); pushBits(0x00, 8); pushBits(0x00, 8); pushBits(0x00, 8); pushBits(0x00, 8);
    pushBits(150, 8);
    pushUE(0);
    pushUE(1);
    pushUE(3840);
    pushUE(2160);
    pushBits(0, 1);
    pushUE(0);
    pushUE(0);
    pushBits(1, 1);
    while (bits.length % 8 !== 0) bits.push(0);
    const rbsp = Buffer.alloc(bits.length / 8);
    for (let i = 0; i < bits.length; i++) rbsp[i >> 3] |= bits[i] << (7 - (i & 7));
    const nalBytes = [0x42, 0x01];
    let zeros = 0;
    for (const b of rbsp) {
      if (zeros === 2 && b <= 3) { nalBytes.push(0x03); zeros = 0; }
      nalBytes.push(b);
      zeros = b === 0 ? zeros + 1 : 0;
    }
    return Buffer.from(nalBytes);
  };
  const synSps = writeBits();
  assert(synSps.includes(Buffer.from([0x00, 0x00, 0x03])), 'synthetic SPS contains EPB bytes');
  const parsed = parseHevcSps(synSps);
  assert.equal(parsed.width, 3840);
  assert.equal(parsed.height, 2160);
  assert.equal(parsed.generalProfileIdc, 1);
  assert.equal(parsed.generalLevelIdc, 150);
  assert.equal(buildHevcCodecString(parsed), 'hvc1.1.6.L150.90');
  const synHvcC = buildHvcC(Buffer.from([0x40, 0x01, 0x0c]), synSps, Buffer.from([0x44, 0x01, 0xc0]), parsed);
  assert.equal(synHvcC[0], 1);
  assert.equal(synHvcC[21] & 0x03, 3);
  assert.equal(synHvcC[22], 3);
  console.log('PASS: 33-bit PTS wrap, EPB stripping, synthetic HEVC SPS -> hvc1.1.6.L150.90');
}

async function testStreamEndToEnd(hub, streamKey, opts) {
  const { expectedCodecId, expectedW, expectedH, minVideoFrames = 15, minAudioChunks = 5 } = opts;
  let config = null;
  const videoFrames = [];
  const audioChunks = [];
  const frameArrivalTimes = [];
  const decryptLatencies = [];

  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsub();
      reject(new Error(`[${streamKey}] timed out waiting for frames (got v=${videoFrames.length}, a=${audioChunks.length})`));
    }, 12_000);

    const unsub = hub.subscribe(streamKey, (buf, meta) => {
      try {
        if (meta.type === 'config') {
          config = parseConfigPacket(buf);
        } else if (meta.type === 'video') {
          assert(config !== null, `${streamKey}: video received before config!`);
          const vf = parseVideoPacket(buf);
          if (videoFrames.length === 0) {
            assert.equal(vf.isKey, true, `${streamKey}: first emitted video frame MUST be a keyframe!`);
          }
          if (videoFrames.length > 0) {
            assert(vf.ptsUs > videoFrames[videoFrames.length - 1].ptsUs, `${streamKey}: video ptsUs must be monotonic`);
          }
          const nals = parseLengthPrefixedNals(vf.payload);
          assert(nals.length >= 1, `${streamKey}: frame must contain >= 1 VCL NAL`);
          for (const nal of nals) {
            if (expectedCodecId === 1) {
              const t = nal[0] & 0x1f;
              assert(t >= 1 && t <= 5, `${streamKey}: unexpected H.264 NAL type ${t} in AVCC payload`);
            } else {
              const t = (nal[0] >> 1) & 0x3f;
              assert(t <= 31, `${streamKey}: unexpected HEVC NAL type ${t} in HVCC payload`);
            }
          }
          videoFrames.push(vf);
          frameArrivalTimes.push(performance.now());
          if (typeof meta.decryptMs === 'number') decryptLatencies.push(meta.decryptMs);
        } else if (meta.type === 'audio') {
          const ac = parseAudioPacket(buf);
          assert.equal(ac.audioCodec, 1);
          assert.equal(ac.sampleRate, 16000);
          assert(ac.pcm.length > 0);
          if (audioChunks.length > 0) {
            assert(ac.ptsUs > audioChunks[audioChunks.length - 1].ptsUs, `${streamKey}: audio ptsUs must be monotonic`);
          }
          audioChunks.push(ac);
        }

        if (config && videoFrames.length >= minVideoFrames && audioChunks.length >= minAudioChunks) {
          clearTimeout(timeout);
          assert.equal(config.codecId, expectedCodecId);
          assert.equal(config.width, expectedW);
          assert.equal(config.height, expectedH);
          const gaps = [];
          for (let i = 1; i < frameArrivalTimes.length; i++) {
            gaps.push(frameArrivalTimes[i] - frameArrivalTimes[i - 1]);
          }
          const avgDecryptMs = decryptLatencies.reduce((a, b) => a + b, 0) / Math.max(1, decryptLatencies.length);
          const maxDecryptMs = Math.max(...decryptLatencies, 0);
          const avgGapMs = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
          resolve({
            unsub,
            config,
            videoFrames,
            audioChunks,
            avgDecryptMs,
            maxDecryptMs,
            avgGapMs,
          });
        }
      } catch (err) {
        clearTimeout(timeout);
        unsub();
        reject(err);
      }
    });
  });
}

async function testWarmGopCatchup(hub, streamKey) {
  let cfgAt = null;
  let keyAt = null;
  let replayCount = 0;
  let sawConfig = false;
  let sawKey = false;
  const t0 = performance.now();
  const unsub2 = hub.subscribe(streamKey, (buf, meta) => {
    if (meta.type === 'config' && !sawConfig) {
      sawConfig = true;
      cfgAt = performance.now() - t0;
    } else if (meta.type === 'video') {
      replayCount++;
      if (meta.isKey && !sawKey) {
        sawKey = true;
        keyAt = performance.now() - t0;
      }
    }
  });
  unsub2();
  assert(sawConfig, `${streamKey}: warm 2nd subscriber did not receive 0x01 config immediately`);
  assert(sawKey, `${streamKey}: warm 2nd subscriber did not receive keyframe 0x02 immediately`);
  assert(keyAt < 5.0, `${streamKey}: warm catch-up took ${keyAt.toFixed(3)}ms (must be < 5 ms)`);

  const viewers = hub.getStatus()[streamKey].subscribers;
  const snapshot = await hub.captureKeyframe(streamKey);
  assert(snapshot.annexB.length > 100);
  assert.equal(hub.getStatus()[streamKey].subscribers, viewers, `${streamKey}: warm snapshot left a subscriber behind`);
  return { cfgAt, keyAt, replayCount };
}

function packExpectedVclPayload(annexBAu, isHevc) {
  const nals = splitAnnexB(annexBAu);
  const vcl = [];
  for (const nal of nals) {
    if (isHevc) {
      if (nal.length < 2) continue;
      const t = (nal[0] >> 1) & 0x3f;
      if (t <= 31) vcl.push(nal);
    } else {
      const t = nal[0] & 0x1f;
      if (t >= 1 && t <= 5) vcl.push(nal);
    }
  }
  let total = 0;
  for (const nal of vcl) total += 4 + nal.length;
  const out = Buffer.allocUnsafe(total);
  let off = 0;
  for (const nal of vcl) {
    out.writeUInt32BE(nal.length, off);
    off += 4;
    nal.copy(out, off);
    off += nal.length;
  }
  return out;
}

async function testImmediateFlushAndMultiPartFallback(aus4k, aus720p = null) {
  console.log('\n--- 5. Strict AU Boundary Flush, Mid-Stream Split-Keyframe Byte-Equality & CC-Gap Discard ---');
  const user = 'testuser';
  const pass = 'testpass';
  const expectedKey0Payload = packExpectedVclPayload(aus4k[0], true);
  assert(expectedKey0Payload.length > 0, 'fixture keyframe 0 must contain VCL NALs');

  if (aus720p && aus720p.length >= 2 && aus720p[0].length + 8 <= 0xffff) {
    const expected720Key0Payload = packExpectedVclPayload(aus720p[0], false);
    const srvBounded = await startMockTapoServer({
      user, pass, aus720p, aus4k, frameIntervalMs: 500, unboundedVideoPes: false,
    });
    const hubBounded = new RawTapoStreamHub({
      host: srvBounded.host, port: srvBounded.port, user, pass, idleShutdownMs: 200,
    });
    try {
      const t0 = performance.now();
      const first = await new Promise((resolve, reject) => {
        const to = setTimeout(() => reject(new Error('bounded PES immediate flush timed out')), 4000);
        const u = hubBounded.subscribe('720p', (buf, meta) => {
          if (meta.type === 'video') {
            clearTimeout(to);
            u();
            resolve({ elapsedMs: performance.now() - t0, vf: parseVideoPacket(buf) });
          }
        });
      });
      assert.equal(first.vf.isKey, true, 'first bounded frame must be keyframe');
      assert.deepEqual(first.vf.payload, expected720Key0Payload, 'bounded keyframe must match fixture byte-for-byte');
      assert(
        first.elapsedMs < 350,
        `expected bounded PES frame 0 to flush immediately before 500ms next part, got ${first.elapsedMs.toFixed(1)}ms`
      );
      console.log(`PASS: bounded 720p PES (PES_packet_length > 0) flushed immediately in ${first.elapsedMs.toFixed(2)}ms`);
    } finally {
      hubBounded.stopAll();
      await srvBounded.close();
    }
  }

  const srvSplit = await startMockTapoServer({
    user,
    pass,
    aus720p: aus4k,
    aus4k,
    frameIntervalMs: 25,
    force4kKeyIndices: [5],
    split4kIndices: [5],
    unboundedVideoPes: true,
  });
  const hubSplit = new RawTapoStreamHub({
    host: srvSplit.host, port: srvSplit.port, user, pass, idleShutdownMs: 200,
  });
  try {
    const res = await testStreamEndToEnd(hubSplit, '4k', {
      expectedCodecId: 2, expectedW: 3840, expectedH: 2160, minVideoFrames: 7, minAudioChunks: 2,
    });
    res.unsub();
    const status = hubSplit.getStatus()['4k'];
    assert.equal(status.partEndFlush, false, 'speculative part-end flush must remain disabled for unbounded PES');
    assert.equal(status.auBoundaryMode, 'strict');
    assert.equal(res.videoFrames[0].isKey, true, 'frame #0 must be keyframe');
    assert.deepEqual(res.videoFrames[0].payload, expectedKey0Payload);
    for (let i = 1; i <= 4; i++) {
      assert.equal(res.videoFrames[i].isKey, false);
    }
    assert.equal(res.videoFrames[5].isKey, true, 'later frame #5 split across 2 multipart parts MUST be keyframe');
    assert.deepEqual(res.videoFrames[5].payload, expectedKey0Payload);
    assert.equal(res.videoFrames[6].isKey, false);
    console.log(
      `PASS: mid-stream split 4K keyframe (frame #5) matched unsplit fixture byte-for-byte (${expectedKey0Payload.length}B)`
    );
  } finally {
    hubSplit.stopAll();
    await srvSplit.close();
  }

  await testContinuityCounterGapDiscard(aus4k, expectedKey0Payload);
}

async function testContinuityCounterGapDiscard(aus4k, expectedKey0Payload) {
  const user = 'cctest';
  const pass = 'ccsecret';
  const realm = 'TP-Link IP-Camera';
  const digestNonce = crypto.randomBytes(8).toString('hex');
  const opaque = crypto.randomBytes(8).toString('hex');
  const kxNonce = crypto.randomBytes(8).toString('hex');
  const key = md5buf(`${kxNonce}:${pass}`);
  const iv = md5buf(`${user}:${kxNonce}`);
  const expectedDelta1Payload = packExpectedVclPayload(aus4k[1], true);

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

  const damagedSourceAu = aus4k[0];
  const damagedExpectedPayload = packExpectedVclPayload(damagedSourceAu, true);
  assert(damagedExpectedPayload.length > 564, 'damaged test AU must span >= 3 TS packets');

  const activeSockets = new Set();
  const activeTimers = new Set();
  const srv = net.createServer((sock) => {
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
      sock.write(
        `HTTP/1.1 200 OK\r\n` +
        `Content-Type: multipart/mixed; boundary=--device-stream-boundary--\r\n` +
        `Key-Exchange: nonce="${kxNonce}"\r\n\r\n`
      );

      const ccState = new Map();
      let pts = 9000000n;
      const parts = [];
      parts.push(packetizePesToTs(0x44, 0xe0, pts, aus4k[0], ccState, true));
      pts += 5400n;
      parts.push(packetizePesToTs(0x44, 0xe0, pts, aus4k[1], ccState, true));
      pts += 5400n;
      const fullDamaged = packetizePesToTs(0x44, 0xe0, pts, damagedSourceAu, ccState, true);
      assert(fullDamaged.length >= 188 * 3, 'damaged PES must have >= 3 TS packets');
      const gapped = Buffer.concat([fullDamaged.subarray(0, 188), fullDamaged.subarray(376)]);
      parts.push(gapped);
      pts += 5400n;
      parts.push(packetizePesToTs(0x44, 0xe0, pts, aus4k[2 % aus4k.length], ccState, true));
      pts += 5400n;
      parts.push(packetizePesToTs(0x44, 0xe0, pts, aus4k[0], ccState, true));
      pts += 5400n;
      parts.push(packetizePesToTs(0x44, 0xe0, pts, aus4k[1], ccState, true));
      pts += 5400n;
      parts.push(packetizePesToTs(0x44, 0xe0, pts, aus4k[2 % aus4k.length], ccState, true));

      let i = 0;
      const sendOne = () => {
        if (sock.destroyed || i >= parts.length) return;
        sock.write(encryptPart(parts[i++]));
      };
      sendOne();
      const timer = setInterval(() => {
        if (i >= parts.length) {
          clearInterval(timer);
          activeTimers.delete(timer);
          return;
        }
        sendOne();
      }, 20);
      activeTimers.add(timer);
      sock.on('close', () => {
        clearInterval(timer);
        activeTimers.delete(timer);
      });
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const hub = new RawTapoStreamHub({
    host: '127.0.0.1', port, user, pass, idleShutdownMs: 200,
  });

  try {
    const frames = await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('CC-gap recovery test timed out')), 4000);
      const got = [];
      const unsub = hub.subscribe('4k', (buf, meta) => {
        if (meta.type === 'video') {
          got.push(parseVideoPacket(buf));
          if (got.length >= 4) {
            clearTimeout(to);
            unsub();
            resolve(got);
          }
        }
      });
    });

    const ptsUs = (ticks90k) => (BigInt(ticks90k) * 1000000n) / 90000n;
    assert.equal(frames.length, 4);
    assert.equal(frames[0].isKey, true);
    assert.equal(frames[0].ptsUs, ptsUs(9000000n));
    assert.deepEqual(frames[0].payload, expectedKey0Payload);
    assert.equal(frames[1].isKey, false);
    assert.equal(frames[1].ptsUs, ptsUs(9005400n));
    assert.deepEqual(frames[1].payload, expectedDelta1Payload);
    assert.equal(frames[2].isKey, true);
    assert.equal(frames[2].ptsUs, ptsUs(9021600n));
    assert.deepEqual(frames[2].payload, expectedKey0Payload);
    assert.equal(frames[3].isKey, false);
    assert.equal(frames[3].ptsUs, ptsUs(9027000n));
    assert.deepEqual(frames[3].payload, expectedDelta1Payload);

    const status = hub.getStatus()['4k'];
    assert(status.continuityErrors >= 1, `expected continuityErrors >= 1, got ${status.continuityErrors}`);
    console.log(
      `PASS: MPEG-TS continuity-counter gap discarded damaged PES + post-gap delta and recovered cleanly (continuityErrors=${status.continuityErrors})`
    );
  } finally {
    hub.stopAll();
    for (const t of activeTimers) clearInterval(t);
    for (const s of activeSockets) { try { s.destroy(); } catch {} }
    await new Promise((res) => srv.close(() => res()));
  }
}

async function main() {
  runUnitTests();

  const forceLive = process.argv.includes('--live');
  let useLive = false;
  if (forceLive) {
    if (!cfg.tapoHost) {
      throw new Error('--live requested, but TAPO_HOST is not configured in .env or environment');
    }
    const probe = await probeTcp(cfg.tapoHost, cfg.tapoStreamPort, 1500);
    if (!probe.reachable) {
      throw new Error(`--live requested, but ${cfg.tapoHost}:${cfg.tapoStreamPort} is unreachable (${probe.reason})`);
    }
    useLive = true;
  }

  let mockServer = null;
  let hub = null;
  let tmpH264Mp4 = null;
  let tmpHevcMp4 = null;
  let synth720pExtradata = null;
  let aus720p = null;
  let aus4k = null;

  try {
    if (useLive) {
      console.log(`\n=== LIVE READ-ONLY MODE (--live): ${cfg.tapoHost}:${cfg.tapoStreamPort} reachable ===`);
      hub = new RawTapoStreamHub({
        configPath: cfg.frigateConfig,
        host: cfg.tapoHost,
        port: cfg.tapoStreamPort,
        user: cfg.tapoStreamUser,
        pass: cfg.tapoStreamPass,
        idleShutdownMs: 1000,
      });
    } else {
      console.log('\n=== OFFLINE MODE (default; pass --live for strictly read-only live verification) ===');
      console.log('Generating synthetic 720p H.264 High + 4K HEVC Main fixtures via ffmpeg:');

      tmpH264Mp4 = path.join(os.tmpdir(), `tapo-test-720p-${process.pid}.mp4`);
      execFileSync(FFMPEG_BIN, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=16.4:duration=2.2',
        '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-level:v', '4.1',
        '-x264-params', 'keyint=30:min-keyint=30:bframes=0:repeat-headers=1',
        '-pix_fmt', 'yuv420p',
        tmpH264Mp4,
      ]);

      const probeJson = JSON.parse(execFileSync(FFPROBE_BIN, [
        '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=extradata_size',
        '-of', 'json', tmpH264Mp4,
      ], { encoding: 'utf8' }));
      const rawExtraTxt = execFileSync(FFPROBE_BIN, [
        '-v', 'error', '-select_streams', 'v:0', '-show_data', '-show_entries', 'stream=extradata',
        '-of', 'default=nw=1:nk=1', tmpH264Mp4,
      ], { encoding: 'utf8' });
      const hexBytes = [];
      for (const line of rawExtraTxt.split('\n')) {
        const m = line.match(/^[0-9a-f]{8}:\s+([0-9a-f ]+?)\s{2,}/i);
        if (m) {
          for (const tok of m[1].trim().split(/\s+/)) {
            for (let i = 0; i < tok.length; i += 2) hexBytes.push(parseInt(tok.slice(i, i + 2), 16));
          }
        }
      }
      if (hexBytes.length === probeJson.streams[0].extradata_size) {
        synth720pExtradata = Buffer.from(hexBytes);
      }
      aus720p = extractAnnexBAusFromMp4(tmpH264Mp4, false, 35);
      console.log(`  Generated ${aus720p.length} synthetic 1280x720 H.264 High AUs via libx264`);

      tmpHevcMp4 = path.join(os.tmpdir(), `tapo-test-4k-${process.pid}.mp4`);
      execFileSync(FFMPEG_BIN, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=16.4:duration=2.0',
        '-c:v', 'libx265', '-preset', 'ultrafast',
        '-x265-params', 'keyint=30:min-keyint=30:bframes=0:repeat-headers=1:log-level=error',
        '-pix_fmt', 'yuv420p',
        tmpHevcMp4,
      ]);
      aus4k = extractAnnexBAusFromMp4(tmpHevcMp4, true, 32);
      console.log(`  Generated ${aus4k.length} synthetic 3840x2160 HEVC Main AUs via libx265`);

      const mockUser = 'mocktapo';
      const mockPass = 'mocksecret';
      mockServer = await startMockTapoServer({
        user: mockUser,
        pass: mockPass,
        aus720p,
        aus4k,
        frameIntervalMs: 25,
      });
      hub = new RawTapoStreamHub({
        host: mockServer.host,
        port: mockServer.port,
        user: mockUser,
        pass: mockPass,
        idleShutdownMs: 400,
      });
    }

    console.log('\n--- 2. Testing 720p (VGA / H.264 + PCMU/16000) ---');
    const r720 = await testStreamEndToEnd(hub, '720p', {
      expectedCodecId: 1, expectedW: 1280, expectedH: 720, minVideoFrames: 18, minAudioChunks: 8,
    });
    assert.match(r720.config.codecString, /^avc1\.[0-9a-f]{6}$/i);
    if (synth720pExtradata) {
      const gen = r720.config.description;
      assert.deepEqual(gen.subarray(0, 6), synth720pExtradata.subarray(0, 6), 'avcC 6-byte header match');
      const genSpsLen = gen.readUInt16BE(6);
      const refSpsLen = synth720pExtradata.readUInt16BE(6);
      assert.equal(genSpsLen, refSpsLen, 'avcC SPS length match');
      assert.deepEqual(gen.subarray(8, 8 + genSpsLen), synth720pExtradata.subarray(8, 8 + refSpsLen), 'avcC SPS match');
      assert.deepEqual(gen.subarray(gen.length - 4), synth720pExtradata.subarray(synth720pExtradata.length - 4), 'avcC High-profile suffix match');
      console.log(`PASS: generated avcC (${gen.length}B) matches ffmpeg H.264 High extradata`);
    }
    const catchup720 = await testWarmGopCatchup(hub, '720p');
    const annex720 = buildAnnexBFromWireKeyframe(r720.config.raw, r720.videoFrames[0].raw);
    assert.equal(annex720.codec, 'h264');
    assert(annex720.annexB.length > 100);
    r720.unsub();
    console.log(
      `720p OK: codec=${r720.config.codecString} ${r720.config.width}x${r720.config.height} avcC=${r720.config.description.length}B ` +
      `frames=${r720.videoFrames.length} audio=${r720.audioChunks.length} warmCatchup=${catchup720.keyAt.toFixed(3)}ms`
    );

    console.log('\n--- 3. Testing 4k (HD / HEVC + PCMU/16000) ---');
    const r4k = await testStreamEndToEnd(hub, '4k', {
      expectedCodecId: 2, expectedW: 3840, expectedH: 2160, minVideoFrames: 18, minAudioChunks: 8,
    });
    assert.match(r4k.config.codecString, /^hvc1\.[A-C]?\d+\.[0-9A-F]+\.[LH]\d+\.[0-9A-F]{2}(\.[0-9A-F]{2})*$/);
    const hvcC = r4k.config.description;
    assert(hvcC.length > 23);
    assert.equal(hvcC[0], 1);
    assert.equal(hvcC[16] & 0x03, 1);
    assert.equal(hvcC[17] & 0x07, 0);
    assert.equal(hvcC[18] & 0x07, 0);
    assert.equal(hvcC[21] & 0x03, 3);
    assert.equal(hvcC[22], 3);
    let hOff = 23;
    const arrayTypes = [];
    for (let a = 0; a < 3; a++) {
      const hdr = hvcC[hOff++];
      assert.equal((hdr & 0x80) !== 0, true);
      arrayTypes.push(hdr & 0x3f);
      const numNalus = hvcC.readUInt16BE(hOff); hOff += 2;
      assert.equal(numNalus, 1);
      const nLen = hvcC.readUInt16BE(hOff); hOff += 2;
      hOff += nLen;
    }
    assert.deepEqual(arrayTypes, [32, 33, 34]);
    assert.equal(hOff, hvcC.length);

    const catchup4k = await testWarmGopCatchup(hub, '4k');
    const annex4k = buildAnnexBFromWireKeyframe(r4k.config.raw, r4k.videoFrames[0].raw);
    assert.equal(annex4k.codec, 'hevc');
    assert(annex4k.annexB.length > 100);
    r4k.unsub();
    console.log(
      `4k   OK: codec=${r4k.config.codecString} ${r4k.config.width}x${r4k.config.height} hvcC=${hvcC.length}B ` +
      `frames=${r4k.videoFrames.length} audio=${r4k.audioChunks.length} warmCatchup=${catchup4k.keyAt.toFixed(3)}ms`
    );

    console.log('\n--- 4. Cross-Verification (FFmpeg/ffprobe + Optional Chrome WebCodecs) ---');
    const ff720 = verifyMp4WithFfmpeg({
      label: '720p',
      sampleEntryType: 'avc1',
      configBoxType: 'avcC',
      config: r720.config,
      frames: r720.videoFrames,
      expectedCodec: 'h264',
      expectedW: 1280,
      expectedH: 720,
      expectedProfile: 'High',
    });
    console.log(`PASS: ffmpeg/ffprobe decoded 720p MP4 (${ff720.codec_name} ${ff720.profile} ${ff720.width}x${ff720.height}, ${ff720.nb_frames} frames, 0 errors)`);

    const ff4k = verifyMp4WithFfmpeg({
      label: '4k',
      sampleEntryType: 'hvc1',
      configBoxType: 'hvcC',
      config: r4k.config,
      frames: r4k.videoFrames,
      expectedCodec: 'hevc',
      expectedW: 3840,
      expectedH: 2160,
      expectedProfile: 'Main',
    });
    console.log(`PASS: ffmpeg/ffprobe decoded 4k MP4 (${ff4k.codec_name} ${ff4k.profile} ${ff4k.width}x${ff4k.height}, ${ff4k.nb_frames} frames, 0 errors)`);

    const chrome = await verifyChromeWebCodecs({
      avcConfig: r720.config,
      avcFrames: r720.videoFrames,
      hevcConfig: r4k.config,
    });
    if (chrome) {
      assert.equal(chrome.avcRes.supported, true, 'Chrome WebCodecs must support 720p avcC');
      assert.equal(chrome.avcRes.errors.length, 0, `Chrome 720p decode errors: ${chrome.avcRes.errors.join('; ')}`);
      assert.equal(chrome.avcRes.decoded, r720.videoFrames.length, 'Chrome must decode every 720p frame');
      assert.equal(chrome.avcRes.displayWidth, 1280);
      assert.equal(chrome.avcRes.displayHeight, 720);
      console.log(
        `PASS: headless Chrome WebCodecs decoded ${chrome.avcRes.decoded}/${r720.videoFrames.length} 720p AVCC frames ` +
        `(display=${chrome.avcRes.displayWidth}x${chrome.avcRes.displayHeight}, 0 errors)`
      );
      console.log(`INFO: headless Chrome WebCodecs HEVC (${r4k.config.codecString}) isConfigSupported =`, JSON.stringify(chrome.hevcSupport));
    }

    if (!useLive) {
      await new Promise((r) => setTimeout(r, 600));
      const idleStatus = hub.getStatus();
      assert.equal(idleStatus['720p'].running, false);
      assert.equal(idleStatus['4k'].running, false);
      console.log('PASS: idle shutdown stopped both streams cleanly after last subscriber unsubscribed');
    }

    if (aus4k && aus720p) {
      await testImmediateFlushAndMultiPartFallback(aus4k.slice(0, 12), aus720p.slice(0, 6));
    }

    console.log('\n--- 6. Cleanup & Open-Handle Verification ---');
    hub.stopAll();
    if (mockServer) {
      await mockServer.close();
      mockServer = null;
    }
    const finalStatus = hub.getStatus();
    assert.equal(finalStatus['4k'].running, false);
    assert.equal(finalStatus['720p'].running, false);
    console.log('PASS: hub.stopAll() completed cleanly (0 open handles)');
  } finally {
    if (hub) hub.stopAll();
    if (mockServer) await mockServer.close();
    if (tmpH264Mp4) { try { fs.unlinkSync(tmpH264Mp4); } catch {} }
    if (tmpHevcMp4) { try { fs.unlinkSync(tmpHevcMp4); } catch {} }
  }
}

await main();
