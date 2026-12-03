/**
 * Back Deck (Tapo C210) Home Assistant Fallback & Hardware Controls
 * + Live Frigate Multi-Object (Person, Dog, Car) + Face Recognition
 * + Audio Alert + Yard Watch Zone Tracker & Auto-Follow Engine.
 *
 * Security / hygiene:
 * - Short-lived HA trusted-network token kept in memory only, auto-revoked on idle or shutdown.
 * - Never logs or writes tokens.
 * - Single-flight serialized PTZ queue so motor commands never pile up.
 */

const HA_URL = (process.env.HA_URL || '').trim();
const HA_TOKEN = (process.env.HA_TOKEN || '').trim();
const HA_CLIENT_ID = 'http://127.0.0.1/';
const HA_USER_LABEL = (process.env.HA_USER_LABEL || 'Owner').trim();
const FRIGATE_HTTP = process.env.FRIGATE_HTTP || process.env.FRIGATE_URL || 'http://127.0.0.1:5000';
const FRIGATE_WS = process.env.FRIGATE_WS || 'ws://127.0.0.1:5000/ws';
const FRIGATE_CAMERA = process.env.FRIGATE_CAMERA || 'tapo_c210';
const FRIGATE_TRACKER_DISABLED = process.env.FRIGATE_TRACKER_DISABLED === '1' || (!process.env.FRIGATE_HTTP && !process.env.FRIGATE_URL);

// Frigate detect resolution (default 640x360)
const DETECT_W = parseInt(process.env.FRIGATE_DETECT_W || '640', 10);
const DETECT_H = parseInt(process.env.FRIGATE_DETECT_H || '360', 10);

// Tapo C210 approximate FOV (~85 deg horizontal, ~48 deg vertical)
const C210_FOV_H_DEG = 85;
const C210_FOV_V_DEG = 48;

const HA_IDLE_REVOKE_MS = 15 * 60_000;
const FOLLOW_STEP_COOLDOWN_DIRECT_MS = 400;
const FOLLOW_STEP_COOLDOWN_HA_MS = 900;
const FOLLOW_LOST_TIMEOUT_MS = 25_000;
const BOX_STALE_MS = 4000;
const AUDIO_EVENT_STALE_MS = 6000;

const VALID_NIGHT_VISION_MODES = new Set(['auto', 'on', 'off']);

function parseZonesEnv(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

// Optional Frigate zone overlays supplied via ZONES_JSON env var
export const BACK_DECK_ZONES = Object.freeze(parseZonesEnv(process.env.ZONES_JSON));

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function roundStep5(deg, min = 5, max = 120) {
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
export function normalizeBox(box, detectW = DETECT_W, detectH = DETECT_H) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const [a, b, c, d] = box.map(Number);
  if ([a, b, c, d].some((n) => !Number.isFinite(n))) return null;
  // REST /api/events uses normalized [x, y, w, h] in 0..1
  if (a >= 0 && a <= 1 && b >= 0 && b <= 1 && c >= 0 && c <= 1 && d >= 0 && d <= 1) {
    if (c <= 0 || d <= 0) return null;
    return [clamp(a, 0, 1), clamp(b, 0, 1), clamp(c, 0, 1 - a), clamp(d, 0, 1 - b)];
  }
  // WS / MQTT events use pixel [x1, y1, x2, y2] in detect resolution (640x360)
  const x1 = clamp(a / detectW, 0, 1);
  const y1 = clamp(b / detectH, 0, 1);
  const x2 = clamp(c / detectW, 0, 1);
  const y2 = clamp(d / detectH, 0, 1);
  const w = x2 - x1;
  const h = y2 - y1;
  if (w <= 0 || h <= 0) return null;
  return [x1, y1, w, h];
}

export class HomeAssistantPTZ {
  constructor() {
    this.accessToken = null;
    this.refreshToken = null;
    this.expiresAt = 0;
    this.idleTimer = null;
    this.authPromise = null;
    this.lastAngle = null;
    this.queue = Promise.resolve();
    this.busy = false;
    this.hwAutoTrack = null;
    this.hwSmartTrackPeople = null;
    this.floodlight = null;
    this.nightVision = null;
    this.rssi = null;
    this.soundLevelDb = null;
  }

  _bumpIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.revoke().catch(() => {});
    }, HA_IDLE_REVOKE_MS);
  }

  async _mintSession() {
    const f1 = await fetch(`${HA_URL}/auth/login_flow`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: HA_CLIENT_ID,
        handler: ['trusted_networks', null],
        redirect_uri: HA_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!f1.ok) throw new Error(`HA login_flow failed (${f1.status})`);
    const flow = await f1.json();
    let userId = null;
    for (const field of flow.data_schema || []) {
      if (field.name === 'user') {
        for (const [val, lbl] of field.options || []) {
          if (lbl === HA_USER_LABEL) { userId = val; break; }
        }
      }
    }
    if (!userId) throw new Error('HA trusted_networks user not found');

    const f2 = await fetch(`${HA_URL}/auth/login_flow/${flow.flow_id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: userId, client_id: HA_CLIENT_ID }),
      signal: AbortSignal.timeout(6000),
    });
    if (!f2.ok) throw new Error(`HA login_flow step2 failed (${f2.status})`);
    const entry = await f2.json();
    let code = entry.result;
    if (typeof code === 'string' && code.includes('code=')) {
      code = new URL(code).searchParams.get('code');
    }

    const f3 = await fetch(`${HA_URL}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: HA_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!f3.ok) throw new Error(`HA token exchange failed (${f3.status})`);
    const grant = await f3.json();
    this.accessToken = grant.access_token;
    this.refreshToken = grant.refresh_token;
    this.expiresAt = Date.now() + ((grant.expires_in || 1800) - 90) * 1000;
    this._bumpIdle();
  }

  async _refreshAccessToken() {
    if (!this.refreshToken) return this._mintSession();
    const res = await fetch(`${HA_URL}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
        client_id: HA_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      this.accessToken = null;
      this.refreshToken = null;
      return this._mintSession();
    }
    const grant = await res.json();
    this.accessToken = grant.access_token;
    this.expiresAt = Date.now() + ((grant.expires_in || 1800) - 90) * 1000;
    this._bumpIdle();
  }

  async _getToken() {
    if (HA_TOKEN) return HA_TOKEN;
    if (!HA_URL) throw new Error('HA_URL not configured');
    if (this.accessToken && Date.now() < this.expiresAt) {
      this._bumpIdle();
      return this.accessToken;
    }
    if (!this.authPromise) {
      this.authPromise = (this.refreshToken ? this._refreshAccessToken() : this._mintSession())
        .finally(() => { this.authPromise = null; });
    }
    await this.authPromise;
    return this.accessToken;
  }

  async revoke() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const rt = this.refreshToken;
    this.accessToken = null;
    this.refreshToken = null;
    this.expiresAt = 0;
    if (!rt) return;
    try {
      await fetch(`${HA_URL}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ action: 'revoke', token: rt }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // best effort
    }
  }

  async haRequest(reqPath, payload = null, retry = true, { isCancelled = null } = {}) {
    const cancelledFn = typeof isCancelled === 'function' ? isCancelled : null;
    if (cancelledFn?.()) {
      const err = new Error('HA request cancelled');
      err.cancelled = true;
      throw err;
    }
    const token = await this._getToken();
    if (cancelledFn?.()) {
      const err = new Error('HA request cancelled');
      err.cancelled = true;
      throw err;
    }
    const res = await fetch(`${HA_URL}${reqPath}`, {
      method: payload !== null ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload !== null ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 401 && retry) {
      this.accessToken = null;
      return this.haRequest(reqPath, payload, false, { isCancelled: cancelledFn });
    }
    if (!res.ok) {
      throw new Error(`HA ${reqPath} failed (${res.status})`);
    }
    return res.json();
  }

  async readTrackSwitches() {
    const [r1, r2, r3] = await Promise.allSettled([
      this.haRequest('/api/states/switch.back_deck_auto_track'),
      this.haRequest('/api/states/switch.back_deck_smart_track_people'),
      this.haRequest('/api/states/number.back_deck_movement_angle'),
    ]);
    const s1 = r1.status === 'fulfilled' ? r1.value?.state : null;
    const s2 = r2.status === 'fulfilled' ? r2.value?.state : null;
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

  async readCameraControls() {
    const [rLight, rNv, rRssi, rDb] = await Promise.allSettled([
      this.haRequest('/api/states/light.back_deck_floodlight_timed'),
      this.haRequest('/api/states/select.back_deck_night_vision_switching'),
      this.haRequest('/api/states/sensor.back_deck_rssi'),
      this.haRequest('/api/states/sensor.back_deck_sound_level'),
    ]);
    const sl = rLight.status === 'fulfilled' ? rLight.value?.state : null;
    const snv = rNv.status === 'fulfilled' ? rNv.value?.state : null;
    const sr = rRssi.status === 'fulfilled' ? parseFloat(rRssi.value?.state) : NaN;
    const sd = rDb.status === 'fulfilled' ? parseFloat(rDb.value?.state) : NaN;
    this.floodlight = sl === 'on' ? true : sl === 'off' ? false : null;
    this.nightVision = VALID_NIGHT_VISION_MODES.has(snv) ? snv : null;
    this.rssi = Number.isFinite(sr) ? sr : null;
    this.soundLevelDb = Number.isFinite(sd) ? sd : null;
    return {
      floodlight: this.floodlight,
      nightVision: this.nightVision,
      rssi: this.rssi,
      soundLevelDb: this.soundLevelDb,
    };
  }

  async setFloodlight(enabled) {
    const want = Boolean(enabled);
    return this._enqueue(async () => {
      const svc = want ? 'turn_on' : 'turn_off';
      await this.haRequest(`/api/services/light/${svc}`, {
        entity_id: 'light.back_deck_floodlight_timed',
      });
      const rb = await this.haRequest('/api/states/light.back_deck_floodlight_timed').catch(() => null);
      const actual = rb?.state === 'on' ? true : rb?.state === 'off' ? false : null;
      this.floodlight = actual;
      return {
        ok: actual === want,
        verified: actual === want,
        floodlight: actual,
        ...(actual !== want ? { error: `Floodlight read-back mismatch (got ${String(rb?.state)})` } : {}),
      };
    });
  }

  async setNightVision(mode) {
    const want = String(mode || '').trim().toLowerCase();
    if (!VALID_NIGHT_VISION_MODES.has(want)) {
      return { ok: false, error: 'Invalid night vision mode (expected auto, on, or off)' };
    }
    return this._enqueue(async () => {
      await this.haRequest('/api/services/select/select_option', {
        entity_id: 'select.back_deck_night_vision_switching',
        option: want,
      });
      const rb = await this.haRequest('/api/states/select.back_deck_night_vision_switching').catch(() => null);
      const actual = VALID_NIGHT_VISION_MODES.has(rb?.state) ? rb.state : null;
      this.nightVision = actual;
      return {
        ok: actual === want,
        verified: actual === want,
        nightVision: actual,
        ...(actual !== want ? { error: `Night vision read-back mismatch (got ${String(rb?.state)})` } : {}),
      };
    });
  }

  async getPresets() {
    try {
      const st = await this.haRequest('/api/states/select.back_deck_move_to_preset');
      const opts = Array.isArray(st?.attributes?.options) ? st.attributes.options : [];
      const presets = opts.map((name) => ({ token: String(name), name: String(name) }));
      return { ok: true, presets, transport: 'ha-fallback' };
    } catch (err) {
      return { ok: false, presets: [], error: err.message, transport: 'ha-fallback' };
    }
  }

  async gotoPreset(name, { isCancelled = null } = {}) {
    const cancelledFn = typeof isCancelled === 'function' ? isCancelled : null;
    if (cancelledFn?.()) {
      return { ok: false, cancelled: true, transport: 'ha-fallback' };
    }
    const opt = String(name || '').trim();
    if (!opt) return { ok: false, error: 'Preset name required' };
    return this._enqueue(async () => {
      if (cancelledFn?.()) {
        return { ok: false, cancelled: true, transport: 'ha-fallback' };
      }
      try {
        await this.haRequest(
          '/api/services/select/select_option',
          {
            entity_id: 'select.back_deck_move_to_preset',
            option: opt,
          },
          true,
          { isCancelled: cancelledFn }
        );
      } catch (err) {
        if (err?.cancelled) return { ok: false, cancelled: true, transport: 'ha-fallback' };
        throw err;
      }
      return { ok: true, token: opt, name: opt, transport: 'ha-fallback' };
    });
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
            entity_id: ['switch.back_deck_auto_track', 'switch.back_deck_smart_track_people'],
          })
        );
      } else {
        if (wantAuto !== null) {
          const svc = wantAuto ? 'turn_on' : 'turn_off';
          calls.push(
            this.haRequest(`/api/services/switch/${svc}`, {
              entity_id: 'switch.back_deck_auto_track',
            })
          );
        }
        if (wantPeople !== null) {
          const svc = wantPeople ? 'turn_on' : 'turn_off';
          calls.push(
            this.haRequest(`/api/services/switch/${svc}`, {
              entity_id: 'switch.back_deck_smart_track_people',
            })
          );
        }
      }

      const settled = await Promise.allSettled(calls);
      const failures = settled.filter((r) => r.status === 'rejected');

      // Always read back both switches via live HA GETs; never keep stale cached booleans
      const [rb1, rb2] = await Promise.allSettled([
        this.haRequest('/api/states/switch.back_deck_auto_track'),
        this.haRequest('/api/states/switch.back_deck_smart_track_people'),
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

  async _ensureAngle(deg, cancelledFn = null) {
    const clamped = roundStep5(deg, 5, 120);
    if (this.lastAngle === clamped) return clamped;
    await this.haRequest(
      '/api/services/number/set_value',
      {
        entity_id: 'number.back_deck_movement_angle',
        value: clamped,
      },
      true,
      { isCancelled: cancelledFn }
    );
    this.lastAngle = clamped;
    return clamped;
  }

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

      try {
        if (hasPan && hasTilt && pDeg === tDeg) {
          if (cancelledFn?.()) return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
          const a = await this._ensureAngle(pDeg, cancelledFn);
          if (cancelledFn?.()) return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
          await Promise.all([
            this.haRequest('/api/services/button/press', { entity_id: `button.back_deck_move_${panDir}` }, true, { isCancelled: cancelledFn }),
            this.haRequest('/api/services/button/press', { entity_id: `button.back_deck_move_${tiltDir}` }, true, { isCancelled: cancelledFn }),
          ]);
          moved.push(`${panDir}:${a}`, `${tiltDir}:${a}`);
          return { ok: true, moved };
        }

        if (hasPan) {
          if (cancelledFn?.()) return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
          const a = await this._ensureAngle(pDeg, cancelledFn);
          if (cancelledFn?.()) return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
          await this.haRequest('/api/services/button/press', {
            entity_id: `button.back_deck_move_${panDir}`,
          }, true, { isCancelled: cancelledFn });
          moved.push(`${panDir}:${a}`);
        }
        if (hasTilt) {
          if (cancelledFn?.()) return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
          const a = await this._ensureAngle(tDeg, cancelledFn);
          if (cancelledFn?.()) return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
          await this.haRequest('/api/services/button/press', {
            entity_id: `button.back_deck_move_${tiltDir}`,
          }, true, { isCancelled: cancelledFn });
          moved.push(`${tiltDir}:${a}`);
        }
        return { ok: true, moved };
      } catch (err) {
        if (err?.cancelled) return { ok: false, cancelled: true, moved, transport: 'ha-fallback' };
        throw err;
      }
    });
  }
}

export class FrigatePersonTracker {
  constructor(ptz, { frigateDisabled = FRIGATE_TRACKER_DISABLED } = {}) {
    this.ptz = ptz;
    this.frigateDisabled = Boolean(frigateDisabled);
    this.clients = new Set();
    this.wsListeners = new Set();
    this.objects = new Map(); // id -> { id, label, sub_label, score, box:[x,y,w,h], zones, updatedAt }
    this.audioEvents = new Map(); // label -> { label, updatedAt }
    this.cameraControls = { floodlight: null, nightVision: null, rssi: null, soundLevelDb: null };
    this.ws = null;
    this.wsReconnectTimer = null;
    this.pollTimer = null;
    this.pruneTimer = null;

    // Auto-follow state
    this.follow = null;
    this.followGeneration = 0;
    this.hwOverrideGen = 0;
    this._hwOpQueue = Promise.resolve();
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
    if (typeof baseline.smartTrackPeople === 'boolean' && currentSmart !== baseline.smartTrackPeople) {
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
    if (typeof targetBaseline.autoTrack === 'boolean') cleanBaseline.autoTrack = targetBaseline.autoTrack;
    if (typeof targetBaseline.smartTrackPeople === 'boolean') cleanBaseline.smartTrackPeople = targetBaseline.smartTrackPeople;
    if (Object.keys(cleanBaseline).length === 0) return { ok: true, restored: false };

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
      const restoreErr = new Error(`Failed to restore hardware tracking switches: ${this.lastHwRestoreError}`);
      restoreErr.cause = err;
      restoreErr.hwRestorePending = true;
      restoreErr.pendingHwRestore = { ...this.pendingHwRestore };
      throw restoreErr;
    }

    if (!this._isHwWriteVerified(res, cleanBaseline)) {
      const detail = res?.error || 'hardware tracking switch restore read-back mismatch';
      this.lastHwRestoreError = detail;
      this.broadcast(true);
      const restoreErr = new Error(`Failed to verify hardware tracking switch restore: ${detail}`);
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
    if (!this.frigateDisabled) {
      this._syncFromRest();
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => this._syncFromRest(), 1500);
      }
    }
    Promise.allSettled([
      this.ptz.readTrackSwitches?.(),
      this.ptz.readCameraControls?.().then((c) => {
        if (c && typeof c === 'object') this.cameraControls = c;
      }),
    ]).then(() => this.broadcast(true)).catch(() => {});
  }

  _onListenerRemoved() {
    if (!this._hasListeners()) {
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      // R7: Invalidate any pending follow work and stop viewer-owned follow (restoring HW baseline)
      this.followGeneration++;
      if (this.follow || this.pendingHwRestore) {
        this.stopFollow({ restoreHw: true }).catch(() => {});
      }
    }
  }

  _getPtzTelemetry() {
    const p = this.ptz;
    if (!p) {
      return {
        ptzTransport: 'none',
        lastPtzRttMs: null,
        ptzCircuitOpen: false,
        stopSupported: false,
        manualMoveSupported: false,
        position: null,
        presets: [],
      };
    }
    if (typeof p._connected === 'boolean') {
      const circuitOpen = Boolean(p.circuitOpen);
      const transport = p._connected && !circuitOpen
        ? 'direct-onvif'
        : (p.fallbackPtz ? 'ha-fallback' : 'none');
      return {
        ptzTransport: transport,
        lastPtzRttMs: typeof p._lastRttMs === 'number' ? p._lastRttMs : null,
        ptzCircuitOpen: circuitOpen,
        stopSupported: Boolean(p.stopSupported),
        manualMoveSupported: Boolean(p._manualMoveSupported),
        continuousAvailable: Boolean(p.continuousAvailable),
        position: p._lastPosition || null,
        presets: Array.isArray(p._presets) ? p._presets : [],
      };
    }
    return {
      ptzTransport: 'ha',
      lastPtzRttMs: null,
      ptzCircuitOpen: false,
      stopSupported: false,
      manualMoveSupported: false,
      continuousAvailable: false,
      position: null,
      presets: [],
    };
  }

  _followCooldownMs() {
    const { ptzTransport } = this._getPtzTelemetry();
    return ptzTransport === 'direct-onvif'
      ? FOLLOW_STEP_COOLDOWN_DIRECT_MS
      : FOLLOW_STEP_COOLDOWN_HA_MS;
  }

  start() {
    if (!this.frigateDisabled) {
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
    if (wasEmpty) this._onFirstListenerAdded();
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
    if (wasEmpty) this._onFirstListenerAdded();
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
    try {
      const ws = new WebSocket(FRIGATE_WS);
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
          } else if (typeof msg.topic === 'string' && msg.topic.startsWith(`${FRIGATE_CAMERA}/audio/`)) {
            const audioLabel = msg.topic.split('/')[2];
            const state = String(msg.payload || '').trim().toUpperCase();
            if (audioLabel && audioLabel !== 'dBFS' && audioLabel !== 'rms') {
              if (state === 'ON') {
                this.audioEvents.set(audioLabel, { label: audioLabel, updatedAt: Date.now() });
                this.broadcast();
              } else if (state === 'OFF') {
                if (this.audioEvents.delete(audioLabel)) this.broadcast();
              }
            }
          }
        } catch {
          // ignore malformed frames
        }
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
    if (!after || after.camera !== FRIGATE_CAMERA) return;
    if (evData.type === 'end') {
      this.objects.delete(after.id);
      this.broadcast();
      return;
    }
    const box = normalizeBox(after.box);
    if (!box) return;
    this.objects.set(after.id, {
      id: after.id,
      label: after.label || 'person',
      sub_label: Array.isArray(after.sub_label) ? after.sub_label[0] : (after.sub_label || null),
      score: typeof after.score === 'number' ? after.score : (after.top_score || 0),
      zones: Array.isArray(after.current_zones) ? after.current_zones : [],
      box,
      updatedAt: Date.now(),
    });
    this._stepAutoFollow();
    this.broadcast();
  }

  _handleTrackedUpdate(upd) {
    if (!upd || upd.camera !== FRIGATE_CAMERA || !upd.id) return;
    const existing = this.objects.get(upd.id);
    if (existing && upd.name) {
      existing.sub_label = upd.name;
      existing.updatedAt = Date.now();
      this.broadcast();
    }
  }

  async _syncFromRest() {
    if (this.frigateDisabled) return;
    if (!this._hasListeners() && !this.follow) return;
    try {
      const r = await fetch(
        `${FRIGATE_HTTP}/api/events?cameras=${FRIGATE_CAMERA}&in_progress=1&limit=12`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (!r.ok) return;
      const list = await r.json();
      const now = Date.now();
      const activeIds = new Set();
      let changed = false;
      for (const ev of list) {
        const box = normalizeBox(ev.data?.box || ev.box);
        if (!box) continue;
        activeIds.add(ev.id);
        const prev = this.objects.get(ev.id);
        if (!prev || now - prev.updatedAt > 900) {
          this.objects.set(ev.id, {
            id: ev.id,
            label: ev.label || 'person',
            sub_label: Array.isArray(ev.sub_label) ? ev.sub_label[0] : (ev.sub_label || null),
            score: ev.data?.score ?? ev.data?.top_score ?? ev.top_score ?? 0,
            zones: Array.isArray(ev.zones) ? ev.zones : [],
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
    } catch {
      // ignore transient Frigate poll errors
    }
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
    for (const [label, ae] of this.audioEvents.entries()) {
      if (now - ae.updatedAt > AUDIO_EVENT_STALE_MS) {
        this.audioEvents.delete(label);
        changed = true;
      }
    }

    if (this.follow) {
      if (this.follow.status === 'npu-handoff') {
        if (changed) this.broadcast();
        return;
      }
      const target = this.objects.get(this.follow.id);
      if (target) {
        this.follow.lastBox = target.box;
        this.follow.lastSeenAt = now;
        this.follow.sub_label = target.sub_label || this.follow.sub_label;
        if (this.follow.status !== 'locked') {
          this.follow.status = 'locked';
          changed = true;
        }
      } else {
        const reacquired = this._findBestReacquireTarget(this.follow.lastBox, this.follow.label);
        if (reacquired) {
          this.follow.id = reacquired.id;
          this.follow.lastBox = reacquired.box;
          this.follow.lastSeenAt = now;
          this.follow.sub_label = reacquired.sub_label || this.follow.sub_label;
          this.follow.status = 'locked';
          changed = true;
        } else if (now - this.follow.lastSeenAt > FOLLOW_LOST_TIMEOUT_MS) {
          this.stopFollow({ restoreHw: true }).catch(() => {});
          return;
        } else if (now - this.follow.lastSeenAt > 2500 && this.follow.status !== 'searching') {
          this.follow.status = 'searching';
          changed = true;
        }
      }
      this._stepAutoFollow();
    }

    if (changed) this.broadcast();
  }

  _findBestReacquireTarget(lastBox, label = 'person') {
    if (!lastBox) return null;
    const lx = lastBox[0] + lastBox[2] / 2;
    const ly = lastBox[1] + lastBox[3] / 2;
    let best = null;
    let bestDist = 0.35;
    for (const obj of this.objects.values()) {
      if (obj.label !== label) continue;
      const cx = obj.box[0] + obj.box[2] / 2;
      const cy = obj.box[1] + obj.box[3] / 2;
      const d = Math.hypot(cx - lx, cy - ly);
      if (d < bestDist) {
        bestDist = d;
        best = obj;
      }
    }
    return best;
  }

  /** Center camera on normalized point (x, y) in 0..1 */
  async aimAtPoint(x, y, cancelFollow = true, { isCancelled = null } = {}) {
    const cancelledFn = typeof isCancelled === 'function' ? isCancelled : null;
    if (cancelledFn?.()) {
      return { ok: false, cancelled: true, moved: [], x: 0, y: 0 };
    }
    if (cancelFollow) {
      await this.stopFollow({ restoreHw: false });
      if (cancelledFn?.()) {
        return { ok: false, cancelled: true, moved: [], x: 0, y: 0 };
      }
    }
    const dx = clamp(Number(x), 0, 1) - 0.5;
    const dy = clamp(Number(y), 0, 1) - 0.5;
    const xDeg = Math.abs(dx) > 0.04 ? Math.round(clamp(dx * C210_FOV_H_DEG * 0.85, -55, 55)) : 0;
    const yDeg = Math.abs(dy) > 0.05 ? Math.round(clamp(-dy * C210_FOV_V_DEG * 0.85, -35, 35)) : 0;
    if (xDeg === 0 && yDeg === 0) return { ok: true, moved: [], x: 0, y: 0 };
    const moveRes = await this.ptz.move({ xDeg, yDeg, ...(cancelledFn ? { isCancelled: cancelledFn } : {}) });
    this.broadcast();
    return moveRes;
  }

  _enqueueHwOp(fn) {
    const run = this._hwOpQueue.then(() => fn());
    this._hwOpQueue = run.catch(() => {});
    return run;
  }

  async startFollow({ id = null, x = null, y = null, handoffToNpu = false, requireActiveListener = false } = {}) {
    if (requireActiveListener && !this._hasListeners()) {
      const err = new Error('Active viewer session required to start follow');
      err.statusCode = 409;
      throw err;
    }
    let target = id ? this.objects.get(id) : null;
    if (!target && typeof x === 'number' && typeof y === 'number') {
      let best = null;
      let bestDist = 0.25;
      for (const obj of this.objects.values()) {
        if (obj.label !== 'person' && obj.label !== 'dog') continue;
        const cx = obj.box[0] + obj.box[2] / 2;
        const cy = obj.box[1] + obj.box[3] / 2;
        const d = Math.hypot(cx - x, cy - y);
        if (d < bestDist) { bestDist = d; best = obj; }
      }
      target = best;
    }
    if (!target) {
      throw new Error('No person or dog detected at that location');
    }

    const prevFollow = this.follow;
    if (prevFollow) {
      this.follow = null;
      if (prevFollow.priorHwSwitches && !this.pendingHwRestore) {
        this.pendingHwRestore = { ...prevFollow.priorHwSwitches };
      }
      this.broadcast(true);
    }
    const generation = ++this.followGeneration;
    const isStale = () => generation !== this.followGeneration || (requireActiveListener && !this._hasListeners());

    // For NPU handoff, aim toward target before acquiring the serialized HW switch queue
    if (handoffToNpu) {
      const cx = target.box[0] + target.box[2] / 2;
      const cy = target.box[1] + target.box[3] * 0.4;
      const aimRes = await this.aimAtPoint(cx, cy, false, { isCancelled: isStale });
      if (aimRes?.cancelled || isStale()) return this.getState();
      if (aimRes?.ok === false) {
        throw new Error(aimRes.error || 'Failed to aim camera before NPU handoff');
      }
    }

    // Serialize all HW switch reads, follow transitions, manual overrides, and baseline restores through ONE queue
    return this._enqueueHwOp(async () => {
      if (isStale()) return this.getState();
      const startHwGen = this.hwOverrideGen;

      let priorHwSwitches = prevFollow?.priorHwSwitches
        ? { ...prevFollow.priorHwSwitches }
        : (this.pendingHwRestore ? { ...this.pendingHwRestore } : null);

      let readSw = null;
      if (!priorHwSwitches) {
        try {
          readSw = await this.ptz.readTrackSwitches();
        } catch {
          readSw = null;
        }
        if (isStale()) return this.getState();

        const autoVal = typeof readSw?.hwAutoTrack === 'boolean'
          ? readSw.hwAutoTrack
          : (typeof this.ptz.hwAutoTrack === 'boolean' ? this.ptz.hwAutoTrack : null);
        const hasSmart = this._hasSmartTrackSwitch(readSw);
        const smartVal = hasSmart
          ? (typeof readSw?.hwSmartTrackPeople === 'boolean'
              ? readSw.hwSmartTrackPeople
              : (typeof this.ptz.hwSmartTrackPeople === 'boolean' ? this.ptz.hwSmartTrackPeople : null))
          : null;

        if (autoVal === null || (hasSmart && smartVal === null)) {
          throw new Error('Cannot read current camera hardware tracking switch state; refusing to modify HW switches');
        }
        priorHwSwitches = hasSmart
          ? { autoTrack: autoVal, smartTrackPeople: smartVal }
          : { autoTrack: autoVal };
      }

      const hasSmart = Object.prototype.hasOwnProperty.call(priorHwSwitches, 'smartTrackPeople');

      const rollbackIfOwned = async (opts) => {
        // If an explicit manual hw_autotrack override took ownership, do NOT run a stale baseline restore
        if (this.hwOverrideGen !== startHwGen) return;
        await this._restoreHwSwitches(priorHwSwitches, opts);
      };

      if (handoffToNpu) {
        const enableSpec = hasSmart
          ? { autoTrack: true, smartTrackPeople: true }
          : { autoTrack: true };

        const alreadyOn =
          this.ptz.hwAutoTrack === true &&
          (!hasSmart || this.ptz.hwSmartTrackPeople === true);

        if (!alreadyOn) {
          this.pendingHwRestore = { ...priorHwSwitches };
          let setRes;
          try {
            setRes = await this.ptz.setHwAutoTrack(this._formatHwSwitchArg(enableSpec));
          } catch (err) {
            await rollbackIfOwned({ forceFullIfNoChange: true });
            throw err;
          }
          if (isStale()) {
            await rollbackIfOwned({
              onlyChanged: true,
              actualAuto: setRes?.hwAutoTrack ?? this.ptz.hwAutoTrack,
              actualSmart: setRes?.hwSmartTrackPeople ?? this.ptz.hwSmartTrackPeople,
              forceFullIfNoChange: true,
            }).catch(() => {});
            return this.getState();
          }
          if (!this._isHwWriteVerified(setRes, enableSpec)) {
            await rollbackIfOwned({
              onlyChanged: true,
              actualAuto: setRes?.hwAutoTrack ?? this.ptz.hwAutoTrack,
              actualSmart: setRes?.hwSmartTrackPeople ?? this.ptz.hwSmartTrackPeople,
              forceFullIfNoChange: true,
            });
            throw new Error(setRes?.error || 'Failed to enable camera HW tracking for NPU handoff');
          }
          this.pendingHwRestore = null;
          this.lastHwRestoreError = null;
        }

        if (isStale()) {
          await rollbackIfOwned({ forceFullIfNoChange: true }).catch(() => {});
          return this.getState();
        }

        this.follow = {
          id: target.id,
          label: target.label,
          sub_label: target.sub_label,
          lastBox: target.box,
          lastSeenAt: Date.now(),
          startedAt: Date.now(),
          status: 'npu-handoff',
          lastMoveAt: Date.now(),
          pausedHwTrack: false,
          handoffEnabledHw: !alreadyOn || Boolean(prevFollow?.handoffEnabledHw),
          priorHwSwitches,
          generation,
        };
        this.broadcast(true);
        return this.getState();
      }

      // Software follow mode: verify onboard HW auto-track is OFF before issuing any software-follow move
      const disableSpec = hasSmart
        ? { autoTrack: false, smartTrackPeople: false }
        : { autoTrack: false };
      const needPauseHw =
        this.ptz.hwAutoTrack !== false || (hasSmart && this.ptz.hwSmartTrackPeople !== false);

      if (needPauseHw) {
        this.pendingHwRestore = { ...priorHwSwitches };
        let setRes;
        try {
          setRes = await this.ptz.setHwAutoTrack(this._formatHwSwitchArg(disableSpec));
        } catch (err) {
          await rollbackIfOwned({ forceFullIfNoChange: true });
          throw err;
        }
        if (isStale()) {
          await rollbackIfOwned({
            onlyChanged: true,
            actualAuto: setRes?.hwAutoTrack ?? this.ptz.hwAutoTrack,
            actualSmart: setRes?.hwSmartTrackPeople ?? this.ptz.hwSmartTrackPeople,
            forceFullIfNoChange: true,
          }).catch(() => {});
          return this.getState();
        }
        if (!this._isHwWriteVerified(setRes, disableSpec)) {
          await rollbackIfOwned({
            onlyChanged: true,
            actualAuto: setRes?.hwAutoTrack ?? this.ptz.hwAutoTrack,
            actualSmart: setRes?.hwSmartTrackPeople ?? this.ptz.hwSmartTrackPeople,
            forceFullIfNoChange: true,
          });
          throw new Error(setRes?.error || 'Failed to pause camera HW tracking for software follow');
        }
        this.pendingHwRestore = null;
        this.lastHwRestoreError = null;
      }

      if (isStale()) {
        await rollbackIfOwned({ forceFullIfNoChange: true }).catch(() => {});
        return this.getState();
      }

      // Final invariant guard: never lock software follow while onboard HW tracking is enabled
      if (this.ptz.hwAutoTrack !== false || (hasSmart && this.ptz.hwSmartTrackPeople !== false)) {
        throw new Error('Onboard camera HW tracking is not verified off; refusing software follow');
      }

      this.follow = {
        id: target.id,
        label: target.label,
        sub_label: target.sub_label,
        lastBox: target.box,
        lastSeenAt: Date.now(),
        startedAt: Date.now(),
        status: 'locked',
        lastMoveAt: 0,
        pausedHwTrack: Boolean(needPauseHw || prevFollow?.pausedHwTrack),
        handoffEnabledHw: false,
        priorHwSwitches,
        generation,
      };
      this._stepAutoFollow(true);
      this.broadcast(true);
      return this.getState();
    });
  }

  /**
   * Explicit manual HW Auto-Track override serialized through the single _hwOpQueue
   * alongside follow transitions and baseline restores. Retains pendingHwRestore on failure.
   */
  setManualHwAutoTrack(enabled) {
    const myOverrideGen = ++this.hwOverrideGen;
    // Cancel active/in-flight follow synchronously BEFORE joining _hwOpQueue so a same-turn
    // startFollow() cannot jump ahead of this override in the FIFO queue.
    this.stopFollow({ restoreHw: false });
    return this._enqueueHwOp(async () => {
      if (this.follow) this.stopFollow({ restoreHw: false });
      const result = await this.ptz.setHwAutoTrack(!!enabled);
      if (result?.ok === true && result?.verified !== false && this.hwOverrideGen === myOverrideGen) {
        this.pendingHwRestore = null;
        this.lastHwRestoreError = null;
      }
      this.broadcast(true);
      return result;
    });
  }

  async stopFollow({ restoreHw = true, clearBaseline = false } = {}) {
    const stopGen = ++this.followGeneration;
    const stopHwGen = this.hwOverrideGen;
    const prev = this.follow;
    this.follow = null;
    const baseline = prev?.priorHwSwitches || this.pendingHwRestore;
    if (!restoreHw) {
      // Retain saved HW baseline across manual takeover (preset/move/aim) until verified restore
      // or explicit manual hw_autotrack override (clearBaseline: true).
      if (clearBaseline) {
        this.pendingHwRestore = null;
        this.lastHwRestoreError = null;
      } else if (baseline) {
        this.pendingHwRestore = { ...baseline };
      }
      this.broadcast(true);
      return this.getState();
    }
    if (baseline) {
      this.pendingHwRestore = { ...baseline };
    }
    this.broadcast(true);
    if (baseline) {
      await this._enqueueHwOp(async () => {
        if (this.hwOverrideGen !== stopHwGen || this.followGeneration !== stopGen) return;
        const currentBaseline = this.pendingHwRestore;
        if (!currentBaseline) return;
        await this._restoreHwSwitches(currentBaseline, {
          onlyChanged: true,
          actualAuto: this.ptz.hwAutoTrack,
          actualSmart: this.ptz.hwSmartTrackPeople,
        });
      });
    }
    return this.getState();
  }

  _stepAutoFollow(immediate = false) {
    if (!this.follow || this.follow.status === 'npu-handoff') return;
    if (this.follow.generation !== this.followGeneration) return;
    if (this.ptz.busy) return;
    const now = Date.now();
    const cooldownMs = this._followCooldownMs();
    if (!immediate && now - this.follow.lastMoveAt < cooldownMs) return;

    const target = this.objects.get(this.follow.id);
    if (!target) return;

    const [bx, by, bw, bh] = target.box;
    const cx = bx + bw / 2;
    const cy = by + bh * 0.4;
    const dx = cx - 0.5;
    const dy = cy - 0.5;

    const panDeadzone = 0.085;
    const tiltDeadzone = 0.11;
    let xDeg = 0;
    let yDeg = 0;

    if (Math.abs(dx) > panDeadzone) {
      xDeg = Math.round(clamp(dx * C210_FOV_H_DEG * 0.72, -45, 45));
      if (Math.abs(xDeg) < 3) xDeg = dx > 0 ? 3 : -3;
    }
    if (Math.abs(dy) > tiltDeadzone) {
      yDeg = Math.round(clamp(-dy * C210_FOV_V_DEG * 0.72, -28, 28));
      if (Math.abs(yDeg) < 3) yDeg = dy < 0 ? 3 : -3;
    }

    if (xDeg === 0 && yDeg === 0) return;

    this.follow.lastMoveAt = now;
    const stepGen = this.followGeneration;
    this.ptz
      .move({ xDeg, yDeg, isCancelled: () => stepGen !== this.followGeneration || !this.follow })
      .then(() => this.broadcast())
      .catch(() => {});
  }

  getState() {
    const objects = [];
    for (const obj of this.objects.values()) {
      objects.push({
        id: obj.id,
        label: obj.label,
        sub_label: obj.sub_label,
        score: Math.round((obj.score || 0) * 100),
        zones: obj.zones || [],
        box: obj.box.map((n) => Math.round(n * 10000) / 10000),
      });
    }
    const audioAlerts = [...this.audioEvents.keys()];
    const ptzTel = this._getPtzTelemetry();
    return {
      camera: FRIGATE_CAMERA,
      objects,
      audioAlerts,
      zones: BACK_DECK_ZONES,
      follow: this.follow
        ? {
            id: this.follow.id,
            label: this.follow.label,
            sub_label: this.follow.sub_label,
            status: this.follow.status,
            startedAt: this.follow.startedAt,
            lastSeenAt: this.follow.lastSeenAt,
          }
        : null,
      hwAutoTrack: this.ptz.hwAutoTrack,
      hwSmartTrackPeople: this.ptz.hwSmartTrackPeople,
      hwRestorePending: Boolean(this.pendingHwRestore),
      lastHwRestoreError: this.lastHwRestoreError,
      cameraControls: { ...this.cameraControls },
      ptzBusy: this.ptz.busy,
      ptzTransport: ptzTel.ptzTransport,
      lastPtzRttMs: ptzTel.lastPtzRttMs,
      ptzCircuitOpen: ptzTel.ptzCircuitOpen,
      stopSupported: ptzTel.stopSupported,
      manualMoveSupported: ptzTel.manualMoveSupported,
      continuousAvailable: ptzTel.continuousAvailable,
      position: ptzTel.position,
      presets: ptzTel.presets,
    };
  }

  _sendSnapshot(res) {
    try {
      res.write(`data: ${JSON.stringify(this.getState())}\n\n`);
    } catch {
      this.clients.delete(res);
    }
  }

  broadcast(force = false) {
    if (!this._hasListeners()) return;
    const now = Date.now();
    if (!force && now - this.lastBroadcast < 80) return;
    this.lastBroadcast = now;
    const state = this.getState();
    const payload = `data: ${JSON.stringify(state)}\n\n`;
    for (const res of this.clients) {
      try { res.write(payload); } catch { this.clients.delete(res); }
    }
    for (const fn of this.wsListeners) {
      try { fn(state); } catch { this.wsListeners.delete(fn); }
    }
  }
}
