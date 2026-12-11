#!/usr/bin/env node
/**
 * Opt-in Home Assistant features of the C660 viewer, each checked OFF (default) and ON:
 *   FRAME_ANCESTORS, CAMERA_NAME, HA_MQTT (bridge + HA_MQTT_PASS_CMD), HA_STREAM_HOLD,
 *   HA_USER_LABEL (trusted_networks session), the publisher reconnect back-off and readiness,
 *   and the Lovelace card's config helpers. Mock brokers/servers on ephemeral ports only.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyCameraName,
  frameAncestorsCsp,
  loadConfig,
  parseCameraName,
  parseFrameAncestors,
} from '../config.mjs';
import {
  HomeAssistantMqttBridge,
  decodeRemainingLength,
  loadMqttBridgeEnv,
  parsePublishBody,
  splitCommand,
} from '../ha_mqtt_bridge.mjs';
import { HomeAssistantPTZ } from '../ptz_tracker.mjs';
import { RawTapoStreamHub } from '../raw_stream_hub.mjs';
import {
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  TapoPublisher,
  attachControlChannel,
  createMotorControl,
  originPolicy as serverOriginPolicy,
  rawHubOptions,
  server as viewerServer,
  tracker as serverTracker,
  getHaStreamEnabled,
  setHaStreamEnabled,
} from '../server.mjs';
import {
  buildEmbedUrl,
  buildPopoutUrl,
  normalizeCardConfig,
} from '../home-assistant/tapo-c660-viewer-card.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, '..', 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ok - ${name}`);
}

async function waitFor(pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/* ---------- mock MQTT broker: records CONNECT credentials and PUBLISHes ---------- */
function parseConnect(body) {
  let pos = 10; // protocol name (6) + level (1) + flags (1) + keepalive (2)
  const flags = body[7];
  const str = () => {
    const len = body.readUInt16BE(pos);
    const v = body.subarray(pos + 2, pos + 2 + len).toString('utf8');
    pos += 2 + len;
    return v;
  };
  const out = { clientId: str() };
  if (flags & 0x04) { out.willTopic = str(); out.willPayload = str(); }
  if (flags & 0x80) out.username = str();
  if (flags & 0x40) out.password = str();
  return out;
}

async function startMockBroker() {
  const connects = [];
  const publishes = [];
  const srv = net.createServer((sock) => {
    let rx = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 2) {
        const rem = decodeRemainingLength(rx, 1);
        if (!rem) break;
        const total = 1 + rem.bytesRead + rem.length;
        if (rx.length < total) break;
        const header = rx[0];
        const body = rx.subarray(1 + rem.bytesRead, total);
        rx = rx.subarray(total);
        const type = header >> 4;
        if (type === 1) {
          connects.push(parseConnect(body));
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (type === 8) {
          const pid = body.readUInt16BE(0);
          sock.write(Buffer.from([0x90, 0x03, pid >> 8, pid & 0xff, 0x00]));
        } else if (type === 3) {
          const p = parsePublishBody(header, body);
          if (p) publishes.push(p);
        } else if (type === 12) {
          sock.write(Buffer.from([0xd0, 0x00]));
        }
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    port: srv.address().port,
    connects,
    publishes,
    close: () => new Promise((r) => { srv.close(() => r()); srv.unref(); }),
  };
}

/* ---------- mock Home Assistant: trusted_networks login flow + states + revoke ---------- */
async function startMockHa({ userLabel = 'Viewer', presets = ['Overview'] } = {}) {
  const stats = { logins: 0, tokens: 0, revoked: [], bearer: [], states: 0, fail401Once: false };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/auth/login_flow') {
        stats.logins++;
        return json(200, { flow_id: 'f1', data_schema: [{ name: 'user', options: [['uid-other', 'Someone'], ['uid-1', userLabel]] }] });
      }
      if (req.url === '/auth/login_flow/f1') {
        assert.equal(JSON.parse(body).user, 'uid-1');
        return json(200, { result: 'http://127.0.0.1/?code=abc' });
      }
      if (req.url === '/auth/token') {
        const p = new URLSearchParams(body);
        if (p.get('action') === 'revoke') { stats.revoked.push(p.get('token')); return json(200, {}); }
        stats.tokens++;
        return json(200, { access_token: `acc-${stats.tokens}`, refresh_token: `ref-${stats.tokens}`, expires_in: 1800 });
      }
      if (req.url.startsWith('/api/states/')) {
        stats.bearer.push(req.headers.authorization || '');
        if (stats.fail401Once) { stats.fail401Once = false; return json(401, {}); }
        stats.states++;
        return json(200, { state: 'unknown', attributes: { options: presets } });
      }
      json(404, {});
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, stats, close: () => new Promise((r) => srv.close(() => r())) };
}

/* ---------- spawn the real server with a clean env ---------- */
async function startServer(extraEnv, tmpEnv) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'C.UTF-8',
    ENV_FILE: tmpEnv,
    PORT: '0',
    BIND_HOST: '127.0.0.1',
    PTZ_DAEMON_ARGS: '--mock ok',
    ...(process.env.PYTHON_BIN ? { PYTHON_BIN: process.env.PYTHON_BIN } : {}),
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [SERVER_PATH], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let out = '';
  let err = '';
  proc.stderr.on('data', (d) => { err += d.toString(); });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server startup timeout: ${err}`)), 8000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited early (${code}): ${err}`)); });
  });
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    logs: () => out + err,
    stop: () => new Promise((r) => {
      if (proc.exitCode !== null) return r();
      proc.once('exit', () => r());
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 4000).unref();
    }),
  };
}

console.log('=== 1. Config parsing (off by default) ===');

await test('FRAME_ANCESTORS: unset sends no header; valid origins follow self; junk is rejected', () => {
  assert.equal(frameAncestorsCsp(parseFrameAncestors(undefined).accepted), null);
  assert.equal(frameAncestorsCsp(parseFrameAncestors('').accepted), null);
  const fa = parseFrameAncestors('https://dash.example.com, http://10-0-0-1.example:8123 javascript:alert(1) *');
  assert.deepEqual(fa.accepted, ['https://dash.example.com', 'http://10-0-0-1.example:8123']);
  assert.deepEqual(fa.rejected, ['javascript:alert(1)', '*']);
  assert.equal(frameAncestorsCsp(fa.accepted), "frame-ancestors 'self' https://dash.example.com http://10-0-0-1.example:8123");
});

await test('CAMERA_NAME: unset keeps the default; only a safe charset is accepted', () => {
  assert.equal(parseCameraName(''), null);
  assert.equal(parseCameraName('  Porch Cam (2)  '), 'Porch Cam (2)');
  assert.equal(parseCameraName('Größe-1_a.b'), 'Größe-1_a.b');
  for (const bad of ["O'Brien", '<b>x</b>', 'a"b', 'x'.repeat(41), 'semi;colon']) {
    assert.equal(parseCameraName(bad), null, bad);
  }
  assert.equal(applyCameraName('<title>Tapo C660 Live</title> "Tapo C660"', null, 'Tapo C660'), '<title>Tapo C660 Live</title> "Tapo C660"');
  assert.equal(applyCameraName(Buffer.from('<span>Tapo C660</span> Tapo C660…'), 'Porch', 'Tapo C660'), '<span>Porch</span> Porch…');
  const cfgOff = loadConfig({}, { envFile: '/nonexistent' });
  assert.equal(cfgOff.cameraName, null);
  assert.equal(cfgOff.cameraNameRejected, false);
  const cfgBad = loadConfig({ CAMERA_NAME: '<x>' }, { envFile: '/nonexistent' });
  assert.equal(cfgBad.cameraName, null);
  assert.equal(cfgBad.cameraNameRejected, true);
});

await test('HA_STREAM_HOLD and HA_USER_LABEL are off unless set', () => {
  const off = loadConfig({}, { envFile: '/nonexistent' });
  assert.equal(off.haStreamHold, false);
  assert.equal(off.haUserLabel, null);
  assert.deepEqual(off.frameAncestors, { accepted: [], rejected: [] });
  const on = loadConfig({ HA_STREAM_HOLD: '1', HA_USER_LABEL: ' Viewer ' }, { envFile: '/nonexistent' });
  assert.equal(on.haStreamHold, true);
  assert.equal(on.haUserLabel, 'Viewer');
  assert.equal(loadConfig({ HA_STREAM_HOLD: 'true' }, { envFile: '/nonexistent' }).haStreamHold, false, 'only "1" enables');
});

await test('HA_MQTT: off by default; HA_MQTT_DISABLED always wins; settings validated', () => {
  assert.equal(loadMqttBridgeEnv({}), null);
  assert.equal(loadMqttBridgeEnv({ HA_MQTT_HOST: '127.0.0.1' }), null, 'a host alone does not enable it');
  assert.equal(loadMqttBridgeEnv({ HA_MQTT: '1', HA_MQTT_DISABLED: '1' }), null);
  const viaFrigate = loadMqttBridgeEnv({ HA_MQTT: '1', FRIGATE_CONFIG: '/cfg/config.yml' });
  assert.equal(viaFrigate.broker, null);
  assert.equal(viaFrigate.frigateConfigPath, '/cfg/config.yml');
  assert.equal(viaFrigate.prefix, 'tapo_c660_direct');
  assert.equal(viaFrigate.discoveryPrefix, 'homeassistant');
  assert.equal(viaFrigate.viewerUrl, null);
  const direct = loadMqttBridgeEnv({
    HA_MQTT: '1', HA_MQTT_HOST: 'broker.example', HA_MQTT_PORT: '1884', HA_MQTT_USER: 'u',
    HA_MQTT_PASS_CMD: 'secret-tool lookup mqtt x', HA_MQTT_PREFIX: 'cam_a', HA_MQTT_VIEWER_URL: 'https://viewer.example.com/',
    HA_MQTT_DEVICE_NAME: 'Porch Camera',
  });
  assert.deepEqual(direct.broker, { host: 'broker.example', port: 1884, user: 'u', password: '', passwordCmd: 'secret-tool lookup mqtt x' });
  assert.equal(direct.prefix, 'cam_a');
  assert.equal(direct.viewerUrl, 'https://viewer.example.com/');
  assert.equal(direct.deviceName, 'Porch Camera');
  assert.throws(() => loadMqttBridgeEnv({ HA_MQTT: '1', HA_MQTT_PREFIX: 'a/#' }), /HA_MQTT_PREFIX/);
  assert.throws(() => loadMqttBridgeEnv({ HA_MQTT: '1', HA_MQTT_HOST: 'b', HA_MQTT_PORT: '0' }), /HA_MQTT_PORT/);
  assert.throws(() => loadMqttBridgeEnv({ HA_MQTT: '1', HA_MQTT_VIEWER_URL: 'javascript:x' }), /HA_MQTT_VIEWER_URL/);
  assert.throws(() => new HomeAssistantMqttBridge({ ptz: {}, tracker: {}, motorControl: {} }), /HA_MQTT_HOST/);
});

await test('splitCommand: argv split with quotes, no shell', () => {
  assert.deepEqual(splitCommand('secret-tool lookup service "mqtt viewer"'), ['secret-tool', 'lookup', 'service', 'mqtt viewer']);
  assert.deepEqual(splitCommand(`a 'b c' "" d`), ['a', 'b c', '', 'd']);
  assert.throws(() => splitCommand('a "b'), /Unterminated/);
});

await test('stream credentials from FRIGATE_CONFIG are re-read per connect; env credentials are fixed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c660-creds-'));
  const cfgFile = path.join(dir, 'config.yml');
  const frigateYaml = (pass) => ['cameras:', '  c:', '    ffmpeg:', '      inputs:', `        - path: ${['tapo:/', '/u1:', pass, '@camhost'].join('')}`, ''].join('\n');
  try {
    fs.writeFileSync(cfgFile, frigateYaml('p1'), { mode: 0o600 });
    const fromFile = loadConfig({ FRIGATE_CONFIG: cfgFile }, { envFile: '/nonexistent' });
    assert.equal(fromFile.tapoStreamCredsFromFile, true);
    const fromEnv = loadConfig({ TAPO_HOST: 'h', TAPO_STREAM_USER: 'u', TAPO_STREAM_PASS: 'p', FRIGATE_CONFIG: cfgFile }, { envFile: '/nonexistent' });
    assert.equal(fromEnv.tapoStreamCredsFromFile, false);
    // The server's hub wiring: file credentials are not pinned, so each connect re-reads the file
    const fileOpts = rawHubOptions(fromFile, 1000);
    assert.equal('pass' in fileOpts || 'host' in fileOpts, false);
    const hub = new RawTapoStreamHub(fileOpts);
    assert.equal(hub._getCreds().pass, 'p1');
    fs.writeFileSync(cfgFile, frigateYaml('p2'));
    assert.equal(hub._getCreds().pass, 'p2', 'a password changed in the Frigate config is used on the next connect');
    // Mixed: TAPO_HOST / TAPO_STREAM_PORT from env, user/pass from the file -> env host and port win
    const mixed = loadConfig({ FRIGATE_CONFIG: cfgFile, TAPO_HOST: 'envhost', TAPO_STREAM_PORT: '9999' }, { envFile: '/nonexistent' });
    assert.equal(mixed.tapoStreamCredsFromFile, false);
    const mixedCreds = new RawTapoStreamHub(rawHubOptions(mixed, 1000))._getCreds();
    assert.deepEqual([mixedCreds.host, mixedCreds.port, mixedCreds.user, mixedCreds.pass], ['envhost', 9999, 'u1', 'p2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log('\n=== 2. Lovelace card config ===');

await test('card: viewer_url is required card config; embed URL hides the viewer pop-out', () => {
  assert.throws(() => normalizeCardConfig({}), /viewer_url/);
  assert.throws(() => normalizeCardConfig({ viewer_url: 'javascript:alert(1)' }), /viewer_url/);
  const c = normalizeCardConfig({ viewer_url: 'https://viewer.example.com:8443/', entity_prefix: 'bad prefix!', stream: 'nope' });
  assert.equal(c.viewer_url, 'https://viewer.example.com:8443/');
  assert.equal(c.entity_prefix, 'tapo_c660_direct');
  assert.equal(c.stream, null);
  assert.equal(c.fallback_camera, 'camera.tapo_c660_direct');
  const embed = new URL(buildEmbedUrl(c.viewer_url, null, true));
  assert.equal(embed.searchParams.get('embed'), '1');
  assert.equal(embed.searchParams.get('hidePopout'), '1');
  assert.equal(embed.searchParams.get('stream'), '4k');
  assert.equal(new URL(buildEmbedUrl(c.viewer_url, null, false)).searchParams.get('stream'), '720p-webrtc');
  assert.equal(new URL(buildEmbedUrl(c.viewer_url, '720p', true)).searchParams.get('stream'), '720p');
  const pop = new URL(buildPopoutUrl(`${c.viewer_url}?embed=1&hidePopout=1&stream=4k`));
  assert.equal(pop.searchParams.has('embed'), false);
  assert.equal(pop.searchParams.has('hidePopout'), false);
});

console.log('\n=== 3. TapoPublisher reconnect back-off and readiness ===');

await test('reconnect back-off grows x1.6 from 1.5 s to a 15 s cap, resets on connect', () => {
  const pub = new TapoPublisher('test_stream', 'VGA', 'h264');
  pub.refCount = 1;
  pub._spawnPipeline = () => {};
  const delays = [];
  for (let i = 0; i < 8; i++) {
    delays.push(pub.reconnectDelayMs);
    pub._scheduleReconnect();
    assert.ok(pub.reconnectTimer, 'reconnect scheduled');
    clearTimeout(pub.reconnectTimer);
    pub.reconnectTimer = null;
  }
  assert.deepEqual(delays, [1500, 2400, 3840, 6144, 9830, 15000, 15000, 15000]);
  assert.equal(RECONNECT_MIN_MS, 1500);
  assert.equal(RECONNECT_MAX_MS, 15000);
  pub._onConnected(60_000);
  assert.equal(pub.reconnectDelayMs, RECONNECT_MIN_MS, 'a successful connect resets the back-off');
  assert.ok(pub.readyTimer, 'readiness re-check scheduled after connect');
  pub._cleanupPipeline();
  assert.equal(pub.readyTimer, null, 'cleanup cancels the readiness re-check');
  pub.refCount = 0;
  pub._scheduleReconnect();
  assert.equal(pub.reconnectTimer, null, 'no reconnect once nobody holds the stream');
  assert.equal(pub.running, false);
});

await test('producerReady is false while the publisher is not running', async () => {
  const pub = new TapoPublisher('test_stream', 'VGA', 'h264');
  pub.producerReady = true;
  assert.equal(await pub.refreshProducerReady(), false);
  assert.equal(pub.producerReady, false);
  pub.producerReady = true;
  pub._cleanupPipeline();
  assert.equal(pub.producerReady, false, 'cleanup clears readiness');
});

console.log('\n=== 4. HA stream hold ===');

await test('setHaStreamEnabled: refused without go2rtc; holds one publisher reference while on', async () => {
  const calls = [];
  const fakePub = {
    acquire: async () => { calls.push('acquire'); return true; },
    release: () => { calls.push('release'); },
    refreshProducerReady: async () => true,
  };
  assert.equal(await setHaStreamEnabled(true, { pub: fakePub, go2rtcEnabled: false }), false);
  assert.equal(getHaStreamEnabled(), false);
  assert.deepEqual(calls, []);
  assert.equal(await setHaStreamEnabled(true, { pub: fakePub, go2rtcEnabled: true, probeMs: 60_000 }), true);
  assert.equal(await setHaStreamEnabled(true, { pub: fakePub, go2rtcEnabled: true, probeMs: 60_000 }), true);
  assert.equal(getHaStreamEnabled(), true);
  assert.equal(await setHaStreamEnabled(false, { pub: fakePub, go2rtcEnabled: true }), false);
  assert.equal(await setHaStreamEnabled(false, { pub: fakePub, go2rtcEnabled: true }), false);
  await sleep(10);
  assert.deepEqual(calls, ['acquire', 'release'], 'exactly one acquire and one release');
});

console.log('\n=== 5. HomeAssistantPTZ authentication ===');

await test('no HA_TOKEN and no HA_USER_LABEL: requests refuse before any network call', async () => {
  const ha = new HomeAssistantPTZ({ url: 'http://127.0.0.1:9' });
  await assert.rejects(ha.readPresetNames(), /HA_TOKEN \(or HA_USER_LABEL\)/);
});

await test('HA_USER_LABEL: trusted_networks session as that user; 401 re-mints; revoke on close', async () => {
  const mock = await startMockHa({ userLabel: 'Viewer' });
  try {
    const ha = new HomeAssistantPTZ({ url: mock.url, userLabel: 'Viewer', entityPrefix: 'cam' });
    assert.deepEqual(await ha.readPresetNames(), ['Overview']);
    assert.deepEqual(await ha.readPresetNames(), ['Overview']);
    assert.equal(mock.stats.logins, 1, 'session reused while valid');
    assert.deepEqual(mock.stats.bearer.slice(0, 2), ['Bearer acc-1', 'Bearer acc-1']);
    mock.stats.fail401Once = true;
    assert.deepEqual(await ha.readPresetNames(), ['Overview']);
    assert.equal(mock.stats.logins, 1, '401 refreshes via the refresh token, no new login');
    await ha.revoke();
    assert.deepEqual(mock.stats.revoked, ['ref-1']);
    const wrong = new HomeAssistantPTZ({ url: mock.url, userLabel: 'Nobody' });
    await assert.rejects(wrong.readPresetNames(), /trusted_networks user not found/);
  } finally {
    await mock.close();
  }
});

await test('HA_TOKEN wins over HA_USER_LABEL (no login flow)', async () => {
  const mock = await startMockHa();
  try {
    const ha = new HomeAssistantPTZ({ url: mock.url, token: 'llat', userLabel: 'Viewer' });
    assert.equal(ha.userLabel, null);
    assert.deepEqual(await ha.readPresetNames(), ['Overview']);
    assert.equal(mock.stats.logins, 0);
    assert.deepEqual(mock.stats.bearer, ['Bearer llat']);
    await ha.revoke();
    assert.deepEqual(mock.stats.revoked, []);
  } finally {
    await mock.close();
  }
});

console.log('\n=== 6. MQTT bridge broker credentials ===');

await test('HA_MQTT_PASS_CMD: password from the command reaches CONNECT; never in discovery or logs', async () => {
  const broker = await startMockBroker();
  const logs = [];
  const log = { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const tracker = { getState: () => ({ objects: [], follow: null }), broadcast: () => {} };
  const bridge = new HomeAssistantMqttBridge({
    mqttConfig: { host: '127.0.0.1', port: broker.port, user: 'cam-user', password: '' },
    passwordCmd: `${process.execPath} -e "process.stdout.write('pw-from-cmd\\nignored')"`,
    prefix: 'cam_test',
    deviceName: 'Porch Camera',
    ptz: {},
    tracker,
    motorControl: { gen: 0 },
    getPtzStatus: () => ({ transport: 'none' }),
    log,
  });
  try {
    bridge.start();
    await waitFor(() => bridge.client.connected && broker.publishes.some((p) => p.topic === 'cam_test/availability'), 5000, 'bridge connect');
    assert.equal(broker.connects[0].username, 'cam-user');
    assert.equal(broker.connects[0].password, 'pw-from-cmd', 'first stdout line only');
    const disc = broker.publishes.filter((p) => p.topic.startsWith('homeassistant/') && p.topic.endsWith('/config'));
    assert.equal(disc.length, 15);
    const dev = JSON.parse(disc[0].payload).device;
    assert.equal(dev.name, 'Porch Camera');
    assert.equal('configuration_url' in dev, false, 'no viewer URL configured -> none published');
    assert.equal(broker.publishes.some((p) => p.payload.includes('pw-from-cmd')), false);
    assert.equal(logs.some((l) => l.includes('pw-from-cmd')), false);
  } finally {
    bridge.stop();
    await broker.close();
  }
});

await test('a failing HA_MQTT_PASS_CMD never connects and is retried later (no crash)', async () => {
  const broker = await startMockBroker();
  const warnings = [];
  const bridge = new HomeAssistantMqttBridge({
    mqttConfig: { host: '127.0.0.1', port: broker.port, user: 'u', password: '' },
    passwordCmd: `${process.execPath} -e "process.exit(3)"`,
    ptz: {},
    tracker: { getState: () => ({ objects: [] }) },
    motorControl: { gen: 0 },
    getPtzStatus: () => ({}),
    log: { log: () => {}, warn: (...a) => warnings.push(a.join(' ')) },
  });
  try {
    bridge.start();
    await waitFor(() => warnings.some((w) => /HA_MQTT_PASS_CMD failed/.test(w)), 5000, 'command failure warning');
    assert.equal(broker.connects.length, 0);
    assert.ok(bridge.client.reconnectTimer, 'reconnect scheduled');
  } finally {
    bridge.stop();
    await broker.close();
  }
});

console.log('\n=== 7. Server: everything OFF (default) vs ON ===');

const tmpEnv = path.join(os.tmpdir(), `c660-optin-${process.pid}.env`);
fs.writeFileSync(tmpEnv, '# isolated\n', { mode: 0o600 });

await test('OFF: no framing header, default name, no bridge, no hold, no HA', async () => {
  const srv = await startServer({}, tmpEnv);
  try {
    const page = await fetch(`${srv.base}/`);
    assert.equal(page.headers.get('content-security-policy'), null);
    assert.equal(page.headers.get('x-frame-options'), null);
    const html = await page.text();
    assert.ok(html.includes('<title>Tapo C660 Ultra-Low-Latency Viewer</title>'));
    assert.ok(html.includes("body.embed-mode:not(.hide-popout) #popout-btn"));
    const st = await (await fetch(`${srv.base}/api/status`)).json();
    assert.deepEqual(st.features, { go2rtc: false, frigate: false, homeAssistant: false, haMqtt: false, haStreamHold: false, ptzDirect: true });
    assert.equal(st.haBridge, null);
    assert.deepEqual(st.haStream, { enabled: false, running: false });
    assert.equal(/ha-mqtt|ha-stream|FRAME_ANCESTORS|CAMERA_NAME/.test(srv.logs()), false, srv.logs());
  } finally {
    await srv.stop();
  }
});

await test('ON: framing header, camera name, MQTT bridge via HA_MQTT_PASS_CMD, trusted_networks HA; hold needs go2rtc', async () => {
  const broker = await startMockBroker();
  const ha = await startMockHa({ userLabel: 'Viewer' });
  const srv = await startServer({
    FRAME_ANCESTORS: 'https://dash.example.com not-an-origin',
    CAMERA_NAME: 'Porch Cam',
    HA_MQTT: '1',
    HA_MQTT_HOST: '127.0.0.1',
    HA_MQTT_PORT: String(broker.port),
    HA_MQTT_USER: 'cam-user',
    HA_MQTT_PASS_CMD: `${process.execPath} -e "process.stdout.write('pw-on')"`,
    HA_MQTT_VIEWER_URL: 'https://viewer.example.com/',
    HA_URL: ha.url,
    HA_USER_LABEL: 'Viewer',
    HA_STREAM_HOLD: '1',
  }, tmpEnv);
  try {
    const page = await fetch(`${srv.base}/`);
    assert.equal(page.headers.get('content-security-policy'), "frame-ancestors 'self' https://dash.example.com");
    const html = await page.text();
    assert.ok(html.includes('<title>Porch Cam Ultra-Low-Latency Viewer</title>'));
    assert.ok(html.includes('<span>Porch Cam</span>'));
    assert.equal(html.includes('Tapo C660…'), false);
    await waitFor(async () => (await (await fetch(`${srv.base}/api/status`)).json()).haBridge?.connected === true, 5000, 'bridge connected');
    const st = await (await fetch(`${srv.base}/api/status`)).json();
    assert.equal(st.features.haMqtt, true);
    assert.equal(st.features.homeAssistant, true);
    assert.equal(st.features.haStreamHold, false, 'HA_STREAM_HOLD without go2rtc is refused');
    assert.deepEqual(st.haStream, { enabled: false, running: false });
    assert.equal(broker.connects[0].username, 'cam-user');
    assert.equal(broker.connects[0].password, 'pw-on');
    const dev = JSON.parse(broker.publishes.find((p) => p.topic.endsWith('/config')).payload).device;
    assert.equal(dev.configuration_url, 'https://viewer.example.com/');
    assert.deepEqual(await (await fetch(`${srv.base}/api/ptz/presets`)).json(), { ok: true, preset: 'Overview', available: true });
    assert.ok(ha.stats.logins >= 1, 'preset availability came through the trusted_networks session');
    const logs = srv.logs();
    assert.match(logs, /FRAME_ANCESTORS ignored invalid entries: not-an-origin/);
    assert.match(logs, /HA_STREAM_HOLD=1 ignored: set GO2RTC_HTTP_URL/);
    assert.match(logs, /haMqtt=true/);
    assert.equal(logs.includes('pw-on'), false, 'password never logged');
  } finally {
    await srv.stop();
    await broker.close();
    await ha.close();
  }
  // SIGTERM shutdown revoked the trusted_networks session it minted
  assert.ok(ha.stats.tokens >= 1);
  assert.ok(ha.stats.revoked.includes('ref-1'), `revoked: ${JSON.stringify(ha.stats.revoked)}`);
});

await test('HA_MQTT_* from the .env file (ENV_FILE) start the bridge too, like every other setting', async () => {
  const broker = await startMockBroker();
  const envFile = path.join(os.tmpdir(), `c660-optin-mqtt-${process.pid}.env`);
  fs.writeFileSync(envFile, `HA_MQTT=1\nHA_MQTT_HOST=127.0.0.1\nHA_MQTT_PORT=${broker.port}\nHA_MQTT_USER=envfile-user\nHA_MQTT_PASS=envfile-pass\n`, { mode: 0o600 });
  const srv = await startServer({}, envFile);
  try {
    await waitFor(async () => (await (await fetch(`${srv.base}/api/status`)).json()).haBridge?.connected === true, 5000, 'bridge connected from .env');
    assert.equal(broker.connects[0].username, 'envfile-user');
    assert.equal(broker.connects[0].password, 'envfile-pass');
    assert.equal(srv.logs().includes('envfile-pass'), false);
  } finally {
    await srv.stop();
    await broker.close();
    fs.rmSync(envFile, { force: true });
  }
});

await test('WS PTZ step, stop and HW auto-track publish HA state at once (not only on the 2.5 s sync)', async () => {
  let msgHandler = null;
  const sent = [];
  const fakeWs = {
    isOpen: true,
    closed: false,
    bufferedBytes: 0,
    onMessage(fn) { msgHandler = fn; },
    onClose() { return () => {}; },
    sendText(txt) { sent.push(JSON.parse(txt)); return true; },
    close() { this.isOpen = false; this.closed = true; },
  };
  const client = { ws: fakeWs, awaitingKey: false, backpressured: false, backpressuredSince: 0, oversizedDrainPending: false };
  const fakePtz = {
    stopSupported: true,
    _capabilities: {},
    async move() { return { ok: true, moved: ['right:5'], rttMs: 1 }; },
    async stopMove() { return { ok: true }; },
    async setHwAutoTrack() { return { ok: true }; },
  };
  const fakeTracker = {
    follow: null,
    addWsListener: () => () => {},
    broadcast() {},
    async stopFollow() {},
    async setExplicitHwAutoTrack(on) { return { ok: true, hwAutoTrack: on }; },
  };
  let publishes = 0;
  const detach = attachControlChannel(client, {
    ptz: fakePtz,
    tracker: fakeTracker,
    motorControl: createMotorControl(),
    stopRetryDelayMs: 10,
    haBridge: { publishState() { publishes++; } },
  });
  try {
    await msgHandler(Buffer.from([0x10, 5, 0, 0, 0, 1]), true);
    await waitFor(() => sent.some((m) => m.type === 'ptz_ack' && m.seq === 1), 2000, 'step ack');
    assert.equal(publishes, 1, 'binary PTZ step publishes');
    await msgHandler(JSON.stringify({ type: 'stop_move', reqId: 2 }), false);
    await waitFor(() => sent.some((m) => m.cmd === 'stop_move'), 2000, 'stop ack');
    assert.equal(publishes, 2, 'stop_move publishes');
    await msgHandler(JSON.stringify({ type: 'hw_autotrack', enabled: false, reqId: 3 }), false);
    await waitFor(() => sent.some((m) => m.cmd === 'hw_autotrack'), 2000, 'hw ack');
    assert.equal(publishes, 3, 'hw_autotrack publishes');
  } finally {
    detach?.();
  }
  // No bridge configured: the same commands work and publish nothing
  let handler2 = null;
  const ws2 = { ...fakeWs, onMessage(fn) { handler2 = fn; } };
  const detach2 = attachControlChannel({ ...client, ws: ws2 }, { ptz: fakePtz, tracker: fakeTracker, motorControl: createMotorControl(), haBridge: null });
  await handler2(JSON.stringify({ type: 'stop_move', reqId: 4 }), false);
  detach2?.();
});

await test('WS stop, move and joystick step cancel a follow that is still starting (follow not yet set)', async () => {
  let msgHandler = null;
  const sent = [];
  const ws = {
    isOpen: true, closed: false, bufferedBytes: 0,
    onMessage(fn) { msgHandler = fn; }, onClose() { return () => {}; },
    sendText(txt) { sent.push(JSON.parse(txt)); return true; }, close() { this.isOpen = false; },
  };
  const client = { ws, awaitingKey: false, backpressured: false, backpressuredSince: 0, oversizedDrainPending: false };
  const stops = [];
  const tracker = {
    follow: null, // a startFollow is pending on its switch read: nothing is locked yet
    addWsListener: () => () => {}, broadcast() {},
    async stopFollow(opts) { stops.push(opts); },
  };
  const ptz = {
    stopSupported: true, _capabilities: {},
    async move() { return { ok: true, moved: ['right:5'], rttMs: 1 }; },
    async stopMove() { return { ok: true }; },
    async manualMove() { return { ok: true }; },
  };
  const detach = attachControlChannel(client, { ptz, tracker, motorControl: createMotorControl(), stopRetryDelayMs: 10, haBridge: null });
  try {
    await msgHandler(JSON.stringify({ type: 'stop_move', reqId: 1 }), false);
    await waitFor(() => sent.some((m) => m.cmd === 'stop_move'), 2000, 'stop ack');
    assert.equal(stops.length, 1, 'stop_move ends a pending follow');
    await msgHandler(Buffer.from([0x10, 5, 0, 0, 0, 2]), true);
    await waitFor(() => sent.some((m) => m.type === 'ptz_ack' && m.seq === 2), 2000, 'step ack');
    assert.equal(stops.length, 2, 'joystick step ends a pending follow');
    await msgHandler(JSON.stringify({ type: 'manual_move', xSpeed: 30, ySpeed: 0, reqId: 4 }), false);
    await waitFor(() => sent.some((m) => m.reqId === 4), 2000, 'manual_move ack');
    assert.equal(stops.length, 3, 'WS manual_move ends a pending follow');
    await msgHandler(JSON.stringify({ type: 'stop_move', reqId: 5 }), false);
    await waitFor(() => sent.some((m) => m.reqId === 5), 2000, 'stop ack 2');
    stops.length = 2; // reset to the count before manual_move + its stop
    await msgHandler(Buffer.from([0x10, 5, 0, 0x02, 0, 3]), true);
    await waitFor(() => sent.some((m) => m.type === 'ptz_ack' && m.seq === 3), 2000, 'keep-follow step ack');
    assert.equal(stops.length, 2, 'a step flagged keep-follow (0x02) leaves the follow alone');
    assert.ok(stops.every((o) => o.restoreHw === false));
  } finally {
    detach?.();
  }
});

await test('HTTP move and stop end a follow even while it is still starting', async () => {
  await new Promise((r) => viewerServer.listen(0, '127.0.0.1', r));
  const port = viewerServer.address().port;
  serverOriginPolicy.setBoundPort(port);
  const base = `http://127.0.0.1:${port}`;
  const realStop = serverTracker.stopFollow;
  const calls = [];
  serverTracker.stopFollow = async (opts) => { calls.push(opts); return serverTracker.getState(); };
  try {
    assert.equal(serverTracker.follow, null, 'nothing locked: only a pending follow could exist');
    const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post('/api/ptz/move', { xDeg: 5, yDeg: 0 });
    assert.equal(calls.length, 1, 'HTTP move ends a pending follow');
    await post('/api/ptz/stop', {});
    assert.equal(calls.length, 2, 'HTTP stop ends the follow');
    assert.ok(calls.every((o) => o.restoreHw === false));
  } finally {
    serverTracker.stopFollow = realStop;
    await new Promise((r) => viewerServer.close(() => r()));
    viewerServer.closeAllConnections?.();
  }
});

await test('ON with go2rtc: HA_STREAM_HOLD=1 reports the hold enabled', async () => {
  const srv = await startServer({ HA_STREAM_HOLD: '1', GO2RTC_HTTP_URL: 'http://127.0.0.1:9', FFMPEG_BIN: '/bin/false' }, tmpEnv);
  try {
    const st = await (await fetch(`${srv.base}/api/status`)).json();
    assert.equal(st.features.haStreamHold, true);
    assert.equal(st.haStream.enabled, true);
    assert.equal(st.haStream.running, false, 'no producer in go2rtc yet');
  } finally {
    await srv.stop();
  }
});

await test('invalid CAMERA_NAME is ignored with a warning (default name kept)', async () => {
  const srv = await startServer({ CAMERA_NAME: '<script>' }, tmpEnv);
  try {
    const html = await (await fetch(`${srv.base}/`)).text();
    assert.ok(html.includes('<span>Tapo C660</span>'));
    assert.match(srv.logs(), /CAMERA_NAME ignored/);
  } finally {
    await srv.stop();
  }
});

fs.rmSync(tmpEnv, { force: true });
console.log(`\nPASS C660 opt-in HA features (${passed})`);
process.exit(0);
