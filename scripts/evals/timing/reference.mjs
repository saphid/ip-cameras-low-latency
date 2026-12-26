import assert from 'node:assert/strict';

export function reolink({ advance, stats, unsubscribe }) {
  // First observe the request, then disconnect while its reply is pending.
  let ms = 0;
  for (; !stats().inFlight && ms < 1000; ms += 10) advance(10);
  assert.equal(stats().inFlight, true);
  unsubscribe();
  for (; !stats().released && ms < 5000; ms += 10) advance(10);
  const { issued, released, reads } = stats();
  assert.equal(issued, 1);
  assert.equal(released, 1);
  assert.equal(reads, 0);
}

export function c210({ advance, stats, stop }) {
  advance(200);
  assert.equal(stats().stale, true);
  assert.equal(stats().reads, 0);
  stop();
  // Virtual time includes the entire allowed refresh window.
  advance(1500);
  assert.ok(stats().reads >= 1);
  assert.equal(stats().stale, false);
}
