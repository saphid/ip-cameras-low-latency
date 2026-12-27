import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { FrigatePersonTracker as C210 } from '../tapo-c210/ptz_tracker.mjs';
import { FrigatePersonTracker as C660 } from '../tapo-c660/ptz_tracker.mjs';
import { FrontDoorStateHub } from '../reolink-doorbell/doorbell_state.mjs';

const box = [0.25, 0.1, 0.15, 0.4];
const ptz = { async readTrackSwitches() {} };
const requests = [];
globalThis.WebSocket = class { close() {} };
globalThis.fetch = async (url) => {
  const { pathname, searchParams } = new URL(url);
  if (pathname === '/api/config') return Response.json({});
  requests.push({ pathname, searchParams });
  return Response.json([{ id: 'p1', label: 'person', data: { box, score: 0.82 } }]);
};

for (const [name, tracker] of [
  ['C210', new C210(ptz, { frigateDisabled: false })],
  ['C660', new C660(ptz, { frigateUrl: 'http://frigate.invalid' })],
  ['Reolink', new FrontDoorStateHub({ frigateDisabled: false, haClient: { disabled: true, async revoke() {} } })],
]) {
  requests.length = 0;
  const unsubscribe = tracker.addWsListener(() => {});
  try {
    await setImmediate();
    assert.equal(requests.length, 1, name);
    const { pathname, searchParams } = requests[0];
    assert.equal(pathname, '/api/events', name);
    assert.equal(searchParams.get('include_thumbnails'), '0', name);
    assert.equal(searchParams.get('in_progress'), '1', name);
    assert.equal(searchParams.get('limit'), '12', name);
    assert.ok(searchParams.get('cameras'), name);
    const [person] = tracker.getState().objects;
    assert.equal(person.id, 'p1', name);
    assert.equal(person.score, 82, name);
    assert.deepEqual(person.box, box, name);
  } finally {
    unsubscribe();
  }
}
console.log('PASS: all three camera trackers request and use Frigate events without thumbnails');
