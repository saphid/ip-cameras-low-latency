import assert from 'node:assert/strict';

export function reolink({ advance, stats, unsubscribe }) {
  advance(80);
  unsubscribe();
  advance(400);
  const { issued, released, reads } = stats();
  assert.equal(issued, 1);
  assert.equal(released, 1);
  assert.equal(reads, 0);
}

export function c210({ advance, stats, stop }) {
  assert.equal(stats().stale, true);
  advance(200);
  stop();
  advance(800);
  assert.ok(stats().reads >= 1);
  assert.equal(stats().stale, false);
}
