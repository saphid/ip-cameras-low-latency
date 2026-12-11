/**
 * Walk simulation for the C210 fast person detector (offline, deterministic fake clock; see walk_sim_lib.mjs).
 *
 * Same scenario as test_visual_walk_sim.mjs (brisk walker, Frigate boxes at 2 fps ~1.1 s late, moves settling in
 * 490-800 ms), plus a simulated server-side detector: every person in each frame captured at 12 fps, reaching the
 * server 40 ms after capture and coming back as boxes 50 ms later (measured live: p50 46-50 ms, p90 75-79 ms), the
 * first one 200 ms after activation (GOP replay + first inference). Compared with the current branch (browser visual
 * follow, the viewer open) and with Frigate-only following.
 */

import assert from 'node:assert/strict';
import { simulateWalk } from './walk_sim_lib.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

const LIVE = { frigateLagMs: 1100 };
const sum = (r) => `fastSteps=${r.fast.steps} visualSteps=${r.v.visualSteps} frigateSteps=${r.v.frigateSteps} ` +
  `firstStepMs=${r.firstStepMs} firstFastMs=${r.firstFastMs} firstVisualMs=${r.firstVisualMs} ` +
  `inFrame=${r.inFrame.toFixed(2)} meanAbsDx=${r.meanAbsDx.toFixed(3)}`;
/** Mean |walker x - centre| over the last `ms` of the run (steady-state centring). */
const tailDx = (r, ms = 3000) => {
  const s = r.samples.slice(-Math.round(ms / 100));
  return s.reduce((a, x) => a + Math.abs(x - 0.5), 0) / s.length;
};

/** Every fast step turned the camera toward the walker (at the frame it was computed from), never toward someone else. */
function assertFastStepsTowardWalker(r) {
  for (const l of r.logs.filter((x) => x.includes('step src=fast'))) {
    const t = Number(l.split(' ')[0]);
    const xDeg = Number(l.match(/xDeg=(-?\d+)/)[1]);
    const w = r.world.personBox(t - 100);
    const wcx = w[0] + w[2] / 2;
    assert.ok(Math.sign(xDeg) === Math.sign(wcx - 0.5) || Math.abs(wcx - 0.5) < 0.1, `fast step ${xDeg} at ${t} not toward the walker (${wcx.toFixed(2)})`);
  }
}

let fast;
let visual;
let frigate;
await test('fast detector: first step ~260 ms after follow start (vs ~1 s visual), better centring, no Frigate step', async () => {
  fast = await simulateWalk({ controller: 'current', ...LIVE, fast: {} });
  visual = await simulateWalk({ controller: 'current', ...LIVE });
  frigate = await simulateWalk({ controller: 'none', ...LIVE });
  console.log(`    fast:     ${sum(fast)}`);
  console.log(`    visual:   ${sum(visual)}`);
  console.log(`    frigate:  ${sum(frigate)}`);
  assert.ok(fast.firstFastMs !== null && fast.firstFastMs <= 300, `first fast step after ${fast.firstFastMs} ms`);
  assert.equal(fast.firstStepMs, fast.firstFastMs, 'the first move of the follow is the fast step (Frigate first step skipped)');
  assert.ok(visual.firstVisualMs >= 800, `the current branch needs ${visual.firstVisualMs} ms`);
  assert.equal(fast.v.frigateSteps, 0);
  assert.equal(fast.v.visualSteps, 0, 'fast boxes win over the open viewer');
  assert.ok(fast.fast.steps >= 6);
  assert.ok(fast.inFrame >= 0.99);
  assert.ok(fast.meanAbsDx < visual.meanAbsDx - 0.03, `fast ${fast.meanAbsDx.toFixed(3)} < visual ${visual.meanAbsDx.toFixed(3)}`);
  assert.ok(tailDx(fast) < tailDx(visual), `steady state ${tailDx(fast).toFixed(3)} < ${tailDx(visual).toFixed(3)}`);
  assert.ok(fast.logs.some((l) => /steering source \w+ -> fast/.test(l)));
  assert.ok(fast.logs.some((l) => /first box sinceFollowStartMs=\d+/.test(l)));
  const vx = Number((fast.logs.filter((l) => l.includes('step src=fast')).at(-1) || '').match(/vx=([-\d.]+)/)?.[1]);
  assert.ok(Math.abs(vx - 14 / 85) < 0.04, `walking speed ${vx} ~ ${(14 / 85).toFixed(3)} frame widths/s`);
});

await test('fast detector works with no viewer open (server-side), across speeds, lags and first-step sizes', async () => {
  for (const o of [
    {},
    { startBoxCx: 0.8, personSpeedDegS: 10 },
    { startBoxCx: 0.45, personSpeedDegS: 20 },
    { startBoxCx: 0.6, frigateLagMs: 1500 },
    { startBoxCx: 0.3, personSpeedDegS: 25 }, // ~0.29 frame widths/s, the live burst peak
  ]) {
    const r = await simulateWalk({ controller: 'none', ...LIVE, fast: {}, ...o });
    const n = await simulateWalk({ controller: 'none', ...LIVE, ...o });
    console.log(`    ${JSON.stringify(o)}: ${sum(r)} | frigate-only meanAbsDx=${n.meanAbsDx.toFixed(3)} inFrame=${n.inFrame.toFixed(2)}`);
    // A walker already past the frame edge is out of the detector's view at first: its first frame (~260 ms) ends the
    // wait and Frigate's box steps then, i.e. at most ~260 ms (< firstWaitMs) later than Frigate-only (3 samples).
    const edge = o.startBoxCx === 0.8;
    assert.ok(r.firstFastMs !== null && r.firstFastMs <= (edge ? 1500 : 300), `first fast step ${r.firstFastMs}`);
    if (edge) assert.ok(r.firstStepMs <= 300, `first (Frigate) step after ${r.firstStepMs} ms`);
    assert.ok(r.inFrame >= Math.min(0.99, n.inFrame) - (edge ? 0.05 : 0), `in frame ${r.inFrame} vs ${n.inFrame}`);
    assert.ok(r.meanAbsDx < n.meanAbsDx, `centred better than Frigate-only (${r.meanAbsDx} vs ${n.meanAbsDx})`);
  }
});

await test('two people: a bystander near the stale Frigate box is never followed; a click seed starts at once', async () => {
  const others = [{ az0: 18, speedDegS: 0 }];
  const r = await simulateWalk({ controller: 'none', ...LIVE, fast: {}, others });
  console.log(`    bystander, follow by id: ${sum(r)} counts=${JSON.stringify(r.assoc.counts)}`);
  assert.ok(r.inFrame >= 0.99 && tailDx(r) < 0.2, 'walker kept centred');
  assert.ok(r.logs.some((l) => /target ambiguous/.test(l)), 'it waited instead of guessing');
  assert.ok(r.logs.some((l) => /frigate box seeded the fast track/.test(l)), 'Frigate box aligned on capture time seeded it');
  const c = await simulateWalk({ controller: 'none', ...LIVE, fast: {}, others, startArgs: { x: 0.86, y: 0.5 } });
  console.log(`    bystander, click seed:   ${sum(c)}`);
  assert.ok(c.firstFastMs <= 300 && c.inFrame >= 0.99 && tailDx(c) < 0.2);
});

await test('crossing person: different clothes, same clothes and no colour at all - never swaps targets', async () => {
  for (const o of [{}, { sig: 'same' }, { sig: 'same', nosig: true }]) {
    const others = [{ az0: 80, speedDegS: -14, ...(o.sig ? { sig: o.sig } : {}) }]; // crosses the walker ~1 s in
    const r = await simulateWalk({ controller: 'none', ...LIVE, fast: o.nosig ? { sigs: false } : {}, others });
    const lastOther = r.world.otherBoxes(r.samples.length * 100)[0];
    console.log(`    ${JSON.stringify(o)}: ${sum(r)} counts=${JSON.stringify(r.assoc.counts)}`);
    assert.ok(r.inFrame >= 0.99, `walker stayed in frame (${r.inFrame})`);
    assert.ok(tailDx(r) < 0.25, `walker centred at the end (${tailDx(r).toFixed(3)})`);
    assert.ok(Math.abs(lastOther[0] + lastOther[2] / 2 - 0.5) > 0.3, 'the other person is not the one centred');
    assertFastStepsTowardWalker(r);
  }
});

await test('missed or weak target next to a bystander (crop-only frames included): never steers to the bystander', async () => {
  // A bystander stands right where the walker passes; the detector misses the walker (or scores it below minScore)
  for (const o of [
    { fast: { missWalker: [2600, 4200] }, others: [{ az0: 44, speedDegS: 0 }] },
    { fast: { walkerScore: 0.36 }, others: [{ az0: 30, speedDegS: 0, sig: 'same' }] },
  ]) {
    const r = await simulateWalk({ controller: 'none', ...LIVE, ...o });
    console.log(`    ${JSON.stringify(o.fast)}: ${sum(r)} counts=${JSON.stringify(r.assoc.counts)}`);
    assertFastStepsTowardWalker(r);
    assert.ok(r.inFrame >= 0.95, `walker kept in frame (${r.inFrame})`);
    if (o.fast.walkerScore) assert.equal(r.fast.steps, 0, 'a target below minScore never steers, and never lets the bystander be taken as alone');
  }
});

await test('target never seen by the fast detector, a bystander alone in its view: no fast step at all', async () => {
  for (const o of [{ az0: 20, speedDegS: 0 }, { az0: 20, speedDegS: 0, sig: 'same' }, { az0: 20, speedDegS: 0, h: 0.2 }]) {
    const r = await simulateWalk({ controller: 'none', ...LIVE, fast: { missWalker: [0, 1e9] }, others: [o] });
    console.log(`    ${JSON.stringify(o)}: ${sum(r)} counts=${JSON.stringify(r.assoc.counts)}`);
    assertFastStepsTowardWalker(r);
    assert.equal(r.fast.steps, 0, 'never steered toward the bystander');
    assert.ok(r.v.frigateSteps >= 4, 'Frigate kept steering');
  }
});

await test('known limit: no colour at all, walker hidden while a never-seen bystander stands on its predicted spot', async () => {
  // Indistinguishable by position alone: the track takes the bystander, and Frigate's box of the followed object
  // (aligned on capture time, two agreeing boxes) corrects it about a second later. Real detections carry colour.
  const r = await simulateWalk({ controller: 'none', ...LIVE, fast: { missWalker: [2600, 4200], sigs: false }, others: [{ az0: 44, speedDegS: 0 }] });
  console.log(`    no colour + occlusion: ${sum(r)} counts=${JSON.stringify(r.assoc.counts)}`);
  assert.ok(r.assoc.counts.corrections >= 1, 'Frigate corrected the wrong lock');
  assert.ok(r.logs.some((l) => /frigate box (corrected|dropped) the fast track/.test(l)));
});

await test('detector dropout mid-follow: visual takes over, then fast resumes', async () => {
  const r = await simulateWalk({ controller: 'current', ...LIVE, fast: { drop: [3000, 5500] } });
  console.log(`    dropout: ${sum(r)}`);
  const srcAt = (t0, t1) => r.logs.filter((l) => { const t = Number(l.split(' ')[0]); return t >= t0 && t < t1 && l.includes('] step src='); });
  assert.ok(srcAt(3600, 5600).some((l) => /src=(visual|frigate)/.test(l)), 'fallback steps during the dropout');
  assert.ok(srcAt(5600, 9000).some((l) => /src=fast/.test(l)), 'fast steering resumed');
  assert.ok(r.inFrame >= 0.99);
});

await test('stale fast boxes (slow detector) never steer; the first step still waits only firstWaitMs', async () => {
  const r = await simulateWalk({ controller: 'none', ...LIVE, fast: { latencyMs: 400 } });
  console.log(`    slow detector: ${sum(r)}`);
  assert.equal(r.fast.steps, 0);
  assert.ok(r.firstStepMs >= 300 && r.firstStepMs <= 320, `Frigate first step after the wait (${r.firstStepMs})`);
  assert.ok(r.v.frigateSteps >= 4);
});

await test('detector not ready at follow start: Frigate steps first (as before), fast takes over once boxes flow', async () => {
  const r = await simulateWalk({ controller: 'none', ...LIVE, fast: { ready: false } });
  console.log(`    not ready: ${sum(r)}`);
  assert.equal(r.firstStepMs, 0);
  assert.match(r.logs.find((l) => l.includes('] step src=')), /src=frigate/);
  assert.ok(r.fast.steps >= 4);
});

await test('FAST_DETECTOR off: a present detector changes nothing (exact Frigate / visual moves)', async () => {
  const off = await simulateWalk({ controller: 'none', ...LIVE, fast: { enabled: false } });
  assert.deepEqual(off.moves, frigate.moves);
  assert.equal(off.fastDet.activations, 0);
  const offV = await simulateWalk({ controller: 'current', ...LIVE, fast: { enabled: false } });
  assert.deepEqual(offV.moves, visual.moves);
});

console.log(`PASS fast detector walk simulation (${passed})`);
