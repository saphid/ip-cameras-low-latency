/**
 * Optional Home Assistant MQTT Discovery & Control Bridge for Tapo C660 Direct (HA_MQTT=1)
 *
 * Pure Node.js MQTT 3.1.1 client (zero external deps) that connects to an MQTT
 * broker (e.g. the Mosquitto add-on Home Assistant uses). Broker settings come from
 * HA_MQTT_HOST/PORT/USER plus HA_MQTT_PASS or HA_MQTT_PASS_CMD, or, when
 * HA_MQTT_HOST is unset, from the `mqtt:` block of the Frigate config (FRIGATE_CONFIG),
 * read in memory. Credentials are never logged.
 *
 * Exposes native Home Assistant entities (zero HA restart required):
 *   - Direct port-443 11ms PTZ buttons (Up/Down/Left/Right/Stop)
 *   - 1°-precision Step Angle number (1..120°)
 *   - Frigate Person Follow / NPU Handoff / Stop Follow buttons
 *   - Verified read-back HW Auto-Track switch
 *   - HA Live Stream Bridge switch (controls persistent 720p H.264+Opus/AAC go2rtc feed)
 *   - Live PTZ transport, PTZ RTT latency (ms), tracker mode, and people count sensors
 *   - Programmatic JSON command topics (move, aim, follow, stop_follow, stop)
 */

import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const DEFAULT_PREFIX = 'tapo_c660_direct';
const DEFAULT_DISCOVERY_PREFIX = 'homeassistant';
const DEFAULT_DEVICE_NAME = 'Tapo C660 Direct';
const KEEPALIVE_SEC = 30;
const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;
const MIN_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;
const STATE_SYNC_INTERVAL_MS = 2_500;
const MAX_PACKET_BYTES = 1024 * 1024;

/**
 * Parse the top-level `mqtt:` block from Frigate's config.yaml without logging secrets.
 */
export function loadMqttConfigFromFrigate(configPath) {
  const txt = fs.readFileSync(configPath, 'utf8');
  const lines = txt.split(/\r?\n/);
  let inMqtt = false;
  let indent = null;
  const cfg = {};

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const leading = rawLine.length - rawLine.trimStart().length;

    if (!inMqtt) {
      if (leading === 0 && /^mqtt\s*:\s*$/.test(trimmed)) {
        inMqtt = true;
      }
      continue;
    }

    if (leading === 0) {
      break;
    }
    if (indent === null) indent = leading;
    if (leading !== indent) continue;

    const m = trimmed.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    cfg[key] = val;
  }

  if (String(cfg.enabled || '').toLowerCase() === 'false') {
    throw new Error('MQTT disabled in Frigate config');
  }
  const host = cfg.host || '';
  if (!host) throw new Error('MQTT host missing in Frigate config');
  const port = Number.parseInt(cfg.port || '1883', 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('Invalid MQTT port in Frigate config');
  }
  return {
    host,
    port,
    user: cfg.user || '',
    password: cfg.password || '',
  };
}

/** Split a command line into argv (whitespace, with '...' / "..." quoting; no shell). */
export function splitCommand(cmd) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of String(cmd || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error('Unterminated quote in command');
  if (has || cur) out.push(cur);
  return out;
}

/** Run a password command (argv, no shell) and return its first stdout line. Never logs the value. */
export function runPasswordCommand(cmd, { timeoutMs = 30_000 } = {}) {
  const argv = splitCommand(cmd);
  if (!argv.length) return Promise.reject(new Error('Empty HA_MQTT_PASS_CMD'));
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        reject(new Error(`HA_MQTT_PASS_CMD failed (${err.code ?? err.signal ?? 'error'})`));
        return;
      }
      const pw = String(stdout || '').split(/\r?\n/)[0];
      if (!pw) reject(new Error('HA_MQTT_PASS_CMD returned an empty secret'));
      else resolve(pw);
    });
  });
}

/**
 * Bridge settings from env. Returns null unless HA_MQTT=1 (the bridge is off by default).
 * HA_MQTT_DISABLED=1 always wins (kill switch).
 */
export function loadMqttBridgeEnv(env = process.env) {
  if (env.HA_MQTT_DISABLED === '1' || env.HA_MQTT !== '1') return null;
  const host = (env.HA_MQTT_HOST || '').trim();
  const port = Number.parseInt((env.HA_MQTT_PORT || '1883').trim(), 10);
  if (host && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
    throw new Error('Invalid HA_MQTT_PORT');
  }
  const prefix = (env.HA_MQTT_PREFIX || DEFAULT_PREFIX).trim();
  const discoveryPrefix = (env.HA_MQTT_DISCOVERY_PREFIX || DEFAULT_DISCOVERY_PREFIX).trim();
  for (const [name, v] of [['HA_MQTT_PREFIX', prefix], ['HA_MQTT_DISCOVERY_PREFIX', discoveryPrefix]]) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new Error(`Invalid ${name} (letters, digits, _ and - only)`);
  }
  let viewerUrl = null;
  const rawViewer = (env.HA_MQTT_VIEWER_URL || '').trim();
  if (rawViewer) {
    try {
      const u = new URL(rawViewer);
      if (u.protocol === 'http:' || u.protocol === 'https:') viewerUrl = u.href;
    } catch {}
    if (!viewerUrl) throw new Error('Invalid HA_MQTT_VIEWER_URL');
  }
  return {
    broker: host
      ? {
          host,
          port,
          user: (env.HA_MQTT_USER || '').trim(),
          password: env.HA_MQTT_PASS || '',
          passwordCmd: (env.HA_MQTT_PASS_CMD || '').trim() || null,
        }
      : null,
    frigateConfigPath: (env.FRIGATE_CONFIG || env.TAPO_CONFIG_PATH || '').trim() || null,
    prefix,
    discoveryPrefix,
    deviceName: (env.HA_MQTT_DEVICE_NAME || DEFAULT_DEVICE_NAME).trim().slice(0, 64) || DEFAULT_DEVICE_NAME,
    viewerUrl,
  };
}

/* ===================== MQTT 3.1.1 WIRE CODEC ===================== */

export function encodeRemainingLength(len) {
  if (!Number.isInteger(len) || len < 0 || len > 268_435_455) {
    throw new RangeError('Invalid MQTT remaining length');
  }
  const out = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return Buffer.from(out);
}

export function decodeRemainingLength(buf, offset = 1) {
  let multiplier = 1;
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i++) {
    if (pos >= buf.length) return null; // incomplete
    const byte = buf[pos++];
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return { length: value, bytesRead: pos - offset };
    }
    multiplier *= 128;
  }
  throw new Error('Malformed MQTT remaining length');
}

function encodeUtf8(str) {
  const b = Buffer.from(String(str), 'utf8');
  if (b.length > 65535) throw new RangeError('MQTT string too long');
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(b.length, 0);
  return Buffer.concat([len, b]);
}

export function buildConnectPacket({
  clientId,
  username = '',
  password = '',
  keepaliveSec = KEEPALIVE_SEC,
  willTopic = '',
  willPayload = '',
  willRetain = true,
  willQos = 0,
}) {
  let flags = 0x02; // clean session
  const parts = [encodeUtf8(clientId)];
  if (willTopic) {
    flags |= 0x04;
    flags |= (willQos & 0x03) << 3;
    if (willRetain) flags |= 0x20;
    parts.push(encodeUtf8(willTopic), encodeUtf8(willPayload));
  }
  if (username) {
    flags |= 0x80;
    parts.push(encodeUtf8(username));
    if (password) {
      flags |= 0x40;
      parts.push(encodeUtf8(password));
    }
  }
  const vh = Buffer.allocUnsafe(10);
  vh.writeUInt16BE(4, 0);
  vh.write('MQTT', 2, 'ascii');
  vh[6] = 4; // MQTT 3.1.1
  vh[7] = flags;
  vh.writeUInt16BE(keepaliveSec, 8);

  const body = Buffer.concat([vh, ...parts]);
  return Buffer.concat([Buffer.from([0x10]), encodeRemainingLength(body.length), body]);
}

export function buildPublishPacket(topic, payload, { retain = false } = {}) {
  const topicBuf = encodeUtf8(topic);
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const header = 0x30 | (retain ? 0x01 : 0x00); // QoS 0
  const body = Buffer.concat([topicBuf, payloadBuf]);
  return Buffer.concat([Buffer.from([header]), encodeRemainingLength(body.length), body]);
}

export function buildPubackPacket(packetId) {
  const b = Buffer.allocUnsafe(4);
  b[0] = 0x40;
  b[1] = 2;
  b.writeUInt16BE(packetId & 0xffff, 2);
  return b;
}

export function buildSubscribePacket(packetId, topics) {
  const pid = Buffer.allocUnsafe(2);
  pid.writeUInt16BE(packetId & 0xffff, 0);
  const parts = [pid];
  for (const t of topics) {
    parts.push(encodeUtf8(t), Buffer.from([0x00])); // QoS 0
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x82]), encodeRemainingLength(body.length), body]);
}

export function buildPingreqPacket() {
  return Buffer.from([0xc0, 0x00]);
}

export function buildDisconnectPacket() {
  return Buffer.from([0xe0, 0x00]);
}

export function parsePublishBody(headerByte, body) {
  const qos = (headerByte >> 1) & 0x03;
  const retain = Boolean(headerByte & 0x01);
  if (body.length < 2) return null;
  const topicLen = body.readUInt16BE(0);
  let pos = 2 + topicLen;
  if (pos > body.length) return null;
  const topic = body.subarray(2, pos).toString('utf8');
  let packetId = null;
  if (qos > 0) {
    if (pos + 2 > body.length) return null;
    packetId = body.readUInt16BE(pos);
    pos += 2;
  }
  const payload = body.subarray(pos).toString('utf8');
  return { topic, payload, qos, packetId, retain };
}

/* ===================== MINIMAL MQTT 3.1.1 CLIENT ===================== */

class SimpleMqttClient {
  constructor(opts) {
    this.getConfig = opts.getConfig;
    this.clientId = opts.clientId || `tapo-c660-direct-${crypto.randomBytes(4).toString('hex')}`;
    this.willTopic = opts.willTopic || '';
    this.willPayload = opts.willPayload || 'offline';
    this.onConnect = opts.onConnect || (() => {});
    this.onMessage = opts.onMessage || (() => {});
    this.onError = opts.onError || (() => {});
    this.onAuthRejected = opts.onAuthRejected || (() => {});
    this.connecting = false;

    this.sock = null;
    this.connected = false;
    this.stopped = false;
    this.rxBuf = Buffer.alloc(0);
    this.nextPacketId = 1;
    this.reconnectMs = MIN_RECONNECT_MS;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.pingTimeoutTimer = null;
  }

  start() {
    this.stopped = false;
    this._connect();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    if (this.sock) {
      const s = this.sock;
      this.sock = null;
      if (this.connected) {
        try {
          if (this.willTopic) {
            s.write(buildPublishPacket(this.willTopic, this.willPayload, { retain: true }));
          }
          s.write(buildDisconnectPacket());
        } catch {}
      }
      this.connected = false;
      try { s.end(); } catch {}
      setTimeout(() => { try { s.destroy(); } catch {} }, 250).unref?.();
    }
  }

  publish(topic, payload, { retain = false } = {}) {
    if (!this.connected || !this.sock || this.sock.destroyed) return false;
    try {
      this.sock.write(buildPublishPacket(topic, payload, { retain }));
      return true;
    } catch {
      return false;
    }
  }

  subscribe(topics) {
    if (!this.connected || !this.sock || this.sock.destroyed || !topics.length) return false;
    const pid = this.nextPacketId;
    this.nextPacketId = (this.nextPacketId % 65535) + 1;
    try {
      this.sock.write(buildSubscribePacket(pid, topics));
      return true;
    } catch {
      return false;
    }
  }

  _clearTimers() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.pingTimeoutTimer) { clearTimeout(this.pingTimeoutTimer); this.pingTimeoutTimer = null; }
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(MAX_RECONNECT_MS, Math.round(this.reconnectMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this._connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  _connect() {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    Promise.resolve()
      .then(() => this.getConfig())
      .then(
        (cfg) => {
          this.connecting = false;
          if (!this.stopped) this._open(cfg);
        },
        (err) => {
          this.connecting = false;
          this.onError(new Error(`MQTT config unavailable: ${err?.message || 'unknown'}`));
          this._scheduleReconnect();
        }
      );
  }

  _open(cfg) {
    const sock = net.connect(cfg.port, cfg.host);
    this.sock = sock;
    this.rxBuf = Buffer.alloc(0);
    this.connected = false;

    const connectTimeout = setTimeout(() => {
      if (!this.connected && this.sock === sock) {
        try { sock.destroy(new Error('MQTT connect timeout')); } catch {}
      }
    }, 8000);
    connectTimeout.unref?.();

    sock.on('connect', () => {
      if (this.sock !== sock) return;
      try {
        sock.write(buildConnectPacket({
          clientId: this.clientId,
          username: cfg.user || '',
          password: cfg.password || '',
          keepaliveSec: KEEPALIVE_SEC,
          willTopic: this.willTopic,
          willPayload: this.willPayload,
          willRetain: true,
        }));
      } catch (err) {
        try { sock.destroy(err); } catch {}
      }
    });

    sock.on('data', (chunk) => {
      if (this.sock !== sock) return;
      this.rxBuf = this.rxBuf.length ? Buffer.concat([this.rxBuf, chunk]) : chunk;
      if (this.rxBuf.length > MAX_PACKET_BYTES) {
        try { sock.destroy(new Error('MQTT receive buffer overflow')); } catch {}
        return;
      }
      this._drainPackets(sock, connectTimeout);
    });

    sock.on('error', (err) => {
      clearTimeout(connectTimeout);
      if (this.sock === sock) {
        this.onError(new Error(`MQTT socket error: ${err?.code || err?.message || 'error'}`));
      }
    });

    sock.on('close', () => {
      clearTimeout(connectTimeout);
      if (this.sock !== sock) return;
      this.sock = null;
      this.connected = false;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      if (this.pingTimeoutTimer) { clearTimeout(this.pingTimeoutTimer); this.pingTimeoutTimer = null; }
      this._scheduleReconnect();
    });
  }

  _drainPackets(sock, connectTimeout) {
    while (this.rxBuf.length >= 2) {
      let rem;
      try {
        rem = decodeRemainingLength(this.rxBuf, 1);
      } catch (err) {
        try { sock.destroy(err); } catch {}
        return;
      }
      if (!rem) return; // need more bytes
      const totalLen = 1 + rem.bytesRead + rem.length;
      if (totalLen > MAX_PACKET_BYTES) {
        try { sock.destroy(new Error('MQTT packet too large')); } catch {}
        return;
      }
      if (this.rxBuf.length < totalLen) return; // incomplete packet

      const header = this.rxBuf[0];
      const body = this.rxBuf.subarray(1 + rem.bytesRead, totalLen);
      this.rxBuf = this.rxBuf.subarray(totalLen);

      const pktType = header >> 4;
      if (pktType === 2) {
        // CONNACK
        clearTimeout(connectTimeout);
        const rc = body.length >= 2 ? body[1] : 255;
        if (rc !== 0) {
          // 4 = bad user name or password, 5 = not authorised: drop cached credentials so the next try re-reads them
          if (rc === 4 || rc === 5) this.onAuthRejected();
          this.onError(new Error(`MQTT broker rejected connection (rc=${rc})`));
          try { sock.destroy(); } catch {}
          return;
        }
        this.connected = true;
        this.reconnectMs = MIN_RECONNECT_MS;
        this._startKeepalive(sock);
        this.onConnect();
      } else if (pktType === 3) {
        // PUBLISH
        const parsed = parsePublishBody(header, body);
        if (parsed) {
          if (parsed.qos === 1 && parsed.packetId !== null) {
            try { sock.write(buildPubackPacket(parsed.packetId)); } catch {}
          }
          this.onMessage(parsed.topic, parsed.payload, { retain: parsed.retain });
        }
      } else if (pktType === 13) {
        // PINGRESP
        if (this.pingTimeoutTimer) {
          clearTimeout(this.pingTimeoutTimer);
          this.pingTimeoutTimer = null;
        }
      }
      // SUBACK (9), PUBACK (4), etc. require no response
    }
  }

  _startKeepalive(sock) {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.sock !== sock || !this.connected || sock.destroyed) return;
      try {
        sock.write(buildPingreqPacket());
        if (!this.pingTimeoutTimer) {
          this.pingTimeoutTimer = setTimeout(() => {
            this.pingTimeoutTimer = null;
            if (this.sock === sock) {
              try { sock.destroy(new Error('MQTT ping timeout')); } catch {}
            }
          }, PING_TIMEOUT_MS);
          this.pingTimeoutTimer.unref?.();
        }
      } catch {
        try { sock.destroy(); } catch {}
      }
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
  }
}

/* ===================== HOME ASSISTANT BRIDGE ===================== */

export class HomeAssistantMqttBridge {
  constructor({
    configPath = null,
    mqttConfig = null,
    passwordCmd = null,
    ptz,
    tracker,
    motorControl,
    confirmStop,
    getPtzStatus,
    getViewerCount = () => 0,
    getHaStreamEnabled = () => false,
    setHaStreamEnabled = async () => false,
    getHaStreamRunning = () => false,
    prefix = DEFAULT_PREFIX,
    discoveryPrefix = DEFAULT_DISCOVERY_PREFIX,
    viewerUrl = null,
    deviceName = DEFAULT_DEVICE_NAME,
    log = console,
  }) {
    if (!mqttConfig && !configPath) {
      throw new Error('HA MQTT bridge needs HA_MQTT_HOST or a Frigate config with an mqtt: block');
    }
    this.configPath = configPath;
    this.mqttConfig = mqttConfig;
    this.passwordCmd = passwordCmd;
    this._cmdPassword = null;
    this.deviceName = deviceName;
    this.ptz = ptz;
    this.tracker = tracker;
    this.motorControl = motorControl;
    this.confirmStop = confirmStop;
    this.getPtzStatus = getPtzStatus;
    this.getViewerCount = getViewerCount;
    this.getHaStreamEnabled = getHaStreamEnabled;
    this.setHaStreamEnabled = setHaStreamEnabled;
    this.getHaStreamRunning = getHaStreamRunning;
    this.prefix = prefix;
    this.discoveryPrefix = discoveryPrefix;
    this.viewerUrl = viewerUrl;
    this.log = log;

    this.stepAngle = 20;
    this.lastPublished = new Map();
    this.syncTimer = null;
    this.started = false;

    this.availTopic = `${this.prefix}/availability`;

    this.client = new SimpleMqttClient({
      getConfig: () => this._resolveBrokerConfig(),
      onAuthRejected: () => { this._cmdPassword = null; },
      willTopic: this.availTopic,
      willPayload: 'offline',
      onConnect: () => this._handleConnect(),
      onMessage: (topic, payload, meta) => {
        this._handleMessage(topic, payload, meta).catch((err) => {
          this.log.warn?.(`[ha-mqtt] command error on ${topic}:`, err?.message || err);
        });
      },
      onError: (err) => {
        this.log.warn?.('[ha-mqtt]', err?.message || err);
      },
    });
  }

  /** Broker settings for the next connect. The password command runs once and is cached in memory. */
  async _resolveBrokerConfig() {
    if (!this.mqttConfig) return loadMqttConfigFromFrigate(this.configPath);
    const { passwordCmd: _omit, ...cfg } = this.mqttConfig;
    if (this.passwordCmd && !cfg.password) {
      if (!this._cmdPassword) this._cmdPassword = await runPasswordCommand(this.passwordCmd);
      cfg.password = this._cmdPassword;
    }
    return cfg;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.client.start();
    this.syncTimer = setInterval(() => {
      if (this.client.connected) this.publishState();
    }, STATE_SYNC_INTERVAL_MS);
    this.syncTimer.unref?.();
  }

  stop() {
    this.started = false;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    this.client.stop();
  }

  getStatus() {
    return {
      connected: this.client.connected,
      stepAngle: this.stepAngle,
      haStreamEnabled: Boolean(this.getHaStreamEnabled()),
      haStreamRunning: Boolean(this.getHaStreamRunning()),
    };
  }

  _deviceBlock() {
    return {
      identifiers: [this.prefix],
      name: this.deviceName,
      manufacturer: 'TP-Link',
      model: 'C660 (Direct Port-443/8800 Bridge)',
      sw_version: '2026.12.03',
      ...(this.viewerUrl ? { configuration_url: this.viewerUrl } : {}),
    };
  }

  _buildDiscoveryPayloads() {
    const p = this.prefix;
    const device = this._deviceBlock();
    const base = {
      availability: [{ topic: this.availTopic }],
      device,
    };

    const items = [];
    const add = (component, objectId, cfg) => {
      const topic = `${this.discoveryPrefix}/${component}/${p}_${objectId}/config`;
      items.push({
        topic,
        payload: JSON.stringify({
          ...base,
          unique_id: `${p}_${objectId}`,
          default_entity_id: `${component}.${p}_${objectId}`,
          ...cfg,
        }),
      });
    };

    // Direct 11ms port-443 PTZ buttons
    add('button', 'move_up', {
      name: 'Move Up',
      icon: 'mdi:arrow-up-bold',
      command_topic: `${p}/cmd/move_up`,
    });
    add('button', 'move_down', {
      name: 'Move Down',
      icon: 'mdi:arrow-down-bold',
      command_topic: `${p}/cmd/move_down`,
    });
    add('button', 'move_left', {
      name: 'Move Left',
      icon: 'mdi:arrow-left-bold',
      command_topic: `${p}/cmd/move_left`,
    });
    add('button', 'move_right', {
      name: 'Move Right',
      icon: 'mdi:arrow-right-bold',
      command_topic: `${p}/cmd/move_right`,
    });
    add('button', 'stop', {
      name: 'Stop Motor',
      icon: 'mdi:stop-circle-outline',
      command_topic: `${p}/cmd/stop`,
    });

    // Frigate person follow / NPU handoff buttons
    add('button', 'follow_person', {
      name: 'Follow Person',
      icon: 'mdi:account-eye',
      command_topic: `${p}/cmd/follow_person`,
    });
    add('button', 'follow_person_npu', {
      name: 'Follow Person (NPU)',
      icon: 'mdi:radar',
      command_topic: `${p}/cmd/follow_person_npu`,
    });
    add('button', 'stop_follow', {
      name: 'Stop Follow',
      icon: 'mdi:target-variant',
      command_topic: `${p}/cmd/stop_follow`,
    });

    // 1°-precision step angle number
    add('number', 'step_angle', {
      name: 'Step Angle',
      icon: 'mdi:angle-acute',
      command_topic: `${p}/set/step_angle`,
      state_topic: `${p}/state/step_angle`,
      min: 1,
      max: 120,
      step: 1,
      mode: 'slider',
      unit_of_measurement: '°',
    });

    // Verified read-back HW auto-track switch (with per-switch availability for unknown readback)
    add('switch', 'hw_auto_track', {
      name: 'HW Auto-Track',
      icon: 'mdi:radar',
      command_topic: `${p}/set/hw_auto_track`,
      state_topic: `${p}/state/hw_auto_track`,
      payload_on: 'ON',
      payload_off: 'OFF',
      availability: [
        { topic: this.availTopic },
        { topic: `${p}/state/hw_auto_track_availability` },
      ],
      availability_mode: 'all',
    });

    // Persistent HA live-stream feed toggle (720p H.264 + Opus/AAC in go2rtc)
    add('switch', 'ha_stream', {
      name: 'HA Live Stream Bridge',
      icon: 'mdi:video-wireless',
      command_topic: `${p}/set/ha_stream`,
      state_topic: `${p}/state/ha_stream`,
      payload_on: 'ON',
      payload_off: 'OFF',
    });

    // Live telemetry sensors
    add('sensor', 'ptz_transport', {
      name: 'PTZ Transport',
      icon: 'mdi:lan-connect',
      state_topic: `${p}/state/ptz_transport`,
      json_attributes_topic: `${p}/state/ptz_attrs`,
    });
    add('sensor', 'ptz_latency', {
      name: 'PTZ Latency',
      icon: 'mdi:speedometer',
      state_topic: `${p}/state/ptz_latency`,
      unit_of_measurement: 'ms',
      device_class: 'duration',
      state_class: 'measurement',
    });
    add('sensor', 'tracker_mode', {
      name: 'Tracker Mode',
      icon: 'mdi:crosshairs-gps',
      state_topic: `${p}/state/tracker_mode`,
      json_attributes_topic: `${p}/state/tracker_attrs`,
    });
    add('sensor', 'people_count', {
      name: 'Detected People',
      icon: 'mdi:account-group',
      state_topic: `${p}/state/people_count`,
      state_class: 'measurement',
    });

    return items;
  }

  _publishDiscovery() {
    for (const item of this._buildDiscoveryPayloads()) {
      this.client.publish(item.topic, item.payload, { retain: true });
    }
  }

  _publishIfChanged(topic, value, { retain = true, force = false } = {}) {
    const str = String(value);
    if (!force && this.lastPublished.get(topic) === str) return;
    if (this.client.publish(topic, str, { retain })) {
      this.lastPublished.set(topic, str);
    }
  }

  publishState({ force = false } = {}) {
    if (!this.client.connected) return;
    const p = this.prefix;
    const ptzStatus = this.getPtzStatus();
    const tr = this.tracker.getState();

    this._publishIfChanged(`${p}/state/step_angle`, String(this.stepAngle), { retain: true, force });
    this._publishIfChanged(
      `${p}/state/ha_stream`,
      this.getHaStreamEnabled() ? 'ON' : 'OFF',
      { retain: true, force }
    );

    if (typeof tr.hwAutoTrack === 'boolean') {
      this._publishIfChanged(
        `${p}/state/hw_auto_track`,
        tr.hwAutoTrack ? 'ON' : 'OFF',
        { retain: true, force }
      );
      this._publishIfChanged(`${p}/state/hw_auto_track_availability`, 'online', { retain: true, force });
    } else {
      // Invalidate cached switch state so same-value recovery republishes verified state before online
      this.lastPublished.delete(`${p}/state/hw_auto_track`);
      this._publishIfChanged(`${p}/state/hw_auto_track_availability`, 'offline', { retain: true, force });
    }

    this._publishIfChanged(`${p}/state/ptz_transport`, ptzStatus.transport || 'none', { retain: true, force });
    this._publishIfChanged(
      `${p}/state/ptz_attrs`,
      JSON.stringify({
        connected: Boolean(ptzStatus.connected),
        circuit_open: Boolean(ptzStatus.circuitOpen),
        stop_supported: Boolean(this.ptz?.stopSupported),
      }),
      { retain: true, force }
    );

    if (typeof ptzStatus.lastRttMs === 'number' && Number.isFinite(ptzStatus.lastRttMs)) {
      this._publishIfChanged(`${p}/state/ptz_latency`, String(Math.round(ptzStatus.lastRttMs * 10) / 10), {
        retain: true,
        force,
      });
    }

    const mode = tr.follow
      ? (tr.follow.status === 'npu-handoff' ? 'npu_handoff' : 'follow')
      : 'idle';
    const peopleCount = Array.isArray(tr.objects)
      ? tr.objects.filter((o) => o && o.label === 'person').length
      : 0;

    this._publishIfChanged(`${p}/state/tracker_mode`, mode, { retain: true, force });
    this._publishIfChanged(
      `${p}/state/tracker_attrs`,
      JSON.stringify({
        target_id: tr.follow?.id || null,
        people_count: peopleCount,
        active_viewers: Number(this.getViewerCount()) || 0,
        ha_stream_running: Boolean(this.getHaStreamRunning()),
        hw_auto_track: tr.hwAutoTrack,
        hw_smart_track_people: tr.hwSmartTrackPeople,
      }),
      { retain: true, force }
    );
    this._publishIfChanged(`${p}/state/people_count`, String(peopleCount), { retain: true, force });
  }

  _handleConnect() {
    this.log.log?.('[ha-mqtt] connected to Home Assistant MQTT broker');
    this.lastPublished.clear();
    this.client.subscribe([
      `${this.discoveryPrefix}/status`,
      `${this.prefix}/cmd/#`,
      `${this.prefix}/set/#`,
    ]);
    this._publishDiscovery();
    this.client.publish(this.availTopic, 'online', { retain: true });
    this.publishState({ force: true });

    // Best-effort non-blocking warm-up & switch read so HA gets immediate direct-443 status
    Promise.resolve()
      .then(async () => {
        if (typeof this.ptz?.warmUp === 'function' && !this.ptz._connected && !this.ptz.circuitOpen) {
          await this.ptz.warmUp().catch(() => {});
        }
        if (typeof this.ptz?.readTrackSwitches === 'function') {
          await this.ptz.readTrackSwitches().catch(() => {});
        }
        this.tracker.broadcast?.(true);
        this.publishState({ force: true });
      })
      .catch(() => {});
  }

  _selectDefaultPersonId() {
    const objs = this.tracker.getState?.()?.objects;
    if (!Array.isArray(objs)) return null;
    const people = objs.filter((o) => o && o.label === 'person' && typeof o.id === 'string' && o.id.length > 0);
    if (!people.length) return null;
    const areaOf = (o) => {
      if (!Array.isArray(o.box) || o.box.length < 4) return 0;
      return Math.max(0, Number(o.box[2]) || 0) * Math.max(0, Number(o.box[3]) || 0);
    };
    people.sort((a, b) => {
      const areaDiff = areaOf(b) - areaOf(a);
      if (Math.abs(areaDiff) > 1e-6) return areaDiff;
      const scoreDiff = (Number(b.score) || 0) - (Number(a.score) || 0);
      if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
      return String(a.id).localeCompare(String(b.id));
    });
    return people[0].id;
  }

  async _startFollowFromHa({ id = null, x = null, y = null, handoffToNpu = false } = {}) {
    const hasCoords = typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y);
    let resolvedId = typeof id === 'string' && id.trim() ? id.trim() : null;
    if (!resolvedId && !hasCoords) {
      resolvedId = this._selectDefaultPersonId();
      if (!resolvedId) {
        this.publishState({ force: true });
        return null;
      }
    }
    const state = await this.tracker.startFollow({
      id: resolvedId,
      x: hasCoords ? x : null,
      y: hasCoords ? y : null,
      handoffToNpu: Boolean(handoffToNpu),
    });
    this.publishState({ force: true });
    return state;
  }

  async _executeManualMove(xDeg, yDeg) {
    const xi = Math.max(-120, Math.min(120, Math.round(Number(xDeg) || 0)));
    const yi = Math.max(-120, Math.min(120, Math.round(Number(yDeg) || 0)));
    if (xi === 0 && yi === 0) return { ok: true, moved: [], x: 0, y: 0 };

    const moveGen = ++this.motorControl.gen;
    // Unconditionally invalidate any active OR pending startFollow() before manual actuation (R2)
    if (typeof this.tracker.stopFollow === 'function') {
      await this.tracker.stopFollow({ restoreHw: false });
    }
    if (moveGen !== this.motorControl.gen) {
      return { ok: false, cancelled: true };
    }
    const res = await this.ptz.move({
      xDeg: xi,
      yDeg: yi,
      isCancelled: () => moveGen !== this.motorControl.gen,
    });
    this.tracker.broadcast?.(true);
    this.publishState({ force: true });
    return res;
  }

  async _handleMessage(topic, payload, { retain = false } = {}) {
    const p = this.prefix;
    const trimmed = String(payload || '').trim();

    if (topic === `${this.discoveryPrefix}/status`) {
      if (trimmed.toLowerCase() === 'online') {
        this._publishDiscovery();
        this.client.publish(this.availTopic, 'online', { retain: true });
        this.publishState({ force: true });
      }
      return;
    }

    // Ignore retained command / camera-mutating deliveries on reconnect (R3)
    if (retain && (topic.startsWith(`${p}/cmd/`) || topic === `${p}/set/hw_auto_track`)) {
      return;
    }

    if (topic === `${p}/set/step_angle`) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) {
        this.stepAngle = Math.max(1, Math.min(120, Math.round(n)));
      }
      this.publishState({ force: true });
      return;
    }

    if (topic === `${p}/set/hw_auto_track`) {
      const lower = trimmed.toLowerCase();
      if (lower !== 'on' && lower !== 'off' && lower !== 'true' && lower !== 'false' && lower !== '1' && lower !== '0') {
        return;
      }
      const enabled = lower === 'on' || lower === 'true' || lower === '1';
      if (typeof this.tracker.setExplicitHwAutoTrack === 'function') {
        await this.tracker.setExplicitHwAutoTrack(enabled);
      } else {
        if (typeof this.tracker.stopFollow === 'function') {
          await this.tracker.stopFollow({ restoreHw: false });
        }
        await this.ptz.setHwAutoTrack(enabled);
        this.tracker.broadcast?.(true);
      }
      this.publishState({ force: true });
      return;
    }

    if (topic === `${p}/set/ha_stream`) {
      const lower = trimmed.toLowerCase();
      if (lower !== 'on' && lower !== 'off' && lower !== 'true' && lower !== 'false' && lower !== '1' && lower !== '0') {
        return;
      }
      const enabled = lower === 'on' || lower === 'true' || lower === '1';
      await this.setHaStreamEnabled(enabled);
      this.publishState({ force: true });
      return;
    }

    if (topic === `${p}/cmd/move_up`) {
      await this._executeManualMove(0, this.stepAngle);
      return;
    }
    if (topic === `${p}/cmd/move_down`) {
      await this._executeManualMove(0, -this.stepAngle);
      return;
    }
    if (topic === `${p}/cmd/move_left`) {
      await this._executeManualMove(-this.stepAngle, 0);
      return;
    }
    if (topic === `${p}/cmd/move_right`) {
      await this._executeManualMove(this.stepAngle, 0);
      return;
    }

    if (topic === `${p}/cmd/stop`) {
      this.motorControl.gen++;
      // Dispatch physical motor stop immediately before awaiting follow cleanup (R2)
      const stopPromise =
        typeof this.confirmStop === 'function'
          ? this.confirmStop('mqtt-stop').catch(() => {})
          : Promise.resolve();
      if (typeof this.tracker.stopFollow === 'function') {
        this.tracker.stopFollow({ restoreHw: false }).catch(() => {});
      }
      await stopPromise;
      this.tracker.broadcast?.(true);
      this.publishState({ force: true });
      return;
    }

    if (topic === `${p}/cmd/follow_person`) {
      await this._startFollowFromHa({ handoffToNpu: false });
      return;
    }

    if (topic === `${p}/cmd/follow_person_npu`) {
      await this._startFollowFromHa({ handoffToNpu: true });
      return;
    }

    if (topic === `${p}/cmd/stop_follow`) {
      await this.tracker.stopFollow({ restoreHw: true });
      this.publishState({ force: true });
      return;
    }

    if (topic === `${p}/cmd/move`) {
      let body;
      try {
        body = trimmed ? JSON.parse(trimmed) : {};
      } catch {
        return;
      }
      if (!body || typeof body !== 'object') return;
      let xDeg = 0;
      let yDeg = 0;
      if (body.xDeg !== undefined || body.yDeg !== undefined || body.x_deg !== undefined || body.y_deg !== undefined) {
        xDeg = Number(body.xDeg ?? body.x_deg) || 0;
        yDeg = Number(body.yDeg ?? body.y_deg) || 0;
      } else if (body.dx !== undefined || body.dy !== undefined) {
        const dx = Math.max(-1, Math.min(1, Number(body.dx) || 0));
        const dy = Math.max(-1, Math.min(1, Number(body.dy) || 0));
        const mag = Math.hypot(dx, dy);
        if (mag < 0.18) return;
        const maxStep = Number(body.angle) || this.stepAngle;
        xDeg = Math.round(dx * maxStep);
        yDeg = Math.round(-dy * maxStep);
      } else {
        return;
      }
      await this._executeManualMove(xDeg, yDeg);
      return;
    }

    if (topic === `${p}/cmd/aim`) {
      let body;
      try {
        body = trimmed ? JSON.parse(trimmed) : {};
      } catch {
        return;
      }
      const x = Number(body?.x);
      const y = Number(body?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const aimGen = ++this.motorControl.gen;
      await this.tracker.aimAtPoint(x, y, true, {
        isCancelled: () => aimGen !== this.motorControl.gen,
      });
      this.publishState({ force: true });
      return;
    }

    if (topic === `${p}/cmd/follow`) {
      let body = {};
      if (trimmed) {
        try {
          body = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return;
        }
      }
      await this._startFollowFromHa({
        id: typeof body?.id === 'string' ? body.id : null,
        x: typeof body?.x === 'number' ? body.x : null,
        y: typeof body?.y === 'number' ? body.y : null,
        handoffToNpu: Boolean(body?.handoffToNpu ?? body?.handoff_to_npu),
      });
    }
  }
}
