#!/usr/bin/env node
/**
 * Unit & Mock-Broker Integration Tests for HomeAssistantMqttBridge (ha_mqtt_bridge.mjs)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  HomeAssistantMqttBridge,
  buildPublishPacket,
  decodeRemainingLength,
  encodeRemainingLength,
  loadMqttConfigFromFrigate,
  parsePublishBody,
} from '../ha_mqtt_bridge.mjs';
import { FrigatePersonTracker } from '../ptz_tracker.mjs';

function parsePacketFromStream(buf) {
  if (buf.length < 2) return null;
  const rem = decodeRemainingLength(buf, 1);
  if (!rem) return null;
  const total = 1 + rem.bytesRead + rem.length;
  if (buf.length < total) return null;
  return {
    header: buf[0],
    type: buf[0] >> 4,
    body: buf.subarray(1 + rem.bytesRead, total),
    rest: buf.subarray(total),
  };
}

function buildQos1Publish(topic, payload, packetId) {
  const tb = Buffer.from(topic, 'utf8');
  const tlen = Buffer.allocUnsafe(2);
  tlen.writeUInt16BE(tb.length, 0);
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId, 0);
  const pb = Buffer.from(payload, 'utf8');
  const body = Buffer.concat([tlen, tb, pid, pb]);
  return Buffer.concat([Buffer.from([0x32]), encodeRemainingLength(body.length), body]);
}

async function waitFor(predicate, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function runTests() {
  console.log('=== 1. MQTT 3.1.1 Wire Codec & Frigate Config Parser Tests ===');
  for (const n of [0, 1, 127, 128, 16383, 16384, 2097151]) {
    const enc = encodeRemainingLength(n);
    const wrapped = Buffer.concat([Buffer.from([0x30]), enc]);
    const dec = decodeRemainingLength(wrapped, 1);
    assert.equal(dec.length, n, `Remaining length round-trip failed for ${n}`);
    assert.equal(dec.bytesRead, enc.length);
  }
  assert.equal(decodeRemainingLength(Buffer.from([0x30, 0x80]), 1), null, 'Incomplete remaining length returns null');

  const pubPkt = buildPublishPacket('a/b', '{"ok":true}', { retain: true });
  const parsed = parsePacketFromStream(pubPkt);
  assert.equal(parsed.type, 3);
  assert.equal(parsed.header & 0x01, 1);
  const pub = parsePublishBody(parsed.header, parsed.body);
  assert.equal(pub.topic, 'a/b');
  assert.equal(pub.payload, '{"ok":true}');
  assert.equal(pub.qos, 0);
  assert.equal(pub.retain, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-mqtt-test-'));
  const tmpCfg = path.join(tmpDir, 'config.yaml');
  try {
    fs.writeFileSync(
      tmpCfg,
      [
        'tls:',
        '  enabled: false',
        'mqtt:',
        '  enabled: true',
        '  host: mqtt.example.test',
        '  port: 1883',
        '  user: "homeassistant"',
        "  password: 's3cr3t-value'",
        'objects:',
        '  track:',
        '    - person',
      ].join('\n'),
      { mode: 0o600 }
    );
    const mc = loadMqttConfigFromFrigate(tmpCfg);
    assert.deepEqual(mc, {
      host: 'mqtt.example.test',
      port: 1883,
      user: 'homeassistant',
      password: 's3cr3t-value',
    });

    fs.writeFileSync(tmpCfg, 'mqtt:\n  enabled: false\n  host: 127.0.0.1\n', { mode: 0o600 });
    assert.throws(() => loadMqttConfigFromFrigate(tmpCfg), /MQTT disabled/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log('  [PASS] Remaining-length codec, PUBLISH parse, and Frigate MQTT config parser');

  console.log('=== 2. Mock TCP MQTT Broker Integration Tests ===');
  const receivedPublishes = [];
  const pubacks = [];
  let connectCount = 0;
  let disconnectSeen = false;
  let clientSocket = null;

  const broker = net.createServer((sock) => {
    clientSocket = sock;
    let rx = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (true) {
        const pkt = parsePacketFromStream(rx);
        if (!pkt) break;
        rx = pkt.rest;
        if (pkt.type === 1) {
          connectCount++;
          // CONNACK accepted
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (pkt.type === 8) {
          // SUBSCRIBE -> SUBACK
          const pid = pkt.body.readUInt16BE(0);
          sock.write(Buffer.from([0x90, 0x03, pid >> 8, pid & 0xff, 0x00]));
        } else if (pkt.type === 3) {
          const p = parsePublishBody(pkt.header, pkt.body);
          if (p) {
            receivedPublishes.push({
              topic: p.topic,
              payload: p.payload,
              retain: Boolean(pkt.header & 0x01),
            });
          }
        } else if (pkt.type === 4) {
          // PUBACK
          pubacks.push(pkt.body.readUInt16BE(0));
        } else if (pkt.type === 12) {
          // PINGREQ -> PINGRESP
          sock.write(Buffer.from([0xd0, 0x00]));
        } else if (pkt.type === 14) {
          disconnectSeen = true;
        }
      }
    });
  });

  await new Promise((resolve) => broker.listen(0, '127.0.0.1', resolve));
  const brokerPort = broker.address().port;

  const calls = {
    moves: [],
    aims: [],
    follows: [],
    stopFollows: [],
    stops: [],
    hwAutoTracks: [],
    haStreams: [],
  };

  let haStreamEnabled = true;
  const motorControl = { gen: 0 };
  const fakePtz = {
    _connected: true,
    _lastRttMs: 11.4,
    circuitOpen: false,
    stopSupported: false,
    hwAutoTrack: true,
    hwSmartTrackPeople: false,
    async warmUp() {
      return { ok: true };
    },
    async readTrackSwitches() {
      return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
    async move({ xDeg, yDeg, isCancelled }) {
      assert.equal(typeof isCancelled, 'function');
      assert.equal(isCancelled(), false);
      calls.moves.push({ xDeg, yDeg });
      this._lastRttMs = 11.8;
      return { ok: true, moved: [], x: xDeg, y: yDeg, rttMs: 11.8, transport: 'direct-443' };
    },
    async setHwAutoTrack(enabled) {
      calls.hwAutoTracks.push(enabled);
      this.hwAutoTrack = Boolean(enabled);
      this.hwSmartTrackPeople = Boolean(enabled);
      return { ok: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
  };

  const fakeTracker = {
    follow: null,
    objects: [{ id: 'p1', label: 'person' }],
    broadcast() {},
    getState() {
      return {
        objects: this.objects,
        follow: this.follow,
        hwAutoTrack: fakePtz.hwAutoTrack,
        hwSmartTrackPeople: fakePtz.hwSmartTrackPeople,
      };
    },
    async startFollow(opts) {
      calls.follows.push(opts);
      this.follow = { id: opts.id || 'p1', status: opts.handoffToNpu ? 'npu-handoff' : 'locked' };
      return this.getState();
    },
    async stopFollow(opts) {
      calls.stopFollows.push(opts);
      this.follow = null;
      return this.getState();
    },
    async aimAtPoint(x, y, stopActive) {
      calls.aims.push({ x, y, stopActive });
      return { ok: true };
    },
  };

  const bridge = new HomeAssistantMqttBridge({
    mqttConfig: { host: '127.0.0.1', port: brokerPort, user: 'u', password: 'p' },
    ptz: fakePtz,
    tracker: fakeTracker,
    motorControl,
    confirmStop: async (reason) => {
      calls.stops.push(reason);
      return { ok: true };
    },
    getPtzStatus: () => ({
      transport: 'direct-443',
      connected: true,
      lastRttMs: fakePtz._lastRttMs,
      circuitOpen: false,
    }),
    getViewerCount: () => 1,
    getHaStreamEnabled: () => haStreamEnabled,
    setHaStreamEnabled: async (en) => {
      haStreamEnabled = Boolean(en);
      calls.haStreams.push(haStreamEnabled);
      return haStreamEnabled;
    },
    getHaStreamRunning: () => haStreamEnabled,
    log: { log() {}, warn() {} },
  });

  try {
    bridge.start();
    await waitFor(
      () => receivedPublishes.some((p) => p.topic === 'tapo_c660_direct/availability' && p.payload === 'online'),
      3000,
      'MQTT connect + online availability'
    );
    assert.equal(connectCount, 1);

    const discoveryTopics = new Set(
      receivedPublishes
        .filter((p) => p.topic.startsWith('homeassistant/') && p.topic.endsWith('/config'))
        .map((p) => p.topic)
    );
    assert.equal(discoveryTopics.size, 15, `Expected 15 discovery entities, got ${discoveryTopics.size}`);
    for (const p of receivedPublishes.filter((x) => x.topic.startsWith('homeassistant/'))) {
      assert.equal(p.retain, true);
      const doc = JSON.parse(p.payload);
      assert.ok(doc.unique_id.startsWith('tapo_c660_direct_'));
      assert.ok(doc.device?.identifiers?.includes('tapo_c660_direct'));
    }
    console.log('  [PASS] All 15 retained HA MQTT Discovery entities published & validated');

    // Verify QoS 1 PUBACK & HA birth re-publish
    const countBeforeBirth = receivedPublishes.length;
    clientSocket.write(buildQos1Publish('homeassistant/status', 'online', 42));
    await waitFor(() => pubacks.includes(42), 2000, 'PUBACK 42');
    await waitFor(() => receivedPublishes.length >= countBeforeBirth + 15, 2000, 'birth rediscovery');
    console.log('  [PASS] QoS 1 PUBACK + HA birth message rediscovery');

    // Step angle clamping & validation
    clientSocket.write(buildPublishPacket('tapo_c660_direct/set/step_angle', '35'));
    await waitFor(() => bridge.stepAngle === 35, 2000, 'stepAngle=35');
    clientSocket.write(buildPublishPacket('tapo_c660_direct/set/step_angle', '999'));
    await waitFor(() => bridge.stepAngle === 120, 2000, 'stepAngle clamped to 120');
    clientSocket.write(buildPublishPacket('tapo_c660_direct/set/step_angle', '25'));
    await waitFor(() => bridge.stepAngle === 25, 2000, 'stepAngle=25');

    // Follow -> directional move cancels active follow & moves by stepAngle
    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS'));
    await waitFor(() => calls.follows.length === 1 && fakeTracker.follow?.status === 'locked', 2000, 'follow_person');

    const genBefore = motorControl.gen;
    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/move_right', 'PRESS'));
    await waitFor(() => calls.moves.length === 1, 2000, 'move_right');
    assert.deepEqual(calls.moves[0], { xDeg: 25, yDeg: 0 });
    assert.equal(calls.stopFollows.length, 1);
    assert.equal(calls.stopFollows[0].restoreHw, false);
    assert.equal(motorControl.gen, genBefore + 1);

    // R3: Retained cmd/* and set/hw_auto_track deliveries MUST be ignored on reconnect/delivery
    const movesBeforeRetain = calls.moves.length;
    const followsBeforeRetain = calls.follows.length;
    const hwBeforeRetain = calls.hwAutoTracks.length;
    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/move_right', 'PRESS', { retain: true }));
    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS', { retain: true }));
    clientSocket.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'OFF', { retain: true }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls.moves.length, movesBeforeRetain, 'Retained cmd/move_right must not actuate motor');
    assert.equal(calls.follows.length, followsBeforeRetain, 'Retained cmd/follow_person must not start follow');
    assert.equal(calls.hwAutoTracks.length, hwBeforeRetain, 'Retained set/hw_auto_track must not mutate camera');
    // Retained homeassistant/status birth message MUST still be honored
    const countBeforeRetainedBirth = receivedPublishes.length;
    clientSocket.write(buildPublishPacket('homeassistant/status', 'online', { retain: true }));
    await waitFor(() => receivedPublishes.length >= countBeforeRetainedBirth + 15, 2000, 'retained birth rediscovery');
    console.log('  [PASS] R3: Retained cmd/* ignored (0 motor actuations); retained HA birth honored');

    // Diagonal programmatic move + aim + NPU follow + stop_follow + stop
    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/move', JSON.stringify({ xDeg: -14, yDeg: 7 })));
    await waitFor(() => calls.moves.length === 2, 2000, 'diagonal move');
    assert.deepEqual(calls.moves[1], { xDeg: -14, yDeg: 7 });

    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/aim', JSON.stringify({ x: 0.65, y: 0.42 })));
    await waitFor(() => calls.aims.length === 1, 2000, 'aim');
    assert.deepEqual(calls.aims[0], { x: 0.65, y: 0.42, stopActive: true });

    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person_npu', 'PRESS'));
    await waitFor(() => calls.follows.length === 2 && calls.follows[1].handoffToNpu === true, 2000, 'follow_person_npu');

    const stopFollowsBefore = calls.stopFollows.length;
    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/stop_follow', 'PRESS'));
    await waitFor(
      () => calls.stopFollows.length === stopFollowsBefore + 1 && calls.stopFollows.at(-1).restoreHw === true,
      2000,
      'stop_follow'
    );

    clientSocket.write(buildPublishPacket('tapo_c660_direct/cmd/stop', 'PRESS'));
    await waitFor(() => calls.stops.length === 1 && calls.stops[0] === 'mqtt-stop', 2000, 'cmd/stop');

    // HW auto-track switch & HA stream switch
    clientSocket.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'OFF'));
    await waitFor(() => calls.hwAutoTracks.length === 1 && calls.hwAutoTracks[0] === false, 2000, 'hw_auto_track OFF');
    await waitFor(
      () => receivedPublishes.some((p) => p.topic === 'tapo_c660_direct/state/hw_auto_track' && p.payload === 'OFF'),
      2000,
      'hw_auto_track OFF state'
    );

    clientSocket.write(buildPublishPacket('tapo_c660_direct/set/ha_stream', 'OFF'));
    await waitFor(() => calls.haStreams.length === 1 && calls.haStreams[0] === false, 2000, 'ha_stream OFF');
    await waitFor(
      () => receivedPublishes.some((p) => p.topic === 'tapo_c660_direct/state/ha_stream' && p.payload === 'OFF'),
      2000,
      'ha_stream OFF state'
    );

    console.log('  [PASS] Directional PTZ, diagonal JSON move, aim, follow/NPU, stop, and switches verified');

    // Clean shutdown publishes offline + DISCONNECT
    bridge.stop();
    await waitFor(
      () =>
        disconnectSeen &&
        receivedPublishes.some((p) => p.topic === 'tapo_c660_direct/availability' && p.payload === 'offline'),
      2000,
      'clean offline + DISCONNECT'
    );
    console.log('  [PASS] Clean shutdown published offline availability & DISCONNECT');
  } finally {
    bridge.stop();
    await new Promise((resolve) => broker.close(resolve));
  }

  console.log('=== 3. Real FrigatePersonTracker Integration Tests (R1, R2, R5) ===');
  const realPublishes = [];
  let realClientSock = null;
  const realBroker = net.createServer((sock) => {
    realClientSock = sock;
    let rx = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (true) {
        const pkt = parsePacketFromStream(rx);
        if (!pkt) break;
        rx = pkt.rest;
        if (pkt.type === 1) {
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (pkt.type === 8) {
          const pid = pkt.body.readUInt16BE(0);
          sock.write(Buffer.from([0x90, 0x03, pid >> 8, pid & 0xff, 0x00]));
        } else if (pkt.type === 3) {
          const p = parsePublishBody(pkt.header, pkt.body);
          if (p) realPublishes.push(p);
        }
      }
    });
  });
  await new Promise((resolve) => realBroker.listen(0, '127.0.0.1', resolve));
  const realBrokerPort = realBroker.address().port;

  let readSwitchesGate = null;
  let setHwWriteGate = null;
  const realMoves = [];
  const mockRealPtz = {
    _connected: true,
    _lastRttMs: 11.2,
    circuitOpen: false,
    stopSupported: false,
    hwAutoTrack: false,
    hwSmartTrackPeople: false,
    async warmUp() { return { ok: true }; },
    async readTrackSwitches() {
      if (readSwitchesGate) await readSwitchesGate;
      return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
    async move({ xDeg, yDeg }) {
      realMoves.push({ xDeg, yDeg });
      return { ok: true, moved: [], x: xDeg, y: yDeg, rttMs: 11.2, transport: 'direct-443' };
    },
    async setHwAutoTrack(arg) {
      if (setHwWriteGate) {
        const g = setHwWriteGate;
        setHwWriteGate = null; // block only the targeted in-flight write
        await g;
      }
      const nextAuto = typeof arg === 'boolean' ? arg : Boolean(arg.autoTrack ?? this.hwAutoTrack);
      const nextSmart = typeof arg === 'boolean' ? arg : Boolean(arg.smartTrackPeople ?? this.hwSmartTrackPeople);
      this.hwAutoTrack = nextAuto;
      this.hwSmartTrackPeople = nextSmart;
      return { ok: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
    },
  };

  const realTracker = new FrigatePersonTracker(mockRealPtz);
  const now = Date.now();
  realTracker.objects.set('car-1', {
    id: 'car-1',
    label: 'car',
    score: 0.98,
    box: [0.05, 0.05, 0.6, 0.6],
    lastSeen: now,
  });
  realTracker.objects.set('person-small', {
    id: 'person-small',
    label: 'person',
    score: 0.85,
    box: [0.1, 0.2, 0.08, 0.16],
    lastSeen: now,
  });
  realTracker.objects.set('person-large', {
    id: 'person-large',
    label: 'person',
    score: 0.91,
    box: [0.55, 0.25, 0.22, 0.44],
    lastSeen: now,
  });

  const realMotor = { gen: 0 };
  const realStops = [];
  const realBridge = new HomeAssistantMqttBridge({
    mqttConfig: { host: '127.0.0.1', port: realBrokerPort },
    ptz: mockRealPtz,
    tracker: realTracker,
    motorControl: realMotor,
    confirmStop: async (reason) => {
      realStops.push(reason);
      return { ok: true };
    },
    getPtzStatus: () => ({ transport: 'direct-443', connected: true, lastRttMs: 11.2, circuitOpen: false }),
    log: { log() {}, warn() {} },
  });

  try {
    realBridge.start();
    await waitFor(
      () => realPublishes.some((p) => p.topic === 'tapo_c660_direct/availability' && p.payload === 'online'),
      3000,
      'realTracker bridge connect'
    );

    // R5: 2 people + 1 car must report people_count === '2' (NOT '3')
    await waitFor(
      () => realPublishes.some((p) => p.topic === 'tapo_c660_direct/state/people_count' && p.payload === '2'),
      2000,
      'people_count === 2'
    );

    // R1: Follow Person button without id/coords deterministically selects largest person ('person-large')
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS'));
    await waitFor(
      () => realTracker.follow?.id === 'person-large' && realTracker.follow?.status === 'locked',
      2000,
      'realTracker locked on person-large'
    );
    await waitFor(
      () => realPublishes.some((p) => p.topic === 'tapo_c660_direct/state/tracker_mode' && p.payload === 'follow'),
      2000,
      'tracker_mode === follow'
    );

    // R1 + R5: Follow Person (NPU) button without id/coords enters 'npu-handoff' and publishes 'npu_handoff'
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person_npu', 'PRESS'));
    await waitFor(
      () => realTracker.follow?.status === 'npu-handoff',
      2000,
      'realTracker npu-handoff'
    );
    await waitFor(
      () => realPublishes.some((p) => p.topic === 'tapo_c660_direct/state/tracker_mode' && p.payload === 'npu_handoff'),
      2000,
      'tracker_mode === npu_handoff'
    );

    // Clean stop_follow restores baseline
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/stop_follow', 'PRESS'));
    await waitFor(() => realTracker.follow === null, 2000, 'stop_follow');
    console.log('  [PASS] R1 & R5: Real tracker follow/NPU buttons select person-large, report npu_handoff & people_count=2');

    // R2: Manual move while startFollow is pending on deferred readTrackSwitches MUST cancel pending follow
    let releaseRead;
    readSwitchesGate = new Promise((r) => { releaseRead = r; });
    mockRealPtz.hwAutoTrack = true; // ensures startFollow awaits readTrackSwitches before setting this.follow
    const movesBeforeRace = realMoves.length;

    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(realTracker.follow, null, 'startFollow should still be pending readTrackSwitches');

    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/move_right', 'PRESS'));
    await waitFor(() => realMoves.length > movesBeforeRace, 2000, 'manual move while startFollow pending');

    releaseRead();
    readSwitchesGate = null;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(realTracker.follow, null, 'R2: Stale pending startFollow must NOT become locked after manual override');
    console.log('  [PASS] R2: Manual override invalidated pending startFollow awaiting deferred readTrackSwitches');

    // R2 (aim): Manual aim while startFollow is pending on deferred readTrackSwitches MUST cancel pending follow
    let releaseAimRead;
    readSwitchesGate = new Promise((r) => { releaseAimRead = r; });
    const movesBeforeAimRace = realMoves.length;
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(realTracker.follow, null);
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/aim', JSON.stringify({ x: 0.8, y: 0.5 })));
    await waitFor(() => realMoves.length > movesBeforeAimRace, 2000, 'manual aim while startFollow pending');
    releaseAimRead();
    readSwitchesGate = null;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(realTracker.follow, null, 'R2: Stale pending startFollow must NOT become locked after manual aim');
    console.log('  [PASS] R2 (aim): Manual aim invalidated pending startFollow awaiting deferred readTrackSwitches');

    // R1 (OFF): Hardware tracking OFF while NPU handoff is pending MUST keep final HW state OFF
    let releaseOffRead;
    readSwitchesGate = new Promise((r) => { releaseOffRead = r; });
    mockRealPtz.hwAutoTrack = false;
    mockRealPtz.hwSmartTrackPeople = false;
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person_npu', 'PRESS'));
    await new Promise((r) => setTimeout(r, 40));
    realClientSock.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'OFF'));
    await new Promise((r) => setTimeout(r, 40));
    releaseOffRead();
    readSwitchesGate = null;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(realTracker.follow, null, 'R1: Pending NPU handoff must be cancelled by hw_auto_track OFF');
    assert.equal(mockRealPtz.hwAutoTrack, false, 'R1: Final hwAutoTrack must remain OFF');
    assert.equal(mockRealPtz.hwSmartTrackPeople, false, 'R1: Final hwSmartTrackPeople must remain OFF');
    console.log('  [PASS] R1: hw_auto_track OFF invalidated pending NPU handoff and kept final HW state OFF');

    // R3 (cmd/follow): Malformed JSON & non-object payloads rejected; explicit {} selects default person
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow', '{bad json'));
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow', '[1,2,3]'));
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow', '"person-large"'));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(realTracker.follow, null, 'R3: Malformed/non-object cmd/follow payload must NOT start tracking');
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow', '{}'));
    await waitFor(() => realTracker.follow?.id === 'person-large', 2000, 'explicit {} cmd/follow');
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/stop_follow', 'PRESS'));
    await waitFor(() => realTracker.follow === null, 2000, 'cleanup stop_follow');
    console.log('  [PASS] R3: Malformed/non-object cmd/follow rejected; explicit {} selects default person');

    // Round 3 R1: HW ON -> software follow -> explicit OFF -> center aim MUST keep both switches OFF
    mockRealPtz.hwAutoTrack = true;
    mockRealPtz.hwSmartTrackPeople = true;
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS'));
    await waitFor(() => realTracker.follow?.status === 'locked', 2000, 'locked follow from HW ON');
    assert.equal(mockRealPtz.hwAutoTrack, false);
    assert.equal(mockRealPtz.hwSmartTrackPeople, false);
    realClientSock.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'OFF'));
    await waitFor(() => realTracker.follow === null && realTracker.pendingHwRestore === null, 2000, 'explicit OFF supersedes baseline');
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/aim', JSON.stringify({ x: 0.5, y: 0.5 })));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mockRealPtz.hwAutoTrack, false, 'R1 (Round 3): aim after explicit OFF must NOT restore autoTrack ON');
    assert.equal(mockRealPtz.hwSmartTrackPeople, false, 'R1 (Round 3): aim after explicit OFF must NOT restore smartTrackPeople ON');
    console.log('  [PASS] R1 (Round 3): Explicit OFF supersedes paused baseline; subsequent aim keeps HW switches OFF');

    // Round 3 R2: Explicit OFF while software follow pause WRITE is in flight MUST settle with final state OFF
    mockRealPtz.hwAutoTrack = true;
    mockRealPtz.hwSmartTrackPeople = true;
    let releasePauseWrite;
    setHwWriteGate = new Promise((r) => { releasePauseWrite = r; });
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(realTracker.follow, null, 'software follow should be awaiting in-flight pause write');
    realClientSock.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'OFF'));
    await new Promise((r) => setTimeout(r, 40));
    releasePauseWrite();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(realTracker.follow, null, 'R2 (Round 3): cancelled follow must not become locked');
    assert.equal(mockRealPtz.hwAutoTrack, false, 'R2 (Round 3): final hwAutoTrack must remain OFF after deferred pause write');
    assert.equal(mockRealPtz.hwSmartTrackPeople, false, 'R2 (Round 3): final hwSmartTrackPeople must remain OFF after deferred pause write');
    console.log('  [PASS] R2 (Round 3): Explicit OFF waits for in-flight pause write + rollback and leaves HW OFF');

    // Round 4 R1: Newer explicit OFF supersedes older explicit ON while NPU handoff restoration is pending
    mockRealPtz.hwAutoTrack = false;
    mockRealPtz.hwSmartTrackPeople = false;
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person_npu', 'PRESS'));
    await waitFor(() => realTracker.follow?.status === 'npu-handoff', 2000, 'npu-handoff active for R1 R4');
    assert.equal(mockRealPtz.hwAutoTrack, true);
    let releaseNpuRestore;
    setHwWriteGate = new Promise((r) => { releaseNpuRestore = r; });
    realClientSock.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'ON'));
    await new Promise((r) => setTimeout(r, 30));
    realClientSock.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'OFF'));
    await new Promise((r) => setTimeout(r, 30));
    releaseNpuRestore();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(mockRealPtz.hwAutoTrack, false, 'R1 (Round 4): superseded ON must not overtake newer OFF');
    assert.equal(mockRealPtz.hwSmartTrackPeople, false, 'R1 (Round 4): superseded ON must not overtake newer smartTrack OFF');
    console.log('  [PASS] R1 (Round 4): Newer explicit OFF superseded pending older ON during deferred NPU restore');

    // Round 4 R2: cmd/stop dispatches physical confirmStop BEFORE blocked NPU switch restoration completes
    mockRealPtz.hwAutoTrack = false;
    mockRealPtz.hwSmartTrackPeople = false;
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person_npu', 'PRESS'));
    await waitFor(() => realTracker.follow?.status === 'npu-handoff', 2000, 'npu-handoff active for R2 R4');
    let releaseStopRestore;
    setHwWriteGate = new Promise((r) => { releaseStopRestore = r; });
    const stopsBefore = realStops.length;
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/stop', 'PRESS'));
    await waitFor(() => realStops.length === stopsBefore + 1, 1000, 'physical stop while restore still blocked');
    assert.equal(realTracker.follow, null, 'R2 (Round 4): follow invalidated synchronously on stop');
    releaseStopRestore();
    await new Promise((r) => setTimeout(r, 80));
    console.log('  [PASS] R2 (Round 4): Physical stop dispatched immediately while switch restoration remained blocked');

    // Round 4 R3: Partial failure throwing on explicit OFF clears verified autoTrack from pendingHwRestore and rethrows
    mockRealPtz.hwAutoTrack = true;
    mockRealPtz.hwSmartTrackPeople = true;
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person', 'PRESS'));
    await waitFor(() => realTracker.follow?.status === 'locked', 2000, 'locked follow for R3 R4');
    const origSetHw = mockRealPtz.setHwAutoTrack.bind(mockRealPtz);
    mockRealPtz.setHwAutoTrack = async () => {
      mockRealPtz.hwAutoTrack = false;
      mockRealPtz.hwSmartTrackPeople = true;
      const err = new Error('Partial failure: smartTrackPeople remained ON');
      err.partialFailure = true;
      err.hwAutoTrack = false;
      err.hwSmartTrackPeople = true;
      throw err;
    };
    let caughtPartial = null;
    try {
      await realTracker.setExplicitHwAutoTrack(false);
    } catch (err) {
      caughtPartial = err;
    } finally {
      mockRealPtz.setHwAutoTrack = origSetHw;
    }
    assert.ok(caughtPartial, 'R3 (Round 4): setExplicitHwAutoTrack must rethrow partial failure error');
    assert.deepEqual(
      realTracker.pendingHwRestore,
      { smartTrackPeople: true },
      'R3 (Round 4): pendingHwRestore must drop verified autoTrack=false and retain only unconfirmed smartTrackPeople'
    );
    await realTracker.aimAtPoint(0.5, 0.5, true);
    assert.equal(mockRealPtz.hwAutoTrack, false, 'R3 (Round 4): later aim must NOT turn verified autoTrack=false back ON');
    console.log('  [PASS] R3 (Round 4): Partial failure throw reconciled verified readback and rethrew error');

    // Round 5 R1: Starting from OFF, hold NPU enable write, send explicit OFF then ON, release write -> final state MUST be ON
    mockRealPtz.hwAutoTrack = false;
    mockRealPtz.hwSmartTrackPeople = false;
    let releaseNpuEnable;
    setHwWriteGate = new Promise((r) => { releaseNpuEnable = r; });
    realClientSock.write(buildPublishPacket('tapo_c660_direct/cmd/follow_person_npu', 'PRESS'));
    await new Promise((r) => setTimeout(r, 40));
    realClientSock.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'OFF'));
    await new Promise((r) => setTimeout(r, 30));
    realClientSock.write(buildPublishPacket('tapo_c660_direct/set/hw_auto_track', 'ON'));
    await new Promise((r) => setTimeout(r, 30));
    releaseNpuEnable();
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(mockRealPtz.hwAutoTrack, true, 'R1 (Round 5): NPU rollback must settle BEFORE final explicit ON');
    assert.equal(mockRealPtz.hwSmartTrackPeople, true, 'R1 (Round 5): NPU rollback must settle BEFORE final smartTrack ON');
    console.log('  [PASS] R1 (Round 5): Cancelled NPU activation+rollback settled before final explicit ON');

    // Round 5 R2: Non-forced OFF -> unknown -> OFF publishes offline then verified OFF BEFORE online
    mockRealPtz.hwAutoTrack = false;
    realBridge.publishState();
    await waitFor(
      () =>
        realPublishes.some(
          (p) => p.topic === 'tapo_c660_direct/state/hw_auto_track' && p.payload === 'OFF'
        ),
      2000,
      'initial OFF state'
    );
    const idxBeforeOffline = realPublishes.length;
    mockRealPtz.hwAutoTrack = null;
    realBridge.publishState();
    await waitFor(
      () =>
        realPublishes
          .slice(idxBeforeOffline)
          .some((p) => p.topic === 'tapo_c660_direct/state/hw_auto_track_availability' && p.payload === 'offline'),
      2000,
      'hw_auto_track_availability offline (non-forced)'
    );
    const idxBeforeOnline = realPublishes.length;
    mockRealPtz.hwAutoTrack = false;
    realBridge.publishState();
    await waitFor(
      () =>
        realPublishes
          .slice(idxBeforeOnline)
          .some((p) => p.topic === 'tapo_c660_direct/state/hw_auto_track_availability' && p.payload === 'online'),
      2000,
      'hw_auto_track_availability online (non-forced)'
    );
    const stateIdx = realPublishes
      .slice(idxBeforeOnline)
      .findIndex((p) => p.topic === 'tapo_c660_direct/state/hw_auto_track' && p.payload === 'OFF');
    const availIdx = realPublishes
      .slice(idxBeforeOnline)
      .findIndex((p) => p.topic === 'tapo_c660_direct/state/hw_auto_track_availability' && p.payload === 'online');
    assert.ok(stateIdx !== -1 && availIdx > stateIdx, 'R2 (Round 5): non-forced same-value recovery must republish OFF before online');
    console.log('  [PASS] R2 (Round 5): Non-forced OFF -> unknown -> OFF publishes offline, then verified OFF before online');
  } finally {
    realBridge.stop();
    realTracker.stop();
    await new Promise((resolve) => realBroker.close(resolve));
  }

  console.log('\nALL HA MQTT BRIDGE TESTS PASSED.');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
