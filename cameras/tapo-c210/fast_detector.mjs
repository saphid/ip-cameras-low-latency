/**
 * Fast person detector for C210 software follow.
 *
 * FastDetectorClient: runs fast_detector/detector.py (Python + OpenVINO) as a child process and feeds it the camera's
 * low-resolution stream straight from RawTapoStreamHub (port 8800, no RTSP slot). Frames travel over the child's stdin
 * and boxes come back on its stdout: no socket, no secret, nothing on disk. Lifecycle:
 *   - armed (a viewer or the hub is connected and Frigate sees a person, or a follow runs): the SD stream stays warm
 *     and the model stays compiled, but no frame is sent and the child sleeps on stdin (no inference load);
 *   - active (a software follow runs): the cached GOP and then every live frame go to the child, which detects on the
 *     newest frame at up to `fps` per second;
 *   - disarmed `disarmAfterMs` after the last reason to be armed: the child exits and the stream is released.
 *
 * FastTargetAssociator: picks the followed person among each frame's detections by predicted position (velocity),
 * size continuity and the torso/legs colour signature (same histogram as hub/follow_engine.mjs). It refuses to choose
 * when two people fit about equally well, and can be corrected by a Frigate box aligned on its capture time.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REC_VIDEO = 1;
const REC_CTRL = 2;
const REC_HDR_BYTES = 18;
const SIG_LEN = 80;
const SIG_PART = 40;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function envNum(env, name, fallback, lo, hi) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
}

/** Detector process settings from the environment. FAST_DETECTOR=1 turns the feature on. */
export function fastDetectorConfigFromEnv(env = process.env, baseDir = '.') {
  return {
    enabled: env.FAST_DETECTOR === '1',
    python: (env.FAST_DETECTOR_PYTHON || '').trim() || path.join(baseDir, 'fast_detector', '.venv', 'bin', 'python'),
    script: (env.FAST_DETECTOR_SCRIPT || '').trim() || path.join(baseDir, 'fast_detector', 'detector.py'),
    model: (env.FAST_DETECTOR_MODEL || '').trim(),
    device: (env.FAST_DETECTOR_DEVICE || 'CPU').trim(),
    threads: envNum(env, 'FAST_DETECTOR_THREADS', 1, 1, 8),
    fps: envNum(env, 'FAST_DETECTOR_FPS', 12, 1, 30),
    streamKey: (env.FAST_DETECTOR_STREAM || 'sd').trim(),
    disarmAfterMs: envNum(env, 'FAST_DETECTOR_DISARM_MS', 60_000, 5_000, 3_600_000),
  };
}

/** Why the configured detector cannot run (missing file), or null. */
export function fastDetectorUnavailableReason(cfg, exists = (p) => fs.existsSync(p)) {
  if (!cfg.enabled) return 'disabled';
  if (!cfg.model) return 'FAST_DETECTOR_MODEL not set';
  for (const [name, p] of [['python', cfg.python], ['script', cfg.script], ['model', cfg.model]]) {
    if (!exists(p)) return `${name} not found`;
  }
  return null;
}

// ---------------------------------------------------------------- stream plumbing

/** SPS and PPS NAL units from an avcC record, or null. */
export function parseAvcC(buf) {
  if (!buf || buf.length < 7 || buf[0] !== 1) return null;
  let off = 5;
  const numSps = buf[off++] & 0x1f;
  const sps = [];
  for (let i = 0; i < numSps; i++) {
    if (off + 2 > buf.length) return null;
    const len = buf.readUInt16BE(off);
    off += 2;
    if (off + len > buf.length) return null;
    sps.push(buf.subarray(off, off + len));
    off += len;
  }
  if (off >= buf.length) return null;
  const numPps = buf[off++];
  const pps = [];
  for (let i = 0; i < numPps; i++) {
    if (off + 2 > buf.length) return null;
    const len = buf.readUInt16BE(off);
    off += 2;
    if (off + len > buf.length) return null;
    pps.push(buf.subarray(off, off + len));
    off += len;
  }
  return sps.length && pps.length ? { sps, pps } : null;
}

/** Hub 0x01 config packet -> parameter sets (H.264 only). */
export function parseConfigPacket(pkt) {
  if (!pkt || pkt.length < 8 || pkt[0] !== 0x01 || pkt[1] !== 1) return null;
  const strLen = pkt.readUInt16BE(6);
  if (8 + strLen > pkt.length) return null;
  return parseAvcC(pkt.subarray(8 + strLen));
}

const START = Buffer.from([0, 0, 0, 1]);

/** Hub 0x02 video packet -> { isKey, atMs, annexB } (parameter sets prepended to keyframes). */
export function videoPacketToAnnexB(pkt, params) {
  if (!pkt || pkt.length <= REC_HDR_BYTES || pkt[0] !== 0x02) return null;
  const isKey = (pkt[1] & 1) === 1;
  const atMs = Number(pkt.readBigUInt64BE(10));
  const parts = [];
  if (isKey) {
    if (!params) return null;
    for (const n of params.sps) parts.push(START, n);
    for (const n of params.pps) parts.push(START, n);
  }
  let off = REC_HDR_BYTES;
  while (off + 4 <= pkt.length) {
    const len = pkt.readUInt32BE(off);
    off += 4;
    if (len <= 0 || off + len > pkt.length) break;
    parts.push(START, pkt.subarray(off, off + len));
    off += len;
  }
  if (parts.length === 0) return null;
  return { isKey, atMs, annexB: Buffer.concat(parts) };
}

/** One stdin record for detector.py: '>BBIdI' header + payload. */
export function encodeRecord(type, flags, seq, atMs, payload) {
  const hdr = Buffer.allocUnsafe(REC_HDR_BYTES);
  hdr[0] = type;
  hdr[1] = flags;
  hdr.writeUInt32BE(seq >>> 0, 2);
  hdr.writeDoubleBE(atMs, 6);
  hdr.writeUInt32BE(payload.length, 14);
  return Buffer.concat([hdr, payload]);
}

function validBox(b) {
  if (!Array.isArray(b) || b.length !== 4) return null;
  const n = b.map(Number);
  if (n.some((x) => !Number.isFinite(x))) return null;
  const [x, y, w, h] = n;
  if (w <= 0.005 || h <= 0.005 || w > 1 || h > 1 || x < -0.05 || y < -0.05 || x + w > 1.05 || y + h > 1.05) return null;
  return n;
}

/** Validate one detector 'det' line. Returns { seq, frameAt, doneAt, inferMs, dets: [{ box, score, sig }] } or null. */
export function parseDetectorResult(obj) {
  if (!obj || typeof obj !== 'object' || obj.type !== 'det') return null;
  const frameAt = Number(obj.frameAt);
  if (!Number.isFinite(frameAt) || frameAt <= 0) return null;
  if (!Array.isArray(obj.dets) || obj.dets.length > 24) return null;
  const dets = [];
  for (const d of obj.dets) {
    const box = validBox(d?.box);
    const score = Number(d?.score);
    if (!box || !Number.isFinite(score) || score < 0 || score > 1) continue;
    let sig = null;
    if (Array.isArray(d.sig) && d.sig.length === SIG_LEN) {
      const s = Float32Array.from(d.sig, Number);
      if (s.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) sig = s;
    }
    dets.push({ box, score, sig });
  }
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    seq: Number.isInteger(obj.seq) ? obj.seq : null,
    frameAt,
    doneAt: num(obj.doneAt),
    inferMs: num(obj.inferMs),
    decodeMs: num(obj.decodeMs),
    passes: Array.isArray(obj.passes) ? obj.passes.filter((p) => p === 'crop' || p === 'full') : [],
    dets,
  };
}

function readProcCpuTicks(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return Number(f[11]) + Number(f[12]); // utime + stime in clock ticks (USER_HZ, 100/s on Linux x86-64)
  } catch {
    return null;
  }
}

const GOP_MAX_FRAMES = 150;
const STDIN_HIGH_WATER = 1024 * 1024;
const STDIN_RESUME = 256 * 1024;
const RESPAWN_MS = [2_000, 5_000, 15_000, 60_000];

export class FastDetectorClient {
  constructor({
    rawHub,
    streamKey = 'sd',
    python,
    script,
    model,
    device = 'CPU',
    threads = 1,
    fps = 12,
    maxAgeMs = 200, // the child skips frames older than this (Node's stale cutoff is 250 ms from arrival)
    disarmAfterMs = 60_000,
    spawnFn = nodeSpawn,
    log = (l) => console.log(l),
    now = () => Date.now(),
    cpuTicks = readProcCpuTicks,
  } = {}) {
    this.rawHub = rawHub;
    this.streamKey = streamKey;
    this.cmd = { python, script, model, device, threads, fps, maxAgeMs };
    this.disarmAfterMs = disarmAfterMs;
    this._spawn = spawnFn;
    this._log = log;
    this._now = now;
    this._cpuTicks = cpuTicks;
    this.onResult = null; // (parsedResult, receivedAt) => void
    this.armed = false;
    this.active = false;
    this.focus = null;
    this.child = null;
    this.childReady = false;
    this.unsub = null;
    this.params = null;
    this.gop = [];
    this.seq = 0;
    this.dropping = false;
    this.disarmTimer = null;
    this.respawnTimer = null;
    this.restarts = 0;
    this.lastError = null;
    this.info = { device: null, compileMs: null, pid: null };
    this.stats = { fps: null, inferMs: null, decodeMs: null, passesPerFrame: null, cpuPct: null, results: 0, lastResultAt: 0 };
    this._cpuMark = null;
    this._stderrTail = '';
  }

  /** Ready to serve a follow right now: model compiled and a decodable GOP cached. */
  isReady() {
    return Boolean(this.child && this.childReady && this.gop.length > 0 && this.gop[0].isKey);
  }

  setArmed(armed) {
    if (armed) {
      if (this.disarmTimer) { clearTimeout(this.disarmTimer); this.disarmTimer = null; }
      if (this.armed) return;
      this.armed = true;
      this._log(`[fast-detector] armed (stream ${this.streamKey} warm, model loading; no inference until a follow starts)`);
      this._subscribe();
      this._ensureChild();
      return;
    }
    if (!this.armed || this.active || this.disarmTimer) return;
    this.disarmTimer = setTimeout(() => {
      this.disarmTimer = null;
      if (!this.active) this._disarm('idle');
    }, this.disarmAfterMs);
    this.disarmTimer.unref?.();
  }

  setActive(active, focus = null) {
    if (active) {
      this.setArmed(true);
      this.focus = validBox(focus);
      if (this.active) { this._sendCtrl({ focus: this.focus }); return; }
      this.active = true;
      this._log('[fast-detector] active');
      this._startFeed();
      return;
    }
    if (!this.active) return;
    this.active = false;
    this.focus = null;
    this._sendCtrl({ active: false, focus: null });
    this._log('[fast-detector] idle');
    this.setArmed(false); // starts the disarm countdown; re-armed at once if a viewer and a person are still there
  }

  /** Crop around this box, or null: full-frame passes only (while the target is not being tracked with confidence). */
  setFocus(box) {
    const b = box === null ? null : validBox(box);
    if (!this.active || (box !== null && !b)) return;
    const f = this.focus;
    if (!b || !f) {
      if (b === f) return;
    } else if (Math.abs(f[0] - b[0]) < 0.01 && Math.abs(f[1] - b[1]) < 0.01 && Math.abs(f[2] - b[2]) < 0.01 &&
        Math.abs(f[3] - b[3]) < 0.01) return;
    this.focus = b;
    this._sendCtrl({ focus: b });
  }

  stop() {
    this.active = false;
    this._disarm('shutdown');
  }

  _disarm(reason) {
    if (this.disarmTimer) { clearTimeout(this.disarmTimer); this.disarmTimer = null; }
    if (this.respawnTimer) { clearTimeout(this.respawnTimer); this.respawnTimer = null; }
    const was = this.armed;
    this.armed = false;
    if (this.unsub) { try { this.unsub(); } catch {} this.unsub = null; }
    this.gop = [];
    this.params = null;
    this._killChild();
    if (was) this._log(`[fast-detector] disarmed (${reason})`);
  }

  _subscribe() {
    if (this.unsub || !this.rawHub) return;
    try {
      this.unsub = this.rawHub.subscribe(this.streamKey, (buf, meta) => this._onPacket(buf, meta));
    } catch (err) {
      this.lastError = `stream: ${err.message}`;
      this._log(`[fast-detector] cannot subscribe to stream ${this.streamKey}: ${err.message}`);
    }
  }

  _onPacket(buf, meta) {
    if (meta?.type === 'config') {
      const p = parseConfigPacket(buf);
      if (p) this.params = p;
      return;
    }
    if (meta?.type !== 'video') return;
    const fr = videoPacketToAnnexB(buf, this.params);
    if (!fr) return;
    const rec = { isKey: fr.isKey, atMs: fr.atMs, annexB: fr.annexB, seq: (this.seq = (this.seq + 1) >>> 0) };
    if (fr.isKey) this.gop = [rec];
    else if (this.gop.length > 0 && this.gop.length < GOP_MAX_FRAMES) this.gop.push(rec);
    else this.gop = []; // GOP too long to replay: wait for the next keyframe
    if (this.active && this.childReady) this._writeFrame(rec);
  }

  _writeFrame(rec) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return;
    if (this.dropping) {
      if (!rec.isKey || stdin.writableLength > STDIN_RESUME) return;
      this.dropping = false;
    }
    if (stdin.writableLength > STDIN_HIGH_WATER) {
      this.dropping = true; // the child fell behind: skip to the next keyframe once it has drained
      return;
    }
    try {
      stdin.write(encodeRecord(REC_VIDEO, rec.isKey ? 1 : 0, rec.seq, rec.atMs, rec.annexB));
    } catch {}
  }

  _sendCtrl(obj) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !this.childReady) return;
    try {
      stdin.write(encodeRecord(REC_CTRL, 0, 0, this._now(), Buffer.from(JSON.stringify(obj), 'utf8')));
    } catch {}
  }

  /** Start (or restart) feeding an active follow: reset the decoder, then the cached GOP, then live frames. */
  _startFeed() {
    if (!this.childReady) return; // sent on 'ready'
    this.dropping = false;
    this._sendCtrl({ active: true, reset: true, focus: this.focus });
    for (const rec of this.gop) this._writeFrame(rec);
  }

  _ensureChild() {
    if (this.child || !this.armed || this.respawnTimer) return;
    const { python, script, model, device, threads, fps, maxAgeMs } = this.cmd;
    let child;
    try {
      child = this._spawn(python, ['-I', '-B', script, '--model', model, '--device', device,
        '--threads', String(threads), '--fps', String(fps), '--max-age-ms', String(maxAgeMs)], {
        stdio: ['pipe', 'pipe', 'pipe'],
        // Only what the runtime needs: no tokens or credentials from the server's environment
        env: { PATH: process.env.PATH || '/usr/bin:/bin', OPENVINO_TELEMETRY_OPTOUT: '1', PYTHONDONTWRITEBYTECODE: '1' },
      });
    } catch (err) {
      this._onChildExit(null, `spawn: ${err.message}`);
      return;
    }
    this.child = child;
    this.childReady = false;
    this.info.pid = child.pid ?? null;
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > 1_000_000) out = ''; // never buffer an unbounded line
      let nl;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl);
        out = out.slice(nl + 1);
        if (child === this.child) this._onLine(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this._stderrTail = (this._stderrTail + chunk).slice(-400);
    });
    child.stdin.on('error', () => {});
    child.on('error', (err) => { if (child === this.child) this._onChildExit(child, err.message); });
    child.on('exit', (code, signal) => { if (child === this.child) this._onChildExit(child, `exit ${code ?? signal}`); });
  }

  _onLine(line) {
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (obj?.type === 'det') {
      const res = parseDetectorResult(obj);
      if (!res) return;
      const at = this._now();
      this.restarts = 0; // only a child that actually detects counts as healthy (no reset on 'ready')
      this.stats.results++;
      this.stats.lastResultAt = at;
      if (this.active) this.onResult?.(res, at);
    } else if (obj?.type === 'ready') {
      this.childReady = true;
      this.info.device = typeof obj.device === 'string' ? obj.device.slice(0, 16) : null;
      this.info.compileMs = Number.isFinite(obj.compileMs) ? obj.compileMs : null;
      this._log(`[fast-detector] ready device=${this.info.device} compileMs=${this.info.compileMs} pid=${this.info.pid}` +
        ` threads=${this.cmd.threads} fps=${this.cmd.fps}`);
      if (this.active) this._startFeed();
    } else if (obj?.type === 'stats') {
      const n = (v) => (Number.isFinite(v) ? v : null);
      this.stats.fps = n(obj.fps);
      this.stats.inferMs = n(obj.inferMs);
      this.stats.decodeMs = n(obj.decodeMs);
      this.stats.passesPerFrame = n(obj.passesPerFrame);
      this._sampleCpu();
    } else if (obj?.type === 'error') {
      this.lastError = String(obj.error || 'error').slice(0, 200);
      this._log(`[fast-detector] child error: ${this.lastError}`);
    }
  }

  _sampleCpu() {
    const pid = this.info.pid;
    if (!pid) return;
    const ticks = this._cpuTicks(pid);
    const at = this._now();
    if (ticks === null) return;
    if (this._cpuMark && at > this._cpuMark.at) {
      this.stats.cpuPct = Math.round(((ticks - this._cpuMark.ticks) / 100 / ((at - this._cpuMark.at) / 1000)) * 1000) / 10;
    }
    this._cpuMark = { ticks, at };
  }

  _killChild() {
    const c = this.child;
    this.child = null;
    this.childReady = false;
    this.info.pid = null;
    this._cpuMark = null;
    if (!c) return;
    try { c.stdin.end(); } catch {}
    try { c.kill('SIGTERM'); } catch {}
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, 2000);
    t.unref?.();
    c.once?.('exit', () => clearTimeout(t));
  }

  _onChildExit(child, why) {
    if (child && child !== this.child) return;
    this.child = null;
    this.childReady = false;
    this.info.pid = null;
    this._cpuMark = null;
    const tail = this._stderrTail.trim().split('\n').at(-1) || '';
    this._stderrTail = '';
    this.lastError = `${why}${tail ? `: ${tail.slice(0, 160)}` : ''}`;
    if (!this.armed) return;
    const delay = RESPAWN_MS[Math.min(this.restarts, RESPAWN_MS.length - 1)];
    this.restarts++;
    this._log(`[fast-detector] child stopped (${this.lastError}); respawn in ${delay} ms`);
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      this._ensureChild();
    }, delay);
    this.respawnTimer.unref?.();
  }

  status() {
    let state = 'off';
    if (this.armed) state = this.child ? (this.childReady ? (this.active ? 'active' : 'ready') : 'starting') : 'down';
    return {
      state,
      armed: this.armed,
      active: this.active,
      ready: this.isReady(),
      device: this.info.device,
      compileMs: this.info.compileMs,
      pid: this.info.pid,
      fps: this.stats.fps,
      inferMs: this.stats.inferMs,
      decodeMs: this.stats.decodeMs,
      passesPerFrame: this.stats.passesPerFrame,
      cpuPct: this.stats.cpuPct,
      results: this.stats.results,
      restarts: this.restarts,
      lastError: this.lastError,
    };
  }
}

// ---------------------------------------------------------------- target association

function sigSimilarity(a, b) {
  if (!a || !b || a.length !== SIG_LEN || b.length !== SIG_LEN) return null;
  let up = 0;
  let lo = 0;
  for (let i = 0; i < SIG_PART; i++) {
    up += Math.sqrt(a[i] * b[i]);
    lo += Math.sqrt(a[SIG_PART + i] * b[SIG_PART + i]);
  }
  return clamp((up + lo) / 2, 0, 1);
}

function blendSig(model, sig, alpha) {
  if (!model) return Float32Array.from(sig);
  const out = new Float32Array(SIG_LEN);
  for (let i = 0; i < SIG_LEN; i++) out[i] = model[i] * (1 - alpha) + sig[i] * alpha;
  return out;
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const u = a[2] * a[3] + b[2] * b[3] - inter;
  return u > 0 ? inter / u : 0;
}

export const ASSOC_DEFAULTS = Object.freeze({
  aspect: 16 / 9, // frame width / height: distances are measured in frame heights
  minScore: 0.4,
  baseGate: 0.12, // frame heights, plus half the person's height
  speedGate: 1.2, // frame heights per second the target may have moved since its last match
  maxGate: 0.6,
  reacquireGate: 1.0, // re-acquisition (no recent match) looks this far, but never picks by distance alone
  reacquireMs: 700, // no match for this long (or a fresh seed / failed move): re-acquire instead of tracking
  freshSeedMs: 600, // a seed this recent (a click on the live view) may pick the clearly nearest person
  maxSizeLogRatio: 0.7, // |ln(h_det / h_track)| while tracking
  ambiguityMargin: 0.35, // second-best cost must exceed the best by this much
  sigWeight: 1.5,
  sigMinSim: 0.6, // with an appearance model, a person less similar than this is never the target (tracking)
  reacquireMinSim: 0.75, // re-acquiring on colour alone needs at least this similarity
  sigDecisive: 0.12, // colour similarity gap that settles an otherwise close call
  modelAlpha: 0.2,
  lostMs: 1500,
  rivalRadius: 0.9, // frame heights: a full-frame view with nobody else this close to the target is 'clear'
  clearMs: 350, // crop-only frames may update the track only this soon after a clear full-frame view
  historyMs: 3000,
  alignBeforeMs: 450, // Frigate frame_time is stamped after its decode: look this far before it
  alignAfterMs: 150,
  alignMinIou: 0.4,
  conflictsToCorrect: 2,
});

/**
 * Pure, clock-free association of a followed person across detector frames (all times are capture times, ms).
 *
 * Tracking (a match within reacquireMs): the lowest cost of distance to the predicted position, size change and
 * colour dissimilarity wins, unless a second person costs about the same (then: no answer, 'ambiguous').
 * Re-acquiring (after a gap, a fresh seed or a failed move): the person is only taken back on decisive colour, as the
 * only person in view, or (for a seed under freshSeedMs old) as the clearly nearest one. Otherwise the track waits for
 * a Frigate box of the followed object aligned on capture time (reconcile). It never jumps on distance alone.
 */
export class FastTargetAssociator {
  constructor(opts = {}) {
    this.o = { ...ASSOC_DEFAULTS, ...opts };
    this.reset();
  }

  reset() {
    this.track = null;
    this.history = []; // [{ at, dets, matched: index | null, sx, sy, bl }] (camera shift / settle time so far)
    this.sx = 0;
    this.sy = 0;
    this.bl = 0;
    this.conflicts = 0;
    this.counts = { matched: 0, ambiguous: 0, none: 0, seeds: 0, corrections: 0, confirmations: 0 };
  }

  _newTrack(box, at, { wide = true, sig = null, score = null, startedAt = at, matched = false } = {}) {
    this.track = {
      box, vx: 0, vy: 0, model: sig ? Float32Array.from(sig) : null, modelN: sig ? 1 : 0, lastMatchAt: at, score,
      matched, // a detector frame has confirmed this track since it was seeded
      clearAt: -Infinity, // capture time of the last full-frame view with the target matched and nobody else near
      seededAt: at, // capture time the seed describes
      startedAt, // when it was seeded (same clock): re-acquisition windows count from here or the last match
      blindMs: 0, // time since the last match spent waiting for our own moves to settle (no frames used)
      wide, unsure: false, lost: false,
    };
    this.conflicts = 0;
    this.counts.seeds++;
  }

  /** Start following the person at `box` as seen at capture time `at` (seeded at `startedAt`, default `at`). */
  seed(box, at, { wide = true, startedAt = at } = {}) {
    const b = validBox(box);
    if (!b || !Number.isFinite(at)) return false;
    this._newTrack(b, at, { wide, startedAt: Math.max(at, Number(startedAt) || at) });
    return true;
  }

  get seeded() {
    return Boolean(this.track && !this.track.lost);
  }

  /**
   * The camera turned: everything in view shifted by (dx, dy) of the frame, and no frame is usable for `blindMs`
   * (the settle). That pause does not count as a gap in tracking (the person may still move, so gates still grow).
   */
  shift(dx, dy, blindMs = 0) {
    const bl = Math.max(0, Number(blindMs) || 0);
    this.sx += dx;
    this.sy += dy;
    this.bl += bl;
    if (!this.track) return;
    const [x, y, w, h] = this.track.box;
    this.track.box = [x + dx, y + dy, w, h];
    this.track.blindMs += bl;
  }

  /** Following the person with confidence right now (not seeding, re-acquiring or unsure). */
  get tracking() {
    const t = this.track;
    return Boolean(t && !t.lost && t.matched && !t.wide && !t.unsure);
  }

  /** Box for the detector's crop: only while tracking with a recent clear view (otherwise it looks at the full frame). */
  focusBox(at) {
    const t = this.track;
    return this.tracking && at - t.clearAt <= this.o.clearMs * 2 ? t.box : null;
  }

  /** Time since the last match (or the seed) that counts as missing the person: our own settle pauses excluded. */
  _gap(at) {
    const t = this.track;
    return at - Math.max(t.lastMatchAt, t.startedAt) - t.blindMs;
  }

  /** A move failed or the camera moved by an unknown amount: re-acquire before trusting the track again. */
  widen() {
    this.history = [];
    if (this.track) this.track.wide = true;
  }

  predict(at) {
    const t = this.track;
    const dt = clamp((at - t.lastMatchAt) / 1000, 0, 1.5);
    const [x, y, w, h] = t.box;
    return [x + t.vx * dt, y + t.vy * dt, w, h];
  }

  /**
   * Every detection with its distance (frame heights), size change and colour similarity to the track. All of them
   * count as rivals; only those with ok=true (score >= minScore) may be picked.
   */
  _measure(dets, at) {
    const t = this.track;
    const p = this.predict(at);
    const pcx = p[0] + p[2] / 2;
    const pcy = p[1] + p[3] / 2;
    const out = [];
    dets.forEach((d, i) => {
      const ok = d.score >= this.o.minScore;
      const dist = Math.hypot((d.box[0] + d.box[2] / 2 - pcx) * this.o.aspect, d.box[1] + d.box[3] / 2 - pcy);
      const sizeLog = Math.abs(Math.log(d.box[3] / p[3]));
      const sim = t.model ? sigSimilarity(t.model, d.sig) : null;
      out.push({ i, d, ok, dist, sizeLog, sim });
    });
    return out;
  }

  _track(all, at) {
    const t = this.track;
    const dt = clamp((at - t.lastMatchAt) / 1000, 0, 1.5);
    const gate = Math.min(this.o.maxGate, this.o.baseGate + t.box[3] / 2 + this.o.speedGate * dt);
    const cost = (c) => c.dist / gate + 0.5 * c.sizeLog + (c.sim === null ? 0 : (1 - c.sim) * this.o.sigWeight);
    const plausible = (c) => c.sizeLog <= this.o.maxSizeLogRatio && (c.sim === null || c.sim >= this.o.sigMinSim);
    const cands = all.filter((c) => c.ok && c.dist <= gate && plausible(c)).map((c) => ({ ...c, cost: cost(c) }))
      .sort((a, b) => a.cost - b.cost);
    if (cands.length === 0) return { pick: null, reason: 'no-candidate' };
    const best = cands[0];
    // A rival just outside the gate still makes the call unsafe (the target may be the one that moved further)
    const second = all.filter((c) => c.i !== best.i && c.dist <= gate * 1.5 && c.sizeLog <= this.o.maxSizeLogRatio)
      .map((c) => ({ ...c, cost: cost(c) }))
      .sort((a, b) => a.cost - b.cost)[0];
    if (second && second.cost - best.cost < this.o.ambiguityMargin) {
      const decisive = best.sim !== null && second.sim !== null && best.sim - second.sim >= this.o.sigDecisive;
      if (!decisive) return { pick: null, reason: 'ambiguous' };
    }
    return { pick: best, reason: null };
  }

  _reacquire(all, at, peopleSeen) {
    const t = this.track;
    const dt = clamp((at - t.lastMatchAt) / 1000, 0, 1.5);
    const reach = this.o.baseGate + t.box[3] / 2 + this.o.speedGate * dt;
    const gate = Math.min(this.o.reacquireGate, reach);
    const inGate = all.filter((c) => c.ok && c.dist <= gate && c.sizeLog <= this.o.maxSizeLogRatio)
      .sort((a, b) => a.dist - b.dist);
    if (inGate.length === 0) return { pick: null, reason: 'no-candidate' };
    if (t.model) {
      // Frigate sees someone this detector misses: that may be the target, so colour alone cannot decide
      if (peopleSeen > all.length) return { pick: null, reason: 'ambiguous' };
      // Colour decides, against everyone in view (weak detections included): clearly the most similar, and similar
      const best = inGate.filter((c) => c.sim !== null).sort((a, b) => b.sim - a.sim)[0];
      if (best && best.sim >= this.o.reacquireMinSim &&
          all.every((c) => c.i === best.i || (c.sim !== null && best.sim - c.sim >= this.o.sigDecisive))) {
        return { pick: best, reason: null };
      }
      return { pick: null, reason: 'ambiguous' };
    }
    // The only person in view (for Frigate too: if it sees more people, the target may be one this detector misses),
    // of a similar size, within reach and soon after the last match or the seed
    if (all.length === 1 && peopleSeen <= 1 && this._gap(at) <= this.o.lostMs) {
      return { pick: inGate[0], reason: null };
    }
    // A fresh click seed may take the clearly nearest person, if Frigate sees no one this detector misses
    const fresh = at - t.seededAt <= this.o.freshSeedMs && !t.matched && peopleSeen <= all.length;
    if (fresh) {
      const others = all.filter((c) => c.i !== inGate[0].i);
      if (inGate[0].dist <= Math.min(this.o.maxGate, reach) && others.every((c) => c.dist >= 2 * inGate[0].dist + 0.1)) {
        return { pick: inGate[0], reason: null };
      }
    }
    return { pick: null, reason: 'ambiguous' };
  }

  _accept(pick, all, dets, at, full) {
    const t = this.track;
    const d = pick.d;
    if (full) this._noteClear(d, dets, at);
    const dt = (at - t.lastMatchAt) / 1000;
    if (!t.wide && dt > 0.04 && this._gap(at) <= this.o.reacquireMs) {
      const ocx = t.box[0] + t.box[2] / 2;
      const ocy = t.box[1] + t.box[3] / 2;
      const vx = clamp((d.box[0] + d.box[2] / 2 - ocx) / dt, -2, 2);
      const vy = clamp((d.box[1] + d.box[3] / 2 - ocy) / dt, -2, 2);
      t.vx = t.vx * 0.5 + vx * 0.5;
      t.vy = t.vy * 0.5 + vy * 0.5;
    } else {
      t.vx = 0; // velocity across a gap is meaningless: start again
      t.vy = 0;
    }
    t.box = d.box;
    t.score = d.score;
    t.matched = true;
    t.lastMatchAt = at;
    t.blindMs = 0;
    t.wide = false;
    t.unsure = false;
    t.lost = false;
    // Refresh the appearance model only from a clear view: no other person overlapping the target
    const overlapped = dets.some((o, j) => j !== pick.i && iou(o.box, d.box) > 0.05);
    if (d.sig && !overlapped) {
      t.model = blendSig(t.model, d.sig, t.modelN === 0 ? 1 : this.o.modelAlpha);
      t.modelN++;
    }
    return overlapped;
  }

  _step(dets, at, full, peopleSeen = 1) {
    const t = this.track;
    if (!t || t.lost) return { det: null, reason: 'unseeded', index: null };
    if (at <= t.lastMatchAt) return { det: null, reason: 'old', index: null };
    const all = this._measure(dets, at);
    const reacq = !t.matched || t.wide || t.unsure || this._gap(at) > this.o.reacquireMs;
    // A crop-only frame does not show who else is around: it may only extend a track with a recent clear view
    if (!full && (reacq || at - t.clearAt > this.o.clearMs)) return { det: null, reason: 'partial', index: null };
    const { pick, reason } = reacq ? this._reacquire(all, at, peopleSeen) : this._track(all, at);
    if (!pick) {
      // Once unsure who is who, only re-acquisition (colour, alone in view, or Frigate) may pick the target again
      if (reason === 'ambiguous') t.unsure = true;
      // Lost: only a Frigate box aligned on capture time (reconcile) can seed it again
      if (this._gap(at) > this.o.lostMs * 2) t.lost = true;
      return { det: null, reason: t.lost ? 'lost' : reason, index: null };
    }
    const overlapped = this._accept(pick, all, dets, at, full);
    return { det: pick.d, reason: null, index: pick.i, overlapped, sim: pick.sim, reacquired: reacq };
  }

  /**
   * One detector frame (capture time `at`, taken in the current camera pose; full=false: only the crop around the
   * focus was searched; peopleSeen: how many people Frigate currently tracks on this camera). Returns
   * { det, vx, vy, reason } where det is the followed person's detection or null
   * (reason: 'unseeded' | 'lost' | 'ambiguous' | 'no-candidate' | 'partial' | 'old').
   */
  update(frame) {
    const at = frame.at;
    const dets = Array.isArray(frame.dets) ? frame.dets : [];
    const full = frame.full !== false;
    const peopleSeen = Number.isFinite(frame.peopleSeen) ? frame.peopleSeen : 1;
    const r = this._step(dets, at, full, peopleSeen);
    if (r.det) this.counts.matched++;
    else if (r.reason === 'ambiguous') this.counts.ambiguous++;
    else this.counts.none++;
    this.history.push({ at, dets, full, peopleSeen, matched: r.index, sx: this.sx, sy: this.sy, bl: this.bl });
    const cutoff = at - this.o.historyMs;
    while (this.history.length > 0 && this.history[0].at < cutoff) this.history.shift();
    return { ...r, vx: this.track?.vx ?? 0, vy: this.track?.vy ?? 0 };
  }

  /** Mark the track 'clear' at capture time `at` if no other detection is within rivalRadius of `det`. */
  _noteClear(det, dets, at) {
    const cx = det.box[0] + det.box[2] / 2;
    const cy = det.box[1] + det.box[3] / 2;
    if (dets.every((o) => o === det || Math.hypot((o.box[0] + o.box[2] / 2 - cx) * this.o.aspect,
      o.box[1] + o.box[3] / 2 - cy) > this.o.rivalRadius)) {
      this.track.clearAt = at;
    }
  }

  /**
   * A Frigate box for the followed object, from a frame captured at `frigateAt`: find the full-frame detector frame and
   * detection it describes (same capture time, so the same camera pose). Refuses when any frame in the alignment
   * window has a second person on that box, or when the window's frames disagree about whether it is the tracked
   * person. Seeds a track that has never been confirmed (or is lost), confirms a matching one, and only after
   * `conflictsToCorrect` disagreements with no confirmation in between switches to Frigate's person. If this detector sees no one on
   * Frigate's box while its track is somewhere else entirely, that also counts as a disagreement, and at the limit the
   * track is dropped (lost: fast steering stops until Frigate's box can seed it). A new track is replayed through the
   * newer frames, with each camera move and settle in between, to reach the present.
   * Returns 'seeded' | 'confirmed' | 'corrected' | 'conflict' | 'dropped' | 'none'.
   */
  reconcile(frigateBox, frigateAt) {
    const fb = validBox(frigateBox);
    if (!fb || !Number.isFinite(frigateAt) || this.history.length === 0) return 'none';
    let best = null;
    const tracked = new Set();
    let windowFrames = 0;
    let trackElsewhere = 0; // full frames where our matched det is nowhere near Frigate's box
    for (let k = 0; k < this.history.length; k++) {
      const h = this.history[k];
      if (!h.full || h.at < frigateAt - this.o.alignBeforeMs || h.at > frigateAt + this.o.alignAfterMs) continue;
      windowFrames++;
      const ious = h.dets.map((d) => iou(d.box, fb));
      if (h.matched !== null && ious[h.matched] < 0.1) trackElsewhere++;
      let bi = -1;
      for (let i = 0; i < ious.length; i++) if (bi < 0 || ious[i] > ious[bi]) bi = i;
      if (bi < 0 || ious[bi] < this.o.alignMinIou) continue;
      const second = Math.max(0, ...ious.filter((_, i) => i !== bi));
      if (second >= 0.3) return 'none'; // two people on Frigate's box: no safe answer
      if (h.matched !== null) tracked.add(h.matched === bi);
      if (h.dets[bi].score >= this.o.minScore && (!best || ious[bi] > best.iou)) best = { k, i: bi, iou: ious[bi] };
    }
    const t = this.track;
    const confirmedTrack = this.seeded && t.matched;
    if (!best) {
      // Frigate sees the target where this detector sees no one, and our track is elsewhere in every aligned frame
      if (confirmedTrack && windowFrames > 0 && trackElsewhere === windowFrames) {
        this.conflicts++;
        if (this.conflicts < this.o.conflictsToCorrect) return 'conflict';
        t.lost = true;
        this.conflicts = 0;
        this.counts.corrections++;
        return 'dropped';
      }
      return 'none';
    }
    if (tracked.size > 1) return 'none';
    if (confirmedTrack && tracked.has(true)) {
      this.conflicts = 0;
      this.counts.confirmations++;
      return 'confirmed';
    }
    let outcome = 'seeded';
    if (confirmedTrack) {
      this.conflicts++;
      if (this.conflicts < this.o.conflictsToCorrect) return 'conflict';
      outcome = 'corrected';
      this.counts.corrections++;
    }
    // (Re)seed on that detection; the appearance model restarts from Frigate's person
    const h = this.history[best.k];
    const det = h.dets[best.i];
    this._newTrack(det.box, h.at, { wide: false, sig: det.sig, score: det.score, matched: true });
    this._noteClear(det, h.dets, h.at);
    h.matched = best.i;
    let prev = h;
    for (let k = best.k + 1; k < this.history.length; k++) {
      const hk = this.history[k];
      this._shiftTrack(hk.sx - prev.sx, hk.sy - prev.sy, hk.bl - prev.bl);
      hk.matched = this._step(hk.dets, hk.at, hk.full, hk.peopleSeen).index;
      prev = hk;
    }
    this._shiftTrack(this.sx - prev.sx, this.sy - prev.sy, this.bl - prev.bl);
    return outcome;
  }

  _shiftTrack(dx, dy, blindMs = 0) {
    if (!this.track) return;
    this.track.blindMs += blindMs;
    if (dx === 0 && dy === 0) return;
    const [x, y, w, h] = this.track.box;
    this.track.box = [x + dx, y + dy, w, h];
  }

  /** Current target box (capture time of the last match, current camera pose) or null. */
  current() {
    if (!this.seeded) return null;
    const t = this.track;
    return { box: t.box, at: t.lastMatchAt, vx: t.vx, vy: t.vy, score: t.score ?? 0.5 };
  }
}
