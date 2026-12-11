/**
 * Visual-follow controller tests (offline, no network, no camera).
 *
 * Covers: visual vs Frigate source selection, staleness / confidence fallback, rate limits (cooldown, one step per
 * post-settle observation, max step, deadband), moving-camera handling (motion epochs, settle window, post-move hold),
 * multi-viewer leadership, the VISUAL_FOLLOW off switch, and the control-channel wiring.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FrigatePersonTracker,
  estimateSettleMs,
  parseViewerReport,
  parseVisualSample,
  VISUAL_FOLLOW_DEFAULTS,
} from '../ptz_tracker.mjs';
import { attachControlChannel, createMotorControl, resolveFollowEnginePath } from '../server.mjs';

const tick = () => new Promise((r) => setImmediate(r));

function makePtz() {
  return {
    busy: false,
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    moves: [],
    async readTrackSwitches() {
      return { hwAutoTrack: false, hwSmartTrackPeople: false };
    },
    async setHwAutoTrack() {
      return { ok: true, verified: true, hwAutoTrack: false, hwSmartTrackPeople: false };
    },
    async move(spec) {
      this.moves.push({ xDeg: spec.xDeg, yDeg: spec.yDeg });
      return { ok: true, moved: [] };
    },
  };
}

/** Tracker with a controllable clock, a person centered (so startFollow's immediate step does not move). */
async function setup({ visualFollow = {}, frigateBox = [0.45, 0.3, 0.1, 0.5] } = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const logs = [];
  const ptz = makePtz();
  const tracker = new FrigatePersonTracker(ptz, {
    frigateDisabled: true,
    now: clock.now,
    log: (l) => logs.push(l),
    visualFollow: { enabled: true, staleMs: 700, minConfidence: 0.5, holdMs: 1200, leadS: 0, ...visualFollow },
  });
  tracker.objects.set('p1', {
    id: 'p1', label: 'person', sub_label: null, score: 0.9, zones: [], box: frigateBox, updatedAt: t,
  });
  await tracker.startFollow({ id: 'p1' });
  assert.ok(tracker.follow, 'follow started');
  return { tracker, ptz, clock, logs };
}

const vis = (box, extra = {}) => ({
  type: 'visual_box', targetId: 'p1', box, confidence: 0.9, ageMs: 50, motionSeq: 0, vx: 0, vy: 0, ...extra,
});

// Frigate-path reference geometry (unchanged from before visual follow)
function frigateDeg(box) {
  const dx = box[0] + box[2] / 2 - 0.5;
  const dy = box[1] + box[3] * 0.4 - 0.5;
  let xDeg = 0;
  let yDeg = 0;
  if (Math.abs(dx) > 0.085) {
    xDeg = Math.round(Math.max(-45, Math.min(45, dx * 85 * 0.72)));
    if (Math.abs(xDeg) < 3) xDeg = dx > 0 ? 3 : -3;
  }
  if (Math.abs(dy) > 0.11) {
    yDeg = Math.round(Math.max(-28, Math.min(28, -dy * 48 * 0.72)));
    if (Math.abs(yDeg) < 3) yDeg = dy < 0 ? 3 : -3;
  }
  return { xDeg, yDeg };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

// ---------- parsing & helpers ----------
await test('parseVisualSample validates and clamps', () => {
  assert.equal(parseVisualSample(null), null);
  assert.equal(parseVisualSample({ targetId: 'p', box: [0, 0, 0.1], confidence: 1, motionSeq: 0 }), null);
  assert.equal(parseVisualSample({ targetId: 'p', box: [0, 0, 0.1, NaN], confidence: 1, motionSeq: 0 }), null);
  assert.equal(parseVisualSample({ targetId: 'p', box: [0, 0, 0.1, 0.2], confidence: 1.5, motionSeq: 0 }), null);
  assert.equal(parseVisualSample({ targetId: 'p', box: [0, 0, 0.1, 0.2], confidence: 1, motionSeq: -1 }), null);
  assert.equal(parseVisualSample({ targetId: '', box: [0, 0, 0.1, 0.2], confidence: 1, motionSeq: 0 }), null);
  assert.equal(parseVisualSample({ targetId: 'p', box: [0, 0, 0, 0.2], confidence: 1, motionSeq: 0 }), null);
  const s = parseVisualSample({ targetId: 7, box: [0.1, 0.1, 0.2, 0.3], confidence: 0.8, motionSeq: 2, ageMs: 99999, vx: 9 });
  assert.equal(s.targetId, '7');
  assert.equal(s.ageMs, 10_000);
  assert.equal(s.vx, 2);
  assert.equal(s.vy, 0);
});

await test('estimateSettleMs grows with step size and is capped', () => {
  assert.equal(estimateSettleMs(0, 0), VISUAL_FOLLOW_DEFAULTS.settleBaseMs);
  assert.ok(estimateSettleMs(30, 0) > estimateSettleMs(5, 0));
  assert.equal(estimateSettleMs(400, 0), VISUAL_FOLLOW_DEFAULTS.settleMaxMs);
});

await test('resolveFollowEnginePath finds the repo hub copy (single source, no drift)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const p = resolveFollowEnginePath({});
  assert.equal(p, path.join(repoRoot, 'hub', 'follow_engine.mjs'), 'the C210 viewer must serve the hub copy, not a sibling copy');
  // The hub and the C210 viewer must serve the same bytes: exactly one follow_engine.mjs may be tracked.
  let tracked = null;
  try {
    tracked = execFileSync('git', ['ls-files', '--', '*follow_engine.mjs'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter((f) => path.basename(f) === 'follow_engine.mjs');
  } catch {}
  if (tracked) assert.deepEqual(tracked, ['hub/follow_engine.mjs'], `extra follow_engine.mjs copies drift from the hub: ${tracked.join(', ')}`);
});

// ---------- selection ----------
await test('fresh confident visual box drives the step (not the stale Frigate box)', async () => {
  const { tracker, ptz, clock } = await setup();
  assert.equal(ptz.moves.length, 0, 'centered Frigate box: no initial step');
  clock.advance(1000);
  const r = tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  assert.deepEqual(r, { accepted: true, reason: null });
  assert.equal(ptz.moves.length, 1);
  // dx = 0.30 -> 0.30 * 85 * 0.85 = 21.7 -> 22 (visual gain), Frigate box alone would not have moved at all
  assert.deepEqual(ptz.moves[0], { xDeg: 22, yDeg: 0 });
  assert.equal(tracker.visual.source, 'visual');
  assert.equal(tracker.visual.visualSteps, 1);
  assert.equal(tracker.visual.motionSeq, 1);
  assert.equal(tracker.getState().visualFollow.source, 'visual');
});

await test('visual box inside deadband suppresses Frigate steps (visual is authoritative while fresh)', async () => {
  const { tracker, ptz, clock } = await setup();
  tracker.objects.get('p1').box = [0.8, 0.3, 0.1, 0.5]; // stale Frigate says far right
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5]));
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 0);
  assert.equal(tracker.visual.source, 'visual');
});

await test('stale visual sample falls back to the exact Frigate step', async () => {
  const { tracker, ptz, clock } = await setup();
  const fb = [0.8, 0.1, 0.1, 0.4];
  tracker.objects.get('p1').box = fb;
  clock.advance(1000);
  // Frame already 900 ms old when it arrives -> stale
  const r = tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { ageMs: 900 }));
  assert.equal(r.accepted, true);
  assert.equal(ptz.moves.length, 1);
  assert.deepEqual(ptz.moves[0], frigateDeg(fb));
  assert.equal(tracker.visual.source, 'frigate');
  assert.equal(tracker.visual.frigateSteps, 1);
});

await test('visual sample ages out after staleMs -> Frigate fallback', async () => {
  const { tracker, ptz, clock } = await setup({ visualFollow: { holdMs: 0 } });
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5]));
  assert.equal(ptz.moves.length, 0);
  const fb = [0.1, 0.3, 0.1, 0.5];
  tracker.objects.get('p1').box = fb;
  clock.advance(500);
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 0, 'still fresh (550 ms) -> visual says centered');
  clock.advance(300);
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 1, '850 ms old -> Frigate');
  assert.deepEqual(ptz.moves[0], frigateDeg(fb));
});

await test('low-confidence visual sample falls back to Frigate', async () => {
  const { tracker, ptz, clock } = await setup();
  const fb = [0.1, 0.3, 0.1, 0.5];
  tracker.objects.get('p1').box = fb;
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { confidence: 0.3 }));
  assert.equal(ptz.moves.length, 0, 'low confidence alone does not trigger a step');
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 1);
  assert.deepEqual(ptz.moves[0], frigateDeg(fb));
});

await test('VISUAL_FOLLOW off: samples rejected, Frigate behaviour unchanged, state advertises disabled', async () => {
  const { tracker, ptz, clock, logs } = await setup({ visualFollow: { enabled: false } });
  const fb = [0.1, 0.3, 0.1, 0.5];
  tracker.objects.get('p1').box = fb;
  clock.advance(1000);
  const r = tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  assert.deepEqual(r, { accepted: false, reason: 'disabled' });
  tracker._stepAutoFollow();
  assert.deepEqual(ptz.moves, [frigateDeg(fb)]);
  clock.advance(900); // HA-transport cooldown (mock has no direct-ONVIF telemetry)
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 2, 'Frigate cadence unchanged (no hold when disabled)');
  assert.equal(tracker.getState().visualFollow.enabled, false);
  assert.equal(logs.length, 0, 'no visual-follow logging when disabled');
});

// ---------- rate limits & moving camera ----------
await test('one step per post-settle observation: old epoch and settling samples rejected', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  assert.equal(ptz.moves.length, 1);
  const settle = tracker.visual.motionSettleMs;
  assert.equal(settle, estimateSettleMs(22, 0));
  // Same (pre-move) epoch keeps arriving: rejected, no re-step
  clock.advance(1000);
  assert.equal(tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5])).reason, 'motion-epoch');
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 1, 'no re-step on pre-move observation');
  // New epoch but within settle window -> rejected
  tracker.visual.motionAt = clock.now();
  assert.equal(tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { motionSeq: 1 })).reason, 'settling');
  clock.advance(settle + 20);
  assert.equal(tracker.ingestVisualBox(1, vis([0.7, 0.3, 0.1, 0.5], { motionSeq: 1 })).reason, 'settling',
    'arrived after settle, but the frame (ageMs 50) was captured before it');
  clock.advance(40);
  assert.equal(tracker.ingestVisualBox(1, vis([0.7, 0.3, 0.1, 0.5], { motionSeq: 1 })).accepted, true);
  assert.equal(ptz.moves.length, 2, 'post-settle observation triggers the next step');
  assert.equal(tracker.visual.motionSeq, 2);
});

await test('cooldown and ptz.busy still gate visual steps', async () => {
  const { tracker, ptz, clock } = await setup({ visualFollow: { settleBaseMs: 0, settlePerDegMs: 0 } });
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  assert.equal(ptz.moves.length, 1);
  clock.advance(100); // < 900 ms HA cooldown (mock has no direct-ONVIF telemetry)
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { motionSeq: 1 }));
  assert.equal(ptz.moves.length, 1, 'cooldown');
  clock.advance(900);
  ptz.busy = true;
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { motionSeq: 1 }));
  assert.equal(ptz.moves.length, 1, 'busy');
  ptz.busy = false;
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { motionSeq: 1 }));
  assert.equal(ptz.moves.length, 2);
});

await test('max step and tilt sign respected', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.98, 0.9, 0.02, 0.1], { vx: 2 }));
  const [m] = ptz.moves;
  assert.ok(Math.abs(m.xDeg) <= 45 && m.xDeg > 0, `x ${m.xDeg}`);
  assert.ok(m.yDeg < 0 && m.yDeg >= -28, `target low -> tilt down: y ${m.yDeg}`);
});

await test('post-move hold: no Frigate re-step on pre-move boxes while a live viewer re-locks', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  assert.equal(ptz.moves.length, 1);
  tracker.objects.get('p1').box = [0.75, 0.3, 0.1, 0.5]; // stale Frigate still shows the pre-move position
  const settle = tracker.visual.motionSettleMs;
  // Viewer keeps reporting (paused tracker -> old epoch), so it is alive but has no usable sample
  clock.advance(1000); // past the 900 ms cooldown, inside settle + holdMs
  assert.ok(1000 < settle + 1200);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 1, 'hold');
  assert.equal(tracker.visual.source, 'hold');
  clock.advance(settle + 1200 - 1000 + 10);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5])); // still old epoch: viewer alive, nothing usable
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 2, 'hold expired -> Frigate fallback');
  assert.equal(tracker.visual.source, 'frigate');
});

await test('no hold once the viewer is gone (Frigate fallback is immediate)', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  tracker.objects.get('p1').box = [0.1, 0.3, 0.1, 0.5];
  tracker.releaseVisualSource(1);
  clock.advance(950);
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 2);
  assert.deepEqual(ptz.moves[1], frigateDeg([0.1, 0.3, 0.1, 0.5]));
});

await test('Frigate-driven moves also open a motion epoch (viewers compensate)', async () => {
  const { tracker, ptz, clock } = await setup({ frigateBox: [0.8, 0.3, 0.1, 0.5] });
  assert.equal(ptz.moves.length, 1, 'startFollow immediate Frigate step');
  assert.equal(tracker.visual.motionSeq, 1);
  assert.equal(tracker.visual.motionSource, 'frigate');
  const st = tracker.getState().visualFollow;
  assert.equal(st.motionSeq, 1);
  assert.equal(st.motionXDeg, ptz.moves[0].xDeg);
  assert.equal(typeof st.motionAgeMs, 'number');
  clock.advance(100);
  assert.equal(tracker.ingestVisualBox(1, vis([0.45, 0.3, 0.1, 0.5])).reason, 'motion-epoch');
});

await test('velocity lead sharpens a due step but never moves inside the deadband', async () => {
  const a = await setup({ visualFollow: { leadS: 0.35 } });
  a.clock.advance(1000);
  a.tracker.ingestVisualBox(1, vis([0.6, 0.3, 0.1, 0.5], { vx: 0.25 }));
  const b = await setup({ visualFollow: { leadS: 0 } });
  b.clock.advance(1000);
  b.tracker.ingestVisualBox(1, vis([0.6, 0.3, 0.1, 0.5], { vx: 0.25 }));
  assert.ok(a.ptz.moves[0].xDeg > b.ptz.moves[0].xDeg, `lead ${a.ptz.moves[0].xDeg} > ${b.ptz.moves[0].xDeg}`);
  const c = await setup({ visualFollow: { leadS: 0.35 } });
  c.clock.advance(1000);
  c.tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { vx: 1.5 }));
  assert.equal(c.ptz.moves.length, 0, 'fast-moving but centered: no step');
  const d = await setup({ visualFollow: { leadS: 0.35 } });
  d.clock.advance(1000);
  d.tracker.ingestVisualBox(1, vis([0.6, 0.3, 0.1, 0.5], { vx: -2 }));
  assert.ok(d.ptz.moves.length === 0 || d.ptz.moves[0].xDeg > 0, 'lead never reverses the step direction');
});

await test('heartbeats (box:null) keep the viewer alive -> post-move hold; no heartbeat -> exact Frigate cadence', async () => {
  const { tracker, ptz, clock } = await setup({ frigateBox: [0.8, 0.3, 0.1, 0.5] });
  assert.equal(ptz.moves.length, 1, 'startFollow Frigate step');
  const r = tracker.ingestVisualBox(1, { type: 'visual_box', targetId: 'p1', box: null, motionSeq: 0 });
  assert.deepEqual(r, { accepted: false, reason: 'heartbeat' });
  assert.equal(tracker.visual.rejected, 0, 'heartbeat is not a rejection');
  assert.equal(tracker.visual.heartbeats, 1);
  clock.advance(1000);
  tracker.ingestVisualBox(1, { type: 'visual_box', targetId: 'p1', box: null, motionSeq: 1 });
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 1, 'held: viewer is re-locking');
  assert.equal(tracker.visual.source, 'hold');
  // heartbeat from a non-leader cannot steal leadership
  assert.equal(tracker.ingestVisualBox(2, { type: 'visual_box', targetId: 'p1', box: null, motionSeq: 1 }).reason, 'not-leader');
  // viewer stops heartbeating -> after staleMs the hold no longer applies
  clock.advance(701);
  tracker._stepAutoFollow();
  assert.equal(ptz.moves.length, 2, 'viewer silent -> exact Frigate fallback');
});

await test('targetBoxFresh: only boxes whose Frigate frame_time is after the move settled', async () => {
  const { tracker, ptz, clock } = await setup({ frigateBox: [0.8, 0.3, 0.1, 0.5] });
  assert.equal(ptz.moves.length, 1);
  const { motionAt, motionSettleMs } = tracker.visual;
  const obj = tracker.objects.get('p1');
  obj.frameAt = null;
  assert.equal(tracker.getState().visualFollow.targetBoxFresh, false, 'unknown frame time after a move');
  obj.frameAt = motionAt + motionSettleMs;
  assert.equal(tracker.getState().visualFollow.targetBoxFresh, false, 'within Frigate pipeline lag');
  obj.frameAt = motionAt + motionSettleMs + 300;
  assert.equal(tracker.getState().visualFollow.targetBoxFresh, true);
  // WS events carry frame_time -> stored as server-clock ms
  tracker._handleFrigateEvent({ type: 'update', after: {
    id: 'p1', camera: tracker.getState().camera, label: 'person', score: 0.9, box: [100, 50, 200, 300], frame_time: 1234.5,
  } });
  assert.equal(tracker.objects.get('p1').frameAt, 1234500);
  clock.advance(1);
});

await test('samples are rejected while the PTZ command is still in flight', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  ptz.busy = true;
  assert.equal(tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5])).reason, 'settling');
  ptz.busy = false;
  assert.equal(tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5])).accepted, true);
});

await test('settle is re-anchored at move completion; failed/cancelled move opens a reset epoch', async () => {
  const { tracker, ptz, clock } = await setup();
  let release;
  ptz.move = async (spec) => {
    ptz.moves.push({ xDeg: spec.xDeg, yDeg: spec.yDeg });
    return new Promise((r) => { release = r; });
  };
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  assert.equal(tracker.visual.motionSeq, 1);
  const t0 = tracker.visual.motionAt;
  clock.advance(2000); // slow transport: completes 2 s later
  release({ ok: true, moved: ['right:22'] });
  await tick();
  assert.equal(tracker.visual.motionAt, t0 + 2000, 'settle window counts from completion');
  assert.equal(tracker.ingestVisualBox(1, vis([0.6, 0.3, 0.1, 0.5], { motionSeq: 1 })).reason, 'settling');
  // Next step fails -> reset epoch with zero motion
  clock.advance(tracker.visual.motionSettleMs + 60); // frame (ageMs 50) after settle
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { motionSeq: 1 }));
  assert.equal(tracker.visual.motionSeq, 2);
  release({ ok: false, error: 'boom' });
  await tick();
  const st = tracker.getState().visualFollow;
  assert.equal(st.motionSeq, 3);
  assert.equal(st.motionReset, true);
  assert.equal(st.motionXDeg, 0);
  assert.equal(st.settleMs, 0);
});

await test('tracker-only steering is bounded when Frigate has not seen the target', async () => {
  const { tracker, ptz, clock } = await setup();
  tracker.follow.lastSeenAt = clock.now(); // production stamps Date.now(); align with the test clock
  tracker.objects.delete('p1');
  clock.advance(5000);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5]));
  assert.equal(ptz.moves.length, 1, 'within visualOnlyMs (6 s) since Frigate last saw the target');
  clock.advance(1500);
  tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { motionSeq: 1 }));
  assert.equal(ptz.moves.length, 1, '6.5 s without Frigate: visual alone no longer steers');
});

await test('resolveFollowEnginePath returns null when the module is absent', () => {
  assert.equal(resolveFollowEnginePath({}, '/nonexistent/dir/x'), null);
  assert.equal(resolveFollowEnginePath({ FOLLOW_ENGINE_PATH: '/nonexistent.mjs' }, '/nonexistent/dir/x'), null);
});

// ---------- target / mode guards ----------
await test('target mismatch, NPU handoff and no-follow are rejected', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  assert.equal(tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5], { targetId: 'other' })).reason, 'target-mismatch');
  assert.equal(tracker.ingestVisualBox(1, { ...vis([0.75, 0.3, 0.1, 0.5]), box: 'x' }).reason, 'invalid');
  tracker.follow.status = 'npu-handoff';
  assert.equal(tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5])).reason, 'no-software-follow');
  tracker.follow.status = 'locked';
  await tracker.stopFollow({ restoreHw: false });
  assert.equal(tracker.ingestVisualBox(1, vis([0.75, 0.3, 0.1, 0.5])).reason, 'no-software-follow');
  assert.equal(ptz.moves.length, 0);
  assert.equal(tracker.visual.sample, null);
});

await test('sample from a previous follow session is never used', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5]));
  const oldSample = tracker.visual.sample;
  await tracker.stopFollow({ restoreHw: false });
  await tracker.startFollow({ id: 'p1' });
  tracker.visual.sample = oldSample; // simulate a leftover
  tracker.objects.get('p1').box = [0.1, 0.3, 0.1, 0.5];
  clock.advance(1000);
  tracker._stepAutoFollow();
  assert.deepEqual(ptz.moves.at(-1), frigateDeg([0.1, 0.3, 0.1, 0.5]));
});

// ---------- multi-viewer ----------
await test('single leader: a second viewer cannot fight; takes over after silence or disconnect', async () => {
  const { tracker, ptz, clock } = await setup();
  clock.advance(1000);
  assert.equal(tracker.ingestVisualBox('A', vis([0.47, 0.3, 0.1, 0.5])).accepted, true);
  clock.advance(100);
  assert.equal(tracker.ingestVisualBox('B', vis([0.85, 0.3, 0.1, 0.5])).reason, 'not-leader');
  assert.equal(ptz.moves.length, 0, 'B cannot steer while A is live');
  assert.equal(tracker.getState().visualFollow.leader, true);
  // A goes silent > staleMs -> B takes over
  clock.advance(701);
  assert.equal(tracker.ingestVisualBox('B', vis([0.85, 0.3, 0.1, 0.5])).accepted, true);
  assert.equal(ptz.moves.length, 1);
  assert.equal(tracker.visual.leaderKey, 'B');
  // Old leader A comes back: rejected while B is live
  clock.advance(100);
  assert.equal(tracker.ingestVisualBox('A', vis([0.1, 0.3, 0.1, 0.5], { motionSeq: 1 })).reason, 'not-leader');
  // B disconnects -> A immediately allowed
  tracker.releaseVisualSource('B');
  assert.equal(tracker.visual.leaderKey, null);
  assert.equal(tracker.ingestVisualBox('A', vis([0.47, 0.3, 0.1, 0.5], { motionSeq: 1 })).reason, 'settling');
  assert.equal(tracker.visual.leaderKey, 'A');
  // releasing a non-leader is a no-op
  tracker.releaseVisualSource('B');
  assert.equal(tracker.visual.leaderKey, 'A');
});

// ---------- control-channel wiring ----------
await test('control channel routes visual_box to the tracker and releases leadership on close', async () => {
  const calls = [];
  const released = [];
  const fakeTracker = {
    addWsListener() { return () => {}; },
    ingestVisualBox(key, msg) { calls.push({ key, msg }); return { accepted: true }; },
    releaseVisualSource(key) { released.push(key); },
    broadcast() {},
  };
  const mkClient = () => {
    const c = { onMsg: null, onClose: null, sent: [] };
    c.client = {
      ws: {
        isOpen: true,
        bufferedBytes: 0,
        sendText(t) { c.sent.push(t); return true; },
        onMessage(fn) { c.onMsg = fn; },
        onClose(fn) { c.onClose = fn; return () => {}; },
      },
    };
    return c;
  };
  const fakePtz = { warmUp: async () => ({}) };
  const a = mkClient();
  const b = mkClient();
  attachControlChannel(a.client, { ptz: fakePtz, tracker: fakeTracker, motorControl: createMotorControl() });
  attachControlChannel(b.client, { ptz: fakePtz, tracker: fakeTracker, motorControl: createMotorControl() });
  await a.onMsg(JSON.stringify(vis([0.5, 0.3, 0.1, 0.5])), false);
  await b.onMsg(JSON.stringify(vis([0.5, 0.3, 0.1, 0.5])), false);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].key, calls[1].key, 'distinct channel identities');
  assert.equal(a.sent.filter((t) => t.includes('visual')).length, 0, 'no per-sample ack');
  a.onClose();
  await tick();
  assert.deepEqual(released, [calls[0].key]);
});

// ---------- 2026-12-09 walk-test fixes: viewer tracking reports and the post-move hold ----------
const hb = (extra = {}) => ({ type: 'visual_box', targetId: 'p1', box: null, motionSeq: 1, ...extra });

await test('parseViewerReport validates and sanitises heartbeat diagnostics', () => {
  assert.equal(parseViewerReport({ box: null }), null, 'older pages send no report');
  assert.deepEqual(parseViewerReport({ seeded: false, seedPending: true, seedTries: 3, seedOk: 1, seedFail: 'contrast', seedOffsetMs: -120 }),
    { seeded: false, seedPending: true, seedTries: 3, seedOk: 1, seedFail: 'contrast', seedOffsetMs: -120 });
  const r = parseViewerReport({ seeded: true, seedPending: 'yes', seedTries: -1, seedOk: 1.5, seedFail: '<script>alert(1)</script>', seedOffsetMs: 9e9 });
  assert.deepEqual(r, { seeded: true, seedPending: false, seedTries: null, seedOk: null, seedFail: null, seedOffsetMs: null });
  assert.equal(parseViewerReport({ seeded: false, seedFail: 'x'.repeat(40) }).seedFail, null);
});

async function heldAfterMove(report, { frigateLagMs = null } = {}) {
  const { tracker, ptz, clock, logs } = await setup({ frigateBox: [0.8, 0.3, 0.1, 0.5], visualFollow: { holdMs: 2000 } });
  assert.equal(ptz.moves.length, 1, 'startFollow Frigate step');
  if (frigateLagMs !== null) tracker._noteFrigateLag(clock.now() - frigateLagMs, clock.now());
  const settle = tracker.visual.motionSettleMs;
  // Probe every 50 ms with a live (heartbeating) viewer: when does Frigate step again?
  for (let t = 50; t <= settle + 2500; t += 50) {
    clock.advance(50);
    tracker.ingestVisualBox(1, report ? hb(report) : hb());
    tracker._stepAutoFollow();
    if (ptz.moves.length > 1) return { heldMs: t - settle, logs, tracker };
  }
  return { heldMs: Infinity, logs, tracker };
}

await test('post-move hold: full holdMs for an older page (no report) or a tracking viewer', async () => {
  assert.ok((await heldAfterMove(null)).heldMs >= 2000);
  assert.ok((await heldAfterMove({ seeded: true })).heldMs >= 2000);
});

await test('post-move hold: only settleViewMs when the viewer is not tracking and cannot seed', async () => {
  const r = await heldAfterMove({ seeded: false, seedPending: false, seedFail: 'box-too-old' }, { frigateLagMs: 1100 });
  assert.ok(r.heldMs >= 400 && r.heldMs <= 450, `Frigate re-stepped ${r.heldMs} ms after settle (settleViewMs only)`);
});

await test('post-move hold: unseededHoldMs while a seed is pending; fast-Frigate wait is bounded', async () => {
  const pending = await heldAfterMove({ seeded: false, seedPending: true });
  assert.ok(pending.heldMs >= 500 && pending.heldMs <= 600, `pending ${pending.heldMs}`);
  const fast = await heldAfterMove({ seeded: false, seedPending: false }, { frigateLagMs: 300 });
  // frigateFrameLagMs 300 + lag 300 + unseededHoldMs 500
  assert.ok(fast.heldMs >= 1100 && fast.heldMs <= 1200, `fast ${fast.heldMs}`);
  const slow = await heldAfterMove({ seeded: false, seedPending: false }, { frigateLagMs: 900 });
  assert.ok(slow.heldMs <= 450, `slow pipeline: no extra wait (${slow.heldMs})`);
});

await test('a weak visual sample marks the viewer not tracking (no full hold on a lost lock)', async () => {
  const { tracker, clock } = await setup();
  clock.advance(1000);
  const reportFields = { seeded: true, seedTries: 1, seedOk: 1, seedOffsetMs: -40 };
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { confidence: 0.2, ...reportFields }));
  assert.equal(tracker.getState().visualFollow.viewer.seeded, false, 'server threshold decides, not the page');
  assert.equal(tracker.getState().visualFollow.viewer.seedOffsetMs, -40);
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { confidence: 0.9, ...reportFields }));
  assert.equal(tracker.getState().visualFollow.viewer.seeded, true);
});

await test('samples from an older page (no report) keep the documented full hold', async () => {
  const { tracker, clock } = await setup();
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { confidence: 0.2 }));
  assert.equal(tracker.visual.viewer, null);
  assert.equal(tracker.getState().visualFollow.frigateToViewMs, 0, 'calibration offset advertised to viewers');
});

await test('journal: tracking transitions and the first accepted sample are logged once per follow', async () => {
  const { tracker, clock, logs } = await setup();
  tracker.ingestVisualBox(1, hb({ motionSeq: 0, seeded: false, seedTries: 1, seedOk: 0, seedFail: 'awaiting-frames' }));
  tracker.ingestVisualBox(1, hb({ motionSeq: 0, seeded: false, seedTries: 1, seedOk: 0 }));
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { seeded: true, seedTries: 1, seedOk: 1, seedOffsetMs: 30 }));
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { seeded: true, seedTries: 1, seedOk: 1, seedOffsetMs: 30 }));
  assert.equal(logs.filter((l) => l.includes('first visual sample')).length, 1);
  assert.match(logs.find((l) => l.includes('first visual sample')), /seedOffsetMs=30/);
  assert.equal(logs.filter((l) => l.includes(' tracking seedTries')).length, 1, 'one line on gaining the lock');
  assert.match(logs.find((l) => l.includes('first visual sample')), /sinceFollowStartMs=\d+/);
  await tracker.stopFollow({ restoreHw: false });
  assert.equal(tracker.visual.firstSampleLogged, false);
  assert.equal(tracker.visual.viewer, null);
});

await test('state exposes Frigate frame ages and the measured Frigate lag (ignores bogus frame times)', async () => {
  const { tracker, clock } = await setup();
  tracker.objects.get('p1').frameAt = clock.now() - 1234;
  assert.equal(tracker.getState().objects[0].frameAgeMs, 1234);
  tracker.objects.get('p1').frameAt = null;
  assert.equal(tracker.getState().objects[0].frameAgeMs, null);
  tracker._noteFrigateLag(clock.now() + 50, clock.now());
  tracker._noteFrigateLag(clock.now() - 60_000, clock.now());
  assert.equal(tracker.getState().visualFollow.frigateLagMs, null);
  tracker._noteFrigateLag(clock.now() - 1000, clock.now());
  tracker._noteFrigateLag(clock.now() - 1500, clock.now());
  assert.equal(tracker.getState().visualFollow.frigateLagMs, 1100);
});

await test('moves the tracker did not command open a zero-shift reset epoch (viewers drop history and lock)', async () => {
  const { tracker, clock } = await setup();
  const t2 = new FrigatePersonTracker(Object.assign(makePtz(), { onMotion: null }), {
    frigateDisabled: true, now: clock.now, log: () => {}, visualFollow: { enabled: true },
  });
  assert.equal(typeof t2.ptz.onMotion, 'function', 'tracker observes the PTZ motor commands');
  t2.ptz.onMotion({ settleMs: 2500, follow: false });
  const st = t2.getState().visualFollow;
  assert.equal(st.motionSeq, 1);
  assert.equal(st.motionReset, true);
  assert.equal(st.motionXDeg, 0);
  assert.equal(st.settleMs, 2500);
  t2.ptz.onMotion({ settleMs: 700, follow: true });
  assert.equal(t2.getState().visualFollow.motionSeq, 1, 'follow steps are already their own epoch');
  const off = new FrigatePersonTracker(Object.assign(makePtz(), { onMotion: null }), {
    frigateDisabled: true, now: clock.now, log: () => {}, visualFollow: { enabled: false },
  });
  off.ptz.onMotion({ settleMs: 2500, follow: false });
  assert.equal(off.getState().visualFollow.motionSeq, 0, 'VISUAL_FOLLOW=0: nothing changes');
  // A pending visual sample from before an external move is never used
  clock.advance(1000);
  tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5]));
  assert.ok(tracker.visual.sample);
  tracker._noteCameraMotion({ settleMs: 700 });
  assert.equal(tracker.visual.sample, null);
});

await test('leader change drops the old report; heartbeat reports for another target are ignored', async () => {
  const { tracker, clock } = await setup();
  tracker.ingestVisualBox('A', hb({ motionSeq: 0, seeded: false, seedPending: false }));
  assert.equal(tracker.visual.viewer.seeded, false);
  clock.advance(800);
  tracker.ingestVisualBox('B', hb({ motionSeq: 0 }));
  assert.equal(tracker.visual.viewer, null, 'B sends no report: old-page behaviour, not A\'s');
  tracker.ingestVisualBox('B', hb({ motionSeq: 0, targetId: 'someone-else', seeded: false }));
  assert.equal(tracker.visual.viewer, null);
  assert.equal(tracker.getState().visualFollow.minConfidence, 0.5, 'threshold shared with viewers');
});

await test('tracking/not-tracking journal lines are limited to one per second (confidence near the threshold)', async () => {
  const { tracker, clock, logs } = await setup();
  clock.advance(1000);
  const rf = { seeded: true, seedTries: 1, seedOk: 1 };
  for (let i = 0; i < 20; i++) {
    clock.advance(100);
    tracker.ingestVisualBox(1, vis([0.47, 0.3, 0.1, 0.5], { confidence: i % 2 ? 0.48 : 0.52, ...rf }));
  }
  const lines = logs.filter((l) => /viewer#1 (tracking|not tracking)/.test(l)).length;
  assert.ok(lines >= 1 && lines <= 3, `${lines} lines in 2 s`);
});

console.log(`PASS visual follow controller tests (${passed})`);
