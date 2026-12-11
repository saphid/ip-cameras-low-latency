/**
 * Shared walk simulation for C210 follow tests (offline, no network, no camera, deterministic fake clock).
 * Used by test_visual_walk_sim.mjs (browser visual follow) and test_fast_walk_sim.mjs (server fast detector).
 * See test_visual_walk_sim.mjs for the scenario: a person walks across the scene, Frigate reports late 2 fps boxes,
 * and the real FrigatePersonTracker steers a simulated pan/tilt camera.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { FrigatePersonTracker, estimateSettleMs, VISUAL_FOLLOW_DEFAULTS } from '../ptz_tracker.mjs';
import { VisualFollowClient } from '../visual_follow_client.mjs';
import * as engine from '../../../hub/follow_engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_SRC = fs.readFileSync(path.join(__dirname, 'fixtures', 'legacy_visual_follow_f92ea37.js'), 'utf8');

const W = 256;
const H = 144;
const FOV_H = 85;
const FOV_V = 48;

function hash32(n) {
  let x = (n | 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/** World: lawn and sky fixed to azimuth, a table and a shed, and one walker with a red top and blue trousers. */
export function makeWorld({ personAz0, personSpeedDegS, startPan = 0, camo = false, others = [] }) {
  const moves = []; // [{ t0, t1, dPan, dTilt }]
  const basePan = startPan;
  const pose = (t) => {
    let pan = basePan;
    let tilt = 0;
    for (const m of moves) {
      if (t <= m.t0) continue;
      const f = Math.min(1, (t - m.t0) / Math.max(1, m.t1 - m.t0));
      pan += m.dPan * f;
      tilt += m.dTilt * f;
    }
    return { pan, tilt };
  };
  const personAz = (t) => personAz0 + (personSpeedDegS * t) / 1000;
  const personBox = (t) => {
    const { pan, tilt } = pose(t);
    const cx = 0.5 + (personAz(t) - pan) / FOV_H;
    const y = 0.3 + tilt / FOV_V;
    return [cx - 0.035, y, 0.07, 0.42];
  };
  // Fixed clutter: a white table and a brown shed (azimuth range, top/bottom as fractions of the frame at tilt 0)
  const props = [
    { az0: 26, az1: 31, y0: 0.55, y1: 0.7, rgb: [215, 215, 210] },
    { az0: -30, az1: -18, y0: 0.2, y1: 0.6, rgb: [110, 75, 45] },
  ];
  const render = (t) => {
    const { pan, tilt } = pose(t);
    const data = new Uint8ClampedArray(W * H * 4);
    const pb = personBox(t);
    const px0 = Math.floor(pb[0] * W);
    const px1 = Math.ceil((pb[0] + pb[2]) * W);
    const py0 = Math.floor(pb[1] * H);
    const py1 = Math.ceil((pb[1] + pb[3]) * H);
    const yOff = tilt / FOV_V;
    const horizon = Math.round((0.12 + yOff) * H); // the camera looks down at the scene
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const az = pan + (x / W - 0.5) * FOV_H;
        // Mild, world-fixed texture (a lawn is fairly uniform)
        const h = hash32(Math.floor(az * 3) * 7919 + Math.floor(((y / H) - yOff) * 60) * 104729);
        let r;
        let g;
        let b;
        if (y < horizon) {
          r = 135 + (h % 8); g = 170 + ((h >>> 5) % 8); b = 210 + ((h >>> 9) % 8);
        } else {
          r = 62 + (h % 14); g = 118 + ((h >>> 5) % 18); b = 45 + ((h >>> 9) % 12);
        }
        const fy = y / H - yOff;
        for (const p of props) {
          if (az >= p.az0 && az < p.az1 && fy >= p.y0 && fy < p.y1) [r, g, b] = p.rgb;
        }
        if (x >= px0 && x < px1 && y >= py0 && y < py1) {
          const py = (y - py0) / Math.max(1, py1 - py0);
          if (camo) { r = 66; g = 124; b = 50; } // dressed like the lawn: nothing for a colour tracker to lock on
          else if (py < 0.14) { r = 225; g = 185; b = 150; } else if (py < 0.55) { r = 205; g = 35; b = 45; } else { r = 35; g = 45; b = 150; }
        }
        const i = (y * W + x) * 4;
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
      }
    }
    return { data, width: W, height: H };
  };
  // Other people (fast-detector runs only; the rendered frame shows the walker alone): [{ az0, speedDegS, y, h }]
  const otherBoxes = (t) => others.map((o) => {
    const { pan, tilt } = pose(t);
    const cx = 0.5 + (o.az0 + (o.speedDegS * t) / 1000 - pan) / FOV_H;
    const h = o.h ?? 0.42;
    return [cx - h / 12, (o.y ?? 0.3) + tilt / FOV_V, h / 6, h];
  });
  return { moves, pose, personBox, otherBoxes, render };
}

/** Legacy (f92ea37) page controller in a vm sandbox, with the same host hooks the page provides. */
function makeLegacyViewer({ clock, frameInfo, grab, send }) {
  let intervalFn = null;
  const ctx = {
    document: { createElement: () => ({ getContext: () => ({}) }), hidden: false },
    performance: { now: () => clock.now() },
    Date: { now: () => clock.now() },
    WebSocket: { OPEN: 1 },
    setInterval: (fn) => { intervalFn = fn; return 1; },
    clearInterval: () => { intervalFn = null; },
    Math, Number, String, Boolean, JSON, Array, Promise, Object,
    __host: { frameInfo, grab, send },
  };
  vm.createContext(ctx);
  const prelude = `
    let trackerState = { objects: [] };
    let framesPresented = 0;
    let lastPresentedAt = 0;
    let pausedByVisibility = false;
    const controlWs = { readyState: 1, send: (s) => __host.send(JSON.parse(s)) };
    const isWebCodecsMode = () => true;
    const hasStoredFrame = true;
    const frameStore = { width: ${W}, height: ${H} };
    const videoEl = { classList: { contains: () => false } };
  `;
  const epilogue = `
    vfGrab = () => __host.grab();
    globalThis.__setup = (mod) => { visualFollow.mod = mod; visualFollow.tracker = new mod.MeanShiftTracker(); visualFollow.grabCtx = {}; };
    globalThis.__frames = () => { const f = __host.frameInfo(); if (f) { framesPresented = f.seq; lastPresentedAt = Date.now() - f.ageMs; } };
    globalThis.__push = (s) => { __frames(); trackerState = s; visualFollowSync(s); };
    globalThis.__vf = () => visualFollow;
  `;
  vm.runInContext(prelude + LEGACY_SRC + epilogue, ctx);
  ctx.__setup(engine);
  return {
    sync: (state) => ctx.__push(state),
    step: () => { if (intervalFn) { ctx.__frames(); intervalFn(); } },
    debug: () => ({ ready: Boolean(ctx.__vf().tracker?.ready), seedAttempts: ctx.__vf().seedAttempts, seedOk: ctx.__vf().seedOk }),
  };
}

/**
 * One simulated walk. controller: 'legacy' | 'current' | 'none' (no viewer: Frigate-only follow).
 */
export async function simulateWalk({
  controller,
  serverOpts = {},
  frigateLagMs = 1100, // Frigate box delivered this long after the camera captured the frame
  frigateStampMs = 150, // Frigate frame_time = capture + this (its own decode latency)
  viewerLatencyMs = 250, // camera capture -> frame presented in the viewer
  personSpeedDegS = 14, // ~0.16 frame widths per second at 85 deg FOV (the live burst peaked near 0.29)
  startBoxCx = 0.6, // centre of the (lagged) box Frigate reports when follow starts
  followAtMs = frigateLagMs + 400, // follow starts 380 ms after Frigate's first box arrived
  durationMs = 7000,
  seed = 0,
  camo = false,
  // Server-side fast detector (null = none): { ready, fps, arrivalMs (capture -> server), latencyMs (server -> box),
  // startMs (activation -> first result: GOP replay + first inference, measured 130-264 ms live), drop: [fromMs, toMs]
  // with no results, sigs: true = per-person colour signatures, enabled: false = present but switched off,
  // missWalker: [fromMs, toMs] the walker is not detected, walkerScore: the walker's detection score. Like detector.py,
  // with a focus box it searches only a crop around it, plus the full frame every 3rd frame or when the crop is empty }
  fast = null,
  others = [], // extra people for the fast detector: [{ az0, speedDegS, y, h, sig }]
  startArgs = {}, // extra startFollow args (e.g. a click x/y)
}) {
  let t = 0;
  const clock = { now: () => t };
  const events = [];
  const at = (when, fn) => { events.push({ when, fn, seq: events.length }); };
  const logs = [];
  // By default the box Frigate reports when follow starts (captured ~1.1 s earlier) is centred near x=0.6, so the first
  // step is a small Frigate move (6 deg, settle 490 ms) exactly like the live journal; the walker is further right.
  const world = makeWorld({ personAz0: (startBoxCx - 0.5) * FOV_H - (personSpeedDegS * 20) / 1000 + seed, personSpeedDegS, camo, others });

  const ptz = {
    busy: false,
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    moves: [],
    async readTrackSwitches() { return { hwAutoTrack: false, hwSmartTrackPeople: false }; },
    async setHwAutoTrack() { return { ok: true, verified: true, hwAutoTrack: false, hwSmartTrackPeople: false }; },
    move({ xDeg = 0, yDeg = 0 }) {
      const d = clock.now();
      this.busy = true;
      this.moves.push({ t: d, xDeg, yDeg });
      // Motor starts ~60 ms after dispatch and finishes inside the server's settle estimate.
      const settle = estimateSettleMs(xDeg, yDeg);
      world.moves.push({ t0: d + 60, t1: d + 60 + Math.round(settle * 0.7), dPan: xDeg, dTilt: yDeg });
      return new Promise((resolve) => at(d + 80, () => { this.busy = false; resolve({ ok: true, moved: [] }); }));
    },
  };
  const fastCfg = fast ? { ready: true, fps: 12, arrivalMs: 40, latencyMs: 50, startMs: 200, drop: null, sigs: true, enabled: true, ...fast } : null;
  const fastDet = fastCfg ? {
    armed: false,
    active: false,
    focus: null,
    onResult: null,
    activations: 0,
    setArmed(a) { this.armed = a; },
    activeAt: 0,
    n: 0,
    setActive(a, focus) {
      if (a && !this.active) { this.activations++; this.activeAt = clock.now(); }
      this.active = a;
      if (a) this.focus = focus;
    },
    setFocus(b) { this.focus = b; },
    isReady() { return fastCfg.ready; },
    status() { return { state: this.active ? 'active' : 'ready', fps: fastCfg.fps }; },
    stop() {},
  } : null;
  const tracker = new FrigatePersonTracker(ptz, {
    frigateDisabled: true,
    fastDetector: fastDet,
    fastFollow: { enabled: Boolean(fastCfg?.enabled) },
    setTimer: (fn, ms) => at(clock.now() + ms, fn),
    now: clock.now,
    log: (l) => logs.push(`${t} ${l}`),
    visualFollow: { ...VISUAL_FOLLOW_DEFAULTS, enabled: true, leadS: 0.35, ...serverOpts },
  });

  // ---- viewer ----
  const FRAME_MS = 1000 / 15;
  const frameCache = new Map();
  const frameInfo = () => {
    const k = Math.floor((clock.now() - viewerLatencyMs) / FRAME_MS);
    if (k < 0) return null;
    return { seq: k + 1, ageMs: clock.now() - (k * FRAME_MS + viewerLatencyMs) };
  };
  const grab = () => {
    const info = frameInfo();
    if (!info) return null;
    const k = info.seq - 1;
    if (!frameCache.has(k)) {
      frameCache.set(k, world.render(k * FRAME_MS));
      if (frameCache.size > 80) frameCache.delete(frameCache.keys().next().value);
    }
    return frameCache.get(k);
  };
  const send = (msg) => {
    at(clock.now() + 5, () => tracker.ingestVisualBox('viewer', msg));
    return true;
  };
  let viewer = null;
  if (controller === 'current') {
    viewer = new VisualFollowClient({ MeanShiftTracker: engine.MeanShiftTracker, frameInfo, grab, send, now: clock.now });
  } else if (controller === 'legacy') {
    viewer = makeLegacyViewer({ clock, frameInfo, grab, send });
  }
  // Server -> viewer state pushes (forced pushes immediate, others throttled to 80 ms like broadcast())
  let lastPush = -Infinity;
  tracker.broadcast = (force = false) => {
    if (!viewer) return;
    if (!force && clock.now() - lastPush < 80) return;
    lastPush = clock.now();
    const snap = JSON.parse(JSON.stringify(tracker.getState()));
    at(clock.now() + 5, () => viewer.sync(snap));
  };

  // ---- Frigate: 2 fps detections, delivered late, stamped with frame_time ----
  for (let c = 20; c < followAtMs + durationMs; c += 500) {
    at(c + frigateLagMs, () => {
      // Frigate also tracks the other people (ids other0..), so the server knows how many people are in view
      world.otherBoxes(c).forEach((ob, i) => {
        const ocx = ob[0] + ob[2] / 2;
        if (ocx < 0.02 || ocx > 0.98) { tracker.objects.delete(`other${i}`); return; }
        tracker.objects.set(`other${i}`, {
          id: `other${i}`, label: 'person', sub_label: null, score: 0.9, zones: [], box: ob, frameAt: c + frigateStampMs, updatedAt: clock.now(),
        });
      });
      const box = world.personBox(c);
      const cx = box[0] + box[2] / 2;
      if (cx < 0.02 || cx > 0.98) return;
      tracker.objects.set('walker', {
        id: 'walker', label: 'person', sub_label: null, score: 0.9, zones: [], box, frameAt: c + frigateStampMs, updatedAt: clock.now(),
      });
      tracker._noteFrigateLag(c + frigateStampMs, clock.now());
      if (tracker.follow) tracker.follow.lastSeenAt = clock.now();
      if (tracker.follow) tracker._fastReconcile(tracker.objects.get('walker'));
      tracker._stepAutoFollow();
      tracker.broadcast();
    });
  }
  // ---- fast detector: every person in each captured frame, delivered arrivalMs + latencyMs later ----
  if (fastCfg) {
    const sigOf = (torso, legs) => { const a = new Float32Array(80); a[torso] = 1; a[40 + legs] = 1; return a; };
    const walkerSig = sigOf(1, 25); // red top, blue trousers
    for (let c = 0; c < followAtMs + durationMs; c += 1000 / fastCfg.fps) {
      const cap = Math.round(c);
      at(cap + fastCfg.arrivalMs + fastCfg.latencyMs, () => {
        if (!fastDet.active || clock.now() < fastDet.activeAt + fastCfg.startMs) return;
        if (fastCfg.drop && cap >= fastCfg.drop[0] && cap < fastCfg.drop[1]) return;
        const missed = fastCfg.missWalker && cap >= fastCfg.missWalker[0] && cap < fastCfg.missWalker[1];
        const boxes = missed ? [] : [{ box: world.personBox(cap), sig: walkerSig, score: fastCfg.walkerScore ?? 0.85 }];
        world.otherBoxes(cap).forEach((b, i) => boxes.push({ box: b, sig: others[i].sig === 'same' ? walkerSig : sigOf(20 + i, 37), score: 0.85 }));
        const all = boxes
          .filter(({ box }) => box[0] + box[2] / 2 > 0.01 && box[0] + box[2] / 2 < 0.99)
          .map(({ box, sig, score }) => ({ box: [Math.max(0, box[0]), box[1], box[2], box[3]], score, sig: fastCfg.sigs ? sig : null }));
        let dets = all;
        const passes = [];
        if (fastDet.focus) {
          // detector.py focus_crop: square, 2.2 x the person's height, inside the 640x360 frame; people cut by an inner
          // crop edge are dropped
          const [fx, fy, fw, fh] = fastDet.focus;
          const side = Math.min(360, Math.max(fh * 360 * 2.2, fw * 640 * 3, 120));
          const x0 = Math.min(Math.max((fx + fw / 2) * 640 - side / 2, 0), 640 - side);
          const y0 = Math.min(Math.max((fy + fh / 2) * 360 - side / 2, 0), 360 - side);
          dets = all.filter(({ box }) => box[0] * 640 > x0 + 2 && (box[0] + box[2]) * 640 < x0 + side - 2 &&
            box[1] * 360 >= y0 && (box[1] + box[3]) * 360 <= y0 + side + 1);
          passes.push('crop');
        }
        if (!fastDet.focus || fastDet.n % 3 === 0 || dets.length === 0) { dets = all; passes.push('full'); }
        fastDet.n++;
        tracker.ingestFastResult({ frameAt: cap + fastCfg.arrivalMs, dets, passes }, clock.now());
      });
    }
  }
  at(0, () => tracker.broadcast(true)); // a viewer gets the current state as soon as it connects
  at(followAtMs, async () => {
    await tracker.startFollow({ id: 'walker', ...startArgs });
  });

  // ---- run ----
  const samples = [];
  for (t = 0; t <= followAtMs + durationMs; t += 10) {
    events.sort((a, b) => a.when - b.when || a.seq - b.seq);
    while (events.length && events[0].when <= t) {
      const ev = events.shift();
      await ev.fn();
    }
    if (t % 500 === 0 && tracker.follow) tracker._stepAutoFollow(); // the server's 500 ms tick
    if (viewer && t % 100 === 0) viewer.step();
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    if (t >= followAtMs && t % 100 === 0) {
      const b = world.personBox(t);
      samples.push(b[0] + b[2] / 2);
    }
  }
  const v = tracker.visual;
  const firstVisual = logs.find((l) => l.includes('step src=visual'));
  const firstVisualMs = firstVisual ? Number(firstVisual.split(' ')[0]) - followAtMs : null;
  const inFrame = samples.filter((x) => x > 0.05 && x < 0.95).length / samples.length;
  const meanAbsDx = samples.reduce((s, x) => s + Math.abs(x - 0.5), 0) / samples.length;
  const firstFast = logs.find((l) => l.includes('step src=fast'));
  const firstFastMs = firstFast ? Number(firstFast.split(' ')[0]) - followAtMs : null;
  const firstStep = logs.find((l) => l.includes('] step src='));
  const firstStepMs = firstStep ? Number(firstStep.split(' ')[0]) - followAtMs : null;
  return {
    v, logs, firstVisualMs, firstFastMs, firstStepMs, inFrame, meanAbsDx, samples, moves: ptz.moves,
    viewer: viewer?.debug?.() ?? viewer?.debugState?.(), fast: tracker.fast, assoc: tracker.fastAssoc, tracker, world, fastDet,
  };
}
