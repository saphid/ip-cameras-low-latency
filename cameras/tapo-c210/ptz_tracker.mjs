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

import { FastTargetAssociator } from './fast_detector.mjs';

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

function envNumber(name, fallback, lo, hi) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
}

/**
 * Browser-side visual follow: an open viewer runs a mean-shift tracker on the decoded live frames (seeded and
 * corrected by Frigate boxes) and reports the target box over its origin-checked control WebSocket. Software
 * follow steers from that box while it is fresh and confident, and otherwise falls back to the Frigate box.
 * VISUAL_FOLLOW=0 turns the whole path off (viewers then never load or run the tracker).
 */
export const VISUAL_FOLLOW_DEFAULTS = Object.freeze({
  enabled: process.env.VISUAL_FOLLOW !== '0',
  staleMs: envNumber('VISUAL_FOLLOW_STALE_MS', 700, 100, 5000), // visual sample older than this -> ignored
  minConfidence: envNumber('VISUAL_FOLLOW_MIN_CONF', 0.5, 0, 1),
  holdMs: envNumber('VISUAL_FOLLOW_HOLD_MS', 2000, 0, 10_000), // post-settle wait for a live viewer to re-lock
  // While the leader reports it is NOT tracking, the hold is this short, and only if it also reports a seed pending
  // (a Frigate box it can match in its frame history): long enough to seed right after the settle pause. With nothing
  // pending there is no hold, so Frigate steps at its normal cadence (as with no viewer).
  unseededHoldMs: envNumber('VISUAL_FOLLOW_UNSEEDED_HOLD_MS', 500, 0, 10_000),
  // With nothing pending and a fast Frigate pipeline (measured frame_time -> arrival lag at most this), hold just long
  // enough for the first box captured after the move to arrive and seed the viewer (capped at holdMs). With a slower
  // pipeline that wait costs more than it gains, so Frigate keeps its normal cadence.
  fastFrigateLagMs: envNumber('VISUAL_FOLLOW_FAST_FRIGATE_MS', 600, 0, 5000),
  // Minimum post-settle hold for a live viewer that is not tracking: video latency + a few still frames, so each move
  // leaves the viewer settled frames to seed on (direct-ONVIF Frigate re-steps would otherwise come every 400 ms and
  // the image would never stop moving). Not applied without a live viewer.
  settleViewMs: envNumber('VISUAL_FOLLOW_SETTLE_VIEW_MS', 400, 0, 2000),
  // Viewer presentation time minus Frigate frame_time for the same frame (calibration; sent to viewers). Viewers
  // report each aligned seed's residual as seedOffsetMs (within +/-250 ms): add a steady non-zero residual to this.
  frigateToViewMs: envNumber('VISUAL_FOLLOW_FRIGATE_TO_VIEW_MS', 0, -1500, 1500),
  leadS: envNumber('VISUAL_FOLLOW_LEAD_S', 0.35, 0, 2), // velocity lead (seconds of predicted motion)
  maxLead: 0.1, // cap on the velocity lead (fraction of the frame)
  gain: 0.85, // fresh boxes: same centering gain as aimAtPoint (Frigate path keeps its own 0.72)
  settleBaseMs: 400, // estimated RelativeMove settle time: base + per-degree
  settlePerDegMs: 15,
  settleMaxMs: 1400,
  frigateFrameLagMs: 300, // Frigate frame_time is stamped after RTSP/decoder latency; treat it as this much later
  visualOnlyMs: 6000, // stop steering from the tracker alone once Frigate has not seen the target for this long
});

/**
 * Server-side fast person detector (fast_detector.mjs + fast_detector/detector.py): while a software follow runs it
 * reports every person in the camera's low-resolution stream ~12 times a second, about 50 ms after each frame reaches
 * this server. Fresh boxes of the followed person steer in preference to the viewer's visual box and to Frigate.
 * FAST_DETECTOR=1 turns it on; with the detector down or its boxes stale, steering falls back to visual, then Frigate.
 */
export const FAST_FOLLOW_DEFAULTS = Object.freeze({
  enabled: process.env.FAST_DETECTOR === '1',
  staleMs: envNumber('FAST_DETECTOR_STALE_MS', 250, 50, 2000), // capture -> now; older boxes never steer
  // Follow start with the detector ready: skip the immediate (lagged) Frigate step and wait this long for a fast box
  firstWaitMs: envNumber('FAST_DETECTOR_FIRST_WAIT_MS', 300, 0, 2000),
  // After a move, wait this long past the settle estimate for the first fast box before visual/Frigate may step
  holdMs: envNumber('FAST_DETECTOR_HOLD_MS', 350, 0, 2000),
  upMs: 700, // a detector result this recent means the detector is up
  onlyMs: envNumber('FAST_DETECTOR_ONLY_MS', 10_000, 1000, 60_000), // stop fast-only steering once Frigate lost the target this long
  clickSeedLagMs: 250, // a click on the live view describes a frame about this old
  statsLogMs: 10_000,
});

/** Estimated time for a RelativeMove of (xDeg, yDeg) to finish and the image to stop shifting. */
export function estimateSettleMs(xDeg, yDeg, opts = VISUAL_FOLLOW_DEFAULTS) {
  const deg = Math.max(Math.abs(Number(xDeg) || 0), Math.abs(Number(yDeg) || 0));
  return Math.round(Math.min(opts.settleMaxMs, opts.settleBaseMs + deg * opts.settlePerDegMs));
}

/** Validate a viewer-reported visual sample. Returns a clean object or null. */
export function parseVisualSample(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const targetId = typeof msg.targetId === 'string' || typeof msg.targetId === 'number' ? String(msg.targetId) : '';
  if (!targetId || targetId.length > 128) return null;
  if (!Array.isArray(msg.box) || msg.box.length !== 4) return null;
  const box = msg.box.map(Number);
  if (box.some((n) => !Number.isFinite(n))) return null;
  const [x, y, w, h] = box;
  if (w <= 0.005 || h <= 0.005 || w > 1 || h > 1) return null;
  if (x < -0.5 || y < -0.5 || x + w > 1.5 || y + h > 1.5) return null;
  const confidence = Number(msg.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
  const motionSeq = Number(msg.motionSeq);
  if (!Number.isInteger(motionSeq) || motionSeq < 0) return null;
  const ageRaw = Number(msg.ageMs);
  const ageMs = Number.isFinite(ageRaw) ? clamp(ageRaw, 0, 10_000) : 0;
  const vxRaw = Number(msg.vx);
  const vyRaw = Number(msg.vy);
  const vx = Number.isFinite(vxRaw) ? clamp(vxRaw, -2, 2) : 0;
  const vy = Number.isFinite(vyRaw) ? clamp(vyRaw, -2, 2) : 0;
  return { targetId, box, confidence, motionSeq, ageMs, vx, vy };
}

const SEED_FAIL_RE = /^[a-z][a-z-]{0,23}$/;

/** Optional tracker diagnostics a viewer attaches to its box:null heartbeat. */
export function parseViewerReport(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.seeded !== 'boolean') return null;
  const tries = Number(msg.seedTries);
  const ok = Number(msg.seedOk);
  const off = Number(msg.seedOffsetMs);
  return {
    seeded: msg.seeded,
    seedPending: msg.seedPending === true,
    seedTries: Number.isInteger(tries) && tries >= 0 ? Math.min(tries, 1e6) : null,
    seedOk: Number.isInteger(ok) && ok >= 0 ? Math.min(ok, 1e6) : null,
    seedFail: typeof msg.seedFail === 'string' && SEED_FAIL_RE.test(msg.seedFail) ? msg.seedFail : null,
    seedOffsetMs: Number.isInteger(off) && Math.abs(off) <= 5000 ? off : null,
  };
}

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
  constructor(ptz, {
    frigateDisabled = FRIGATE_TRACKER_DISABLED,
    visualFollow = {},
    fastDetector = null,
    fastFollow = {},
    now = null,
    log = null,
    setTimer = null,
  } = {}) {
    this.ptz = ptz;
    this.frigateDisabled = Boolean(frigateDisabled);
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._log = typeof log === 'function' ? log : (line) => console.log(line);
    this._setTimer = typeof setTimer === 'function' ? setTimer : (fn, ms) => setTimeout(fn, ms).unref?.();
    const vopts = { ...VISUAL_FOLLOW_DEFAULTS, ...(visualFollow && typeof visualFollow === 'object' ? visualFollow : {}) };
    this.visualOpts = Object.freeze(vopts);
    this.visual = {
      enabled: Boolean(vopts.enabled),
      motionSeq: 0, // bumped on every follow-driven move; viewers compensate and echo it back
      motionAt: 0,
      motionSettleMs: 0,
      motionXDeg: 0,
      motionYDeg: 0,
      motionSource: null, // 'visual' | 'frigate'
      motionReset: false, // last epoch was a failed/cancelled move: viewers must drop their shift and re-seed
      sample: null, // latest accepted viewer sample
      leaderKey: null, // control channel currently allowed to report
      leaderRxAt: 0,
      source: null, // last steering decision: 'visual' | 'frigate' | 'hold' | null
      accepted: 0,
      rejected: 0,
      heartbeats: 0,
      lastReject: null,
      visualSteps: 0,
      frigateSteps: 0,
      viewer: null, // leader's last report { seeded, seedTries, seedOk, seedFail, at } (heartbeats and samples)
      frigateLagMs: null, // EMA of (arrival - frame_time) for Frigate WS boxes, i.e. how stale a fresh box already is
      firstSampleLogged: false, // one journal line per follow when the first visual sample is accepted
    };
    const fopts = { ...FAST_FOLLOW_DEFAULTS, ...(fastFollow && typeof fastFollow === 'object' ? fastFollow : {}) };
    this.fastOpts = Object.freeze(fopts);
    this.fastDetector = fopts.enabled && fastDetector ? fastDetector : null;
    this.fastAssoc = new FastTargetAssociator();
    this.fast = {
      enabled: Boolean(this.fastDetector),
      sample: null, // latest box of the followed person from a settled frame
      results: 0,
      lastResultAt: 0,
      rejected: 0,
      lastReject: null,
      lastReason: null, // association outcome of the latest frame (null = matched)
      reasonLogAt: 0,
      steps: 0,
      latencyMs: null, // EMA of (result received - frame arrival)
      lat: [], // recent latencies for p50/p90
      waitUntil: 0, // follow start: hold the first step for a fast box until then
      followStartAt: 0,
      firstBoxMs: null,
      firstStepMs: null,
      statsLogAt: 0,
      reconciled: { seeded: 0, confirmed: 0, corrected: 0, conflict: 0 },
    };
    if (this.fastDetector) this.fastDetector.onResult = (res, at) => this.ingestFastResult(res, at);
    this.clients = new Set();
    this.wsListeners = new Set();
    // Moves this tracker did not command (manual, aim, preset, absolute) change the pose under the viewers' frames
    if (ptz && typeof ptz === 'object' && 'onMotion' in ptz) ptz.onMotion = (m) => this._noteCameraMotion(m);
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
        positionAt: null,
        positionAgeMs: null,
        positionStale: true,
        presets: [],
      };
    }
    if (typeof p._connected === 'boolean') {
      const posTel = typeof p.positionTelemetry === 'function'
        ? p.positionTelemetry()
        : { position: p._lastPosition || null, positionAt: null, positionAgeMs: null, positionStale: true };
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
        position: posTel.position,
        positionAt: posTel.positionAt,
        positionAgeMs: posTel.positionAgeMs,
        positionStale: posTel.positionStale,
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
      positionAt: null,
      positionAgeMs: null,
      positionStale: true,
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
    this.fastDetector?.stop?.();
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
      frameAt: Number.isFinite(after.frame_time) ? Math.round(after.frame_time * 1000) : null,
      updatedAt: Date.now(),
    });
    this._noteFrigateLag(this.objects.get(after.id).frameAt, Date.now());
    if (this.follow && this.follow.id === after.id) this._fastReconcile(this.objects.get(after.id));
    this._stepAutoFollow();
    this.broadcast();
  }

  /** Track how late Frigate boxes arrive relative to their frame_time (both wall-clock ms on this host). */
  _noteFrigateLag(frameAt, arrivedAt) {
    if (!Number.isFinite(frameAt)) return;
    const lag = arrivedAt - frameAt;
    if (lag < 0 || lag > 10_000) return;
    const v = this.visual;
    v.frigateLagMs = v.frigateLagMs === null ? lag : Math.round(0.8 * v.frigateLagMs + 0.2 * lag);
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
        `${FRIGATE_HTTP}/api/events?cameras=${FRIGATE_CAMERA}&in_progress=1&limit=12&include_thumbnails=0`,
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
            // REST carries no frame time: keep the WS-reported one only while the box is unchanged
            frameAt: prev && prev.box.every((n, i) => n === box[i]) ? (prev.frameAt ?? null) : null,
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

    this._updateFastArming();
    this._logFastStats(now);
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
      this._fastEndFollow();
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
        this._fastEndFollow();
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
        lastSeenAt: this._now(),
        startedAt: this._now(),
        status: 'locked',
        lastMoveAt: 0,
        pausedHwTrack: Boolean(needPauseHw || prevFollow?.pausedHwTrack),
        handoffEnabledHw: false,
        priorHwSwitches,
        generation,
      };
      this._fastBeginFollow(target, x, y);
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
    // Follow ended: re-measure where it left the camera (read-only GetStatus, coalesced and rate-limited)
    if (prev) this.ptz?.schedulePositionRefresh?.();
    this.visual.sample = null;
    this.visual.firstSampleLogged = false;
    this.visual.viewer = null;
    this._fastEndFollow();
    if (this.visual.source !== null) {
      if (this.visual.enabled) this._log('[visual-follow] follow stopped');
      this.visual.source = null;
    }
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

  /**
   * Accept a visual target box reported by a viewer's control channel (already origin-checked at WS upgrade).
   * Single leader: only one channel may report at a time; another takes over once the leader has been silent for
   * staleMs or disconnects. Returns { accepted, reason }.
   */
  ingestVisualBox(sourceKey, msg) {
    const v = this.visual;
    const now = this._now();
    const reject = (reason) => {
      v.rejected++;
      v.lastReject = reason;
      return { accepted: false, reason };
    };
    if (!v.enabled) return reject('disabled');
    if (sourceKey === undefined || sourceKey === null) return reject('no-source');
    if (!this.follow || this.follow.status === 'npu-handoff') return reject('no-software-follow');
    // box:null = liveness heartbeat from a viewer whose tracker is paused (motor settling) or not yet seeded
    const heartbeat = Boolean(msg && typeof msg === 'object' && msg.box === null);
    const s = heartbeat ? null : parseVisualSample(msg);
    if (!heartbeat && !s) return reject('invalid');
    if (v.leaderKey !== null && v.leaderKey !== sourceKey && now - v.leaderRxAt <= this.visualOpts.staleMs) {
      return reject('not-leader');
    }
    if (v.leaderKey !== sourceKey) {
      this._log(`[visual-follow] leader -> viewer#${String(sourceKey)}`);
      v.viewer = null; // the previous leader's tracking report does not describe this viewer
    }
    v.leaderKey = sourceKey;
    v.leaderRxAt = now;
    if (heartbeat) {
      v.heartbeats++;
      const rep = String(msg.targetId ?? '') === String(this.follow.id) ? parseViewerReport(msg) : null;
      if (rep) this._noteViewer(sourceKey, rep, now);
      // Re-evaluate at heartbeat rate (250 ms) so a short post-move hold ends on time, not at the next 500 ms tick.
      // Rate limits (cooldown, busy, hold) still apply inside _stepAutoFollow.
      if (rep) this._stepAutoFollow();
      return { accepted: false, reason: 'heartbeat' };
    }
    if (s.targetId !== String(this.follow.id)) return reject('target-mismatch');
    if (s.motionSeq !== v.motionSeq) return reject('motion-epoch');
    // The frame itself (not just its arrival) must postdate the settled move
    if (now - s.ageMs < v.motionAt + v.motionSettleMs || this.ptz.busy) return reject('settling');
    v.sample = {
      ...s,
      sourceKey,
      generation: this.follow.generation,
      receivedAt: now,
      frameAt: now - s.ageMs,
    };
    v.accepted++;
    // Pages that send tracking reports also attach them to samples; the server's own threshold decides "tracking".
    // Samples from older pages (no report) leave v.viewer alone, so they keep the full f92ea37 hold.
    const rep = parseViewerReport(msg);
    if (rep) this._noteViewer(sourceKey, { ...rep, seeded: s.confidence >= this.visualOpts.minConfidence, seedPending: false }, now);
    if (!v.firstSampleLogged) {
      v.firstSampleLogged = true;
      this._log(`[visual-follow] first visual sample viewer#${String(sourceKey)} conf=${s.confidence.toFixed(2)}` +
        ` frameAgeMs=${Math.round(s.ageMs)} sinceFollowStartMs=${Math.max(0, now - (this.follow.startedAt || now))}` +
        `${rep?.seedOffsetMs !== null && rep?.seedOffsetMs !== undefined ? ` seedOffsetMs=${rep.seedOffsetMs}` : ''}`);
    }
    if (s.confidence >= this.visualOpts.minConfidence) this._stepAutoFollow();
    return { accepted: true, reason: null };
  }

  /** Record the leader's tracking report; journal lock gained/lost transitions (at most one line per second). */
  _noteViewer(sourceKey, rep, now) {
    const v = this.visual;
    if (v.viewer?.seeded !== rep.seeded && (rep.seeded || v.viewer) && now - (v.trackLogAt || 0) >= 1000) {
      v.trackLogAt = now;
      this._log(`[visual-follow] viewer#${String(sourceKey)} ${rep.seeded ? 'tracking' : 'not tracking'}` +
        ` seedTries=${rep.seedTries ?? '?'} seedOk=${rep.seedOk ?? '?'}${rep.seedFail ? ` lastFail=${rep.seedFail}` : ''}` +
        `${rep.seedOffsetMs !== null && rep.seedOffsetMs !== undefined ? ` seedOffsetMs=${rep.seedOffsetMs}` : ''}`);
    }
    v.viewer = {
      seeded: rep.seeded,
      seedPending: rep.seedPending,
      seedTries: rep.seedTries,
      seedOk: rep.seedOk,
      seedFail: rep.seedFail,
      seedOffsetMs: rep.seedOffsetMs ?? null,
      at: now,
    };
  }

  /** A control channel went away: drop its leadership (and its sample) so another viewer can take over at once. */
  releaseVisualSource(sourceKey) {
    const v = this.visual;
    if (v.leaderKey !== sourceKey) return;
    v.leaderKey = null;
    v.leaderRxAt = 0;
    v.viewer = null;
    if (v.sample?.sourceKey === sourceKey) v.sample = null;
    this._log(`[visual-follow] viewer#${String(sourceKey)} left; leader released`);
  }

  // ---------------------------------------------------------------- fast detector

  /** Keep the detector warm (stream + compiled model, no inference) while a follow could start, or one runs. */
  _updateFastArming() {
    const fd = this.fastDetector;
    if (!fd) return;
    const softwareFollow = Boolean(this.follow && this.follow.status !== 'npu-handoff');
    // A follow that ended on any path (target switch, failed HW switch, stale start) leaves no inference running
    if (!softwareFollow && fd.active) this._fastEndFollow();
    fd.setArmed(softwareFollow || (this._hasListeners() && this._frigatePeople() > 0));
  }

  _frigatePeople() {
    let n = 0;
    for (const o of this.objects.values()) if (o.label === 'person') n++;
    return n;
  }

  /** Software follow started: seed the associator from the click or Frigate box and start the detector. */
  _fastBeginFollow(target, x, y) {
    const f = this.fast;
    f.sample = null;
    f.waitUntil = 0;
    f.firstBoxMs = null;
    f.firstStepMs = null;
    f.lastReason = null;
    this.fastAssoc.reset();
    const fd = this.fastDetector;
    if (!fd) return;
    if (target.label !== 'person') {
      this._log(`[fast-detector] follow start: target is a ${target.label}; the person detector stays idle, Frigate steers`);
      return;
    }
    const now = this._now();
    f.followStartAt = now;
    f.statsLogAt = now;
    let box = target.box;
    let at = Number.isFinite(target.frameAt) ? target.frameAt : now - (this.visual.frigateLagMs ?? 1000);
    let seededBy = 'frigate';
    if (typeof x === 'number' && typeof y === 'number') {
      // A click on the live view says where the person is now (the Frigate box is about a second old)
      const [w, h] = [box[2], box[3]];
      box = [clamp(x - w / 2, 0, 1 - w), clamp(y - h * 0.4, 0, 1 - h), w, h];
      at = now - this.fastOpts.clickSeedLagMs;
      seededBy = 'click';
    }
    if (!this.fastAssoc.seed(box, at, { wide: true, startedAt: now })) {
      this._log(`[fast-detector] follow start: cannot seed from box ${JSON.stringify(box)}; Frigate steers`);
      return;
    }
    const ready = fd.isReady();
    fd.setActive(true, null); // full-frame passes until the target is tracked with confidence
    if (ready && this.fastOpts.firstWaitMs > 0) {
      f.waitUntil = now + this.fastOpts.firstWaitMs;
      const gen = this.followGeneration;
      this._setTimer(() => {
        if (gen === this.followGeneration && this.follow) this._stepAutoFollow();
      }, this.fastOpts.firstWaitMs + 10);
    }
    this._log(`[fast-detector] follow start seed=${seededBy} seedAgeMs=${Math.round(now - at)} ` +
      (ready ? `waiting up to ${this.fastOpts.firstWaitMs} ms for a fast box (no Frigate first step)`
        : `detector not ready (${fd.status().state}); Frigate steps first`));
  }

  _fastEndFollow() {
    const f = this.fast;
    f.sample = null;
    f.waitUntil = 0;
    this.fastAssoc.reset();
    this.fastDetector?.setActive(false);
  }

  /**
   * One detector result ({ frameAt, dets } with frameAt = when the frame reached this server). Frames captured
   * before the last move settled describe another pose and are dropped; the rest go through the associator.
   */
  ingestFastResult(res, receivedAt = this._now()) {
    const f = this.fast;
    if (!f.enabled || !res || !Number.isFinite(res.frameAt)) return;
    const now = this._now();
    f.results++;
    f.lastResultAt = now;
    const lat = Math.max(0, receivedAt - res.frameAt);
    f.latencyMs = f.latencyMs === null ? Math.round(lat) : Math.round(0.8 * f.latencyMs + 0.2 * lat);
    f.lat.push(lat);
    if (f.lat.length > 120) f.lat.shift();
    if (!this.follow || this.follow.status === 'npu-handoff') return;
    const v = this.visual;
    if (res.frameAt < v.motionAt + v.motionSettleMs || this.ptz.busy) {
      f.rejected++;
      f.lastReject = 'settling';
      return;
    }
    const full = !Array.isArray(res.passes) || res.passes.includes('full');
    const m = this.fastAssoc.update({ at: res.frameAt, dets: res.dets, full, peopleSeen: this._frigatePeople() });
    this.fastDetector?.setFocus(this.fastAssoc.focusBox(res.frameAt));
    if (m.reason !== f.lastReason && m.reason !== 'old' && now - f.reasonLogAt >= 1000) {
      f.reasonLogAt = now;
      this._log(`[fast-detector] target ${m.reason === null ? 'matched' : m.reason} people=${res.dets.length}` +
        ` matched=${this.fastAssoc.counts.matched} ambiguous=${this.fastAssoc.counts.ambiguous}`);
    }
    f.lastReason = m.reason;
    if (!m.det) {
      // Follow start: a detector frame without the target ends the wait at once (Frigate's step need not wait longer)
      if (now < f.waitUntil) {
        f.waitUntil = 0;
        this._stepAutoFollow();
      }
      return;
    }
    this._setFastSample(m.det.box, m.det.score, m.vx, m.vy, res.frameAt, now);
    this._stepAutoFollow();
  }

  _setFastSample(box, score, vx, vy, frameAt, now) {
    const f = this.fast;
    f.sample = {
      box, score, vx, vy, frameAt, receivedAt: now, motionSeq: this.visual.motionSeq, generation: this.follow.generation,
    };
    if (f.firstBoxMs === null) {
      f.firstBoxMs = Math.max(0, now - f.followStartAt);
      this._log(`[fast-detector] first box sinceFollowStartMs=${f.firstBoxMs} frameAgeMs=${Math.round(now - frameAt)}` +
        ` score=${score.toFixed(2)}`);
    }
  }

  /** Freshest fast box of the followed person, or null (stale, pre-move, other follow, or Frigate lost it too long). */
  _freshFastSample(now) {
    const f = this.fast;
    const s = f.sample;
    if (!f.enabled || !s || !this.follow) return null;
    const v = this.visual;
    if (s.generation !== this.follow.generation) return null;
    if (s.motionSeq !== v.motionSeq || s.frameAt < v.motionAt + v.motionSettleMs) return null;
    if (now - s.frameAt > this.fastOpts.staleMs) return null;
    if (now - this.follow.lastSeenAt > this.fastOpts.onlyMs) return null;
    return s;
  }

  /** A Frigate box of the followed object arrived: align it on the detector's recent frames (identity check). */
  _fastReconcile(obj) {
    const f = this.fast;
    if (!f.enabled || !obj || !this.follow || this.follow.status === 'npu-handoff' || !Number.isFinite(obj.frameAt)) return;
    const out = this.fastAssoc.reconcile(obj.box, obj.frameAt);
    if (out === 'none') return;
    f.reconciled[out] = (f.reconciled[out] || 0) + 1;
    if (out === 'confirmed') return;
    this._log(`[fast-detector] frigate box ${out} the fast track (frameAgeMs=${Math.round(this._now() - obj.frameAt)})`);
    if (out === 'conflict') return;
    if (out === 'dropped') {
      f.sample = null;
      return;
    }
    const cur = this.fastAssoc.current();
    const v = this.visual;
    if (cur && cur.at >= v.motionAt + v.motionSettleMs) {
      this._setFastSample(cur.box, cur.score, cur.vx, cur.vy, cur.at, this._now());
    } else {
      f.sample = null;
    }
  }

  /** Every follow move shifts the scene by the commanded angles: keep the track (and the detector crop) on it. */
  _fastNoteMove(xDeg, yDeg, source, now) {
    const f = this.fast;
    if (!f.enabled) return;
    f.waitUntil = 0;
    if (source === 'fast' && f.firstStepMs === null) f.firstStepMs = Math.max(0, now - f.followStartAt);
    // The settle (plus command round trip) is a pause in usable frames, not a gap in tracking
    this.fastAssoc.shift(-xDeg / C210_FOV_H_DEG, yDeg / C210_FOV_V_DEG, estimateSettleMs(xDeg, yDeg, this.visualOpts) + 200);
    const t = this.fastAssoc.track;
    if (t) this.fastDetector?.setFocus(this.fastAssoc.focusBox(t.lastMatchAt));
  }

  _fastLatencyQuantiles() {
    const s = [...this.fast.lat].sort((a, b) => a - b);
    if (s.length === 0) return { p50: null, p90: null };
    const q = (p) => Math.round(s[Math.floor(p * (s.length - 1))]);
    return { p50: q(0.5), p90: q(0.9) };
  }

  _logFastStats(now) {
    const f = this.fast;
    if (!f.enabled || !this.follow || this.follow.status === 'npu-handoff') return;
    if (now - f.statsLogAt < this.fastOpts.statsLogMs) return;
    f.statsLogAt = now;
    const st = this.fastDetector.status();
    const q = this._fastLatencyQuantiles();
    const c = this.fastAssoc.counts;
    this._log(`[fast-detector] stats state=${st.state} results=${f.results} latencyMs p50=${q.p50} p90=${q.p90}` +
      ` fps=${st.fps} inferMs=${st.inferMs} cpuPct=${st.cpuPct} fastSteps=${f.steps}` +
      ` matched=${c.matched} ambiguous=${c.ambiguous} none=${c.none} corrections=${c.corrections}`);
  }

  _fastState() {
    const f = this.fast;
    if (!f.enabled) return { enabled: false };
    const now = this._now();
    const s = f.sample;
    const q = this._fastLatencyQuantiles();
    return {
      enabled: true,
      ...this.fastDetector.status(),
      up: now - f.lastResultAt <= this.fastOpts.upMs,
      results: f.results,
      latencyMs: f.latencyMs,
      latencyP50Ms: q.p50,
      latencyP90Ms: q.p90,
      sampleAgeMs: s ? Math.max(0, Math.round(now - s.frameAt)) : null,
      score: s ? Math.round(s.score * 100) / 100 : null,
      fresh: Boolean(this._freshFastSample(now)),
      steps: f.steps,
      firstBoxMs: f.firstBoxMs,
      firstStepMs: f.firstStepMs,
      rejected: f.rejected,
      lastReject: f.lastReject,
      track: {
        seeded: this.fastAssoc.seeded,
        reason: f.lastReason,
        ...this.fastAssoc.counts,
      },
      reconciled: { ...f.reconciled },
    };
  }

  /** Freshest usable visual sample for the current follow, or null. */
  _freshVisualSample(now) {
    const v = this.visual;
    const s = v.sample;
    if (!v.enabled || !s || !this.follow) return null;
    if (s.generation !== this.follow.generation || s.targetId !== String(this.follow.id)) return null;
    if (s.motionSeq !== v.motionSeq || s.frameAt < v.motionAt + v.motionSettleMs) return null;
    if (now - s.frameAt > this.visualOpts.staleMs) return null;
    if (s.confidence < this.visualOpts.minConfidence) return null;
    if (now - this.follow.lastSeenAt > this.visualOpts.visualOnlyMs) return null; // bounded tracker-only steering
    return s;
  }

  /**
   * Pick what drives the next follow step: a fresh visual box; 'hold' while a live viewer's tracker re-locks right
   * after a follow move (pre-move Frigate boxes would re-step the same error); else the Frigate box exactly as before.
   */
  _selectFollowSource(now) {
    const fast = this._freshFastSample(now);
    if (fast) return { source: 'fast', sample: fast };
    if (this.fast.enabled) {
      // Follow start with the detector ready: no lagged Frigate first step while the first fast box is on its way
      if (now < this.fast.waitUntil) return { source: 'hold' };
      // After a move: the next fast box (from a settled frame) is due within holdMs of the settle estimate
      const v = this.visual;
      if (v.motionAt > 0 && this.fastAssoc.tracking && now - this.fast.lastResultAt <= this.fastOpts.upMs &&
          now < v.motionAt + v.motionSettleMs + this.fastOpts.holdMs) {
        return { source: 'hold' };
      }
    }
    const vis = this._freshVisualSample(now);
    if (vis) return { source: 'visual', sample: vis };
    const v = this.visual;
    const viewerAlive = v.enabled && v.leaderKey !== null && now - v.leaderRxAt <= this.visualOpts.staleMs;
    // Hold re-steps from pre-move boxes while the viewer (re)locks: the full holdMs while it is tracking (or has never
    // sent a report: older pages, as in f92ea37); if it is not tracking, only briefly - long enough to seed a pending box, or for
    // a fast Frigate's post-move box, and at least settleViewMs so it sees the settled image - then Frigate steps.
    if (viewerAlive && v.motionAt > 0) {
      const o = this.visualOpts;
      const r = v.viewer;
      let holdMs = o.holdMs;
      if (r && !r.seeded) {
        if (r.seedPending) holdMs = o.unseededHoldMs;
        else if (v.frigateLagMs !== null && v.frigateLagMs <= o.fastFrigateLagMs) {
          holdMs = o.frigateFrameLagMs + v.frigateLagMs + o.unseededHoldMs;
        } else holdMs = 0;
        holdMs = Math.min(o.holdMs, Math.max(holdMs, o.settleViewMs));
      }
      if (now < v.motionAt + v.motionSettleMs + holdMs) return { source: 'hold' };
    }
    const target = this.objects.get(this.follow.id);
    return target ? { source: 'frigate', target } : null;
  }

  /**
   * A motor command this tracker did not issue as a follow step: open a zero-shift reset epoch, so viewers drop their
   * frame history and lock (that pose change cannot be mapped) and no pre-move visual sample is used.
   */
  _noteCameraMotion({ settleMs = 0, follow = false } = {}) {
    const v = this.visual;
    if (follow || (!v.enabled && !this.fast.enabled)) return;
    this.fastAssoc.widen();
    this.fast.sample = null;
    v.motionSeq++;
    v.motionAt = this._now();
    v.motionSettleMs = Math.max(0, Number(settleMs) || 0);
    v.motionXDeg = 0;
    v.motionYDeg = 0;
    v.motionSource = 'external';
    v.motionReset = true;
    v.sample = null;
    this.broadcast(true);
  }

  _noteFollowSource(source) {
    const v = this.visual;
    if (v.source === source) return;
    const prev = v.source;
    v.source = source;
    if ((v.enabled || this.fast.enabled) && (prev !== null || source === 'visual' || source === 'fast')) {
      this._log(`[visual-follow] steering source ${prev ?? 'none'} -> ${source ?? 'none'}`);
    }
    this.broadcast(true);
  }

  /** Visual-path step: deadband on the raw error; velocity lead only sharpens a step that is already due. */
  _visualStepDegrees(sample) {
    const o = this.visualOpts;
    const [bx, by, bw, bh] = sample.box;
    const dx = bx + bw / 2 - 0.5;
    const dy = by + bh * 0.4 - 0.5;
    const leadX = clamp(sample.vx * o.leadS, -o.maxLead, o.maxLead);
    const leadY = clamp(sample.vy * o.leadS, -o.maxLead, o.maxLead);
    let xDeg = 0;
    let yDeg = 0;
    if (Math.abs(dx) > 0.085) {
      const ex = dx + leadX;
      if (ex * dx > 0) {
        xDeg = Math.round(clamp(ex * C210_FOV_H_DEG * o.gain, -45, 45));
        if (Math.abs(xDeg) < 3) xDeg = dx > 0 ? 3 : -3;
      }
    }
    if (Math.abs(dy) > 0.11) {
      const ey = dy + leadY;
      if (ey * dy > 0) {
        yDeg = Math.round(clamp(-ey * C210_FOV_V_DEG * o.gain, -28, 28));
        if (Math.abs(yDeg) < 3) yDeg = dy < 0 ? 3 : -3;
      }
    }
    return { xDeg, yDeg };
  }

  _dispatchFollowMove(xDeg, yDeg, source, now, detail = '') {
    const v = this.visual;
    this.follow.lastMoveAt = now;
    v.motionSeq++;
    v.motionAt = now;
    v.motionSettleMs = estimateSettleMs(xDeg, yDeg, this.visualOpts);
    v.motionXDeg = xDeg;
    v.motionYDeg = yDeg;
    v.motionSource = source;
    v.motionReset = false;
    const mySeq = v.motionSeq;
    if (source === 'visual') v.visualSteps++;
    else if (source === 'fast') this.fast.steps++;
    else v.frigateSteps++;
    this._fastNoteMove(xDeg, yDeg, source, now);
    if (v.enabled || this.fast.enabled) {
      this._log(`[visual-follow] step src=${source} xDeg=${xDeg} yDeg=${yDeg} seq=${v.motionSeq} settleMs=${v.motionSettleMs}${detail}`);
    }
    const stepGen = this.followGeneration;
    const settled = (res) => {
      if (v.motionSeq !== mySeq) return;
      if (res && res.ok !== false && !res.cancelled) {
        // Settle counts from command completion (slow HA fallback / ONVIF round trips)
        v.motionAt = Math.max(v.motionAt, this._now());
        this.broadcast(true); // viewers extend their pause to the re-anchored settle time
        return;
      }
      // The move failed or was cancelled: open a zero-motion epoch so viewers drop the commanded shift and re-seed
      v.motionSeq++;
      v.motionAt = this._now();
      v.motionSettleMs = 0;
      v.motionXDeg = 0;
      v.motionYDeg = 0;
      v.motionReset = true;
      this.fastAssoc.widen();
      this.fast.sample = null;
      if (v.enabled || this.fast.enabled) this._log(`[visual-follow] step seq=${mySeq} did not complete; reset epoch seq=${v.motionSeq}`);
      this.broadcast(true);
    };
    this.ptz
      .move({ xDeg, yDeg, motionSource: 'follow', isCancelled: () => stepGen !== this.followGeneration || !this.follow })
      .then((res) => { settled(res); this.broadcast(); })
      .catch(() => settled(null));
    // Viewers learn the new motion epoch from this state push and pause/compensate their tracker.
    this.broadcast(true);
  }

  _stepAutoFollow(immediate = false) {
    if (!this.follow || this.follow.status === 'npu-handoff') return;
    if (this.follow.generation !== this.followGeneration) return;
    if (this.ptz.busy) return;
    const now = this._now();
    const cooldownMs = this._followCooldownMs();
    if (!immediate && now - this.follow.lastMoveAt < cooldownMs) return;

    const sel = this._selectFollowSource(now);
    this._noteFollowSource(sel ? sel.source : null);
    if (!sel || sel.source === 'hold') return;

    if (sel.source === 'fast') {
      const s = sel.sample;
      const { xDeg, yDeg } = this._visualStepDegrees(s);
      if (xDeg === 0 && yDeg === 0) return;
      this._dispatchFollowMove(
        xDeg,
        yDeg,
        'fast',
        now,
        ` score=${s.score.toFixed(2)} ageMs=${Math.round(now - s.frameAt)} vx=${s.vx.toFixed(2)}`
      );
      return;
    }

    if (sel.source === 'visual') {
      const { xDeg, yDeg } = this._visualStepDegrees(sel.sample);
      if (xDeg === 0 && yDeg === 0) return;
      const s = sel.sample;
      this._dispatchFollowMove(
        xDeg,
        yDeg,
        'visual',
        now,
        ` conf=${s.confidence.toFixed(2)} ageMs=${Math.round(now - s.frameAt)} vx=${s.vx.toFixed(2)}`
      );
      return;
    }

    // Frigate path: unchanged geometry from before visual follow existed.
    const target = sel.target;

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

    this._dispatchFollowMove(xDeg, yDeg, 'frigate', now);
  }

  /**
   * True when the followed object's Frigate box comes from a frame captured after the last follow move settled
   * (Frigate WS events carry frame_time). Viewers may seed their tracker from such a box right away; boxes with an
   * unknown frame time are only trusted once a post-move window has passed.
   */
  _targetBoxPostMotion() {
    if (!this.follow) return false;
    const target = this.objects.get(this.follow.id);
    if (!target) return false;
    const v = this.visual;
    if (v.motionAt === 0) return true;
    return Number.isFinite(target.frameAt) &&
      target.frameAt >= v.motionAt + v.motionSettleMs + this.visualOpts.frigateFrameLagMs;
  }

  _visualState() {
    const v = this.visual;
    const now = this._now();
    const s = v.sample;
    return {
      enabled: v.enabled,
      motionSeq: v.motionSeq,
      motionXDeg: v.motionXDeg,
      motionYDeg: v.motionYDeg,
      settleMs: v.motionSettleMs,
      motionAgeMs: v.motionAt > 0 ? Math.max(0, now - v.motionAt) : null,
      motionReset: v.motionReset,
      source: v.source,
      leader: v.leaderKey !== null && now - v.leaderRxAt <= this.visualOpts.staleMs,
      sampleAgeMs: s ? Math.max(0, Math.round(now - s.frameAt)) : null,
      confidence: s ? Math.round(s.confidence * 100) / 100 : null,
      targetBoxFresh: this._targetBoxPostMotion(),
      frigateLagMs: v.frigateLagMs,
      minConfidence: this.visualOpts.minConfidence, // viewers report "tracking" on the same threshold
      frigateToViewMs: this.visualOpts.frigateToViewMs,
      viewer: v.viewer && v.leaderKey !== null && now - v.leaderRxAt <= this.visualOpts.staleMs
        ? {
            seeded: v.viewer.seeded,
            seedPending: v.viewer.seedPending,
            seedTries: v.viewer.seedTries,
            seedOk: v.viewer.seedOk,
            seedFail: v.viewer.seedFail,
            seedOffsetMs: v.viewer.seedOffsetMs,
          }
        : null,
      accepted: v.accepted,
      rejected: v.rejected,
      heartbeats: v.heartbeats,
      lastReject: v.lastReject,
      visualSteps: v.visualSteps,
      frigateSteps: v.frigateSteps,
      fastSteps: this.fast.steps,
    };
  }

  getState() {
    const objects = [];
    const nowMs = this._now();
    for (const obj of this.objects.values()) {
      objects.push({
        id: obj.id,
        label: obj.label,
        sub_label: obj.sub_label,
        score: Math.round((obj.score || 0) * 100),
        zones: obj.zones || [],
        box: obj.box.map((n) => Math.round(n * 10000) / 10000),
        // How long ago Frigate captured the frame this box came from (null when unknown, e.g. REST-only boxes).
        // Viewers use it to seed their tracker on the matching buffered frame instead of the current one.
        frameAgeMs: Number.isFinite(obj.frameAt) ? Math.max(0, Math.round(nowMs - obj.frameAt)) : null,
        frameAt: Number.isFinite(obj.frameAt) ? obj.frameAt : null, // identifies the Frigate frame (server clock)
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
      positionAt: ptzTel.positionAt,
      positionAgeMs: ptzTel.positionAgeMs,
      positionStale: ptzTel.positionStale,
      presets: ptzTel.presets,
      visualFollow: this._visualState(),
      fastDetector: this._fastState(),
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
    if (this.clients.size > 0) {
      const payload = `data: ${JSON.stringify(state)}\n\n`;
      for (const res of this.clients) {
        try { res.write(payload); } catch { this.clients.delete(res); }
      }
    }
    for (const fn of this.wsListeners) {
      try { fn(state); } catch { this.wsListeners.delete(fn); }
    }
  }
}
