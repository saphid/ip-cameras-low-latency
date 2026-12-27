import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { FrigatePersonTracker } from './ptz_tracker.mjs';

function camera(on, { holdFirst = false, failWrite } = {}) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const trace = [];
  let writes = 0;
  const ptz = {
    hwAutoTrack: on,
    hwSmartTrackPeople: on,
    async readTrackSwitches() {
      return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
    async setHwAutoTrack(spec) {
      const write = ++writes;
      const auto = typeof spec === 'boolean' ? spec : spec.autoTrack;
      const people = typeof spec === 'boolean' ? spec : spec.smartTrackPeople;
      assert.equal(typeof auto, 'boolean');
      assert.equal(people, auto);
      trace.push(auto ? 'on' : 'off');
      if (holdFirst && write === 1) {
        entered.resolve();
        await release.promise;
      }
      this.hwAutoTrack = auto;
      this.hwSmartTrackPeople = people;
      const verified = write !== failWrite;
      return { ok: verified, verified, ...await this.readTrackSwitches() };
    },
    async move({ xDeg }) {
      const direction = xDeg > 0 ? 'right' : 'wrong direction';
      trace.push(this.hwAutoTrack || this.hwSmartTrackPeople ? 'conflict' : direction);
      return { ok: true, moved: [direction] };
    },
  };
  const tracker = new FrigatePersonTracker(ptz, { frigateDisabled: true });
  tracker._handleFrigateEvent({
    type: 'new',
    after: { id: 'walker', camera: 'tapo_c210', label: 'person', score: 0.95, box: [500, 120, 620, 320] },
  });
  return { tracker, trace, entered: entered.promise, release: release.resolve };
}

async function enableThenFollow(order) {
  const { tracker, trace, entered, release } = camera(false, { holdFirst: order === 'pending' });
  const enable = tracker.setManualHwAutoTrack(true);
  if (order === 'completed') await enable;
  if (order === 'pending') await entered;
  const follow = tracker.startFollow({ id: 'walker' });
  if (order === 'pending') {
    await setImmediate();
    assert.deepEqual(trace, ['on']);
    release();
  }
  const [result] = await Promise.all([enable, follow]);
  assert.equal(result.ok, true);
  assert.deepEqual(trace, ['on', 'off', 'right']);
  assert.equal(tracker.getState().follow?.status, 'locked');
  await tracker.stopFollow();
  assert.deepEqual(trace, ['on', 'off', 'right', 'on']);
  assert.equal(tracker.getState().follow, null);
  assert.equal(tracker.getState().hwRestorePending, false);
}

const cases = {
  'completed enable': () => enableThenFollow('completed'),
  'pending enable': () => enableThenFollow('pending'),
  'same-turn enable': () => enableThenFollow('same turn'),
  async 'manual override during pause'() {
    const { tracker, trace, entered, release } = camera(true, { holdFirst: true });
    const follow = tracker.startFollow({ id: 'walker' });
    await entered;
    const override = tracker.setManualHwAutoTrack(false);
    await setImmediate();
    assert.deepEqual(trace, ['off']);
    release();
    const [, result] = await Promise.all([follow, override]);
    assert.equal(result.ok, true);
    assert.equal(tracker.getState().follow, null);
    assert.equal(tracker.getState().hwRestorePending, false);
    await tracker.stopFollow();
    assert.deepEqual(trace, ['off', 'off']);
  },
  async 'unverified pause'() {
    const { tracker, trace } = camera(true, { failWrite: 1 });
    await assert.rejects(tracker.startFollow({ id: 'walker' }));
    assert.deepEqual(trace, ['off', 'on']);
    assert.equal(tracker.getState().follow, null);
    assert.equal(tracker.getState().hwRestorePending, false);
  },
  async 'unverified override'() {
    const { tracker, trace } = camera(true, { failWrite: 2 });
    await tracker.startFollow({ id: 'walker' });
    const result = await tracker.setManualHwAutoTrack(false);
    assert.equal(result.ok, false);
    assert.equal(tracker.getState().hwRestorePending, true);
    await tracker.stopFollow();
    assert.deepEqual(trace, ['off', 'right', 'off', 'on']);
    assert.equal(tracker.getState().hwRestorePending, false);
  },
};

const misses = [];
for (const [name, run] of Object.entries(cases)) {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof assert.AssertionError)) throw error;
    misses.push(name);
  }
}
console.log(JSON.stringify({ total: Object.keys(cases).length, misses }));
