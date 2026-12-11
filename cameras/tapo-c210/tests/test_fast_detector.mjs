/**
 * Fast person detector tests (offline: no camera, no Python, no network; the child process is faked).
 *
 * Covers: the stdin/stdout protocol helpers, target association (two people, a crossing person, detector dropout,
 * re-acquisition and Frigate time-aligned correction), the tracker's steering-source order (fast > visual > Frigate),
 * stale-box fallback, skipping the lagged Frigate first step while the detector is ready, the FAST_DETECTOR off
 * switch, NPU handoff, arming, and the child-process client (lifecycle, GOP replay, backpressure, respawn, env).
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  ASSOC_DEFAULTS,
  FastDetectorClient,
  FastTargetAssociator,
  encodeRecord,
  fastDetectorConfigFromEnv,
  fastDetectorUnavailableReason,
  parseAvcC,
  parseConfigPacket,
  parseDetectorResult,
  videoPacketToAnnexB,
} from '../fast_detector.mjs';
import { FrigatePersonTracker } from '../ptz_tracker.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

const sig = (torso, legs) => {
  const a = new Float32Array(80);
  a[torso] = 1;
  a[40 + legs] = 1;
  return a;
};
const RED = sig(1, 25);
const GREEN = sig(13, 37);
const person = (cx, y = 0.3, h = 0.42, s = null, score = 0.85) => ({ box: [cx - h / 12, y, h / 6, h], score, sig: s });
const cxOf = (d) => d.box[0] + d.box[2] / 2;

// ---------------------------------------------------------------- protocol helpers

await test('protocol: avcC / config packet -> parameter sets; video packet -> Annex-B with SPS/PPS on keyframes', () => {
  const sps = Buffer.from([0x67, 0x64, 0x00, 0x1e, 0xac]);
  const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
  const avcC = Buffer.concat([
    Buffer.from([1, 0x64, 0, 0x1e, 0xff, 0xe1]), Buffer.from([0, sps.length]), sps, Buffer.from([1, 0, pps.length]), pps,
  ]);
  assert.deepEqual(parseAvcC(avcC), { sps: [sps], pps: [pps] });
  assert.equal(parseAvcC(Buffer.from([1, 2, 3])), null);
  const codec = Buffer.from('avc1.64001e');
  const cfg = Buffer.concat([Buffer.from([1, 1, 2, 128, 1, 104, 0, codec.length]), codec, avcC]);
  const params = parseConfigPacket(cfg);
  assert.ok(params && params.sps[0].equals(sps));
  const nal = Buffer.from([0x65, 1, 2, 3]);
  const pkt = Buffer.alloc(18 + 4 + nal.length);
  pkt[0] = 2;
  pkt[1] = 1;
  pkt.writeBigUInt64BE(123n, 2);
  pkt.writeBigUInt64BE(1_700_000_000_123n, 10);
  pkt.writeUInt32BE(nal.length, 18);
  nal.copy(pkt, 22);
  const fr = videoPacketToAnnexB(pkt, params);
  assert.equal(fr.isKey, true);
  assert.equal(fr.atMs, 1_700_000_000_123);
  const sc = Buffer.from([0, 0, 0, 1]);
  assert.ok(fr.annexB.equals(Buffer.concat([sc, sps, sc, pps, sc, nal])));
  assert.equal(videoPacketToAnnexB(pkt, null), null, 'a keyframe without parameter sets cannot be decoded');
  pkt[1] = 0;
  assert.ok(videoPacketToAnnexB(pkt, null).annexB.equals(Buffer.concat([sc, nal])));
});

await test('protocol: stdin record header and detector result validation', () => {
  const rec = encodeRecord(1, 1, 7, 1234.5, Buffer.from('ab'));
  assert.equal(rec.length, 20);
  assert.deepEqual([rec[0], rec[1], rec.readUInt32BE(2), rec.readDoubleBE(6), rec.readUInt32BE(14)], [1, 1, 7, 1234.5, 2]);
  const ok = parseDetectorResult({
    type: 'det', seq: 3, frameAt: 1000, doneAt: 1050, inferMs: 12, passes: ['crop', 'full', 'x'],
    dets: [{ box: [0.1, 0.2, 0.1, 0.4], score: 0.9, sig: Array(80).fill(0.0125) }, { box: [0, 0, 0, 0], score: 0.9 }, { box: [0.1, 0.1, 0.1, 0.1], score: 2 }],
  });
  assert.equal(ok.dets.length, 1, 'degenerate box and out-of-range score dropped');
  assert.equal(ok.dets[0].sig.length, 80);
  assert.deepEqual(ok.passes, ['crop', 'full']);
  assert.equal(parseDetectorResult({ type: 'det', frameAt: 'x', dets: [] }), null);
  assert.equal(parseDetectorResult({ type: 'det', frameAt: 5, dets: Array(30).fill({}) }), null);
  assert.equal(parseDetectorResult({ type: 'det', frameAt: 5, dets: [{ box: [0.1, 0.1, 0.1, 0.1], score: 0.5, sig: [1, 2] }] }).dets[0].sig, null);
});

await test('config: FAST_DETECTOR=1 switch, defaults and missing files', () => {
  const off = fastDetectorConfigFromEnv({}, '/srv/v');
  assert.equal(off.enabled, false);
  assert.equal(fastDetectorUnavailableReason(off), 'disabled');
  const on = fastDetectorConfigFromEnv({ FAST_DETECTOR: '1', FAST_DETECTOR_MODEL: '/m.onnx', FAST_DETECTOR_FPS: '99' }, '/srv/v');
  assert.equal(on.python, '/srv/v/fast_detector/.venv/bin/python');
  assert.equal(on.script, '/srv/v/fast_detector/detector.py');
  assert.equal(on.fps, 30, 'clamped');
  assert.equal(on.threads, 1);
  assert.equal(on.device, 'CPU');
  assert.equal(fastDetectorUnavailableReason(on, () => true), null);
  assert.equal(fastDetectorUnavailableReason(on, (p) => p !== '/m.onnx'), 'model not found');
  assert.equal(fastDetectorUnavailableReason({ ...on, model: '' }, () => true), 'FAST_DETECTOR_MODEL not set');
});

// ---------------------------------------------------------------- association

/** Feed frames at 12 fps from t0; people(t) -> dets. Returns per-frame results. */
function run(a, t0, t1, people) {
  const out = [];
  for (let t = t0; t <= t1; t += 83) out.push({ t, r: a.update({ at: t, dets: people(t) }) });
  return out;
}

await test('association: two people - follows the seeded one while both walk, never switches', () => {
  const a = new FastTargetAssociator();
  a.seed(person(0.3).box, 0, { startedAt: 0 });
  // Target walks right from 0.3, the other walks left from 0.8; they never come closer than 0.2 of the frame
  const res = run(a, 50, 1200, (t) => [person(0.3 + 0.1 * t / 1000, 0.3, 0.42, RED), person(0.8 - 0.15 * t / 1000, 0.32, 0.4, GREEN)]);
  assert.ok(res.every(({ r }) => r.det && Math.abs(cxOf(r.det) - (0.3 + 0.1 * res.find((x) => x.r === r).t / 1000)) < 0.01));
  assert.ok(Math.abs(res.at(-1).r.vx - 0.1) < 0.02, `velocity ${res.at(-1).r.vx}`);
});

await test('association: a stale seed with two people in view waits (ambiguous) instead of guessing by distance', () => {
  const a = new FastTargetAssociator();
  // Frigate box 1.3 s old at x=0.6; now the walker is at 0.84 and a bystander stands at 0.71 (nearer the old box)
  a.seed(person(0.6).box, -1300, { startedAt: 0 });
  const r = a.update({ at: 50, dets: [person(0.84, 0.3, 0.42, RED), person(0.71, 0.3, 0.42, GREEN)] });
  assert.equal(r.det, null);
  assert.equal(r.reason, 'ambiguous');
  // ...but alone in view the person is taken at once
  const b = new FastTargetAssociator();
  b.seed(person(0.6).box, -1300, { startedAt: 0 });
  assert.ok(b.update({ at: 50, dets: [person(0.84)] }).det);
  // and a fresh click seed may take the clearly nearest person
  const c = new FastTargetAssociator();
  c.seed(person(0.86).box, -250, { startedAt: 0 });
  const rc = c.update({ at: 50, dets: [person(0.84), person(0.5)] });
  assert.ok(rc.det && Math.abs(cxOf(rc.det) - 0.84) < 1e-9);
});

await test('association: crossing person in different clothes - colour keeps the target through the crossing', () => {
  const a = new FastTargetAssociator();
  a.seed(person(0.3).box, 0, { startedAt: 0 });
  const tgt = (t) => 0.3 + 0.2 * t / 1000;
  const oth = (t) => 0.75 - 0.2 * t / 1000; // they cross at t ~ 1125
  const res = run(a, 50, 2500, (t) => [person(oth(t), 0.31, 0.42, GREEN), person(tgt(t), 0.3, 0.42, RED)]);
  for (const { t, r } of res) {
    if (r.det) assert.ok(Math.abs(cxOf(r.det) - tgt(t)) < 0.01, `t=${t}: matched ${cxOf(r.det)} not the target ${tgt(t)}`);
  }
  assert.ok(res.at(-1).r.det, 'target held after the crossing');
});

await test('association: crossing person in the same clothes - holds (ambiguous) rather than swap; Frigate re-seeds', () => {
  const a = new FastTargetAssociator();
  a.seed(person(0.3).box, 0, { startedAt: 0 });
  const tgt = (t) => 0.3 + 0.2 * t / 1000;
  const oth = (t) => 0.75 - 0.2 * t / 1000;
  const res = run(a, 50, 2500, (t) => [person(oth(t), 0.3, 0.42, RED), person(tgt(t), 0.3, 0.42, RED)]);
  let ambiguous = 0;
  for (const { t, r } of res) {
    if (r.det) assert.ok(Math.abs(cxOf(r.det) - tgt(t)) < 0.01, `t=${t}: swapped to ${cxOf(r.det)}`);
    else if (r.reason === 'ambiguous') ambiguous++;
  }
  assert.ok(ambiguous > 0, 'it declined to choose while they overlapped');
  // Frigate boxes of the target (stamped ~110 ms after capture) re-establish it; an unsure track that was confirmed
  // before needs two agreeing boxes before it is re-seeded
  const first = a.reconcile(person(tgt(2209)).box, 2209 + 110);
  const out = first === 'confirmed' ? first : a.reconcile(person(tgt(2292)).box, 2292 + 110);
  assert.ok(['corrected', 'confirmed'].includes(out), `${first} then ${out}`);
  assert.ok(Math.abs(a.current().box[0] + a.current().box[2] / 2 - tgt(res.at(-1).t)) < 0.01);
});

await test('association: detector dropout - short gaps re-match, long gaps lose the track until Frigate re-seeds', () => {
  const a = new FastTargetAssociator();
  a.seed(person(0.5).box, 0, { startedAt: 0 });
  run(a, 50, 500, (t) => [person(0.5 + 0.1 * t / 1000, 0.3, 0.42, RED)]);
  // 400 ms with no detections, then the target is back (alone): matched
  assert.ok(a.update({ at: 950, dets: [person(0.595, 0.3, 0.42, RED)] }).det);
  // A long dropout (> 2 x lostMs) loses the track; a different person walking in later is NOT taken
  for (let t = 1000; t <= 1000 + ASSOC_DEFAULTS.lostMs * 2 + 200; t += 250) a.update({ at: t, dets: [] });
  assert.equal(a.seeded, false);
  const r = a.update({ at: 5000, dets: [person(0.6, 0.3, 0.42, GREEN)] });
  assert.equal(r.det, null);
  assert.equal(r.reason, 'unseeded');
  // Frigate's box for the followed object, aligned on capture time, seeds it again
  a.update({ at: 5083, dets: [person(0.61, 0.3, 0.42, GREEN)] });
  assert.equal(a.reconcile(person(0.6).box, 5000 + 120), 'seeded');
  assert.ok(a.seeded);
});

await test('association: Frigate correction needs consecutive disagreements; camera shifts are replayed', () => {
  const a = new FastTargetAssociator();
  a.seed(person(0.3).box, 0, { startedAt: 0 });
  const people = (t) => [person(0.3, 0.3, 0.42, RED), person(0.6, 0.3, 0.42, GREEN)];
  run(a, 50, 600, people);
  assert.ok(Math.abs(cxOf(a.current()) - 0.3) < 1e-9);
  // Frigate says the followed object is the person at 0.6: one disagreement is not enough
  assert.equal(a.reconcile(person(0.6).box, 300), 'conflict');
  assert.equal(a.reconcile(person(0.6).box, 400), 'corrected');
  assert.ok(Math.abs(cxOf(a.current()) - 0.6) < 1e-9);
  // Confirmation path, and replay across a camera move: the camera pans so everything shifts by -0.1
  a.shift(-0.1, 0);
  run(a, 700, 900, () => [person(0.2, 0.3, 0.42, RED), person(0.5, 0.3, 0.42, GREEN)]);
  assert.ok(Math.abs(cxOf(a.current()) - 0.5) < 1e-9);
  assert.equal(a.reconcile(person(0.6).box, 500), 'confirmed', 'a pre-move Frigate box aligns on the pre-move frame');
  assert.equal(a.reconcile(person(0.9).box, 500), 'conflict', 'Frigate sees the target where no one is detected: a disagreement');
});

await test('association: re-acquisition ignores a person of very different size, and "alone" needs Frigate to agree', () => {
  const a = new FastTargetAssociator();
  a.seed([0.5, 0.5, 0.03, 0.15], 0, { startedAt: 0 }); // a small, distant target
  assert.equal(a.update({ at: 50, dets: [person(0.6, 0.3, 0.4)] }).det, null, '2.7x taller bystander is not the target');
  const b = new FastTargetAssociator();
  b.seed(person(0.5).box, 0, { startedAt: 0 });
  const r = b.update({ at: 50, dets: [person(0.6)], peopleSeen: 2 });
  assert.equal(r.det, null, 'Frigate sees two people: the one this detector sees may not be the target');
  assert.ok(b.update({ at: 133, dets: [person(0.6)], peopleSeen: 1 }).det);
});

await test('association: Frigate sees the target where the detector sees no one -> two disagreements drop the track', () => {
  const a = new FastTargetAssociator();
  a.seed(person(0.3).box, 0, { startedAt: 0 });
  run(a, 50, 700, () => [person(0.3, 0.3, 0.42, RED)]); // locked on the person at 0.3
  assert.ok(a.tracking);
  assert.equal(a.reconcile(person(0.8).box, 500), 'conflict');
  assert.equal(a.reconcile(person(0.8).box, 600), 'dropped');
  assert.equal(a.seeded, false);
  // A matching Frigate box confirms even when the best-overlap frame itself was unmatched (crop-only / unsure)
  const b = new FastTargetAssociator();
  b.seed(person(0.3).box, 0, { startedAt: 0 });
  run(b, 50, 700, () => [person(0.3, 0.3, 0.42, RED)]);
  b.history.at(-2).matched = null;
  assert.equal(b.reconcile(person(0.3).box, b.history.at(-2).at + 100), 'confirmed');
});

await test('association: colour re-acquisition waits while Frigate sees someone this detector misses', () => {
  const a = new FastTargetAssociator();
  a.seed(person(0.3).box, 0, { startedAt: 0 });
  run(a, 50, 800, () => [person(0.3, 0.3, 0.42, RED)]);
  for (let t = 883; t < 1800; t += 83) a.update({ at: t, dets: [], peopleSeen: 2 }); // target sits down / hidden
  const r = a.update({ at: 1883, dets: [person(0.55, 0.3, 0.42, RED)], peopleSeen: 2 }); // similar bystander
  assert.equal(r.det, null);
  assert.equal(r.reason, 'ambiguous');
  assert.ok(a.update({ at: 1966, dets: [person(0.55, 0.3, 0.42, RED)], peopleSeen: 1 }).det, 'taken once Frigate agrees');
});

// ---------------------------------------------------------------- tracker integration

function makePtz() {
  return {
    busy: false,
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    moves: [],
    async readTrackSwitches() { return { hwAutoTrack: false, hwSmartTrackPeople: false }; },
    async setHwAutoTrack(arg) {
      const spec = typeof arg === 'boolean' ? { autoTrack: arg, smartTrackPeople: arg } : arg;
      if (typeof spec.autoTrack === 'boolean') this.hwAutoTrack = spec.autoTrack;
      if (typeof spec.smartTrackPeople === 'boolean') this.hwSmartTrackPeople = spec.smartTrackPeople;
      return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
    async move(spec) { this.moves.push({ xDeg: spec.xDeg, yDeg: spec.yDeg }); return { ok: true, moved: [] }; },
  };
}

function makeFakeDetector({ ready = true } = {}) {
  return {
    ready, armed: false, active: false, focus: null, onResult: null, calls: [],
    setArmed(a) { this.armed = a; this.calls.push(['armed', a]); },
    setActive(a, f) { this.active = a; this.calls.push(['active', a]); if (a) this.focus = f; },
    setFocus(b) { this.focus = b; },
    isReady() { return this.ready; },
    status() { return { state: this.active ? 'active' : 'ready', fps: 12, inferMs: 14, cpuPct: 35 }; },
    stop() { this.stopped = true; },
  };
}

async function setup({ ready = true, enabled = true, frigateBox = [0.7, 0.3, 0.07, 0.42], visualFollow = {}, handoff = false } = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const logs = [];
  const timers = [];
  const ptz = makePtz();
  const fd = makeFakeDetector({ ready });
  const tracker = new FrigatePersonTracker(ptz, {
    frigateDisabled: true,
    now: clock.now,
    log: (l) => logs.push(l),
    setTimer: (fn, ms) => timers.push({ at: t + ms, fn }),
    visualFollow: { enabled: true, staleMs: 700, minConfidence: 0.5, holdMs: 1200, leadS: 0, ...visualFollow },
    fastDetector: fd,
    fastFollow: { enabled },
  });
  tracker.objects.set('p1', { id: 'p1', label: 'person', sub_label: null, score: 0.9, zones: [], box: frigateBox, frameAt: t - 1100, updatedAt: t });
  await tracker.startFollow({ id: 'p1', handoffToNpu: handoff });
  const runTimers = () => { for (const tm of timers.splice(0)) if (tm.at <= t) tm.fn(); else timers.push(tm); };
  const fast = (dets, ageMs = 50) => tracker.ingestFastResult({ frameAt: t - ageMs, dets }, t);
  return { tracker, ptz, fd, clock, logs, runTimers, fast };
}

const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };

await test('tracker: detector ready -> no lagged Frigate first step; the first fast box steps at once', async () => {
  const { tracker, ptz, fd, clock, logs, fast } = await setup();
  assert.deepEqual(ptz.moves, [], 'Frigate first step skipped');
  assert.equal(fd.active, true);
  assert.ok(logs.some((l) => /follow start seed=frigate .*waiting up to 300 ms/.test(l)));
  clock.advance(150);
  fast([person(0.8)]); // the person has moved on since the 1.1 s old Frigate box
  await settle();
  assert.equal(ptz.moves.length, 1);
  assert.ok(ptz.moves[0].xDeg > 20, `stepped toward the live position (${ptz.moves[0].xDeg})`);
  assert.ok(logs.some((l) => /step src=fast xDeg=\d+/.test(l)));
  assert.ok(logs.some((l) => /first box sinceFollowStartMs=150/.test(l)));
  const st = tracker.getState().fastDetector;
  assert.equal(st.steps, 1);
  assert.equal(st.firstStepMs, 150);
  assert.equal(tracker.getState().visualFollow.fastSteps, 1);
});

await test('tracker: no fast box within firstWaitMs -> the Frigate step runs (timer), exactly as before', async () => {
  const { ptz, clock, runTimers } = await setup();
  clock.advance(200);
  runTimers();
  assert.deepEqual(ptz.moves, [], 'still waiting');
  clock.advance(120);
  runTimers();
  await settle();
  assert.equal(ptz.moves.length, 1);
  assert.equal(ptz.moves[0].xDeg, Math.round((0.735 - 0.5) * 85 * 0.72), 'unchanged Frigate geometry');
});

await test('tracker: detector not ready at follow start -> immediate Frigate first step', async () => {
  const { ptz, logs } = await setup({ ready: false });
  await settle();
  assert.equal(ptz.moves.length, 1);
  assert.ok(logs.some((l) => /detector not ready/.test(l)));
});

await test('tracker: stale fast boxes never steer; visual then Frigate take over', async () => {
  const { tracker, ptz, clock, fast, logs } = await setup({ ready: false });
  await settle();
  ptz.moves.length = 0;
  clock.advance(2000); // past settle + holds
  tracker.follow.lastSeenAt = clock.now();
  fast([person(0.8)], 400); // 400 ms old > staleMs 250: matched, but too old to steer
  await settle();
  assert.equal(tracker.getState().fastDetector.fresh, false);
  assert.equal(tracker.fast.steps, 0);
  assert.equal(ptz.moves.length, 1, 'fell back to the Frigate box');
  assert.match(logs.at(-1), /step src=frigate/);
  // Order with both present: a stale fast box loses to a fresh visual box, a fresh one wins
  const now = clock.now();
  const v = tracker.visual;
  tracker.fast.sample = { ...tracker.fast.sample, frameAt: now - 300, motionSeq: v.motionSeq };
  v.motionAt = now - 5000;
  v.motionSettleMs = 0;
  v.sample = { targetId: 'p1', box: [0.6, 0.3, 0.07, 0.42], confidence: 0.9, motionSeq: v.motionSeq, generation: tracker.follow.generation, frameAt: now - 50, vx: 0, vy: 0 };
  assert.equal(tracker._selectFollowSource(now).source, 'visual');
  tracker.fast.sample.frameAt = now - 100;
  assert.equal(tracker._selectFollowSource(now).source, 'fast');
  v.sample = null;
  tracker.fast.sample.frameAt = now - 300;
  assert.equal(tracker._selectFollowSource(now).source, 'frigate');
});

await test('tracker: fast beats a fresh visual box; settling frames are rejected; post-move hold then fallback', async () => {
  const { tracker, ptz, clock, fast } = await setup();
  clock.advance(100);
  fast([person(0.8)]);
  await settle();
  assert.equal(ptz.moves.length, 1);
  const v = tracker.visual;
  // A frame captured before the move settled is rejected
  clock.advance(200);
  fast([person(0.6)], 50);
  assert.equal(tracker.fast.lastReject, 'settling');
  // Inside settle + holdMs with the detector up: Frigate / visual do not step
  tracker.ingestVisualBox('v1', { targetId: 'p1', box: [0.76, 0.3, 0.07, 0.42], confidence: 0.9, ageMs: 50, motionSeq: v.motionSeq, vx: 0, vy: 0 });
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 1);
  // After settle, a fresh fast box of the target steps (not the visual one)
  clock.advance(v.motionSettleMs + 100);
  const shifted = 0.8 - ptz.moves[0].xDeg / 85; // where the person now appears after the pan
  fast([person(shifted + 0.12)]);
  await settle();
  assert.equal(ptz.moves.length, 2);
  assert.equal(tracker.fast.steps, 2);
  assert.equal(v.visualSteps, 0);
  // Detector goes silent: after settle + holdMs + upMs, Frigate steps again
  clock.advance(v.motionSettleMs + 400 + 800);
  tracker.follow.lastSeenAt = clock.now();
  tracker._stepAutoFollow();
  await settle();
  assert.equal(ptz.moves.length, 3);
  assert.equal(v.frigateSteps, 1);
});

await test('tracker: FAST_DETECTOR off -> detector never used and the Frigate first step is immediate', async () => {
  const { tracker, ptz, fd, fast } = await setup({ enabled: false });
  await settle();
  assert.equal(ptz.moves.length, 1);
  assert.equal(fd.active, false);
  assert.equal(fd.onResult, null);
  fast([person(0.9)]);
  assert.equal(tracker.fast.results, 0);
  assert.deepEqual(tracker.getState().fastDetector, { enabled: false });
});

await test('tracker: NPU handoff does not activate the detector; stopFollow idles it', async () => {
  const h = await setup({ handoff: true });
  assert.equal(h.fd.active, false);
  const s = await setup();
  assert.equal(s.fd.active, true);
  await s.tracker.stopFollow({ restoreHw: true });
  assert.equal(s.fd.active, false);
  assert.equal(s.tracker.fast.sample, null);
});

await test('tracker: a follow that ends without stopFollow (target switch, failed HW switch) idles the detector', async () => {
  const { tracker, fd } = await setup();
  assert.equal(fd.active, true);
  tracker.follow = null; // e.g. startFollow cleared it and then threw on the HW switch
  tracker._tick();
  assert.equal(fd.active, false);
  assert.equal(tracker.fastAssoc.track, null);
});

await test('tracker: a dog follow never uses the person detector', async () => {
  const ptz = makePtz();
  const fd = makeFakeDetector();
  const logs = [];
  const tracker = new FrigatePersonTracker(ptz, { frigateDisabled: true, log: (l) => logs.push(l), fastDetector: fd, fastFollow: { enabled: true } });
  tracker.objects.set('d1', { id: 'd1', label: 'dog', box: [0.7, 0.55, 0.12, 0.3], frameAt: Date.now() - 1000, updatedAt: Date.now() });
  await tracker.startFollow({ id: 'd1' });
  await settle();
  assert.equal(fd.active, false);
  assert.equal(ptz.moves.length, 1, 'immediate Frigate step as before');
  assert.ok(logs.some((l) => /target is a dog/.test(l)));
  tracker.ingestFastResult({ frameAt: Date.now() - 50, dets: [person(0.6)] }, Date.now());
  assert.equal(tracker.fast.sample, null);
  tracker.stop();
});

await test('tracker: armed only with a listener and a person in view (or a follow)', async () => {
  const ptz = makePtz();
  const fd = makeFakeDetector();
  const tracker = new FrigatePersonTracker(ptz, { frigateDisabled: true, log: () => {}, fastDetector: fd, fastFollow: { enabled: true } });
  tracker._tick();
  assert.equal(fd.armed, false);
  tracker.wsListeners.add(() => {});
  tracker._tick();
  assert.equal(fd.armed, false, 'nobody in view');
  tracker.objects.set('p', { id: 'p', label: 'person', box: [0.4, 0.3, 0.1, 0.4], updatedAt: Date.now() });
  tracker._tick();
  assert.equal(fd.armed, true);
  tracker.objects.clear();
  tracker._tick();
  assert.equal(fd.armed, false);
  tracker.stop();
  assert.equal(fd.stopped, true);
});

// ---------------------------------------------------------------- child-process client

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.written = [];
    this.killed = [];
    const self = this;
    this.stdin = Object.assign(new EventEmitter(), {
      destroyed: false, writableLength: 0,
      write(b) { self.written.push(b); return true; }, end() {},
    });
    this.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
    this.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
  }
  kill(sig) { this.killed.push(sig); }
  line(obj) { this.stdout.emit('data', `${JSON.stringify(obj)}\n`); }
}

function makeHub() {
  return {
    subs: new Set(),
    subscribe(key, fn) { assert.equal(key, 'sd'); this.subs.add(fn); return () => this.subs.delete(fn); },
    emit(buf, meta) { for (const fn of this.subs) fn(buf, meta); },
  };
}

function hubPackets() {
  const sps = Buffer.from([0x67, 1]);
  const pps = Buffer.from([0x68, 2]);
  const codec = Buffer.from('avc1.64001e');
  const avcC = Buffer.concat([Buffer.from([1, 0x64, 0, 0x1e, 0xff, 0xe1, 0, 2]), sps, Buffer.from([1, 0, 2]), pps]);
  const cfg = Buffer.concat([Buffer.from([1, 1, 2, 128, 1, 104, 0, codec.length]), codec, avcC]);
  const vid = (key, at) => {
    const p = Buffer.alloc(18 + 4 + 2);
    p[0] = 2; p[1] = key ? 1 : 0;
    p.writeBigUInt64BE(BigInt(at), 10);
    p.writeUInt32BE(2, 18);
    p[22] = key ? 0x65 : 0x41;
    return p;
  };
  return { cfg, vid };
}

const records = (child, type) => child.written.filter((b) => b[0] === type);

await test('client: armed spawns one child with a clean env and sends no frames until active', async () => {
  const hub = makeHub();
  const spawned = [];
  const logs = [];
  const c = new FastDetectorClient({
    rawHub: hub, python: '/v/python', script: '/v/detector.py', model: '/m.onnx', log: (l) => logs.push(l),
    spawnFn: (cmd, args, opts) => { const ch = new FakeChild(); spawned.push({ cmd, args, opts, ch }); return ch; },
    cpuTicks: () => 100,
  });
  c.setArmed(true);
  c.setArmed(true);
  assert.equal(spawned.length, 1);
  assert.equal(hub.subs.size, 1);
  const { cmd, args, opts, ch } = spawned[0];
  assert.equal(cmd, '/v/python');
  assert.deepEqual(args.slice(0, 5), ['-I', '-B', '/v/detector.py', '--model', '/m.onnx']);
  assert.deepEqual(Object.keys(opts.env).sort(), ['OPENVINO_TELEMETRY_OPTOUT', 'PATH', 'PYTHONDONTWRITEBYTECODE']);
  const { cfg, vid } = hubPackets();
  hub.emit(cfg, { type: 'config' });
  hub.emit(vid(true, 1000), { type: 'video', isKey: true });
  hub.emit(vid(false, 1040), { type: 'video', isKey: false });
  assert.equal(c.isReady(), false, 'model not loaded yet');
  ch.line({ type: 'ready', device: 'CPU', compileMs: 600 });
  assert.equal(c.isReady(), true);
  assert.equal(ch.written.length, 0, 'armed: nothing sent');
  // Active: control (reset) then the cached GOP, then live frames
  let got = null;
  c.onResult = (r, at) => { got = { r, at }; };
  c.setActive(true, [0.4, 0.3, 0.1, 0.4]);
  const ctrl = JSON.parse(records(ch, 2)[0].subarray(18).toString());
  assert.deepEqual(ctrl, { active: true, reset: true, focus: [0.4, 0.3, 0.1, 0.4] });
  assert.equal(records(ch, 1).length, 2, 'GOP replayed');
  assert.equal(records(ch, 1)[0][1], 1, 'keyframe flag');
  assert.equal(records(ch, 1)[0].readDoubleBE(6), 1000, 'arrival time carried');
  hub.emit(vid(false, 1080), { type: 'video', isKey: false });
  assert.equal(records(ch, 1).length, 3);
  ch.line({ type: 'det', seq: 3, frameAt: 1080, dets: [{ box: [0.4, 0.3, 0.1, 0.4], score: 0.8 }] });
  assert.ok(got && got.r.dets.length === 1);
  ch.line({ type: 'stats', fps: 11.8, inferMs: 14.2 });
  assert.equal(c.status().fps, 11.8);
  assert.equal(c.status().state, 'active');
  // Focus updates only on a real change
  const n = records(ch, 2).length;
  c.setFocus([0.401, 0.3, 0.1, 0.4]);
  assert.equal(records(ch, 2).length, n);
  c.setFocus([0.5, 0.3, 0.1, 0.4]);
  assert.equal(records(ch, 2).length, n + 1);
  // Idle: inactive control, no more frames
  c.setActive(false);
  assert.deepEqual(JSON.parse(records(ch, 2).at(-1).subarray(18).toString()), { active: false, focus: null });
  hub.emit(vid(false, 1120), { type: 'video', isKey: false });
  assert.equal(records(ch, 1).length, 3);
  assert.ok(logs.some((l) => /ready device=CPU compileMs=600/.test(l)));
  c.stop();
  assert.deepEqual(ch.killed, ['SIGTERM']);
  assert.equal(hub.subs.size, 0);
});

await test('client: backpressure skips to the next keyframe; a crashed child is respawned while armed', async () => {
  const hub = makeHub();
  const spawned = [];
  const c = new FastDetectorClient({
    rawHub: hub, python: 'p', script: 's', model: 'm', log: () => {},
    spawnFn: () => { const ch = new FakeChild(); spawned.push(ch); return ch; },
  });
  c.setArmed(true);
  const ch = spawned[0];
  const { cfg, vid } = hubPackets();
  hub.emit(cfg, { type: 'config' });
  hub.emit(vid(true, 1), { type: 'video', isKey: true });
  ch.line({ type: 'ready' });
  c.setActive(true);
  const base = records(ch, 1).length;
  ch.stdin.writableLength = 2 * 1024 * 1024;
  hub.emit(vid(false, 2), { type: 'video', isKey: false });
  ch.stdin.writableLength = 0;
  hub.emit(vid(false, 3), { type: 'video', isKey: false });
  assert.equal(records(ch, 1).length, base, 'dropped until a keyframe');
  hub.emit(vid(true, 4), { type: 'video', isKey: true });
  assert.equal(records(ch, 1).length, base + 1);
  // Crash -> respawn timer (2 s); status shows it down meanwhile
  ch.emit('exit', 1, null);
  assert.equal(c.status().state, 'down');
  assert.ok(c.respawnTimer);
  clearTimeout(c.respawnTimer);
  c.respawnTimer = null;
  c._ensureChild();
  assert.equal(spawned.length, 2);
  spawned[1].line({ type: 'ready' });
  assert.ok(records(spawned[1], 2).length >= 1, 'active follow resumes on the new child');
  c.stop();
});

await test('client: disarm after the idle delay releases the stream and stops the child', async () => {
  const hub = makeHub();
  const spawned = [];
  const c = new FastDetectorClient({
    rawHub: hub, python: 'p', script: 's', model: 'm', log: () => {}, disarmAfterMs: 20,
    spawnFn: () => { const ch = new FakeChild(); spawned.push(ch); return ch; },
  });
  c.setArmed(true);
  c.setArmed(false);
  assert.equal(c.armed, true, 'grace period');
  c.setArmed(true);
  c.setArmed(false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(c.armed, false);
  assert.equal(hub.subs.size, 0);
  assert.deepEqual(spawned[0].killed, ['SIGTERM']);
  assert.equal(c.status().state, 'off');
});

console.log(`PASS fast detector (${passed})`);
