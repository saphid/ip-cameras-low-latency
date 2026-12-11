/**
 * Optional Home Assistant PTZ Fallback (Long-Lived Access Token)
 * + Optional Frigate Live Person Detection & Tap-to-Auto-Follow Engine.
 *
 * Works 100% standalone when HA_URL/HA_TOKEN and/or FRIGATE_URL are unset:
 * - HomeAssistantPTZ uses standard Home Assistant Long-Lived Access Tokens
 *   (`HA_URL` + `HA_TOKEN`) with configurable `HA_ENTITY_PREFIX`.
 * - FrigatePersonTracker connects to Frigate WS/REST ONLY when `frigateUrl`
 *   is configured; otherwise runs cleanly in camera-only mode with zero errors.
 * - Single-flight serialized PTZ queue, verified dual-switch baseline capture
 *   & rollback, cancellation guards, and aim confirmation before NPU handoff.
 */

const FOLLOW_STEP_COOLDOWN_DIRECT_MS = 450;
const FOLLOW_STEP_COOLDOWN_HA_MS = 900;
const FOLLOW_LOST_TIMEOUT_MS = 25_000;
const BOX_STALE_MS = 3500;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundStep5(deg, min = 5, max = 45) {
  return clamp(Math.round(deg / 5) * 5, min, max);
}

function normalizeTrackSwitchSpec(spec) {
  if (typeof spec === 'boolean') {
    return { autoTrack: spec, smartTrackPeople: spec };
  }
  if (spec && typeof spec === 'object') {
    const out = {};
    if (typeof spec.autoTrack === 'boolean') out.autoTrack = spec.autoTrack;
    if (typeof spec.smartTrackPeople === 'boolean') out.smartTrackPeople = spec.smartTrackPeople;
    if (Object.keys(out).length === 0) {
      throw new TypeError('setHwAutoTrack object requires boolean autoTrack and/or smartTrackPeople');
    }
    return out;
  }
  const b = Boolean(spec);
  return { autoTrack: b, smartTrackPeople: b };
}

/** Normalize a Frigate box to [x, y, w, h] in 0..1 */
function normalizeBox(box, detectW = 1280, detectH = 720) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const [a, b, c, d] = box.map(Number);
  if ([a, b, c, d].some((n) => !Number.isFinite(n))) return null;
  // REST /api/events uses normalized [x, y, w, h] in 0..1
  if (a >= 0 && a <= 1 && b >= 0 && b <= 1 && c >= 0 && c <= 1 && d >= 0 && d <= 1) {
    if (c <= 0 || d <= 0) return null;
    return [clamp(a, 0, 1), clamp(b, 0, 1), clamp(c, 0, 1 - a), clamp(d, 0, 1 - b)];
  }
  // WS / MQTT events use pixel [x1, y1, x2, y2] in detect resolution
  const x1 = clamp(a / detectW, 0, 1);
  const y1 = clamp(b / detectH, 0, 1);
  const x2 = clamp(c / detectW, 0, 1);
  const y2 = clamp(d / detectH, 0, 1);
  const w = x2 - x1;
  const h = y2 - y1;
  if (w <= 0 || h <= 0) return null;
  return [x1, y1, w, h];
}

function deriveWsUrl(httpUrl) {
  if (!httpUrl) return null;
  try {
    const u = new URL(httpUrl);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/ws`;
    return u.href;
  } catch {
    return null;
  }
}

export class HomeAssistantPTZ {
  constructor({ url = null, token = null, entityPrefix = 'tapo_c660' } = {}) {
    this.url = url ? String(url).replace(/\/+$/, '') : null;
    this.token = token ? String(token).trim() : null;
    this.entityPrefix = String(entityPrefix || 'tapo_c660').trim() || 'tapo_c660';
    this.lastAngle = null;
    this.queue = Promise.resolve();
    this.busy = false;
    this.hwAutoTrack = null;
    this.hwSmartTrackPeople = null;
  }

  get autoTrackEntity() {
    return `switch.${this.entityPrefix}_auto_track`;
  }

  get smartTrackEntity() {
    return `switch.${this.entityPrefix}_smart_track_people`;
  }

  get angleEntity() {
    return `number.${this.entityPrefix}_movement_angle`;
  }

  get presetSelectEntity() {
    return `select.${this.entityPrefix}_move_to_preset`;
  }

  /** Preset names saved on the camera, as listed by HA's move-to-preset select. */
  async readPresetNames() {
    const st = await this.haRequest(`/api/states/${this.presetSelectEntity}`);
    // HA keeps `options` on an unavailable entity but select_option then silently does nothing
    if (st?.state === 'unavailable') throw new Error('Preset control unavailable in Home Assistant');
    const opts = st?.attributes?.options;
    return Array.isArray(opts) ? opts.filter((o) => typeof o === 'string') : [];
  }

  /** Move to a saved preset. Refuses names HA does not list. */
  async moveToPreset(name, { isCancelled = null } = {}) {
    return this._enqueue(async () => {
      const presets = await this.readPresetNames();
      if (!presets.includes(name)) {
        return { ok: false, unknownPreset: true, error: `Unknown preset "${name}"`, presets };
      }
      if (typeof isCancelled === 'function' && isCancelled()) {
        return { ok: false, cancelled: true, error: 'Superseded by stop or disconnect' };
      }
      try {
        await this.haRequest('/api/services/select/select_option', {
          entity_id: this.presetSelectEntity,
          option: name,
        });
      } catch (err) {
        // HA keeps running a service call we stopped waiting for, so the camera may still get there
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          return { ok: false, outcomeUnknown: true, error: 'Home Assistant timed out', presets };
        }
        throw err;
      }
      return { ok: true, preset: name, presets, transport: 'ha' };
    });
  }

  _moveButtonEntity(dir) {
    return `button.${this.entityPrefix}_move_${dir}`;
  }

  async revoke() {
    // Long-lived access token requires no session revocation
  }

  async haRequest(reqPath, payload = null) {
    if (!this.url || !this.token) {
      throw new Error('Home Assistant URL and HA_TOKEN are required');
    }
    const res = await fetch(`${this.url}${reqPath}`, {
      method: payload !== null ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(payload !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload !== null ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      throw new Error(`HA ${reqPath} failed (${res.status})`);
    }
    return res.json();
  }

  async readTrackSwitches() {
    const [r1, r2, r3] = await Promise.allSettled([
      this.haRequest(`/api/states/${this.autoTrackEntity}`),
      this.haRequest(`/api/states/${this.smartTrackEntity}`),
      this.haRequest(`/api/states/${this.angleEntity}`),
    ]);
    const s1 = r1.status === 'fulfilled' ? r1.value?.state : null;
    const s2 = r2.status === 'fulfilled' ? r2.value?.state : null;
    // Never retain stale cached booleans when a read fails or returns unavailable/unknown
    this.hwAutoTrack = s1 === 'on' ? true : s1 === 'off' ? false : null;
    this.hwSmartTrackPeople = s2 === 'on' ? true : s2 === 'off' ? false : null;
    if (r3.status === 'fulfilled') {
      const ang = parseFloat(r3.value?.state);
      if (Number.isFinite(ang)) this.lastAngle = ang;
    }
    return {
      hwAutoTrack: this.hwAutoTrack,
      hwSmartTrackPeople: this.hwSmartTrackPeople,
      angle: this.lastAngle,
    };
  }

  async setHwAutoTrack(spec) {
    const target = normalizeTrackSwitchSpec(spec);
    return this._enqueue(async () => {
      const wantAuto = typeof target.autoTrack === 'boolean' ? target.autoTrack : null;
      const wantPeople = typeof target.smartTrackPeople === 'boolean' ? target.smartTrackPeople : null;
      const calls = [];

      if (wantAuto !== null && wantPeople !== null && wantAuto === wantPeople) {
        const svc = wantAuto ? 'turn_on' : 'turn_off';
        calls.push(
          this.haRequest(`/api/services/switch/${svc}`, {
            entity_id: [this.autoTrackEntity, this.smartTrackEntity],
          })
        );
      } else {
        if (wantAuto !== null) {
          const svc = wantAuto ? 'turn_on' : 'turn_off';
          calls.push(
            this.haRequest(`/api/services/switch/${svc}`, {
              entity_id: this.autoTrackEntity,
            })
          );
        }
        if (wantPeople !== null) {
          const svc = wantPeople ? 'turn_on' : 'turn_off';
          calls.push(
            this.haRequest(`/api/services/switch/${svc}`, {
              entity_id: this.smartTrackEntity,
            })
          );
        }
      }

      const settled = await Promise.allSettled(calls);
      const failures = settled.filter((r) => r.status === 'rejected');

      // Always read back both switches via live HA GETs; never keep stale cached booleans
      const [rb1, rb2] = await Promise.allSettled([
        this.haRequest(`/api/states/${this.autoTrackEntity}`),
        this.haRequest(`/api/states/${this.smartTrackEntity}`),
      ]);
      const rawAuto = rb1.status === 'fulfilled' ? rb1.value?.state : null;
      const rawPeople = rb2.status === 'fulfilled' ? rb2.value?.state : null;
      const readAuto = rawAuto === 'on' ? true : rawAuto === 'off' ? false : null;
      const readPeople = rawPeople === 'on' ? true : rawPeople === 'off' ? false : null;
      const readAutoErr = rb1.status === 'rejected'
        ? (rb1.reason?.message || String(rb1.reason))
        : (readAuto === null ? `auto_track read-back state=${String(rawAuto)}` : null);
      const readPeopleErr = rb2.status === 'rejected'
        ? (rb2.reason?.message || String(rb2.reason))
        : (readPeople === null ? `smart_track_people read-back state=${String(rawPeople)}` : null);

      this.hwAutoTrack = readAuto;
      this.hwSmartTrackPeople = readPeople;

      const mismatchAuto = wantAuto !== null && readAuto !== wantAuto;
      const mismatchPeople = wantPeople !== null && readPeople !== wantPeople;
      const readFailedAuto = wantAuto !== null && (readAutoErr !== null || readAuto === null);
      const readFailedPeople = wantPeople !== null && (readPeopleErr !== null || readPeople === null);

      if (failures.length > 0 || readFailedAuto || readFailedPeople || mismatchAuto || mismatchPeople) {
        const reasons = [];
        for (const f of failures) reasons.push(f.reason?.message || String(f.reason));
        if (readFailedAuto && readAutoErr) reasons.push(`read-back failed: ${readAutoErr}`);
        if (readFailedPeople && readPeopleErr) reasons.push(`read-back failed: ${readPeopleErr}`);
        if (mismatchAuto && !readFailedAuto) {
          reasons.push(`expected hwAutoTrack=${wantAuto}, read back ${readAuto}`);
        }
        if (mismatchPeople && !readFailedPeople) {
          reasons.push(`expected hwSmartTrackPeople=${wantPeople}, read back ${readPeople}`);
        }
        return {
          ok: false,
          verified: false,
          partialFailure:
            (failures.length < calls.length) ||
            mismatchAuto ||
            mismatchPeople ||
            readFailedAuto ||
            readFailedPeople,
          hwAutoTrack: readAuto,
          hwSmartTrackPeople: readPeople,
          error: `HA setHwAutoTrack failed: ${reasons.join('; ')}`,
        };
      }

      return {
        ok: true,
        verified: true,
        hwAutoTrack: readAuto,
        hwSmartTrackPeople: readPeople,
      };
    });
  }

  _enqueue(fn) {
    const run = this.queue.then(async () => {
      this.busy = true;
      try {
        return await fn();
      } finally {
        this.busy = false;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async _ensureAngle(deg) {
    const clamped = roundStep5(deg, 5, 120);
    if (this.lastAngle === clamped) return clamped;
    await this.haRequest('/api/services/number/set_value', {
      entity_id: this.angleEntity,
      value: clamped,
    });
    this.lastAngle = clamped;
    return clamped;
  }

  /**
   * Execute a pan and/or tilt move in degrees.
   * Supports both legacy { panDir, panDeg, tiltDir, tiltDeg } and signed { xDeg, yDeg }
   * (xDeg > 0 = right, yDeg > 0 = up).
   */
  async move({
    panDir = null,
    panDeg = 20,
    tiltDir = null,
    tiltDeg = 20,
    xDeg = null,
    yDeg = null,
    isCancelled = null,
  } = {}) {
    const cancelledFn = typeof isCancelled === 'function' ? isCancelled : null;
    if (cancelledFn?.()) {
      return { ok: false, cancelled: true, moved: [], transport: 'ha-fallback' };
    }
    if (xDeg !== null && xDeg !== undefined && Number.isFinite(Number(xDeg))) {
      const xv = Math.round(Number(xDeg));
      panDir = xv > 0 ? 'right' : xv < 0 ? 'left' : null;
      panDeg = Math.abs(xv);
    }
    if (yDeg !== null && yDeg !== undefined && Number.isFinite(Number(yDeg))) {
      const yv = Math.round(Number(yDeg));
      tiltDir = yv > 0 ? 'up' : yv < 0 ? 'down' : null;
      tiltDeg = Math.abs(yv);
    }
    if (!panDir && !tiltDir) return { ok: true, moved: [] };
    return this._enqueue(async () => {
      const moved = [];
      const hasPan = panDir === 'left' || panDir === 'right';
      const hasTilt = tiltDir === 'up' || tiltDir === 'down';
      const pDeg = roundStep5(panDeg, 5, 120);
      const tDeg = roundStep5(tiltDeg, 5, 120);

      if (hasPan && hasTilt && pDeg === tDeg) {
        if (cancelledFn?.()) {
          return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
        }
        const a = await this._ensureAngle(pDeg);
        if (cancelledFn?.()) {
          return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
        }
        await Promise.all([
          this.haRequest('/api/services/button/press', { entity_id: this._moveButtonEntity(panDir) }),
          this.haRequest('/api/services/button/press', { entity_id: this._moveButtonEntity(tiltDir) }),
        ]);
        moved.push(`${panDir}:${a}`, `${tiltDir}:${a}`);
        return { ok: true, moved };
      }

      if (hasPan) {
        if (cancelledFn?.()) {
          return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
        }
        const a = await this._ensureAngle(pDeg);
        if (cancelledFn?.()) {
          return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
        }
        await this.haRequest('/api/services/button/press', {
          entity_id: this._moveButtonEntity(panDir),
        });
        moved.push(`${panDir}:${a}`);
      }
      if (hasTilt) {
        if (cancelledFn?.()) {
          return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
        }
        const a = await this._ensureAngle(tDeg);
        if (cancelledFn?.()) {
          return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
        }
        await this.haRequest('/api/services/button/press', {
          entity_id: this._moveButtonEntity(tiltDir),
        });
        moved.push(`${tiltDir}:${a}`);
      }
      return { ok: true, moved };
    });
  }
}

export class FrigatePersonTracker {
  constructor(
    ptz,
    {
      frigateUrl = null,
      frigateWsUrl = null,
      camera = 'tapo_c660',
      detectWidth = 1280,
      detectHeight = 720,
    } = {}
  ) {
    this.ptz = ptz;
    this.frigateUrl = frigateUrl ? String(frigateUrl).replace(/\/+$/, '') : null;
    this.frigateWsUrl = frigateWsUrl || deriveWsUrl(this.frigateUrl);
    this.frigateEnabled = Boolean(this.frigateUrl);
    this.camera = String(camera || 'tapo_c660').trim() || 'tapo_c660';
    this.detectWidth = Number(detectWidth) > 0 ? Number(detectWidth) : 1280;
    this.detectHeight = Number(detectHeight) > 0 ? Number(detectHeight) : 720;

    this.clients = new Set(); // SSE response streams
    this.wsListeners = new Set(); // WebSocket state listeners: (state) => void
    this.objects = new Map(); // id -> { id, label, sub_label, score, box:[x,y,w,h], updatedAt }
    this.ws = null;
    this.wsReconnectTimer = null;
    this.pollTimer = null;
    this.pruneTimer = null;

    // Auto-follow state
    this.follow = null;
    this.followGeneration = 0;
    this.pendingHwRestore = null;
    this.lastHwRestoreError = null;
    this.lastBroadcast = 0;
  }

  _hasSmartTrackSwitch(swRes = null) {
    return (
      Object.prototype.hasOwnProperty.call(this.ptz, 'hwSmartTrackPeople') ||
      (swRes != null && Object.prototype.hasOwnProperty.call(swRes, 'hwSmartTrackPeople'))
    );
  }

  _formatHwSwitchArg(spec) {
    const hasAuto = typeof spec?.autoTrack === 'boolean';
    const hasSmart = typeof spec?.smartTrackPeople === 'boolean';
    if (hasAuto && hasSmart && spec.autoTrack === spec.smartTrackPeople) {
      return spec.autoTrack;
    }
    if (hasAuto && !hasSmart && !this._hasSmartTrackSwitch()) {
      return spec.autoTrack;
    }
    const out = {};
    if (hasAuto) out.autoTrack = spec.autoTrack;
    if (hasSmart) out.smartTrackPeople = spec.smartTrackPeople;
    return out;
  }

  _isHwWriteVerified(res, targetSpec) {
    if (!res || res.ok === false || res.partialFailure === true || res.verified === false) {
      return false;
    }
    if (typeof targetSpec.autoTrack === 'boolean') {
      const actualAuto = res.hwAutoTrack !== undefined ? res.hwAutoTrack : this.ptz.hwAutoTrack;
      if (actualAuto !== targetSpec.autoTrack) return false;
    }
    if (typeof targetSpec.smartTrackPeople === 'boolean') {
      const actualSmart =
        res.hwSmartTrackPeople !== undefined ? res.hwSmartTrackPeople : this.ptz.hwSmartTrackPeople;
      if (actualSmart !== targetSpec.smartTrackPeople) return false;
    }
    return true;
  }

  _computeRestoreSpec(baseline, currentAuto, currentSmart) {
    if (!baseline) return null;
    const spec = {};
    if (typeof baseline.autoTrack === 'boolean' && currentAuto !== baseline.autoTrack) {
      spec.autoTrack = baseline.autoTrack;
    }
    if (
      typeof baseline.smartTrackPeople === 'boolean' &&
      currentSmart !== baseline.smartTrackPeople
    ) {
      spec.smartTrackPeople = baseline.smartTrackPeople;
    }
    return Object.keys(spec).length > 0 ? spec : null;
  }

  async _restoreHwSwitches(
    targetBaseline,
    { onlyChanged = false, actualAuto = undefined, actualSmart = undefined, forceFullIfNoChange = false } = {}
  ) {
    if (!targetBaseline) return { ok: true, restored: false };
    const cleanBaseline = {};
    if (typeof targetBaseline.autoTrack === 'boolean') {
      cleanBaseline.autoTrack = targetBaseline.autoTrack;
    }
    if (typeof targetBaseline.smartTrackPeople === 'boolean') {
      cleanBaseline.smartTrackPeople = targetBaseline.smartTrackPeople;
    }
    if (Object.keys(cleanBaseline).length === 0) {
      return { ok: true, restored: false };
    }

    let toApply = { ...cleanBaseline };
    if (onlyChanged) {
      const curAuto = typeof actualAuto === 'boolean' ? actualAuto : null;
      const curSmart = typeof actualSmart === 'boolean' ? actualSmart : null;
      const diff = this._computeRestoreSpec(cleanBaseline, curAuto, curSmart);
      if (!diff) {
        if (!forceFullIfNoChange) {
          this.pendingHwRestore = null;
          this.lastHwRestoreError = null;
          return { ok: true, restored: false };
        }
      } else {
        toApply = diff;
      }
    }

    this.pendingHwRestore = { ...cleanBaseline };

    const arg = this._formatHwSwitchArg(toApply);
    let res;
    try {
      res = await this.ptz.setHwAutoTrack(arg);
    } catch (err) {
      this.lastHwRestoreError = err?.message || String(err);
      this.broadcast(true);
      const restoreErr = new Error(
        `Failed to restore hardware tracking switches: ${this.lastHwRestoreError}`
      );
      restoreErr.cause = err;
      restoreErr.hwRestorePending = true;
      restoreErr.pendingHwRestore = { ...this.pendingHwRestore };
      throw restoreErr;
    }

    if (!this._isHwWriteVerified(res, cleanBaseline)) {
      const detail = res?.error || 'hardware tracking switch restore read-back mismatch';
      this.lastHwRestoreError = detail;
      this.broadcast(true);
      const restoreErr = new Error(
        `Failed to verify hardware tracking switch restore: ${detail}`
      );
      restoreErr.hwRestorePending = true;
      restoreErr.pendingHwRestore = { ...this.pendingHwRestore };
      throw restoreErr;
    }

    this.pendingHwRestore = null;
    this.lastHwRestoreError = null;
    this.broadcast(true);
    return { ok: true, restored: true, result: res };
  }

  async restorePendingHwSwitches() {
    if (!this.pendingHwRestore) return this.getState();
    await this._restoreHwSwitches(this.pendingHwRestore);
    return this.getState();
  }

  _hasListeners() {
    return this.clients.size > 0 || this.wsListeners.size > 0;
  }

  _onFirstListenerAdded() {
    if (this.frigateEnabled) {
      this._syncFromRest();
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => this._syncFromRest(), 1500);
      }
    }
    this.ptz.readTrackSwitches().then(() => this.broadcast(true)).catch(() => {});
  }

  _onListenerRemoved() {
    if (!this._hasListeners() && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _getPtzTelemetry() {
    const p = this.ptz;
    if (!p) {
      return { ptzTransport: 'none', lastPtzRttMs: null, ptzCircuitOpen: false };
    }
    if (typeof p._connected === 'boolean') {
      const circuitOpen = Boolean(p.circuitOpen);
      const transport = p._connected && !circuitOpen
        ? 'direct-443'
        : (p.fallbackPtz ? 'ha-fallback' : 'none');
      return {
        ptzTransport: transport,
        lastPtzRttMs: typeof p._lastRttMs === 'number' ? p._lastRttMs : null,
        ptzCircuitOpen: circuitOpen,
      };
    }
    return {
      ptzTransport: 'ha',
      lastPtzRttMs: null,
      ptzCircuitOpen: false,
    };
  }

  _followCooldownMs() {
    const { ptzTransport } = this._getPtzTelemetry();
    return ptzTransport === 'direct-443'
      ? FOLLOW_STEP_COOLDOWN_DIRECT_MS
      : FOLLOW_STEP_COOLDOWN_HA_MS;
  }

  start() {
    if (this.frigateEnabled && this.frigateWsUrl) {
      this._connectWs();
    }
    this.pruneTimer = setInterval(() => this._tick(), 500);
  }

  stop() {
    if (this.wsReconnectTimer) { clearTimeout(this.wsReconnectTimer); this.wsReconnectTimer = null; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.pruneTimer) { clearInterval(this.pruneTimer); this.pruneTimer = null; }
    if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; }
    for (const res of this.clients) { try { res.end(); } catch {} }
    this.clients.clear();
    this.wsListeners.clear();
  }

  addSseClient(res) {
    const wasEmpty = !this._hasListeners();
    this.clients.add(res);
    if (wasEmpty) {
      this._onFirstListenerAdded();
    }
    this._sendSnapshot(res);
    res.on('close', () => {
      this.clients.delete(res);
      this._onListenerRemoved();
    });
  }

  addWsListener(fn) {
    if (typeof fn !== 'function') throw new TypeError('WS listener must be a function');
    const wasEmpty = !this._hasListeners();
    this.wsListeners.add(fn);
    if (wasEmpty) {
      this._onFirstListenerAdded();
    }
    try {
      fn(this.getState());
    } catch {
      this.wsListeners.delete(fn);
      this._onListenerRemoved();
      return () => {};
    }
    return () => this.removeWsListener(fn);
  }

  removeWsListener(fn) {
    this.wsListeners.delete(fn);
    this._onListenerRemoved();
  }

  _connectWs() {
    if (!this.frigateEnabled || !this.frigateWsUrl) return;
    try {
      const ws = new WebSocket(this.frigateWsUrl);
      this.ws = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
          if (msg.topic === 'events') {
            const evData = typeof msg.payload === 'string' ? JSON.parse(msg.payload) : msg.payload;
            this._handleFrigateEvent(evData);
          } else if (msg.topic === 'tracked_object_update') {
            const upd = typeof msg.payload === 'string' ? JSON.parse(msg.payload) : msg.payload;
            this._handleTrackedUpdate(upd);
          }
        } catch {}
      };
      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
          this.wsReconnectTimer = setTimeout(() => this._connectWs(), 3000);
        }
      };
      ws.onerror = () => {
        try { ws.close(); } catch {}
      };
    } catch {
      this.wsReconnectTimer = setTimeout(() => this._connectWs(), 3000);
    }
  }

  _handleFrigateEvent(evData) {
    if (!evData) return;
    const after = evData.after || evData.before;
    if (!after || after.camera !== this.camera) return;
    if (evData.type === 'end') {
      this.objects.delete(after.id);
      this.broadcast();
      return;
    }
    const box = normalizeBox(after.box, this.detectWidth, this.detectHeight);
    if (!box) return;
    this.objects.set(after.id, {
      id: after.id,
      label: after.label || 'person',
      sub_label: Array.isArray(after.sub_label) ? after.sub_label[0] : (after.sub_label || null),
      score: typeof after.score === 'number' ? after.score : (after.top_score || 0),
      box,
      updatedAt: Date.now(),
    });
    this._stepAutoFollow();
    this.broadcast();
  }

  _handleTrackedUpdate(upd) {
    if (!upd || upd.camera !== this.camera || !upd.id) return;
    const existing = this.objects.get(upd.id);
    if (existing && upd.name) {
      existing.sub_label = upd.name;
      existing.updatedAt = Date.now();
      this.broadcast();
    }
  }

  async _syncFromRest() {
    if (!this.frigateEnabled || !this.frigateUrl) return;
    if (!this._hasListeners() && !this.follow) return;
    try {
      const r = await fetch(
        `${this.frigateUrl}/api/events?cameras=${encodeURIComponent(this.camera)}&in_progress=1&limit=12`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (!r.ok) return;
      const list = await r.json();
      const now = Date.now();
      const activeIds = new Set();
      let changed = false;
      for (const ev of list) {
        const box = normalizeBox(ev.data?.box || ev.box, this.detectWidth, this.detectHeight);
        if (!box) continue;
        activeIds.add(ev.id);
        const prev = this.objects.get(ev.id);
        if (!prev || now - prev.updatedAt > 900) {
          this.objects.set(ev.id, {
            id: ev.id,
            label: ev.label || 'person',
            sub_label: Array.isArray(ev.sub_label) ? ev.sub_label[0] : (ev.sub_label || null),
            score: ev.data?.score ?? ev.data?.top_score ?? ev.top_score ?? 0,
            box,
            updatedAt: now,
          });
          changed = true;
        }
      }
      for (const [id, obj] of this.objects.entries()) {
        if (!activeIds.has(id) && now - obj.updatedAt > 2000) {
          this.objects.delete(id);
          changed = true;
        }
      }
      if (changed) {
        this._stepAutoFollow();
        this.broadcast();
      }
    } catch {}
  }

  _tick() {
    const now = Date.now();
    let changed = false;
    for (const [id, obj] of this.objects.entries()) {
      if (now - obj.updatedAt > BOX_STALE_MS) {
        this.objects.delete(id);
        changed = true;
      }
    }
    if (this.follow) {
      if (this.follow.status === 'npu-handoff') {
        if (changed) this.broadcast();
        return;
      }
      if (now - this.follow.lastSeenAt > FOLLOW_LOST_TIMEOUT_MS) {
        console.log('[tracker] follow target lost timeout; unlocking');
        this.stopFollow().catch(() => {});
        return;
      }
      this._stepAutoFollow();
    }
    if (changed) this.broadcast();
  }

  async startFollow({ id = null, x = null, y = null, handoffToNpu = false } = {}) {
    const people = [...this.objects.values()].filter((o) => o.label === 'person');
    let target = id ? this.objects.get(id) : null;
    if (!target && typeof x === 'number' && typeof y === 'number') {
      let bestDist = Infinity;
      for (const p of people) {
        const [bx, by, bw, bh] = p.box;
        const cx = bx + bw / 2;
        const cy = by + bh / 2;
        const dist = Math.hypot(cx - x, cy - y);
        const inside = x >= bx - 0.04 && x <= bx + bw + 0.04 && y >= by - 0.04 && y <= by + bh + 0.04;
        const score = inside ? dist * 0.25 : dist;
        if (score < bestDist && (inside || dist < 0.22)) {
          bestDist = score;
          target = p;
        }
      }
    }

    const now = Date.now();

    if (handoffToNpu) {
      let aimX = null;
      let aimY = null;
      if (target) {
        const [bx, by, bw, bh] = target.box;
        aimX = bx + bw / 2;
        aimY = by + bh * 0.38;
      } else if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
        aimX = x;
        aimY = y;
      } else {
        throw new Error('No target person found for NPU handoff');
      }

      const gen = ++this.followGeneration;
      const prevFollow = this.follow;
      const ownedBaseline = prevFollow?.priorHwSwitches
        ? { ...prevFollow.priorHwSwitches }
        : this.pendingHwRestore
          ? { ...this.pendingHwRestore }
          : null;

      let swRes = null;
      const hasSmartBefore = this._hasSmartTrackSwitch();
      const ownedComplete = Boolean(
        ownedBaseline &&
        typeof ownedBaseline.autoTrack === 'boolean' &&
        (!hasSmartBefore || typeof ownedBaseline.smartTrackPeople === 'boolean')
      );
      if (!ownedComplete) {
        try {
          swRes = await this.ptz.readTrackSwitches();
        } catch {
          swRes = { hwAutoTrack: null, hwSmartTrackPeople: null };
        }
        if (gen !== this.followGeneration) {
          return this.getState();
        }
      }

      const hasSmart = this._hasSmartTrackSwitch(swRes);
      const liveAuto =
        swRes && Object.prototype.hasOwnProperty.call(swRes, 'hwAutoTrack')
          ? (typeof swRes.hwAutoTrack === 'boolean' ? swRes.hwAutoTrack : null)
          : (typeof this.ptz.hwAutoTrack === 'boolean' ? this.ptz.hwAutoTrack : null);
      const liveSmart = hasSmart
        ? (swRes && Object.prototype.hasOwnProperty.call(swRes, 'hwSmartTrackPeople')
            ? (typeof swRes.hwSmartTrackPeople === 'boolean' ? swRes.hwSmartTrackPeople : null)
            : (typeof this.ptz.hwSmartTrackPeople === 'boolean' ? this.ptz.hwSmartTrackPeople : null))
        : undefined;

      const baseAuto =
        typeof ownedBaseline?.autoTrack === 'boolean' ? ownedBaseline.autoTrack : liveAuto;
      const baseSmart = hasSmart
        ? (typeof ownedBaseline?.smartTrackPeople === 'boolean'
            ? ownedBaseline.smartTrackPeople
            : liveSmart)
        : undefined;

      if (baseAuto === null || (hasSmart && baseSmart === null)) {
        throw new Error('Cannot start NPU handoff: hardware tracking switch baseline unknown');
      }
      const priorHwSwitches = hasSmart
        ? { autoTrack: baseAuto, smartTrackPeople: baseSmart }
        : { autoTrack: baseAuto };

      const enableTarget = hasSmart
        ? { autoTrack: true, smartTrackPeople: true }
        : { autoTrack: true };
      const willMutateHw =
        priorHwSwitches.autoTrack !== true ||
        (hasSmart && priorHwSwitches.smartTrackPeople !== true);

      const prevPausedHw = Boolean(prevFollow?.pausedHwTrack);
      const prevHandoffHw = Boolean(prevFollow?.handoffEnabledHw || prevFollow?.handoffActivatingHw);
      const prevOwnedHw = Boolean(prevPausedHw || prevHandoffHw || this.pendingHwRestore);

      const followRef = {
        id: target?.id || null,
        label: target?.label || 'person',
        sub_label: target?.sub_label || null,
        lastBox: target?.box || [clamp(aimX - 0.05, 0, 0.9), clamp(aimY - 0.1, 0, 0.8), 0.1, 0.2],
        lastSeenAt: now,
        startedAt: now,
        status: 'npu-handoff',
        lastMoveAt: now,
        pausedHwTrack: prevPausedHw,
        handoffEnabledHw: prevHandoffHw,
        handoffActivatingHw: false,
        willMutateHw,
        priorHwSwitches,
        priorHwAutoTrack: priorHwSwitches.autoTrack,
        hwRestored: false,
        handoffHwPromise: null,
        hwRestorePromise: null,
        generation: gen,
      };
      this.follow = followRef;
      this.broadcast(true);

      const restorePrevOnAimAbort = async (abortErr) => {
        if (this.follow !== followRef) return;
        this.follow = null;
        if (prevOwnedHw && !followRef.hwRestored) {
          if (!followRef.hwRestorePromise) {
            followRef.hwRestorePromise = this._restoreHwSwitches(priorHwSwitches);
          }
          try {
            await followRef.hwRestorePromise;
            followRef.hwRestored = true;
          } catch (restoreErr) {
            abortErr.restoreError = restoreErr.message;
            abortErr.hwRestorePending = true;
          }
        }
        this.broadcast(true);
      };

      let aimRes;
      try {
        aimRes = await this.aimAtPoint(aimX, aimY, false);
      } catch (err) {
        if (this.follow === followRef) {
          await restorePrevOnAimAbort(err);
        }
        throw err;
      }

      if (gen !== this.followGeneration || !this.follow || this.follow !== followRef) {
        return this.getState();
      }

      const aimConfirmed = Boolean(
        aimRes?.ok === true &&
        !aimRes.coalesced &&
        !aimRes.outcomeUnknown &&
        !aimRes.limitReached
      );
      if (!aimConfirmed) {
        const reason = aimRes?.outcomeUnknown
          ? (aimRes.error || 'aim move outcome unknown')
          : aimRes?.coalesced
            ? 'aim move was coalesced/superseded'
            : aimRes?.limitReached
              ? 'aim move hit motor travel limit'
              : (aimRes?.error || 'aim move returned ok=false');
        const aimErr = new Error(`Handoff aim unconfirmed: ${reason}`);
        await restorePrevOnAimAbort(aimErr);
        throw aimErr;
      }

      followRef.handoffActivatingHw = true;
      const hwPromise = this.ptz.setHwAutoTrack(this._formatHwSwitchArg(enableTarget));
      followRef.handoffHwPromise = hwPromise;
      let enableRes = null;
      let enableErr = null;
      try {
        enableRes = await hwPromise;
        if (!this._isHwWriteVerified(enableRes, enableTarget)) {
          enableErr = new Error(
            enableRes?.error || 'Failed to enable hardware tracking switches for NPU handoff'
          );
          enableErr.partialFailure = Boolean(enableRes?.partialFailure);
          enableErr.hwAutoTrack = enableRes?.hwAutoTrack;
          enableErr.hwSmartTrackPeople = enableRes?.hwSmartTrackPeople;
        }
      } catch (err) {
        enableErr = err;
      }
      followRef.handoffActivatingHw = false;

      if (enableErr) {
        if (this.follow === followRef) {
          this.follow = null;
        }
        const actualAuto =
          typeof enableErr.hwAutoTrack === 'boolean'
            ? enableErr.hwAutoTrack
            : typeof enableRes?.hwAutoTrack === 'boolean'
              ? enableRes.hwAutoTrack
              : null;
        const actualSmart =
          typeof enableErr.hwSmartTrackPeople === 'boolean'
            ? enableErr.hwSmartTrackPeople
            : typeof enableRes?.hwSmartTrackPeople === 'boolean'
              ? enableRes.hwSmartTrackPeople
              : null;
        const opaquePartial = Boolean(
          (enableErr.partialFailure || enableRes?.partialFailure) &&
          actualAuto === null &&
          actualSmart === null
        );
        if (!followRef.hwRestorePromise) {
          followRef.hwRestorePromise = this._restoreHwSwitches(priorHwSwitches, {
            onlyChanged: true,
            actualAuto,
            actualSmart,
            forceFullIfNoChange: opaquePartial,
          });
        }
        try {
          await followRef.hwRestorePromise;
          followRef.hwRestored = true;
        } catch (restoreErr) {
          enableErr.restoreError = restoreErr.message;
          enableErr.hwRestorePending = true;
        }
        this.broadcast(true);
        throw enableErr;
      }

      followRef.pausedHwTrack = false;
      followRef.handoffEnabledHw = willMutateHw;
      if (!willMutateHw) {
        this.pendingHwRestore = null;
        this.lastHwRestoreError = null;
      }

      if (gen !== this.followGeneration || !this.follow || this.follow !== followRef) {
        if (!willMutateHw) {
          followRef.hwRestored = true;
        } else if (!followRef.hwRestored && this.follow?.status !== 'npu-handoff') {
          if (!followRef.hwRestorePromise) {
            followRef.hwRestorePromise = this._restoreHwSwitches(priorHwSwitches);
          }
          await followRef.hwRestorePromise;
          followRef.hwRestored = true;
          this.broadcast(true);
        }
        return this.getState();
      }

      this.broadcast(true);
      return this.getState();
    }

    if (!target && !(typeof x === 'number' && typeof y === 'number')) {
      throw new Error('No target person found to follow');
    }

    const gen = ++this.followGeneration;
    const prevFollow = this.follow;
    const ownedBaseline = prevFollow?.priorHwSwitches
      ? { ...prevFollow.priorHwSwitches }
      : this.pendingHwRestore
        ? { ...this.pendingHwRestore }
        : null;

    let swRes = null;
    try {
      swRes = await this.ptz.readTrackSwitches();
    } catch {
      swRes = { hwAutoTrack: null, hwSmartTrackPeople: null };
    }
    if (gen !== this.followGeneration) {
      return this.getState();
    }

    const hasSmart = this._hasSmartTrackSwitch(swRes);
    const curAuto =
      swRes && Object.prototype.hasOwnProperty.call(swRes, 'hwAutoTrack')
        ? (typeof swRes.hwAutoTrack === 'boolean' ? swRes.hwAutoTrack : null)
        : (typeof this.ptz.hwAutoTrack === 'boolean' ? this.ptz.hwAutoTrack : null);
    const curSmart = hasSmart
      ? (swRes && Object.prototype.hasOwnProperty.call(swRes, 'hwSmartTrackPeople')
          ? (typeof swRes.hwSmartTrackPeople === 'boolean' ? swRes.hwSmartTrackPeople : null)
          : (typeof this.ptz.hwSmartTrackPeople === 'boolean' ? this.ptz.hwSmartTrackPeople : null))
      : undefined;

    let priorHwSwitches = null;
    if (ownedBaseline) {
      priorHwSwitches = { ...ownedBaseline };
      if (typeof priorHwSwitches.autoTrack !== 'boolean' && typeof curAuto === 'boolean') {
        priorHwSwitches.autoTrack = curAuto;
      }
      if (hasSmart && typeof priorHwSwitches.smartTrackPeople !== 'boolean' && typeof curSmart === 'boolean') {
        priorHwSwitches.smartTrackPeople = curSmart;
      }
    } else {
      const snap = {};
      if (typeof curAuto === 'boolean') snap.autoTrack = curAuto;
      if (hasSmart && typeof curSmart === 'boolean') snap.smartTrackPeople = curSmart;
      if (Object.keys(snap).length > 0) {
        priorHwSwitches = snap;
      }
    }

    const pauseTarget = {};
    if (curAuto === true && typeof priorHwSwitches?.autoTrack === 'boolean') {
      pauseTarget.autoTrack = false;
    }
    if (hasSmart && curSmart === true && typeof priorHwSwitches?.smartTrackPeople === 'boolean') {
      pauseTarget.smartTrackPeople = false;
    }

    let pausedHwTrack = Boolean(
      prevFollow?.pausedHwTrack ||
      (this.pendingHwRestore && this._computeRestoreSpec(this.pendingHwRestore, curAuto, curSmart))
    );

    if (Object.keys(pauseTarget).length > 0) {
      let pauseRes = null;
      let pauseErr = null;
      try {
        pauseRes = await this.ptz.setHwAutoTrack(this._formatHwSwitchArg(pauseTarget));
        if (!this._isHwWriteVerified(pauseRes, pauseTarget)) {
          pauseErr = new Error(
            pauseRes?.error || 'Failed to pause hardware tracking switches for software follow'
          );
          pauseErr.partialFailure = Boolean(pauseRes?.partialFailure);
          pauseErr.hwAutoTrack = pauseRes?.hwAutoTrack;
          pauseErr.hwSmartTrackPeople = pauseRes?.hwSmartTrackPeople;
        }
      } catch (err) {
        pauseErr = err;
      }

      if (pauseErr) {
        const actualAuto =
          typeof pauseErr.hwAutoTrack === 'boolean'
            ? pauseErr.hwAutoTrack
            : typeof pauseRes?.hwAutoTrack === 'boolean'
              ? pauseRes.hwAutoTrack
              : null;
        const actualSmart =
          typeof pauseErr.hwSmartTrackPeople === 'boolean'
            ? pauseErr.hwSmartTrackPeople
            : typeof pauseRes?.hwSmartTrackPeople === 'boolean'
              ? pauseRes.hwSmartTrackPeople
              : null;
        const opaquePartial = Boolean(
          (pauseErr.partialFailure || pauseRes?.partialFailure) &&
          actualAuto === null &&
          actualSmart === null
        );
        try {
          await this._restoreHwSwitches(priorHwSwitches, {
            onlyChanged: true,
            actualAuto,
            actualSmart,
            forceFullIfNoChange: opaquePartial,
          });
        } catch (restoreErr) {
          pauseErr.restoreError = restoreErr.message;
          pauseErr.hwRestorePending = true;
        }
        this.broadcast(true);
        throw pauseErr;
      }

      if (
        (typeof priorHwSwitches?.autoTrack === 'boolean' && priorHwSwitches.autoTrack === true) ||
        (typeof priorHwSwitches?.smartTrackPeople === 'boolean' && priorHwSwitches.smartTrackPeople === true)
      ) {
        pausedHwTrack = true;
      }

      if (gen !== this.followGeneration) {
        if (pausedHwTrack && !this.follow && priorHwSwitches) {
          await this._restoreHwSwitches(priorHwSwitches);
          this.broadcast(true);
        }
        return this.getState();
      }
    }

    if (target) {
      this.follow = {
        id: target.id,
        label: target.label,
        sub_label: target.sub_label,
        lastBox: target.box,
        lastSeenAt: now,
        startedAt: now,
        status: 'locked',
        lastMoveAt: 0,
        pausedHwTrack,
        handoffEnabledHw: false,
        priorHwSwitches,
        priorHwAutoTrack: priorHwSwitches ? priorHwSwitches.autoTrack : null,
        hwRestored: false,
        generation: gen,
      };
      this._stepAutoFollow(true);
    } else {
      this.follow = {
        id: null,
        label: 'person',
        sub_label: null,
        lastBox: [clamp(x - 0.05, 0, 0.9), clamp(y - 0.1, 0, 0.8), 0.1, 0.2],
        lastSeenAt: now,
        startedAt: now,
        status: 'searching',
        lastMoveAt: now,
        pausedHwTrack,
        handoffEnabledHw: false,
        priorHwSwitches,
        priorHwAutoTrack: priorHwSwitches ? priorHwSwitches.autoTrack : null,
        hwRestored: false,
        generation: gen,
      };
      this.aimAtPoint(x, y, false).catch(() => {});
    }

    this.broadcast(true);
    return this.getState();
  }

  async stopFollow({ restoreHw = true } = {}) {
    this.followGeneration++;
    const prev = this.follow;
    this.follow = null;
    this.broadcast(true);

    if (prev?.handoffHwPromise) {
      await prev.handoffHwPromise.catch(() => {});
    }
    if (prev?.hwRestorePromise) {
      await prev.hwRestorePromise;
      prev.hwRestored = true;
      this.broadcast(true);
      return this.getState();
    }

    if (prev && !prev.hwRestored) {
      if ((prev.handoffEnabledHw || prev.handoffActivatingHw) && prev.willMutateHw && prev.priorHwSwitches) {
        prev.hwRestorePromise = this._restoreHwSwitches(prev.priorHwSwitches);
        await prev.hwRestorePromise;
        prev.hwRestored = true;
        this.broadcast(true);
        return this.getState();
      }
      if (prev.pausedHwTrack && prev.priorHwSwitches) {
        if (restoreHw) {
          prev.hwRestorePromise = this._restoreHwSwitches(prev.priorHwSwitches);
          await prev.hwRestorePromise;
          prev.hwRestored = true;
          this.broadcast(true);
          return this.getState();
        }
        const pausedBaseline = {};
        if (prev.priorHwSwitches.autoTrack === true) {
          pausedBaseline.autoTrack = true;
        }
        if (prev.priorHwSwitches.smartTrackPeople === true) {
          pausedBaseline.smartTrackPeople = true;
        }
        if (Object.keys(pausedBaseline).length > 0) {
          this.pendingHwRestore = {
            ...(this.pendingHwRestore || {}),
            ...pausedBaseline,
          };
          this.broadcast(true);
        }
      }
    }

    if (this.pendingHwRestore && (restoreHw || !prev)) {
      await this._restoreHwSwitches(this.pendingHwRestore);
    }

    return this.getState();
  }

  async aimAtPoint(x, y, cancelFollow = true, { isCancelled = null } = {}) {
    const cancelledFn = typeof isCancelled === 'function' ? isCancelled : null;
    if (cancelledFn?.()) {
      return { ok: false, cancelled: true, moved: [] };
    }
    if (cancelFollow && this.follow) {
      await this.stopFollow({ restoreHw: true });
    }
    if (cancelledFn?.()) {
      return { ok: false, cancelled: true, moved: [] };
    }
    // Screen x: 0=left..1=right => ex > 0 means pan RIGHT => xDeg > 0
    // Screen y: 0=top..1=bottom => ey > 0 means target is BELOW center => tilt DOWN => yDeg < 0
    const ex = clamp(x, 0, 1) - 0.5;
    const ey = clamp(y, 0, 1) - 0.5;
    const xDeg = Math.abs(ex) > 0.05 ? Math.round(clamp(ex * 80, -45, 45)) : 0;
    const yDeg = Math.abs(ey) > 0.06 ? Math.round(clamp(-ey * 45, -25, 25)) : 0;
    if (xDeg === 0 && yDeg === 0) {
      return { ok: true, moved: [], x: 0, y: 0, rttMs: 0, transport: this._getPtzTelemetry().ptzTransport };
    }
    const moveArg = cancelledFn ? { xDeg, yDeg, isCancelled: cancelledFn } : { xDeg, yDeg };
    const res = await this.ptz.move(moveArg);
    this.broadcast(true);
    return res;
  }

  _stepAutoFollow(immediate = false) {
    if (!this.follow || this.follow.status === 'npu-handoff') return;
    const now = Date.now();

    let target = this.follow.id ? this.objects.get(this.follow.id) : null;

    if (!target) {
      const people = [...this.objects.values()].filter((o) => o.label === 'person');
      if (people.length > 0 && this.follow.lastBox) {
        const [lx, ly, lw, lh] = this.follow.lastBox;
        const refX = (now - this.follow.lastMoveAt < 2500) ? 0.5 : (lx + lw / 2);
        const refY = (now - this.follow.lastMoveAt < 2500) ? 0.45 : (ly + lh / 2);
        let best = null;
        let bestDist = Infinity;
        for (const p of people) {
          const [bx, by, bw, bh] = p.box;
          const dist = Math.hypot((bx + bw / 2) - refX, (by + bh / 2) - refY);
          if (dist < bestDist && dist < 0.38) {
            bestDist = dist;
            best = p;
          }
        }
        if (best) {
          target = best;
          this.follow.id = best.id;
        }
      }
    }

    if (!target) {
      if (this.follow.status !== 'searching') {
        this.follow.status = 'searching';
        this.broadcast();
      }
      return;
    }

    this.follow.status = 'locked';
    this.follow.sub_label = target.sub_label || this.follow.sub_label;
    this.follow.lastBox = target.box;
    this.follow.lastSeenAt = now;

    if (!immediate && now - this.follow.lastMoveAt < this._followCooldownMs()) return;
    if (this.ptz.busy) return;

    const [bx, by, bw, bh] = target.box;
    const cx = bx + bw / 2;
    const cy = by + bh * 0.38;
    const ex = cx - 0.5;
    const ey = cy - 0.5;

    const xDeg = Math.abs(ex) > 0.10 ? Math.round(clamp(ex * 75, -40, 40)) : 0;
    const yDeg = Math.abs(ey) > 0.12 ? Math.round(clamp(-ey * 45, -25, 25)) : 0;
    if (xDeg === 0 && yDeg === 0) return;

    this.follow.lastMoveAt = now;

    this.ptz.move({ xDeg, yDeg }).then(() => this.broadcast()).catch((err) => {
      console.warn('[tracker] auto-follow move failed:', err.message);
    });
  }

  getState() {
    const objs = [...this.objects.values()].map((o) => ({
      id: o.id,
      label: o.label,
      sub_label: o.sub_label,
      score: Math.round((o.score || 0) * 100),
      box: o.box,
    }));
    const { ptzTransport, lastPtzRttMs, ptzCircuitOpen } = this._getPtzTelemetry();
    return {
      ts: Date.now(),
      frigateEnabled: this.frigateEnabled,
      objects: objs,
      follow: this.follow ? {
        id: this.follow.id,
        label: this.follow.label,
        sub_label: this.follow.sub_label,
        status: this.follow.status,
      } : null,
      hwAutoTrack: this.ptz.hwAutoTrack,
      hwSmartTrackPeople: this.ptz.hwSmartTrackPeople ?? null,
      hwRestorePending: this.pendingHwRestore !== null,
      ...(this.lastHwRestoreError ? { lastHwRestoreError: this.lastHwRestoreError } : {}),
      ptzBusy: this.ptz.busy,
      ptzTransport,
      lastPtzRttMs,
      ptzCircuitOpen,
    };
  }

  _sendSnapshot(res) {
    try {
      res.write(`data: ${JSON.stringify(this.getState())}\n\n`);
    } catch {
      this.clients.delete(res);
      this._onListenerRemoved();
    }
  }

  broadcast(force = false) {
    if (!this._hasListeners()) return;
    const now = Date.now();
    if (!force && now - this.lastBroadcast < 120) return;
    this.lastBroadcast = now;
    const state = this.getState();
    if (this.clients.size > 0) {
      const payload = `data: ${JSON.stringify(state)}\n\n`;
      for (const res of this.clients) {
        try {
          res.write(payload);
        } catch {
          this.clients.delete(res);
          this._onListenerRemoved();
        }
      }
    }
    if (this.wsListeners.size > 0) {
      for (const fn of this.wsListeners) {
        try {
          fn(state);
        } catch {
          this.wsListeners.delete(fn);
          this._onListenerRemoved();
        }
      }
    }
  }
}
