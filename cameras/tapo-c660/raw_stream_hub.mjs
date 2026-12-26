/**
 * Zero-Buffer Raw Tapo C660 NAL + PCMU/16000 Streaming Hub for Ultra-Low-Latency WebCodecs Playback
 *
 * - Connects directly to Tapo port-8800 HTTP Digest + Key-Exchange + AES-128-CBC multipart/mixed video/mp2t.
 * - Pure-JS MPEG-TS demuxer for PID 0x44 (HEVC/H.264 video PES) and PID 0x45 (PCMU/16000 mono audio PES).
 * - Strict Access Unit boundary flushing (exact bounded PES length or next PUSI=1; never truncates split keyframes).
 * - Spec-compliant ISO 14496-15 avcC / hvcC + RFC 6381 / Annex E.3 iOS-Safari + Chrome codec strings.
 * - Zero-cold-start GOP ring buffer for millisecond-1 instant catch-up on warm streams.
 * - Never prints, logs, or exposes credentials, passwords, or MAC addresses.
 */

import net from 'node:net';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { loadTapoCredsFromFrigateConfig } from './config.mjs';

const DEFAULT_TAPO_PORT = 8800;
const DEFAULT_IDLE_SHUTDOWN_MS = 25_000;
const MAX_GOP_FRAMES = 60;
const MAX_INCOMING_BUF_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_PES_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_PES_BYTES = 256 * 1024;

const BOUNDARY = Buffer.from('----device-stream-boundary--');
const START3 = Buffer.from([0x00, 0x00, 0x01]);
const START4 = Buffer.from([0x00, 0x00, 0x00, 0x01]);
const PTS_MODULO = 1n << 33n;
const PTS_HALF = 1n << 32n;

const STREAM_SPECS = Object.freeze({
  '4k': Object.freeze({ resolution: 'HD', codec: 'hevc', codecId: 2 }),
  '720p': Object.freeze({ resolution: 'VGA', codec: 'h264', codecId: 1 }),
});

const H264_HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
const H264_AVCC_EXT_PROFILES = new Set([100, 110, 122, 144]);

const md5hex = (s) => crypto.createHash('md5').update(s).digest('hex');
const md5buf = (s) => crypto.createHash('md5').update(s).digest();
const hex2 = (n) => (n & 0xff).toString(16).padStart(2, '0');

/**
 * Monotonic 33-bit 90 kHz PTS -> microseconds (BigInt) unwrapper.
 * Handles 2^33 wrap-around (~26.5h) cleanly, including minor A/V skew across the wrap boundary.
 */
export class PtsUnwrapper {
  constructor() {
    this.lastExtended = null;
  }

  reset() {
    this.lastExtended = null;
  }

  unwrapUs(rawPts90k) {
    const raw = BigInt(rawPts90k) & (PTS_MODULO - 1n);
    if (this.lastExtended === null) {
      this.lastExtended = raw;
      return (raw * 1000000n) / 90000n;
    }
    const lastMod = this.lastExtended & (PTS_MODULO - 1n);
    let delta = raw - lastMod;
    if (delta < -PTS_HALF) delta += PTS_MODULO;
    else if (delta > PTS_HALF) delta -= PTS_MODULO;
    const extended = this.lastExtended + delta;
    if (extended > this.lastExtended) {
      this.lastExtended = extended;
    }
    const clamped = extended < 0n ? 0n : extended;
    return (clamped * 1000000n) / 90000n;
  }
}

/** Parse 5-byte ISO 13818-1 33-bit PES PTS field using BigInt (zero 32-bit overflow). */
export function parsePesPts(buf, off) {
  return (
    (BigInt((buf[off] >> 1) & 0x07) << 30n) |
    (BigInt(buf[off + 1]) << 22n) |
    (BigInt((buf[off + 2] >> 1) & 0x7f) << 15n) |
    (BigInt(buf[off + 3]) << 7n) |
    BigInt((buf[off + 4] >> 1) & 0x7f)
  );
}

/** Split an Annex-B byte stream (00 00 01 / 00 00 00 01) into individual NAL unit slices. */
export function splitAnnexB(buf) {
  const nals = [];
  let pos = 0;
  let nalStart = -1;
  while (pos < buf.length) {
    const idx = buf.indexOf(START3, pos);
    if (idx === -1) break;
    if (nalStart !== -1) {
      let nalEnd = idx;
      // Exclude at most one leading zero byte of a 4-byte start code (00 00 00 01)
      // without stripping a legitimate trailing 0x00 byte from a NAL (e.g. Tapo C660 5-byte PPS).
      if (nalEnd > nalStart && buf[nalEnd - 1] === 0x00) {
        nalEnd--;
      }
      if (nalEnd > nalStart) {
        nals.push(buf.subarray(nalStart, nalEnd));
      }
    }
    nalStart = idx + 3;
    pos = nalStart;
  }
  if (nalStart !== -1 && nalStart < buf.length) {
    nals.push(buf.subarray(nalStart));
  }
  return nals;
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
    if (this.byteOffset >= this.buf.length) return 0;
    const bit = (this.buf[this.byteOffset] >> (7 - this.bitOffset)) & 1;
    this.bitOffset++;
    if (this.bitOffset === 8) {
      this.bitOffset = 0;
      this.byteOffset++;
    }
    return bit;
  }

  readBits(n) {
    let val = 0;
    for (let i = 0; i < n; i++) {
      val = val * 2 + this.readBit();
    }
    return val;
  }

  skipBits(n) {
    const total = this.byteOffset * 8 + this.bitOffset + n;
    this.byteOffset = Math.floor(total / 8);
    this.bitOffset = total % 8;
  }

  readUE() {
    let zeros = 0;
    while (this.bitsLeft() > 0 && this.readBit() === 0) {
      zeros++;
      if (zeros > 31) break;
    }
    if (zeros === 0) return 0;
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

/** Parse H.264 SPS NAL (including 1-byte NAL header) into dimensions & profile metadata. */
export function parseH264Sps(sps) {
  if (!sps || sps.length < 4) throw new Error('H.264 SPS too short');
  const rbsp = stripEmulationPrevention(sps, 1);
  const r = new BitReader(rbsp);

  const profileIdc = r.readBits(8);
  const constraintSetFlags = r.readBits(8);
  const levelIdc = r.readBits(8);
  r.readUE(); // seq_parameter_set_id

  let chromaFormatIdc = 1;
  let separateColourPlaneFlag = 0;
  let bitDepthLumaMinus8 = 0;
  let bitDepthChromaMinus8 = 0;

  if (H264_HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = r.readUE();
    if (chromaFormatIdc === 3) {
      separateColourPlaneFlag = r.readBit();
    }
    bitDepthLumaMinus8 = r.readUE();
    bitDepthChromaMinus8 = r.readUE();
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

  r.readUE(); // log2_max_frame_num_minus4
  const picOrderCntType = r.readUE();
  if (picOrderCntType === 0) {
    r.readUE(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (picOrderCntType === 1) {
    r.readBit();
    r.readSE();
    r.readSE();
    const numRefFramesInPicOrderCntCycle = r.readUE();
    for (let i = 0; i < numRefFramesInPicOrderCntCycle; i++) {
      r.readSE();
    }
  }

  r.readUE(); // max_num_ref_frames
  r.readBit(); // gaps_in_frame_num_value_allowed_flag
  const picWidthInMbsMinus1 = r.readUE();
  const picHeightInMapUnitsMinus1 = r.readUE();
  const frameMbsOnlyFlag = r.readBit();
  if (!frameMbsOnlyFlag) {
    r.readBit(); // mb_adaptive_frame_field_flag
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

/** Build ISO 14496-15 AVCDecoderConfigurationRecord (avcC) with 4-byte NAL lengths. */
export function buildAvcC(sps, pps, spsInfo = null) {
  const info = spsInfo || parseH264Sps(sps);
  const hasHighExt = H264_AVCC_EXT_PROFILES.has(sps[1]);
  const totalLen = 6 + 2 + sps.length + 1 + 2 + pps.length + (hasHighExt ? 4 : 0);
  const out = Buffer.allocUnsafe(totalLen);
  let off = 0;
  out[off++] = 0x01; // configurationVersion
  out[off++] = sps[1]; // AVCProfileIndication
  out[off++] = sps[2]; // profile_compatibility
  out[off++] = sps[3]; // AVCLevelIndication
  out[off++] = 0xff; // 6 reserved 1-bits + lengthSizeMinusOne=3 (4-byte lengths)
  out[off++] = 0xe1; // 3 reserved 1-bits + numOfSequenceParameterSets=1
  out.writeUInt16BE(sps.length, off);
  off += 2;
  sps.copy(out, off);
  off += sps.length;
  out[off++] = 0x01; // numOfPictureParameterSets=1
  out.writeUInt16BE(pps.length, off);
  off += 2;
  pps.copy(out, off);
  off += pps.length;
  if (hasHighExt) {
    out[off++] = 0xfc | (info.chromaFormatIdc & 0x03);
    out[off++] = 0xf8 | (info.bitDepthLumaMinus8 & 0x07);
    out[off++] = 0xf8 | (info.bitDepthChromaMinus8 & 0x07);
    out[off++] = 0x00; // numOfSequenceParameterSetExt=0
  }
  return out;
}

export function buildAvcCodecString(sps) {
  return `avc1.${hex2(sps[1])}${hex2(sps[2])}${hex2(sps[3])}`;
}

/** Parse HEVC SPS NAL (including 2-byte NAL header) after stripping emulation prevention bytes. */
export function parseHevcSps(sps) {
  if (!sps || sps.length < 16) throw new Error('HEVC SPS too short');
  const rbsp = stripEmulationPrevention(sps, 2);
  const r = new BitReader(rbsp);

  const spsVideoParameterSetId = r.readBits(4);
  const spsMaxSubLayersMinus1 = r.readBits(3);
  const spsTemporalIdNestingFlag = r.readBit();

  // profile_tier_level(1, spsMaxSubLayersMinus1)
  const generalProfileSpace = r.readBits(2);
  const generalTierFlag = r.readBit();
  const generalProfileIdc = r.readBits(5);
  const generalProfileCompatibilityFlags = r.readBits(32); // unsigned 32-bit
  const generalConstraintIndicatorFlags = new Uint8Array(6);
  for (let i = 0; i < 6; i++) {
    generalConstraintIndicatorFlags[i] = r.readBits(8);
  }
  const generalLevelIdc = r.readBits(8);

  if (spsMaxSubLayersMinus1 > 0) {
    const subProfilePresent = new Uint8Array(spsMaxSubLayersMinus1);
    const subLevelPresent = new Uint8Array(spsMaxSubLayersMinus1);
    for (let i = 0; i < spsMaxSubLayersMinus1; i++) {
      subProfilePresent[i] = r.readBit();
      subLevelPresent[i] = r.readBit();
    }
    for (let i = spsMaxSubLayersMinus1; i < 8; i++) {
      r.skipBits(2); // reserved_zero_2bits
    }
    for (let i = 0; i < spsMaxSubLayersMinus1; i++) {
      if (subProfilePresent[i]) r.skipBits(88);
      if (subLevelPresent[i]) r.skipBits(8);
    }
  }

  r.readUE(); // sps_seq_parameter_set_id
  const chromaFormatIdc = r.readUE();
  if (chromaFormatIdc === 3) {
    r.readBit(); // separate_colour_plane_flag
  }
  const picWidthInLumaSamples = r.readUE();
  const picHeightInLumaSamples = r.readUE();
  const conformanceWindowFlag = r.readBit();
  let confWinL = 0;
  let confWinR = 0;
  let confWinT = 0;
  let confWinB = 0;
  if (conformanceWindowFlag) {
    confWinL = r.readUE();
    confWinR = r.readUE();
    confWinT = r.readUE();
    confWinB = r.readUE();
  }
  const bitDepthLumaMinus8 = r.readUE();
  const bitDepthChromaMinus8 = r.readUE();

  const subWidthC = (chromaFormatIdc === 1 || chromaFormatIdc === 2) ? 2 : 1;
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
  const width = picWidthInLumaSamples - subWidthC * (confWinL + confWinR);
  const height = picHeightInLumaSamples - subHeightC * (confWinT + confWinB);

  return {
    spsVideoParameterSetId,
    spsMaxSubLayersMinus1,
    spsTemporalIdNestingFlag,
    generalProfileSpace,
    generalTierFlag,
    generalProfileIdc,
    generalProfileCompatibilityFlags,
    generalConstraintIndicatorFlags,
    generalLevelIdc,
    chromaFormatIdc,
    picWidthInLumaSamples,
    picHeightInLumaSamples,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    width,
    height,
  };
}

function reverseBits32(v) {
  let r = 0;
  for (let i = 0; i < 32; i++) {
    r = r * 2 + ((v >>> i) & 1);
  }
  return r;
}

/** Build ISO/IEC 14496-15 Annex E.3 iOS-Safari + Chrome compatible hvc1 codec string. */
export function buildHevcCodecString(info) {
  const spaceChars = ['', 'A', 'B', 'C'];
  const space = spaceChars[info.generalProfileSpace] || '';
  const compatRevHex = reverseBits32(info.generalProfileCompatibilityFlags >>> 0)
    .toString(16)
    .toUpperCase();
  const tier = info.generalTierFlag ? 'H' : 'L';

  const c = info.generalConstraintIndicatorFlags;
  let lastNonZero = c.length - 1;
  while (lastNonZero > 0 && c[lastNonZero] === 0) {
    lastNonZero--;
  }
  const constraintParts = [];
  for (let i = 0; i <= lastNonZero; i++) {
    constraintParts.push(c[i].toString(16).toUpperCase().padStart(2, '0'));
  }

  return `hvc1.${space}${info.generalProfileIdc}.${compatRevHex}.${tier}${info.generalLevelIdc}.${constraintParts.join('.')}`;
}

/** Build ISO 14496-15 HEVCDecoderConfigurationRecord (hvcC) with 23-byte header + VPS/SPS/PPS arrays. */
export function buildHvcC(vps, sps, pps, spsInfo = null) {
  const info = spsInfo || parseHevcSps(sps);
  const arrays = [
    { type: 32, nal: vps },
    { type: 33, nal: sps },
    { type: 34, nal: pps },
  ];
  let totalLen = 23;
  for (const a of arrays) {
    totalLen += 1 + 2 + 2 + a.nal.length;
  }

  const out = Buffer.allocUnsafe(totalLen);
  let off = 0;
  out[off++] = 0x01; // configurationVersion
  out[off++] =
    ((info.generalProfileSpace & 0x03) << 6) |
    ((info.generalTierFlag & 0x01) << 5) |
    (info.generalProfileIdc & 0x1f);
  out.writeUInt32BE(info.generalProfileCompatibilityFlags >>> 0, off);
  off += 4;
  for (let i = 0; i < 6; i++) {
    out[off++] = info.generalConstraintIndicatorFlags[i];
  }
  out[off++] = info.generalLevelIdc & 0xff;
  out.writeUInt16BE(0xf000, off); // reserved(4)=1111 + min_spatial_segmentation_idc=0
  off += 2;
  out[off++] = 0xfc; // reserved(6)=111111 + parallelismType=0
  out[off++] = 0xfc | (info.chromaFormatIdc & 0x03);
  out[off++] = 0xf8 | (info.bitDepthLumaMinus8 & 0x07);
  out[off++] = 0xf8 | (info.bitDepthChromaMinus8 & 0x07);
  out.writeUInt16BE(0x0000, off); // avgFrameRate=0
  off += 2;
  const numTemporalLayers = Math.min(7, (info.spsMaxSubLayersMinus1 + 1) & 0x07);
  out[off++] =
    (0 << 6) | // constantFrameRate=0
    (numTemporalLayers << 3) |
    ((info.spsTemporalIdNestingFlag & 0x01) << 2) |
    0x03; // lengthSizeMinusOne=3 (4-byte NAL lengths)
  out[off++] = arrays.length; // numOfArrays=3

  for (const a of arrays) {
    out[off++] = 0x80 | (a.type & 0x3f); // array_completeness=1, reserved=0, NAL_unit_type
    out.writeUInt16BE(1, off); // numNalus=1
    off += 2;
    out.writeUInt16BE(a.nal.length, off);
    off += 2;
    a.nal.copy(out, off);
    off += a.nal.length;
  }

  return out;
}

/**
 * Reconstruct an Annex-B bitstream for a single keyframe from wire packets
 * (0x01 config packet + 0x02 keyframe packet). Used for standalone JPEG snapshots.
 */
export function buildAnnexBFromWireKeyframe(configBuf, frameBuf) {
  if (!Buffer.isBuffer(configBuf) || configBuf.length < 8 || configBuf[0] !== 0x01) {
    throw new Error('Invalid 0x01 config packet');
  }
  if (!Buffer.isBuffer(frameBuf) || frameBuf.length < 18 || frameBuf[0] !== 0x02) {
    throw new Error('Invalid 0x02 video frame packet');
  }
  const codecId = configBuf[1];
  const codecStrLen = configBuf.readUInt16BE(6);
  const desc = configBuf.subarray(8 + codecStrLen);
  const parts = [];

  if (codecId === 1) {
    // ISO 14496-15 avcC -> SPS + PPS NALs
    if (desc.length < 7) throw new Error('avcC description too short');
    let off = 5;
    const numSps = desc[off++] & 0x1f;
    for (let i = 0; i < numSps; i++) {
      const len = desc.readUInt16BE(off);
      off += 2;
      parts.push(START4, desc.subarray(off, off + len));
      off += len;
    }
    const numPps = desc[off++];
    for (let i = 0; i < numPps; i++) {
      const len = desc.readUInt16BE(off);
      off += 2;
      parts.push(START4, desc.subarray(off, off + len));
      off += len;
    }
  } else if (codecId === 2) {
    // ISO 14496-15 hvcC -> VPS + SPS + PPS NALs
    if (desc.length < 23) throw new Error('hvcC description too short');
    const numArrays = desc[22];
    let off = 23;
    for (let a = 0; a < numArrays && off + 3 <= desc.length; a++) {
      off += 1; // completeness + nalType
      const numNalus = desc.readUInt16BE(off);
      off += 2;
      for (let j = 0; j < numNalus && off + 2 <= desc.length; j++) {
        const len = desc.readUInt16BE(off);
        off += 2;
        parts.push(START4, desc.subarray(off, off + len));
        off += len;
      }
    }
  } else {
    throw new Error(`Unsupported codecId ${codecId}`);
  }

  // Length-prefixed VCL NALs from 0x02 packet
  let off = 18;
  while (off + 4 <= frameBuf.length) {
    const len = frameBuf.readUInt32BE(off);
    off += 4;
    if (len === 0 || off + len > frameBuf.length) break;
    parts.push(START4, frameBuf.subarray(off, off + len));
    off += len;
  }

  return {
    codec: codecId === 2 ? 'hevc' : 'h264',
    annexB: Buffer.concat(parts),
  };
}

/** Pack 0x01 Video Config binary wire packet. */
function packConfigPacket(codecId, width, height, codecString, descriptionBuf) {
  const codecStrBuf = Buffer.from(codecString, 'utf8');
  const pkt = Buffer.allocUnsafe(8 + codecStrBuf.length + descriptionBuf.length);
  pkt[0] = 0x01;
  pkt[1] = codecId;
  pkt.writeUInt16BE(width & 0xffff, 2);
  pkt.writeUInt16BE(height & 0xffff, 4);
  pkt.writeUInt16BE(codecStrBuf.length, 6);
  codecStrBuf.copy(pkt, 8);
  descriptionBuf.copy(pkt, 8 + codecStrBuf.length);
  return pkt;
}

/** Pack 0x02 Video Frame binary wire packet with 4-byte BE length-prefixed NALs. */
function packVideoFramePacket(isKey, ptsUs, serverEpochMs, nals) {
  let payloadLen = 0;
  for (let i = 0; i < nals.length; i++) {
    payloadLen += 4 + nals[i].length;
  }
  const pkt = Buffer.allocUnsafe(18 + payloadLen);
  pkt[0] = 0x02;
  pkt[1] = isKey ? 0x01 : 0x00;
  pkt.writeBigUInt64BE(ptsUs, 2);
  pkt.writeBigUInt64BE(serverEpochMs, 10);
  let off = 18;
  for (let i = 0; i < nals.length; i++) {
    const nal = nals[i];
    pkt.writeUInt32BE(nal.length, off);
    off += 4;
    nal.copy(pkt, off);
    off += nal.length;
  }
  return pkt;
}

/** Pack 0x03 Audio Chunk binary wire packet (PCMU 16000 Hz mono). */
function packAudioChunkPacket(ptsUs, pcmBuf) {
  const pkt = Buffer.allocUnsafe(12 + pcmBuf.length);
  pkt[0] = 0x03;
  pkt[1] = 0x01; // pcmu
  pkt.writeUInt16BE(16000, 2);
  pkt.writeBigUInt64BE(ptsUs, 4);
  pcmBuf.copy(pkt, 12);
  return pkt;
}

class RawTapoStream {
  constructor(hub, streamKey, spec) {
    this.hub = hub;
    this.streamKey = streamKey;
    this.resolution = spec.resolution; // 'HD' | 'VGA'
    this.codec = spec.codec; // 'hevc' | 'h264'
    this.codecId = spec.codecId; // 2 | 1

    this.subscribers = new Set();
    this.running = false;
    this.stopping = false;
    this.connGen = 0;
    this.challengeSock = null;
    this.streamSock = null;
    this.idleTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = 1000;

    // Codec configuration & zero-cold-start GOP ring buffer
    this.vps = null;
    this.sps = null;
    this.pps = null;
    this.latestConfig = null;
    this.codecString = null;
    this.width = 0;
    this.height = 0;
    this.gopFrames = []; // [{ buf, isKey, ptsUs }]
    this.gopTruncated = false;
    this.videoReady = false;

    // Demuxer / PTS state
    this.ptsUnwrapper = new PtsUnwrapper();
    this.lastVideoPtsUs = null;
    this.lastAudioPtsUs = null;
    this.lastVideoCc = null;
    this.lastAudioCc = null;
    this.vPes = null;
    this.aPes = null;

    // Telemetry
    this.framesEmitted = 0;
    this.audioChunksEmitted = 0;
    this.continuityErrors = 0;
    this.lastError = null;
    this.recentFrameTimes = [];
    this.decryptWindow = [];
  }

  subscribe(onPacket) {
    if (typeof onPacket !== 'function') {
      throw new TypeError('onPacket callback must be a function');
    }
    const sub = { onPacket, hasConfig: false, waitKey: false };
    this.subscribers.add(sub);

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    // Zero-cold-start instant GOP catch-up if stream is already warm with an intact GOP
    if (this.latestConfig && this.gopFrames.length > 0 && !this.gopTruncated) {
      sub.hasConfig = true;
      try {
        sub.onPacket(this.latestConfig, { type: 'config' });
      } catch {}
      for (let i = 0; i < this.gopFrames.length; i++) {
        if (!this.subscribers.has(sub)) break;
        const f = this.gopFrames[i];
        try {
          sub.onPacket(f.buf, { type: 'video', isKey: f.isKey, ptsUs: f.ptsUs, decryptMs: 0 });
        } catch {}
      }
    } else if (this.gopTruncated) {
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
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.subscribers.size === 0) {
        this.stop();
      }
    }, this.hub.idleShutdownMs);
  }

  _destroySockets() {
    if (this.challengeSock) {
      const s = this.challengeSock;
      this.challengeSock = null;
      try { s.destroy(); } catch {}
    }
    if (this.streamSock) {
      const s = this.streamSock;
      this.streamSock = null;
      try { s.destroy(); } catch {}
    }
  }

  _resetConnectionDemuxState() {
    this.vPes = null;
    this.aPes = null;
    this.videoReady = false;
    this.gopFrames = [];
    this.gopTruncated = false;
    this.lastVideoCc = null;
    this.lastAudioCc = null;
  }

  _scheduleReconnect() {
    if (this.stopping || this.subscribers.size === 0) {
      this.running = false;
      return;
    }
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(10_000, Math.round(this.reconnectDelayMs * 1.8));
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
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._destroySockets();
    this._resetConnectionDemuxState();
    this.vps = null;
    this.sps = null;
    this.pps = null;
    this.latestConfig = null;
    this.ptsUnwrapper.reset();
    this.lastVideoPtsUs = null;
    this.lastAudioPtsUs = null;
    this.recentFrameTimes = [];
    this.decryptWindow = [];
  }

  _connect() {
    this._destroySockets();
    this._resetConnectionDemuxState();
    const gen = ++this.connGen;

    let creds;
    try {
      creds = this.hub._getCreds();
    } catch (err) {
      this.lastError = err.message;
      this.running = false;
      return;
    }

    const body = JSON.stringify({
      params: {
        preview: {
          audio: ['default'],
          channels: [0],
          resolutions: [this.resolution],
        },
        method: 'get',
      },
      seq: 1,
      type: 'request',
    });

    const buildReq = (auth = '') =>
      `POST /stream HTTP/1.1\r\nHost: ${creds.host}:${creds.port}\r\n` +
      `Content-Type: multipart/mixed; boundary=--client-stream-boundary--\r\n` +
      `Connection: keep-alive\r\n${auth}\r\n` +
      `----client-stream-boundary--\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}\r\n`;

    const s1 = net.connect({ host: creds.host, port: creds.port }, () => {
      if (this.connGen !== gen) { s1.destroy(); return; }
      s1.setNoDelay(true);
      s1.write(buildReq());
    });
    this.challengeSock = s1;
    s1.setNoDelay(true);
    s1.setTimeout(5000, () => s1.destroy());

    let h1 = '';
    s1.on('error', (err) => {
      if (this.connGen !== gen) return;
      this.lastError = `tapo challenge failed: ${err.code || err.message}`;
    });
    s1.on('data', (d) => {
      if (this.connGen !== gen) { s1.destroy(); return; }
      h1 += d.toString('latin1');
      if (h1.includes('\r\n\r\n')) s1.destroy();
    });
    s1.on('close', () => {
      if (this.challengeSock === s1) this.challengeSock = null;
      if (this.stopping || this.connGen !== gen) return;

      const realm = (h1.match(/realm="([^"]+)"/) || [])[1];
      const nonce = (h1.match(/nonce="([^"]+)"/) || [])[1];
      const opaque = (h1.match(/opaque="([^"]+)"/) || [])[1] || '';
      if (!realm || !nonce) {
        this.lastError = this.lastError || 'tapo digest challenge missing';
        this._scheduleReconnect();
        return;
      }

      const cnonce = crypto.randomBytes(8).toString('hex');
      const nc = '00000001';
      const ha1 = md5hex(`${creds.user}:${realm}:${creds.pass}`);
      const ha2 = md5hex('POST:/stream');
      const resp = md5hex(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
      const auth =
        `Authorization: Digest username="${creds.user}", realm="${realm}", nonce="${nonce}", ` +
        `uri="/stream", qop=auth, nc=${nc}, cnonce="${cnonce}", response="${resp}", opaque="${opaque}"\r\n`;

      this._openStreamSocket(gen, creds, buildReq(auth));
    });
  }

  _openStreamSocket(gen, creds, reqPayload) {
    const s2 = net.connect({ host: creds.host, port: creds.port }, () => {
      if (this.connGen !== gen) { s2.destroy(); return; }
      s2.setNoDelay(true);
      s2.write(reqPayload);
    });
    this.streamSock = s2;
    s2.setNoDelay(true);
    s2.setTimeout(15000, () => {
      if (this.connGen === gen) this.lastError = 'tapo stream read timeout';
      s2.destroy();
    });

    let buf = Buffer.alloc(0);
    let headerParsed = false;
    let key = null;
    let iv = null;

    s2.on('error', (err) => {
      if (this.connGen !== gen) return;
      this.lastError = `tapo stream error: ${err.code || err.message}`;
    });

    s2.on('data', (chunk) => {
      if (this.connGen !== gen || this.stopping) {
        s2.destroy();
        return;
      }
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

      if (!headerParsed) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) {
          if (buf.length > 64 * 1024) {
            this.lastError = 'tapo response header too large';
            s2.destroy();
          }
          return;
        }
        const hdrStr = buf.subarray(0, idx).toString('latin1');
        const kx = (hdrStr.match(/Key-Exchange:\s*([^\r\n]+)/i) || [])[1] || '';
        const kNonce = (kx.match(/nonce="([^"]+)"/) || [])[1];
        if (!kNonce) {
          this.lastError = 'tapo Key-Exchange nonce missing';
          s2.destroy();
          return;
        }
        key = md5buf(`${kNonce}:${creds.pass}`);
        iv = md5buf(`${creds.user}:${kNonce}`);
        buf = idx + 4 >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(idx + 4));
        headerParsed = true;
        this.lastError = null;
        this.reconnectDelayMs = 1000;
      }

      while (buf.length > 0) {
        const bIdx = buf.indexOf(BOUNDARY);
        if (bIdx === -1) {
          if (buf.length > BOUNDARY.length) {
            buf = Buffer.from(buf.subarray(buf.length - BOUNDARY.length));
          }
          break;
        }

        let pStart = bIdx + BOUNDARY.length;
        if (pStart + 2 > buf.length) break;
        if (buf[pStart] === 0x0d && buf[pStart + 1] === 0x0a) pStart += 2;
        else if (buf[pStart] === 0x0a) pStart += 1;

        const pHdrEnd = buf.indexOf('\r\n\r\n', pStart);
        if (pHdrEnd === -1) break;

        const pHdr = buf.subarray(pStart, pHdrEnd).toString('latin1');
        const cl = parseInt((pHdr.match(/Content-Length:\s*(\d+)/i) || [])[1] || '0', 10);
        const ct = ((pHdr.match(/Content-Type:\s*([^\r\n;]+)/i) || [])[1] || '').trim().toLowerCase();
        const enc = ((pHdr.match(/X-If-Encrypt:\s*(\d+)/i) || [])[1] || '0').trim();
        const payStart = pHdrEnd + 4;
        if (payStart + cl > buf.length) break;

        const pay = buf.subarray(payStart, payStart + cl);
        const nextOff = payStart + cl;
        buf = nextOff >= buf.length ? Buffer.alloc(0) : buf.subarray(nextOff);

        if (ct === 'video/mp2t' && cl > 0) {
          this._processMp2tPart(pay, enc === '1', key, iv);
        }
      }

      if (buf.length > MAX_INCOMING_BUF_BYTES) {
        buf = Buffer.from(buf.subarray(buf.length - 1024 * 1024));
        this.vPes = null;
        this.aPes = null;
        this.videoReady = false;
        this.gopFrames = [];
        this.gopTruncated = false;
        this.lastVideoCc = null;
        this.lastAudioCc = null;
      }
    });

    s2.on('close', () => {
      if (this.streamSock === s2) this.streamSock = null;
      if (this.connGen !== gen || this.stopping) return;
      this._resetConnectionDemuxState();
      this._scheduleReconnect();
    });
  }

  _processMp2tPart(pay, encrypted, key, iv) {
    const t0 = performance.now();
    let ts = pay;
    if (encrypted) {
      try {
        const dec = crypto.createDecipheriv('aes-128-cbc', key, iv);
        ts = Buffer.concat([dec.update(pay), dec.final()]);
      } catch (err) {
        this.lastError = `decrypt error: ${err.message}`;
        this.vPes = null;
        this.aPes = null;
        this.videoReady = false;
        this.gopFrames = [];
        this.gopTruncated = false;
        this.lastVideoCc = null;
        this.lastAudioCc = null;
        return;
      }
    }

    let off = 0;

    while (off + 188 <= ts.length) {
      if (ts[off] !== 0x47) {
        const nextSync = ts.indexOf(0x47, off + 1);
        if (nextSync === -1) break;
        off = nextSync;
        continue;
      }

      const b1 = ts[off + 1];
      const pid = ((b1 & 0x1f) << 8) | ts[off + 2];
      if ((b1 & 0x80) !== 0) {
        if (pid === 0x44) {
          this.continuityErrors++;
          this.vPes = null;
          this.videoReady = false;
          this.gopFrames = [];
          this.gopTruncated = false;
        } else if (pid === 0x45) {
          this.continuityErrors++;
          this.aPes = null;
        }
        off += 188;
        continue;
      }

      if (pid === 0x44 || pid === 0x45) {
        const pusi = (b1 & 0x40) !== 0;
        const afc = (ts[off + 3] >> 4) & 0x03;
        const cc = ts[off + 3] & 0x0f;
        let discontinuity = false;
        let p = off + 4;
        if (afc === 2 || afc === 3) {
          const afLen = ts[p];
          if (afLen >= 1 && p + 1 < off + 188) {
            discontinuity = (ts[p + 1] & 0x80) !== 0;
          }
          p += 1 + afLen;
        }

        if (afc === 2) {
          if (discontinuity) {
            if (pid === 0x44) this.lastVideoCc = null;
            else this.lastAudioCc = null;
          }
          off += 188;
          continue;
        }

        if ((afc === 1 || afc === 3) && p < off + 188) {
          const pl = ts.subarray(p, off + 188);
          if (pid === 0x44) {
            let ccGap = false;
            if (this.lastVideoCc !== null && !discontinuity) {
              const expectedCc = (this.lastVideoCc + 1) & 0x0f;
              if (cc !== expectedCc) {
                ccGap = true;
              }
            }
            this.lastVideoCc = cc;
            if (ccGap) {
              this.continuityErrors++;
              this.vPes = null;
              this.videoReady = false;
              this.gopFrames = [];
              this.gopTruncated = false;
              if (!pusi) {
                off += 188;
                continue;
              }
            }
            this._feedVideoTsPayload(pl, pusi, t0);
          } else {
            let ccGap = false;
            if (this.lastAudioCc !== null && !discontinuity) {
              const expectedCc = (this.lastAudioCc + 1) & 0x0f;
              if (cc !== expectedCc) {
                ccGap = true;
              }
            }
            this.lastAudioCc = cc;
            if (ccGap) {
              this.continuityErrors++;
              this.aPes = null;
              if (!pusi) {
                off += 188;
                continue;
              }
            }
            this._feedAudioTsPayload(pl, pusi, t0);
          }
        }
      }

      off += 188;
    }

    if (this.aPes && (this.aPes.expectedLen === 0 || this.aPes.byteLen >= this.aPes.expectedLen)) {
      this._flushAudioPes(t0);
    }

    // Strict Access Unit boundaries for video: flush ONLY on bounded expectedLen or next PUSI=1.
    if (this.vPes && this.vPes.expectedLen > 0 && this.vPes.byteLen >= this.vPes.expectedLen) {
      this._flushVideoPes(t0);
    }
  }

  _startPes(pl, fallbackPtsUs) {
    if (pl.length < 9 || pl[0] !== 0x00 || pl[1] !== 0x00 || pl[2] !== 0x01) {
      return null;
    }
    const pesPacketLen = (pl[4] << 8) | pl[5];
    const ptsDtsFlags = (pl[7] >> 6) & 0x03;
    const hdrDataLen = pl[8];
    const dataOffset = 9 + hdrDataLen;

    let ptsUs = fallbackPtsUs;
    if ((ptsDtsFlags & 0x02) !== 0 && pl.length >= 14) {
      const rawPts = parsePesPts(pl, 9);
      ptsUs = this.ptsUnwrapper.unwrapUs(rawPts);
    } else if (ptsUs === null) {
      ptsUs = BigInt(Date.now()) * 1000n;
    }

    const expectedLen = pesPacketLen > 0 ? Math.max(0, pesPacketLen - 3 - hdrDataLen) : 0;
    const chunks = [];
    let byteLen = 0;
    if (dataOffset < pl.length) {
      const slice = Buffer.from(pl.subarray(dataOffset));
      chunks.push(slice);
      byteLen = slice.length;
    }

    return { ptsUs, expectedLen, chunks, byteLen };
  }

  _feedVideoTsPayload(pl, pusi, t0) {
    if (pusi) {
      if (this.vPes) {
        this._flushVideoPes(t0);
      }
      this.vPes = this._startPes(pl, this.lastVideoPtsUs);
    } else if (this.vPes) {
      if (this.vPes.byteLen + pl.length <= MAX_VIDEO_PES_BYTES) {
        const copy = Buffer.from(pl);
        this.vPes.chunks.push(copy);
        this.vPes.byteLen += copy.length;
      } else {
        this.vPes = null;
        this.videoReady = false;
        this.gopFrames = [];
        this.gopTruncated = false;
      }
    }
    if (this.vPes && this.vPes.expectedLen > 0 && this.vPes.byteLen >= this.vPes.expectedLen) {
      this._flushVideoPes(t0);
    }
  }

  _feedAudioTsPayload(pl, pusi, t0) {
    if (pusi) {
      if (this.aPes) {
        this._flushAudioPes(t0);
      }
      this.aPes = this._startPes(pl, this.lastAudioPtsUs);
    } else if (this.aPes) {
      if (this.aPes.byteLen + pl.length <= MAX_AUDIO_PES_BYTES) {
        const copy = Buffer.from(pl);
        this.aPes.chunks.push(copy);
        this.aPes.byteLen += copy.length;
      } else {
        this.aPes = null;
      }
    }
    if (this.aPes && this.aPes.expectedLen > 0 && this.aPes.byteLen >= this.aPes.expectedLen) {
      this._flushAudioPes(t0);
    }
  }

  _recordDecryptMs(ms) {
    this.decryptWindow.push(ms);
    if (this.decryptWindow.length > 60) {
      this.decryptWindow.shift();
    }
  }

  _flushAudioPes(t0) {
    const pes = this.aPes;
    this.aPes = null;
    if (!pes || pes.byteLen === 0) return;

    let pcm = pes.chunks.length === 1 ? pes.chunks[0] : Buffer.concat(pes.chunks, pes.byteLen);
    if (pes.expectedLen > 0 && pcm.length > pes.expectedLen) {
      pcm = pcm.subarray(0, pes.expectedLen);
    }
    if (pcm.length === 0) return;

    let ptsUs = pes.ptsUs;
    if (this.lastAudioPtsUs !== null && ptsUs <= this.lastAudioPtsUs && (this.lastAudioPtsUs - ptsUs) < 1_000_000n) {
      ptsUs = this.lastAudioPtsUs + 1n;
    }
    this.lastAudioPtsUs = ptsUs;

    const pkt = packAudioChunkPacket(ptsUs, pcm);
    const decryptMs = performance.now() - t0;
    this._recordDecryptMs(decryptMs);
    this.audioChunksEmitted++;

    const meta = { type: 'audio', ptsUs, decryptMs };
    for (const sub of this.subscribers) {
      try {
        sub.onPacket(pkt, meta);
      } catch {}
    }
  }

  _flushVideoPes(t0) {
    const pes = this.vPes;
    this.vPes = null;
    if (!pes || pes.byteLen === 0) return;

    let raw = pes.chunks.length === 1 ? pes.chunks[0] : Buffer.concat(pes.chunks, pes.byteLen);
    if (pes.expectedLen > 0 && raw.length > pes.expectedLen) {
      raw = raw.subarray(0, pes.expectedLen);
    }

    const nals = splitAnnexB(raw);
    if (nals.length === 0) return;

    const vclNals = [];
    let isKey = false;
    let paramsChanged = false;

    if (this.codec === 'h264') {
      for (let i = 0; i < nals.length; i++) {
        const nal = nals[i];
        const nalType = nal[0] & 0x1f;
        if (nalType === 7) {
          if (!this.sps || !this.sps.equals(nal)) {
            this.sps = Buffer.from(nal);
            paramsChanged = true;
          }
        } else if (nalType === 8) {
          if (!this.pps || !this.pps.equals(nal)) {
            this.pps = Buffer.from(nal);
            paramsChanged = true;
          }
        } else if (nalType === 5) {
          isKey = true;
          vclNals.push(nal);
        } else if (nalType >= 1 && nalType <= 4) {
          vclNals.push(nal);
        }
      }

      if (paramsChanged && this.sps && this.pps) {
        try {
          const info = parseH264Sps(this.sps);
          const avcC = buildAvcC(this.sps, this.pps, info);
          const codecString = buildAvcCodecString(this.sps);
          this._updateConfig(info.width, info.height, codecString, avcC);
        } catch (err) {
          this.lastError = `h264 sps parse error: ${err.message}`;
        }
      }
    } else {
      for (let i = 0; i < nals.length; i++) {
        const nal = nals[i];
        if (nal.length < 2) continue;
        const nalType = (nal[0] >> 1) & 0x3f;
        if (nalType === 32) {
          if (!this.vps || !this.vps.equals(nal)) {
            this.vps = Buffer.from(nal);
            paramsChanged = true;
          }
        } else if (nalType === 33) {
          if (!this.sps || !this.sps.equals(nal)) {
            this.sps = Buffer.from(nal);
            paramsChanged = true;
          }
        } else if (nalType === 34) {
          if (!this.pps || !this.pps.equals(nal)) {
            this.pps = Buffer.from(nal);
            paramsChanged = true;
          }
        } else if (nalType <= 31) {
          if (nalType === 19 || nalType === 20 || nalType === 21) {
            isKey = true;
          }
          vclNals.push(nal);
        }
      }

      if (paramsChanged && this.vps && this.sps && this.pps) {
        try {
          const info = parseHevcSps(this.sps);
          const hvcC = buildHvcC(this.vps, this.sps, this.pps, info);
          const codecString = buildHevcCodecString(info);
          this._updateConfig(info.width, info.height, codecString, hvcC);
        } catch (err) {
          this.lastError = `hevc sps parse error: ${err.message}`;
        }
      }
    }

    if (vclNals.length === 0) return;
    if (!this.latestConfig) return;
    if (!this.videoReady) {
      if (!isKey) return;
      this.videoReady = true;
    }

    let ptsUs = pes.ptsUs;
    if (this.lastVideoPtsUs !== null && ptsUs <= this.lastVideoPtsUs && (this.lastVideoPtsUs - ptsUs) < 1_000_000n) {
      ptsUs = this.lastVideoPtsUs + 1n;
    }
    this.lastVideoPtsUs = ptsUs;

    const serverEpochMs = BigInt(Date.now());
    const pkt = packVideoFramePacket(isKey, ptsUs, serverEpochMs, vclNals);
    const decryptMs = performance.now() - t0;
    this._recordDecryptMs(decryptMs);

    if (isKey) {
      this.gopFrames = [{ buf: pkt, isKey: true, ptsUs }];
      this.gopTruncated = false;
    } else if (this.gopFrames.length > 0) {
      if (this.gopFrames.length < MAX_GOP_FRAMES) {
        this.gopFrames.push({ buf: pkt, isKey: false, ptsUs });
      } else {
        this.gopTruncated = true;
      }
    }

    this.framesEmitted++;
    const nowMs = performance.now();
    this.recentFrameTimes.push(nowMs);
    const cutoff = nowMs - 2500;
    while (this.recentFrameTimes.length > 2 && this.recentFrameTimes[0] < cutoff) {
      this.recentFrameTimes.shift();
    }

    const meta = { type: 'video', isKey, ptsUs, decryptMs };
    for (const sub of this.subscribers) {
      if (sub.waitKey) {
        if (!isKey) continue;
        sub.waitKey = false;
      }
      if (!sub.hasConfig) {
        sub.hasConfig = true;
        try {
          sub.onPacket(this.latestConfig, { type: 'config' });
        } catch {}
      }
      try {
        sub.onPacket(pkt, meta);
      } catch {}
    }
  }

  _updateConfig(width, height, codecString, descBuf) {
    const cfgBuf = packConfigPacket(this.codecId, width, height, codecString, descBuf);
    if (this.latestConfig && this.latestConfig.equals(cfgBuf)) {
      return;
    }
    this.width = width;
    this.height = height;
    this.codecString = codecString;
    this.latestConfig = cfgBuf;
    this.gopFrames = [];
    this.gopTruncated = false;
    this.videoReady = false;
    for (const sub of this.subscribers) {
      sub.hasConfig = false;
      sub.waitKey = false;
    }
  }

  getStatus() {
    let fps = 0;
    if (this.recentFrameTimes.length >= 2) {
      const spanSec = (this.recentFrameTimes[this.recentFrameTimes.length - 1] - this.recentFrameTimes[0]) / 1000;
      if (spanSec > 0.05) {
        fps = Math.round(((this.recentFrameTimes.length - 1) / spanSec) * 100) / 100;
      }
    }
    let avgDecryptMs = 0;
    if (this.decryptWindow.length > 0) {
      let sum = 0;
      for (let i = 0; i < this.decryptWindow.length; i++) sum += this.decryptWindow[i];
      avgDecryptMs = Math.round((sum / this.decryptWindow.length) * 1000) / 1000;
    }

    return {
      running: this.running,
      subscribers: this.subscribers.size,
      resolution: this.resolution,
      codec: this.codec,
      codecString: this.codecString,
      width: this.width,
      height: this.height,
      fps,
      framesEmitted: this.framesEmitted,
      audioChunksEmitted: this.audioChunksEmitted,
      avgDecryptMs,
      lastError: this.lastError,
      gopLength: this.gopFrames.length,
      partEndFlush: false,
      auBoundaryMode: 'strict',
      continuityErrors: this.continuityErrors,
    };
  }
}

export class RawTapoStreamHub {
  constructor({ configPath = null, idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS, host = null, port = null, user = null, pass = null } = {}) {
    this.configPath = configPath || process.env.FRIGATE_CONFIG || process.env.TAPO_CONFIG_PATH || null;
    this.idleShutdownMs = idleShutdownMs;
    this._directCreds = (host && user && pass)
      ? { host, port: port || DEFAULT_TAPO_PORT, user, pass }
      : null;

    this._streams = new Map();
    for (const [key, spec] of Object.entries(STREAM_SPECS)) {
      this._streams.set(key, new RawTapoStream(this, key, spec));
    }
  }

  _getCreds() {
    if (this._directCreds) return this._directCreds;
    if (this.configPath) {
      return loadTapoCredsFromFrigateConfig(this.configPath, DEFAULT_TAPO_PORT);
    }
    throw new Error('Tapo stream credentials not configured (set TAPO_HOST, TAPO_STREAM_USER, TAPO_STREAM_PASS or FRIGATE_CONFIG)');
  }

  subscribe(streamKey, onPacket) {
    const stream = this._streams.get(streamKey);
    if (!stream) {
      throw new Error(`Invalid streamKey "${streamKey}" (expected "4k" or "720p")`);
    }
    return stream.subscribe(onPacket);
  }

  /**
   * Capture a single Annex-B keyframe from `streamKey` (instant on warm streams).
   * Supports an optional AbortSignal for clean cancellation on client disconnect.
   */
  captureKeyframe(streamKey, { timeoutMs = 8000, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Snapshot aborted'));
        return;
      }
      let settled = false;
      let cfgBuf = null;
      let unsub = null;
      let timer = null;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        if (unsub) {
          const u = unsub;
          unsub = null;
          try { u(); } catch {}
        }
        if (err) reject(err);
        else resolve(result);
      };

      const onAbort = () => finish(new Error('Snapshot aborted'));
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => finish(new Error(`Timed out capturing ${streamKey} keyframe`)), timeoutMs);

      try {
        unsub = this.subscribe(streamKey, (buf, meta) => {
          if (settled) return;
          if (meta.type === 'config') {
            cfgBuf = Buffer.from(buf);
          } else if (meta.type === 'video' && meta.isKey && cfgBuf) {
            try {
              const out = buildAnnexBFromWireKeyframe(cfgBuf, buf);
              finish(null, out);
            } catch (err) {
              finish(err);
            }
          }
        });
        // A warm stream can replay the keyframe before subscribe returns its cleanup function.
        if (settled) unsub();
      } catch (err) {
        finish(err);
      }
    });
  }

  getStatus() {
    const out = {};
    for (const [key, stream] of this._streams.entries()) {
      out[key] = stream.getStatus();
    }
    return out;
  }

  stop(streamKey) {
    const stream = this._streams.get(streamKey);
    if (!stream) {
      throw new Error(`Invalid streamKey "${streamKey}" (expected "4k" or "720p")`);
    }
    stream.stop();
  }

  stopAll() {
    for (const stream of this._streams.values()) {
      stream.stop();
    }
  }
}
