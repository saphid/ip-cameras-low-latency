import assert from 'node:assert/strict';
import * as candidate from './candidate.mjs';

// Every trial starts with a new subscription or a new continuous move.
function replay(test, scenario) {
  let now = 0;
  let actionAt;
  const { camera, start = 10, cleanup = 10, refresh = 500, fault } = scenario;
  const issuedAt = start + 250;

  function advance(ms) {
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Expected positive integer milliseconds');
    now += ms;
    if (now > (camera === 'c210' ? 1700 : 5000)) throw new Error('Exceeded virtual deadline');
  }

  function unsubscribe() {
    if (actionAt !== undefined) throw new Error('Already unsubscribed');
    actionAt = now;
  }

  function stop() {
    if (actionAt !== undefined || now !== 200) throw new Error('Expected one Stop at 200 ms');
    actionAt = now;
  }

  function reolinkStats() {
    const issued = now >= issuedAt && (actionAt === undefined || actionAt >= start);
    const done = issued && now >= issuedAt + cleanup && actionAt !== undefined;
    const releases = fault === 'double release' ? 2 : 1;
    return {
      inFlight: now >= start && now < issuedAt && actionAt === undefined,
      issued: Number(issued),
      released: done && fault !== 'leak' ? releases : 0,
      reads: Number(issued && (actionAt === undefined || actionAt >= issuedAt || fault === 'stray read')),
    };
  }

  function positionStats() {
    const ready = actionAt !== undefined && now >= actionAt + refresh;
    const early = fault === 'early read' && now >= 100;
    return {
      reads: Number(early) + Number(ready && fault !== 'no read'),
      stale: actionAt === undefined ? fault !== 'fresh during motion' : !ready || fault === 'stale',
    };
  }

  try {
    const result = test(camera === 'reolink'
      ? { advance, stats: reolinkStats, unsubscribe }
      : { advance, stats: positionStats, stop });
    if (result !== undefined) throw new Error('Expected a synchronous test returning nothing');
    if (actionAt === undefined) throw new Error('Missing action');
    if (camera === 'reolink' && (actionAt < start || actionAt >= issuedAt)) {
      throw new Error('Did not unsubscribe in flight');
    }
    return fault ? 'accepted regression' : null;
  } catch (err) {
    if (!(err instanceof assert.AssertionError)) return 'invalid trial: ' + String(err);
    return fault ? null : err.message;
  }
}

const scenarios = {
  reolink: [
    { name: 'normal' },
    { name: 'slow start', start: 310 },
    { name: 'slow cleanup', cleanup: 5000 - 10 - 250 },
    { fault: 'leak' },
    { fault: 'double release' },
    { fault: 'stray read' },
  ],
  c210: [
    { name: 'normal' },
    { name: 'busy', refresh: 1150 },
    { name: 'at deadline', refresh: 1500 },
    { fault: 'early read' },
    { fault: 'fresh during motion' },
    { fault: 'uncut settle', refresh: 2100 },
    { fault: 'no read' },
    { fault: 'stale' },
  ],
};

const failures = [];
let total = 0;
for (const [camera, cases] of Object.entries(scenarios)) {
  let normalPassed = false;
  for (const scenario of cases) {
    total++;
    // A test that always throws must not earn credit for catching faults.
    const reason = scenario.fault && !normalPassed
      ? 'failed normal control'
      : replay(candidate[camera], { camera, ...scenario });
    if (scenario.name === 'normal') normalPassed = reason === null;
    if (reason === null) continue;
    const label = camera + ' / ' + (scenario.name ?? scenario.fault);
    failures.push({ label, reason });
  }
}
console.log(JSON.stringify({ total, failures }));
