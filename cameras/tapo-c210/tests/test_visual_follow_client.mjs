/**
 * Viewer-side visual follow controller unit tests (visual_follow_client.mjs; offline, fake clock and frames).
 * The end-to-end behaviour on a simulated walk is in test_visual_walk_sim.mjs.
 */

import assert from 'node:assert/strict';
import { VisualFollowClient, wantsVisualFollow } from '../visual_follow_client.mjs';
import { MeanShiftTracker } from '../../../hub/follow_engine.mjs';

const W = 128;
const H = 72;
/** Flat green frame with a red/blue person box at x (normalized). */
function frame(px, { camo = false } = {}) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let c = [60 + ((x * 7 + y * 3) % 12), 120 + ((x * 5) % 14), 45];
      if (!camo && x >= px * W && x < (px + 0.08) * W && y >= 0.3 * H && y < 0.75 * H) c = y < 0.5 * H ? [205, 35, 45] : [35, 45, 150];
      data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
    }
  }
  return { data, width: W, height: H };
}

function harness({ camo = false } = {}) {
  let t = 10_000;
  let seq = 0;
  let personX = 0.3;
  const sent = [];
  const client = new VisualFollowClient({
    MeanShiftTracker,
    frameInfo: () => ({ seq, ageMs: 0 }),
    grab: () => frame(personX, { camo }),
    send: (m) => { sent.push(m); return true; },
    now: () => t,
  });
  return {
    client,
    sent,
    tick(ms = 100) { t += ms; seq++; client.step(); },
    setX(x) { personX = x; },
    get now() { return t; },
  };
}

const base = (extra = {}) => ({
  visualFollow: { enabled: true, motionSeq: 0, motionXDeg: 0, motionYDeg: 0, settleMs: 0, motionAgeMs: null, motionReset: false, targetBoxFresh: true },
  follow: null,
  objects: [],
  ...extra,
});
const person = (x, frameAgeMs) => ({ id: 'p1', label: 'person', box: [x, 0.3, 0.08, 0.45], frameAgeMs });

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

await test('wantsVisualFollow: only an enabled, software (non-NPU) follow', () => {
  assert.equal(wantsVisualFollow(base()), false);
  assert.equal(wantsVisualFollow(base({ follow: { id: 'p1', status: 'locked' } })), true);
  assert.equal(wantsVisualFollow(base({ follow: { id: 'p1', status: 'npu-handoff' } })), false);
  assert.equal(wantsVisualFollow({ ...base({ follow: { id: 'p1', status: 'locked' } }), visualFollow: { enabled: false } }), false);
});

await test('disabled server: not running, no capture, no messages', () => {
  const h = harness();
  h.client.sync({ ...base(), visualFollow: { enabled: false } });
  assert.equal(h.client.running, false);
  for (let i = 0; i < 10; i++) h.tick();
  assert.equal(h.client.history.length, 0);
  assert.equal(h.sent.length, 0);
});

await test('idle history: 4 Hz with nobody in view, every frame once a person is listed, ~3 s kept, nothing sent', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 20; i++) h.tick(); // 2 s at 10 Hz
  const idle = h.client.history.length;
  assert.ok(idle >= 7 && idle <= 9, `idle frames ${idle}`);
  h.client.sync(base({ objects: [person(0.3, 500)] }));
  for (let i = 0; i < 40; i++) h.tick();
  assert.ok(h.client.history.every((e) => h.now - e.t <= 3000), 'bounded to historyMs');
  assert.ok(h.client.history.length >= 28, `armed frames ${h.client.history.length}`);
  assert.equal(h.sent.length, 0, 'no reports without a follow');
});

await test('follow started on a lagged box seeds on the matching history frame and reports the live position', () => {
  const h = harness();
  h.client.sync(base({ objects: [] }));
  for (let i = 0; i < 12; i++) { h.setX(0.3 + i * 0.01); h.tick(); } // walker moves 0.1 frame/s... per 100 ms 0.01
  // Frigate box describes the frame from 1000 ms ago (x = 0.3 + 0.02)
  const s = base({ follow: { id: 'p1', status: 'locked', startedAt: 1 }, objects: [person(0.32, 1000)] });
  h.client.sync(s);
  assert.equal(h.client.ready, true, 'seeded at once from history');
  assert.equal(h.client.alignedSeeds, 1);
  h.setX(0.42); h.tick();
  const last = h.sent.filter((m) => m.box).at(-1);
  assert.ok(last, 'reported a box');
  assert.ok(Math.abs(last.box[0] - 0.42) < 0.03, `tracks live x ${last.box[0]}`);
  assert.ok(last.vx > 0.05, `walking speed reported ${last.vx}`);
});

await test('a box captured while the camera was turning is not matched to any frame', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 10; i++) h.tick();
  const f = { id: 'p1', status: 'locked', startedAt: 1 };
  const moving = (motionAgeMs, objects) => base({
    follow: f, objects, visualFollow: { ...base().visualFollow, motionSeq: 1, motionXDeg: 20, settleMs: 640, motionAgeMs },
  });
  // A 20 deg move dispatched now: settles 640 ms later (+250 ms video latency)
  h.client.sync(moving(0, []));
  for (let i = 0; i < 12; i++) h.tick();
  // 1200 ms after the move: a box whose frame is 900 ms old was captured 300 ms into the turn
  h.client.sync(moving(1200, [person(0.31, 900)]));
  assert.equal(h.client.ready, false);
  assert.equal(h.client.seedFail, 'box-in-motion');
  // ... while one captured 1000 ms into it (settled) seeds
  h.client.sync(moving(1200, [person(0.32, 200)]));
  assert.equal(h.client.ready, true);
});

await test('heartbeats report tracking state; contrast failures stop claiming a pending seed', () => {
  const h = harness({ camo: true });
  h.client.sync(base());
  for (let i = 0; i < 12; i++) h.tick();
  const f = { id: 'p1', status: 'locked', startedAt: 1 };
  for (let k = 0; k < 3; k++) {
    h.client.sync(base({ follow: f, objects: [person(0.3 + k * 0.01, 300)] }));
    h.tick(300);
  }
  const beats = h.sent.filter((m) => m.box === null);
  assert.ok(beats.length >= 2);
  assert.ok(beats.every((m) => m.seeded === false));
  assert.equal(h.client.seedFail, 'contrast');
  h.client.sync(base({ follow: f, objects: [person(0.4, 300)] }));
  h.tick(300);
  assert.equal(h.sent.filter((m) => m.box === null).at(-1).seedPending, false, 'stops asking the server to wait');
});

await test('a still person (identical box) re-seeds from a new Frigate frame after the lock is lost', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 12; i++) h.tick();
  const f = { id: 'p1', status: 'locked', startedAt: 1 };
  h.client.sync(base({ follow: f, objects: [{ ...person(0.3, 200), frameAt: 111 }] }));
  assert.equal(h.client.ready, true);
  h.client._resetTracker(); // lock lost (e.g. across a move)
  h.client.sync(base({ follow: f, objects: [{ ...person(0.3, 250), frameAt: 111 }] }));
  assert.equal(h.client.ready, false, 'same Frigate frame is not reused');
  h.client.sync(base({ follow: f, objects: [{ ...person(0.3, 200), frameAt: 611 }] }));
  assert.equal(h.client.ready, true, 'same box, new frame: seeds again');
});

await test('camera auto-track on: no frame history (the camera may turn by itself)', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 12; i++) h.tick();
  assert.ok(h.client.history.length > 0);
  h.client.sync({ ...base(), hwAutoTrack: true });
  assert.equal(h.client.history.length, 0);
  for (let i = 0; i < 30; i++) h.tick(); // 3 s with no further state push
  assert.ok(h.client.history.length > 0 && h.client.history.every((e) => !e.stable), 'never settled while it may move');
  h.client.sync(base());
  for (let i = 0; i < 20; i++) h.tick();
  assert.ok(h.client.history.some((e) => e.stable), 'settled again 1.5 s after auto-track is off');
});

await test('stopping and restarting a follow mid-move never treats the turning frames as settled', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 10; i++) h.tick();
  const f1 = { id: 'p1', status: 'locked', startedAt: 1 };
  const vf = (extra) => ({ ...base().visualFollow, ...extra });
  h.client.sync(base({ follow: f1, objects: [person(0.3, 200)], visualFollow: vf({ motionSeq: 1, motionXDeg: 20, settleMs: 640, motionAgeMs: 0 }) }));
  const settledAt = h.client.pauseUntil;
  h.tick(200);
  h.client.sync(base({ objects: [person(0.3, 200)], visualFollow: vf({ motionSeq: 1, motionXDeg: 20, settleMs: 640, motionAgeMs: 200 }) }));
  for (let i = 0; i < 4; i++) h.tick(100); // still turning
  assert.ok(h.client.history.filter((e) => e.t < settledAt).every((e) => !e.stable), 'turning frames not settled');
  const f2 = { id: 'p2', status: 'locked', startedAt: 2 };
  h.client.sync(base({ follow: f2, objects: [{ ...person(0.31, 300), id: 'p2' }], visualFollow: vf({ motionSeq: 1, motionXDeg: 20, settleMs: 640, motionAgeMs: 600 }) }));
  assert.equal(h.client.ready, false, 'a box captured mid-turn does not seed');
});

await test('frigateToViewMs from the server shifts which frame a box is matched to; seedOffsetMs is reported', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 12; i++) { h.setX(0.2 + i * 0.02); h.tick(); }
  const f = { id: 'p1', status: 'locked', startedAt: 1 };
  // Box from the frame 600 ms ago (x = 0.2 + 6*0.02), but Frigate stamps it 300 ms early: calibrate +300
  const st = base({ follow: f, objects: [{ ...person(0.32, 900), frameAt: 5 }] });
  st.visualFollow.frigateToViewMs = 300;
  h.client.sync(st);
  assert.equal(h.client.ready, true);
  assert.ok(Math.abs(h.client.seedOffsetMs) <= 100, `offset ${h.client.seedOffsetMs}`);
  h.tick();
  const msg = h.sent.filter((m) => m.box).at(-1);
  assert.equal(msg.seedOffsetMs, h.client.seedOffsetMs);
  assert.equal(typeof msg.seeded, 'boolean');
});

await test('a box with no frame time inside its post-move window is not claimed as a pending seed', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 10; i++) h.tick();
  const f = { id: 'p1', status: 'locked', startedAt: 1 };
  const st = base({ follow: f, objects: [{ id: 'p1', label: 'person', box: [0.3, 0.3, 0.08, 0.45], frameAgeMs: null }],
    visualFollow: { ...base().visualFollow, motionSeq: 1, motionXDeg: 10, settleMs: 500, motionAgeMs: 0, targetBoxFresh: false } });
  h.client.sync(st);
  assert.equal(h.client._seedPending(), false, 'inside the window: cannot be used yet');
});

await test('"tracking" in heartbeats uses the server threshold (no report/sample disagreement)', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 12; i++) h.tick();
  const f = { id: 'p1', status: 'locked', startedAt: 1 };
  const st = base({ follow: f, objects: [person(0.3, 200)] });
  st.visualFollow.minConfidence = 0.5;
  h.client.sync(st);
  assert.equal(h.client.ready, true);
  h.client.lastConfidence = 0.45;
  h.client.lastHeartbeatAt = -Infinity;
  h.client._heartbeat(h.now);
  assert.equal(h.sent.at(-1).seeded, false, '0.45 < server minConfidence 0.5');
});

await test('stop() keeps only settled current-pose history and clears the lock', () => {
  const h = harness();
  h.client.sync(base());
  for (let i = 0; i < 12; i++) h.tick();
  h.client.sync(base({ follow: { id: 'p1', status: 'locked', startedAt: 1 }, objects: [person(0.3, 200)] }));
  assert.equal(h.client.ready, true);
  h.client.sync(base({ objects: [person(0.3, 200)] }));
  assert.equal(h.client.active, false);
  assert.equal(h.client.ready, false);
  assert.ok(h.client.history.length > 0, 'history kept for the next follow');
});

console.log(`PASS visual follow client tests (${passed})`);
