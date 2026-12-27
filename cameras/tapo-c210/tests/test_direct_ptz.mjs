#!/usr/bin/env node
/**
 * Unit, Mock-ONVIF Integration & Optional Live/Daytime-Guarded PTZ Verification Suite
 * for Back Deck Tapo C210 (direct_onvif_ptz.mjs + ptz_tracker.mjs + server.mjs motor control)
 *
 * Covers Round 1 & Round 2 Astra regressions (R1-R13).
 *
 * Usage:
 *   node test_direct_ptz.mjs                  # Offline tests only (always safe, zero live I/O)
 *   node test_direct_ptz.mjs --live           # + Strictly read-only live ONVIF GetNodes/GetStatus/GetPresets
 *   node test_direct_ptz.mjs --live --actuate # + Daytime-only (09:00-17:00 Sydney) tiny nudge + exact restore
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  DirectOnvifPTZ,
  hasExpectedSoapResponse,
  parseOnvifPosition,
  parseOnvifPresets,
  resolveMoveDelta,
} from '../direct_onvif_ptz.mjs';
import { FrigatePersonTracker, HomeAssistantPTZ, normalizeBox } from '../ptz_tracker.mjs';
import {
  TapoPublisher,
  acquireStream,
  attachControlChannel,
  confirmManualStop,
  createMotorControl,
  createOriginPolicy,
  dispatchPresetSafely,
} from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = new Set(process.argv.slice(2));

const SOAP_NS = 'xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema"';
const soapOk = (inner) => `<?xml version="1.0" encoding="utf-8"?><s:Envelope ${SOAP_NS}><s:Body>${inner}</s:Body></s:Envelope>`;

// 1. Unit checks: ONVIF XML parsing, strict R8 SOAP Body + namespace validation, 640x360 box, OriginPolicy, BIND_HOST
{
  const pos = parseOnvifPosition('<tt:PanTilt x="-0.445708" y="0.140704"></tt:PanTilt>');
  assert.deepEqual(pos, { x: -0.445708, y: 0.140704 });

  const presets = parseOnvifPresets(
    '<tptz:Preset token="3"><tt:Name>preset-1</tt:Name><tt:PTZPosition><tt:PanTilt x="-0.097725" y="1.000000"/></tt:PTZPosition></tptz:Preset>'
  );
  assert.equal(presets.length, 1);
  assert.equal(presets[0].token, '3');
  assert.equal(presets[0].name, 'preset-1');
  assert.deepEqual(presets[0].position, { x: -0.097725, y: 1.0 });

  // R8: Strict SOAP Body operation + ONVIF PTZ namespace checks
  assert.equal(hasExpectedSoapResponse(soapOk('<tptz:StopResponse/>'), 'StopResponse'), true);
  assert.equal(
    hasExpectedSoapResponse(soapOk('<!-- <tptz:StopResponse/> --><tptz:OtherResponse/>'), 'StopResponse'),
    false,
    'R8: XML comment must not match StopResponse'
  );
  assert.equal(
    hasExpectedSoapResponse('<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://evil.example"><s:Body><tptz:StopResponse/></s:Body></s:Envelope>', 'StopResponse'),
    false,
    'R8: wrong namespace must not match StopResponse'
  );
  assert.equal(
    hasExpectedSoapResponse(soapOk('<tptz:Wrapper><tptz:StopResponse/></tptz:Wrapper>'), 'StopResponse'),
    false,
    'R8: nested non-operation element must not match StopResponse'
  );
  // R4 (Round 3): Standalone Body without SOAP Envelope & wrong SOAP Envelope NS must be rejected!
  assert.equal(
    hasExpectedSoapResponse('<s:Body xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"><tptz:StopResponse/></s:Body>', 'StopResponse'),
    false,
    'R4: standalone SOAP Body without Envelope must be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse('<s:Envelope xmlns:s="http://evil.example/soap" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"><s:Body><tptz:StopResponse/></s:Body></s:Envelope>', 'StopResponse'),
    false,
    'R4: wrong SOAP Envelope namespace must be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse('<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"><s:Header/><s:Body><tptz:StopResponse/></s:Body></s:Envelope>', 'StopResponse'),
    true,
    'R4: valid Envelope -> optional Header -> Body -> PTZ StopResponse must pass'
  );

  assert.deepEqual(resolveMoveDelta({ xDeg: 25, yDeg: -15 }), { x: 25, y: -15 });
  assert.deepEqual(resolveMoveDelta({ panDir: 'left', panDeg: 20, tiltDir: 'up', tiltDeg: 10 }), { x: -20, y: 10 });

  const nb = normalizeBox([64, 36, 384, 216]);
  assert.ok(Math.abs(nb[0] - 0.1) < 1e-6);
  assert.ok(Math.abs(nb[1] - 0.1) < 1e-6);
  assert.ok(Math.abs(nb[2] - 0.5) < 1e-6);
  assert.ok(Math.abs(nb[3] - 0.5) < 1e-6);

  const pol = createOriginPolicy({
    envAllowedOrigins: 'https://camera.example.com:10067',
    actualPort: 8867,
  });
  assert.equal(pol.isOriginAllowed({ headers: { host: 'camera.example.com:10067', origin: 'https://camera.example.com:10067' } }), true);
  assert.equal(pol.isOriginAllowed({ headers: { host: 'camera.example.com:10067', origin: 'https://evil.example' } }), false);
  assert.equal(pol.isOriginAllowed({ headers: { host: 'camera.example.com:10065', origin: 'https://camera.example.com:10065' } }), false);

  // Non-127.0.0.1 BIND_HOST must be refused before listening
  let rejectedNonLoopback = false;
  try {
    execFileSync(process.execPath, [path.join(__dirname, '..', 'server.mjs')], {
      env: { ...process.env, BIND_HOST: '0.0.0.0', PORT: '0' },
      stdio: 'pipe',
      timeout: 3000,
    });
  } catch (err) {
    rejectedNonLoopback = String(err.stderr || '').includes('Refusing non-loopback BIND_HOST');
  }
  assert.equal(rejectedNonLoopback, true, 'server.mjs must refuse non-127.0.0.1 BIND_HOST');
}

// 2. Mock ONVIF port-2020 server tests
let mockMode = 'ok';
const mockCalls = [];
let mockPos = { x: -0.445, y: 0.14 };
let releaseHungMove = null;

const onvifServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const xml = Buffer.concat(chunks).toString('utf8');
    const actionMatch = xml.match(/<tptz:([A-Za-z]+)/);
    const action = actionMatch ? actionMatch[1] : 'unknown';
    mockCalls.push({ action, xml, ts: Date.now() });

    if (mockMode === 'auth_fail') {
      res.writeHead(401, { 'Content-Type': 'application/soap+xml' });
      res.end(soapOk('<s:Fault><s:Reason><s:Text>NotAuthorized SYNTHETIC_SECRET_TOKEN_XYZ</s:Text></s:Reason></s:Fault>'));
      return;
    }
    if (mockMode === 'empty_stop' && action === 'Stop') {
      res.writeHead(200, { 'Content-Type': 'application/soap+xml' });
      res.end('');
      return;
    }
    if (mockMode === 'fail_stop' && action === 'Stop') {
      res.writeHead(500, { 'Content-Type': 'application/soap+xml' });
      res.end(soapOk('<s:Fault><s:Reason><s:Text>Stop hardware error</s:Text></s:Reason></s:Fault>'));
      return;
    }
    if (mockMode === 'fail_preset' && action === 'GotoPreset') {
      res.writeHead(500, { 'Content-Type': 'application/soap+xml' });
      res.end(soapOk('<s:Fault><s:Reason><s:Text>Preset failed</s:Text></s:Reason></s:Fault>'));
      return;
    }
    if (mockMode === 'slow_continuous' && action === 'ContinuousMove') {
      await sleep(140);
    }
    if (mockMode === 'hang_continuous' && action === 'ContinuousMove') {
      await new Promise((r) => { releaseHungMove = r; });
    }
    if (mockMode === 'post_dispatch_fault_secret' && action === 'RelativeMove') {
      res.writeHead(500, { 'Content-Type': 'application/soap+xml' });
      res.end(soapOk('<s:Fault><s:Reason><s:Text>Echoing user=camuser secret=SYNTHETIC_SECRET_TOKEN_XYZ</s:Text></s:Reason></s:Fault>'));
      return;
    }
    if (mockMode === 'truncate_after_headers' && action === 'RelativeMove') {
      res.writeHead(200, { 'Content-Type': 'application/soap+xml', 'Content-Length': '5000' });
      res.write('<s:Envelope><s:Body><tptz:Relati');
      res.socket.destroy();
      return;
    }
    if (mockMode === 'oversized_response' && action === 'RelativeMove') {
      res.writeHead(200, { 'Content-Type': 'application/soap+xml' });
      res.end(soapOk('A'.repeat(300 * 1024)));
      return;
    }
    if (mockMode === 'status_no_pos' && action === 'GetStatus') {
      res.writeHead(200, { 'Content-Type': 'application/soap+xml' });
      res.end(soapOk('<tptz:GetStatusResponse><tptz:PTZStatus/></tptz:GetStatusResponse>'));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/soap+xml; charset=utf-8' });
    if (action === 'GetNodes') {
      res.end(soapOk('<tptz:GetNodesResponse><tptz:PTZNode><tt:SupportedPTZSpaces><tt:PositionGenericSpace/><tt:TranslationGenericSpace/><tt:VelocityGenericSpace/></tt:SupportedPTZSpaces></tptz:PTZNode></tptz:GetNodesResponse>'));
    } else if (action === 'GetStatus') {
      res.end(soapOk(`<tptz:GetStatusResponse><tptz:PTZStatus><tt:Position><tt:PanTilt x="${mockPos.x.toFixed(6)}" y="${mockPos.y.toFixed(6)}"/></tt:Position></tptz:PTZStatus></tptz:GetStatusResponse>`));
    } else if (action === 'GetPresets') {
      res.end(soapOk('<tptz:GetPresetsResponse><tptz:Preset token="3"><tt:Name>preset-1</tt:Name><tt:PTZPosition><tt:PanTilt x="-0.097725" y="1.000000"/></tt:PTZPosition></tptz:Preset></tptz:GetPresetsResponse>'));
    } else if (action === 'RelativeMove') {
      const m = xml.match(/x="([^"]+)" y="([^"]+)"/);
      if (m) {
        mockPos.x = Math.max(-1, Math.min(1, mockPos.x + Number(m[1])));
        mockPos.y = Math.max(-1, Math.min(1, mockPos.y + Number(m[2])));
      }
      res.end(soapOk('<tptz:RelativeMoveResponse/>'));
    } else if (action === 'AbsoluteMove') {
      const m = xml.match(/x="([^"]+)" y="([^"]+)"/);
      if (m) mockPos = { x: Number(m[1]), y: Number(m[2]) };
      res.end(soapOk('<tptz:AbsoluteMoveResponse/>'));
    } else {
      res.end(soapOk(`<tptz:${action}Response/>`));
    }
  });
});

await new Promise((r) => onvifServer.listen(0, '127.0.0.1', r));
const onvifPort = onvifServer.address().port;

const fbMoves = [];
const mockFallback = {
  hwAutoTrack: false,
  hwSmartTrackPeople: false,
  async move(spec) { fbMoves.push(spec); return { ok: true, moved: ['fallback'], transport: 'ha-fallback' }; },
  async readTrackSwitches() { return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople }; },
  async setHwAutoTrack(spec) {
    if (typeof spec === 'boolean') { this.hwAutoTrack = spec; this.hwSmartTrackPeople = spec; }
    else {
      if (typeof spec.autoTrack === 'boolean') this.hwAutoTrack = spec.autoTrack;
      if (typeof spec.smartTrackPeople === 'boolean') this.hwSmartTrackPeople = spec.smartTrackPeople;
    }
    return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
  },
  async readCameraControls() { return { floodlight: false, nightVision: 'auto', rssi: -66, soundLevelDb: -58 }; },
  async revoke() {},
};

// R2: Cold discovery MUST be 100% read-only (ZERO Stop calls!), and Stop stays unverified until explicit control action!
{
  const stopsBefore = mockCalls.filter((c) => c.action === 'Stop').length;
  const ptzRo = new DirectOnvifPTZ({
    host: '127.0.0.1',
    port: onvifPort,
    user: 'mockuser',
    pass: 'mockpass',
    fallbackPtz: mockFallback,
  });
  assert.equal(ptzRo.stopSupported, false);
  const wRo = await ptzRo.warmUp();
  assert.equal(wRo.ok, true);
  assert.equal(mockCalls.filter((c) => c.action === 'Stop').length, stopsBefore, 'R2: warmUp/discovery must send ZERO Stop calls');
  assert.equal(ptzRo.stopSupported, false, 'R2: stopSupported stays false after read-only discovery');
  assert.equal(ptzRo.continuousAvailable, true, 'R2: continuousAvailable reflects advertised velocity space');

  // Empty HTTP 200 on explicit verify must keep stopSupported=false
  mockMode = 'empty_stop';
  const vBad = await ptzRo.ensureStopVerified();
  assert.equal(vBad.ok, false);
  assert.equal(ptzRo.stopSupported, false);
  assert.equal((await ptzRo.manualMove(50, 0)).ok, false);
  await ptzRo.revoke();
}

mockMode = 'ok';
const ptz = new DirectOnvifPTZ({
  host: '127.0.0.1',
  port: onvifPort,
  user: 'mockuser',
  pass: 'mockpass',
  fallbackPtz: mockFallback,
  authCooldownMs: 60_000,
});

const warm = await ptz.warmUp();
assert.equal(warm.ok, true);
const verified = await ptz.ensureStopVerified();
assert.equal(verified.ok, true);
assert.equal(ptz.stopSupported, true);

// ContinuousMove includes bounded PT2S timeout
const cmOk = await ptz.manualMove(30, 0);
assert.equal(cmOk.ok, true);
const lastCm = [...mockCalls].reverse().find((c) => c.action === 'ContinuousMove');
assert.ok(lastCm.xml.includes('<tptz:Timeout>PT2S</tptz:Timeout>'));
assert.equal((await ptz.stopMove()).ok, true);

// Measured vs cached coordinates
const beforeAbs = ptz._lastPosition;
await ptz.absoluteMove(0.5, 0.5);
assert.deepEqual(ptz._lastPosition, beforeAbs);
mockMode = 'status_no_pos';
const unmeasured = await ptz.getStatus();
assert.equal(unmeasured.ok, false);
assert.equal(unmeasured.measured, false);
assert.equal(unmeasured.position, null);
mockMode = 'ok';
const measured = await ptz.getStatus();
assert.equal(measured.ok, true);
assert.equal(measured.measured, true);
assert.equal(measured.position.x, 0.5);

// Truncated, oversized, secret-echoing faults
mockMode = 'truncate_after_headers';
const truncRes = await ptz.move({ xDeg: 10, yDeg: 0 });
assert.equal(truncRes.ok, false);
assert.equal(truncRes.outcomeUnknown, true);
assert.equal(fbMoves.length, 0);
assert.equal(ptz.busy, false);

mockMode = 'oversized_response';
const bigRes = await ptz.move({ xDeg: 10, yDeg: 0 });
assert.equal(bigRes.ok, false);
assert.equal(bigRes.outcomeUnknown, true);
assert.equal(fbMoves.length, 0);

mockMode = 'post_dispatch_fault_secret';
const secretFault = await ptz.move({ xDeg: 15, yDeg: 0 });
assert.equal(secretFault.ok, false);
assert.ok(!String(secretFault.error || '').includes('SYNTHETIC_SECRET_TOKEN_XYZ'));
assert.equal(fbMoves.length, 0);

// Auth circuit breaker
mockMode = 'auth_fail';
const callsBeforeAuth = mockCalls.length;
const authRes1 = await ptz.move({ xDeg: 10, yDeg: 0 });
assert.equal(ptz.circuitOpen, true);
assert.ok(!String(ptz._lastError || '').includes('SYNTHETIC_SECRET_TOKEN_XYZ'));
assert.equal(authRes1.transport, 'ha-fallback');
const callsAfterAuth1 = mockCalls.length;
assert.equal(callsAfterAuth1, callsBeforeAuth + 1);
const authRes2 = await ptz.move({ xDeg: 10, yDeg: 0 });
assert.equal(mockCalls.length, callsAfterAuth1);

// 3. R1 (fence timeout refuses preset!), R2 (lazy Stop verify on manual_move + slow move fence),
//    R3 (follow -> manual takeover -> last disconnect restores HW baseline!), R10 (frigateDisabled: true!)
mockMode = 'ok';
const ptz2 = new DirectOnvifPTZ({
  host: '127.0.0.1',
  port: onvifPort,
  user: 'mockuser',
  pass: 'mockpass',
  fallbackPtz: mockFallback,
});
await ptz2.warmUp();
// R10: Explicitly disable Frigate network I/O in offline tracker test!
const tracker = new FrigatePersonTracker(ptz2, { frigateDisabled: true });
const mc = createMotorControl();
let onMsgCb = null;
let onCloseCb = null;
const fakeClient = {
  ws: {
    isOpen: true,
    bufferedBytes: 0,
    sendText() { return true; },
    onMessage(fn) { onMsgCb = fn; },
    onClose(fn) { onCloseCb = fn; return () => {}; },
  },
};
attachControlChannel(fakeClient, { ptz: ptz2, tracker, motorControl: mc, deadmanMs: 500, stopRetryDelayMs: 20 });

// R1 (Round 3): Quick keyup stop_move during first-use Stop verification MUST cancel manual_move before ContinuousMove!
{
  let releaseVerifyStop = null;
  const origEnsure = ptz2.ensureStopVerified.bind(ptz2);
  ptz2._stopSupported = false;
  ptz2._manualMoveSupported = false;
  ptz2.ensureStopVerified = async () => {
    await new Promise((r) => { releaseVerifyStop = r; });
    return origEnsure();
  };
  const cmBeforeVerifyRace = mockCalls.filter((c) => c.action === 'ContinuousMove').length;
  const firstMoveP = onMsgCb(JSON.stringify({ type: 'manual_move', xSpeed: 40, ySpeed: 0, reqId: 100 }), false);
  await sleep(15);
  // Keyup Stop arrives while first-use Stop verification is still pending!
  const stopDuringVerifyP = onMsgCb(JSON.stringify({ type: 'stop_move', reqId: 101 }), false);
  releaseVerifyStop?.();
  await Promise.all([firstMoveP, stopDuringVerifyP]);
  ptz2.ensureStopVerified = origEnsure;
  assert.equal(
    mockCalls.filter((c) => c.action === 'ContinuousMove').length,
    cmBeforeVerifyRace,
    'R1 (R3): ContinuousMove must NOT fire if stop_move arrived during Stop verification'
  );
  assert.equal(mc.active, false, 'R1 (R3): motor must remain inactive after cancelled first move');
}

// Explicit first manual_move verifies Stop lazily and starts ContinuousMove
await onMsgCb(JSON.stringify({ type: 'manual_move', xSpeed: 40, ySpeed: 0, reqId: 10 }), false);
assert.equal(ptz2.stopSupported, true);
assert.equal(mc.active, true);

// R1 & R2 (Round 3): Hung ContinuousMove + preset fence timeout refuses preset; when hung move settles,
// trailing confirmed Stop MUST run automatically and clear active/stopPending WITHOUT any extra client command!
mockMode = 'hang_continuous';
const hungP = onMsgCb(JSON.stringify({ type: 'manual_move', xSpeed: 60, ySpeed: 0, reqId: 11 }), false);
await sleep(25);
const presetsBeforeHang = mockCalls.filter((c) => c.action === 'GotoPreset').length;
const stopsBeforeHang = mockCalls.filter((c) => c.action === 'Stop').length;
const hangPresetRes = await dispatchPresetSafely(mc, ptz2, tracker, '3', { stopRetryDelayMs: 10, fenceWaitMs: 60 });
assert.equal(hangPresetRes.ok, false, 'R1: preset must be refused when move fence times out');
assert.equal(hangPresetRes.stopUnconfirmed, true);
assert.equal(mc.active, true);
assert.equal(mc.stopPending, true);
assert.equal(mockCalls.filter((c) => c.action === 'GotoPreset').length, presetsBeforeHang, 'R1: GotoPreset must NOT fire on fence timeout');
assert.ok(mockCalls.filter((c) => c.action === 'Stop').length > stopsBeforeHang, 'R1: best-effort Stop must be sent on fence timeout');
// Release the hung move and assert automatic trailing Stop clears active & stopPending with ZERO extra client command!
const stopsBeforeRelease = mockCalls.filter((c) => c.action === 'Stop').length;
mockMode = 'ok';
releaseHungMove?.();
await hungP;
await sleep(80);
assert.ok(mockCalls.filter((c) => c.action === 'Stop').length > stopsBeforeRelease, 'R2 (R3): trailing Stop MUST fire automatically when timed-out move settles');
assert.equal(mc.active, false, 'R2 (R3): active must clear automatically after trailing Stop');
assert.equal(mc.stopPending, false, 'R2 (R3): stopPending must clear automatically after trailing Stop');

mockMode = 'slow_continuous';
const idxBeforeSlow = mockCalls.length;
const slowMoveP = onMsgCb(JSON.stringify({ type: 'manual_move', xSpeed: 50, ySpeed: 0, reqId: 13 }), false);
await sleep(30);
const stopP = onMsgCb(JSON.stringify({ type: 'stop_move', reqId: 14 }), false);
await Promise.all([slowMoveP, stopP]);
const slowActions = mockCalls.slice(idxBeforeSlow).map((c) => c.action);
assert.equal(slowActions[0], 'ContinuousMove');
assert.equal(slowActions[slowActions.length - 1], 'Stop');
assert.equal(mc.active, false);

// R3 (Round 3): Preset takeover while startFollow() is still awaiting readTrackSwitches() (follow===null) MUST invalidate it!
{
  let releaseReadSw = null;
  const origRead = mockFallback.readTrackSwitches.bind(mockFallback);
  mockFallback.readTrackSwitches = () => new Promise((r) => {
    releaseReadSw = () => r({ hwAutoTrack: false, hwSmartTrackPeople: false });
  });
  tracker._handleFrigateEvent({
    type: 'new',
    after: { id: 'person_defer', camera: 'tapo_c210', label: 'person', score: 0.9, box: [50, 50, 150, 200] },
  });
  const pendingFollowP = tracker.startFollow({ id: 'person_defer', handoffToNpu: false });
  await sleep(15);
  assert.equal(tracker.follow, null, 'startFollow still awaiting switch read');
  await dispatchPresetSafely(mc, ptz2, tracker, '3');
  releaseReadSw?.();
  await pendingFollowP;
  mockFallback.readTrackSwitches = origRead;
  assert.equal(tracker.follow, null, 'R3 (R3): preset takeover must invalidate deferred startFollow even when follow was null');
}

// R5 (Round 3): Failed manual hw_autotrack toggle MUST NOT wipe saved pendingHwRestore baseline!
mockMode = 'ok';
tracker._handleFrigateEvent({
  type: 'new',
  after: { id: 'dog1', camera: 'tapo_c210', label: 'dog', score: 0.88, box: [128, 108, 256, 216] },
});
mockFallback.hwAutoTrack = true;
mockFallback.hwSmartTrackPeople = true;
await tracker.startFollow({ id: 'dog1', handoffToNpu: false });
assert.equal(mockFallback.hwAutoTrack, false, 'Follow paused HW Auto-Track');
{
  const origSetHw = mockFallback.setHwAutoTrack.bind(mockFallback);
  mockFallback.setHwAutoTrack = async () => ({ ok: false, verified: false, error: 'Simulated HA write failure' });
  await onMsgCb(JSON.stringify({ type: 'hw_autotrack', enabled: true, reqId: 150 }), false);
  mockFallback.setHwAutoTrack = origSetHw;
  assert.ok(tracker.pendingHwRestore !== null, 'R5 (R3): failed hw_autotrack toggle must preserve pendingHwRestore');
  // Now simulate last viewer disconnect -> preserved baseline MUST restore HW Auto-Track back to true!
  onCloseCb();
  await sleep(80);
  assert.equal(mockFallback.hwAutoTrack, true, 'R5 (R3): disconnect after failed hw_autotrack toggle must restore baseline');
  assert.equal(tracker.pendingHwRestore, null);
}

// Re-attach fresh listener to verify R3 (Round 2): follow -> manual preset takeover -> last disconnect restores baseline
{
  let onClose2 = null;
  const fakeClient2 = {
    ws: {
      isOpen: true,
      bufferedBytes: 0,
      sendText() { return true; },
      onMessage() {},
      onClose(fn) { onClose2 = fn; return () => {}; },
    },
  };
  attachControlChannel(fakeClient2, { ptz: ptz2, tracker, motorControl: mc, deadmanMs: 500, stopRetryDelayMs: 20 });
  mockFallback.hwAutoTrack = true;
  mockFallback.hwSmartTrackPeople = true;
  await tracker.startFollow({ id: 'dog1', handoffToNpu: false });
  assert.equal(mockFallback.hwAutoTrack, false);
  const takeoverRes = await dispatchPresetSafely(mc, ptz2, tracker, '3');
  assert.equal(takeoverRes.ok, true);
  assert.equal(tracker.follow, null);
  assert.ok(tracker.pendingHwRestore !== null);
  onClose2();
  await sleep(80);
  assert.equal(mockFallback.hwAutoTrack, true, 'R3: HW Auto-Track baseline must be restored on last disconnect after manual takeover');
  assert.equal(tracker.pendingHwRestore, null);
}

// R5 & R6: TapoPublisher reconnect checks WebRTC consumers when refCount=0, and acquireStream releases refCount on throw!
{
  let spawnCalls = 0;
  let stoppedCalls = 0;
  const pubR5 = new TapoPublisher('back_deck_2k', 'HD', {
    idleShutdownMs: 50,
    getConsumerCountFn: () => Promise.resolve(1), // WebRTC consumer active even with refCount=0
    ensureGo2rtcFn: () => Promise.resolve(true),
    onStopped: () => { stoppedCalls++; },
  });
  pubR5._spawnPipeline = async () => { spawnCalls++; };
  pubR5.running = true;
  pubR5.refCount = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    pubR5._scheduleReconnect();
    mock.timers.tick(1499);
    await setImmediate();
    assert.equal(spawnCalls, 0, 'R5: reconnect must wait for the 1500ms backoff');
    mock.timers.tick(1650 - 1499);
    await setImmediate();
    assert.equal(spawnCalls, 1, 'R5: publisher with refCount=0 but consumers>0 MUST reconnect');
    assert.equal(stoppedCalls, 0);
  } finally {
    pubR5.stop();
    mock.timers.reset();
  }

  let failStopped = 0;
  const pubR6 = new TapoPublisher('back_deck_2k', 'HD', {
    ensureGo2rtcFn: () => Promise.reject(new Error('Simulated go2rtc config missing')),
    onStopped: () => { failStopped++; },
  });
  let threw = false;
  try {
    await acquireStream('back_deck_2k', { back_deck_2k: pubR6 });
  } catch {
    threw = true;
  }
  assert.equal(threw, true);
  assert.equal(pubR6.refCount, 0, 'R6: acquireStream must release refCount when startup throws');
  assert.ok(failStopped >= 1, 'R6: release on already-failed publisher must invoke cleanup');
}

// === Round 4 Regression Tests (R1-R6) ===

// R6 (Round 4): Complete XML document validation — unclosed/mismatched/extra elements MUST be rejected
{
  const s = 'http://www.w3.org/2003/05/soap-envelope';
  const p = 'http://www.onvif.org/ver20/ptz/wsdl';
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse/></s:Body></s:Envelope>`, 'StopResponse'),
    true,
    'R6: valid self-closing StopResponse passes'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Header/><s:Body><tptz:StopResponse></tptz:StopResponse></s:Body></s:Envelope>`, 'StopResponse'),
    true,
    'R6: valid paired StopResponse with Header passes'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse></s:Body></s:Envelope>`, 'StopResponse'),
    false,
    'R6: unclosed StopResponse MUST be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse></tptz:Wrong></s:Body></s:Envelope>`, 'StopResponse'),
    false,
    'R6: mismatched closing tag MUST be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse/><tptz:Extra/></s:Body></s:Envelope>`, 'StopResponse'),
    false,
    'R6: multiple Body children MUST be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse><x></tptz:StopResponse></s:Body></s:Envelope>`, 'StopResponse'),
    false,
    'R6: unclosed nested child MUST be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse/></s:Body></s:Envelope><junk/>`, 'StopResponse'),
    false,
    'R6: trailing markup after Envelope MUST be rejected'
  );
}

// R1 (Round 4): Timed-out fence whose older best-effort Stop returns LAST must NOT undo a later confirmed trailing Stop
{
  const mcR1 = createMotorControl();
  let releaseOldMove;
  let releaseOldBestEffortStop;
  let stopCallCount = 0;
  const mockPtzR1 = {
    stopSupported: true,
    manualMoveSupported: true,
    async manualMove() {
      return new Promise((r) => {
        releaseOldMove = () => r({ ok: true });
      });
    },
    async stopMove() {
      stopCallCount++;
      if (stopCallCount === 1) {
        // Older best-effort Stop from fence timeout — held until AFTER trailing Stop finishes!
        return new Promise((r) => {
          releaseOldBestEffortStop = () => r({ ok: true });
        });
      }
      return { ok: true };
    },
  };
  let onMsgR1 = null;
  const clientR1 = {
    ws: {
      isOpen: true,
      bufferedBytes: 0,
      sendText() { return true; },
      onMessage(fn) { onMsgR1 = fn; return () => {}; },
      onClose() { return () => {}; },
    },
  };
  const detachR1 = attachControlChannel(clientR1, {
    ptz: mockPtzR1,
    tracker,
    motorControl: mcR1,
    deadmanMs: 5000,
    stopRetryDelayMs: 10,
  });
  // Start manual_move (stays in-flight)
  const moveTask = onMsgR1(JSON.stringify({ type: 'manual_move', xSpeed: 30, ySpeed: 0, reqId: 901 }), false);
  await sleep(15);
  assert.equal(mcR1.inFlightManualMoves.size, 1);

  // Trigger a fenced stop with short fenceWaitMs so it times out and awaits best-effort Stop (#1)
  mcR1.gen++;
  const fenceStopP = confirmManualStop(mcR1, mockPtzR1, 'fence_test', { fenceWaitMs: 30, retryDelayMs: 10 });
  await sleep(55);
  assert.equal(stopCallCount, 1, 'R1: fence timeout dispatched best-effort Stop #1');

  // Now old move settles -> triggers trailing confirmed Stop (#2) which clears active/stopPending
  releaseOldMove();
  await moveTask;
  await sleep(30);
  assert.equal(stopCallCount, 2, 'R1: trailing confirmed Stop #2 ran');
  assert.equal(mcR1.active, false);
  assert.equal(mcR1.stopPending, false);

  // Finally release the older best-effort Stop #1 LAST
  releaseOldBestEffortStop();
  const fenceRes = await fenceStopP;
  assert.equal(fenceRes.ok, true, 'R1: older fence stop observes alreadyStopped');
  assert.equal(fenceRes.alreadyStopped, true);
  assert.equal(mcR1.active, false, 'R1: older fence stop MUST NOT set active back to true');
  assert.equal(mcR1.stopPending, false, 'R1: older fence stop MUST NOT set stopPending back to true');
  detachR1();
}

// R2 (Round 4): If a newer manual_move succeeds while an older Stop is pending, Stop MUST return ok:false, cancelled:true
{
  const mcR2 = createMotorControl();
  mcR2.active = true;
  let releaseOldStop;
  const mockPtzR2 = {
    stopSupported: true,
    manualMoveSupported: true,
    async stopMove() {
      return new Promise((r) => {
        releaseOldStop = () => r({ ok: true });
      });
    },
    async manualMove() {
      return { ok: true };
    },
  };
  let onMsgR2 = null;
  const clientR2 = {
    ws: {
      isOpen: true,
      bufferedBytes: 0,
      sendText() { return true; },
      onMessage(fn) { onMsgR2 = fn; return () => {}; },
      onClose() { return () => {}; },
    },
  };
  const detachR2 = attachControlChannel(clientR2, {
    ptz: mockPtzR2,
    tracker,
    motorControl: mcR2,
    deadmanMs: 5000,
    stopRetryDelayMs: 10,
  });

  const stopP = confirmManualStop(mcR2, mockPtzR2, 'old_stop', { retryDelayMs: 10 });
  await sleep(15);
  // Newer manual_move arrives and succeeds while older Stop is awaiting response
  await onMsgR2(JSON.stringify({ type: 'manual_move', xSpeed: 40, ySpeed: 0, reqId: 902 }), false);
  assert.equal(mcR2.active, true);
  assert.ok(mcR2.deadManTimer !== null, 'R2: newer manual_move armed deadman');

  // Now older Stop resolves ok:true -> must report cancelled, NOT ok:true, and leave newer move intact
  releaseOldStop();
  const stopRes = await stopP;
  assert.equal(stopRes.ok, false, 'R2: superseded Stop must NOT return ok:true');
  assert.equal(stopRes.cancelled, true, 'R2: superseded Stop must return cancelled:true');
  assert.equal(mcR2.active, true, 'R2: newer manual_move must remain active');
  assert.ok(mcR2.deadManTimer !== null, 'R2: newer manual_move deadman must remain armed');
  clearTimeout(mcR2.deadManTimer);
  mcR2.deadManTimer = null;
  detachR2();
}

// R3 (Round 4): Preset queued on HA fallback MUST NOT dispatch after a newer Stop increments mc.gen
{
  const mcR3 = createMotorControl();
  const haPtz = new HomeAssistantPTZ();
  const haCalls = [];
  let releaseBlocker;
  haPtz.haRequest = async (reqPath, payload) => {
    haCalls.push({ reqPath, payload });
    return {};
  };
  // Block HA queue with an earlier queued item
  const blockerP = haPtz._enqueue(() => new Promise((r) => { releaseBlocker = r; }));

  // Direct ONVIF fails pre-dispatch (circuit open / unreachable) so DirectOnvifPTZ falls back to haPtz
  const ptzR3 = new DirectOnvifPTZ({
    host: '127.0.0.1',
    port: 1,
    user: 'u',
    pass: 'p',
    fallbackPtz: haPtz,
    requestTimeoutMs: 200,
  });
  ptzR3._circuitOpenUntil = Date.now() + 60_000;

  const presetP = dispatchPresetSafely(mcR3, ptzR3, null, 'preset-1');
  await sleep(15);
  // Newer Stop supersedes the queued preset BEFORE the HA queue drains!
  mcR3.gen++;
  releaseBlocker();
  await blockerP;
  const presetRes = await presetP;
  assert.equal(presetRes.ok, false, 'R3: cancelled queued HA preset must return ok:false');
  assert.equal(presetRes.cancelled, true, 'R3: cancelled queued HA preset must return cancelled:true');
  assert.equal(
    haCalls.filter((c) => c.reqPath === '/api/services/select/select_option').length,
    0,
    'R3: HA select_option MUST NOT be called after preset is cancelled by Stop'
  );
  await ptzR3.revoke();
}

// R4 (Round 4): Manual aimAtPoint MUST invalidate deferred startFollow even when tracker.follow is still null
{
  let releaseReadAim;
  const origReadAim = mockFallback.readTrackSwitches.bind(mockFallback);
  mockFallback.readTrackSwitches = () => new Promise((r) => {
    releaseReadAim = () => r({ hwAutoTrack: false, hwSmartTrackPeople: false });
  });
  tracker._handleFrigateEvent({
    type: 'new',
    after: { id: 'person_aim_defer', camera: 'tapo_c210', label: 'person', score: 0.91, box: [40, 40, 140, 180] },
  });
  const pendingFollowAimP = tracker.startFollow({ id: 'person_aim_defer', handoffToNpu: false });
  await sleep(15);
  assert.equal(tracker.follow, null, 'R4: startFollow still awaiting switch read');
  mockMode = 'ok';
  const aimRes = await tracker.aimAtPoint(0.75, 0.5, true);
  assert.equal(aimRes.ok, true);
  releaseReadAim?.();
  await pendingFollowAimP;
  mockFallback.readTrackSwitches = origReadAim;
  assert.equal(tracker.follow, null, 'R4: manual aim must invalidate deferred startFollow even when follow was null');
}

// R5 (Round 4): Software-follow step waiting for direct PTZ pre-dispatch failure MUST NOT dispatch via HA after cancel
{
  let releaseDirectFail;
  let haMoveDispatched = 0;
  const fbR5 = new HomeAssistantPTZ();
  fbR5.hwAutoTrack = false;
  fbR5.hwSmartTrackPeople = false;
  fbR5.readTrackSwitches = async () => ({ hwAutoTrack: false, hwSmartTrackPeople: false, angle: 20 });
  fbR5.setHwAutoTrack = async () => ({ ok: true, verified: true, hwAutoTrack: false, hwSmartTrackPeople: false });
  fbR5.haRequest = async (reqPath) => {
    haMoveDispatched++;
    return { reqPath };
  };

  const ptzR5 = new DirectOnvifPTZ({
    host: '127.0.0.1',
    port: onvifPort,
    user: 'u',
    pass: 'p',
    fallbackPtz: fbR5,
  });
  ptzR5._soapRequest = () => new Promise((_, rej) => {
    releaseDirectFail = () => {
      const e = new Error('Simulated pre-dispatch failure');
      e.preDispatch = true;
      e.errorKind = 'unreachable';
      rej(e);
    };
  });

  const trackerR5 = new FrigatePersonTracker(ptzR5, { frigateDisabled: true });
  trackerR5._handleFrigateEvent({
    type: 'new',
    after: { id: 'person_r5', camera: 'tapo_c210', label: 'person', score: 0.92, box: [500, 150, 620, 340] },
  });
  await trackerR5.startFollow({ id: 'person_r5', handoffToNpu: false });
  await sleep(15);
  assert.ok(typeof releaseDirectFail === 'function', 'R5: software follow step entered direct PTZ');

  // Cancel follow BEFORE direct PTZ rejects pre-dispatch!
  await trackerR5.stopFollow({ restoreHw: false });
  releaseDirectFail();
  await sleep(30);
  assert.equal(haMoveDispatched, 0, 'R5: cancelled software-follow step MUST NOT fall back to HA move');
  trackerR5.stop();
  await ptzR5.revoke();
}

// === Round 5 Regression Tests (R1-R6) ===

// R4 (Round 5): Unbound attribute prefix & undeclared entity references MUST be rejected
{
  const s = 'http://www.w3.org/2003/05/soap-envelope';
  const p = 'http://www.onvif.org/ver20/ptz/wsdl';
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse bad:attr="1"/></s:Body></s:Envelope>`, 'StopResponse'),
    false,
    'R4 (R5): unbound attribute prefix MUST be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse>&undeclared;</tptz:StopResponse></s:Body></s:Envelope>`, 'StopResponse'),
    false,
    'R4 (R5): undeclared entity in text MUST be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}"><s:Body><tptz:StopResponse a="&bogus;"/></s:Body></s:Envelope>`, 'StopResponse'),
    false,
    'R4 (R5): undeclared entity in attribute MUST be rejected'
  );
  assert.equal(
    hasExpectedSoapResponse(`<s:Envelope xmlns:s="${s}" xmlns:tptz="${p}" xmlns:x="urn:ok"><s:Body><tptz:StopResponse x:ok="1 &amp; &#65;">&lt;ok&gt;</tptz:StopResponse></s:Body></s:Envelope>`, 'StopResponse'),
    true,
    'R4 (R5): bound attribute prefix and predefined/numeric entities pass'
  );
}

// R1 (Round 5): Cancelling preset while _getToken() is pending MUST NOT dispatch HA POST
{
  const haR1 = new HomeAssistantPTZ();
  let releaseTok;
  haR1._getToken = () => new Promise((r) => { releaseTok = () => r('fake-token'); });
  let fetchCalled = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalled++; return { ok: true, status: 200, json: async () => ({}) }; };
  try {
    let cancelled = false;
    const p = haR1.gotoPreset('preset-1', { isCancelled: () => cancelled });
    await sleep(15);
    cancelled = true;
    releaseTok();
    const res = await p;
    assert.equal(res.ok, false, 'R1 (R5): preset cancelled during _getToken must fail');
    assert.equal(res.cancelled, true, 'R1 (R5): preset cancelled during _getToken must set cancelled:true');
    assert.equal(fetchCalled, 0, 'R1 (R5): zero HA POSTs after cancellation during _getToken');
  } finally {
    globalThis.fetch = origFetch;
  }
}

// R2 (Round 5): Cancelled NPU handoff aim MUST NOT dispatch motor move or throw aim failure
{
  let aimMoveCalls = 0;
  let releaseAimBlocker;
  const ptzR2 = {
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    async readTrackSwitches() { return { hwAutoTrack: false, hwSmartTrackPeople: false }; },
    async setHwAutoTrack() { return { ok: true, verified: true, hwAutoTrack: true, hwSmartTrackPeople: true }; },
    async move({ isCancelled }) {
      await new Promise((r) => { releaseAimBlocker = r; });
      if (isCancelled?.()) return { ok: false, cancelled: true, moved: [] };
      aimMoveCalls++;
      return { ok: true, moved: ['right:10'] };
    },
  };
  const trackerR2 = new FrigatePersonTracker(ptzR2, { frigateDisabled: true });
  trackerR2._handleFrigateEvent({
    type: 'new',
    after: { id: 'p_npu', camera: 'tapo_c210', label: 'person', score: 0.95, box: [500, 120, 620, 320] },
  });
  const npuP = trackerR2.startFollow({ id: 'p_npu', handoffToNpu: true });
  await sleep(15);
  await trackerR2.stopFollow({ restoreHw: false });
  releaseAimBlocker?.();
  const stR2 = await npuP; // Must resolve cleanly (not reject!)
  assert.equal(stR2.follow, null, 'R2 (R5): cancelled NPU handoff ends with follow=null');
  assert.equal(aimMoveCalls, 0, 'R2 (R5): cancelled NPU handoff must not move camera');
  trackerR2.stop();
}

// R3 (Round 5): Manual hw_autotrack override during in-flight follow must NOT be overwritten by stale rollback
{
  const writeLog = [];
  let releaseFollowOff;
  const ptzR3 = {
    hwAutoTrack: true,
    hwSmartTrackPeople: true,
    async readTrackSwitches() { return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople }; },
    async setHwAutoTrack(val) {
      const want = typeof val === 'boolean' ? val : Boolean(val?.autoTrack);
      writeLog.push(want);
      if (writeLog.length === 1) {
        await new Promise((r) => { releaseFollowOff = r; });
      }
      this.hwAutoTrack = want;
      this.hwSmartTrackPeople = want;
      return { ok: true, verified: true, hwAutoTrack: want, hwSmartTrackPeople: want };
    },
    async move() { return { ok: true, moved: [] }; },
  };
  const trackerR3 = new FrigatePersonTracker(ptzR3, { frigateDisabled: true });
  trackerR3._handleFrigateEvent({
    type: 'new',
    after: { id: 'p_r3', camera: 'tapo_c210', label: 'person', score: 0.93, box: [200, 100, 320, 260] },
  });
  const followP = trackerR3.startFollow({ id: 'p_r3', handoffToNpu: false });
  await sleep(15);
  // Manual override arrives while follow's initial HW-off write is still in flight
  const overrideP = trackerR3.setManualHwAutoTrack(false);
  await sleep(15);
  releaseFollowOff();
  await Promise.all([followP, overrideP]);
  assert.equal(ptzR3.hwAutoTrack, false, 'R3 (R5): final HW state must remain false (override wins, no stale restore to true)');
  assert.equal(trackerR3.pendingHwRestore, null, 'R3 (R5): verified override clears pendingHwRestore');
  assert.deepEqual(writeLog, [false, false], 'R3 (R5): stale rollback must NOT write true after override');
  trackerR3.stop();
}

// R5 (Round 5): startFollow({ requireActiveListener: true }) MUST reject with 409 when no viewer is connected
{
  const trackerR5v = new FrigatePersonTracker(mockFallback, { frigateDisabled: true });
  trackerR5v._handleFrigateEvent({
    type: 'new',
    after: { id: 'p_noview', camera: 'tapo_c210', label: 'person', score: 0.9, box: [100, 100, 200, 250] },
  });
  let errCode = null;
  try {
    await trackerR5v.startFollow({ id: 'p_noview', requireActiveListener: true });
  } catch (err) {
    errCode = err.statusCode || err.message;
  }
  assert.equal(errCode, 409, 'R5 (R5): follow without active viewer session must reject with 409');
  trackerR5v.stop();
}

// Sol Final Regression: Software follow starting while manual HW-enable write is pending MUST wait,
// pause onboard tracking back OFF, and NEVER issue a software-follow move while HW tracking is ON!
{
  let releaseManualEnable;
  let heldOnce = false;
  let moveHwState = null;
  const ptzSol = {
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    async readTrackSwitches() {
      return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
    async setHwAutoTrack(val) {
      const want = typeof val === 'boolean' ? val : Boolean(val?.autoTrack);
      if (want === true && !heldOnce) {
        heldOnce = true;
        await new Promise((r) => { releaseManualEnable = r; });
      }
      this.hwAutoTrack = want;
      this.hwSmartTrackPeople = want;
      return { ok: true, verified: true, hwAutoTrack: want, hwSmartTrackPeople: want };
    },
    async move() {
      moveHwState = { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      return { ok: true, moved: ['right:15'] };
    },
  };
  const trackerSol = new FrigatePersonTracker(ptzSol, { frigateDisabled: true });
  trackerSol._handleFrigateEvent({
    type: 'new',
    after: { id: 'p_sol', camera: 'tapo_c210', label: 'person', score: 0.94, box: [500, 120, 620, 320] },
  });
  const enableP = trackerSol.setManualHwAutoTrack(true);
  await sleep(15);
  const followP = trackerSol.startFollow({ id: 'p_sol', handoffToNpu: false });
  await sleep(15);
  assert.equal(moveHwState, null, 'Sol: software follow must NOT move while manual HW-enable is pending');
  releaseManualEnable();
  await Promise.all([enableP, followP]);
  assert.deepEqual(moveHwState, { hwAutoTrack: false, hwSmartTrackPeople: false }, 'Sol: onboard HW tracking MUST be verified off before first software-follow move');
  assert.equal(ptzSol.hwAutoTrack, false, 'Sol: final HW tracking state is off while software follow is active');
  assert.equal(trackerSol.follow?.status, 'locked');
  await trackerSol.stopFollow({ restoreHw: true });
  assert.equal(ptzSol.hwAutoTrack, true, 'Sol: stopping follow restores the manual-enable true baseline');
  trackerSol.stop();
}

// Sol R2 Regression A: Same-turn setManualHwAutoTrack(true) + startFollow() MUST serialize
// manual enable FIRST in FIFO so follow pauses HW back OFF before locking/moving!
{
  const ops = [];
  const ptzSameTurn = {
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    async readTrackSwitches() {
      return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
    async setHwAutoTrack(val) {
      const want = typeof val === 'boolean' ? val : Boolean(val?.autoTrack);
      ops.push(`set:${want}`);
      await sleep(10);
      this.hwAutoTrack = want;
      this.hwSmartTrackPeople = want;
      return { ok: true, verified: true, hwAutoTrack: want, hwSmartTrackPeople: want };
    },
    async move() {
      ops.push(`move:hw=${this.hwAutoTrack}`);
      return { ok: true, moved: ['right:10'] };
    },
  };
  const trackerST = new FrigatePersonTracker(ptzSameTurn, { frigateDisabled: true });
  trackerST._handleFrigateEvent({
    type: 'new',
    after: { id: 'p_st', camera: 'tapo_c210', label: 'person', score: 0.94, box: [500, 120, 620, 320] },
  });
  // Same-turn invocation (zero await between calls!)
  const pEnable = trackerST.setManualHwAutoTrack(true);
  const pFollow = trackerST.startFollow({ id: 'p_st', handoffToNpu: false });
  await Promise.all([pEnable, pFollow]);
  assert.deepEqual(ops, ['set:true', 'set:false', 'move:hw=false'], 'Sol R2-A: same-turn manual enable runs first, follow pauses HW back off before moving');
  assert.equal(ptzSameTurn.hwAutoTrack, false);
  trackerST.stop();
}

// Sol R2 Regression B: Stale software follow MUST NOT step on Frigate updates while NPU handoff is in flight
{
  let releaseNpuWrite;
  let stepMovesDuringHandoff = 0;
  let handoffStarted = false;
  const ptzNpuRace = {
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    async readTrackSwitches() {
      return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
    async setHwAutoTrack(val) {
      const want = typeof val === 'boolean' ? val : Boolean(val?.autoTrack);
      if (want === true) {
        this.hwAutoTrack = true; // camera already enabled onboard tracking before readback finishes
        this.hwSmartTrackPeople = true;
        await new Promise((r) => { releaseNpuWrite = r; });
      } else {
        this.hwAutoTrack = false;
        this.hwSmartTrackPeople = false;
      }
      return { ok: true, verified: true, hwAutoTrack: want, hwSmartTrackPeople: want };
    },
    async move() {
      if (handoffStarted) stepMovesDuringHandoff++;
      return { ok: true, moved: ['right:10'] };
    },
  };
  const trackerNpu = new FrigatePersonTracker(ptzNpuRace, { frigateDisabled: true });
  trackerNpu._handleFrigateEvent({
    type: 'new',
    after: { id: 'p_npu_race', camera: 'tapo_c210', label: 'person', score: 0.95, box: [260, 140, 380, 260] },
  });
  await trackerNpu.startFollow({ id: 'p_npu_race', handoffToNpu: false });
  assert.equal(trackerNpu.follow?.status, 'locked');

  // Begin NPU handoff (onboard tracking turns ON while readback is pending)
  const handoffP = trackerNpu.startFollow({ id: 'p_npu_race', handoffToNpu: true });
  await sleep(15);
  handoffStarted = true;
  // Frigate update moves target far off-center while NPU handoff is still awaiting readback
  trackerNpu._handleFrigateEvent({
    type: 'update',
    after: { id: 'p_npu_race', camera: 'tapo_c210', label: 'person', score: 0.96, box: [500, 140, 620, 260] },
  });
  await sleep(15);
  assert.equal(stepMovesDuringHandoff, 0, 'Sol R2-B: stale software follow MUST NOT move during in-flight NPU handoff');
  releaseNpuWrite();
  await handoffP;
  assert.equal(trackerNpu.follow?.status, 'npu-handoff');
  trackerNpu.stop();
}

// Sol R3 Regression: Failed NPU handoff from active software follow MUST clear follow (no zombie 'locked' state)
{
  const ptzFailNpu = {
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    async readTrackSwitches() { return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople }; },
    async setHwAutoTrack(val) {
      const want = typeof val === 'boolean' ? val : Boolean(val?.autoTrack);
      if (want === true) return { ok: false, verified: false, hwAutoTrack: false, hwSmartTrackPeople: false, error: 'Simulated NPU enable fail' };
      this.hwAutoTrack = false;
      this.hwSmartTrackPeople = false;
      return { ok: true, verified: true, hwAutoTrack: false, hwSmartTrackPeople: false };
    },
    async move() { return { ok: true, moved: ['right:5'] }; },
  };
  const trackerFailNpu = new FrigatePersonTracker(ptzFailNpu, { frigateDisabled: true });
  trackerFailNpu._handleFrigateEvent({
    type: 'new',
    after: { id: 'p_fail_npu', camera: 'tapo_c210', label: 'person', score: 0.94, box: [260, 140, 380, 260] },
  });
  await trackerFailNpu.startFollow({ id: 'p_fail_npu', handoffToNpu: false });
  assert.equal(trackerFailNpu.follow?.status, 'locked');
  let failed = false;
  try {
    await trackerFailNpu.startFollow({ id: 'p_fail_npu', handoffToNpu: true });
  } catch {
    failed = true;
  }
  assert.equal(failed, true);
  assert.equal(trackerFailNpu.follow, null, 'Sol R3: failed NPU handoff MUST clear stale follow instead of leaving zombie locked state');
  trackerFailNpu.stop();
}

await ptz.revoke();
await ptz2.revoke();
tracker.stop();
onvifServer.close();
console.log('PASS offline direct ONVIF PTZ + Rounds 1-5 + Sol R1/R2/R3 regression tests');

// 4. Optional Live Read-Only & Daytime-Guarded Actuation Verification (R2: ZERO motor calls in --live!)
if (args.has('--live')) {
  const livePtz = new DirectOnvifPTZ();
  const w = await livePtz.warmUp();
  assert.equal(w.ok, true, `Live ONVIF warmUp failed: ${w.error}`);
  assert.equal(livePtz.stopSupported, false, 'R2: read-only --live warmUp must NOT probe/send Stop');
  assert.equal(livePtz.continuousAvailable, true);
  const st = await livePtz.getStatus();
  assert.equal(st.ok, true);
  assert.equal(st.measured, true);
  console.log(`LIVE READ-ONLY ONVIF OK (0 motor commands): warmUp=${w.rttMs}ms status=${st.rttMs}ms pos=(${st.position.x.toFixed(4)}, ${st.position.y.toFixed(4)}) presets=${JSON.stringify(w.presets.map((p) => p.name))}`);

  if (args.has('--actuate')) {
    // R2: Enforce configurable daytime 09:00-17:00 guard BEFORE the very first motor command (including Stop verify)!
    const actTz = (process.env.ACTUATION_TZ || process.env.TZ || 'UTC').trim() || 'UTC';
    const localHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: actTz, hour: '2-digit', hour12: false }).format(new Date()));
    assert.ok(localHour >= 9 && localHour < 17, `Refusing live actuation outside 09:00-17:00 ${actTz} (hour=${localHour})`);

    const startPos = st.position;
    try {
      const vStop = await livePtz.ensureStopVerified();
      assert.equal(vStop.ok, true, 'Live C210 must return valid ONVIF StopResponse');
      const m1 = await livePtz.move({ xDeg: 5, yDeg: 3 });
      assert.equal(m1.ok, true);
      assert.equal(m1.transport, 'direct-onvif');
      await sleep(700);
      const mid = await livePtz.getStatus();
      assert.equal(mid.measured, true);
      const s1 = await livePtz.stopMove();
      assert.equal(s1.ok, true);
      console.log(`LIVE ACTUATE NUDGE OK: stopVerify=${vStop.rttMs}ms move=${m1.rttMs}ms stop=${s1.rttMs}ms midPos=(${mid.position.x.toFixed(4)}, ${mid.position.y.toFixed(4)})`);
    } finally {
      const rest = await livePtz.absoluteMove(startPos.x, startPos.y);
      assert.equal(rest.ok, true);
      await sleep(900);
      const endSt = await livePtz.getStatus();
      assert.equal(endSt.ok, true);
      assert.equal(endSt.measured, true);
      const dx = Math.abs(endSt.position.x - startPos.x);
      const dy = Math.abs(endSt.position.y - startPos.y);
      console.log(`LIVE RESTORE OK: rtt=${rest.rttMs}ms final=(${endSt.position.x.toFixed(4)}, ${endSt.position.y.toFixed(4)}) err=(${dx.toFixed(5)}, ${dy.toFixed(5)})`);
      assert.ok(dx < 0.005 && dy < 0.005, `Restore drift too large: dx=${dx} dy=${dy}`);
    }
  }
  await livePtz.revoke();
}
