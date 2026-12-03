/**
 * Direct Port-443 Tapo C660 PTZ Controller (Node >= 22 ESM)
 *
 * Bypasses Home Assistant via a persistent Python `pytapo` TPAP/SPAKE2+ keep-alive
 * worker over newline-delimited JSON stdio for tens-of-ms simultaneous diagonal PTZ.
 *
 * Security & operational guarantees:
 * - Zero secrets in argv or child environment variables; cloudPassword / cloudPassCmd
 *   is delivered exclusively over the daemon's stdin JSON `init` line.
 * - Strict auth circuit breaker (default >= 5 min cooldown) so invalid credentials
 *   or camera lockouts are never retried in a loop.
 * - Zero background polling (solar/battery camera friendly).
 * - Single-flight serialized PTZ queue with a latest-pending slot so rapid joystick
 *   updates stay fluid without building a stale backlog.
 * - Never replays post-dispatch uncertain relative moves on fallbackPtz.
 * - Automatic seamless fallback to optional `fallbackPtz` (e.g. HomeAssistantPTZ)
 *   only when non-dispatch is explicitly proven.
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { resolvePythonBin } from './config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DAEMON_PATH = path.join(__dirname, 'tapo_ptz_daemon.py');
const DEFAULT_AUTH_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_UNREACHABLE_COOLDOWN_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

const PRE_DISPATCH_ERROR_KINDS = new Set([
  'auth_circuit',
  'auth_failed',
  'not_connected',
  'unreachable',
  'discovery_failed',
  'unsupported_transport',
]);

function clampInt(v, lo, hi) {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

/**
 * Resolve signed degree deltas { x, y } from either signed { xDeg, yDeg }
 * or legacy { panDir, panDeg, tiltDir, tiltDeg }.
 * Convention (matches Tapo motor.move & HA tapo_control):
 *   x > 0 => right, x < 0 => left
 *   y > 0 => up,    y < 0 => down
 */
export function resolveMoveDelta(
  { panDir = null, panDeg = 20, tiltDir = null, tiltDeg = 20, xDeg = null, yDeg = null } = {},
  range = { minX: -120, maxX: 120, minY: -120, maxY: 120 }
) {
  let rawX = 0;
  if (xDeg !== null && xDeg !== undefined && Number.isFinite(Number(xDeg))) {
    rawX = Number(xDeg);
  } else if (panDir === 'right') {
    rawX = Math.abs(Number(panDeg) || 0);
  } else if (panDir === 'left') {
    rawX = -Math.abs(Number(panDeg) || 0);
  }

  let rawY = 0;
  if (yDeg !== null && yDeg !== undefined && Number.isFinite(Number(yDeg))) {
    rawY = Number(yDeg);
  } else if (tiltDir === 'up') {
    rawY = Math.abs(Number(tiltDeg) || 0);
  } else if (tiltDir === 'down') {
    rawY = -Math.abs(Number(tiltDeg) || 0);
  }

  const x = clampInt(rawX, range.minX ?? -120, range.maxX ?? 120);
  const y = clampInt(rawY, range.minY ?? -120, range.maxY ?? 120);
  return { x, y };
}

function formatMovedLabels(x, y) {
  const moved = [];
  if (x > 0) moved.push(`right:${x}`);
  else if (x < 0) moved.push(`left:${Math.abs(x)}`);
  if (y > 0) moved.push(`up:${y}`);
  else if (y < 0) moved.push(`down:${Math.abs(y)}`);
  return moved;
}

function deltaToLegacyArgs(x, y) {
  return {
    panDir: x > 0 ? 'right' : x < 0 ? 'left' : null,
    panDeg: Math.abs(x),
    tiltDir: y > 0 ? 'up' : y < 0 ? 'down' : null,
    tiltDeg: Math.abs(y),
  };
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

export class DirectTapoPTZ {
  constructor({
    host = '',
    port = 443,
    cloudPassword = null,
    cloudPassCmd = null,
    fallbackPtz = null,
    pythonBin = null,
    daemonPath = DEFAULT_DAEMON_PATH,
    daemonArgs = [],
    authCooldownMs = DEFAULT_AUTH_COOLDOWN_MS,
    unreachableCooldownMs = DEFAULT_UNREACHABLE_COOLDOWN_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  } = {}) {
    this.host = String(host || '').trim();
    this.port = port;
    this._cloudPassword = cloudPassword ? String(cloudPassword) : null;
    this._cloudPassCmd = cloudPassCmd ? String(cloudPassCmd).trim() : null;
    this.fallbackPtz = fallbackPtz;
    this.pythonBin = pythonBin || resolvePythonBin();
    this.daemonPath = daemonPath;
    this.daemonArgs = Array.isArray(daemonArgs) ? [...daemonArgs] : [];
    const isMock = this.daemonArgs.includes('--mock');
    this._isMock = isMock;
    this.authCooldownMs = isMock ? Math.max(100, authCooldownMs) : Math.max(DEFAULT_AUTH_COOLDOWN_MS, authCooldownMs);
    this.unreachableCooldownMs = Math.max(100, unreachableCooldownMs);
    this.requestTimeoutMs = requestTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;

    // Compatible state properties
    this.busy = false;
    this.hwAutoTrack = null;
    this.hwSmartTrackPeople = null;
    this.lastAngle = null;

    // Direct daemon & transport state
    this._proc = null;
    this._rl = null;
    this._dyingProcs = new Set();
    this._nextReqId = 1;
    this._pendingReqs = new Map();
    this._closing = false;

    this._connected = false;
    this._transportMethod = null;
    this._lastRttMs = null;
    this._lastError = null;
    this._circuitOpenUntil = 0;
    this._unreachableUntil = 0;
    this._warmUpPromise = null;
    this._capProbePromise = null;

    // Cached capabilities
    this._capabilities = null;
    this._motorRange = { minX: -120, maxX: 120, minY: -120, maxY: 120 };
    this._manualMoveSupported = null;
    this._stopSupported = null;
    this._autoTrackSupported = null;
    this._smartTrackSupported = null;

    // Single-flight move scheduler with latest-pending slot
    this._moveInFlight = false;
    this._pendingMove = null;
    // Separate serialization chain for non-move writes (e.g. setHwAutoTrack)
    this._auxQueue = Promise.resolve();
  }

  get circuitOpen() {
    return Date.now() < this._circuitOpenUntil;
  }

  get stopSupported() {
    return this._stopSupported === true;
  }

  get _unreachableBackedOff() {
    return Date.now() < this._unreachableUntil;
  }

  _canTryDirect() {
    if (!this.host && !this._isMock) return false;
    return !this.circuitOpen && !this._unreachableBackedOff && !this._closing;
  }

  _ensureDaemon() {
    if (this._proc && this._proc.exitCode === null && this._proc.signalCode === null) {
      return this._proc;
    }
    this._closing = false;
    const args = [
      '-u',
      this.daemonPath,
      '--host',
      String(this.host || '127.0.0.1'),
      '--port',
      String(this.port),
      '--auth-cooldown-sec',
      String(Math.round(this.authCooldownMs / 1000)),
      '--unreachable-cooldown-sec',
      String(Math.round(this.unreachableCooldownMs / 1000)),
      ...this.daemonArgs,
    ];

    // Never pass secrets (cloudPassword, stream pass, HA token) in child argv or env!
    const proc = spawn(this.pythonBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USER: process.env.USER,
        SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
        LANG: process.env.LANG || 'C.UTF-8',
        PYTHONUNBUFFERED: '1',
      },
    });
    this._proc = proc;

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this._rl = rl;
    rl.on('line', (line) => {
      if (this._proc !== proc) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const entry = this._pendingReqs.get(msg.id);
      if (!entry) return;
      this._pendingReqs.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
    });

    // Drain stderr safely without logging raw sensitive data
    proc.stderr.on('data', () => {});

    proc.on('error', (err) => {
      this._lastError = `Daemon spawn error: ${err.message}`;
      this._handleDaemonExit(proc, { preDispatch: true });
    });

    proc.on('exit', () => {
      this._handleDaemonExit(proc);
    });

    // Deliver cloudPassword / cloudPassCmd exclusively over stdin init JSON line
    if (this._cloudPassword || this._cloudPassCmd) {
      const initMsg = {
        id: 0,
        cmd: 'init',
        connect: false,
        ...(this._cloudPassword ? { cloudPassword: this._cloudPassword } : {}),
        ...(this._cloudPassCmd ? { cloudPassCmd: this._cloudPassCmd } : {}),
      };
      try {
        proc.stdin.write(JSON.stringify(initMsg) + '\n', 'utf8');
      } catch {}
    }

    return proc;
  }

  _handleDaemonExit(proc, { preDispatch = false } = {}) {
    if (this._proc !== proc) return;
    this._proc = null;
    if (this._rl) {
      try { this._rl.close(); } catch {}
      this._rl = null;
    }
    this._connected = false;
    for (const [id, entry] of this._pendingReqs.entries()) {
      clearTimeout(entry.timer);
      const err = new Error('Direct Tapo PTZ daemon exited unexpectedly');
      err.code = 'DAEMON_IPC_LOST';
      if (preDispatch) err.preDispatch = true;
      else err.dispatched = true;
      entry.reject(err);
      this._pendingReqs.delete(id);
    }
  }

  _recycleDaemon() {
    const proc = this._proc;
    const rl = this._rl;
    this._proc = null;
    this._rl = null;
    this._connected = false;
    if (rl) {
      try { rl.close(); } catch {}
    }
    for (const [id, entry] of this._pendingReqs.entries()) {
      clearTimeout(entry.timer);
      const err = new Error('Direct Tapo PTZ daemon recycled after timeout');
      err.code = 'DAEMON_IPC_LOST';
      err.dispatched = true;
      entry.reject(err);
      this._pendingReqs.delete(id);
    }
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;

    const cleanupPromise = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        resolve();
      };
      proc.once('exit', done);
      try { proc.stdin.end(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch {}
        }
      }, 400);
      killTimer.unref?.();
      const giveUpTimer = setTimeout(done, 1200);
      giveUpTimer.unref?.();
    }).finally(() => {
      this._dyingProcs.delete(cleanupPromise);
    });
    this._dyingProcs.add(cleanupPromise);
  }

  async _sendDaemon(payload, timeoutMs = this.requestTimeoutMs) {
    let proc;
    try {
      proc = this._ensureDaemon();
    } catch (err) {
      err.preDispatch = true;
      throw err;
    }
    const id = this._nextReqId++;
    const msg = { ...payload, id };
    const line = JSON.stringify(msg) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingReqs.delete(id);
        const err = new Error(`Direct PTZ daemon timeout (${payload.cmd})`);
        err.code = 'DAEMON_TIMEOUT';
        err.dispatched = true;
        reject(err);
      }, timeoutMs);

      this._pendingReqs.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(line, 'utf8', (err) => {
          if (err) {
            const pending = this._pendingReqs.get(id);
            if (pending) {
              clearTimeout(pending.timer);
              this._pendingReqs.delete(id);
              err.preDispatch = true;
              reject(err);
            }
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this._pendingReqs.delete(id);
        err.preDispatch = true;
        reject(err);
      }
    });
  }

  _recordDaemonFailure(res) {
    this._lastError = res?.error || 'Direct PTZ request failed';
    if (res?.circuitOpen || res?.errorKind === 'auth_circuit') {
      this._connected = false;
      const remMs = Math.max(
        this.authCooldownMs,
        Math.ceil((Number(res?.circuitRemainingSec) || 0) * 1000)
      );
      this._circuitOpenUntil = Math.max(this._circuitOpenUntil, Date.now() + remMs);
    } else if (res?.errorKind === 'unreachable' || (Number(res?.unreachableBackoffSec) || 0) > 0) {
      this._connected = false;
      const remMs = Math.max(
        this.unreachableCooldownMs,
        Math.ceil((Number(res?.unreachableBackoffSec) || 0) * 1000)
      );
      this._unreachableUntil = Math.max(this._unreachableUntil, Date.now() + remMs);
    } else if (
      res?.errorKind === 'unsupported_transport' ||
      res?.errorKind === 'discovery_failed' ||
      res?.errorKind === 'not_connected' ||
      res?.errorKind === 'transport_uncertain' ||
      res?.errorKind === 'outcome_unknown'
    ) {
      this._connected = false;
    }
  }

  /**
   * Lazily establish the persistent direct port-443 session.
   * Non-throwing and safe to call repeatedly; concurrent calls coalesce.
   */
  async warmUp({ probeCapabilities = true } = {}) {
    if (this._connected && this._proc) {
      if (probeCapabilities && this._capabilities === null && this._canTryDirect()) {
        await this.getCapabilities({ refresh: false });
        if (!this._connected || this.circuitOpen) {
          return {
            ok: false,
            connected: false,
            transport: this.fallbackPtz ? 'ha-fallback' : 'none',
            circuitOpen: this.circuitOpen,
            stopSupported: this.stopSupported,
            error: this._lastError || 'Capability probe failed',
          };
        }
      }
      return {
        ok: true,
        connected: true,
        cold: false,
        rttMs: 0,
        transport: 'direct-443',
        transportMethod: this._transportMethod,
        stopSupported: this.stopSupported,
        circuitOpen: this.circuitOpen,
      };
    }
    if (!this._canTryDirect()) {
      return {
        ok: false,
        connected: false,
        transport: this.fallbackPtz ? 'ha-fallback' : 'none',
        circuitOpen: this.circuitOpen,
        stopSupported: this.stopSupported,
        error: !this.host && !this._isMock
          ? 'TAPO_HOST not configured'
          : this.circuitOpen
            ? 'Auth circuit breaker open'
            : 'Camera in unreachable backoff',
      };
    }
    if (!this._warmUpPromise) {
      this._warmUpPromise = (async () => {
        const t0 = performance.now();
        try {
          const res = await this._sendDaemon({ cmd: 'connect' }, this.connectTimeoutMs);
          if (!res.ok) {
            this._recordDaemonFailure(res);
            return {
              ok: false,
              connected: false,
              transport: this.fallbackPtz ? 'ha-fallback' : 'none',
              circuitOpen: this.circuitOpen,
              stopSupported: this.stopSupported,
              errorKind: res.errorKind,
              error: res.error,
            };
          }
          const rttMs = typeof res.rttMs === 'number'
            ? res.rttMs
            : Math.round((performance.now() - t0) * 100) / 100;
          this._connected = true;
          this._transportMethod = res.transportMethod || 'tpap';
          this._lastRttMs = rttMs;
          this._lastError = null;
          return {
            ok: true,
            connected: true,
            cold: !!res.cold,
            rttMs,
            transport: 'direct-443',
            transportMethod: this._transportMethod,
            stopSupported: this.stopSupported,
            circuitOpen: false,
          };
        } catch (err) {
          this._connected = false;
          this._lastError = err.message;
          return {
            ok: false,
            connected: false,
            transport: this.fallbackPtz ? 'ha-fallback' : 'none',
            circuitOpen: this.circuitOpen,
            stopSupported: this.stopSupported,
            error: err.message,
          };
        }
      })().finally(() => {
        this._warmUpPromise = null;
      });
    }
    const warmRes = await this._warmUpPromise;
    if (warmRes.ok && probeCapabilities && this._capabilities === null && this._canTryDirect()) {
      await this.getCapabilities({ refresh: false });
      if (!this._connected || this.circuitOpen) {
        return {
          ok: false,
          connected: false,
          transport: this.fallbackPtz ? 'ha-fallback' : 'none',
          circuitOpen: this.circuitOpen,
          stopSupported: this.stopSupported,
          error: this._lastError || 'Capability probe failed',
        };
      }
      return {
        ...warmRes,
        stopSupported: this.stopSupported,
      };
    }
    return warmRes;
  }

  /**
   * Execute simultaneous diagonal pan + tilt in a single direct motor.move call
   * (1° precision), or fall back seamlessly to `fallbackPtz` when non-dispatch is proven.
   */
  async move(spec = {}) {
    const isCancelled = typeof spec?.isCancelled === 'function' ? spec.isCancelled : null;
    if (isCancelled?.()) {
      return {
        ok: false,
        cancelled: true,
        moved: [],
        rttMs: 0,
        transport: this._connected ? 'direct-443' : 'none',
      };
    }
    const { x, y } = resolveMoveDelta(spec, this._motorRange);
    if (x === 0 && y === 0) {
      return {
        ok: true,
        moved: [],
        x: 0,
        y: 0,
        rttMs: 0,
        transport: this._connected ? 'direct-443' : 'none',
      };
    }

    return new Promise((resolve, reject) => {
      const task = { spec, x, y, isCancelled, resolve, reject };
      if (this._moveInFlight) {
        if (this._pendingMove) {
          const stale = this._pendingMove;
          stale.resolve({
            ok: true,
            moved: [],
            coalesced: true,
            x: stale.x,
            y: stale.y,
            rttMs: 0,
            transport: this._connected ? 'direct-443' : 'none',
          });
        }
        this._pendingMove = task;
        return;
      }
      this._drainMoves(task);
    });
  }

  async _drainMoves(initialTask) {
    this._moveInFlight = true;
    this.busy = true;
    let current = initialTask;
    try {
      while (current) {
        try {
          const result = await this._executeSingleMove(current);
          current.resolve(result);
        } catch (err) {
          current.reject(err);
        }
        current = this._pendingMove;
        this._pendingMove = null;
      }
    } finally {
      this._moveInFlight = false;
      this.busy = false;
    }
  }

  async _executeSingleMove({ x, y, isCancelled = null }) {
    const moved = formatMovedLabels(x, y);

    if (isCancelled?.()) {
      return { ok: false, cancelled: true, moved: [], transport: 'direct-443' };
    }

    if (this._canTryDirect()) {
      const t0 = performance.now();
      const timeoutMs = this._connected ? this.requestTimeoutMs : this.connectTimeoutMs;
      try {
        const res = await this._sendDaemon({ cmd: 'move', x, y }, timeoutMs);
        if (res.ok) {
          const rttMs = typeof res.rttMs === 'number'
            ? res.rttMs
            : Math.round((performance.now() - t0) * 100) / 100;
          this._connected = true;
          this._lastRttMs = rttMs;
          this._lastError = null;
          return {
            ok: true,
            moved: formatMovedLabels(res.x ?? x, res.y ?? y),
            x: res.x ?? x,
            y: res.y ?? y,
            rttMs,
            transport: 'direct-443',
            ...(res.limitReached ? { limitReached: true } : {}),
          };
        }
        this._recordDaemonFailure(res);
        // Fall back to fallbackPtz ONLY when non-dispatch is explicitly proven.
        const uncertain =
          res.dispatched === true ||
          res.outcomeUnknown === true ||
          res.errorKind === 'transport_uncertain' ||
          res.errorKind === 'outcome_unknown';
        const knownNotDispatched =
          !uncertain &&
          (res.dispatched === false || PRE_DISPATCH_ERROR_KINDS.has(res.errorKind));
        if (!knownNotDispatched) {
          return {
            ok: false,
            dispatched: true,
            outcomeUnknown: true,
            errorKind: res.errorKind || 'transport_uncertain',
            transport: 'direct-443',
            error: res.error || 'Direct PTZ move failed after dispatch; outcome unknown (not replayed)',
          };
        }
      } catch (err) {
        this._connected = false;
        this._lastError = err.message;
        if (!err.preDispatch) {
          if (err.code === 'DAEMON_TIMEOUT') {
            this._recycleDaemon();
            return {
              ok: false,
              outcomeUnknown: true,
              transport: 'direct-443',
              error: 'Direct PTZ move timed out after dispatch; outcome unknown (not replayed)',
            };
          }
          return {
            ok: false,
            outcomeUnknown: true,
            transport: 'direct-443',
            error: 'Direct PTZ daemon IPC lost after dispatch; outcome unknown (not replayed)',
          };
        }
      }
    }

    if (this.fallbackPtz) {
      if (isCancelled?.()) {
        return { ok: false, cancelled: true, moved: [], transport: 'direct-443' };
      }
      const t0 = performance.now();
      const legacy = deltaToLegacyArgs(x, y);
      const fbArgs = isCancelled ? { ...legacy, isCancelled } : legacy;
      const fbRes = await this.fallbackPtz.move(fbArgs);
      if (fbRes?.cancelled) {
        return {
          ...fbRes,
          ok: false,
          cancelled: true,
          moved: Array.isArray(fbRes?.moved) ? fbRes.moved : [],
          transport: fbRes.transport || 'ha-fallback',
        };
      }
      const rttMs = Math.round((performance.now() - t0) * 100) / 100;
      return {
        ...fbRes,
        ok: fbRes?.ok !== false,
        moved: Array.isArray(fbRes?.moved) ? fbRes.moved : moved,
        x,
        y,
        rttMs,
        transport: 'ha-fallback',
      };
    }

    throw new Error(this._lastError || 'Direct Tapo PTZ move failed and no fallbackPtz configured');
  }

  /** Continuous motor movement (if supported by camera firmware). */
  async manualMove(xSpeed, ySpeed) {
    if (!this._canTryDirect()) {
      return {
        ok: false,
        supported: this._manualMoveSupported,
        transport: 'direct-443',
        error: this.circuitOpen ? 'Auth circuit breaker open' : 'Camera unreachable',
      };
    }
    if (this._manualMoveSupported === false) {
      return {
        ok: false,
        supported: false,
        transport: 'direct-443',
        error: 'Camera does not support motor.manual_move',
      };
    }
    const xs = clampInt(Number(xSpeed) || 0, -100, 100);
    const ys = clampInt(Number(ySpeed) || 0, -100, 100);
    const t0 = performance.now();
    const res = await this._sendDaemon(
      { cmd: 'manual_move', xSpeed: xs, ySpeed: ys },
      this.requestTimeoutMs
    );
    if (!res.ok) {
      if (res.errorKind === 'unsupported') {
        this._manualMoveSupported = false;
        return { ok: false, supported: false, transport: 'direct-443', error: res.error };
      }
      this._recordDaemonFailure(res);
      return { ok: false, supported: this._manualMoveSupported, transport: 'direct-443', error: res.error };
    }
    const rttMs = typeof res.rttMs === 'number'
      ? res.rttMs
      : Math.round((performance.now() - t0) * 100) / 100;
    this._connected = true;
    this._lastRttMs = rttMs;
    return { ok: true, xSpeed: xs, ySpeed: ys, rttMs, transport: 'direct-443' };
  }

  /** Stop continuous motor movement (if supported) and cancel any queued step move. */
  async stopMove() {
    if (this._pendingMove) {
      const stale = this._pendingMove;
      this._pendingMove = null;
      stale.resolve({
        ok: true,
        moved: [],
        coalesced: true,
        x: stale.x,
        y: stale.y,
        rttMs: 0,
        transport: this._connected ? 'direct-443' : 'none',
      });
    }
    if (!this._canTryDirect()) {
      return {
        ok: false,
        supported: this._stopSupported,
        transport: 'direct-443',
        error: this.circuitOpen ? 'Auth circuit breaker open' : 'Camera unreachable',
      };
    }
    if (this._stopSupported === false) {
      return {
        ok: false,
        supported: false,
        transport: 'direct-443',
        error: 'Camera does not support motor.stop',
      };
    }
    const t0 = performance.now();
    const res = await this._sendDaemon({ cmd: 'stop_move' }, this.requestTimeoutMs);
    if (!res.ok) {
      if (res.errorKind === 'unsupported') {
        this._stopSupported = false;
        return {
          ok: false,
          supported: false,
          stopUnconfirmed: Boolean(res.stopUnconfirmed),
          transport: 'direct-443',
          error: res.error,
        };
      }
      this._recordDaemonFailure(res);
      return {
        ok: false,
        supported: res.supported !== undefined ? res.supported : this._stopSupported,
        stopUnconfirmed: Boolean(res.stopUnconfirmed),
        transport: 'direct-443',
        error: res.error,
      };
    }
    const rttMs = typeof res.rttMs === 'number'
      ? res.rttMs
      : Math.round((performance.now() - t0) * 100) / 100;
    this._connected = true;
    this._lastRttMs = rttMs;
    return { ok: true, rttMs, transport: 'direct-443' };
  }

  async readTrackSwitches() {
    if (this._canTryDirect() && this._autoTrackSupported !== false) {
      try {
        const res = await this._sendDaemon({ cmd: 'read_track_switches' }, this.connectTimeoutMs);
        if (res.ok) {
          this._connected = true;
          this._lastRttMs = res.rttMs ?? this._lastRttMs;
          this.hwAutoTrack = typeof res.hwAutoTrack === 'boolean' ? res.hwAutoTrack : null;
          this.hwSmartTrackPeople = typeof res.hwSmartTrackPeople === 'boolean' ? res.hwSmartTrackPeople : null;
          this._autoTrackSupported = this.hwAutoTrack !== null;
          this._smartTrackSupported = this.hwSmartTrackPeople !== null;
          return {
            hwAutoTrack: this.hwAutoTrack,
            hwSmartTrackPeople: this.hwSmartTrackPeople,
            angle: this.lastAngle,
            rttMs: res.rttMs,
            transport: 'direct-443',
          };
        }
        if (res.errorKind === 'unsupported') {
          this._autoTrackSupported = false;
        } else {
          this._recordDaemonFailure(res);
        }
      } catch (err) {
        this._lastError = err.message;
      }
    }

    if (this.fallbackPtz?.readTrackSwitches) {
      try {
        const fb = await this.fallbackPtz.readTrackSwitches();
        this.hwAutoTrack = typeof fb?.hwAutoTrack === 'boolean' ? fb.hwAutoTrack : null;
        this.hwSmartTrackPeople = typeof fb?.hwSmartTrackPeople === 'boolean' ? fb.hwSmartTrackPeople : null;
        if (fb?.angle !== undefined) this.lastAngle = fb.angle;
        return {
          hwAutoTrack: this.hwAutoTrack,
          hwSmartTrackPeople: this.hwSmartTrackPeople,
          angle: this.lastAngle,
          transport: 'ha-fallback',
        };
      } catch (err) {
        this._lastError = err.message;
        this.hwAutoTrack = null;
        this.hwSmartTrackPeople = null;
        return {
          hwAutoTrack: null,
          hwSmartTrackPeople: null,
          angle: this.lastAngle,
          transport: 'ha-fallback',
          error: err.message,
        };
      }
    }

    this.hwAutoTrack = null;
    this.hwSmartTrackPeople = null;
    return {
      hwAutoTrack: null,
      hwSmartTrackPeople: null,
      angle: this.lastAngle,
      transport: 'none',
    };
  }

  async setHwAutoTrack(spec) {
    const target = normalizeTrackSwitchSpec(spec);
    const run = this._auxQueue.then(async () => {
      const bothEqual =
        typeof target.autoTrack === 'boolean' &&
        typeof target.smartTrackPeople === 'boolean' &&
        target.autoTrack === target.smartTrackPeople;
      const daemonPayload = bothEqual
        ? {
            cmd: 'set_hw_auto_track',
            enabled: target.autoTrack,
            autoTrack: target.autoTrack,
            smartTrackPeople: target.smartTrackPeople,
          }
        : {
            cmd: 'set_hw_auto_track',
            ...(typeof target.autoTrack === 'boolean' ? { autoTrack: target.autoTrack } : {}),
            ...(typeof target.smartTrackPeople === 'boolean'
              ? { smartTrackPeople: target.smartTrackPeople }
              : {}),
          };

      if (this._canTryDirect() && this._autoTrackSupported !== false) {
        try {
          const res = await this._sendDaemon(daemonPayload, this.connectTimeoutMs);
          if (res.ok) {
            this._connected = true;
            this._lastRttMs = res.rttMs ?? this._lastRttMs;
            const liveAuto = typeof res.hwAutoTrack === 'boolean' ? res.hwAutoTrack : null;
            const liveSmart = typeof res.hwSmartTrackPeople === 'boolean' ? res.hwSmartTrackPeople : null;
            this.hwAutoTrack = liveAuto;
            this.hwSmartTrackPeople = liveSmart;
            const autoMismatch = typeof target.autoTrack === 'boolean' && liveAuto !== target.autoTrack;
            const smartMismatch =
              typeof target.smartTrackPeople === 'boolean' && liveSmart !== target.smartTrackPeople;
            const verified = res.verified === true && !autoMismatch && !smartMismatch;
            return {
              ok: verified,
              hwAutoTrack: liveAuto,
              hwSmartTrackPeople: liveSmart,
              verified,
              writeResults: res.writeResults || null,
              rttMs: res.rttMs,
              transport: 'direct-443',
              ...(verified ? {} : { error: res.error || 'Direct set_hw_auto_track read-back unverified' }),
            };
          }
          this.hwAutoTrack = typeof res.hwAutoTrack === 'boolean' ? res.hwAutoTrack : null;
          this.hwSmartTrackPeople = typeof res.hwSmartTrackPeople === 'boolean' ? res.hwSmartTrackPeople : null;
          if (res.partialFailure || res.errorKind === 'partial_failure') {
            this._lastError = res.error || 'Direct set_hw_auto_track partial failure';
            const err = new Error(this._lastError);
            err.ok = false;
            err.verified = false;
            err.partialFailure = true;
            err.hwAutoTrack = this.hwAutoTrack;
            err.hwSmartTrackPeople = this.hwSmartTrackPeople;
            err.switchErrors = res.switchErrors || null;
            err.writeResults = res.writeResults || null;
            throw err;
          }
          if (res.errorKind === 'unsupported') {
            if (typeof target.autoTrack === 'boolean') this._autoTrackSupported = false;
          } else {
            this._recordDaemonFailure(res);
          }
        } catch (err) {
          if (err.partialFailure) throw err;
          this.hwAutoTrack = null;
          this.hwSmartTrackPeople = null;
          this._lastError = err.message;
        }
      }

      if (this.fallbackPtz?.setHwAutoTrack) {
        const fbArg = bothEqual ? target.autoTrack : { ...target };
        let fb;
        try {
          fb = await this.fallbackPtz.setHwAutoTrack(fbArg);
        } catch (err) {
          this.hwAutoTrack = typeof err?.hwAutoTrack === 'boolean' ? err.hwAutoTrack : null;
          this.hwSmartTrackPeople = typeof err?.hwSmartTrackPeople === 'boolean' ? err.hwSmartTrackPeople : null;
          throw err;
        }
        const fbAuto = typeof fb?.hwAutoTrack === 'boolean' ? fb.hwAutoTrack : null;
        const fbSmart = typeof fb?.hwSmartTrackPeople === 'boolean' ? fb.hwSmartTrackPeople : null;
        this.hwAutoTrack = fbAuto;
        this.hwSmartTrackPeople = fbSmart;
        const autoMismatch = typeof target.autoTrack === 'boolean' && fbAuto !== target.autoTrack;
        const smartMismatch =
          typeof target.smartTrackPeople === 'boolean' && fbSmart !== target.smartTrackPeople;
        const failed = fb?.ok === false || fb?.verified === false || autoMismatch || smartMismatch;
        return {
          ...fb,
          ok: !failed,
          verified: !failed && fb?.verified !== false,
          hwAutoTrack: fbAuto,
          hwSmartTrackPeople: fbSmart,
          transport: 'ha-fallback',
        };
      }

      this.hwAutoTrack = null;
      this.hwSmartTrackPeople = null;
      throw new Error(this._lastError || 'setHwAutoTrack failed and no fallbackPtz configured');
    });
    this._auxQueue = run.catch(() => {});
    return run;
  }

  async getCapabilities({ refresh = false } = {}) {
    if ((refresh || this._capabilities === null) && this._canTryDirect()) {
      if (!refresh && this._capProbePromise) {
        await this._capProbePromise;
      } else {
        const probeP = (async () => {
          try {
            const res = await this._sendDaemon(
              { cmd: 'capabilities', refresh },
              this.connectTimeoutMs
            );
            if (res.ok) {
              this._connected = true;
              this._capabilities = res.capabilities || null;
              if (res.motorRange) this._motorRange = res.motorRange;
              this._manualMoveSupported = !!res.manualMoveSupported;
              this._stopSupported = !!res.stopSupported;
              this._autoTrackSupported = res.autoTrackSupported ?? null;
              this._smartTrackSupported = res.smartTrackSupported ?? null;
              if (typeof res.rttMs === 'number') this._lastRttMs = res.rttMs;
              this._lastError = null;
            } else {
              this._recordDaemonFailure(res);
            }
          } catch (err) {
            this._lastError = err.message;
          }
        })().finally(() => {
          if (this._capProbePromise === probeP) this._capProbePromise = null;
        });
        if (!refresh) this._capProbePromise = probeP;
        await probeP;
      }
    }

    const now = Date.now();
    return {
      connected: this._connected,
      transport: this._connected ? 'direct-443' : (this.fallbackPtz ? 'ha-fallback' : 'none'),
      transportMethod: this._transportMethod,
      lastRttMs: this._lastRttMs,
      circuitOpen: this.circuitOpen,
      circuitRemainingSec: Math.max(0, Math.round((this._circuitOpenUntil - now) / 100) / 10),
      unreachableBackoffSec: Math.max(0, Math.round((this._unreachableUntil - now) / 100) / 10),
      motorRange: { ...this._motorRange },
      manualMoveSupported: this._manualMoveSupported,
      stopSupported: this.stopSupported,
      autoTrackSupported: this._autoTrackSupported,
      smartTrackSupported: this._smartTrackSupported,
      capabilities: this._capabilities,
      lastError: this._lastError,
    };
  }

  async resetCircuit() {
    this._circuitOpenUntil = 0;
    this._unreachableUntil = 0;
    this._lastError = null;
    if (this._proc && this._proc.exitCode === null) {
      try {
        await this._sendDaemon({ cmd: 'reset_circuit' }, 2000);
      } catch {}
    }
    return { ok: true, circuitOpen: false };
  }

  async close() {
    this._closing = true;
    this._connected = false;
    if (this._pendingMove) {
      const stale = this._pendingMove;
      this._pendingMove = null;
      stale.resolve({ ok: false, cancelled: true, moved: [], rttMs: 0, transport: 'none' });
    }

    const proc = this._proc;
    if (proc) {
      const exitPromise = new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve();
          return;
        }
        proc.once('exit', () => resolve());
      });

      try {
        await this._sendDaemon({ cmd: 'close' }, 800);
      } catch {}

      try { proc.stdin.end(); } catch {}

      const exitedGracefully = await Promise.race([
        exitPromise.then(() => true),
        new Promise((r) => setTimeout(() => r(false), 600)),
      ]);

      if (!exitedGracefully && proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM'); } catch {}
        const exitedTerm = await Promise.race([
          exitPromise.then(() => true),
          new Promise((r) => setTimeout(() => r(false), 500)),
        ]);
        if (!exitedTerm && proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL'); } catch {}
          await Promise.race([
            exitPromise,
            new Promise((r) => setTimeout(r, 300)),
          ]);
        }
      }

      this._handleDaemonExit(proc);
    }

    if (this._dyingProcs.size > 0) {
      await Promise.allSettled([...this._dyingProcs]);
    }
    this._closing = false;
  }

  async revoke() {
    await this.close();
    if (this.fallbackPtz?.revoke) {
      await this.fallbackPtz.revoke();
    }
  }
}
