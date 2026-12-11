#!/usr/bin/env node
/**
 * Offline unit tests for hub/follow_engine.mjs — synthetic RGBA frames only, zero network I/O.
 *
 *  - color signatures + similarity (same clothes match, different clothes don't)
 *  - MeanShiftTracker follows a moving person from pixels alone and loses confidence when they leave
 *  - CrossCameraFollower: find, exit handoff, appearance re-ID among several people, face sub-label identity,
 *    same-camera re-acquire on detector ID change, anti-flap hysteresis, visual keep-alive, lost state.
 */

import assert from 'node:assert/strict';
import {
  computeSignature,
  signatureSimilarity,
  blendSignature,
  MeanShiftTracker,
  CrossCameraFollower,
  edgeOf,
  clampBox,
  SIGNATURE_LENGTH,
} from '../follow_engine.mjs';

const W = 240;
const H = 135;

function makeFrame(bg = [60, 120, 60]) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = bg[0];
    data[i * 4 + 1] = bg[1];
    data[i * 4 + 2] = bg[2];
    data[i * 4 + 3] = 255;
  }
  return { data, width: W, height: H };
}

function paintRect(frame, box, rgb) {
  const x0 = Math.max(0, Math.round(box[0] * W));
  const y0 = Math.max(0, Math.round(box[1] * H));
  const x1 = Math.min(W, Math.round((box[0] + box[2]) * W));
  const y1 = Math.min(H, Math.round((box[1] + box[3]) * H));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 4;
      frame.data[i] = rgb[0];
      frame.data[i + 1] = rgb[1];
      frame.data[i + 2] = rgb[2];
    }
  }
}

/** Person = torso color on top half, legs color on bottom half. */
function paintPerson(frame, box, torso, legs) {
  paintRect(frame, [box[0], box[1], box[2], box[3] / 2], torso);
  paintRect(frame, [box[0], box[1] + box[3] / 2, box[2], box[3] / 2], legs);
}

const RED = [220, 40, 40];
const BLUE = [40, 60, 210];
const YELLOW = [230, 210, 40];
const BLACK = [20, 20, 20];
const PINK = [235, 120, 190];
const WHITE = [240, 240, 240];

function personSig(torso, legs, bg = [60, 120, 60]) {
  const f = makeFrame(bg);
  const box = [0.4, 0.2, 0.12, 0.6];
  paintPerson(f, box, torso, legs);
  return computeSignature(f, box);
}

// ==================== 1. Signatures ====================
{
  const a = personSig(RED, BLUE);
  const a2 = personSig(RED, BLUE, [90, 90, 90]); // same clothes, different background
  const b = personSig(YELLOW, BLACK);
  const c = personSig(BLUE, RED); // same colors, swapped torso/legs
  assert.equal(a.length, SIGNATURE_LENGTH);
  assert.ok(signatureSimilarity(a, a2) > 0.9, 'same clothes on different backgrounds must match');
  assert.ok(signatureSimilarity(a, b) < 0.2, 'different clothes must not match');
  assert.ok(signatureSimilarity(a, c) < 0.3, 'torso/legs split must distinguish swapped outfits');
  assert.equal(signatureSimilarity(a, null), null);
  assert.equal(computeSignature(makeFrame(), [0.5, 0.5, 0.001, 0.001]), null, 'degenerate box -> null');
  const blended = blendSignature(a, b, 0.5);
  const s = blended.slice(0, 40).reduce((x, y) => x + y, 0);
  assert.ok(Math.abs(s - 1) < 1e-4, 'blended signature halves stay normalized');
  assert.deepEqual(clampBox([-0.1, 0.2, 0.3, 0.5]).map((n) => Math.round(n * 100) / 100), [0, 0.2, 0.2, 0.5]);
  assert.equal(edgeOf([0.97, 0.3, 0.03, 0.4]), 'right');
  assert.equal(edgeOf([0.0, 0.3, 0.1, 0.4]), 'left');
  assert.equal(edgeOf([0.4, 0.3, 0.1, 0.4]), null);
  console.log('PASS color signatures + similarity');
}

// ==================== 2. Mean-shift visual tracker (no detector per frame) ====================
{
  const tracker = new MeanShiftTracker();
  let box = [0.2, 0.25, 0.08, 0.5];
  const f0 = makeFrame();
  paintPerson(f0, box, RED, BLUE);
  paintPerson(f0, [0.75, 0.25, 0.08, 0.5], YELLOW, BLACK); // a distractor of different colors
  assert.equal(tracker.init(f0, box), true);
  // Walk right 1.2% of the frame width per step for 40 steps; tracker never sees a detection.
  for (let step = 1; step <= 40; step++) {
    box = [0.2 + step * 0.012, 0.25, 0.08, 0.5];
    const f = makeFrame();
    paintPerson(f, box, RED, BLUE);
    paintPerson(f, [0.75, 0.25, 0.08, 0.5], YELLOW, BLACK);
    const res = tracker.update(f);
    assert.ok(res, 'tracker returns a result');
  }
  const tc = tracker.box[0] + tracker.box[2] / 2;
  const truth = box[0] + box[2] / 2;
  assert.ok(Math.abs(tc - truth) < 0.03, `tracker center ${tc.toFixed(3)} should follow truth ${truth.toFixed(3)}`);
  assert.ok(tracker.confidence > 0.7, `confidence stays high while visible (${tracker.confidence.toFixed(2)})`);

  // Person leaves the frame -> confidence collapses (exit signal)
  const empty = makeFrame();
  paintPerson(empty, [0.75, 0.25, 0.08, 0.5], YELLOW, BLACK);
  const gone = tracker.update(empty);
  assert.ok(gone.confidence < 0.25, `confidence must drop when the person is gone (${gone.confidence.toFixed(2)})`);

  // Detector correction: far box snaps & reseeds
  const f2 = makeFrame();
  paintPerson(f2, [0.1, 0.25, 0.08, 0.5], RED, BLUE);
  assert.equal(tracker.correct(f2, [0.1, 0.25, 0.08, 0.5]), true);
  assert.ok(Math.abs(tracker.box[0] - 0.1) < 0.01 && tracker.confidence > 0.9, 'far detection reseeds tracker');
  console.log('PASS mean-shift visual tracker follows, loses on exit, reseeds on detection');
}

// ==================== 3. Cross-camera follower ====================
const sigRB = personSig(RED, BLUE);
const sigRB2 = personSig(RED, BLUE, [100, 100, 110]);
const sigYK = personSig(YELLOW, BLACK);
const sigPW = personSig(PINK, WHITE);

function person(id, box, extra = {}) {
  return { id, label: 'person', score: 82, box, ...extra };
}

// 3a. Find -> lock most prominent person, preferring the hero camera
{
  const f = new CrossCameraFollower({ cameraIds: ['back-deck', 'tapo-c660'] });
  let t = 0;
  assert.equal(f.start({ preferCamera: 'tapo-c660' }, t), false);
  assert.equal(f.getState().status, 'finding');
  f.ingest('back-deck', [person('a', [0.3, 0.3, 0.1, 0.4])], (t += 100));
  f.ingest('tapo-c660', [person('b', [0.3, 0.3, 0.09, 0.38])], t);
  const ev = f.tick(t);
  assert.equal(f.getState().status, 'locked');
  assert.equal(f.getState().cameraId, 'tapo-c660', 'similar-size people: preferred (hero) camera wins');
  assert.ok(ev.some((e) => e.type === 'lock'));
  // Non-person labels and unknown cameras are ignored
  f.ingest('front-door', [person('z', [0.1, 0.1, 0.5, 0.5])], t);
  f.ingest('back-deck', [{ id: 'dog1', label: 'dog', score: 90, box: [0.1, 0.1, 0.3, 0.3] }], t);
  assert.equal(f.listPeople().length, 1);
  console.log('PASS find + lock (hero preference, label/camera filtering)');
}

// 3b. Exit right on the garden cam -> appears on C660 -> auto switch; picks the matching outfit of two people
{
  const f = new CrossCameraFollower({ cameraIds: ['back-deck', 'tapo-c660'], links: [['back-deck', 'tapo-c660']] });
  let t = 1000;
  // A visitor in yellow is already standing on the C660 the whole time.
  f.ingest('tapo-c660', [person('visitor', [0.6, 0.2, 0.1, 0.5])], t);
  f.setSignature('tapo-c660', 'visitor', sigYK, t);
  f.ingest('back-deck', [person('runner1', [0.4, 0.3, 0.08, 0.4])], t);
  f.setSignature('back-deck', 'runner1', sigRB, t);
  assert.equal(f.start({ cameraId: 'back-deck', objectId: 'runner1' }, t), true);
  f.tick(t);
  assert.equal(f.getState().hasAppearance, true);

  // Runner walks right; visual tracker follows them to the edge, then loses them.
  for (let i = 1; i <= 10; i++) {
    t += 100;
    f.ingestVisual('back-deck', { box: [0.4 + i * 0.055, 0.3, 0.08, 0.4], confidence: 0.9 }, t);
    assert.equal(f.tick(t).filter((e) => e.type === 'switch').length, 0);
  }
  assert.equal(f.getState().status, 'locked');
  // Out of frame: Frigate still lists the stale box for seconds, but the tracker confidence collapses.
  for (let i = 0; i < 10; i++) {
    t += 100;
    f.ingestVisual('back-deck', { box: [0.93, 0.3, 0.08, 0.4], confidence: 0.1 }, t);
    f.tick(t);
  }
  assert.equal(f.getState().status, 'searching', 'exit at edge + lost visual -> searching');
  assert.equal(f.getState().exitSide, 'right');

  // Runner enters the C660 view (new Frigate id) while the visitor is still there.
  t += 400;
  f.ingest('tapo-c660', [person('visitor', [0.6, 0.2, 0.1, 0.5]), person('runner2', [0.0, 0.3, 0.07, 0.4])], t);
  f.setSignature('tapo-c660', 'runner2', sigRB2, t);
  const ev = f.tick(t);
  const sw = ev.find((e) => e.type === 'switch');
  assert.ok(sw, 'must emit a camera switch');
  assert.equal(sw.from, 'back-deck');
  assert.equal(sw.to, 'tapo-c660');
  assert.equal(f.getState().objectId, 'runner2', 'must follow the matching outfit, not the visitor');
  assert.equal(f.getState().status, 'locked');
  console.log(`PASS exit handoff back-deck -> tapo-c660 (reason=${sw.reason}) with appearance re-ID among 2 people`);

  // Anti-flap: a new red/blue person popping up back on the garden right away must not bounce the view
  // while the runner is still visible on the C660.
  t += 200;
  f.ingest('back-deck', [person('runner1', [0.93, 0.3, 0.07, 0.4]), person('ghost', [0.5, 0.3, 0.08, 0.4])], t);
  f.setSignature('back-deck', 'ghost', sigRB, t);
  f.ingest('tapo-c660', [person('visitor', [0.6, 0.2, 0.1, 0.5]), person('runner2', [0.05, 0.3, 0.07, 0.4])], t);
  assert.equal(f.tick(t).filter((e) => e.type === 'switch').length, 0, 'no switching while target is visible');
  assert.equal(f.getState().cameraId, 'tapo-c660');
  console.log('PASS no switch while target visible (anti-flap)');
}

// 3c. Face sub-label identity beats appearance; a recognized *different* person is rejected
{
  const f = new CrossCameraFollower({ cameraIds: ['back-deck', 'tapo-c660'] });
  let t = 0;
  f.ingest('back-deck', [person('k', [0.4, 0.3, 0.1, 0.4], { sub_label: 'Person A' })], t);
  f.start({ cameraId: 'back-deck', objectId: 'k' }, t);
  f.tick(t);
  // Runner leaves (Frigate drops the object, no visual tracker running)
  t += 100;
  f.ingest('back-deck', [], t);
  t += 1600;
  f.tick(t);
  assert.equal(f.getState().status, 'searching');
  t += 100;
  f.ingest('tapo-c660', [
    person('other', [0.2, 0.3, 0.12, 0.5], { sub_label: 'Person B' }),
  ], t);
  assert.equal(f.tick(t).filter((e) => e.type === 'switch').length, 0, 'recognized different person is rejected');
  t += 100;
  f.ingest('tapo-c660', [
    person('other', [0.2, 0.3, 0.12, 0.5], { sub_label: 'Person B' }),
    person('k2', [0.6, 0.3, 0.05, 0.3], { sub_label: ['Person A', 0.93] }),
  ], t);
  const sw = f.tick(t).find((e) => e.type === 'switch');
  assert.ok(sw && sw.to === 'tapo-c660' && sw.reason === 'identity');
  assert.equal(f.getState().objectId, 'k2');
  console.log('PASS face sub-label identity handoff + rejection of other recognized people');
}

// 3d. Same-camera re-acquire after detector ID change; distant pre-existing person ignored
{
  const f = new CrossCameraFollower({ cameraIds: ['back-deck', 'tapo-c660'] });
  let t = 0;
  f.ingest('back-deck', [person('p1', [0.3, 0.3, 0.1, 0.4]), person('far', [0.8, 0.3, 0.1, 0.4])], t);
  f.setSignature('back-deck', 'far', sigPW, t);
  f.start({ cameraId: 'back-deck', objectId: 'p1' }, t);
  f.tick(t);
  t += 200;
  f.ingest('back-deck', [person('far', [0.8, 0.3, 0.1, 0.4])], t); // p1 dropped (occlusion)
  t += 1600;
  f.tick(t);
  assert.equal(f.getState().status, 'searching');
  assert.equal(f.getState().objectId, 'p1', 'distant pre-existing person is not adopted');
  t += 300;
  f.ingest('back-deck', [person('far', [0.8, 0.3, 0.1, 0.4]), person('p1b', [0.33, 0.3, 0.1, 0.4])], t);
  const ev = f.tick(t);
  assert.ok(ev.some((e) => e.type === 'reacquire'));
  assert.ok(!ev.some((e) => e.type === 'switch'));
  assert.equal(f.getState().objectId, 'p1b');
  console.log('PASS same-camera re-acquire on detector ID change');
}

// 3e. Visual keep-alive when the detector misses the person (no TPU, weak CPU detector)
{
  const f = new CrossCameraFollower({ cameraIds: ['back-deck', 'tapo-c660'] });
  let t = 0;
  f.ingest('back-deck', [person('p', [0.4, 0.3, 0.1, 0.4])], t);
  f.start({ cameraId: 'back-deck', objectId: 'p' }, t);
  t += 100;
  f.ingest('back-deck', [], t); // detector misses them for a long stretch
  for (let i = 0; i < 50; i++) {
    t += 100;
    f.ingestVisual('back-deck', { box: [0.4 + i * 0.002, 0.3, 0.1, 0.4], confidence: 0.8 }, t);
    f.tick(t);
  }
  assert.equal(f.getState().status, 'locked', 'visual tracker alone keeps the lock');
  assert.ok(f.getState().box[0] > 0.45, 'state box follows the visual tracker');
  console.log('PASS visual tracker keeps lock without detections');

  // ...but only for a bounded time: a tracker latched onto background must not block the handoff forever.
  for (let i = 0; i < 60; i++) {
    t += 100;
    f.ingestVisual('back-deck', { box: [0.5, 0.3, 0.1, 0.4], confidence: 0.9 }, t);
    f.tick(t);
  }
  assert.equal(f.getState().status, 'searching', 'visual-only presence expires after visualOnlyMs');
  f.ingest('tapo-c660', [person('n', [0.02, 0.3, 0.1, 0.4])], (t += 100));
  f.ingestVisual('back-deck', { box: [0.5, 0.3, 0.1, 0.4], confidence: 0.9 }, t);
  const ev = f.tick(t);
  assert.ok(ev.some((e) => e.type === 'switch' && e.to === 'tapo-c660'), 'hands off despite a confident stale tracker');
  console.log('PASS visual-only keep-alive is bounded (no stuck lock on a drifted tracker)');
}

// 3f. Lost state: after lostAfterMs only strong identity evidence re-locks
{
  const f = new CrossCameraFollower({ cameraIds: ['back-deck', 'tapo-c660'], options: { lostAfterMs: 5000 } });
  let t = 0;
  f.ingest('back-deck', [person('p', [0.4, 0.3, 0.1, 0.4])], t);
  f.setSignature('back-deck', 'p', sigRB, t);
  f.start({ cameraId: 'back-deck', objectId: 'p' }, t);
  t += 100;
  f.ingest('back-deck', [], t);
  t += 6000;
  const ev = f.tick(t);
  assert.ok(ev.some((e) => e.type === 'lost'));
  assert.equal(f.getState().status, 'lost');
  t += 100;
  f.ingest('tapo-c660', [person('stranger', [0.4, 0.3, 0.1, 0.4])], t); // no appearance info, lone person
  assert.equal(f.tick(t).length, 0, 'lost: anonymous lone person is not adopted');
  f.setSignature('tapo-c660', 'stranger', sigRB2, t);
  t += 100;
  const ev2 = f.tick(t);
  assert.ok(ev2.some((e) => e.type === 'switch' && e.reason === 'identity'), 'lost: strong appearance match re-locks');
  console.log('PASS lost state requires identity evidence');
}

// 3g. Hysteresis: two quick handoffs are rate-limited; stale objects expire
{
  const f = new CrossCameraFollower({ cameraIds: ['a', 'b'], options: { minSwitchIntervalMs: 3000 } });
  let t = 0;
  f.ingest('a', [person('p', [0.4, 0.3, 0.1, 0.4])], t);
  f.start({ cameraId: 'a', objectId: 'p' }, t);
  t += 100;
  f.ingest('a', [], t);
  t += 1600;
  f.ingest('b', [person('q', [0.0, 0.3, 0.1, 0.4])], t);
  assert.ok(f.tick(t).some((e) => e.type === 'switch' && e.to === 'b'));
  t += 100;
  f.ingest('b', [], t);
  t += 1600; // only 1.7 s after the first switch
  f.ingest('a', [person('r', [0.95, 0.3, 0.05, 0.4])], t);
  assert.equal(f.tick(t).filter((e) => e.type === 'switch').length, 0, 'second switch held by hysteresis');
  t += 1500;
  f.ingest('a', [person('r', [0.9, 0.3, 0.05, 0.4])], t);
  assert.ok(f.tick(t).some((e) => e.type === 'switch' && e.to === 'a'), 'switch allowed after the interval');
  // Expiry: a camera that stops reporting drops its objects
  t += 7000;
  f.tick(t);
  assert.equal(f.listPeople().length, 0);
  f.stop();
  assert.equal(f.getState().status, 'idle');
  console.log('PASS switch hysteresis + stale object expiry + stop');
}

console.log('ALL follow_engine tests passed');

// ==================== 4. Regressions ====================
{
  // Tracker refuses to lock onto a person indistinguishable from the background (would never "lose" them).
  const t = new MeanShiftTracker();
  const f = makeFrame([30, 30, 30]);
  paintPerson(f, [0.4, 0.3, 0.1, 0.4], [32, 32, 32], [28, 28, 28]);
  assert.equal(t.init(f, [0.4, 0.3, 0.1, 0.4]), false, 'no-contrast target is not trackable');
  assert.equal(t.ready, false);

  // Re-selecting a different person must not inherit the previous person's appearance model / face label.
  const fl = new CrossCameraFollower({ cameraIds: ['a', 'b'] });
  fl.ingest('a', [person('p', [0.1, 0.3, 0.1, 0.4], { sub_label: 'Person A' }), person('q', [0.6, 0.3, 0.1, 0.4])], 0);
  fl.setSignature('a', 'p', sigRB, 0);
  fl.start({ cameraId: 'a', objectId: 'p' }, 0);
  fl.tick(0);
  fl.start({ cameraId: 'a', objectId: 'q' }, 100);
  const st = fl.getState();
  assert.equal(st.objectId, 'q');
  assert.equal(st.subLabel, null, 'new selection must not inherit sub_label');
  assert.equal(st.hasAppearance, false, 'new selection must not inherit appearance model');
  console.log('PASS regressions: no-contrast tracker refusal, clean re-selection');
}
console.log('ALL follow_engine regression tests passed');

{
  // A stale detector box far from a confidently tracked person must not yank the tracker back.
  const t = new MeanShiftTracker();
  const f0 = makeFrame();
  paintPerson(f0, [0.3, 0.25, 0.08, 0.5], RED, BLUE);
  t.init(f0, [0.3, 0.25, 0.08, 0.5]);
  let x = 0.3;
  let f = f0;
  for (let i = 0; i < 8; i++) {
    x += 0.03;
    f = makeFrame();
    paintPerson(f, [x, 0.25, 0.08, 0.5], RED, BLUE);
    t.update(f);
  }
  assert.equal(t.correct(f, [0.3, 0.25, 0.08, 0.5]), false, 'stale far detection ignored');
  assert.ok(Math.abs(t.box[0] - x) < 0.02, 'tracker stays on the person');
  // ...but a far detection that does contain the person (tracker drifted) re-seeds it
  const f2 = makeFrame();
  paintPerson(f2, [0.1, 0.25, 0.08, 0.5], RED, BLUE);
  t.update(f2);
  assert.equal(t.correct(f2, [0.1, 0.25, 0.08, 0.5]), true);
  assert.ok(Math.abs(t.box[0] - 0.1) < 0.01);
  console.log('PASS stale detection rejection / genuine re-seed');
}

{
  // Fast runner: 1.2 box-widths per update (e.g. a missed 10 Hz tick while a person sprints)
  const t = new MeanShiftTracker();
  let x = 0.15;
  const f0 = makeFrame();
  paintPerson(f0, [x, 0.25, 0.06, 0.5], RED, BLUE);
  paintPerson(f0, [0.02, 0.25, 0.06, 0.5], YELLOW, BLACK);
  assert.equal(t.init(f0, [x, 0.25, 0.06, 0.5]), true);
  for (let i = 0; i < 9; i++) {
    x += 0.072;
    const f = makeFrame();
    paintPerson(f, [x, 0.25, 0.06, 0.5], RED, BLUE);
    paintPerson(f, [0.02, 0.25, 0.06, 0.5], YELLOW, BLACK);
    t.update(f);
    assert.ok(t.confidence > 0.6, `fast runner step ${i}: confidence ${t.confidence.toFixed(2)}`);
  }
  assert.ok(Math.abs(t.box[0] - x) < 0.02, `fast runner tracked (tracker ${t.box[0].toFixed(3)} vs ${x.toFixed(3)})`);
  console.log('PASS fast runner (1.2 box-widths/update) tracked via velocity prediction + wide first iteration');
}

{
  // Coarse re-acquire after a gap longer than mean-shift's reach (e.g. a camera move between frames)
  const t = new MeanShiftTracker();
  const f0 = makeFrame();
  paintPerson(f0, [0.3, 0.25, 0.06, 0.5], RED, BLUE);
  assert.equal(t.init(f0, [0.3, 0.25, 0.06, 0.5]), true);
  const f1 = makeFrame();
  paintPerson(f1, [0.45, 0.28, 0.06, 0.5], RED, BLUE);
  const conf = t.search(f1, 0.2, 0.08);
  assert.ok(conf > 0.6, `search confidence ${conf.toFixed(2)}`);
  assert.ok(Math.abs(t.box[0] - 0.45) < 0.035, `found at ${t.box[0].toFixed(3)}`);
  const empty = makeFrame();
  t.init(f0, [0.3, 0.25, 0.06, 0.5]);
  assert.ok(t.search(empty, 0.2, 0.08) < 0.4, 'nothing to find -> low confidence');
  assert.equal(new MeanShiftTracker().search(f1), 0, 'unseeded tracker: no-op');
  // Two similar people: the one at the predicted position keeps the lock
  const f2 = makeFrame();
  paintPerson(f2, [0.3, 0.25, 0.06, 0.5], RED, BLUE);
  paintPerson(f2, [0.42, 0.25, 0.06, 0.5], RED, BLUE);
  t.init(f0, [0.3, 0.25, 0.06, 0.5]);
  t.search(f2, 0.2, 0.08);
  assert.ok(Math.abs(t.box[0] - 0.3) < 0.01, `kept the predicted person (${t.box[0].toFixed(3)})`);
  console.log('PASS coarse search re-acquires a displaced person and reports low confidence when absent');
}
