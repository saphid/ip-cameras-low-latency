/**
 * Zero-Buffer Reolink Video Doorbell PoE HTTP-FLV Demuxer & Multi-Subscriber Hub
 *
 * Measured on Reolink Video Doorbell PoE (D340P):
 * - Direct HTTP-FLV (/flv?port=1935&app=bcs&stream=channel0_{main|ext|sub}.bcs)
 *   beats local go2rtc RTSP by 146–256 ms on every IDR keyframe.
 * - Zero FFmpeg, zero transcoding, zero RTP FU-A reassembly: FLV natively delivers
 *   ISO 14496-15 avcC, 4-byte length-prefixed AVCC H.264 NALUs, and AAC-LC 16kHz
 *   AudioSpecificConfig (0x14 0x08) + raw AAC frames.
 * - Zero-cold-start GOP ring buffer delivers <1 ms instant catch-up to warm clients.
 * - Strict zero-connection idle teardown (default idleShutdownMs=0: stops upstream
 *   FLV socket immediately on last unsubscribe).
 * - Fail-closed credential lookup from Frigate's 0600 config.yaml (front_door only);
 *   never logs or exposes secrets.
 */

import fs from 'node:fs';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

const DEFAULT_FRIGATE_CONFIG = process.env.FRIGATE_CONFIG || '';
const DEFAULT_CAMERA_HOST = (process.env.REOLINK_HOST || process.env.CAMERA_HOST || '').trim();
const DEFAULT_FLV_PORT = parseInt(process.env.REOLINK_PORT || process.env.CAMERA_PORT || '80', 10);
const DEFAULT_IDLE_SHUTDOWN_MS = 0;
const MAX_GOP_FRAMES = 64;
const MAX_INCOMING_BUF_BYTES = 12 * 1024 * 1024;
const MAX_FLV_TAG_BYTES = 4 * 1024 * 1024;
const FLV_TS_MODULO = 1n << 32n;
const FLV_TS_HALF = 1n << 31n;

const H264_HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

const STREAM_SPECS = Object.freeze({
  main: Object.freeze({ flvStream: 'channel0_main.bcs', label: '5MP Ultra', defaultWidth: 2560, defaultHeight: 1920 }),
  ext: Object.freeze({ flvStream: 'channel0_ext.bcs', label: 'Balanced', defaultWidth: 896, defaultHeight: 672 }),
  sub: Object.freeze({ flvStream: 'channel0_sub.bcs', label: 'Low BW', defaultWidth: 640, defaultHeight: 480 }),
});

const hex2 = (n) => (n & 0xff).toString(16).padStart(2, '0');

/**
 * Fail-closed credential loader scoped strictly to root YAML path `go2rtc.streams.<streamKey>`
 * (and matching `hostHint` when supplied). Rejects nested `go2rtc`, intervening mappings,
 * `cameras.<streamKey>`, comments, and unsupported shapes.
 */
export function loadReolinkCreds(
  configPath = DEFAULT_FRIGATE_CONFIG,
  hostHint = DEFAULT_CAMERA_HOST,
  streamKey = 'front_door'
) {
  const txt = fs.readFileSync(configPath, 'utf8');
  const lines = txt.split(/\r?\n/);

  const streamKeyRe = new RegExp(`^${streamKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(?:\\s*(.*))?$`);
  const candidates = [];

  let inGo2rtc = false;
  let go2rtcChildIndent = null;
  let inStreams = false;
  let streamsIndent = -1;
  let streamsChildIndent = null;
  let skipSubtreeIndent = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    // Exit skipped nested subtrees once indentation returns to or above the skipped key
    if (skipSubtreeIndent !== null) {
      if (indent > skipSubtreeIndent) continue;
      skipSubtreeIndent = null;
    }

    // Root-level section transitions (indent === 0)
    if (indent === 0) {
      inStreams = false;
      streamsIndent = -1;
      streamsChildIndent = null;
      go2rtcChildIndent = null;
      inGo2rtc = /^go2rtc:\s*(?:#.*)?$/.test(trimmed);
      continue;
    }

    if (!inGo2rtc) continue;

    // Track direct children of root `go2rtc:` only
    if (!inStreams) {
      if (go2rtcChildIndent === null) go2rtcChildIndent = indent;
      if (indent > go2rtcChildIndent) continue;
      if (indent < go2rtcChildIndent) {
        inGo2rtc = false;
        continue;
      }
      if (/^streams:\s*(?:#.*)?$/.test(trimmed)) {
        inStreams = true;
        streamsIndent = indent;
        streamsChildIndent = null;
      } else {
        skipSubtreeIndent = indent;
      }
      continue;
    }

    // Inside `go2rtc.streams`: only direct child keys at `streamsChildIndent` are valid stream names
    if (indent <= streamsIndent) {
      inStreams = false;
      streamsIndent = -1;
      streamsChildIndent = null;
      if (indent === go2rtcChildIndent) {
        skipSubtreeIndent = indent;
      }
      continue;
    }

    if (streamsChildIndent === null) {
      if (trimmed.startsWith('-')) {
        // Unsupported shape: `go2rtc.streams` is a sequence instead of a mapping
        break;
      }
      streamsChildIndent = indent;
    }

    if (indent > streamsChildIndent) continue;
    if (indent < streamsChildIndent) {
      inStreams = false;
      continue;
    }

    const km = trimmed.match(streamKeyRe);
    if (!km) {
      skipSubtreeIndent = indent;
      continue;
    }

    const inlineRaw = (km[1] || '').trim();
    const inlineVal = inlineRaw.startsWith('#') ? '' : inlineRaw.replace(/\s+#.*$/, '').trim();
    if (inlineVal) {
      if (inlineVal.startsWith('{') || inlineVal.startsWith('[')) {
        throw new Error('Front door stream credentials not found in config');
      }
      candidates.push(inlineVal);
    } else {
      let listIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const ln = lines[j];
        const t = ln.trim();
        if (!t || t.startsWith('#')) continue;
        const childIndent = ln.length - ln.trimStart().length;
        const isSeqItem = t === '-' || /^-\s+/.test(t);
        if (childIndent < streamsChildIndent) break;
        if (childIndent === streamsChildIndent && !isSeqItem) break;
        if (!isSeqItem) {
          // Unsupported mapping shape under `go2rtc.streams.front_door`
          throw new Error('Front door stream credentials not found in config');
        }
        if (listIndent === null) {
          listIndent = childIndent;
        } else if (childIndent !== listIndent) {
          // Deeper dash-prefixed entry inside a nested mapping/sequence item is not a direct source
          throw new Error('Front door stream credentials not found in config');
        }
        const itemBody = t.slice(1).trim();
        const val = itemBody.startsWith('#') ? '' : itemBody.replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
        // Reject YAML mapping items (`key: value` or `key:` at EOL), while allowing valid URI scalars
        // like `ffmpeg:front_door#audio=opus` or `rtsp://...` (nonmatching scalar sources are skipped below).
        if (!val || /^[^:\s]+:(?:\s|$)/.test(val)) {
          throw new Error('Front door stream credentials not found in config');
        }
        candidates.push(val);
      }
    }
    break;
  }

  for (const entry of candidates) {
    const clean = entry.replace(/^['"]|['"]$/g, '');
    const m = clean.match(/^rtsp:\/\/([^:@/\s]+):([^@/\s]+)@([^\s:/#?]+)(?::(\d+))?\/Preview_01_/i);
    if (!m) continue;
    const host = m[3];
    if (hostHint && host.toLowerCase() !== hostHint.toLowerCase()) continue;
    return {
      user: decodeURIComponent(m[1]),
      pass: decodeURIComponent(m[2]),
      host,
      port: DEFAULT_FLV_PORT,
    };
  }

  throw new Error('Front door stream credentials not found in config');
}

/** Monotonic 32-bit FLV millisecond timestamp -> microseconds (BigInt) unwrapper. */
export class FlvTimestampUnwrapper {
  constructor() {
    this.lastExtendedMs = null;
  }

  reset() {
    this.lastExtendedMs = null;
  }

  unwrapUs(rawMs) {
    const raw = BigInt(rawMs >>> 0);
    if (this.lastExtendedMs === null) {
      this.lastExtendedMs = raw;
      return raw * 1000n;
    }
    const lastMod = this.lastExtendedMs & (FLV_TS_MODULO - 1n);
    let delta = raw - lastMod;
    if (delta < -FLV_TS_HALF) delta += FLV_TS_MODULO;
    else if (delta > FLV_TS_HALF) delta -= FLV_TS_MODULO;
    const extended = this.lastExtendedMs + delta;
    if (extended > this.lastExtendedMs) {
      this.lastExtendedMs = extended;
    }
    const clamped = extended < 0n ? 0n : extended;
    return clamped * 1000n;
  }
}

/** Strip NAL emulation prevention bytes (0x00 0x00 0x03 -> 0x00 0x00) into RBSP. */
export function stripEmulationPrevention(src, startOffset = 0) {
  const out = Buffer.allocUnsafe(Math.max(0, src.length - startOffset));
  let j = 0;
  let zeros = 0;
  for (let i = startOffset; i < src.length; i++) {
    const b = src[i];
    if (zeros >= 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out[j++] = b;
    if (b === 0x00) zeros++;
    else zeros = 0;
  }
  return out.subarray(0, j);
}

class BitReader {
  constructor(buf) {
    this.buf = buf;
    this.byteOffset = 0;
    this.bitOffset = 0;
  }

  bitsLeft() {
    return (this.buf.length - this.byteOffset) * 8 - this.bitOffset;
  }

  readBit() {
    if (this.byteOffset >= this.buf.length) {
      throw new Error('SPS unexpected EOF');
    }
    const bit = (this.buf[this.byteOffset] >> (7 - this.bitOffset)) & 1;
    this.bitOffset++;
    if (this.bitOffset === 8) {
      this.bitOffset = 0;
      this.byteOffset++;
    }
    return bit;
  }

  readBits(n) {
    if (n < 0 || n > 32 || this.bitsLeft() < n) {
      throw new Error('SPS readBits out of range');
    }
    let val = 0;
    for (let i = 0; i < n; i++) {
      val = val * 2 + this.readBit();
    }
    return val;
  }

  readUE() {
    let zeros = 0;
    while (this.readBit() === 0) {
      zeros++;
      if (zeros > 31) throw new Error('SPS Exp-Golomb overflow');
    }
    if (zeros === 0) return 0;
    if (this.bitsLeft() < zeros) throw new Error('SPS Exp-Golomb truncated');
    return Math.pow(2, zeros) - 1 + this.readBits(zeros);
  }

  readSE() {
    const u = this.readUE();
    return (u & 1) ? Math.floor((u + 1) / 2) : -Math.floor(u / 2);
  }
}

function skipH264ScalingList(r, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const deltaScale = r.readSE();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

export function parseH264Sps(sps) {
  if (!sps || sps.length < 4) throw new Error('H.264 SPS too short');
  const rbsp = stripEmulationPrevention(sps, 1);
  const r = new BitReader(rbsp);

  const profileIdc = r.readBits(8);
  const constraintSetFlags = r.readBits(8);
  const levelIdc = r.readBits(8);
  const spsId = r.readUE();
  if (spsId > 31) throw new Error('H.264 SPS id out of range');

  let chromaFormatIdc = 1;
  let separateColourPlaneFlag = 0;
  let bitDepthLumaMinus8 = 0;
  let bitDepthChromaMinus8 = 0;

  if (H264_HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = r.readUE();
    if (chromaFormatIdc > 3) throw new Error('H.264 chroma_format_idc out of range');
    if (chromaFormatIdc === 3) {
      separateColourPlaneFlag = r.readBit();
    }
    bitDepthLumaMinus8 = r.readUE();
    bitDepthChromaMinus8 = r.readUE();
    if (bitDepthLumaMinus8 > 6 || bitDepthChromaMinus8 > 6) {
      throw new Error('H.264 bit depth out of range');
    }
    r.readBit(); // qpprime_y_zero_transform_bypass_flag
    const seqScalingMatrixPresentFlag = r.readBit();
    if (seqScalingMatrixPresentFlag) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (r.readBit()) {
          skipH264ScalingList(r, i < 6 ? 16 : 64);
        }
      }
    }
  }

  const log2MaxFrameNumMinus4 = r.readUE();
  if (log2MaxFrameNumMinus4 > 12) throw new Error('H.264 log2_max_frame_num_minus4 out of range');

  const picOrderCntType = r.readUE();
  if (picOrderCntType > 2) throw new Error('H.264 pic_order_cnt_type out of range');
  if (picOrderCntType === 0) {
    const log2MaxPocLsbMinus4 = r.readUE();
    if (log2MaxPocLsbMinus4 > 12) throw new Error('H.264 log2_max_pic_order_cnt_lsb_minus4 out of range');
  } else if (picOrderCntType === 1) {
    r.readBit();
    r.readSE();
    r.readSE();
    const numRefFramesInPicOrderCntCycle = r.readUE();
    // ITU-T H.264 Table 7.4.2.1.1 caps num_ref_frames_in_pic_order_cnt_cycle at 255
    if (numRefFramesInPicOrderCntCycle > 255) {
      throw new Error('H.264 num_ref_frames_in_pic_order_cnt_cycle out of range');
    }
    for (let i = 0; i < numRefFramesInPicOrderCntCycle; i++) {
      r.readSE();
    }
  }

  const maxNumRefFrames = r.readUE();
  if (maxNumRefFrames > 16) throw new Error('H.264 max_num_ref_frames out of range');
  r.readBit(); // gaps_in_frame_num_value_allowed_flag
  const picWidthInMbsMinus1 = r.readUE();
  const picHeightInMapUnitsMinus1 = r.readUE();
  if (picWidthInMbsMinus1 > 1024 || picHeightInMapUnitsMinus1 > 1024) {
    throw new Error('H.264 SPS dimensions out of range');
  }
  const frameMbsOnlyFlag = r.readBit();
  if (!frameMbsOnlyFlag) {
    r.readBit();
  }
  r.readBit(); // direct_8x8_inference_flag
  const frameCroppingFlag = r.readBit();
  let cropL = 0;
  let cropR = 0;
  let cropT = 0;
  let cropB = 0;
  if (frameCroppingFlag) {
    cropL = r.readUE();
    cropR = r.readUE();
    cropT = r.readUE();
    cropB = r.readUE();
  }

  const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;
  const subWidthC = (chromaArrayType === 1 || chromaArrayType === 2) ? 2 : 1;
  const subHeightC = chromaArrayType === 1 ? 2 : 1;
  const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
  const cropUnitY = (chromaArrayType === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

  const width = (picWidthInMbsMinus1 + 1) * 16 - (cropL + cropR) * cropUnitX;
  const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropT + cropB) * cropUnitY;
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    throw new Error('H.264 SPS cropped dimensions invalid');
  }

  return {
    profileIdc,
    constraintSetFlags,
    levelIdc,
    chromaFormatIdc,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    width,
    height,
  };
}

/** Parse ISO 14496-15 AVCDecoderConfigurationRecord (avcC) from FLV sequence header. */
export function parseAvcC(avcC) {
  if (!Buffer.isBuffer(avcC) || avcC.length < 7 || avcC[0] !== 0x01) {
    throw new Error('Invalid avcC record');
  }
  const profileIdc = avcC[1];
  const constraintSetFlags = avcC[2];
  const levelIdc = avcC[3];
  const nalLengthSize = (avcC[4] & 0x03) + 1;
  const numSps = avcC[5] & 0x1f;
  let off = 6;
  let firstSps = null;
  for (let i = 0; i < numSps; i++) {
    if (off + 2 > avcC.length) throw new Error('Truncated avcC SPS length');
    const len = avcC.readUInt16BE(off);
    off += 2;
    if (len === 0 || off + len > avcC.length) throw new Error('Truncated avcC SPS data');
    if (!firstSps) firstSps = avcC.subarray(off, off + len);
    off += len;
  }
  if (!firstSps) throw new Error('avcC missing SPS');
  const spsInfo = parseH264Sps(firstSps);
  const codecString = `avc1.${hex2(profileIdc)}${hex2(constraintSetFlags)}${hex2(levelIdc)}`;
  return {
    codecString,
    nalLengthSize,
    width: spsInfo.width,
    height: spsInfo.height,
    spsInfo,
  };
}

/** Parse MPEG-4 AudioSpecificConfig (typically 2 bytes: e.g. 0x14 0x08 -> AAC-LC 16kHz mono). */
export function parseAudioSpecificConfig(asc) {
  if (!Buffer.isBuffer(asc) || asc.length < 2) {
    throw new Error('AudioSpecificConfig too short');
  }
  const audioObjectType = (asc[0] >> 3) & 0x1f;
  const freqIdx = ((asc[0] & 0x07) << 1) | ((asc[1] >> 7) & 0x01);
  const channels = (asc[1] >> 3) & 0x0f;
  const sampleRate = AAC_SAMPLE_RATES[freqIdx] || 16000;
  const codecString = `mp4a.40.${audioObjectType || 2}`;
  return {
    audioObjectType: audioObjectType || 2,
    freqIdx,
    sampleRate,
    channels: channels || 1,
    codecString,
  };
}

/**
 * Validate and normalize length-prefixed AVCC payload into strict 4-byte BE NAL units.
 * Also reports whether any VCL slice is present and whether an IDR slice (NAL type 5) is present.
 */
export function inspectAvccPayload(payload, nalLengthSize = 4) {
  if (!Buffer.isBuffer(payload) || payload.length < nalLengthSize + 1) {
    return { valid: false, hasVcl: false, isKey: false, normalized: null };
  }
  let off = 0;
  let hasVcl = false;
  let isKey = false;
  const nals = nalLengthSize !== 4 ? [] : null;
  while (off < payload.length) {
    if (off + nalLengthSize > payload.length) {
      return { valid: false, hasVcl: false, isKey: false, normalized: null };
    }
    let len = 0;
    for (let i = 0; i < nalLengthSize; i++) {
      len = (len * 256) + payload[off + i];
    }
    off += nalLengthSize;
    if (len <= 0 || off + len > payload.length) {
      return { valid: false, hasVcl: false, isKey: false, normalized: null };
    }
    const nalType = payload[off] & 0x1f;
    if (nalType >= 1 && nalType <= 5) {
      hasVcl = true;
      if (nalType === 5) isKey = true;
    }
    if (nals) {
      nals.push(payload.subarray(off, off + len));
    }
    off += len;
  }
  if (!hasVcl) {
    return { valid: true, hasVcl: false, isKey: false, normalized: null };
  }
  if (nalLengthSize === 4) {
    return { valid: true, hasVcl: true, isKey, normalized: payload };
  }
  let total = 0;
  for (const n of nals) total += 4 + n.length;
  const out = Buffer.allocUnsafe(total);
  let p = 0;
  for (const n of nals) {
    out.writeUInt32BE(n.length, p);
    p += 4;
    n.copy(out, p);
    p += n.length;
  }
  return { valid: true, hasVcl: true, isKey, normalized: out };
}

/** Pack 0x01 Video Config binary wire packet. */
export function packVideoConfigPacket(width, height, codecString, avcC) {
  const codecStrBuf = Buffer.from(codecString, 'utf8');
  const pkt = Buffer.allocUnsafe(8 + codecStrBuf.length + avcC.length);
  pkt[0] = 0x01;
  pkt[1] = 0x01; // H.264 / AVC
  pkt.writeUInt16BE(width & 0xffff, 2);
  pkt.writeUInt16BE(height & 0xffff, 4);
  pkt.writeUInt16BE(codecStrBuf.length, 6);
  codecStrBuf.copy(pkt, 8);
  avcC.copy(pkt, 8 + codecStrBuf.length);
  return pkt;
}

/** Pack 0x02 Video Frame binary wire packet with 4-byte BE length-prefixed AVCC payload. */
export function packVideoFramePacket(isKey, ptsUs, serverEpochMs, avccPayload) {
  const pkt = Buffer.allocUnsafe(18 + avccPayload.length);
  pkt[0] = 0x02;
  pkt[1] = isKey ? 0x01 : 0x00;
  pkt.writeBigUInt64BE(ptsUs, 2);
  pkt.writeBigUInt64BE(serverEpochMs, 10);
  avccPayload.copy(pkt, 18);
  return pkt;
}

/** Pack 0x04 Audio Config binary wire packet (AAC-LC AudioSpecificConfig). */
export function packAudioConfigPacket(sampleRate, channels, codecString, ascBuf) {
  const codecStrBuf = Buffer.from(codecString, 'utf8');
  const pkt = Buffer.allocUnsafe(8 + codecStrBuf.length + ascBuf.length);
  pkt[0] = 0x04;
  pkt[1] = 0x02; // AAC-LC
  pkt.writeUInt16BE(sampleRate & 0xffff, 2);
  pkt[4] = channels & 0xff;
  pkt[5] = 0x00;
  pkt.writeUInt16BE(codecStrBuf.length, 6);
  codecStrBuf.copy(pkt, 8);
  ascBuf.copy(pkt, 8 + codecStrBuf.length);
  return pkt;
}

/** Pack 0x03 Audio Chunk binary wire packet (raw AAC-LC frame). */
export function packAudioChunkPacket(sampleRate, ptsUs, aacPayload) {
  const pkt = Buffer.allocUnsafe(12 + aacPayload.length);
  pkt[0] = 0x03;
  pkt[1] = 0x02; // AAC-LC
  pkt.writeUInt16BE(sampleRate & 0xffff, 2);
  pkt.writeBigUInt64BE(ptsUs, 4);
  aacPayload.copy(pkt, 12);
  return pkt;
}

class RawFlvStream {
  constructor(hub, streamKey, spec) {
    this.hub = hub;
    this.streamKey = streamKey;
    this.flvStream = spec.flvStream;
    this.label = spec.label;

    this.subscribers = new Set();
    this.running = false;
    this.stopping = false;
    this.connGen = 0;
    this.req = null;
    this.idleTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = 800;

    this.latestVideoConfig = null;
    this.latestAudioConfig = null;
    this.codecString = null;
    this.audioCodecString = null;
    this.nalLengthSize = 4;
    this.width = 0;
    this.height = 0;
    this.audioSampleRate = 16000;
    this.audioChannels = 1;
    this.gopFrames = [];
    this.gopTruncated = false;

    this.videoTsUnwrapper = new FlvTimestampUnwrapper();
    this.audioTsUnwrapper = new FlvTimestampUnwrapper();
    this.lastVideoPtsUs = null;
    this.lastAudioPtsUs = null;

    this.framesEmitted = 0;
    this.audioChunksEmitted = 0;
    this.corruptTagsDropped = 0;
    this.lastError = null;
    this.recentFrameTimes = [];
    this.parseTimeWindow = [];
  }

  subscribe(onPacket) {
    if (typeof onPacket !== 'function') {
      throw new TypeError('onPacket callback must be a function');
    }
    const sub = { onPacket, hasVideoConfig: false, hasAudioConfig: false, waitKey: false };
    this.subscribers.add(sub);

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    if (this.latestVideoConfig && this.gopFrames.length > 0 && !this.gopTruncated) {
      sub.hasVideoConfig = true;
      try { sub.onPacket(this.latestVideoConfig, { type: 'config' }); } catch {}
      if (this.latestAudioConfig && this.subscribers.has(sub)) {
        sub.hasAudioConfig = true;
        try { sub.onPacket(this.latestAudioConfig, { type: 'audio_config' }); } catch {}
      }
      for (let i = 0; i < this.gopFrames.length; i++) {
        if (!this.subscribers.has(sub)) break;
        const f = this.gopFrames[i];
        try {
          sub.onPacket(f.buf, { type: 'video', isKey: f.isKey, ptsUs: f.ptsUs, parseMs: 0 });
        } catch {}
      }
    } else {
      if (this.latestVideoConfig) {
        sub.hasVideoConfig = true;
        try { sub.onPacket(this.latestVideoConfig, { type: 'config' }); } catch {}
      }
      if (this.latestAudioConfig && this.subscribers.has(sub)) {
        sub.hasAudioConfig = true;
        try { sub.onPacket(this.latestAudioConfig, { type: 'audio_config' }); } catch {}
      }
      sub.waitKey = true;
    }

    if (!this.running) {
      this.stopping = false;
      this.running = true;
      this._connect();
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.subscribers.delete(sub);
      if (this.subscribers.size === 0 && this.running && !this.stopping) {
        this._scheduleIdleShutdown();
      }
    };
  }

  _scheduleIdleShutdown() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.hub.idleShutdownMs <= 0) {
      this.stop();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.subscribers.size === 0) {
        this.stop();
      }
    }, this.hub.idleShutdownMs);
  }

  _destroyRequest() {
    if (this.req) {
      const r = this.req;
      this.req = null;
      try { r.destroy(); } catch {}
    }
  }

  _resetStreamBuffers() {
    this.gopFrames = [];
    this.gopTruncated = false;
  }

  _scheduleReconnect() {
    if (this.stopping || this.subscribers.size === 0) {
      this.running = false;
      return;
    }
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(8000, Math.round(this.reconnectDelayMs * 1.7));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopping && this.subscribers.size > 0) {
        this._connect();
      } else {
        this.running = false;
      }
    }, delay);
  }

  stop() {
    this.stopping = true;
    this.running = false;
    this.connGen++;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this._destroyRequest();
    this._resetStreamBuffers();
    this.latestVideoConfig = null;
    this.latestAudioConfig = null;
    this.videoTsUnwrapper.reset();
    this.audioTsUnwrapper.reset();
    this.lastVideoPtsUs = null;
    this.lastAudioPtsUs = null;
    this.recentFrameTimes = [];
    this.parseTimeWindow = [];
  }

  _connect() {
    this._destroyRequest();
    this._resetStreamBuffers();
    const gen = ++this.connGen;

    let creds;
    try {
      creds = this.hub._getCreds();
    } catch (err) {
      this.lastError = err.message;
      this.running = false;
      return;
    }

    const qs = new URLSearchParams({
      port: '1935',
      app: 'bcs',
      stream: this.flvStream,
      user: creds.user,
      password: creds.pass,
    });

    const req = http.request({
      host: creds.host,
      port: creds.port,
      path: `/flv?${qs.toString()}`,
      method: 'GET',
      headers: {
        Connection: 'keep-alive',
      },
    });
    this.req = req;
    req.setNoDelay(true);
    req.setTimeout(15_000, () => {
      if (this.connGen !== gen) return;
      this.lastError = 'camera FLV stream read timeout';
      try { req.destroy(); } catch {}
    });

    req.on('error', (err) => {
      if (this.connGen !== gen) return;
      this.lastError = `camera FLV error: ${err.code || err.message}`;
    });

    req.on('close', () => {
      if (this.req === req) this.req = null;
      if (!this.stopping && this.connGen === gen) {
        this._scheduleReconnect();
      }
    });

    req.on('response', (res) => {
      if (this.connGen !== gen || this.stopping) {
        res.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        this.lastError = `camera FLV HTTP ${res.statusCode}`;
        res.resume();
        try { req.destroy(); } catch {}
        return;
      }
      this.lastError = null;
      this.reconnectDelayMs = 800;

      let buf = Buffer.alloc(0);
      let used = 0;
      let hdrParsed = false;

      res.on('data', (chunk) => {
        if (this.connGen !== gen || this.stopping) {
          res.destroy();
          return;
        }
        if (used === 0) {
          buf = chunk;
        } else {
          if (used + chunk.length > buf.length) {
            const next = Buffer.allocUnsafe(Math.max(used + chunk.length, used * 2));
            buf.copy(next, 0, 0, used);
            buf = next;
          }
          chunk.copy(buf, used);
        }
        used += chunk.length;

        if (!hdrParsed) {
          if (used < 13) return;
          if (buf[0] !== 0x46 || buf[1] !== 0x4c || buf[2] !== 0x56) {
            this.lastError = 'invalid FLV header magic';
            res.destroy();
            return;
          }
          const dataOffset = buf.readUInt32BE(5);
          if (dataOffset < 9 || dataOffset > 64) {
            this.lastError = 'invalid FLV header length';
            res.destroy();
            return;
          }
          if (used < dataOffset + 4) return;
          buf = buf.subarray(dataOffset + 4);
          used -= dataOffset + 4;
          hdrParsed = true;
        }

        while (used >= 11) {
          const tagType = buf[0] & 0x1f;
          const dataSize = (buf[1] << 16) | (buf[2] << 8) | buf[3];
          if (dataSize > MAX_FLV_TAG_BYTES) {
            this.lastError = 'oversized FLV tag';
            this.corruptTagsDropped++;
            res.destroy();
            return;
          }
          const totalTagBytes = 11 + dataSize + 4;
          if (used < totalTagBytes) break;

          const tsMs = ((buf[7] << 24) | (buf[4] << 16) | (buf[5] << 8) | buf[6]) >>> 0;
          const payload = buf.subarray(11, 11 + dataSize);
          used -= totalTagBytes;
          buf = used ? buf.subarray(totalTagBytes) : Buffer.alloc(0);

          const tStart = performance.now();
          if (tagType === 9) {
            this._handleVideoTag(tsMs, payload, tStart);
          } else if (tagType === 8) {
            this._handleAudioTag(tsMs, payload);
          }
        }

        if (used > MAX_INCOMING_BUF_BYTES) {
          used = 0;
          buf = Buffer.alloc(0);
          this.corruptTagsDropped++;
        }
      });

      res.on('error', (err) => {
        if (this.connGen !== gen) return;
        this.lastError = `camera FLV stream error: ${err.code || err.message}`;
      });
    });

    req.end();
  }

  _handleVideoTag(tsMs, payload, tStart) {
    if (payload.length < 5) return;
    const codecId = payload[0] & 0x0f;
    if (codecId !== 7) return;
    const avcPacketType = payload[1];

    if (avcPacketType === 0) {
      const avcC = Buffer.from(payload.subarray(5));
      try {
        const parsed = parseAvcC(avcC);
        this.nalLengthSize = parsed.nalLengthSize;
        this.width = parsed.width;
        this.height = parsed.height;
        this.codecString = parsed.codecString;
        const cfgPkt = packVideoConfigPacket(parsed.width, parsed.height, parsed.codecString, avcC);
        const changed = !this.latestVideoConfig || !this.latestVideoConfig.equals(cfgPkt);
        this.latestVideoConfig = cfgPkt;
        if (changed) {
          for (const sub of this.subscribers) {
            sub.hasVideoConfig = true;
            try { sub.onPacket(cfgPkt, { type: 'config' }); } catch {}
          }
        }
      } catch {
        this.corruptTagsDropped++;
      }
      return;
    }

    if (avcPacketType !== 1 || !this.latestVideoConfig) return;

    const ctsMs = ((payload[2] << 16) | (payload[3] << 8) | payload[4]);
    const signedCtsMs = (ctsMs & 0x800000) ? (ctsMs - 0x1000000) : ctsMs;
    const rawPtsUs = this.videoTsUnwrapper.unwrapUs(tsMs) + BigInt(signedCtsMs) * 1000n;
    const ptsUs = rawPtsUs < 0n ? 0n : rawPtsUs;
    this.lastVideoPtsUs = ptsUs;

    const inspected = inspectAvccPayload(payload.subarray(5), this.nalLengthSize);
    if (!inspected.valid) {
      this.corruptTagsDropped++;
      return;
    }
    if (!inspected.hasVcl || !inspected.normalized) return;

    const isKey = inspected.isKey;
    const serverEpochMs = BigInt(Date.now());
    const wirePkt = packVideoFramePacket(isKey, ptsUs, serverEpochMs, inspected.normalized);
    const parseMs = performance.now() - tStart;

    if (isKey) {
      this.gopFrames = [{ buf: wirePkt, isKey: true, ptsUs }];
      this.gopTruncated = false;
    } else if (this.gopFrames.length > 0 && !this.gopTruncated) {
      if (this.gopFrames.length < MAX_GOP_FRAMES) {
        this.gopFrames.push({ buf: wirePkt, isKey: false, ptsUs });
      } else {
        this.gopTruncated = true;
        this.gopFrames = [];
      }
    }

    this.framesEmitted++;
    const nowPerf = performance.now();
    this.recentFrameTimes.push(nowPerf);
    while (this.recentFrameTimes.length > 2 && this.recentFrameTimes[0] < nowPerf - 3000) {
      this.recentFrameTimes.shift();
    }
    this.parseTimeWindow.push(parseMs);
    if (this.parseTimeWindow.length > 40) this.parseTimeWindow.shift();

    for (const sub of this.subscribers) {
      if (!sub.hasVideoConfig && this.latestVideoConfig) {
        sub.hasVideoConfig = true;
        try { sub.onPacket(this.latestVideoConfig, { type: 'config' }); } catch {}
      }
      if (!sub.hasAudioConfig && this.latestAudioConfig) {
        sub.hasAudioConfig = true;
        try { sub.onPacket(this.latestAudioConfig, { type: 'audio_config' }); } catch {}
      }
      if (sub.waitKey) {
        if (!isKey) continue;
        sub.waitKey = false;
      }
      try {
        sub.onPacket(wirePkt, { type: 'video', isKey, ptsUs, parseMs });
      } catch {}
    }
  }

  _handleAudioTag(tsMs, payload) {
    if (payload.length < 2) return;
    const soundFormat = (payload[0] >> 4) & 0x0f;
    if (soundFormat !== 10) return;
    const aacPacketType = payload[1];

    if (aacPacketType === 0) {
      const asc = Buffer.from(payload.subarray(2));
      try {
        const parsed = parseAudioSpecificConfig(asc);
        this.audioSampleRate = parsed.sampleRate;
        this.audioChannels = parsed.channels;
        this.audioCodecString = parsed.codecString;
        const cfgPkt = packAudioConfigPacket(parsed.sampleRate, parsed.channels, parsed.codecString, asc);
        const changed = !this.latestAudioConfig || !this.latestAudioConfig.equals(cfgPkt);
        this.latestAudioConfig = cfgPkt;
        if (changed) {
          for (const sub of this.subscribers) {
            sub.hasAudioConfig = true;
            try { sub.onPacket(cfgPkt, { type: 'audio_config' }); } catch {}
          }
        }
      } catch {
        this.corruptTagsDropped++;
      }
      return;
    }

    if (aacPacketType !== 1 || payload.length <= 2) return;
    const aacRaw = payload.subarray(2);
    const ptsUs = this.audioTsUnwrapper.unwrapUs(tsMs);
    this.lastAudioPtsUs = ptsUs;
    const wirePkt = packAudioChunkPacket(this.audioSampleRate, ptsUs, aacRaw);
    this.audioChunksEmitted++;

    for (const sub of this.subscribers) {
      if (!sub.hasAudioConfig && this.latestAudioConfig) {
        sub.hasAudioConfig = true;
        try { sub.onPacket(this.latestAudioConfig, { type: 'audio_config' }); } catch {}
      }
      try {
        sub.onPacket(wirePkt, { type: 'audio', ptsUs, sampleRate: this.audioSampleRate });
      } catch {}
    }
  }

  getStatus() {
    let fps = 0;
    if (this.recentFrameTimes.length >= 2) {
      const span = (this.recentFrameTimes[this.recentFrameTimes.length - 1] - this.recentFrameTimes[0]) / 1000;
      if (span > 0.05) fps = Math.round(((this.recentFrameTimes.length - 1) / span) * 10) / 10;
    }
    let avgParseMs = 0;
    if (this.parseTimeWindow.length > 0) {
      let s = 0;
      for (const v of this.parseTimeWindow) s += v;
      avgParseMs = Math.round((s / this.parseTimeWindow.length) * 100) / 100;
    }
    return {
      running: this.running,
      subscribers: this.subscribers.size,
      label: this.label,
      codec: 'h264',
      codecString: this.codecString,
      audioCodec: this.audioCodecString,
      audioSampleRate: this.audioSampleRate,
      audioChannels: this.audioChannels,
      width: this.width,
      height: this.height,
      fps,
      gopCachedFrames: this.gopFrames.length,
      framesEmitted: this.framesEmitted,
      audioChunksEmitted: this.audioChunksEmitted,
      corruptTagsDropped: this.corruptTagsDropped,
      avgParseMs,
      lastError: this.lastError,
    };
  }
}

export class RawReolinkFlvHub {
  constructor({
    configPath = DEFAULT_FRIGATE_CONFIG,
    host = null,
    port = null,
    user = null,
    pass = null,
    idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS,
  } = {}) {
    this.configPath = configPath;
    this.overrideHost = host;
    this.overridePort = port;
    this.overrideUser = user;
    this.overridePass = pass;
    this.idleShutdownMs = Math.max(0, Number(idleShutdownMs) || 0);

    this.streams = {};
    for (const [key, spec] of Object.entries(STREAM_SPECS)) {
      this.streams[key] = new RawFlvStream(this, key, spec);
    }
  }

  _getCreds() {
    if (this.overrideHost && this.overrideUser !== null && this.overridePass !== null) {
      return {
        host: this.overrideHost,
        port: this.overridePort || DEFAULT_FLV_PORT,
        user: this.overrideUser,
        pass: this.overridePass,
      };
    }
    const loaded = loadReolinkCreds(this.configPath, this.overrideHost || DEFAULT_CAMERA_HOST, 'front_door');
    return {
      host: this.overrideHost || loaded.host,
      port: this.overridePort || loaded.port,
      user: this.overrideUser !== null ? this.overrideUser : loaded.user,
      pass: this.overridePass !== null ? this.overridePass : loaded.pass,
    };
  }

  subscribe(streamKey, onPacket) {
    const stream = this.streams[streamKey];
    if (!stream) throw new Error(`Unknown raw FLV stream: ${streamKey}`);
    return stream.subscribe(onPacket);
  }

  stopAll() {
    for (const stream of Object.values(this.streams)) {
      stream.stop();
    }
  }

  getStatus() {
    const out = {};
    for (const [key, stream] of Object.entries(this.streams)) {
      out[key] = stream.getStatus();
    }
    return out;
  }
}
