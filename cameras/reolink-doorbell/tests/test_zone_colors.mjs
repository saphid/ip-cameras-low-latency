#!/usr/bin/env node
/** Frigate-loaded zone overlays keep the colour ZONES_JSON gives the same zone id (generic ids keep theirs). */
import assert from 'node:assert/strict';

process.env.ZONES_JSON = JSON.stringify([
  { id: 'porch', name: 'Porch', color: '#123456', points: [[0, 0], [1, 0], [1, 1]] },
  { id: 'bad', name: 'Bad', color: 'red;background:url(x)', points: [[0, 0], [1, 0], [1, 1]] },
]);
const { zoneColor } = await import('../doorbell_state.mjs');

assert.equal(zoneColor('zone_1'), '#38bdf8', 'built-in generic id colour');
assert.equal(zoneColor('porch'), '#123456', 'colour from ZONES_JSON for the same id');
assert.equal(zoneColor('bad'), '#a78bfa', 'non-hex colours are ignored');
assert.equal(zoneColor('unknown'), '#a78bfa', 'fallback');
assert.equal(zoneColor('porch', []), '#a78bfa', 'unset ZONES_JSON: previous behaviour');
console.log('PASS Reolink zone colours (built-in, ZONES_JSON, fallback)');
