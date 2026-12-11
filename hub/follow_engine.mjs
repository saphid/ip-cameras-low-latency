/**
 * Cross-Camera Person Follow Engine — isomorphic (browser + Node), zero dependencies.
 *
 * Follows one person across several cameras and decides which camera the UI should show.
 * It never needs an on-camera TPU/NPU:
 *
 *  - Detections: any source that yields normalized person boxes `{ id, label, sub_label, score, box:[x,y,w,h] }`.
 *    In this repo that is each viewer's Frigate tracker (host CPU/OpenVINO/Coral — whatever Frigate runs on),
 *    already streamed to every hub tile over the raw WebSocket.
 *  - Continuous tracking between sparse detections: `MeanShiftTracker`, a background-weighted color-histogram
 *    mean-shift tracker that runs on the already-decoded WebCodecs frames (~10 Hz on a 256 px downscale).
 *  - Re-identification across cameras: Frigate face sub-labels when present, plus a two-part (torso / legs)
 *    HSV color signature compared with the Bhattacharyya coefficient, plus timing / exit-edge / camera-link priors.
 *
 * `CrossCameraFollower` is a pure state machine: feed it detections, appearance signatures and visual-tracker
 * results, call `tick(now)`, and act on the returned events (`lock`, `switch`, `search`, `reacquire`, `lost`, `stop`).
 */

// ==================== COLOR SIGNATURES ====================

const HUE_BINS = 12;
const SAT_BINS = 3;
const GRAY_BINS = 4;
const SAT_MIN = 0.22;
const VAL_MIN = 0.16;
export const PART_BINS = HUE_BINS * SAT_BINS + GRAY_BINS; // 40
export const SIGNATURE_LENGTH = PART_BINS * 2; // torso + legs

/** Map one RGB pixel to a hue/saturation bin, or a brightness bin for achromatic pixels. */
export function colorBin(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const v = max / 255;
  const delta = max - min;
  const s = max === 0 ? 0 : delta / max;
  if (s < SAT_MIN || v < VAL_MIN) {
    return HUE_BINS * SAT_BINS + Math.min(GRAY_BINS - 1, Math.floor(v * GRAY_BINS));
  }
  let h;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h = (h * 60 + 360) % 360;
  const hi = Math.min(HUE_BINS - 1, Math.floor(h / (360 / HUE_BINS)));
  const si = Math.min(SAT_BINS - 1, Math.floor(((s - SAT_MIN) / (1 - SAT_MIN)) * SAT_BINS));
  return hi * SAT_BINS + si;
}

// 15-bit RGB lookup table (5 bits per channel) so per-pixel binning is a single array read.
const BIN_LUT = new Uint8Array(32768);
for (let i = 0; i < 32768; i++) {
  BIN_LUT[i] = colorBin((((i >> 10) & 31) << 3) | 4, (((i >> 5) & 31) << 3) | 4, ((i & 31) << 3) | 4);
}

function lutBin(data, idx) {
  return BIN_LUT[((data[idx] >> 3) << 10) | ((data[idx + 1] >> 3) << 5) | (data[idx + 2] >> 3)];
}

/** Clamp a normalized [x, y, w, h] box into the unit square. Returns null when degenerate. */
export function clampBox(box) {
  if (!Array.isArray(box) || box.length < 4) return null;
  const nums = box.slice(0, 4).map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  let [x, y, w, h] = nums;
  const x2 = Math.min(1, x + w);
  const y2 = Math.min(1, y + h);
  x = Math.max(0, x);
  y = Math.max(0, y);
  w = x2 - x;
  h = y2 - y;
  if (w <= 0.002 || h <= 0.002) return null;
  return [x, y, w, h];
}

export function boxCenter(box) {
  return [box[0] + box[2] / 2, box[1] + box[3] / 2];
}

export function boxIou(a, b) {
  if (!a || !b) return 0;
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

/** Which frame edge (if any) the box touches within `margin`. */
export function edgeOf(box, margin = 0.035) {
  if (!box) return null;
  const [x, y, w, h] = box;
  if (x <= margin) return 'left';
  if (x + w >= 1 - margin) return 'right';
  if (y <= margin * 0.5) return 'top';
  if (y + h >= 1 - margin * 0.5) return 'bottom';
  return null;
}

/**
 * Compute a two-part (torso / legs) color signature for a normalized box inside an RGBA frame.
 * `frame` = { data: Uint8ClampedArray|Uint8Array RGBA, width, height }.
 * Returns Float32Array(SIGNATURE_LENGTH) (each half sums to 1) or null when the crop is too small.
 */
export function computeSignature(frame, box, { insetX = 0.2, insetY = 0.06, minPixels = 24 } = {}) {
  const b = clampBox(box);
  if (!b || !frame || !frame.data || !frame.width || !frame.height) return null;
  const { data, width, height } = frame;
  const x0 = Math.max(0, Math.floor((b[0] + b[2] * insetX) * width));
  const x1 = Math.min(width, Math.ceil((b[0] + b[2] * (1 - insetX)) * width));
  const y0 = Math.max(0, Math.floor((b[1] + b[3] * insetY) * height));
  const y1 = Math.min(height, Math.ceil((b[1] + b[3] * (1 - insetY)) * height));
  if (x1 - x0 < 2 || y1 - y0 < 4) return null;
  const mid = Math.floor((y0 + y1) / 2);
  const sig = new Float32Array(SIGNATURE_LENGTH);
  let upper = 0;
  let lower = 0;
  for (let y = y0; y < y1; y++) {
    const off = y < mid ? 0 : PART_BINS;
    let idx = (y * width + x0) * 4;
    for (let x = x0; x < x1; x++, idx += 4) {
      sig[off + lutBin(data, idx)] += 1;
    }
    if (y < mid) upper += x1 - x0;
    else lower += x1 - x0;
  }
  if (upper + lower < minPixels || upper === 0 || lower === 0) return null;
  for (let i = 0; i < PART_BINS; i++) {
    sig[i] /= upper;
    sig[PART_BINS + i] /= lower;
  }
  return sig;
}

/** Bhattacharyya coefficient averaged over torso and legs: 1 = identical colors, 0 = disjoint. */
export function signatureSimilarity(a, b) {
  if (!a || !b || a.length !== SIGNATURE_LENGTH || b.length !== SIGNATURE_LENGTH) return null;
  let up = 0;
  let lo = 0;
  for (let i = 0; i < PART_BINS; i++) {
    up += Math.sqrt(a[i] * b[i]);
    lo += Math.sqrt(a[PART_BINS + i] * b[PART_BINS + i]);
  }
  return Math.max(0, Math.min(1, (up + lo) / 2));
}

/** Exponential moving average of signatures (appearance model refresh). */
export function blendSignature(model, sig, alpha = 0.25) {
  if (!sig) return model || null;
  if (!model) return Float32Array.from(sig);
  const out = new Float32Array(SIGNATURE_LENGTH);
  for (let i = 0; i < SIGNATURE_LENGTH; i++) out[i] = model[i] * (1 - alpha) + sig[i] * alpha;
  return out;
}

// ==================== VISUAL TRACKER (NO TPU / NO DETECTOR NEEDED PER FRAME) ====================

const MIN_CONTRAST = 0.12;

/**
 * Background-weighted color-histogram mean-shift tracker.
 * Seed it with a detection box; it then follows the person frame-to-frame from pixels alone.
 * Confidence = in-window target-color mass relative to the mass at (re)seed time.
 */
export class MeanShiftTracker {
  constructor({ maxIterations = 10, ringScale = 1.8 } = {}) {
    this.maxIterations = maxIterations;
    this.ringScale = ringScale;
    this.weights = null; // Float32Array(PART_BINS): P(target | color bin)
    this.box = null; // normalized
    this.baseMass = 0; // mean target-likelihood inside the box at seed time
    this.bgMass = 0; // same over the surrounding background ring
    this.confidence = 0;
    this.vel = [0, 0]; // normalized displacement per update
  }

  get ready() {
    return Boolean(this.weights && this.box && this.baseMass > this.bgMass);
  }

  reset() {
    this.weights = null;
    this.box = null;
    this.baseMass = 0;
    this.bgMass = 0;
    this.confidence = 0;
    this.vel = [0, 0];
  }

  _hist(frame, px0, py0, px1, py1, excl = null) {
    const { data, width } = frame;
    const hist = new Float32Array(PART_BINS);
    let n = 0;
    for (let y = py0; y < py1; y++) {
      let idx = (y * width + px0) * 4;
      for (let x = px0; x < px1; x++, idx += 4) {
        if (excl && x >= excl[0] && x < excl[2] && y >= excl[1] && y < excl[3]) continue;
        hist[lutBin(data, idx)] += 1;
        n++;
      }
    }
    if (n > 0) for (let i = 0; i < PART_BINS; i++) hist[i] /= n;
    return hist;
  }

  _px(frame, box) {
    const { width, height } = frame;
    return [
      Math.max(0, Math.floor(box[0] * width)),
      Math.max(0, Math.floor(box[1] * height)),
      Math.min(width, Math.ceil((box[0] + box[2]) * width)),
      Math.min(height, Math.ceil((box[1] + box[3]) * height)),
    ];
  }

  /** (Re)build the color model from `box` and its surrounding ring. Returns false if the box is unusable. */
  init(frame, box) {
    const b = clampBox(box);
    if (!b || !frame?.data || !frame.width || !frame.height) {
      this.reset();
      return false;
    }
    // Inner target region (trim edges that are mostly background)
    const inner = [b[0] + b[2] * 0.15, b[1] + b[3] * 0.05, b[2] * 0.7, b[3] * 0.9];
    const [ix0, iy0, ix1, iy1] = this._px(frame, inner);
    if (ix1 - ix0 < 2 || iy1 - iy0 < 3) {
      this.reset();
      return false;
    }
    const target = this._hist(frame, ix0, iy0, ix1, iy1);
    const cx = b[0] + b[2] / 2;
    const cy = b[1] + b[3] / 2;
    const rw = b[2] * this.ringScale;
    const rh = b[3] * Math.min(1.5, this.ringScale);
    const ring = this._px(frame, [cx - rw / 2, cy - rh / 2, rw, rh]);
    const boxPx = this._px(frame, b);
    const bg = this._hist(frame, ring[0], ring[1], ring[2], ring[3], boxPx);
    const weights = new Float32Array(PART_BINS);
    for (let i = 0; i < PART_BINS; i++) {
      weights[i] = target[i] / (target[i] + bg[i] + 1e-3);
    }
    this.weights = weights;
    this.box = b;
    this.baseMass = this._massAt(frame, b);
    this.bgMass = this._massAt(frame, [cx - rw / 2, cy - rh / 2, rw, rh], boxPx);
    // A person whose colors don't stand out from their surroundings can't be tracked from pixels;
    // refuse rather than report a confident lock on background.
    if (this.baseMass - this.bgMass < MIN_CONTRAST) {
      this.reset();
      return false;
    }
    this.confidence = 1;
    this.vel = [0, 0];
    return true;
  }

  _massAt(frame, box, excl = null) {
    const { data, width } = frame;
    const [x0, y0, x1, y1] = this._px(frame, box);
    let sum = 0;
    let n = 0;
    for (let y = y0; y < y1; y++) {
      let idx = (y * width + x0) * 4;
      for (let x = x0; x < x1; x++, idx += 4) {
        if (excl && x >= excl[0] && x < excl[2] && y >= excl[1] && y < excl[3]) continue;
        sum += this.weights[lutBin(data, idx)];
        n++;
      }
    }
    return n > 0 ? sum / n : 0;
  }

  /** Move the box to the local color-mass maximum in `frame`. */
  update(frame) {
    if (!this.ready || !frame?.data) return null;
    const { data, width, height } = frame;
    const hw = (this.box[2] * width) / 2;
    const hh = (this.box[3] * height) / 2;
    const startCx = (this.box[0] + this.box[2] / 2) * width;
    const startCy = (this.box[1] + this.box[3] / 2) * height;
    // Constant-velocity prediction + a wide first iteration so a running person (more than a box-width per update)
    // stays inside the basin of attraction. Background-weighted colors keep the wide window from drifting.
    let cx = Math.max(0, Math.min(width, startCx + this.vel[0] * width));
    let cy = Math.max(0, Math.min(height, startCy + this.vel[1] * height));
    const weights = this.weights;
    for (let it = 0; it < this.maxIterations; it++) {
      const wx = it === 0 ? hw * 2.6 : hw;
      const wy = it === 0 ? hh * 1.4 : hh;
      const x0 = Math.max(0, Math.floor(cx - wx));
      const x1 = Math.min(width, Math.ceil(cx + wx));
      const y0 = Math.max(0, Math.floor(cy - wy));
      const y1 = Math.min(height, Math.ceil(cy + wy));
      let sw = 0;
      let sx = 0;
      let sy = 0;
      for (let y = y0; y < y1; y++) {
        let idx = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, idx += 4) {
          const w = weights[lutBin(data, idx)];
          if (w <= 0.05) continue;
          sw += w;
          sx += w * x;
          sy += w * y;
        }
      }
      if (sw <= 1e-6) break;
      const nx = sx / sw + 0.5;
      const ny = sy / sw + 0.5;
      const shift = Math.hypot(nx - cx, ny - cy);
      cx = Math.max(0, Math.min(width, nx));
      cy = Math.max(0, Math.min(height, ny));
      if (shift < 0.5 && it > 0) break;
    }
    const nb = [cx / width - this.box[2] / 2, cy / height - this.box[3] / 2, this.box[2], this.box[3]];
    const mass = this._massAt(frame, clampBox(nb) || nb);
    this.confidence = Math.max(0, Math.min(1, (mass - this.bgMass) / (this.baseMass - this.bgMass)));
    if (this.confidence >= 0.4) {
      this.vel = [
        0.6 * ((cx - startCx) / width) + 0.4 * this.vel[0],
        0.6 * ((cy - startCy) / height) + 0.4 * this.vel[1],
      ];
    } else {
      this.vel = [0, 0];
    }
    this.box = nb;
    return { box: nb, confidence: this.confidence };
  }

  /**
   * Coarse re-acquire after a gap longer than mean-shift's basin of attraction (e.g. a camera move): move the box to
   * the best target-likelihood position on a half-box grid within +/-rangeX, +/-rangeY (normalized) of where it is.
   * Nearer positions win close calls, and a position away from the prediction must beat the prediction itself by
   * `margin` (so a similar-looking person nearby does not steal the lock). Returns the confidence at the chosen
   * position (0 if unusable).
   */
  search(frame, rangeX = 0.2, rangeY = 0.08, margin = 0.15) {
    if (!this.ready || !frame?.data || !frame.width || !frame.height) return 0;
    const [bx, by, bw, bh] = this.box;
    const sx = Math.max(bw / 2, 1 / frame.width);
    const sy = Math.max(bh / 4, 1 / frame.height);
    const nx = Math.floor(Math.max(0, rangeX) / sx);
    const ny = Math.floor(Math.max(0, rangeY) / sy);
    const span = this.baseMass - this.bgMass;
    const here = (this._massAt(frame, this.box) - this.bgMass) / span;
    let best = null;
    for (let iy = -ny; iy <= ny; iy++) {
      for (let ix = -nx; ix <= nx; ix++) {
        const cand = [bx + ix * sx, by + iy * sy, bw, bh];
        if (!clampBox(cand)) continue;
        const conf = (this._massAt(frame, cand) - this.bgMass) / span;
        const dist = Math.hypot(nx ? ix / nx : 0, ny ? iy / ny : 0);
        const score = conf - 0.1 * dist;
        if (!best || score > best.score) best = { score, conf, box: cand };
      }
    }
    if (!best) return 0;
    if (best.conf < here + margin) best = { conf: here, box: this.box };
    this.box = best.box;
    this.vel = [0, 0];
    this.confidence = Math.max(0, Math.min(1, best.conf));
    return this.confidence;
  }

  /**
   * Blend in a (possibly slightly stale) detector box. Small disagreements keep the tracker's position but adopt
   * the detector's size; large ones (or a weak tracker) snap to the detection and rebuild the color model.
   */
  correct(frame, detBox) {
    const d = clampBox(detBox);
    if (!d) return false;
    if (!this.ready) return this.init(frame, d);
    const [tcx, tcy] = boxCenter(this.box);
    const [dcx, dcy] = boxCenter(d);
    const far = Math.abs(dcx - tcx) > Math.max(this.box[2], d[2]) * 0.9 || Math.abs(dcy - tcy) > Math.max(this.box[3], d[3]) * 0.6;
    if (far && this.confidence >= 0.6) {
      // Detector boxes can lag the live frame by a second or more. If the detection region no longer contains the
      // person's colors while the tracker is confident, the detection is stale: keep tracking.
      const detConf = (this._massAt(frame, d) - this.bgMass) / (this.baseMass - this.bgMass);
      if (detConf < 0.4) return false;
    }
    if (far || this.confidence < 0.55) return this.init(frame, d);
    const w = this.box[2] * 0.5 + d[2] * 0.5;
    const h = this.box[3] * 0.5 + d[3] * 0.5;
    this.box = [tcx - w / 2, tcy - h / 2, w, h];
    return true;
  }
}

// ==================== CROSS-CAMERA FOLLOW STATE MACHINE ====================

export const FOLLOW_DEFAULTS = Object.freeze({
  missingMs: 1500, // target absent this long -> search other cameras
  exitEdgeMargin: 0.035, // box this close to a frame edge counts as "leaving"
  exitStaleMs: 1200, // detection box frozen at an edge this long -> leaving
  visualFreshMs: 700,
  visualKeepConfidence: 0.45, // tracker confidence that counts as "still seen"
  visualLostConfidence: 0.25,
  visualLostMs: 900, // tracker below lost-confidence this long -> gone
  visualOnlyMs: 6000, // visual tracker alone may keep the lock this long after the detector last listed the target
  entryWindowMs: 6000, // candidates must appear within this window around the target vanishing
  minSwitchIntervalMs: 1500, // anti-flap hysteresis between camera switches
  acceptScore: 0.45,
  ambiguityMargin: 0.15,
  ambiguityWaitMs: 2500,
  rejectSimilarity: 0.42, // appearance this different -> not the same person (when the model is trusted)
  lostAfterMs: 30_000,
  lostMinSimilarity: 0.72, // after "lost", only strong identity evidence may re-lock
  modelAlpha: 0.25,
  modelRefreshMs: 1200,
  objectStaleMs: 6000,
  minFindScore: 0.4,
});

function normScore(s) {
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return n > 1 ? Math.min(1, n / 100) : Math.max(0, n);
}

function sameBox(a, b) {
  if (!a || !b) return false;
  for (let i = 0; i < 4; i++) if (Math.abs(a[i] - b[i]) > 0.002) return false;
  return true;
}

export class CrossCameraFollower {
  /**
   * @param {object} cfg
   * @param {string[]} cfg.cameraIds   cameras that take part in following
   * @param {Array<[string,string]>} [cfg.links]  likely walk-through transitions (bidirectional), e.g. [['back-deck','tapo-c660']]
   * @param {object} [cfg.options]     overrides for FOLLOW_DEFAULTS
   */
  constructor({ cameraIds = [], links = [], options = {} } = {}) {
    this.cameraIds = new Set(cameraIds);
    this.links = new Set();
    for (const pair of links || []) {
      if (Array.isArray(pair) && pair.length === 2) {
        this.links.add(`${pair[0]}>${pair[1]}`);
        this.links.add(`${pair[1]}>${pair[0]}`);
      }
    }
    this.opts = { ...FOLLOW_DEFAULTS, ...options };
    this.cams = new Map(); // camId -> Map(objId -> obj)
    for (const id of this.cameraIds) this.cams.set(id, new Map());
    this.status = 'idle'; // idle | finding | locked | searching | lost
    this.target = null;
    this.preferredCamera = null;
    this.events = [];
    this.switchCount = 0;
    this.lastSwitch = null;
  }

  setCameras(cameraIds) {
    this.cameraIds = new Set(cameraIds);
    for (const id of this.cameraIds) if (!this.cams.has(id)) this.cams.set(id, new Map());
    for (const id of [...this.cams.keys()]) if (!this.cameraIds.has(id)) this.cams.delete(id);
  }

  _emit(ev) {
    this.events.push(ev);
  }

  drainEvents() {
    const out = this.events;
    this.events = [];
    return out;
  }

  /** Full-list detection update for one camera (as broadcast by the per-camera trackers). */
  ingest(camId, objects, now = Date.now()) {
    const map = this.cams.get(camId);
    if (!map) return;
    const seen = new Set();
    for (const raw of Array.isArray(objects) ? objects : []) {
      if (!raw || raw.id == null) continue;
      if ((raw.label || 'person') !== 'person') continue;
      const box = clampBox(raw.box);
      if (!box) continue;
      const id = String(raw.id);
      seen.add(id);
      const prev = map.get(id);
      const sub = Array.isArray(raw.sub_label) ? raw.sub_label[0] : raw.sub_label;
      if (prev) {
        if (!sameBox(prev.box, box)) prev.boxChangedAt = now;
        prev.box = box;
        prev.score = normScore(raw.score);
        prev.subLabel = sub || prev.subLabel || null;
        prev.updatedAt = now;
      } else {
        map.set(id, {
          id,
          cameraId: camId,
          box,
          score: normScore(raw.score),
          subLabel: sub || null,
          firstSeenAt: now,
          updatedAt: now,
          boxChangedAt: now,
          signature: null,
          sigAt: 0,
        });
      }
    }
    for (const id of [...map.keys()]) if (!seen.has(id)) map.delete(id);
  }

  setSignature(camId, objId, signature, now = Date.now()) {
    const obj = this.cams.get(camId)?.get(String(objId));
    if (!obj || !signature) return;
    obj.signature = signature;
    obj.sigAt = now;
  }

  /** Objects that still need (or need a refreshed) appearance signature. */
  objectsNeedingSignature(camId, now = Date.now(), refreshMs = 2000) {
    const map = this.cams.get(camId);
    if (!map) return [];
    return [...map.values()].filter((o) => !o.signature || now - o.sigAt > refreshMs);
  }

  /** Visual-tracker result for the target camera. */
  ingestVisual(camId, result, now = Date.now()) {
    const t = this.target;
    if (!t || camId !== t.cameraId || !result) return;
    const box = Array.isArray(result.box) ? result.box.slice(0, 4).map(Number) : null;
    if (!box || box.some((n) => !Number.isFinite(n))) return;
    const conf = Math.max(0, Math.min(1, Number(result.confidence) || 0));
    if (conf < this.opts.visualLostConfidence) {
      if (!t.visualWeakSince) t.visualWeakSince = now;
    } else {
      t.visualWeakSince = 0;
    }
    t.visual = { box, confidence: conf, at: now };
  }

  getObject(camId, objId) {
    return this.cams.get(camId)?.get(String(objId)) || null;
  }

  listPeople() {
    const out = [];
    for (const [camId, map] of this.cams) {
      for (const o of map.values()) out.push({ cameraId: camId, id: o.id, box: o.box, score: o.score, subLabel: o.subLabel });
    }
    return out;
  }

  /**
   * Start following. With `cameraId` + `objectId` locks that person; otherwise enters "finding" and locks onto the
   * most prominent person (preferring `preferCamera`) as soon as one is visible on any follow camera.
   */
  start({ cameraId = null, objectId = null, preferCamera = null } = {}, now = Date.now()) {
    this.preferredCamera = preferCamera || cameraId || this.preferredCamera;
    this.switchCount = 0;
    this.lastSwitch = null;
    // A new selection is a new person: never inherit the previous target's identity/appearance.
    this.target = null;
    this.status = 'finding';
    if (cameraId && objectId != null) {
      const obj = this.getObject(cameraId, objectId);
      if (obj) {
        this._lock(obj, now, 'selected', null);
        return true;
      }
    }
    this._emit({ type: 'finding' });
    this._evaluate(now);
    return this.status !== 'finding';
  }

  stop() {
    if (this.status === 'idle') return;
    this.status = 'idle';
    this.target = null;
    this._emit({ type: 'stop' });
  }

  _lock(obj, now, reason, fromCam) {
    const prev = this.target;
    this.target = {
      cameraId: obj.cameraId,
      objectId: obj.id,
      subLabel: obj.subLabel || prev?.subLabel || null,
      model: prev?.model ? (obj.signature ? blendSignature(prev.model, obj.signature, 0.3) : prev.model) : obj.signature || null,
      modelAt: obj.signature ? now : prev?.modelAt || 0,
      modelSamples: (prev?.modelSamples || 0) + (obj.signature ? 1 : 0),
      lastBox: obj.box,
      bestBox: obj.box, // freshest position from either the detector or a confident visual track
      bestBoxAt: now,
      lastSeenAt: now,
      lastObjAt: now,
      lastBoxChangeAt: obj.boxChangedAt,
      visual: null,
      visualWeakSince: 0,
      since: prev?.since || now,
      lockedAt: now,
      searchStartedAt: 0,
      exitSide: null,
      lastSwitchAt: prev ? prev.lastSwitchAt : -Infinity,
      confidence: 'high',
    };
    const wasSearching = this.status === 'searching' || this.status === 'lost';
    this.status = 'locked';
    if (fromCam && fromCam !== obj.cameraId) {
      this.target.lastSwitchAt = now;
      this.switchCount++;
      this.lastSwitch = { from: fromCam, to: obj.cameraId, at: now, reason };
      this._emit({ type: 'switch', from: fromCam, to: obj.cameraId, objectId: obj.id, reason });
    } else if (wasSearching) {
      this._emit({ type: 'reacquire', cameraId: obj.cameraId, objectId: obj.id, reason });
    } else {
      this._emit({ type: 'lock', cameraId: obj.cameraId, objectId: obj.id, reason });
    }
  }

  _expire(now) {
    for (const map of this.cams.values()) {
      for (const [id, o] of map) if (now - o.updatedAt > this.opts.objectStaleMs) map.delete(id);
    }
  }

  _findProminent() {
    let best = null;
    let bestScore = -1;
    for (const [camId, map] of this.cams) {
      for (const o of map.values()) {
        if (o.score < this.opts.minFindScore) continue;
        const area = o.box[2] * o.box[3];
        let s = Math.sqrt(area) * (0.5 + o.score);
        if (camId === this.preferredCamera) s *= 1.35;
        if (s > bestScore) {
          bestScore = s;
          best = o;
        }
      }
    }
    return best;
  }

  _refreshModel(t, obj, now) {
    if (!obj.signature || obj.sigAt <= t.modelAt || now - t.modelAt < this.opts.modelRefreshMs) return;
    // Do not learn appearance while the target overlaps another person (colors would mix).
    const map = this.cams.get(t.cameraId);
    for (const o of map.values()) {
      if (o.id !== obj.id && boxIou(o.box, obj.box) > 0.08) return;
    }
    t.model = blendSignature(t.model, obj.signature, this.opts.modelAlpha);
    t.modelAt = obj.sigAt;
    t.modelSamples++;
  }

  _scoreCandidate(t, o, now, singleCandidate) {
    const opts = this.opts;
    const lostMode = this.status === 'lost';
    let score = 0.2 * o.score;
    let identity = false;
    if (t.subLabel && o.subLabel) {
      if (t.subLabel === o.subLabel) {
        score += 3;
        identity = true;
      } else {
        return null; // recognized as somebody else
      }
    }
    const sim = signatureSimilarity(t.model, o.signature);
    if (sim !== null) {
      if (!identity && t.modelSamples >= 1 && sim < opts.rejectSimilarity) return null;
      score += 2 * (sim - 0.5);
      if (sim >= opts.lostMinSimilarity) identity = true;
    }
    if (lostMode && !identity) return null;

    const sameCam = o.cameraId === t.cameraId;
    const appearedAfter = o.firstSeenAt >= t.lastSeenAt - opts.entryWindowMs;
    if (sameCam) {
      const [ax, ay] = boxCenter(t.bestBox);
      const [bx, by] = boxCenter(o.box);
      const d = Math.hypot(ax - bx, ay - by);
      if (d < 0.3 && appearedAfter) score += 0.6 * (1 - d / 0.3);
      else if (!identity) return null; // a different, pre-existing person on the same camera
    } else {
      // Someone already visible on the other camera before our target left is only plausible when the views
      // overlap: accept them on appearance agreement, or when they are the only person anywhere.
      if (!appearedAfter && !identity && !singleCandidate && !(sim !== null && sim >= 0.55)) return null;
      if (appearedAfter) score += 0.35;
      if (this.links.size > 0) score += this.links.has(`${t.cameraId}>${o.cameraId}`) ? 0.3 : -0.1;
      // Entering from an edge right after the target left through an edge is the classic walk-through.
      if (t.exitSide && edgeOf(o.box, opts.exitEdgeMargin * 2)) score += 0.15;
    }
    if (singleCandidate) score += 0.3;
    return { obj: o, score, sim, identity, weak: !identity && !appearedAfter };
  }

  _evaluate(now) {
    if (this.status === 'idle') return;
    if (this.status === 'finding') {
      const best = this._findProminent();
      if (best) this._lock(best, now, 'found', null);
      return;
    }
    const t = this.target;
    if (!t) {
      this.status = 'finding';
      return;
    }
    const opts = this.opts;
    const obj = this.getObject(t.cameraId, t.objectId);
    if (obj) {
      t.lastObjAt = now;
      t.lastBox = obj.box;
      t.subLabel = obj.subLabel || t.subLabel;
      if (obj.boxChangedAt > t.lastBoxChangeAt) t.lastBoxChangeAt = obj.boxChangedAt;
      if (obj.boxChangedAt > t.bestBoxAt) {
        t.bestBox = obj.box;
        t.bestBoxAt = obj.boxChangedAt;
      }
      this._refreshModel(t, obj, now);
    }

    const v = t.visual && now - t.visual.at <= opts.visualFreshMs ? t.visual : null;
    // The visual tracker bridges detector misses (weak CPU detector), but only for a bounded time after the detector
    // last listed the target, so a tracker latched onto background cannot hold the lock forever after the person left.
    const visualStrong = Boolean(v && v.confidence >= opts.visualKeepConfidence && now - t.lastObjAt <= opts.visualOnlyMs);
    const visualLost = Boolean(v && t.visualWeakSince && now - t.visualWeakSince >= opts.visualLostMs);
    if (visualStrong && v.at >= t.bestBoxAt) {
      t.bestBox = v.box;
      t.bestBoxAt = v.at;
    }
    const edge = edgeOf(clampBox(t.bestBox) || t.bestBox, opts.exitEdgeMargin);
    const detectionStale = !obj || now - t.lastBoxChangeAt > opts.exitStaleMs;
    const exiting = Boolean(edge) && (visualLost || (!visualStrong && detectionStale));
    const present = !exiting && (visualStrong || (obj && !visualLost));

    if (present) {
      t.lastSeenAt = now;
      if (this.status !== 'locked') {
        this.status = 'locked';
        t.searchStartedAt = 0;
        t.exitSide = null;
        this._emit({ type: 'reacquire', cameraId: t.cameraId, objectId: t.objectId, reason: 'visible' });
      }
      return;
    }

    if (this.status === 'locked') {
      if (!exiting && now - t.lastSeenAt < opts.missingMs) return;
      this.status = 'searching';
      t.searchStartedAt = now;
      t.exitSide = edge;
      this._emit({ type: 'search', cameraId: t.cameraId, exitSide: edge, reason: exiting ? 'exit' : 'missing' });
    }

    if (this.status === 'searching' && now - t.lastSeenAt > opts.lostAfterMs) {
      this.status = 'lost';
      this._emit({ type: 'lost', cameraId: t.cameraId });
    }

    // Candidate search across every follow camera (other cameras + re-ID on the same camera)
    const pool = [];
    for (const map of this.cams.values()) {
      for (const o of map.values()) {
        if (o.cameraId === t.cameraId && o.id === t.objectId) continue;
        pool.push(o);
      }
    }
    if (pool.length === 0) return;
    const scored = [];
    for (const o of pool) {
      const s = this._scoreCandidate(t, o, now, pool.length === 1);
      if (s) scored.push(s);
    }
    if (scored.length === 0) return;
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    if (best.score < opts.acceptScore) return;
    const ambiguous = scored.length > 1 && best.score - scored[1].score < opts.ambiguityMargin && !best.identity;
    if (ambiguous && now - t.searchStartedAt < opts.ambiguityWaitMs) return;
    const fromCam = t.cameraId;
    if (best.obj.cameraId !== fromCam && now - t.lastSwitchAt < opts.minSwitchIntervalMs) return;
    this._lock(best.obj, now, best.identity ? 'identity' : best.obj.cameraId === fromCam ? 'reacquire' : 'handoff', fromCam);
    if (ambiguous || best.weak) this.target.confidence = 'low';
  }

  /** Advance the state machine; returns events since the previous call. */
  tick(now = Date.now()) {
    this._expire(now);
    this._evaluate(now);
    return this.drainEvents();
  }

  getState() {
    const t = this.target;
    return {
      status: this.status,
      cameraId: t?.cameraId || null,
      objectId: t?.objectId || null,
      subLabel: t?.subLabel || null,
      box: t ? t.bestBox : null,
      visualConfidence: t?.visual ? Math.round(t.visual.confidence * 100) / 100 : null,
      hasAppearance: Boolean(t?.model),
      confidence: t?.confidence || null,
      exitSide: t?.exitSide || null,
      lastSeenAt: t?.lastSeenAt || null,
      since: t?.since || null,
      switchCount: this.switchCount,
      lastSwitch: this.lastSwitch,
    };
  }
}
