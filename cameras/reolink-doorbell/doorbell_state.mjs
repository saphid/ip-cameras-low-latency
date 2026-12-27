/**
 * Front Door Live State Hub (Frigate Detections/Zones/Faces/Sounds + Home Assistant Doorbell Status & Safe Controls)
 *
 * Strict idle & security hygiene:
 * - Default idleShutdownMs=0: deactivates immediately when the last viewer disconnects or hides.
 * - Generation-guarded activation/revocation with AbortController so an in-flight HA login or poll
 *   cannot survive deactivation or retain an unrevoked refresh token.
 * - Standalone HTTP controls have bounded queue lifetimes and always release/revoke their HA session
 *   in `finally` when no viewer or command owns it.
 * - Distinguishes invalid-grant refresh errors (400/401) from transient errors (5xx/timeout) and
 *   tracks unconfirmed refresh-token revocations without logging tokens.
 * - Strictly allowlisted safe controls with live read-back verification and explicit `confirm: true`
 *   gates for `privacy_mode` and `play_quick_reply`. Siren and chime ringing are intentionally omitted.
 */

const HA_URL = (process.env.HA_URL || '').trim();
const HA_TOKEN = (process.env.HA_TOKEN || '').trim();
const HA_CLIENT_ID = 'http://127.0.0.1/';
const HA_USER_LABEL = (process.env.HA_USER_LABEL || 'Owner').trim();
const FRIGATE_HTTP = process.env.FRIGATE_HTTP || process.env.FRIGATE_URL || 'http://127.0.0.1:5000';
const FRIGATE_WS = process.env.FRIGATE_WS || 'ws://127.0.0.1:5000/ws';
const FRIGATE_CAMERA = process.env.FRIGATE_CAMERA || 'front_door';
const DETECT_W = 1280;
const DETECT_H = 960;

const DEFAULT_IDLE_SHUTDOWN_MS = 0;
const HA_POLL_ACTIVE_MS = 3000;
const FRIGATE_REST_POLL_MS = 2500;
const BOX_STALE_MS = 4000;
const DEFAULT_CONTROL_TIMEOUT_MS = 8000;

function parseZonesEnv(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

const DEFAULT_ZONES = Object.freeze(parseZonesEnv(process.env.ZONES_JSON));

const ZONE_COLORS = {
  zone_1: '#38bdf8',
  zone_2: '#22c55e',
  zone_3: '#f59e0b',
};

/** Overlay colour for a Frigate zone: built-in id colours, then the colour ZONES_JSON gives the same id. */
export function zoneColor(id, zones = DEFAULT_ZONES) {
  if (ZONE_COLORS[id]) return ZONE_COLORS[id];
  const z = zones.find((zone) => zone && zone.id === id && typeof zone.color === 'string');
  return z && /^#[0-9a-fA-F]{3,8}$/.test(z.color) ? z.color : '#a78bfa';
}

const READ_ENTITIES = Object.freeze([
  'binary_sensor.reolink_video_doorbell_poe_visitor',
  'binary_sensor.reolink_video_doorbell_poe_person',
  'binary_sensor.reolink_video_doorbell_poe_motion',
  'binary_sensor.reolink_video_doorbell_poe_pet',
  'binary_sensor.reolink_video_doorbell_poe_vehicle',
  'sensor.reolink_video_doorbell_poe_day_night_state',
  'select.reolink_video_doorbell_poe_day_night_mode',
  'select.reolink_video_doorbell_poe_status_led',
  'select.reolink_video_doorbell_poe_play_quick_reply_message',
  'switch.reolink_video_doorbell_poe_infra_red_lights_in_night_mode',
  'switch.reolink_video_doorbell_poe_doorbell_button_sound',
  'switch.reolink_video_doorbell_poe_record_audio',
  'switch.reolink_video_doorbell_poe_privacy_mode',
  'switch.reolink_video_doorbell_poe_siren_on_event',
  'number.reolink_chime_volume',
  'number.reolink_chime_silent_time',
  'sensor.front_door_last_recognized_face',
  'sensor.front_door_sound_level',
  'binary_sensor.front_door_bark_sound',
  'binary_sensor.front_door_speech_sound',
  'binary_sensor.front_door_yell_sound',
  'binary_sensor.front_door_scream_sound',
  'binary_sensor.front_door_fire_alarm_sound',
]);

export const SAFE_CONTROLS = Object.freeze({
  day_night_mode: Object.freeze({
    entityId: 'select.reolink_video_doorbell_poe_day_night_mode',
    domain: 'select',
    allowedValues: Object.freeze(['auto', 'color', 'blackwhite']),
    requireConfirm: false,
  }),
  status_led: Object.freeze({
    entityId: 'select.reolink_video_doorbell_poe_status_led',
    domain: 'select',
    allowedValues: Object.freeze(['stayoff', 'auto', 'alwaysonatnight', 'alwayson']),
    requireConfirm: false,
  }),
  ir_lights: Object.freeze({
    entityId: 'switch.reolink_video_doorbell_poe_infra_red_lights_in_night_mode',
    domain: 'switch',
    requireConfirm: false,
  }),
  button_sound: Object.freeze({
    entityId: 'switch.reolink_video_doorbell_poe_doorbell_button_sound',
    domain: 'switch',
    requireConfirm: false,
  }),
  record_audio: Object.freeze({
    entityId: 'switch.reolink_video_doorbell_poe_record_audio',
    domain: 'switch',
    requireConfirm: false,
  }),
  privacy_mode: Object.freeze({
    entityId: 'switch.reolink_video_doorbell_poe_privacy_mode',
    domain: 'switch',
    requireConfirm: true,
  }),
  play_quick_reply: Object.freeze({
    entityId: 'select.reolink_video_doorbell_poe_play_quick_reply_message',
    domain: 'select',
    allowedValues: null,
    requireConfirm: true,
    isTrigger: true,
  }),
});

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function combineSignal(externalSignal, timeoutMs) {
  const tSig = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return tSig;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([externalSignal, tSig]);
  }
  return externalSignal;
}

export function normalizeBox(box) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const [a, b, c, d] = box.map(Number);
  if ([a, b, c, d].some((n) => !Number.isFinite(n))) return null;
  if (a >= 0 && a <= 1 && b >= 0 && b <= 1 && c >= 0 && c <= 1 && d >= 0 && d <= 1) {
    if (c <= 0 || d <= 0) return null;
    return [clamp(a, 0, 1), clamp(b, 0, 1), clamp(c, 0, 1 - a), clamp(d, 0, 1 - b)];
  }
  const x1 = clamp(a / DETECT_W, 0, 1);
  const y1 = clamp(b / DETECT_H, 0, 1);
  const x2 = clamp(c / DETECT_W, 0, 1);
  const y2 = clamp(d / DETECT_H, 0, 1);
  const w = x2 - x1;
  const h = y2 - y1;
  if (w <= 0 || h <= 0) return null;
  return [x1, y1, w, h];
}

export function parseZoneCoords(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const pts = [];
    for (const item of raw) {
      if (Array.isArray(item) && item.length === 2) {
        const x = Number(item[0]);
        const y = Number(item[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) pts.push([clamp(x, 0, 1), clamp(y, 0, 1)]);
      }
    }
    return pts.length >= 3 ? pts : null;
  }
  if (typeof raw === 'string') {
    const nums = raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
    if (nums.length < 6 || nums.length % 2 !== 0) return null;
    const pts = [];
    for (let i = 0; i < nums.length; i += 2) {
      pts.push([clamp(nums[i], 0, 1), clamp(nums[i + 1], 0, 1)]);
    }
    return pts;
  }
  return null;
}

export class HomeAssistantClient {
  constructor({ haUrl = HA_URL, disabled = process.env.HA_DISABLED === '1' } = {}) {
    this.haUrl = haUrl;
    this.disabled = disabled;
    this.accessToken = null;
    this.refreshToken = null;
    this.expiresAt = 0;
    this.sessionGen = 0;
    this.authPromise = null;
    this.authGen = 0;
    this.authAbort = null;
    this.inFlightAuths = new Set();
    this.inFlightRevokes = new Map();
    this.pendingRevokes = new Set();
    this.lastRevokeError = null;
    this.queue = Promise.resolve();
  }

  async _revokeSingleToken(rt) {
    if (!rt) return true;
    this.pendingRevokes.add(rt);
    if (this.inFlightRevokes.has(rt)) {
      return this.inFlightRevokes.get(rt);
    }
    const p = (async () => {
      try {
        const res = await fetch(`${this.haUrl}/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ action: 'revoke', token: rt }),
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok || res.status === 400 || res.status === 401) {
          this.pendingRevokes.delete(rt);
          if (this.pendingRevokes.size === 0) this.lastRevokeError = null;
          return true;
        }
        this.lastRevokeError = `HA revoke HTTP ${res.status}`;
        console.warn(`[ha] refresh token revocation failed (HTTP ${res.status}); retained for retry`);
        return false;
      } catch (err) {
        this.lastRevokeError = `HA revoke error: ${err?.name || 'Error'}`;
        console.warn(`[ha] refresh token revocation failed (${err?.name || 'Error'}); retained for retry`);
        return false;
      } finally {
        this.inFlightRevokes.delete(rt);
      }
    })();
    this.inFlightRevokes.set(rt, p);
    return p;
  }

  async _flushPendingRevokes({ retries = 0, retryDelayMs = 200 } = {}) {
    for (let attempt = 0; attempt <= retries && this.pendingRevokes.size > 0; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
      const list = [...this.pendingRevokes];
      await Promise.allSettled(list.map((rt) => this._revokeSingleToken(rt)));
    }
  }

  async _mintSession(myGen, signal) {
    const f1 = await fetch(`${this.haUrl}/auth/login_flow`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: HA_CLIENT_ID,
        handler: ['trusted_networks', null],
        redirect_uri: HA_CLIENT_ID,
      }),
      signal: combineSignal(signal, 5000),
    });
    if (!f1.ok) throw new Error(`HA login_flow failed (${f1.status})`);
    const flow = await f1.json();
    if (myGen !== this.sessionGen) throw new Error('HA session cancelled');

    let userId = null;
    for (const field of flow.data_schema || []) {
      if (field.name === 'user') {
        for (const [val, lbl] of field.options || []) {
          if (lbl === HA_USER_LABEL) { userId = val; break; }
        }
      }
    }
    if (!userId) throw new Error('HA trusted_networks user not found');

    const f2 = await fetch(`${this.haUrl}/auth/login_flow/${flow.flow_id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user: userId, client_id: HA_CLIENT_ID }),
      signal: combineSignal(signal, 5000),
    });
    if (!f2.ok) throw new Error(`HA login_flow step2 failed (${f2.status})`);
    const entry = await f2.json();
    if (myGen !== this.sessionGen) throw new Error('HA session cancelled');

    let code = entry.result;
    if (typeof code === 'string' && code.includes('code=')) {
      code = new URL(code).searchParams.get('code');
    }

    // Do NOT abort the token exchange request once dispatched so we always receive and revoke
    // any refresh_token minted during a concurrent deactivation.
    const f3 = await fetch(`${this.haUrl}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: HA_CLIENT_ID,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!f3.ok) throw new Error(`HA token exchange failed (${f3.status})`);
    const grant = await f3.json();

    // Critical race guard: if revoke() invalidated this generation while minting,
    // immediately revoke the newly issued refresh token and never retain it.
    if (myGen !== this.sessionGen) {
      if (grant?.refresh_token) {
        await this._revokeSingleToken(grant.refresh_token);
      }
      throw new Error('HA session cancelled');
    }

    this.accessToken = grant.access_token;
    this.refreshToken = grant.refresh_token;
    this.expiresAt = Date.now() + ((grant.expires_in || 1800) - 90) * 1000;
  }

  async _refreshAccessToken(myGen, signal) {
    if (!this.refreshToken) return this._mintSession(myGen, signal);
    const rt = this.refreshToken;
    const res = await fetch(`${this.haUrl}/auth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: rt,
        client_id: HA_CLIENT_ID,
      }),
      signal: combineSignal(signal, 5000),
    });
    if (myGen !== this.sessionGen) throw new Error('HA session cancelled');
    if (res.status === 400 || res.status === 401) {
      // Invalid/expired grant: safe to drop and mint a fresh session
      if (this.refreshToken === rt) {
        this.accessToken = null;
        this.refreshToken = null;
        this.expiresAt = 0;
      }
      return this._mintSession(myGen, signal);
    }
    if (!res.ok) {
      // Transient server error: preserve refreshToken so we do not leak sessions
      throw new Error(`HA token refresh transient error (${res.status})`);
    }
    const grant = await res.json();
    if (myGen !== this.sessionGen) throw new Error('HA session cancelled');
    this.accessToken = grant.access_token;
    this.expiresAt = Date.now() + ((grant.expires_in || 1800) - 90) * 1000;
  }

  async _getToken(signal = null) {
    if (signal?.aborted) throw new Error('HA request aborted');
    if (HA_TOKEN) return HA_TOKEN;
    if (!this.haUrl) throw new Error('HA_URL not configured');
    if (this.accessToken && Date.now() < this.expiresAt) {
      return this.accessToken;
    }
    const myGen = this.sessionGen;
    if (!this.authPromise || this.authGen !== myGen) {
      const ac = new AbortController();
      this.authAbort = ac;
      this.authGen = myGen;
      const p = (this.refreshToken ? this._refreshAccessToken(myGen, ac.signal) : this._mintSession(myGen, ac.signal))
        .finally(() => {
          this.inFlightAuths.delete(p);
          if (this.authPromise === p) {
            this.authPromise = null;
            this.authAbort = null;
          }
        });
      this.inFlightAuths.add(p);
      this.authPromise = p;
    }
    await this.authPromise;
    if (signal?.aborted || myGen !== this.sessionGen || !this.accessToken) {
      throw new Error('HA session cancelled');
    }
    return this.accessToken;
  }

  async revoke({ retryFailedRevokes = false } = {}) {
    this.sessionGen++;
    if (this.authAbort) {
      try { this.authAbort.abort(); } catch {}
    }
    const rt = this.refreshToken;
    this.accessToken = null;
    this.refreshToken = null;
    this.expiresAt = 0;
    if (rt) {
      this.pendingRevokes.add(rt);
    }
    // Drain ALL outstanding auth promises across all generations so no earlier token exchange
    // can complete unrevoked after a rapid reconnect or shutdown.
    while (this.inFlightAuths.size > 0) {
      await Promise.allSettled([...this.inFlightAuths]);
    }
    await this._flushPendingRevokes({ retries: retryFailedRevokes ? 2 : 0, retryDelayMs: 200 });
  }

  async request(reqPath, payload = null, { retry = true, signal = null, shouldCancel = null } = {}) {
    if (this.disabled) throw new Error('HA integration disabled');
    if (signal?.aborted) throw new Error('HA request aborted');
    if (shouldCancel?.()) {
      const err = new Error('Control expired or caller disconnected before dispatch');
      err.cancelled = true;
      throw err;
    }
    const myGen = this.sessionGen;
    const token = await this._getToken(signal);
    if (signal?.aborted || myGen !== this.sessionGen) {
      throw new Error('HA session cancelled');
    }
    if (shouldCancel?.()) {
      const err = new Error('Control expired or caller disconnected before dispatch');
      err.cancelled = true;
      throw err;
    }
    const res = await fetch(`${this.haUrl}${reqPath}`, {
      method: payload !== null ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload !== null ? { body: JSON.stringify(payload) } : {}),
      signal: combineSignal(signal, 5000),
    });
    if (res.status === 401 && retry && !signal?.aborted && myGen === this.sessionGen) {
      this.accessToken = null;
      return this.request(reqPath, payload, { retry: false, signal, shouldCancel });
    }
    if (!res.ok) {
      throw new Error(`HA ${reqPath} failed (${res.status})`);
    }
    return res.json();
  }

  enqueue(fn) {
    const run = this.queue.then(() => fn());
    this.queue = run.catch(() => {});
    return run;
  }
}

export class FrontDoorStateHub {
  constructor({
    haClient = null,
    frigateHttp = FRIGATE_HTTP,
    frigateWs = FRIGATE_WS,
    frigateCamera = FRIGATE_CAMERA,
    frigateDisabled = process.env.FRIGATE_TRACKER_DISABLED === '1',
    idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS,
  } = {}) {
    this.ha = haClient || new HomeAssistantClient();
    this.frigateHttp = frigateHttp;
    this.frigateWs = frigateWs;
    this.frigateCamera = frigateCamera;
    this.frigateDisabled = frigateDisabled;
    this.idleShutdownMs = Math.max(0, Number(idleShutdownMs) || 0);

    this.wsListeners = new Set();
    this.active = false;
    this.shuttingDown = false;
    this.activationGen = 0;
    this.activeAbort = null;
    this.inFlightControls = 0;

    this.idleTimer = null;
    this.frigateWsConn = null;
    this.frigateWsReconnectTimer = null;
    this.frigatePollTimer = null;
    this.haPollTimer = null;
    this.pruneTimer = null;

    this.objects = new Map();
    this.zones = DEFAULT_ZONES.map((z) => ({ ...z }));
    this.zonesLoaded = false;

    this.haConnected = false;
    this.haLastError = null;
    this.haLastSyncAt = 0;
    this.haSyncOwner = null;
    this.haSyncPending = false;
    this.haPollSeq = 0;
    this.haLastAppliedSeq = 0;
    this._controlIdleWaiters = [];
    this.doorbell = this._createEmptyDoorbellState();
  }

  _createEmptyDoorbellState() {
    return {
      visitor: false,
      person: false,
      motion: false,
      pet: false,
      vehicle: false,
      dayNightState: null,
      dayNightMode: null,
      statusLed: null,
      irLights: null,
      buttonSound: null,
      recordAudio: null,
      privacyMode: null,
      sirenOnEvent: null,
      chimeVolume: null,
      chimeSilentTime: null,
      lastRecognizedFace: null,
      soundLevelDb: null,
      activeSounds: [],
      quickReplyOptions: [],
    };
  }

  _invalidateHaDoorbellState() {
    this.doorbell = this._createEmptyDoorbellState();
  }

  _hasListeners() {
    return this.wsListeners.size > 0;
  }

  _activateIfNeeded() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.active) return;
    this.active = true;
    const myGen = ++this.activationGen;
    const ac = new AbortController();
    this.activeAbort = ac;

    if (!this.frigateDisabled) {
      this._connectFrigateWs(myGen);
      this._loadFrigateZones(myGen, ac.signal).catch(() => {});
      this._syncFrigateRest(myGen, ac.signal).catch(() => {});
      this.frigatePollTimer = setInterval(() => this._syncFrigateRest(myGen, ac.signal).catch(() => {}), FRIGATE_REST_POLL_MS);
    }

    if (!this.ha.disabled) {
      this._syncHaState(myGen, ac.signal).catch(() => {});
      this.haPollTimer = setInterval(() => this._syncHaState(myGen, ac.signal).catch(() => {}), HA_POLL_ACTIVE_MS);
    }

    this.pruneTimer = setInterval(() => this._pruneStaleObjects(), 1000);
  }

  _scheduleIdleDeactivate() {
    if (this._hasListeners() || !this.active) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.idleShutdownMs <= 0) {
      this.deactivate().catch(() => {});
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this._hasListeners()) {
        this.deactivate().catch(() => {});
      }
    }, this.idleShutdownMs);
  }

  async deactivate() {
    this.active = false;
    this.activationGen++;
    if (this.activeAbort) {
      try { this.activeAbort.abort(); } catch {}
      this.activeAbort = null;
    }
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.frigateWsReconnectTimer) { clearTimeout(this.frigateWsReconnectTimer); this.frigateWsReconnectTimer = null; }
    if (this.frigatePollTimer) { clearInterval(this.frigatePollTimer); this.frigatePollTimer = null; }
    if (this.haPollTimer) { clearInterval(this.haPollTimer); this.haPollTimer = null; }
    if (this.pruneTimer) { clearInterval(this.pruneTimer); this.pruneTimer = null; }
    if (this.frigateWsConn) {
      const ws = this.frigateWsConn;
      this.frigateWsConn = null;
      try { ws.close(); } catch {}
    }
    this.objects.clear();
    this.haConnected = false;
    this.haSyncOwner = null;
    this.haSyncPending = false;
    this._invalidateHaDoorbellState();
    if (this.inFlightControls === 0) {
      await this.ha.revoke();
    }
  }

  async shutdown() {
    this.shuttingDown = true;
    await this.deactivate();
    if (this.inFlightControls > 0) {
      await new Promise((resolve) => this._controlIdleWaiters.push(resolve));
    }
    await this.ha.revoke({ retryFailedRevokes: true });
  }

  addWsListener(fn) {
    if (typeof fn !== 'function') throw new TypeError('listener must be a function');
    this.wsListeners.add(fn);
    this._activateIfNeeded();
    try { fn(this.getState()); } catch {}
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.wsListeners.delete(fn);
      if (!this._hasListeners()) this._scheduleIdleDeactivate();
    };
  }

  getState() {
    const objs = [];
    for (const o of this.objects.values()) {
      objs.push({
        id: o.id,
        label: o.label,
        sub_label: o.sub_label,
        score: Math.round((o.score || 0) * 100),
        box: o.box,
        zones: o.zones || [],
      });
    }
    return {
      camera: this.frigateCamera,
      objects: objs,
      zones: this.zones,
      haConnected: this.haConnected,
      haLastError: this.haLastError,
      doorbell: {
        ...this.doorbell,
        activeSounds: [...this.doorbell.activeSounds],
        quickReplyOptions: [...this.doorbell.quickReplyOptions],
      },
      active: this.active,
      listeners: this.wsListeners.size,
      ts: Date.now(),
    };
  }

  getRedactedStatus() {
    return {
      active: this.active,
      listeners: this.wsListeners.size,
      trackedObjects: this.objects.size,
      haConnected: this.haConnected,
      haLastError: this.haLastError,
      haPendingRevokes: this.ha.pendingRevokes.size,
      haLastRevokeError: this.ha.lastRevokeError,
      dayNightState: this.doorbell.dayNightState,
      visitor: this.doorbell.visitor,
    };
  }

  broadcast() {
    if (!this._hasListeners()) return;
    const state = this.getState();
    for (const fn of this.wsListeners) {
      try { fn(state); } catch {}
    }
  }

  _connectFrigateWs(myGen) {
    if (!this.active || myGen !== this.activationGen || this.frigateDisabled) return;
    try {
      const ws = new WebSocket(this.frigateWs);
      this.frigateWsConn = ws;
      ws.onmessage = (ev) => {
        if (this.frigateWsConn !== ws || myGen !== this.activationGen) return;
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
        if (this.frigateWsConn === ws) {
          this.frigateWsConn = null;
          if (this.active && myGen === this.activationGen) {
            this.frigateWsReconnectTimer = setTimeout(() => {
              this.frigateWsReconnectTimer = null;
              this._connectFrigateWs(myGen);
            }, 3000);
          }
        }
      };
      ws.onerror = () => {
        try { ws.close(); } catch {}
      };
    } catch {
      if (this.active && myGen === this.activationGen) {
        this.frigateWsReconnectTimer = setTimeout(() => {
          this.frigateWsReconnectTimer = null;
          this._connectFrigateWs(myGen);
        }, 3000);
      }
    }
  }

  _handleFrigateEvent(evData) {
    if (!evData || !this.active) return;
    const after = evData.after || evData.before;
    if (!after || after.camera !== this.frigateCamera) return;
    if (evData.type === 'end') {
      if (this.objects.delete(after.id)) this.broadcast();
      return;
    }
    const box = normalizeBox(after.box);
    if (!box) return;
    this.objects.set(after.id, {
      id: after.id,
      label: after.label || 'person',
      sub_label: Array.isArray(after.sub_label) ? after.sub_label[0] : (after.sub_label || null),
      score: typeof after.score === 'number' ? after.score : (after.top_score || 0),
      box,
      zones: Array.isArray(after.current_zones) ? after.current_zones : (Array.isArray(after.entered_zones) ? after.entered_zones : []),
      updatedAt: Date.now(),
    });
    this.broadcast();
  }

  _handleTrackedUpdate(upd) {
    if (!upd || !this.active || upd.camera !== this.frigateCamera || !upd.id) return;
    const existing = this.objects.get(upd.id);
    if (existing && upd.name) {
      existing.sub_label = upd.name;
      existing.updatedAt = Date.now();
      this.broadcast();
    }
  }

  async _loadFrigateZones(myGen, signal) {
    if (this.zonesLoaded || this.frigateDisabled || myGen !== this.activationGen) return;
    try {
      const r = await fetch(`${this.frigateHttp}/api/config`, { signal: combineSignal(signal, 3000) });
      if (!r.ok || myGen !== this.activationGen) return;
      const cfg = await r.json();
      if (myGen !== this.activationGen) return;
      const camZones = cfg?.cameras?.[this.frigateCamera]?.zones;
      if (!camZones || typeof camZones !== 'object') return;
      const parsed = [];
      for (const [id, z] of Object.entries(camZones)) {
        const pts = parseZoneCoords(z?.coordinates);
        if (pts) {
          parsed.push({
            id,
            name: z.friendly_name || id,
            color: zoneColor(id),
            points: pts,
          });
        }
      }
      if (parsed.length > 0 && myGen === this.activationGen) {
        this.zones = parsed;
        this.zonesLoaded = true;
        this.broadcast();
      }
    } catch {}
  }

  async _syncFrigateRest(myGen, signal) {
    if (!this.active || myGen !== this.activationGen || this.frigateDisabled) return;
    try {
      const r = await fetch(
        `${this.frigateHttp}/api/events?cameras=${encodeURIComponent(this.frigateCamera)}&in_progress=1&limit=12&include_thumbnails=0`,
        { signal: combineSignal(signal, 3000) }
      );
      if (!r.ok || !this.active || myGen !== this.activationGen) return;
      const list = await r.json();
      if (!this.active || myGen !== this.activationGen) return;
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
            box,
            zones: Array.isArray(ev.zones) ? ev.zones : [],
            updatedAt: now,
          });
          changed = true;
        }
      }
      for (const [id, obj] of this.objects.entries()) {
        if (!activeIds.has(id) && now - obj.updatedAt > 2500) {
          this.objects.delete(id);
          changed = true;
        }
      }
      if (changed) this.broadcast();
    } catch {}
  }

  _pruneStaleObjects() {
    if (!this.active) return;
    const now = Date.now();
    let changed = false;
    for (const [id, obj] of this.objects.entries()) {
      if (now - obj.updatedAt > BOX_STALE_MS) {
        this.objects.delete(id);
        changed = true;
      }
    }
    if (changed) this.broadcast();
  }

  _applyHaEntityMap(byId) {
    const asBool = (eid) => {
      const s = byId.get(eid)?.state;
      return s === 'on' ? true : s === 'off' ? false : null;
    };
    const asStr = (eid) => {
      const s = byId.get(eid)?.state;
      if (s === undefined || s === null || s === 'unavailable' || s === 'unknown' || s === 'None') return null;
      return String(s);
    };
    const asNum = (eid) => {
      const v = Number(byId.get(eid)?.state);
      return Number.isFinite(v) ? v : null;
    };

    const sounds = [];
    for (const [label, eid] of [
      ['bark', 'binary_sensor.front_door_bark_sound'],
      ['speech', 'binary_sensor.front_door_speech_sound'],
      ['yell', 'binary_sensor.front_door_yell_sound'],
      ['scream', 'binary_sensor.front_door_scream_sound'],
      ['fire_alarm', 'binary_sensor.front_door_fire_alarm_sound'],
    ]) {
      if (asBool(eid) === true) sounds.push(label);
    }

    const qrAttrs = byId.get('select.reolink_video_doorbell_poe_play_quick_reply_message')?.attributes;
    const quickReplyOptions = Array.isArray(qrAttrs?.options) ? qrAttrs.options.map(String) : this.doorbell.quickReplyOptions;

    const next = {
      visitor: asBool('binary_sensor.reolink_video_doorbell_poe_visitor') === true,
      person: asBool('binary_sensor.reolink_video_doorbell_poe_person') === true,
      motion: asBool('binary_sensor.reolink_video_doorbell_poe_motion') === true,
      pet: asBool('binary_sensor.reolink_video_doorbell_poe_pet') === true,
      vehicle: asBool('binary_sensor.reolink_video_doorbell_poe_vehicle') === true,
      dayNightState: asStr('sensor.reolink_video_doorbell_poe_day_night_state'),
      dayNightMode: asStr('select.reolink_video_doorbell_poe_day_night_mode'),
      statusLed: asStr('select.reolink_video_doorbell_poe_status_led'),
      irLights: asBool('switch.reolink_video_doorbell_poe_infra_red_lights_in_night_mode'),
      buttonSound: asBool('switch.reolink_video_doorbell_poe_doorbell_button_sound'),
      recordAudio: asBool('switch.reolink_video_doorbell_poe_record_audio'),
      privacyMode: asBool('switch.reolink_video_doorbell_poe_privacy_mode'),
      sirenOnEvent: asBool('switch.reolink_video_doorbell_poe_siren_on_event'),
      chimeVolume: asNum('number.reolink_chime_volume'),
      chimeSilentTime: asNum('number.reolink_chime_silent_time'),
      lastRecognizedFace: asStr('sensor.front_door_last_recognized_face'),
      soundLevelDb: asNum('sensor.front_door_sound_level'),
      activeSounds: sounds,
      quickReplyOptions,
    };

    const changed = JSON.stringify(next) !== JSON.stringify(this.doorbell);
    this.doorbell = next;
    return changed;
  }

  async _syncHaState(myGen = this.activationGen, signal = this.activeAbort?.signal || null) {
    if (!this.active || myGen !== this.activationGen || this.ha.disabled) return;
    if (this.haSyncOwner !== null) {
      this.haSyncPending = true;
      return;
    }
    const mySyncOwner = Symbol('haSync');
    this.haSyncOwner = mySyncOwner;
    try {
      do {
        this.haSyncPending = false;
        if (!this.active || myGen !== this.activationGen || signal?.aborted) break;
        const pollSeq = ++this.haPollSeq;
        try {
          await this.ha._getToken(signal);
          if (!this.active || myGen !== this.activationGen || signal?.aborted) break;

          const settled = await Promise.allSettled(
            READ_ENTITIES.map((eid) => this.ha.request(`/api/states/${encodeURIComponent(eid)}`, null, { signal }))
          );
          if (!this.active || myGen !== this.activationGen || signal?.aborted) break;
          if (pollSeq < this.haLastAppliedSeq) continue;

          const byId = new Map();
          let okCount = 0;
          for (let i = 0; i < READ_ENTITIES.length; i++) {
            if (settled[i].status === 'fulfilled' && settled[i].value?.entity_id) {
              byId.set(READ_ENTITIES[i], settled[i].value);
              okCount++;
            }
          }
          this.haLastAppliedSeq = pollSeq;
          if (okCount === 0) {
            this.haConnected = false;
            this.haLastError = 'HA unreachable';
            this._invalidateHaDoorbellState();
            this.broadcast();
            continue;
          }
          const prevConnected = this.haConnected;
          this.haConnected = true;
          this.haLastError = null;
          this.haLastSyncAt = Date.now();
          const changed = this._applyHaEntityMap(byId);
          if (changed || !prevConnected) {
            this.broadcast();
          }
        } catch (err) {
          if (!this.active || myGen !== this.activationGen || signal?.aborted) break;
          if (pollSeq >= this.haLastAppliedSeq) {
            this.haLastAppliedSeq = pollSeq;
            this.haConnected = false;
            this.haLastError = err?.message || 'HA sync failed';
            this._invalidateHaDoorbellState();
            this.broadcast();
          }
        }
      } while (this.haSyncPending && this.active && myGen === this.activationGen && this.haSyncOwner === mySyncOwner && !signal?.aborted);
    } finally {
      if (this.haSyncOwner === mySyncOwner) {
        this.haSyncOwner = null;
      }
    }
  }

  /**
   * Execute a strictly allowlisted safe doorbell control via HA REST with live read-back verification.
   * Checks cancellation/deadline immediately before every mutation fetch (including retries), and
   * revokes any standalone HA session in `finally` when no viewer or other control owns it.
   */
  async executeControl({
    control,
    value,
    confirm = false,
    isCancelled = null,
    timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
  } = {}) {
    const spec = SAFE_CONTROLS[control];
    if (!spec) {
      return { ok: false, status: 400, error: 'Control not allowed' };
    }
    if (spec.requireConfirm && confirm !== true) {
      return { ok: false, status: 400, error: `Control "${control}" requires explicit confirm: true` };
    }
    if (this.shuttingDown) {
      return { ok: false, status: 503, error: 'Server shutting down' };
    }
    if (this.ha.disabled) {
      return { ok: false, status: 503, error: 'Home Assistant integration disabled' };
    }

    const deadlineMs = Date.now() + Math.max(500, Number(timeoutMs) || DEFAULT_CONTROL_TIMEOUT_MS);
    const shouldCancel = () => this.shuttingDown || Date.now() > deadlineMs || Boolean(isCancelled?.());

    this.inFlightControls++;
    try {
      return await this.ha.enqueue(async () => {
        if (shouldCancel()) {
          return { ok: false, status: 499, cancelled: true, error: 'Control expired or caller disconnected before dispatch' };
        }

        try {
          if (spec.domain === 'switch') {
            if (typeof value !== 'boolean') {
              return { ok: false, status: 400, error: `Control "${control}" requires boolean value` };
            }
            const svc = value ? 'turn_on' : 'turn_off';
            await this.ha.request(`/api/services/switch/${svc}`, { entity_id: spec.entityId }, { shouldCancel });
            const readBack = await this.ha.request(`/api/states/${encodeURIComponent(spec.entityId)}`);
            const actual = readBack?.state === 'on' ? true : readBack?.state === 'off' ? false : null;
            if (actual !== value) {
              return { ok: false, status: 502, verified: false, error: `Read-back mismatch: expected ${value}, got ${readBack?.state}` };
            }
            if (this.active) {
              await this._syncHaState().catch(() => {});
            }
            return { ok: true, verified: true, control, value: actual, state: this.getState() };
          }

          if (spec.domain === 'select') {
            if (typeof value !== 'string' || !value.trim()) {
              return { ok: false, status: 400, error: `Control "${control}" requires string value` };
            }
            let allowed = spec.allowedValues;
            if (!allowed) {
              const cur = await this.ha.request(`/api/states/${encodeURIComponent(spec.entityId)}`, null, { shouldCancel });
              allowed = Array.isArray(cur?.attributes?.options) ? cur.attributes.options.map(String) : [];
            }
            if (!allowed.includes(value)) {
              return { ok: false, status: 400, error: `Invalid option for "${control}"` };
            }
            await this.ha.request(
              '/api/services/select/select_option',
              { entity_id: spec.entityId, option: value },
              { shouldCancel }
            );
            if (spec.isTrigger) {
              return { ok: true, verified: true, control, value, triggered: true };
            }
            const readBack = await this.ha.request(`/api/states/${encodeURIComponent(spec.entityId)}`);
            if (readBack?.state !== value) {
              return { ok: false, status: 502, verified: false, error: `Read-back mismatch: expected ${value}, got ${readBack?.state}` };
            }
            if (this.active) {
              await this._syncHaState().catch(() => {});
            }
            return { ok: true, verified: true, control, value: readBack.state, state: this.getState() };
          }
        } catch (err) {
          if (err?.cancelled) {
            return { ok: false, status: 499, cancelled: true, error: err.message };
          }
          throw err;
        }

        return { ok: false, status: 400, error: 'Unsupported control domain' };
      });
    } finally {
      this.inFlightControls = Math.max(0, this.inFlightControls - 1);
      if (this.inFlightControls === 0) {
        while (this._controlIdleWaiters.length > 0) {
          const resolve = this._controlIdleWaiters.shift();
          try { resolve(); } catch {}
        }
        if (!this.active && !this._hasListeners()) {
          await this.ha.revoke().catch(() => {});
        }
      }
    }
  }
}
