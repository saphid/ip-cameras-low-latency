/**
 * Viewer-side visual follow controller for the Tapo C210 page (DOM-free, so Node tests drive the same code).
 *
 * While a software follow is active and the server advertises visualFollow.enabled, it tracks the target from the
 * decoded live frames with a mean-shift tracker and reports the box over the control WebSocket. Frigate boxes (~2 fps,
 * often >1 s behind the live frame) only seed and correct the tracker. Each follow move bumps
 * state.visualFollow.motionSeq (an "epoch"): frames are paused until the motor settles, and the tracker box is mapped
 * into the new pose by the commanded angle plus the target's own motion during the pause.
 *
 * Frigate lag: a Frigate box describes the frame Frigate captured `frameAgeMs` ago, not the current frame. For a person
 * walking briskly (~0.3 frame widths per second) that box no longer covers them on the live frame, and by the time a
 * box captured after a move arrives, a walker may already have left the frame. So the controller keeps a short history
 * of downscaled frames - always while visual follow is enabled and the page is visible (idleCaptureMs apart, faster
 * once a person is in view), so even a follow started on the very first Frigate box has its frame - and seeds on the
 * history frame that matches the box's capture time - across the recent moves, if needed - then replays the newer
 * frames to reach the present. Frames never leave the page. Boxes without a known frame time keep the older rule: wait out a post-move window, then seed on the
 * current frame.
 *
 * Host dependencies (all injected):
 *   MeanShiftTracker  tracker class from follow_engine.mjs
 *   frameInfo()       -> { seq, ageMs } for the newest presented frame (ageMs = time since it was presented), or null
 *   grab()            -> { data, width, height } downscaled RGBA copy of the newest full frame (a new buffer), or null
 *   send(msg)         -> boolean; sends one JSON message on the control channel if it is open
 *   isHidden()        -> boolean; page hidden or paused (no capture, no tracking, no reports)
 *   now()             -> monotonic ms (performance.now in the page)
 */

export const VISUAL_CLIENT_DEFAULTS = Object.freeze({
  fovHDeg: 85,
  fovVDeg: 48,
  videoLatencyMs: 250, // camera -> decoded frame, added on top of the server's settle estimate
  motionVisibleMs: 100, // frames presented this long after a move was dispatched may already show it
  frigateLagMs: 1200, // boxes WITHOUT a known frame time this soon after a move may be pre-move
  heartbeatMs: 250, // liveness while paused/not tracking, so the server can hold Frigate re-steps (bounded there)
  historyMs: 3000, // frame history kept for time-aligned seeding
  historyMax: 32,
  idleCaptureMs: 250, // history frame spacing while nobody is in view (every presented frame once someone is)
  alignMs: 250, // search this far either side of the box's capture time for the matching frame
  minSeedContrast: 0.2, // target-vs-surroundings contrast a seed needs (the engine's own floor is 0.12)
  frigateToViewMs: 0, // presentation offset between a Frigate frame_time and the same frame in this viewer (the
  // server's visualFollow.frigateToViewMs overrides it; heartbeats/samples report the measured seedOffsetMs)
  minSeedConfidence: 0.4, // tracker confidence after replaying to the present, to accept a seed
  maxContrastFails: 2, // after this many low-contrast seed attempts in a follow, stop asking the server to wait
  trackingConfidence: 0.4, // below this (or the server's minConfidence, if higher) the viewer reports not tracking
  selfMoveSettleMs: 1500, // after the camera's own auto-track is reported off, frames count as settled this much later
  maxCoast: 0.2, // cap on the motion extrapolated across a move pause (fraction of the frame)
  searchX: 0.2, // after a move, re-acquire within this far of the mapped box (fraction of the frame)
  searchXNoVel: 0.3, // ... wider when the target's velocity is not known yet
  searchY: 0.08,
  maxBoundaries: 6, // moves the frame history may span (each one mapped by its commanded angle)
});

export function wantsVisualFollow(state) {
  const vf = state?.visualFollow;
  const follow = state?.follow;
  return Boolean(vf?.enabled && follow && follow.status !== 'npu-handoff' && follow.id != null);
}

function center(b) {
  return [b[0] + b[2] / 2, b[1] + b[3] / 2];
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** Same disagreement rule as MeanShiftTracker.correct(). */
function farApart(a, b) {
  const [acx, acy] = center(a);
  const [bcx, bcy] = center(b);
  return Math.abs(acx - bcx) > Math.max(a[2], b[2]) * 0.9 || Math.abs(acy - bcy) > Math.max(a[3], b[3]) * 0.6;
}

export class VisualFollowClient {
  constructor({ MeanShiftTracker, frameInfo, grab, send, isHidden = () => false, now, opts = {} }) {
    this.MeanShiftTracker = MeanShiftTracker;
    this.frameInfo = frameInfo;
    this.grab = grab;
    this.send = send;
    this.isHidden = isHidden;
    this.now = typeof now === 'function' ? now : () => performance.now();
    this.opts = Object.freeze({ ...VISUAL_CLIENT_DEFAULTS, ...opts });
    this.tracker = new MeanShiftTracker();
    this.trackEpoch = null; // epoch (pose) the tracker box is expressed in
    this.lastTrackT = 0; // presentation time of the frame the tracker box was last measured on
    this.state = null;
    this.stateAt = 0;
    this.enabled = false; // visual follow is on (server): keep a frame history for a future follow
    this.armed = false; // ... and a person or dog is in view: keep it at full rate
    this.active = false;
    this.targetId = null;
    this.generationKey = '';
    this.motionSeq = null;
    this.pauseUntil = 0; // presentation time from which frames show the settled camera (current epoch)
    this.frigateIgnoreUntil = 0;
    this.boundaries = []; // [{ prevEpoch, epoch, shift:[dx,dy], visibleAt, settledAt }] recent moves, oldest first
    this.lastFrameSeq = -1;
    this.lastCaptureAt = -Infinity;
    this.history = []; // [{ t, frame, epoch, stable, trackBox }] oldest first
    this.usedDetKey = ''; // detection box already handled
    this.taintedDetKey = ''; // unknown-time box seen inside the post-move window (may predate the move)
    this.seedAttempts = 0;
    this.seedOk = 0;
    this.alignedSeeds = 0;
    this.crossMoveSeeds = 0;
    this.reseeds = 0;
    this.seedFail = null;
    this.seedOffsetMs = null; // last aligned seed: chosen frame time - box capture time (calibrates frigateToViewMs)
    this.contrastFails = 0; // consecutive low-contrast seed failures in this follow
    this.prevCenter = null;
    this.prevAt = 0;
    this.vel = [0, 0]; // normalized frame units per second, in the tracker's current pose
    this.sent = 0;
    this.heartbeats = 0;
    this.lastHeartbeatAt = -Infinity;
    this.lastConfidence = null;
    this.lastBox = null;
  }

  get ready() {
    return Boolean(this.tracker?.ready);
  }

  /** The host should call step() every ~100 ms while this is true. */
  get running() {
    return this.active || this.enabled;
  }

  _resetTracker() {
    this.tracker.reset();
    this.trackEpoch = null;
    this.lastTrackT = 0;
    this.prevCenter = null;
    this.vel = [0, 0];
    this.lastConfidence = null;
    this.lastBox = null;
    for (const e of this.history) e.trackBox = null;
  }

  stop() {
    this.active = false;
    this.targetId = null;
    this.generationKey = '';
    // Keep pauseUntil: the last follow move may still be settling, and frames captured until then are not stable
    this.boundaries = [];
    this.usedDetKey = '';
    this.taintedDetKey = '';
    this.history = this.history.filter((e) => e.epoch === this.motionSeq && e.stable && e.t >= this.pauseUntil);
    this._resetTracker();
  }

  _selfMoving() {
    return this.state?.hwAutoTrack === true || this.state?.hwSmartTrackPeople === true;
  }

  _frigateToViewMs() {
    const v = Number(this.state?.visualFollow?.frigateToViewMs);
    return Number.isFinite(v) ? v : this.opts.frigateToViewMs;
  }

  /** Epochs whose frames can be mapped into the current pose through the recorded moves. */
  _reachableEpochs() {
    const set = new Set([this.motionSeq]);
    for (let i = this.boundaries.length - 1; i >= 0; i--) {
      const b = this.boundaries[i];
      if (!set.has(b.epoch)) break;
      set.add(b.prevEpoch);
    }
    return set;
  }

  /** Called on every tracker state push. */
  sync(state) {
    const now = this.now();
    const vf = state?.visualFollow;
    this.enabled = Boolean(vf?.enabled);
    if (state?.hwAutoTrack === true || state?.hwSmartTrackPeople === true) {
      // The camera may be turning by itself: no frame can be tied to a known pose
      this.history = [];
      this.pauseUntil = Math.max(this.pauseUntil, now + this.opts.selfMoveSettleMs);
    }
    if (!wantsVisualFollow(state)) {
      if (this.active) this.stop();
      this.state = state;
      this.stateAt = now;
      this.armed = this.enabled && (state?.objects || []).some((o) => o.label === 'person' || o.label === 'dog');
      if (!this.enabled) this.history = [];
      if (Number.isInteger(vf?.motionSeq) && vf.motionSeq !== this.motionSeq) {
        // A move made while no follow ran (manual, aim, preset): older frames show another pose
        this.motionSeq = vf.motionSeq;
        this.history = [];
        this.pauseUntil = Math.max(this.pauseUntil,
          now + Math.max(0, (Number(vf.settleMs) || 0) - (Number(vf.motionAgeMs) || 0)) + this.opts.videoLatencyMs);
      }
      return;
    }
    const follow = state.follow;
    this.state = state;
    this.stateAt = now;
    const targetId = String(follow.id);
    const genKey = `${targetId}|${follow.startedAt || ''}`;
    // Windows for the latest follow move, anchored to THIS push: the server-reported move age is only valid at the
    // moment the push arrives (the move may predate it; startFollow's first step happens before the first push).
    const ageKnown = Number.isFinite(vf.motionAgeMs);
    const motionAtLocal = now - Math.max(0, Number(vf.motionAgeMs) || 0);
    const windows = () => {
      const pause = motionAtLocal + Math.max(0, Number(vf.settleMs) || 0) + this.opts.videoLatencyMs;
      return { pause, ignore: pause + this.opts.frigateLagMs };
    };
    if (!this.active) {
      this.active = true;
      // Keep the idle history: the epoch branch below maps it across startFollow's first move (or drops it if the
      // viewer missed an epoch).
      if (!(Number.isInteger(this.motionSeq) && Number.isInteger(vf.motionSeq) && vf.motionSeq >= this.motionSeq)) {
        // No usable history from before the follow: start at the server's epoch
        this.motionSeq = Number.isInteger(vf.motionSeq) ? vf.motionSeq : 0;
        this.history = [];
        this.pauseUntil = 0;
        this.frigateIgnoreUntil = 0;
        if (ageKnown) {
          const w = windows();
          this.pauseUntil = w.pause;
          this.frigateIgnoreUntil = w.ignore;
        }
      }
      this.armed = false;
    }
    if (genKey !== this.generationKey) {
      // New follow session or reacquired Frigate id: re-seed from that object's detection box.
      this.generationKey = genKey;
      this.targetId = targetId;
      this.usedDetKey = '';
      this.taintedDetKey = '';
      this.contrastFails = 0;
      this._resetTracker();
    }
    // Epochs only move forward (an older push, e.g. a late command ack, must not rewind them)
    if (Number.isInteger(vf.motionSeq) && vf.motionSeq > this.motionSeq) {
      const w = windows();
      this.pauseUntil = w.pause;
      this.frigateIgnoreUntil = w.ignore;
      const prevSeq = this.motionSeq;
      // Frames presented once the move could be visible show a moving camera
      const visibleAt = motionAtLocal + this.opts.motionVisibleMs;
      for (const e of this.history) if (e.t >= visibleAt) e.stable = false;
      if (vf.motionSeq === prevSeq + 1 && !vf.motionReset) {
        // Camera pans right -> the scene (and the person) shifts left; tilts up -> shifts down.
        this.boundaries.push({
          prevEpoch: prevSeq,
          epoch: vf.motionSeq,
          shift: [-(Number(vf.motionXDeg) || 0) / this.opts.fovHDeg, (Number(vf.motionYDeg) || 0) / this.opts.fovVDeg],
          visibleAt,
          settledAt: w.pause,
        });
        if (this.boundaries.length > this.opts.maxBoundaries) this.boundaries.shift();
        const reach = this._reachableEpochs();
        this.history = this.history.filter((e) => e.stable && reach.has(e.epoch));
      } else {
        // Missed an epoch (dropped state push) or the move failed: positions across it are unknown; re-seed from a
        // post-move detection.
        this.boundaries = [];
        this.history = [];
        this._resetTracker();
      }
      this.motionSeq = vf.motionSeq;
      this.prevCenter = null;
    } else if (vf.motionSeq === this.motionSeq && ageKnown && this.motionSeq > 0) {
      // The server re-anchors settle at command completion (slow moves): extend, never shorten, the windows
      const w = windows();
      this.pauseUntil = Math.max(this.pauseUntil, w.pause);
      this.frigateIgnoreUntil = Math.max(this.frigateIgnoreUntil, w.ignore);
      const last = this.boundaries.at(-1);
      if (last?.epoch === this.motionSeq) last.settledAt = Math.max(last.settledAt, this.pauseUntil);
    }
    this._useDetection(now);
  }

  /** One Frigate detection: its box, plus its frame time when known (a still person repeats the same box). */
  _detKey(obj) {
    const box = obj.box.map((n) => Number(n).toFixed(3)).join(',');
    return Number.isFinite(obj.frameAt) ? `${box}@${obj.frameAt}` : box;
  }

  _target() {
    const obj = (this.state?.objects || []).find((o) => String(o.id) === this.targetId);
    return obj && Array.isArray(obj.box) && obj.box.length === 4 ? obj : null;
  }

  _fail(reason) {
    this.seedFail = reason;
    if (reason === 'contrast') this.contrastFails++;
    return false;
  }

  /**
   * Bring a tracker box measured in pose `st.epoch` at time `st.t` into pose `epoch` at time `t`: the commanded shift
   * of every move in between plus the target's own motion over the gap (capped), then a local re-acquire on `frame`.
   * Returns false if the poses are not connected or the target is not found.
   */
  _mapBox(tr, st, epoch, t, frame) {
    if (st.epoch === epoch) return true;
    if (!tr.box) return false;
    let sx = 0;
    let sy = 0;
    let cur = st.epoch;
    for (const b of this.boundaries) {
      if (b.prevEpoch !== cur) continue;
      sx += b.shift[0];
      sy += b.shift[1];
      cur = b.epoch;
      if (cur === epoch) break;
    }
    if (cur !== epoch) return false;
    const gap = Math.max(0, (t - st.t) / 1000);
    const m = this.opts.maxCoast;
    const cx = clamp(st.vel[0] * gap, -m, m);
    const cy = clamp(st.vel[1] * gap, -m, m);
    tr.box = [tr.box[0] + sx + cx, tr.box[1] + sy + cy, tr.box[2], tr.box[3]];
    tr.vel = [0, 0];
    st.epoch = epoch;
    st.t = t;
    // The settle pause is longer than mean-shift's reach for a walker: re-acquire around the prediction first
    const rx = st.vel[0] === 0 && st.vel[1] === 0 ? this.opts.searchXNoVel : this.opts.searchX;
    if (frame && tr.search(frame, rx, this.opts.searchY) < this.opts.minSeedConfidence) return false;
    return true;
  }

  /** Seed or correct the tracker from the followed object's Frigate box, if it is new and usable. */
  _useDetection(now) {
    const obj = this._target();
    if (!obj) return;
    const detKey = this._detKey(obj);
    if (detKey === this.usedDetKey) return;
    if (now < this.pauseUntil) return; // camera still moving: decide once it has settled
    const age = Number(obj.frameAgeMs);
    if (obj.frameAgeMs !== null && obj.frameAgeMs !== undefined && Number.isFinite(age) && age >= 0) {
      this._useTimedDetection(obj.box, detKey, this.stateAt - age + this._frigateToViewMs());
      return;
    }
    // Unknown frame time: only trust it once it cannot predate the last move, and use the current frame.
    const vf = this.state?.visualFollow;
    if (vf?.targetBoxFresh !== true) {
      if (now < this.frigateIgnoreUntil) {
        this.taintedDetKey = detKey;
        return;
      }
      if (detKey === this.taintedDetKey) return;
    }
    const frame = this.grab();
    if (!frame) return;
    this.usedDetKey = detKey;
    const wasReady = this.tracker.ready;
    if (wasReady) {
      const st = { epoch: this.trackEpoch, t: this.lastTrackT, vel: this.vel };
      if (!this._mapBox(this.tracker, st, this.motionSeq, now, frame)) this._resetTracker();
    }
    if (!this.tracker.ready) this.seedAttempts++;
    const seeding = !this.tracker.ready;
    const ok = seeding ? this.tracker.init(frame, obj.box) : this.tracker.correct(frame, obj.box);
    if (ok) {
      this.trackEpoch = this.motionSeq;
      this.lastTrackT = now;
      this.prevCenter = null;
      if (seeding) {
        this.seedOk++;
        this.seedFail = null;
      }
    } else if (seeding) {
      this._fail('contrast');
    }
  }

  /** Earliest time a usable frame has or will have (with no usable frames yet: when the current pose settles). */
  _oldestUsableT(frames) {
    return frames.length ? frames[0].t : this.pauseUntil;
  }

  /** Stable frames the tracker can use: the current pose, and earlier ones connected to it by recorded moves. */
  _usableFrames() {
    const reach = this._reachableEpochs();
    return this.history.filter((e) => e.stable && reach.has(e.epoch));
  }

  /** Pose (epoch) a box captured at `boxT` was measured in, or null if the camera was moving then. */
  _epochAt(boxT) {
    let epoch = this.motionSeq;
    for (let i = this.boundaries.length - 1; i >= 0; i--) {
      const b = this.boundaries[i];
      if (b.epoch !== epoch) break;
      if (boxT >= b.settledAt) return epoch;
      if (boxT >= b.visibleAt) return null;
      epoch = b.prevEpoch;
    }
    return epoch;
  }

  /** Box with a known capture time `boxT` (local presentation-time domain). */
  _useTimedDetection(box, detKey, boxT) {
    const boxEpoch = this._epochAt(boxT);
    if (boxEpoch === null) {
      // Captured while the camera was turning: its coordinates match no settled frame
      this.usedDetKey = detKey;
      if (!this.tracker.ready) this._fail('box-in-motion');
      return;
    }
    const frames = this._usableFrames();
    if (boxT < this._oldestUsableT(frames) - this.opts.alignMs) {
      // Older than any usable frame (e.g. captured during or before an earlier move, or before history started)
      this.usedDetKey = detKey;
      if (!this.tracker.ready) this._fail('box-too-old');
      return;
    }
    if (!frames.length || boxT > frames.at(-1).t + this.opts.alignMs) {
      // The matching frame has not been grabbed yet: retry on the next step (do not mark used)
      if (!this.tracker.ready) this._fail('awaiting-frames');
      return;
    }
    this.usedDetKey = detKey;
    if (!this.tracker.ready) {
      this._alignedSeed(frames, box, boxT, boxEpoch);
      return;
    }
    // Correct only on real disagreement at the box's own capture time (same pose); a lagged box is otherwise old news.
    let nearest = null;
    for (const e of frames) {
      if (!e.trackBox || e.epoch !== boxEpoch) continue;
      const d = Math.abs(e.t - boxT);
      if (d <= this.opts.alignMs && (!nearest || d < nearest.d)) nearest = { e, d };
    }
    if (!nearest) return;
    const far = farApart(nearest.e.trackBox, box);
    if (!far && (this.lastConfidence ?? 1) >= 0.55) return;
    this.reseeds++;
    if (!this._alignedSeed(frames, box, boxT, boxEpoch) && (far || (this.lastConfidence ?? 0) < 0.6)) {
      // The detector says the person is elsewhere at that same moment (it decides who the target is; the tracker
      // only fills in the timing), or the tracker is weak: drop the lock and wait for the next box.
      this._resetTracker();
    }
  }

  /**
   * Seed on the usable frame that best matches the box (target/background contrast within +/-alignMs of its capture
   * time), then replay newer frames - across recorded moves if needed - to reach the present. Installs the new
   * tracker only on success.
   */
  _alignedSeed(frames, box, boxT, boxEpoch) {
    this.seedAttempts++;
    const cands = frames.filter((e) => e.epoch === boxEpoch && Math.abs(e.t - boxT) <= this.opts.alignMs);
    if (!cands.length) return this._fail('no-history');
    let best = null;
    for (const c of cands) {
      const tr = new this.MeanShiftTracker();
      if (!tr.init(c.frame, box)) continue;
      const score = tr.baseMass - tr.bgMass;
      if (!best || score > best.score) best = { tr, entry: c, score };
    }
    if (!best || best.score < this.opts.minSeedContrast) return this._fail('contrast');
    const tr = best.tr;
    const st = { epoch: best.entry.epoch, t: best.entry.t, vel: [0, 0] };
    const track = [{ e: best.entry, box: tr.box }];
    let segStart = { t: best.entry.t, c: center(tr.box) }; // velocity is measured within one pose
    let conf = 1;
    for (let i = frames.indexOf(best.entry) + 1; i < frames.length; i++) {
      const e = frames[i];
      if (e.epoch !== st.epoch) {
        if (!this._mapBox(tr, st, e.epoch, e.t, e.frame)) return this._fail('lost-across-move');
        segStart = { t: e.t, c: center(tr.box) };
      }
      const res = tr.update(e.frame);
      if (!res) return this._fail('lost-in-replay');
      conf = res.confidence;
      st.t = e.t;
      track.push({ e, box: res.box });
      const span = (e.t - segStart.t) / 1000;
      if (span >= 0.2) {
        const c = center(res.box);
        st.vel = [(c[0] - segStart.c[0]) / span, (c[1] - segStart.c[1]) / span];
      }
    }
    if (conf < this.opts.minSeedConfidence) return this._fail('lost-in-replay');
    for (const e of this.history) e.trackBox = null;
    for (const p of track) p.e.trackBox = p.box;
    this.tracker = tr;
    this.trackEpoch = st.epoch;
    this.lastTrackT = st.t;
    this.vel = st.vel;
    this.seedOk++;
    this.contrastFails = 0;
    this.seedOffsetMs = Math.round(best.entry.t - boxT);
    this.alignedSeeds++;
    if (best.entry.epoch !== this.motionSeq) this.crossMoveSeeds++;
    this.seedFail = null;
    this.lastConfidence = conf;
    this.lastBox = tr.box;
    this.prevCenter = st.epoch === this.motionSeq ? center(tr.box) : null;
    this.prevAt = st.t;
    return true;
  }

  /**
   * True when the target's latest Frigate box is unused and was captured within the usable frame history (or is newer
   * than it), so a seed can follow as soon as the camera settles. Lets the server hold Frigate re-steps only when
   * that wait can pay off.
   */
  _seedPending() {
    const obj = this._target();
    if (!obj || this.contrastFails >= this.opts.maxContrastFails) return false; // this target cannot be tracked here
    const detKey = this._detKey(obj);
    if (detKey === this.usedDetKey) return false;
    const age = Number(obj.frameAgeMs);
    if (obj.frameAgeMs === null || obj.frameAgeMs === undefined || !Number.isFinite(age) || age < 0) {
      // Unknown frame time: usable on the current frame only once its post-move window has passed
      return this.state?.visualFollow?.targetBoxFresh === true ||
        (detKey !== this.taintedDetKey && this.now() >= this.frigateIgnoreUntil);
    }
    const boxT = this.stateAt - age + this._frigateToViewMs();
    return boxT >= this._oldestUsableT(this._usableFrames()) - this.opts.alignMs;
  }

  /** Same "tracking" threshold as the server uses to steer (it sends minConfidence), so reports agree with samples. */
  _trackingThreshold() {
    const server = Number(this.state?.visualFollow?.minConfidence);
    return Math.max(this.opts.trackingConfidence, Number.isFinite(server) ? server : 0);
  }

  _heartbeat(now) {
    if (now - this.lastHeartbeatAt < this.opts.heartbeatMs || !this.targetId) return;
    const tracking = this.tracker.ready && (this.lastConfidence ?? 1) >= this._trackingThreshold();
    const ok = this.send({
      type: 'visual_box',
      targetId: this.targetId,
      box: null,
      motionSeq: this.motionSeq ?? 0,
      seeded: tracking,
      seedPending: !tracking && this._seedPending(),
      ...this._reportFields(),
    });
    if (ok) {
      this.lastHeartbeatAt = now;
      this.heartbeats++;
    }
  }

  /** Tracker diagnostics sent with heartbeats and samples (the server journals them). */
  _reportFields() {
    return {
      seedTries: this.seedAttempts,
      seedOk: this.seedOk,
      seedFail: this.seedFail || undefined,
      seedOffsetMs: this.seedOffsetMs ?? undefined,
    };
  }

  /** Grab the newest presented frame into the history (once per presented frame). */
  _capture(now) {
    if (!this.active && !this.armed && now - this.lastCaptureAt < this.opts.idleCaptureMs) return null;
    const info = this.frameInfo();
    if (!info || info.seq === this.lastFrameSeq) return null;
    const frame = this.grab();
    if (!frame) return null;
    this.lastFrameSeq = info.seq;
    this.lastCaptureAt = now;
    const t = now - Math.max(0, Number(info.ageMs) || 0); // when this frame was presented, in the now() domain
    // While the camera's own auto-track is on it may turn at any time: such frames are never settled
    const entry = { t, frame, epoch: this.motionSeq, stable: t >= this.pauseUntil && !this._selfMoving(), trackBox: null };
    this.history.push(entry);
    const cutoff = now - this.opts.historyMs;
    while (this.history.length > this.opts.historyMax || (this.history.length && this.history[0].t < cutoff)) {
      this.history.shift();
    }
    return entry;
  }

  /** Called every ~100 ms while running. */
  step() {
    if (!this.running || this.isHidden()) return;
    const now = this.now();
    const entry = this._capture(now);
    if (!this.active) return; // not following: history only
    if (!this._track(entry, now)) this._heartbeat(now);
  }

  /** Track on the new frame and report. Returns true if a box was sent. */
  _track(entry, now) {
    if (now < this.pauseUntil) return false;
    if (!this.tracker.ready) {
      // Not seeded yet: retry with the latest push (its box may have been waiting for its matching frame)
      this._useDetection(now);
      if (!this.tracker.ready) return false;
    }
    if (!entry || !entry.stable || entry.epoch !== this.motionSeq) return false; // only new, settled frames
    if (!entry.trackBox) {
      const st = { epoch: this.trackEpoch, t: this.lastTrackT, vel: this.vel };
      if (!this._mapBox(this.tracker, st, entry.epoch, entry.t, entry.frame)) {
        this._fail('lost-across-move');
        this._resetTracker();
        return false;
      }
      if (this.trackEpoch !== st.epoch) this.prevCenter = null; // velocity restarts in the new pose
      this.trackEpoch = st.epoch;
      const res = this.tracker.update(entry.frame);
      if (!res) return false;
      entry.trackBox = res.box;
      this._updateVelocity(entry.t, res.box, res.confidence);
      this.lastConfidence = res.confidence;
      this.lastBox = res.box;
    }
    this.lastTrackT = entry.t;
    return this._report(entry, entry.trackBox, this.lastConfidence ?? 1, now);
  }

  _updateVelocity(t, box, confidence) {
    const [cx, cy] = center(box);
    if (this.prevCenter && t > this.prevAt) {
      const dt = (t - this.prevAt) / 1000;
      if (dt > 0.02 && dt < 1) {
        const ivx = (cx - this.prevCenter[0]) / dt;
        const ivy = (cy - this.prevCenter[1]) / dt;
        this.vel = [0.5 * ivx + 0.5 * this.vel[0], 0.5 * ivy + 0.5 * this.vel[1]];
      }
    }
    this.prevCenter = confidence >= 0.4 ? [cx, cy] : null;
    this.prevAt = t;
  }

  _report(entry, box, confidence, now) {
    const ok = this.send({
      type: 'visual_box',
      targetId: this.targetId,
      box: box.map((n) => Math.round(n * 10000) / 10000),
      confidence: Math.round(confidence * 1000) / 1000,
      vx: Math.round(this.vel[0] * 1000) / 1000,
      vy: Math.round(this.vel[1] * 1000) / 1000,
      ageMs: Math.max(0, Math.round(now - entry.t)), // age of the frame this box was measured on
      motionSeq: this.motionSeq,
      seeded: confidence >= this._trackingThreshold(),
      ...this._reportFields(),
    });
    if (ok) this.sent++;
    return ok;
  }

  debugState() {
    return {
      active: this.active,
      armed: this.armed,
      ready: this.tracker.ready,
      targetId: this.targetId,
      motionSeq: this.motionSeq,
      paused: this.now() < this.pauseUntil,
      confidence: this.lastConfidence,
      box: this.lastBox,
      vel: this.vel,
      sent: this.sent,
      heartbeats: this.heartbeats,
      seedAttempts: this.seedAttempts,
      seedOk: this.seedOk,
      alignedSeeds: this.alignedSeeds,
      crossMoveSeeds: this.crossMoveSeeds,
      reseeds: this.reseeds,
      seedFail: this.seedFail,
      seedOffsetMs: this.seedOffsetMs,
      historyFrames: this.history.length,
    };
  }
}
