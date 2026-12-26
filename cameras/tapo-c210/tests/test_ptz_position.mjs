/**
 * Reported PTZ position freshness (offline: loopback mock ONVIF server, no camera).
 *
 * The 2026-12-09 walk test showed /api/tracker/state reporting the warm-up position for the whole session while the
 * camera had moved. Covers: a read-only GetStatus refresh after moves settle (relative, preset, absolute, continuous +
 * Stop, and when a follow ends), coalescing / rate limiting, the positionAt / positionAgeMs / positionStale fields,
 * and that refreshes never send motor commands.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { DirectOnvifPTZ } from '../direct_onvif_ptz.mjs';
import { FrigatePersonTracker } from '../ptz_tracker.mjs';

mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });

// Let loopback requests finish between ticks so a refresh can schedule its next read.
async function advance(ptz, ms) {
  const deadline = performance.now() + 2000;
  while (ms > 0) {
    const step = Math.min(50, ms);
    mock.timers.tick(step);
    ms -= step;
    while (ptz.busy || ptz._positionRefreshInFlight) {
      assert.ok(performance.now() < deadline, 'loopback PTZ request did not finish');
      await setImmediate();
    }
  }
}
const SOAP_NS = 'xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema"';
const soapOk = (inner) => `<?xml version="1.0" encoding="utf-8"?><s:Envelope ${SOAP_NS}><s:Body>${inner}</s:Body></s:Envelope>`;
const MOTOR = new Set(['RelativeMove', 'AbsoluteMove', 'ContinuousMove', 'GotoPreset', 'Stop']);

let pos = { x: -0.44, y: 0.33 };
const calls = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const xml = Buffer.concat(chunks).toString('utf8');
    const action = xml.match(/<tptz:([A-Za-z]+)/)?.[1] || 'unknown';
    calls.push({ action, at: Date.now() });
    res.writeHead(200, { 'Content-Type': 'application/soap+xml; charset=utf-8' });
    if (action === 'GetStatus') {
      res.end(soapOk(`<tptz:GetStatusResponse><tptz:PTZStatus><tt:Position><tt:PanTilt x="${pos.x.toFixed(6)}" y="${pos.y.toFixed(6)}"/></tt:Position></tptz:PTZStatus></tptz:GetStatusResponse>`));
    } else if (action === 'GetNodes') {
      res.end(soapOk('<tptz:GetNodesResponse><tptz:PTZNode><tt:SupportedPTZSpaces><tt:PositionGenericSpace/><tt:TranslationGenericSpace/><tt:VelocityGenericSpace/></tt:SupportedPTZSpaces></tptz:PTZNode></tptz:GetNodesResponse>'));
    } else if (action === 'GetPresets') {
      res.end(soapOk('<tptz:GetPresetsResponse><tptz:Preset token="3"><tt:Name>right side</tt:Name></tptz:Preset></tptz:GetPresetsResponse>'));
    } else if (action === 'RelativeMove') {
      const m = xml.match(/x="([^"]+)" y="([^"]+)"/);
      pos = { x: pos.x + Number(m[1]), y: pos.y + Number(m[2]) };
      res.end(soapOk('<tptz:RelativeMoveResponse/>'));
    } else if (action === 'GotoPreset') {
      pos = { x: 0.1, y: 0.9 };
      res.end(soapOk('<tptz:GotoPresetResponse/>'));
    } else {
      res.end(soapOk(`<tptz:${action}Response/>`));
    }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const make = (extra = {}) => new DirectOnvifPTZ({
  host: '127.0.0.1', port, user: 'u', pass: 'p', positionRefreshMinIntervalMs: 150, ...extra,
});
const count = (action, since = 0) => calls.filter((c, i) => i >= since && c.action === action).length;
const motorCount = (since = 0) => calls.filter((c, i) => i >= since && MOTOR.has(c.action)).length;
const near = (a, b) => Math.abs(a.x - b.x) < 1e-5 && Math.abs(a.y - b.y) < 1e-5;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

await test('warm-up reading carries its measurement time and is fresh', async () => {
  const ptz = make();
  const t0 = Date.now();
  await ptz.warmUp({ probeCapabilities: false });
  const tel = ptz.positionTelemetry();
  assert.ok(near(tel.position, pos));
  assert.ok(tel.positionAt >= t0 && tel.positionAt <= Date.now());
  assert.ok(tel.positionAgeMs >= 0 && tel.positionAgeMs < 1000);
  assert.equal(tel.positionStale, false);
  await ptz.revoke();
});

await test('no reading yet -> positionStale with null age', async () => {
  const tel = make().positionTelemetry();
  assert.deepEqual(tel, { position: null, positionAt: null, positionAgeMs: null, positionStale: true });
});

await test('a RelativeMove marks the reading stale, then one GetStatus after settle refreshes it (no motor commands)', async () => {
  const ptz = make();
  await ptz.warmUp({ probeCapabilities: false });
  const before = ptz.positionTelemetry();
  const mark = calls.length;
  const res = await ptz.move({ xDeg: 18, yDeg: 0 });
  assert.equal(res.ok, true);
  const moved = { ...pos };
  assert.ok(!near(moved, before.position), 'mock camera moved');
  assert.equal(ptz.positionTelemetry().positionStale, true, 'stale right after the move');
  assert.ok(near(ptz.positionTelemetry().position, before.position), 'value not overwritten with a guess');
  await advance(ptz, 400);
  assert.equal(count('GetStatus', mark), 0, 'no read before the motor has settled (700 ms)');
  await advance(ptz, 1000);
  const tel = ptz.positionTelemetry();
  assert.ok(near(tel.position, moved), `refreshed to ${JSON.stringify(tel.position)}`);
  assert.equal(tel.positionStale, false);
  assert.ok(tel.positionAt > before.positionAt);
  assert.equal(motorCount(mark), 1, 'only the RelativeMove itself');
  assert.equal(count('GetStatus', mark), 1, 'exactly one read for a step move');
  await ptz.revoke();
});

await test('a burst of follow steps coalesces into one refresh after the last one settles', async () => {
  const ptz = make({ positionRefreshMinIntervalMs: 1000 });
  await ptz.warmUp({ probeCapabilities: false });
  const mark = calls.length;
  for (let i = 0; i < 4; i++) {
    await ptz.move({ xDeg: 5, yDeg: 0 });
    await advance(ptz, 200);
  }
  await advance(ptz, 500);
  assert.equal(count('GetStatus', mark), 0, 'still settling from the last step');
  await advance(ptz, 600);
  assert.equal(count('GetStatus', mark), 1, 'one coalesced read');
  assert.ok(near(ptz.positionTelemetry().position, pos));
  await ptz.revoke();
});

await test('preset and absolute moves refresh after their longer settle; position is never the requested target', async () => {
  const ptz = make();
  await ptz.warmUp({ probeCapabilities: false });
  await ptz.gotoPreset('3');
  assert.equal(ptz.positionTelemetry().positionStale, true);
  await advance(ptz, 2400);
  assert.equal(ptz.positionTelemetry().positionStale, true);
  await advance(ptz, 500);
  assert.ok(near(ptz.positionTelemetry().position, { x: 0.1, y: 0.9 }));
  assert.equal(ptz.positionTelemetry().positionStale, false);
  const abs = await ptz.absoluteMove(0.2, 0.2); // mock ignores AbsoluteMove: the camera did not move
  assert.equal(abs.ok, true);
  assert.equal(ptz.positionTelemetry().positionStale, true);
  await advance(ptz, 2400);
  assert.equal(ptz.positionTelemetry().positionStale, true);
  await advance(ptz, 500);
  assert.equal(ptz.positionTelemetry().positionStale, false);
  assert.ok(near(ptz.positionTelemetry().position, { x: 0.1, y: 0.9 }), 'measured, not the requested 0.2,0.2');
  await ptz.revoke();
});

await test('ContinuousMove stays stale until a confirmed Stop, then refreshes promptly', async () => {
  const ptz = make();
  await ptz.warmUp();
  assert.equal((await ptz.ensureStopVerified()).ok, true);
  await advance(ptz, 700);
  const mark = calls.length;
  assert.equal((await ptz.manualMove(40, 0)).ok, true);
  assert.equal(ptz.positionTelemetry().positionStale, true);
  await advance(ptz, 200);
  assert.equal(count('GetStatus', mark), 0, 'no refresh during continuous motion');
  assert.equal((await ptz.stopMove()).ok, true);
  await advance(ptz, 1500);
  assert.ok(count('GetStatus', mark) >= 1, 'refresh within 1500 ms of Stop, before the 2200 ms continuous settle');
  assert.equal(ptz.positionTelemetry().positionStale, false);
  await ptz.revoke();
});

await test('a failing background read leaves connection, cooldown and backoff state alone', async () => {
  const ptz = make({ requestTimeoutMs: 200 });
  await ptz.warmUp({ probeCapabilities: false });
  await ptz.move({ xDeg: 5, yDeg: 0 });
  const realPort = ptz.port;
  ptz.port = 9; // discard port: the read fails
  await advance(ptz, 1100);
  assert.ok(ptz.positionRefreshes >= 1, 'a read was attempted');
  assert.equal(ptz._connected, true, 'still connected (follow keeps the direct-ONVIF cooldown)');
  assert.equal(ptz._unreachableUntil, 0, 'no unreachable backoff');
  assert.equal(ptz._lastError, null);
  assert.equal(ptz.positionTelemetry().positionStale, true, 'reading stays marked stale');
  ptz.port = realPort;
  await ptz.revoke();
});

await test('motor commands notify onMotion with the follow flag; reads do not', async () => {
  const ptz = make();
  const seen = [];
  ptz.onMotion = (m) => seen.push(m);
  await ptz.warmUp({ probeCapabilities: false });
  await ptz.move({ xDeg: 5, yDeg: 0, motionSource: 'follow' });
  await ptz.move({ xDeg: -5, yDeg: 0 });
  await ptz.gotoPreset('3');
  await ptz.getStatus();
  assert.deepEqual(seen.map((m) => m.follow), [true, false, false]);
  assert.ok(seen[2].settleMs > seen[1].settleMs, 'preset settles longer');
  await ptz.revoke();
});

await test('no background reads while the circuit is open or after revoke', async () => {
  const ptz = make();
  await ptz.warmUp({ probeCapabilities: false });
  await ptz.move({ xDeg: 5, yDeg: 0 });
  ptz._circuitOpenUntil = Date.now() + 60_000;
  const mark = calls.length;
  await advance(ptz, 1100);
  assert.equal(count('GetStatus', mark), 0);
  ptz._circuitOpenUntil = 0;
  await ptz.revoke();
  ptz.schedulePositionRefresh();
  await advance(ptz, 300);
  assert.equal(count('GetStatus', mark), 0);
});

await test('tracker state and follow end: positionAt/positionAgeMs/positionStale exposed; stopFollow schedules a read', async () => {
  const ptz = make();
  await ptz.warmUp({ probeCapabilities: false });
  ptz.readTrackSwitches = async () => ({ hwAutoTrack: false, hwSmartTrackPeople: false });
  ptz.hwAutoTrack = false;
  ptz.hwSmartTrackPeople = false;
  const tracker = new FrigatePersonTracker(ptz, { frigateDisabled: true, visualFollow: { enabled: false }, log: () => {} });
  const st = tracker.getState();
  assert.ok(near(st.position, pos));
  assert.equal(typeof st.positionAt, 'number');
  assert.equal(typeof st.positionAgeMs, 'number');
  assert.equal(st.positionStale, false);
  tracker.objects.set('p', { id: 'p', label: 'person', sub_label: null, score: 0.9, zones: [], box: [0.8, 0.3, 0.1, 0.5], updatedAt: Date.now() });
  const mark = calls.length;
  await tracker.startFollow({ id: 'p' });
  await advance(ptz, 50);
  assert.ok(motorCount(mark) > 0 && tracker.getState().positionStale === true, 'follow step made it stale');
  let scheduled = 0;
  const orig = ptz.schedulePositionRefresh.bind(ptz);
  ptz.schedulePositionRefresh = (...a) => { scheduled++; return orig(...a); };
  await tracker.stopFollow({ restoreHw: false });
  assert.equal(scheduled, 1, 'follow end schedules a refresh');
  await advance(ptz, 1100);
  const after = tracker.getState();
  assert.ok(near(after.position, pos), 'reports where the follow left the camera');
  assert.equal(after.positionStale, false);
  await ptz.revoke();
});

mock.timers.reset();
server.close();
console.log(`PASS C210 PTZ position freshness tests (${passed})`);
