/**
 * Walk simulation for C210 visual follow (offline, no network, no camera, deterministic fake clock).
 *
 * Reproduces the 2026-12-09 walk test: a person walks briskly across the frame (~0.29 frame widths/s), Frigate reports
 * boxes at 2 fps about a second late, follow starts as soon as Frigate sees them, and every move settles in 490-730 ms.
 * The real server tracker (FrigatePersonTracker) steers a simulated pan/tilt camera; a simulated viewer renders the
 * scene from the camera's current pose and runs a viewer-side controller:
 *   - legacy: the f92ea37 page block (tests/fixtures/legacy_visual_follow_f92ea37.js) in a vm sandbox
 *   - current: visual_follow_client.mjs, the module the page now loads
 * Before the fix, visual steering never engages (visualSteps=0, as in the live journal). After it, it engages within
 * about 1-2 s of follow start and keeps the walker nearer the centre than Frigate-only following.
 */

import assert from 'node:assert/strict';
import { estimateSettleMs } from '../ptz_tracker.mjs';
import { simulateWalk } from './walk_sim_lib.mjs';

// Dev aid: SIM_DEBUG=legacy|current|none [SIM_LAG=ms SIM_SPEED=deg/s SIM_CX=0..1 SIM_FOLLOW_DELAY=ms] node tests/test_visual_walk_sim.mjs
// prints one run's journal and moves instead of running the tests.
if (process.env.SIM_DEBUG) {
  const r = await simulateWalk({
    controller: process.env.SIM_DEBUG,
    frigateLagMs: Number(process.env.SIM_LAG || 1100),
    personSpeedDegS: Number(process.env.SIM_SPEED || 14),
    startBoxCx: Number(process.env.SIM_CX || 0.6),
    ...(process.env.SIM_FOLLOW_DELAY ? { followAtMs: Number(process.env.SIM_LAG || 1100) + 20 + Number(process.env.SIM_FOLLOW_DELAY) } : {}),
  });
  console.log(r.logs.join('\n'));
  console.log(JSON.stringify(r.moves), r.viewer, r.firstVisualMs, r.inFrame, r.meanAbsDx);
  process.exit(0);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

const summary = (r) => `visualSteps=${r.v.visualSteps} frigateSteps=${r.v.frigateSteps} accepted=${r.v.accepted} ` +
  `firstVisualMs=${r.firstVisualMs} inFrame=${r.inFrame.toFixed(2)} meanAbsDx=${r.meanAbsDx.toFixed(3)}`;

const LIVE = { frigateLagMs: 1100 };

await test('reproduction: legacy (f92ea37) viewer never engages visual steering (live journal shape)', async () => {
  // The legacy page sends no tracking report, so the server applies the full f92ea37 hold (settle + holdMs).
  const r = await simulateWalk({ controller: 'legacy', ...LIVE });
  console.log(`    legacy: ${summary(r)} viewer=${JSON.stringify(r.viewer)}`);
  assert.equal(r.v.visualSteps, 0, 'live failure reproduced: no visual step');
  assert.equal(r.v.accepted, 0, 'live failure reproduced: no visual box accepted');
  assert.ok(r.v.heartbeats > 10, 'viewer was alive (heartbeating) throughout');
  assert.ok(r.viewer.seedAttempts >= 1 && r.viewer.seedOk === 0, 'it tried to seed and never succeeded');
  // Same journal shape as live: 6 deg first step (settle 490), then Frigate re-steps ~3 s apart after holds
  assert.match(r.logs[0], /step src=frigate xDeg=6 yDeg=0 seq=1 settleMs=490/);
  const frig = r.logs.filter((l) => l.includes('step src=frigate')).map((l) => Number(l.split(' ')[0]));
  assert.ok(frig.length >= 3 && frig[1] - frig[0] >= 2500, `re-step cadence ${frig.join(',')}`);
});

let current;
let frigateOnly;
await test('fix: visual steering takes over within ~1 s of follow start and keeps it', async () => {
  current = await simulateWalk({ controller: 'current', ...LIVE });
  console.log(`    current: ${summary(current)} viewer=${JSON.stringify(current.viewer)}`);
  assert.ok(current.firstVisualMs !== null && current.firstVisualMs <= 1500, `first visual step after ${current.firstVisualMs} ms`);
  assert.ok(current.v.visualSteps >= 5 && current.v.frigateSteps === 1, `only the startFollow step is Frigate's (${summary(current)})`);
  assert.ok(current.logs.some((l) => /steering source \w+ -> visual/.test(l)));
  assert.ok(current.logs.some((l) => l.includes('first visual sample')), 'journal reports the first accepted sample');
  assert.ok(current.viewer.crossMoveSeeds >= 1, 'seeded on a pre-move frame matching the lagged box, across the first move');
  assert.ok(current.inFrame >= 0.95, `walker kept in frame (${current.inFrame})`);
  const vx = Number((current.logs.filter((l) => l.includes('step src=visual')).at(-1) || '').match(/vx=([-\d.]+)/)?.[1]);
  assert.ok(Math.abs(vx - 14 / 85) < 0.05, `reported walking speed ${vx} ~ ${(14 / 85).toFixed(3)} frame widths/s`);
});

await test('fix centres the walker better than Frigate-only following (no viewer = unchanged Frigate path)', async () => {
  frigateOnly = await simulateWalk({ controller: 'none', ...LIVE });
  console.log(`    frigate-only: ${summary(frigateOnly)}`);
  assert.equal(frigateOnly.v.visualSteps, 0);
  assert.equal(frigateOnly.v.heartbeats, 0);
  assert.ok(!frigateOnly.logs.some((l) => l.includes('-> hold')), 'no hold without a viewer');
  assert.ok(current.meanAbsDx < frigateOnly.meanAbsDx, `visual ${current.meanAbsDx.toFixed(3)} < frigate ${frigateOnly.meanAbsDx.toFixed(3)}`);
});

await test('fix engages when follow is started on the very first Frigate box (as in the live test)', async () => {
  const r = await simulateWalk({ controller: 'current', ...LIVE, followAtMs: LIVE.frigateLagMs + 20 });
  const legacy = await simulateWalk({ controller: 'legacy', ...LIVE, followAtMs: LIVE.frigateLagMs + 20 });
  console.log(`    immediate: ${summary(r)} | legacy: ${summary(legacy)}`);
  assert.equal(legacy.v.visualSteps, 0);
  assert.ok(r.firstVisualMs !== null && r.firstVisualMs <= 1500, `first visual step after ${r.firstVisualMs} ms`);
  assert.ok(r.v.visualSteps >= 5 && r.inFrame >= 0.95, summary(r));
});

await test('fix engages across first-step sizes, walking speeds and Frigate lags (settle 490-670 ms)', async () => {
  for (const o of [
    { startBoxCx: 0.8, personSpeedDegS: 10 }, // 18 deg first step, settle 670 ms
    { startBoxCx: 0.45, personSpeedDegS: 20 }, // faster walker
    { startBoxCx: 0.6, frigateLagMs: 1300 },
    { startBoxCx: 0.55, frigateLagMs: 1500 },
    { startBoxCx: 0.8, frigateLagMs: 900 },
  ]) {
    const r = await simulateWalk({ controller: 'current', ...LIVE, ...o });
    const n = await simulateWalk({ controller: 'none', ...LIVE, ...o });
    console.log(`    ${JSON.stringify(o)}: ${summary(r)} | frigate-only inFrame=${n.inFrame.toFixed(2)} first=${r.logs[0].replace(/^\d+ \[visual-follow\] /, '')}`);
    assert.ok(r.firstVisualMs !== null && r.firstVisualMs <= 2000, `first visual step after ${r.firstVisualMs} ms`);
    assert.ok(r.v.visualSteps >= 4, `visual steps ${r.v.visualSteps}`);
    assert.ok(r.inFrame >= n.inFrame - 0.05, `kept in frame about as well as Frigate-only (${r.inFrame} vs ${n.inFrame})`);
  }
});

await test('fails safe: a viewer that cannot seed only delays each Frigate step by a bounded settle window', async () => {
  // Clothes that match the lawn (contrast guard), and a walker already leaving the frame when follow starts
  for (const o of [{ camo: true }, { startBoxCx: 0.85 }]) {
    const r = await simulateWalk({ controller: 'current', ...LIVE, ...o });
    const n = await simulateWalk({ controller: 'none', ...LIVE, ...o });
    console.log(`    ${JSON.stringify(o)}: ${summary(r)} | frigate-only: ${summary(n)}`);
    if (o.camo) assert.equal(r.v.visualSteps, 0, 'never steers from an untrustworthy lock');
    // While unseeded, each move waits at most settle + max(settleViewMs 400, unseededHoldMs 500), checked every 250 ms
    const frig = r.moves.filter((m, i) => i + 1 < r.moves.length && r.logs.some((l) => l.startsWith(`${m.t} `) && l.includes('src=frigate')));
    for (const m of frig) {
      const next = r.moves[r.moves.indexOf(m) + 1];
      assert.ok(next.t - m.t <= Math.max(1000, estimateSettleMs(m.xDeg, m.yDeg) + 500 + 250 + 20), `gap ${next.t - m.t} after ${JSON.stringify(m)}`);
    }
    // Known cost: a walker already leaving the frame spends longer near the edge than with Frigate alone
    assert.ok(r.inFrame >= n.inFrame - 0.2, `in frame ${r.inFrame} vs ${n.inFrame}`);
  }
});

await test('VISUAL_FOLLOW=0: a viewer changes nothing (exact Frigate path)', async () => {
  const off = await simulateWalk({ controller: 'current', serverOpts: { enabled: false }, ...LIVE });
  assert.equal(off.v.visualSteps, 0);
  assert.equal(off.v.heartbeats, 0);
  assert.deepEqual(off.moves, frigateOnly.moves, 'identical Frigate moves with and without a viewer when disabled');
});

console.log(`PASS visual follow walk simulation (${passed})`);
