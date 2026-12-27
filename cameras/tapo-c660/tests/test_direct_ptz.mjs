#!/usr/bin/env node
/**
 * Verification & Live Test Suite for DirectTapoPTZ + tapo_ptz_daemon.py + FrigatePersonTracker
 *
 * DEFAULT BEHAVIOR: 100% OFFLINE (zero LAN calls, zero secret-manager calls, zero actuation).
 *
 * Explicit opt-in flags:
 *   --live (or --require-live) : Read-only live capability & track switch probe against TAPO_HOST:443
 *                                ONLY (zero motor actuation).
 *   --actuate                  : Must be combined with --live (or --require-live). Enables tiny daytime
 *                                pan/tilt nudge with 09:00-17:00 daytime guard (ACTUATION_TZ / TZ, default UTC).
 *   --allow-outside-daytime    : Explicit override for the 09:00-17:00 daytime guard.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolvePythonBin } from '../config.mjs';
import { DirectTapoPTZ, resolveMoveDelta } from '../direct_tapo_ptz.mjs';
import { FrigatePersonTracker, HomeAssistantPTZ } from '../ptz_tracker.mjs';
import { attachControlChannel, createMotorControl } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '..');
const cfg = loadConfig();
const PYTHON_BIN = resolvePythonBin();

const REQUIRE_LIVE = process.argv.includes('--require-live');
const ENABLE_LIVE = process.argv.includes('--live') || REQUIRE_LIVE;
const ENABLE_ACTUATE = process.argv.includes('--actuate');
const ALLOW_OUTSIDE_DAYTIME = process.argv.includes('--allow-outside-daytime');
const HOST = cfg.tapoHost || '';
const ACTUATION_TZ = cfg.actuationTz || 'UTC';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getLocalTimeInfo(date = new Date(), timeZone = ACTUATION_TZ) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
  } catch {
    return { valid: false, isDaytime: false, label: 'unknown' };
  }
  const hourStr = parts.find((p) => p.type === 'hour')?.value;
  const minStr = parts.find((p) => p.type === 'minute')?.value;
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minStr, 10);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23) {
    return { valid: false, isDaytime: false, label: 'unknown' };
  }
  const isDaytime = hour >= 9 && hour < 17;
  return {
    valid: true,
    hour,
    minute,
    isDaytime,
    label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${timeZone}`,
  };
}

function assertActuationAllowed(date = new Date(), timeZone = ACTUATION_TZ) {
  const info = getLocalTimeInfo(date, timeZone);
  if (!info.valid) {
    throw new Error(`Refusing motor actuation: failed to determine ${timeZone} local time (fail-closed)`);
  }
  if (!info.isDaytime && !ALLOW_OUTSIDE_DAYTIME) {
    throw new Error(
      `Refusing motor actuation outside ${timeZone} daytime window (09:00-17:00); current time is ${info.label}. Pass --allow-outside-daytime to override.`
    );
  }
  return info;
}

function countDaemonProcesses() {
  try {
    const out = execFileSync('pgrep', ['-af', 'tapo_ptz_daemon\\.py'], { encoding: 'utf8' });
    return out
      .trim()
      .split('\n')
      .filter((line) => /^\d+\s+\S*python\S*\s+.*tapo_ptz_daemon\.py\b/.test(line))
      .length;
  } catch {
    return 0;
  }
}

function getDaemonPids() {
  try {
    const out = execFileSync('pgrep', ['-af', 'tapo_ptz_daemon\\.py'], { encoding: 'utf8' });
    return new Set(
      out
        .trim()
        .split('\n')
        .filter((line) => /^\d+\s+\S*python\S*\s+.*tapo_ptz_daemon\.py\b/.test(line))
        .map((line) => parseInt(line.trim().split(/\s+/)[0], 10))
        .filter(Number.isFinite)
    );
  } catch {
    return new Set();
  }
}

function makeMockFallback() {
  return {
    moves: [],
    revoked: false,
    hwAutoTrack: true,
    hwSmartTrackPeople: true,
    lastAngle: 20,
    async move(args) {
      this.moves.push(args);
      const moved = [];
      if (args.panDir) moved.push(`${args.panDir}:${args.panDeg}`);
      if (args.tiltDir) moved.push(`${args.tiltDir}:${args.tiltDeg}`);
      return { ok: true, moved };
    },
    async readTrackSwitches() {
      return {
        hwAutoTrack: this.hwAutoTrack,
        hwSmartTrackPeople: this.hwSmartTrackPeople,
        angle: this.lastAngle,
      };
    },
    async setHwAutoTrack(spec) {
      if (typeof spec === 'boolean') {
        this.hwAutoTrack = spec;
        this.hwSmartTrackPeople = spec;
      } else if (spec && typeof spec === 'object') {
        if (typeof spec.autoTrack === 'boolean') this.hwAutoTrack = spec.autoTrack;
        if (typeof spec.smartTrackPeople === 'boolean') this.hwSmartTrackPeople = spec.smartTrackPeople;
      }
      return {
        ok: true,
        verified: true,
        hwAutoTrack: this.hwAutoTrack,
        hwSmartTrackPeople: this.hwSmartTrackPeople,
      };
    },
    async revoke() {
      this.revoked = true;
    },
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function runPythonDaemonUnitTests() {
  const pyScript = `
import sys
sys.path.insert(0, ${JSON.stringify(SRC_DIR)})
import tapo_ptz_daemon as d

# --- R4a: Unrecognized discovery reply fails closed without calling Tapo / legacy login ---
tapo_calls = []
def fake_tapo(*args, **kwargs):
    tapo_calls.append((args, kwargs))
    raise AssertionError("Tapo() must NEVER be called when discovery fails closed!")

daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443, auth_cooldown_sec=300.0)
daemon._tcp_reachable_fn = lambda host, port, timeout=2.5: None
daemon._fetch_password_fn = lambda cmd: (_ for _ in ()).throw(AssertionError("password command must not be called on discovery failure"))
daemon._tapo_cls = fake_tapo
daemon._tpap_from_discover_fn = d._default_tpap_from_discover

# 1) Unrecognized payload
daemon._discover_login_fn = lambda host, port, timeout=6.0: {"unexpected": "payload"}
try:
    daemon._connect()
    raise AssertionError("Expected DiscoveryTransportError on unrecognized discovery reply")
except d.DiscoveryTransportError as exc:
    assert exc.error_kind == "unsupported_transport", f"unexpected kind: {exc.error_kind}"
assert len(tapo_calls) == 0, "Tapo() was called on unrecognized discovery reply!"
assert daemon._auth_circuit_remaining() == 0.0

# 2) Legacy encrypt_type-3 discovery reply (-40413) -> fail closed, NEVER fallback to legacy login
daemon._discover_login_fn = lambda host, port, timeout=6.0: {
    "error_code": -40413,
    "result": {"data": {"encrypt_type": ["3"]}},
}
try:
    daemon._connect()
    raise AssertionError("Expected DiscoveryTransportError on legacy-only discovery reply")
except d.DiscoveryTransportError as exc:
    assert exc.error_kind == "unsupported_transport", f"unexpected kind: {exc.error_kind}"
assert len(tapo_calls) == 0, "Tapo() was called on legacy-only discovery reply!"

# 3) Lockout discovery reply -> trips auth circuit breaker with >= sec_left + 30s, never calls Tapo()
daemon._discover_login_fn = lambda host, port, timeout=6.0: {
    "error_code": -40404,
    "result": {"data": {"sec_left": 1800}},
}
try:
    daemon._connect()
    raise AssertionError("Expected AuthCircuitError on lockout discovery reply")
except d.AuthCircuitError as exc:
    assert exc.code == -40404
    assert exc.cooldown_sec >= 1830.0
assert len(tapo_calls) == 0, "Tapo() was called on lockout discovery reply!"
assert daemon._auth_circuit_remaining() >= 1820.0, "Auth circuit breaker did not trip with lockout cooldown!"

# --- R4b: Capability probe aborts immediately on first auth failure ---
class CapAuthFailTapo(d.MockTapoClient):
    def __init__(self):
        super().__init__("127.0.0.1", 443, mode="ok")
        self.calls = []
    def getMotorCapability(self):
        self.calls.append("getMotorCapability")
        return super().getMotorCapability()
    def getModuleSpec(self):
        self.calls.append("getModuleSpec")
        raise RuntimeError('Error: TPAP_AUTHENTICATION_FAILED, Response: {"error_code": -40418}')
    def getVideoCapability(self):
        self.calls.append("getVideoCapability")
        return super().getVideoCapability()
    def getVideoQualities(self):
        self.calls.append("getVideoQualities")
        return super().getVideoQualities()
    def getAutoTrackTarget(self):
        self.calls.append("getAutoTrackTarget")
        return super().getAutoTrackTarget()
    def getSmartTrackConfig(self):
        self.calls.append("getSmartTrackConfig")
        return super().getSmartTrackConfig()

cap_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443, auth_cooldown_sec=300.0)
fake_client = CapAuthFailTapo()
cap_daemon.tapo = fake_client
try:
    cap_daemon.handle_command({"cmd": "capabilities", "refresh": True})
    raise AssertionError("Expected capabilities probe to abort on auth error")
except Exception as exc:
    is_auth, _ = d.is_auth_error(exc)
    assert is_auth, f"Expected auth error, got: {exc}"
assert fake_client.calls == ["getMotorCapability", "getModuleSpec"], (
    f"Probe did NOT abort on first auth failure! Calls: {fake_client.calls}"
)
assert cap_daemon._auth_circuit_remaining() > 0, "Auth circuit breaker must open on probe auth failure!"
assert cap_daemon.capabilities is None, "Capabilities must not be cached after auth failure!"

# --- R4c: Capability probe swallows ONLY benign unsupported-method errors (-40105/-40210) ---
class BenignUnsupportedTapo(d.MockTapoClient):
    def __init__(self):
        super().__init__("127.0.0.1", 443, mode="ok")
        self.calls = []
    def getVideoCapability(self):
        self.calls.append("getVideoCapability")
        raise RuntimeError('Error: Method does not exist, Response: {"error_code": -40105}')
    def getVideoQualities(self):
        self.calls.append("getVideoQualities")
        raise RuntimeError('Error: METHOD_DO_NOT_EXIST, Response: {"error_code": -40210}')

benign_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443)
benign_client = BenignUnsupportedTapo()
benign_daemon.tapo = benign_client
cap_res = benign_daemon.handle_command({"cmd": "capabilities", "refresh": True})
assert cap_res["ok"] is True
assert cap_res["capabilities"]["videoCapability"]["ok"] is False
assert cap_res["capabilities"]["videoCapability"]["code"] == -40105
assert cap_res["capabilities"]["videoQualities"]["ok"] is False
assert cap_res["capabilities"]["videoQualities"]["code"] == -40210
assert cap_res["capabilities"]["autoTrack"]["ok"] is True
assert cap_res["capabilities"]["smartTrack"]["ok"] is True
assert benign_daemon._auth_circuit_remaining() == 0.0

# --- R4d: -40401 is session-expired (NOT benign unsupported!); -40209 on non-login TPAP call IS benign unsupported ---
assert d.is_benign_unsupported_error(RuntimeError('Response: {"error_code": -40401}')) is False
assert d.is_benign_unsupported_error(RuntimeError('Response: {"error_code": -40421}')) is False
assert d.is_benign_unsupported_error(RuntimeError('Response: {"error_code": -40105}')) is True
assert d.is_benign_unsupported_error(RuntimeError('Response: {"error_code": -40210}')) is True
assert d.is_benign_unsupported_error(RuntimeError('Response: {"error_code": -40209}')) is True
assert d.is_benign_unsupported_error(RuntimeError('{"method": "login", "error_code": -40209}')) is False
assert d.is_auth_error(RuntimeError('Response: {"error_code": -40209}'))[0] is False

# --- Generalized credential sourcing: stdin init + TAPO_CLOUD_PASS_CMD ---
cmd_pw = d.fetch_password_from_cmd(f"{sys.executable} -c 'print(\\\"secret-from-cmd\\\")'")
assert cmd_pw == "secret-from-cmd"
init_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443)
init_res = init_daemon.handle_command({"cmd": "init", "connect": False, "cloudPassword": "in-memory-only-secret"})
assert init_res["ok"] is True and init_res["initialized"] is True and init_res["connected"] is False
assert init_daemon._resolve_cloud_password() == "in-memory-only-secret"
init_daemon.handle_command({"cmd": "close"})
assert init_daemon._cloud_password is None

# --- R13: Strict method matching, partial failure & read-back verification ---
# 1) Partial failure: setTargetTrackConfig ok, setSmartTrackConfig fails (-40105)
r13_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443, mock_mode="partial_track_fail")
r13_daemon.handle_command({"cmd": "connect"})
res_partial = r13_daemon.handle_command({"cmd": "set_hw_auto_track", "enabled": False})
assert res_partial["ok"] is False, f"Partial failure must return ok=False: {res_partial}"
assert res_partial["partialFailure"] is True
assert res_partial["verified"] is False
assert res_partial["hwAutoTrack"] is False
assert res_partial["hwSmartTrackPeople"] is True
assert res_partial["writeResults"]["setTargetTrackConfig"]["ok"] is True
assert res_partial["writeResults"]["setSmartTrackConfig"]["ok"] is False
assert "setSmartTrackConfig" in res_partial["switchErrors"]
assert "smartTrackReadBack" in res_partial["switchErrors"]

# 2) Missing method in multipleRequest response -> NOT ok
class MissingMethodTapo(d.MockTapoClient):
    def executeFunction(self, method, params):
        if method == "multipleRequest":
            reqs = params.get("requests", [])
            if any(r.get("method") == "setTargetTrackConfig" for r in reqs):
                # Omit setSmartTrackConfig from response!
                self.auto_track = False
                return [{"method": "setTargetTrackConfig", "error_code": 0}]
        return super().executeFunction(method, params)

r13_missing = d.TapoPTZDaemon(host="127.0.0.1", port=443)
r13_missing.tapo = MissingMethodTapo("127.0.0.1", 443)
res_missing = r13_missing.handle_command({"cmd": "set_hw_auto_track", "enabled": False})
assert res_missing["ok"] is False
assert res_missing["partialFailure"] is True
assert res_missing["writeResults"]["setSmartTrackConfig"]["ok"] is False
assert "Missing response" in res_missing["switchErrors"]["setSmartTrackConfig"]
assert res_missing["hwAutoTrack"] is False
assert res_missing["hwSmartTrackPeople"] is True

# 3) Silent write lie: both writes claim error_code=0, but read-back contradicts target
class SilentLieTapo(d.MockTapoClient):
    def executeFunction(self, method, params):
        if method == "multipleRequest":
            reqs = params.get("requests", [])
            if any(r.get("method") == "setTargetTrackConfig" for r in reqs):
                # Claim success without actually flipping smart_track_people!
                self.auto_track = False
                return [
                    {"method": "setTargetTrackConfig", "error_code": 0},
                    {"method": "setSmartTrackConfig", "error_code": 0},
                ]
        return super().executeFunction(method, params)

r13_lie = d.TapoPTZDaemon(host="127.0.0.1", port=443)
r13_lie.tapo = SilentLieTapo("127.0.0.1", 443)
res_lie = r13_lie.handle_command({"cmd": "set_hw_auto_track", "enabled": False})
assert res_lie["ok"] is False, "Read-back mismatch must fail!"
assert res_lie["verified"] is False
assert res_lie["partialFailure"] is True
assert res_lie["hwAutoTrack"] is False
assert res_lie["hwSmartTrackPeople"] is True
assert "smartTrackReadBack" in res_lie["switchErrors"]

# 4) R3: Independent dual-switch set_hw_auto_track ({autoTrack: True, smartTrackPeople: False}) & single-switch update
r3_dual = d.TapoPTZDaemon(host="127.0.0.1", port=443, mock_mode="ok")
r3_dual.handle_command({"cmd": "connect"})
res_indep = r3_dual.handle_command({"cmd": "set_hw_auto_track", "autoTrack": True, "smartTrackPeople": False})
assert res_indep["ok"] is True, f"Independent dual-switch write failed: {res_indep}"
assert res_indep["verified"] is True
assert res_indep["hwAutoTrack"] is True
assert res_indep["hwSmartTrackPeople"] is False
assert r3_dual.tapo.auto_track is True
assert r3_dual.tapo.smart_track_people is False

res_single = r3_dual.handle_command({"cmd": "set_hw_auto_track", "autoTrack": False})
assert res_single["ok"] is True
assert res_single["verified"] is True
assert res_single["hwAutoTrack"] is False
assert res_single["hwSmartTrackPeople"] is False
assert list(res_single["writeResults"].keys()) == ["setTargetTrackConfig"]

# --- R5 (Round 3): Scope manual_move / stop detection strictly to motor module ---
assert d.detect_motor_methods(
    None,
    {"alarm": {"methods": ["stop"]}, "motor": {"methods": ["move"]}},
) == (False, False), "Non-motor alarm.stop must NOT set stopSupported=True!"
assert d.detect_motor_methods(
    {"alarm": {"methods": ["stop"]}, "motor": {"methods": ["move"]}},
    None,
) == (False, False), "Non-motor alarm.stop in motor_cap must NOT set stopSupported=True!"
assert d.detect_motor_methods(
    None,
    {
        "function": {
            "module_spec": {
                "alarm": {"methods": ["stop"]},
                "cruise": {"methods": ["stop"]},
                "audio": {"methods": ["stop"]},
                "playback": {"methods": ["stop"]},
                "motor": {"methods": ["move"]},
            }
        }
    },
) == (False, False), "Non-motor alarm/cruise/audio/playback stop must be ignored!"
assert d.detect_motor_methods(
    None,
    {"motor": {"methods": ["move", "manual_move", "stop"]}},
) == (True, True), "Motor manual_move + stop must return (True, True)!"
assert d.detect_motor_methods(
    {"motor": {"methods": ["move", "manual_move", "stop"]}},
    None,
) == (True, True), "Motor cap manual_move + stop must return (True, True)!"

class NonMotorStopTapo(d.MockTapoClient):
    def getMotorCapability(self):
        return {"motor": {"capability": {"methods": ["move"]}}, "error_code": 0}
    def getModuleSpec(self):
        return {
            "alarm": {"methods": ["stop"]},
            "cruise": {"methods": ["stop"]},
            "audio": {"methods": ["stop"]},
            "playback": {"methods": ["stop"]},
            "motor": {"methods": ["move"]},
        }

r5_cap_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443)
r5_cap_daemon.tapo = NonMotorStopTapo("127.0.0.1", 443)
r5_cap_res = r5_cap_daemon.handle_command({"cmd": "capabilities", "refresh": True})
assert r5_cap_res["ok"] is True
assert r5_cap_res["manualMoveSupported"] is False
assert r5_cap_res["stopSupported"] is False

# --- R6 (Round 4): Accept ONLY explicitly affirmative capability values for manual_move / stop ---
assert d.detect_motor_methods(
    {"motor": {"manual_move": {"supported": False}, "stop": None}},
    None,
) == (False, False), "manual_move={supported:False}, stop=None must return (False, False)!"
assert d.detect_motor_methods(
    {"motor": {"manual_move": False, "stop": "0"}},
    None,
) == (False, False), "manual_move=False, stop='0' must return (False, False)!"
assert d.detect_motor_methods(
    {"motor": {"manual_move": 0, "stop": "false"}},
    None,
) == (False, False)
assert d.detect_motor_methods(
    {"motor": {"manual_move": "off", "stop": {"enabled": False}}},
    None,
) == (False, False)
assert d.detect_motor_methods(
    {"motor": {"manual_move": [], "stop": {}}},
    None,
) == (False, False)
assert d.detect_motor_methods(
    {"motor": {"manual_move": {"foo": True}, "stop": 2}},
    None,
) == (False, False)
assert d.detect_motor_methods(
    {"motor": {"manual_move": {"supported": True}, "stop": True}},
    None,
) == (True, True), "manual_move={supported:True}, stop=True must return (True, True)!"
assert d.detect_motor_methods(
    {"motor": {"methods": ["move", "manual_move", "stop"]}},
    None,
) == (True, True), "methods=['move','manual_move','stop'] must return (True, True)!"
assert d.detect_motor_methods(
    {"motor": {"supported_methods": ["move", "manual_move"], "actions": ["stopMove"]}},
    None,
) == (True, True)
assert d.detect_motor_methods(
    {"motor": {"manual_move": 1, "stopMove": "supported"}},
    None,
) == (True, True)
assert d.detect_motor_methods(
    {"motor": {"manual_move": "yes", "stop": {"enabled": "on"}}},
    None,
) == (True, True)

class NegativeCapsTapo(d.MockTapoClient):
    def getMotorCapability(self):
        return {"motor": {"manual_move": {"supported": False}, "stop": None}, "error_code": 0}
    def getModuleSpec(self):
        return {"motor": {"manual_move": False, "stop": "0"}}

r6_neg_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443)
r6_neg_daemon.tapo = NegativeCapsTapo("127.0.0.1", 443)
r6_neg_res = r6_neg_daemon.handle_command({"cmd": "capabilities", "refresh": True})
assert r6_neg_res["ok"] is True
assert r6_neg_res["manualMoveSupported"] is False
assert r6_neg_res["stopSupported"] is False

class AffirmativeCapsTapo(d.MockTapoClient):
    def getMotorCapability(self):
        return {"motor": {"manual_move": {"supported": True}, "stop": True}, "error_code": 0}
    def getModuleSpec(self):
        return {"motor": {}}

r6_pos_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443)
r6_pos_daemon.tapo = AffirmativeCapsTapo("127.0.0.1", 443)
r6_pos_res = r6_pos_daemon.handle_command({"cmd": "capabilities", "refresh": True})
assert r6_pos_res["ok"] is True
assert r6_pos_res["manualMoveSupported"] is True
assert r6_pos_res["stopSupported"] is True

# --- R3 (Round 3): Failed read-back in daemon returns None (never cached booleans) ---
class ReadBackFailTapo(d.MockTapoClient):
    def executeFunction(self, method, params):
        if method == "multipleRequest":
            reqs = params.get("requests", [])
            if any(r.get("method") == "getTargetTrackConfig" for r in reqs):
                raise RuntimeError("Simulated read-back timeout")
        return super().executeFunction(method, params)

r3_rb_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=443)
r3_rb_daemon.tapo = ReadBackFailTapo("127.0.0.1", 443)
r3_rb_res = r3_rb_daemon.handle_command({"cmd": "set_hw_auto_track", "enabled": False})
assert r3_rb_res["ok"] is False
assert r3_rb_res["verified"] is False
assert r3_rb_res["partialFailure"] is True
assert r3_rb_res["hwAutoTrack"] is None
assert r3_rb_res["hwSmartTrackPeople"] is None

# --- R1 / R4 / R9: Strict zero-retry TPAP AES-128-CCM transport below the pytapo/Tpap SDK boundary ---
import json as _json
import socket as _socket
import struct as _struct
import threading as _threading
import time as _time
from Crypto.Cipher import AES as _AES
from pytapo.logger import Logger as _TapoLogger
from pytapo.transport.transport import Transport as _TapoTransport

class StubTpapServer:
    """Real loopback TCP HTTP server speaking Tapo AES-128-CCM TPAP framing."""
    def __init__(self, key: bytes, nonce: bytes):
        self.key = key
        self.nonce = nonce
        self.mode = "drop"  # "drop" | "timeout" | "ok" | "limit" | "redirect" | "empty_response" | "wrong_method" | "missing_error_code"
        self.http_count = 0
        self.requests_received = []
        self.stop_evt = _threading.Event()
        self.sock = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
        self.sock.setsockopt(_socket.SOL_SOCKET, _socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        self.sock.listen(8)
        self.sock.settimeout(0.1)
        self.thread = _threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _decrypt(self, body: bytes):
        seq = _struct.unpack(">I", body[:4])[0]
        n = self.nonce[:8] + _struct.pack(">I", seq & 0xFFFFFFFF)
        c = _AES.new(self.key, _AES.MODE_CCM, nonce=n, mac_len=16)
        plain = c.decrypt_and_verify(body[4:-16], body[-16:])
        return seq, _json.loads(plain)

    def _encrypt(self, seq: int, obj: dict) -> bytes:
        n = self.nonce[:8] + _struct.pack(">I", seq & 0xFFFFFFFF)
        c = _AES.new(self.key, _AES.MODE_CCM, nonce=n, mac_len=16)
        raw = _json.dumps(obj, separators=(",", ":")).encode()
        return _struct.pack(">I", seq & 0xFFFFFFFF) + c.encrypt(raw) + c.digest()

    def _read_http_request(self, conn: _socket.socket):
        conn.settimeout(2.0)
        buf = b""
        while b"\\r\\n\\r\\n" not in buf:
            chunk = conn.recv(4096)
            if not chunk:
                return None, b""
            buf += chunk
        hdr_raw, rest = buf.split(b"\\r\\n\\r\\n", 1)
        hdr_text = hdr_raw.decode("latin1")
        cl = 0
        for line in hdr_text.split("\\r\\n")[1:]:
            if line.lower().startswith("content-length:"):
                cl = int(line.split(":", 1)[1].strip())
        while len(rest) < cl:
            chunk = conn.recv(4096)
            if not chunk:
                break
            rest += chunk
        return hdr_text.split("\\r\\n")[0], rest[:cl]

    def _serve(self):
        while not self.stop_evt.is_set():
            try:
                conn, _ = self.sock.accept()
            except _socket.timeout:
                continue
            except OSError:
                break
            try:
                req_line, body = self._read_http_request(conn)
                if req_line is None:
                    conn.close()
                    continue
                self.http_count += 1
                seq, payload = self._decrypt(body)
                self.requests_received.append((req_line, seq, payload))
                if self.mode == "drop":
                    # Drop TCP connection immediately after receiving motorMove without replying
                    conn.close()
                elif self.mode == "timeout":
                    # Hold connection open past client ReadTimeout without sending any bytes
                    _time.sleep(0.55)
                    conn.close()
                elif self.mode == "redirect":
                    resp = (
                        f"HTTP/1.1 307 Temporary Redirect\\r\\n"
                        f"Location: http://127.0.0.1:{self.port}/redirected\\r\\n"
                        f"Content-Length: 0\\r\\nConnection: close\\r\\n\\r\\n"
                    ).encode("latin1")
                    conn.sendall(resp)
                    conn.close()
                elif self.mode in (
                    "ok",
                    "limit",
                    "empty_response",
                    "wrong_method",
                    "missing_error_code",
                    "stop_wrong_method_motor_cap",
                    "stop_bool_error_code",
                    "stop_nonzero",
                    "stop_ok",
                ):
                    if self.mode == "empty_response":
                        reply_obj = {"error_code": 0, "result": {"responses": [{}]}}
                    elif self.mode == "wrong_method":
                        reply_obj = {
                            "error_code": 0,
                            "result": {
                                "responses": [
                                    {"method": "getDeviceInfo", "error_code": 0, "result": {}}
                                ]
                            },
                        }
                    elif self.mode == "missing_error_code":
                        reply_obj = {
                            "error_code": 0,
                            "result": {
                                "responses": [
                                    {"method": "motorMove", "result": {}}
                                ]
                            },
                        }
                    elif self.mode == "stop_wrong_method_motor_cap":
                        reply_obj = {
                            "error_code": 0,
                            "result": {
                                "responses": [
                                    {"method": "getMotorCapability", "error_code": 0, "result": {}}
                                ]
                            },
                        }
                    elif self.mode == "stop_bool_error_code":
                        reply_obj = {
                            "error_code": 0,
                            "result": {
                                "responses": [
                                    {"method": "stopMove", "error_code": False, "result": {}}
                                ]
                            },
                        }
                    elif self.mode == "stop_nonzero":
                        reply_obj = {
                            "error_code": 0,
                            "result": {
                                "responses": [
                                    {"method": "stopMove", "error_code": -64303, "result": {}}
                                ]
                            },
                        }
                    elif self.mode == "stop_ok":
                        reply_obj = {
                            "error_code": 0,
                            "result": {
                                "responses": [
                                    {"method": "stopMove", "error_code": 0, "result": {}}
                                ]
                            },
                        }
                    else:
                        code = -64304 if self.mode == "limit" else 0
                        reply_obj = {
                            "error_code": 0,
                            "result": {
                                "responses": [
                                    {"method": "motorMove", "error_code": code, "result": {}}
                                ]
                            },
                        }
                    enc = self._encrypt(seq, reply_obj)
                    resp = (
                        f"HTTP/1.1 200 OK\\r\\nContent-Length: {len(enc)}\\r\\n"
                        f"Content-Type: application/octet-stream\\r\\nConnection: close\\r\\n\\r\\n"
                    ).encode("latin1") + enc
                    conn.sendall(resp)
                    conn.close()
            except Exception:
                try:
                    conn.close()
                except Exception:
                    pass

    def close(self):
        self.stop_evt.set()
        try:
            self.sock.close()
        except Exception:
            pass
        self.thread.join(timeout=2.0)

def make_real_tpap_tapo(port: int, key: bytes, nonce: bytes, start_seq: int = 100):
    transport = _TapoTransport(
        host="127.0.0.1",
        controlPort=port,
        user="admin",
        password="test-password",
        logger=_TapoLogger(False, False),
        method="tpap",
    )
    transport.baseUrl = f"http://127.0.0.1:{port}"
    transport.key = key
    transport.nonce = nonce
    transport.stok = "teststok123"
    transport.seq = start_seq
    transport.expiresAt = _time.time() + 3600
    # Ensure _login cannot be silently invoked on a dropped reply
    login_calls = []
    def _forbid_login():
        login_calls.append(1)
        raise AssertionError("TPAP _login() MUST NOT be called to retry a dropped motor.move!")
    transport._login = _forbid_login
    fake_tapo = type("RealTpapTapoStub", (), {"transport": transport, "close": lambda self: None})()
    return fake_tapo, transport, login_calls

test_key = b"0123456789abcdef"
test_nonce = b"abcdefghijkl"
stub = StubTpapServer(test_key, test_nonce)
try:
    # 1) Reply drop (RemoteDisconnected / ConnectionError): MUST send EXACTLY 1 request (0 SDK retries!)
    stub.mode = "drop"
    stub.http_count = 0
    stub.requests_received.clear()
    r1_daemon = d.TapoPTZDaemon(host="127.0.0.1", port=stub.port, unreachable_cooldown_sec=0.1)
    r1_daemon.request_timeout_sec = 0.25
    tapo_obj, tp_obj, login_calls = make_real_tpap_tapo(stub.port, test_key, test_nonce, start_seq=42)
    r1_daemon.tapo = tapo_obj
    res_drop = r1_daemon.handle_command({"cmd": "move", "x": 15, "y": -10})
    assert stub.http_count == 1
    assert len(stub.requests_received) == 1, f"Expected EXACTLY 1 motor request on drop, got {len(stub.requests_received)}"
    assert len(login_calls) == 0, "SDK re-login must NEVER run after post-dispatch drop!"
    assert stub.requests_received[0][1] == 42
    inner_move = stub.requests_received[0][2]["params"]["requests"][0]
    assert inner_move == {"method": "motorMove", "params": {"motor": {"move": {"x_coord": "15", "y_coord": "-10"}}}}
    assert res_drop["ok"] is False
    assert res_drop["dispatched"] is True
    assert res_drop["outcomeUnknown"] is True
    assert res_drop["errorKind"] == "transport_uncertain"

    # 2) ReadTimeout after POST dispatch: MUST send EXACTLY 1 request (0 SDK retries!)
    stub.mode = "timeout"
    stub.http_count = 0
    stub.requests_received.clear()
    r1_to = d.TapoPTZDaemon(host="127.0.0.1", port=stub.port, unreachable_cooldown_sec=0.1)
    r1_to.request_timeout_sec = 0.15
    tapo_obj2, tp_obj2, login_calls2 = make_real_tpap_tapo(stub.port, test_key, test_nonce, start_seq=77)
    r1_to.tapo = tapo_obj2
    res_to = r1_to.handle_command({"cmd": "move", "x": -8, "y": 5})
    assert stub.http_count == 1
    assert len(stub.requests_received) == 1, f"Expected EXACTLY 1 motor request on ReadTimeout, got {len(stub.requests_received)}"
    assert len(login_calls2) == 0
    assert res_to["ok"] is False
    assert res_to["dispatched"] is True
    assert res_to["outcomeUnknown"] is True
    assert res_to["errorKind"] == "transport_uncertain"

    # 3) R4 (Round 3): HTTP 307 Temporary Redirect -> MUST NOT follow redirect, count == 1, outcomeUnknown=True
    stub.mode = "redirect"
    stub.http_count = 0
    stub.requests_received.clear()
    r4_redir = d.TapoPTZDaemon(host="127.0.0.1", port=stub.port, unreachable_cooldown_sec=0.1)
    tapo_redir, tp_redir, login_redir = make_real_tpap_tapo(stub.port, test_key, test_nonce, start_seq=90)
    r4_redir.tapo = tapo_redir
    res_redir = r4_redir.handle_command({"cmd": "move", "x": 10, "y": 0})
    assert stub.http_count == 1, f"Redirect was followed! http_count={stub.http_count}"
    assert len(stub.requests_received) == 1
    assert len(login_redir) == 0
    assert res_redir["ok"] is False
    assert res_redir["dispatched"] is True
    assert res_redir["outcomeUnknown"] is True
    assert res_redir["errorKind"] == "transport_uncertain"
    assert "307" in res_redir["error"]
    assert tp_redir.stok is None, "Session must be dropped on redirect!"

    # 4) R9 (Round 3): Malformed / empty / mismatched motorMove responses -> dispatched=True, outcomeUnknown=True
    for bad_mode in ("empty_response", "wrong_method", "missing_error_code"):
        stub.mode = bad_mode
        stub.http_count = 0
        stub.requests_received.clear()
        r9_d = d.TapoPTZDaemon(host="127.0.0.1", port=stub.port)
        tapo_r9, tp_r9, login_r9 = make_real_tpap_tapo(stub.port, test_key, test_nonce, start_seq=120)
        r9_d.tapo = tapo_r9
        res_bad = r9_d.handle_command({"cmd": "move", "x": 6, "y": -4})
        assert stub.http_count == 1, f"{bad_mode} replayed request!"
        assert len(login_r9) == 0
        assert res_bad["ok"] is False, f"{bad_mode} must NOT succeed: {res_bad}"
        assert res_bad["dispatched"] is True
        assert res_bad["outcomeUnknown"] is True
        assert res_bad["errorKind"] == "transport_uncertain"
        assert "Malformed or mismatched motorMove response" in res_bad["error"]

    # 5) Happy path + limitReached (-64304) through real AES-128-CCM _send_tpap_no_retry
    stub.mode = "ok"
    stub.http_count = 0
    stub.requests_received.clear()
    r1_ok = d.TapoPTZDaemon(host="127.0.0.1", port=stub.port)
    tapo_obj3, tp_obj3, _ = make_real_tpap_tapo(stub.port, test_key, test_nonce, start_seq=200)
    r1_ok.tapo = tapo_obj3
    res_ok = r1_ok.handle_command({"cmd": "move", "x": 12, "y": -5})
    assert res_ok["ok"] is True
    assert res_ok["limitReached"] is False
    assert res_ok["x"] == 12 and res_ok["y"] == -5
    assert tp_obj3.seq == 201
    assert len(stub.requests_received) == 1

    stub.mode = "limit"
    res_lim = r1_ok.handle_command({"cmd": "move", "x": 10, "y": 0})
    assert res_lim["ok"] is True
    assert res_lim["limitReached"] is True
    assert tp_obj3.seq == 202
    assert len(stub.requests_received) == 2

    # 6) R1 (Round 4): stop_move MUST validate matching stopMove entry with explicit int error_code == 0
    for bad_stop_mode in ("stop_wrong_method_motor_cap", "empty_response", "stop_bool_error_code", "stop_nonzero"):
        stub.mode = bad_stop_mode
        stub.http_count = 0
        stub.requests_received.clear()
        r1_stop = d.TapoPTZDaemon(host="127.0.0.1", port=stub.port)
        tapo_st, tp_st, login_st = make_real_tpap_tapo(stub.port, test_key, test_nonce, start_seq=300)
        r1_stop.tapo = tapo_st
        res_stop_bad = r1_stop.handle_command({"cmd": "stop_move"})
        assert stub.http_count == 1
        assert len(login_st) == 0
        assert res_stop_bad["ok"] is False, f"{bad_stop_mode} must NOT return ok=True: {res_stop_bad}"
        assert res_stop_bad.get("stopUnconfirmed") is True, f"{bad_stop_mode} must set stopUnconfirmed=True: {res_stop_bad}"

    # Valid stopMove reply -> ok=True
    stub.mode = "stop_ok"
    stub.http_count = 0
    stub.requests_received.clear()
    r1_stop_ok = d.TapoPTZDaemon(host="127.0.0.1", port=stub.port)
    tapo_st_ok, tp_st_ok, _ = make_real_tpap_tapo(stub.port, test_key, test_nonce, start_seq=320)
    r1_stop_ok.tapo = tapo_st_ok
    res_stop_ok = r1_stop_ok.handle_command({"cmd": "stop_move"})
    assert res_stop_ok["ok"] is True, f"Valid stopMove must succeed: {res_stop_ok}"
    assert "stopUnconfirmed" not in res_stop_ok
finally:
    stub.close()

# Also test R1 through fake SDK executeFunction returning getMotorCapability (error_code: 0) or [{}]
class FakeWrongStopReplyTapo(d.MockTapoClient):
    def __init__(self, reply):
        super().__init__("127.0.0.1", 443, mode="ok")
        self._reply = reply
    def executeFunction(self, method, params):
        if method == "multipleRequest":
            reqs = (params or {}).get("requests", [])
            if any(r.get("method") == "stopMove" for r in reqs):
                return self._reply
        return super().executeFunction(method, params)

for bad_sdk_reply in (
    [{"method": "getMotorCapability", "error_code": 0, "result": {}}],
    [{}],
    [{"method": "stopMove", "error_code": False}],
    [{"method": "stopMove", "result": {}}],
    [{"method": "stopMove", "error_code": -64303}],
):
    r1_sdk = d.TapoPTZDaemon(host="127.0.0.1", port=443)
    r1_sdk.tapo = FakeWrongStopReplyTapo(bad_sdk_reply)
    res_sdk_bad = r1_sdk.handle_command({"cmd": "stop_move"})
    assert res_sdk_bad["ok"] is False, f"Bad SDK reply {bad_sdk_reply} must fail: {res_sdk_bad}"
    assert res_sdk_bad.get("stopUnconfirmed") is True, f"Bad SDK reply {bad_sdk_reply} must set stopUnconfirmed=True: {res_sdk_bad}"

print("PY_UNIT_OK")
`;
  const out = execFileSync(PYTHON_BIN, ['-B', '-c', pyScript], { encoding: 'utf8' });
  assert.equal(out.trim(), 'PY_UNIT_OK');
}

async function runTrackerR5Tests() {
  console.log('=== 2. FrigatePersonTracker NPU Handoff Race & Ownership Tests (R5) ===');

  // R5a. Cancelling during awaited handoff aim NEVER enables HW tracking
  {
    const aimGate = makeDeferred();
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(enabled) {
        setHwCalls.push(!!enabled);
        this.hwAutoTrack = !!enabled;
        this.hwSmartTrackPeople = !!enabled;
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        await aimGate.promise;
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };

    const tracker = new FrigatePersonTracker(mockPtz);
    const startP = tracker.startFollow({ x: 0.75, y: 0.45, handoffToNpu: true });
    await sleep(10);
    assert.equal(tracker.follow?.status, 'npu-handoff');
    assert.equal(setHwCalls.length, 0);

    // Cancel while aimAtPoint is still pending!
    await tracker.stopFollow({ restoreHw: true });
    assert.equal(tracker.follow, null);

    // Now resolve the in-flight aim
    aimGate.resolve();
    await startP;

    assert.equal(setHwCalls.length, 0, 'Cancelling during handoff aim must NEVER call setHwAutoTrack(true)');
    assert.equal(mockPtz.hwAutoTrack, false);
    assert.equal(tracker.follow, null);
  }
  console.log('  [PASS] R5a: Cancelling during awaited handoff aim never enables HW tracking');

  // R5b. Cancelling mid-flight during awaited setHwAutoTrack(true) restores HW tracking back to false
  {
    const hwOnGate = makeDeferred();
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(enabled) {
        setHwCalls.push(!!enabled);
        if (enabled) {
          await hwOnGate.promise;
        }
        this.hwAutoTrack = !!enabled;
        this.hwSmartTrackPeople = !!enabled;
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };

    const tracker = new FrigatePersonTracker(mockPtz);
    const startP = tracker.startFollow({ x: 0.75, y: 0.45, handoffToNpu: true });
    await sleep(10);
    assert.deepEqual(setHwCalls, [true]);

    // Cancel while setHwAutoTrack(true) is in-flight
    const stopP = tracker.stopFollow({ restoreHw: false });
    hwOnGate.resolve();
    await Promise.all([startP, stopP]);

    assert.deepEqual(setHwCalls, [true, false], 'Mid-flight cancel during setHwAutoTrack(true) must restore false');
    assert.equal(mockPtz.hwAutoTrack, false);
    assert.equal(tracker.follow, null);
  }
  console.log('  [PASS] R5b: Cancelling mid-flight during setHwAutoTrack(true) restores HW tracking to false');

  // R5c. Cancelling a completed handoff via BOTH stopFollow() AND manual override stopFollow({ restoreHw: false }) restores false
  for (const restoreHw of [true, false]) {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(enabled) {
        await sleep(10);
        setHwCalls.push(!!enabled);
        this.hwAutoTrack = !!enabled;
        this.hwSmartTrackPeople = !!enabled;
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: ['left:15'], x: -15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };

    const tracker = new FrigatePersonTracker(mockPtz);
    const st = await tracker.startFollow({ x: 0.25, y: 0.45, handoffToNpu: true });
    assert.equal(st.follow?.status, 'npu-handoff');
    assert.equal(mockPtz.hwAutoTrack, true);
    assert.equal(tracker.follow?.handoffEnabledHw, true);
    assert.equal(tracker.follow?.priorHwAutoTrack, false);

    // stopFollow MUST await restoration back to false before resolving!
    await tracker.stopFollow({ restoreHw });
    assert.equal(tracker.follow, null);
    assert.equal(mockPtz.hwAutoTrack, false, `Expected hwAutoTrack=false after stopFollow({ restoreHw: ${restoreHw} })`);
    assert.deepEqual(setHwCalls, [true, false]);
  }
  console.log('  [PASS] R5c: Completed handoff restores hwAutoTrack=false on both stopFollow() and stopFollow({ restoreHw: false })');

  // R5d. Software follow pauses pre-existing hwAutoTrack=true and stopFollow awaits restoration
  {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: true,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(enabled) {
        await sleep(10);
        setHwCalls.push(!!enabled);
        this.hwAutoTrack = !!enabled;
        this.hwSmartTrackPeople = !!enabled;
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: [], x: 0, y: 0, rttMs: 5, transport: 'direct-443' };
      },
    };

    const tracker = new FrigatePersonTracker(mockPtz);
    await tracker.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
    assert.equal(mockPtz.hwAutoTrack, false);
    assert.equal(tracker.follow?.pausedHwTrack, true);

    await tracker.stopFollow({ restoreHw: true });
    assert.equal(mockPtz.hwAutoTrack, true);
    assert.deepEqual(setHwCalls, [false, true]);
  }
  console.log('  [PASS] R5d: Software follow pauses & awaits restoration of pre-existing hwAutoTrack=true');

  // --- R2: NPU handoff must verify aim result before enabling onboard tracking ---
  // R2a. aimAtPoint returns { ok: false, outcomeUnknown: true } -> abort without enabling HW tracking
  {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        return { ok: true, hwAutoTrack: true, hwSmartTrackPeople: true };
      },
      async move() {
        return {
          ok: false,
          dispatched: true,
          outcomeUnknown: true,
          errorKind: 'transport_uncertain',
          transport: 'direct-443',
          error: 'Simulated post-dispatch drop',
        };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    let caught = null;
    try {
      await tracker.startFollow({ x: 0.8, y: 0.5, handoffToNpu: true });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected handoff to fail on outcomeUnknown aim');
    assert.match(caught.message, /Handoff aim unconfirmed/i);
    assert.equal(setHwCalls.length, 0, 'Handoff must NOT enable HW tracking when aim is outcomeUnknown');
    assert.equal(tracker.follow, null, 'Handoff follow state must be cleared on unconfirmed aim');
  }
  console.log('  [PASS] R2a: NPU handoff aborts without enabling HW tracking on outcomeUnknown aim');

  // R2b. aimAtPoint returns { ok: true, coalesced: true } -> abort without enabling HW tracking
  {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        return { ok: true, hwAutoTrack: true, hwSmartTrackPeople: true };
      },
      async move() {
        return { ok: true, moved: [], coalesced: true, x: 15, y: 0, rttMs: 0, transport: 'direct-443' };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    let caught = null;
    try {
      await tracker.startFollow({ x: 0.8, y: 0.5, handoffToNpu: true });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected handoff to fail on coalesced aim');
    assert.match(caught.message, /Handoff aim unconfirmed/i);
    assert.equal(setHwCalls.length, 0, 'Handoff must NOT enable HW tracking when aim was coalesced');
    assert.equal(tracker.follow, null);
  }
  console.log('  [PASS] R2b: NPU handoff aborts without enabling HW tracking on coalesced aim');

  // R2c. aimAtPoint returns centered no-op { ok: true, moved: [] } AND { ok: true, moved: ['right:15'] } -> DOES enable HW tracking
  for (const scenario of [
    { label: 'centered no-op', x: 0.5, y: 0.5, moveResult: null },
    { label: 'confirmed move', x: 0.8, y: 0.5, moveResult: { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 12, transport: 'direct-443' } },
  ]) {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        this.hwAutoTrack = typeof spec === 'boolean' ? spec : (spec.autoTrack ?? this.hwAutoTrack);
        this.hwSmartTrackPeople = typeof spec === 'boolean' ? spec : (spec.smartTrackPeople ?? this.hwSmartTrackPeople);
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return scenario.moveResult || { ok: true, moved: [] };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    const st = await tracker.startFollow({ x: scenario.x, y: scenario.y, handoffToNpu: true });
    assert.equal(st.follow?.status, 'npu-handoff', `Expected npu-handoff for ${scenario.label}`);
    assert.equal(setHwCalls.length, 1, `Expected HW tracking enabled for ${scenario.label}`);
    assert.equal(mockPtz.hwAutoTrack, true);
    assert.equal(mockPtz.hwSmartTrackPeople, true);
  }
  console.log('  [PASS] R2c: NPU handoff enables HW tracking on confirmed move AND centered no-op');

  // --- R3: Dual-switch baseline snapshot, refuse unknown baseline, rollback partial failure, retain ownership ---
  // R3a. Baseline { autoTrack: true, smartTrackPeople: false } -> handoff enables both -> cancel restores { autoTrack: true, smartTrackPeople: false }
  {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        if (typeof spec === 'boolean') {
          this.hwAutoTrack = spec;
          this.hwSmartTrackPeople = spec;
        } else {
          if (typeof spec.autoTrack === 'boolean') this.hwAutoTrack = spec.autoTrack;
          if (typeof spec.smartTrackPeople === 'boolean') this.hwSmartTrackPeople = spec.smartTrackPeople;
        }
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };

    const tracker = new FrigatePersonTracker(mockPtz);
    await tracker.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });
    assert.equal(mockPtz.hwAutoTrack, true);
    assert.equal(mockPtz.hwSmartTrackPeople, true);
    assert.equal(setHwCalls.length, 1);

    await tracker.stopFollow({ restoreHw: true });
    assert.equal(tracker.follow, null);
    assert.equal(mockPtz.hwAutoTrack, true, 'autoTrack must remain true (exact prior baseline)');
    assert.equal(mockPtz.hwSmartTrackPeople, false, 'smartTrackPeople must be restored to false (exact prior baseline)');
    assert.deepEqual(setHwCalls[1], { autoTrack: true, smartTrackPeople: false });
    assert.equal(tracker.pendingHwRestore, null);
    assert.equal(tracker.getState().hwRestorePending, false);
  }
  console.log('  [PASS] R3a: Baseline {autoTrack:true, smartTrackPeople:false} restored accurately on cancel');

  // R3b. Unknown baseline (either switch null after readTrackSwitches) -> handoff refused without mutating either switch
  for (const [initAuto, initSmart] of [[null, false], [false, null], [null, null]]) {
    const setHwCalls = [];
    const moveCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: initAuto,
      hwSmartTrackPeople: initSmart,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        return { ok: true, hwAutoTrack: true, hwSmartTrackPeople: true };
      },
      async move(arg) {
        moveCalls.push(arg);
        return { ok: true, moved: ['right:15'] };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    let caught = null;
    try {
      await tracker.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `Expected unknown baseline (${initAuto}, ${initSmart}) to be refused`);
    assert.match(caught.message, /baseline unknown/i);
    assert.equal(setHwCalls.length, 0, 'Must NOT call setHwAutoTrack when baseline is unknown');
    assert.equal(moveCalls.length, 0, 'Must NOT move camera when handoff baseline is unknown');
    assert.equal(tracker.follow, null);
  }
  console.log('  [PASS] R3b: Unknown baseline (null) refuses NPU handoff without calling setHwAutoTrack');

  // R3c. Partial enable failure -> immediately restores the switch that changed instead of stranding it
  {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        if (spec === true) {
          // Simulate partial failure: autoTrack flipped to true, smartTrackPeople failed and stayed false
          this.hwAutoTrack = true;
          this.hwSmartTrackPeople = false;
          const err = new Error('setSmartTrackConfig failed (-40105)');
          err.partialFailure = true;
          err.hwAutoTrack = true;
          err.hwSmartTrackPeople = false;
          throw err;
        }
        // Rollback of changed switch succeeds
        if (typeof spec === 'object' && typeof spec.autoTrack === 'boolean') {
          this.hwAutoTrack = spec.autoTrack;
        }
        if (typeof spec === 'object' && typeof spec.smartTrackPeople === 'boolean') {
          this.hwSmartTrackPeople = spec.smartTrackPeople;
        }
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    let caught = null;
    try {
      await tracker.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected partial enable failure to throw');
    assert.equal(caught.partialFailure, true);
    assert.equal(setHwCalls.length, 2, 'Must attempt immediate rollback of changed switch');
    assert.deepEqual(setHwCalls[1], { autoTrack: false }, 'Must restore only the switch that changed');
    assert.equal(mockPtz.hwAutoTrack, false, 'Changed switch must NOT be stranded ON');
    assert.equal(mockPtz.hwSmartTrackPeople, false);
    assert.equal(tracker.pendingHwRestore, null);
    assert.equal(tracker.follow, null);
  }
  console.log('  [PASS] R3c: Partial enable failure immediately restores changed switch without stranding it');

  // R3d. Restoration failure -> NOT swallowed, retains pendingHwRestore until verified restored
  {
    let failRestoreCount = 2; // Fail twice: once by throw, once by read-back mismatch; 3rd succeeds!
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        if (spec === true) {
          this.hwAutoTrack = true;
          this.hwSmartTrackPeople = true;
          return { ok: true, verified: true, hwAutoTrack: true, hwSmartTrackPeople: true };
        }
        if (failRestoreCount === 2) {
          failRestoreCount--;
          throw new Error('Simulated transient camera timeout during restore');
        }
        if (failRestoreCount === 1) {
          failRestoreCount--;
          // Read-back mismatch (smartTrackPeople still true instead of false)
          return { ok: false, verified: false, hwAutoTrack: true, hwSmartTrackPeople: true, error: 'read-back mismatch' };
        }
        this.hwAutoTrack = spec.autoTrack;
        this.hwSmartTrackPeople = spec.smartTrackPeople;
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    await tracker.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });

    // 1st stopFollow fails via throw -> MUST propagate and retain pendingHwRestore
    let err1 = null;
    try {
      await tracker.stopFollow({ restoreHw: true });
    } catch (err) {
      err1 = err;
    }
    assert.ok(err1, 'Restoration failure must NOT be swallowed!');
    assert.equal(err1.hwRestorePending, true);
    assert.deepEqual(tracker.pendingHwRestore, { autoTrack: true, smartTrackPeople: false });
    assert.equal(tracker.getState().hwRestorePending, true);

    // 2nd stopFollow fails via unverified read-back -> STILL retained!
    let err2 = null;
    try {
      await tracker.stopFollow({ restoreHw: true });
    } catch (err) {
      err2 = err;
    }
    assert.ok(err2, 'Unverified restore read-back must NOT be swallowed!');
    assert.deepEqual(tracker.pendingHwRestore, { autoTrack: true, smartTrackPeople: false });
    assert.equal(tracker.getState().hwRestorePending, true);

    // 3rd stopFollow succeeds & verifies -> clears pendingHwRestore!
    const st3 = await tracker.stopFollow({ restoreHw: true });
    assert.equal(st3.hwRestorePending, false);
    assert.equal(tracker.pendingHwRestore, null);
    assert.equal(mockPtz.hwAutoTrack, true);
    assert.equal(mockPtz.hwSmartTrackPeople, false);
  }
  console.log('  [PASS] R3d: Restoration failure propagates & retains pendingHwRestore until verified restored');

  // R3e. HomeAssistantPTZ.setHwAutoTrack independent switch calls & read-back verification
  {
    const haPtz = new HomeAssistantPTZ();
    const haCalls = [];
    const haState = {
      'switch.tapo_c660_auto_track': 'off',
      'switch.tapo_c660_smart_track_people': 'on',
    };
    haPtz.haRequest = async (reqPath, payload = null) => {
      haCalls.push({ reqPath, payload });
      if (reqPath === '/api/services/switch/turn_on') {
        const ids = Array.isArray(payload.entity_id) ? payload.entity_id : [payload.entity_id];
        for (const id of ids) haState[id] = 'on';
        return [];
      }
      if (reqPath === '/api/services/switch/turn_off') {
        const ids = Array.isArray(payload.entity_id) ? payload.entity_id : [payload.entity_id];
        for (const id of ids) haState[id] = 'off';
        return [];
      }
      if (reqPath.startsWith('/api/states/')) {
        const id = reqPath.slice('/api/states/'.length);
        return { state: haState[id] };
      }
      throw new Error(`Unexpected HA path ${reqPath}`);
    };
    const res = await haPtz.setHwAutoTrack({ autoTrack: true, smartTrackPeople: false });
    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    assert.equal(res.hwAutoTrack, true);
    assert.equal(res.hwSmartTrackPeople, false);
    assert.equal(haPtz.hwAutoTrack, true);
    assert.equal(haPtz.hwSmartTrackPeople, false);
    assert.ok(haCalls.some((c) => c.reqPath === '/api/services/switch/turn_on' && c.payload.entity_id === 'switch.tapo_c660_auto_track'));
    assert.ok(haCalls.some((c) => c.reqPath === '/api/services/switch/turn_off' && c.payload.entity_id === 'switch.tapo_c660_smart_track_people'));
  }
  console.log('  [PASS] R3e: HomeAssistantPTZ.setHwAutoTrack toggles independent switches & verifies read-back');

  // Preset: HomeAssistantPTZ.moveToPreset only calls select_option for names HA lists
  {
    const haPtz = new HomeAssistantPTZ();
    const calls = [];
    haPtz.haRequest = async (reqPath, payload = null) => {
      calls.push({ reqPath, payload });
      if (reqPath === '/api/states/select.tapo_c660_move_to_preset') {
        return { state: 'unknown', attributes: { options: ['Overview', 7, null] } };
      }
      if (reqPath === '/api/services/select/select_option') return [];
      throw new Error(`Unexpected HA path ${reqPath}`);
    };
    assert.deepEqual(await haPtz.readPresetNames(), ['Overview']);

    calls.length = 0;
    const unknown = await haPtz.moveToPreset('Garage');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.unknownPreset, true);
    assert.ok(!calls.some((c) => c.reqPath.startsWith('/api/services/')), 'unknown preset must not call HA services');

    calls.length = 0;
    const cancelled = await haPtz.moveToPreset('Overview', { isCancelled: () => true });
    assert.equal(cancelled.cancelled, true);
    assert.ok(!calls.some((c) => c.reqPath.startsWith('/api/services/')), 'cancelled preset must not call HA services');

    calls.length = 0;
    const ok = await haPtz.moveToPreset('Overview');
    assert.equal(ok.ok, true);
    assert.equal(ok.preset, 'Overview');
    const svc = calls.filter((c) => c.reqPath.startsWith('/api/services/'));
    assert.deepEqual(svc, [{
      reqPath: '/api/services/select/select_option',
      payload: { entity_id: 'select.tapo_c660_move_to_preset', option: 'Overview' },
    }]);

    // select_option timeout: HA may still run it, so the outcome is unknown rather than failed
    haPtz.haRequest = async (reqPath) => {
      if (reqPath.startsWith('/api/states/')) return { state: 'unknown', attributes: { options: ['Overview'] } };
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const timedOut = await haPtz.moveToPreset('Overview');
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.outcomeUnknown, true);

    // Unavailable entity keeps its options in HA, but select_option would silently do nothing
    haPtz.haRequest = async (reqPath, payload = null) => {
      calls.push({ reqPath, payload });
      if (reqPath.startsWith('/api/states/')) return { state: 'unavailable', attributes: { options: ['Overview'] } };
      return [];
    };
    calls.length = 0;
    await assert.rejects(haPtz.readPresetNames(), /unavailable/);
    await assert.rejects(haPtz.moveToPreset('Overview'), /unavailable/);
    assert.ok(!calls.some((c) => c.reqPath.startsWith('/api/services/')), 'unavailable preset entity must not call HA services');

    const prefixed = new HomeAssistantPTZ({ entityPrefix: 'yard_cam' });
    assert.equal(prefixed.presetSelectEntity, 'select.yard_cam_move_to_preset');
  }
  console.log('  [PASS] Preset: HomeAssistantPTZ.moveToPreset validates name against HA select options');

  // R3f (Round 3): Real HomeAssistantPTZ adapter with stubbed haRequest — read-back failure NEVER returns cached booleans
  {
    // Sub-case 1: Enabling succeeds in HA, read-back fails once, then recovers on rollback -> HW restored cleanly
    const haPtz1 = new HomeAssistantPTZ();
    const haState1 = {
      'switch.tapo_c660_auto_track': 'off',
      'switch.tapo_c660_smart_track_people': 'off',
      'number.tapo_c660_movement_angle': '20',
    };
    let failGetRemaining = 0;
    haPtz1.haRequest = async (reqPath, payload = null) => {
      if (reqPath === '/api/services/switch/turn_on') {
        const ids = Array.isArray(payload.entity_id) ? payload.entity_id : [payload.entity_id];
        for (const id of ids) haState1[id] = 'on';
        // Next 2 GET read-backs fail!
        failGetRemaining = 2;
        return [];
      }
      if (reqPath === '/api/services/switch/turn_off') {
        const ids = Array.isArray(payload.entity_id) ? payload.entity_id : [payload.entity_id];
        for (const id of ids) haState1[id] = 'off';
        return [];
      }
      if (reqPath === '/api/services/number/set_value') {
        haState1['number.tapo_c660_movement_angle'] = String(payload.value);
        return [];
      }
      if (reqPath === '/api/services/button/press') {
        return [];
      }
      if (reqPath.startsWith('/api/states/')) {
        if (failGetRemaining > 0) {
          failGetRemaining--;
          throw new Error('Simulated HA GET 503 during read-back');
        }
        const id = reqPath.slice('/api/states/'.length);
        return { state: haState1[id] };
      }
      throw new Error(`Unexpected HA path ${reqPath}`);
    };

    // Verify readTrackSwitches sets null (never stale cache) on error or 'unavailable'
    const initRead = await haPtz1.readTrackSwitches();
    assert.equal(initRead.hwAutoTrack, false);
    assert.equal(initRead.hwSmartTrackPeople, false);
    haState1['switch.tapo_c660_auto_track'] = 'unavailable';
    const unavailRead = await haPtz1.readTrackSwitches();
    assert.equal(unavailRead.hwAutoTrack, null, 'unavailable switch must read as null, never cached false');
    assert.equal(haPtz1.hwAutoTrack, null);
    haState1['switch.tapo_c660_auto_track'] = 'off';

    const tracker1 = new FrigatePersonTracker(haPtz1);
    let err1 = null;
    try {
      await tracker1.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });
    } catch (err) {
      err1 = err;
    }
    assert.ok(err1, 'Expected handoff to fail when read-back failed');
    assert.equal(haState1['switch.tapo_c660_auto_track'], 'off', 'Tracker MUST restore auto_track to off instead of leaving HW enabled');
    assert.equal(haState1['switch.tapo_c660_smart_track_people'], 'off', 'Tracker MUST restore smart_track_people to off');
    assert.equal(tracker1.getState().hwRestorePending, false);
    assert.equal(tracker1.follow, null);

    // Sub-case 2: Enabling succeeds in HA, read-back fails AND stays broken during rollback -> hwRestorePending MUST stay true!
    const haPtz2 = new HomeAssistantPTZ();
    const haState2 = {
      'switch.tapo_c660_auto_track': 'off',
      'switch.tapo_c660_smart_track_people': 'off',
      'number.tapo_c660_movement_angle': '20',
    };
    let readBackBroken = false;
    haPtz2.haRequest = async (reqPath, payload = null) => {
      if (reqPath === '/api/services/switch/turn_on') {
        const ids = Array.isArray(payload.entity_id) ? payload.entity_id : [payload.entity_id];
        for (const id of ids) haState2[id] = 'on';
        readBackBroken = true;
        return [];
      }
      if (reqPath === '/api/services/switch/turn_off') {
        const ids = Array.isArray(payload.entity_id) ? payload.entity_id : [payload.entity_id];
        for (const id of ids) haState2[id] = 'off';
        return [];
      }
      if (reqPath === '/api/services/number/set_value') {
        haState2['number.tapo_c660_movement_angle'] = String(payload.value);
        return [];
      }
      if (reqPath === '/api/services/button/press') {
        return [];
      }
      if (reqPath.startsWith('/api/states/')) {
        if (readBackBroken) {
          throw new Error('Simulated persistent HA GET failure');
        }
        const id = reqPath.slice('/api/states/'.length);
        return { state: haState2[id] };
      }
      throw new Error(`Unexpected HA path ${reqPath}`);
    };

    const tracker2 = new FrigatePersonTracker(haPtz2);
    let err2 = null;
    try {
      await tracker2.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });
    } catch (err) {
      err2 = err;
    }
    assert.ok(err2, 'Expected handoff to fail on persistent read-back failure');
    assert.equal(err2.hwRestorePending, true);
    assert.equal(haPtz2.hwAutoTrack, null, 'Failed read-back must set hwAutoTrack=null, never cached boolean');
    assert.equal(haPtz2.hwSmartTrackPeople, null, 'Failed read-back must set hwSmartTrackPeople=null');
    assert.equal(tracker2.getState().hwRestorePending, true, 'Must retain hwRestorePending=true until BOTH switches verified restored');
    assert.deepEqual(tracker2.pendingHwRestore, { autoTrack: false, smartTrackPeople: false });

    // Once read-back recovers, restorePendingHwSwitches verifies both and clears hwRestorePending
    readBackBroken = false;
    const st2 = await tracker2.restorePendingHwSwitches();
    assert.equal(st2.hwRestorePending, false);
    assert.equal(tracker2.pendingHwRestore, null);
    assert.equal(haState2['switch.tapo_c660_auto_track'], 'off');
    assert.equal(haState2['switch.tapo_c660_smart_track_people'], 'off');
  }
  console.log('  [PASS] R3f: Real HomeAssistantPTZ read-back failure never returns cached booleans & tracker restores or retains hwRestorePending');

  // R6 (Round 3): aimAtPoint returning { ok: true, limitReached: true } aborts NPU handoff without enabling HW tracking
  {
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        return { ok: true, verified: true, hwAutoTrack: true, hwSmartTrackPeople: true };
      },
      async move() {
        return { ok: true, moved: ['right:20'], limitReached: true, x: 20, y: 0, rttMs: 12, transport: 'direct-443' };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    let caught = null;
    try {
      await tracker.startFollow({ x: 0.85, y: 0.5, handoffToNpu: true });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected handoff to abort when aim hits motor travel limit');
    assert.match(caught.message, /Handoff aim unconfirmed/i);
    assert.match(caught.message, /limit/i);
    assert.equal(setHwCalls.length, 0, 'Must NOT enable HW tracking when aim returns limitReached=true');
    assert.equal(tracker.follow, null);
  }
  console.log('  [PASS] R6: NPU handoff aborts cleanly without enabling HW tracking on limitReached=true');

  // R7 (Round 3): Fresh readTrackSwitches when taking ownership — external HA change between sessions is captured & restored
  {
    let externalAuto = false;
    let externalSmart = false;
    let readCount = 0;
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        readCount++;
        this.hwAutoTrack = externalAuto;
        this.hwSmartTrackPeople = externalSmart;
        return { hwAutoTrack: externalAuto, hwSmartTrackPeople: externalSmart };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        if (typeof spec === 'boolean') {
          externalAuto = spec;
          externalSmart = spec;
        } else {
          if (typeof spec.autoTrack === 'boolean') externalAuto = spec.autoTrack;
          if (typeof spec.smartTrackPeople === 'boolean') externalSmart = spec.smartTrackPeople;
        }
        this.hwAutoTrack = externalAuto;
        this.hwSmartTrackPeople = externalSmart;
        return { ok: true, verified: true, hwAutoTrack: externalAuto, hwSmartTrackPeople: externalSmart };
      },
      async move() {
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };

    const tracker = new FrigatePersonTracker(mockPtz);

    // Session 1: starts at { false, false } -> enables both -> stops & restores { false, false }
    await tracker.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });
    assert.equal(readCount, 1);
    await tracker.stopFollow({ restoreHw: true });
    assert.equal(externalAuto, false);
    assert.equal(externalSmart, false);

    // External change in HA between sessions (mockPtz cached props are still stale false/false!)
    externalAuto = true;
    externalSmart = false;
    assert.equal(mockPtz.hwAutoTrack, false, 'Cached value is deliberately stale before session 2');

    // Session 2: MUST call readTrackSwitches() afresh, capture { true, false }, and restore { true, false } on stop!
    await tracker.startFollow({ x: 0.75, y: 0.5, handoffToNpu: true });
    assert.equal(readCount, 2, 'Session 2 must read live switches afresh when taking ownership');
    assert.equal(externalAuto, true);
    assert.equal(externalSmart, true);

    await tracker.stopFollow({ restoreHw: true });
    assert.equal(externalAuto, true, 'Session 2 stop must restore fresh baseline autoTrack=true');
    assert.equal(externalSmart, false, 'Session 2 stop must restore fresh baseline smartTrackPeople=false');
    assert.deepEqual(setHwCalls[setHwCalls.length - 1], { autoTrack: true, smartTrackPeople: false });
  }
  console.log('  [PASS] R7: Fresh switch read on new ownership captures external HA changes and restores fresh baseline');

  // R8 (Round 3): Software follow dual-switch baseline, partial baseline protection, partial write rollback & restore verification
  {
    // R8a. Partial baseline ({ autoTrack: true, smartTrackPeople: null }) -> ONLY pauses autoTrack, never mutates unknown switch, restores autoTrack on stop
    const setHwCalls1 = [];
    const mockPtz1 = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: null,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls1.push(spec);
        assert.equal(typeof spec, 'object', 'Must NOT send boolean false to blindly mutate unknown switch');
        assert.equal(Object.prototype.hasOwnProperty.call(spec, 'smartTrackPeople'), false, 'Must NEVER mutate unknown smartTrackPeople switch');
        this.hwAutoTrack = spec.autoTrack;
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: null };
      },
      async move() {
        return { ok: true, moved: [] };
      },
    };
    const tracker1 = new FrigatePersonTracker(mockPtz1);
    await tracker1.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
    assert.deepEqual(setHwCalls1, [{ autoTrack: false }]);
    assert.equal(mockPtz1.hwAutoTrack, false);
    assert.equal(mockPtz1.hwSmartTrackPeople, null);

    await tracker1.stopFollow({ restoreHw: true });
    assert.deepEqual(setHwCalls1, [{ autoTrack: false }, { autoTrack: true }]);
    assert.equal(mockPtz1.hwAutoTrack, true);
    assert.equal(tracker1.getState().hwRestorePending, false);

    // R8b. Partial write failure during software follow pause -> NOT swallowed, rolls back changed switch!
    const setHwCalls2 = [];
    const mockPtz2 = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: true,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls2.push(spec);
        if (spec === false) {
          // Simulate partial failure: autoTrack disabled to false, smartTrackPeople stayed true
          this.hwAutoTrack = false;
          this.hwSmartTrackPeople = true;
          return {
            ok: false,
            verified: false,
            partialFailure: true,
            hwAutoTrack: false,
            hwSmartTrackPeople: true,
            error: 'setSmartTrackConfig failed during pause',
          };
        }
        if (typeof spec === 'object' && typeof spec.autoTrack === 'boolean') {
          this.hwAutoTrack = spec.autoTrack;
        }
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: [] };
      },
    };
    const tracker2 = new FrigatePersonTracker(mockPtz2);
    let pauseErr = null;
    try {
      await tracker2.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
    } catch (err) {
      pauseErr = err;
    }
    assert.ok(pauseErr, 'Partial write failure during software follow pause must NOT be swallowed');
    assert.equal(tracker2.follow, null, 'Software follow must not start after failed pause');
    assert.deepEqual(setHwCalls2, [false, { autoTrack: true }], 'Must roll back only the switch that changed');
    assert.equal(mockPtz2.hwAutoTrack, true);
    assert.equal(mockPtz2.hwSmartTrackPeople, true);
    assert.equal(tracker2.getState().hwRestorePending, false);

    // R8c. Software follow stopFollow restore failure retains pendingHwRestore until verified restored
    let failRestore = true;
    const setHwCalls3 = [];
    const mockPtz3 = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls3.push(spec);
        if (spec && typeof spec === 'object' && spec.autoTrack === false && !Object.prototype.hasOwnProperty.call(spec, 'smartTrackPeople')) {
          this.hwAutoTrack = false;
          return { ok: true, verified: true, hwAutoTrack: false, hwSmartTrackPeople: false };
        }
        if (failRestore) {
          failRestore = false;
          return { ok: false, verified: false, hwAutoTrack: null, hwSmartTrackPeople: null, error: 'restore read-back failed' };
        }
        this.hwAutoTrack = spec.autoTrack;
        this.hwSmartTrackPeople = spec.smartTrackPeople;
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        return { ok: true, moved: [] };
      },
    };
    const tracker3 = new FrigatePersonTracker(mockPtz3);
    await tracker3.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
    assert.deepEqual(setHwCalls3, [{ autoTrack: false }]);

    let restErr = null;
    try {
      await tracker3.stopFollow({ restoreHw: true });
    } catch (err) {
      restErr = err;
    }
    assert.ok(restErr, 'Software follow restore failure must NOT be swallowed');
    assert.equal(tracker3.getState().hwRestorePending, true);
    assert.deepEqual(tracker3.pendingHwRestore, { autoTrack: true, smartTrackPeople: false });

    const finalSt = await tracker3.stopFollow({ restoreHw: true });
    assert.equal(finalSt.hwRestorePending, false);
    assert.equal(mockPtz3.hwAutoTrack, true);
    assert.equal(mockPtz3.hwSmartTrackPeople, false);
  }
  console.log('  [PASS] R8: Software follow partial baseline, partial write rollback & verified restoration');

  // --- R5 (Round 4): Preserve prior software follow's rollback ownership across switch to NPU handoff ---
  {
    // R5-R4a: Both switches start true -> software follow pauses both to false -> switch to NPU handoff ->
    // cancel via stopFollow() while handoff aim is pending -> BOTH switches restored back to true!
    const aimGate = makeDeferred();
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: true,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        if (typeof spec === 'boolean') {
          this.hwAutoTrack = spec;
          this.hwSmartTrackPeople = spec;
        } else {
          if (typeof spec.autoTrack === 'boolean') this.hwAutoTrack = spec.autoTrack;
          if (typeof spec.smartTrackPeople === 'boolean') this.hwSmartTrackPeople = spec.smartTrackPeople;
        }
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        await aimGate.promise;
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };

    const tracker = new FrigatePersonTracker(mockPtz);
    // Start software follow (centered x=0.5, y=0.5 so no move blocks)
    await tracker.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
    assert.equal(mockPtz.hwAutoTrack, false);
    assert.equal(mockPtz.hwSmartTrackPeople, false);
    assert.equal(tracker.follow?.pausedHwTrack, true);

    // Switch directly into NPU handoff while aim is gated/pending
    const handoffP = tracker.startFollow({ x: 0.8, y: 0.45, handoffToNpu: true });
    await sleep(10);
    assert.equal(tracker.follow?.status, 'npu-handoff');
    assert.equal(tracker.follow?.pausedHwTrack, true, 'Prior software follow pausedHwTrack must be preserved');
    assert.deepEqual(tracker.follow?.priorHwSwitches, { autoTrack: true, smartTrackPeople: true });

    // Cancel via stopFollow() while handoff aim is still pending!
    const stopSt = await tracker.stopFollow();
    assert.equal(stopSt.follow, null);
    assert.equal(stopSt.hwRestorePending, false);
    assert.equal(mockPtz.hwAutoTrack, true, 'autoTrack must be restored back to true');
    assert.equal(mockPtz.hwSmartTrackPeople, true, 'smartTrackPeople must be restored back to true');
    assert.deepEqual(setHwCalls, [false, true]);

    // Resolving the stale aim afterwards must NOT touch switches or restart follow
    aimGate.resolve();
    await handoffP;
    assert.equal(tracker.follow, null);
    assert.equal(mockPtz.hwAutoTrack, true);
    assert.equal(mockPtz.hwSmartTrackPeople, true);
    assert.deepEqual(setHwCalls, [false, true]);

    // R5-R4b: Same switch to NPU handoff, cancel while aim pending when restore FAILS ->
    // retains hwRestorePending=true with target { autoTrack: true, smartTrackPeople: true } until verified restored!
    const aimGate2 = makeDeferred();
    let failRestoreOnce = true;
    const mockPtz2 = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: true,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        if (spec === false) {
          this.hwAutoTrack = false;
          this.hwSmartTrackPeople = false;
          return { ok: true, verified: true, hwAutoTrack: false, hwSmartTrackPeople: false };
        }
        if (failRestoreOnce) {
          failRestoreOnce = false;
          throw new Error('Simulated restore failure during handoff cancel');
        }
        this.hwAutoTrack = typeof spec === 'boolean' ? spec : (spec.autoTrack ?? this.hwAutoTrack);
        this.hwSmartTrackPeople = typeof spec === 'boolean' ? spec : (spec.smartTrackPeople ?? this.hwSmartTrackPeople);
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        await aimGate2.promise;
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };

    const tracker2 = new FrigatePersonTracker(mockPtz2);
    await tracker2.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
    assert.equal(mockPtz2.hwAutoTrack, false);
    assert.equal(mockPtz2.hwSmartTrackPeople, false);

    const handoffP2 = tracker2.startFollow({ x: 0.8, y: 0.45, handoffToNpu: true });
    await sleep(10);

    let cancelErr = null;
    try {
      await tracker2.stopFollow();
    } catch (err) {
      cancelErr = err;
    }
    assert.ok(cancelErr, 'Restore failure during handoff cancel must NOT be swallowed');
    assert.equal(cancelErr.hwRestorePending, true);
    assert.equal(tracker2.getState().hwRestorePending, true);
    assert.deepEqual(tracker2.pendingHwRestore, { autoTrack: true, smartTrackPeople: true });

    aimGate2.resolve();
    await handoffP2;
    assert.equal(tracker2.getState().hwRestorePending, true);
    assert.deepEqual(tracker2.pendingHwRestore, { autoTrack: true, smartTrackPeople: true });

    const recoveredSt = await tracker2.stopFollow();
    assert.equal(recoveredSt.hwRestorePending, false);
    assert.equal(tracker2.pendingHwRestore, null);
    assert.equal(mockPtz2.hwAutoTrack, true);
    assert.equal(mockPtz2.hwSmartTrackPeople, true);

    // R5-R4c: Switch from software follow to NPU handoff when aim is unconfirmed ->
    // MUST restore prior { autoTrack: true, smartTrackPeople: true } (and retain pendingHwRestore if restore fails)!
    for (const badAim of [
      { ok: true, moved: [], coalesced: true },
      { ok: false, outcomeUnknown: true, error: 'dropped reply' },
      { ok: true, moved: ['right:15'], limitReached: true },
    ]) {
      const mockPtz3 = {
        busy: false,
        hwAutoTrack: true,
        hwSmartTrackPeople: true,
        async readTrackSwitches() {
          return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
        },
        async setHwAutoTrack(spec) {
          this.hwAutoTrack = typeof spec === 'boolean' ? spec : (spec.autoTrack ?? this.hwAutoTrack);
          this.hwSmartTrackPeople = typeof spec === 'boolean' ? spec : (spec.smartTrackPeople ?? this.hwSmartTrackPeople);
          return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
        },
        async move() {
          return badAim;
        },
      };
      const tracker3 = new FrigatePersonTracker(mockPtz3);
      await tracker3.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
      assert.equal(mockPtz3.hwAutoTrack, false);
      assert.equal(mockPtz3.hwSmartTrackPeople, false);

      let aimErr = null;
      try {
        await tracker3.startFollow({ x: 0.8, y: 0.45, handoffToNpu: true });
      } catch (err) {
        aimErr = err;
      }
      assert.ok(aimErr, 'Expected unconfirmed handoff aim to throw');
      assert.equal(tracker3.follow, null);
      assert.equal(mockPtz3.hwAutoTrack, true, 'Unconfirmed handoff aim must restore prior autoTrack=true');
      assert.equal(mockPtz3.hwSmartTrackPeople, true, 'Unconfirmed handoff aim must restore prior smartTrackPeople=true');
      assert.equal(tracker3.getState().hwRestorePending, false);
    }
  }
  console.log('  [PASS] R5 (Round 4): Switch from software follow to NPU handoff preserves rollback ownership across pending cancel, restore failure & unconfirmed aim');
}

async function runRound5Tests() {
  console.log('=== 2c. Round 5 Surgical Fix Unit Tests (R1, R2, R3, R4, R6, R7) ===');

  // R1a: HomeAssistantPTZ.move checks isCancelled before _ensureAngle and before EACH button/press
  {
    const haPtz = new HomeAssistantPTZ();
    const haCalls = [];
    let cancelled = false;
    haPtz.haRequest = async (reqPath, payload = null) => {
      haCalls.push({ reqPath, payload });
      if (reqPath === '/api/services/number/set_value') {
        // Cancel while angle update is in flight -> button/press MUST NOT run!
        cancelled = true;
      }
      return [];
    };
    const res = await haPtz.move({
      xDeg: 20,
      yDeg: 0,
      isCancelled: () => cancelled,
    });
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(res.transport, 'ha-fallback');
    assert.deepEqual(res.moved, []);
    assert.equal(
      haCalls.filter((c) => c.reqPath === '/api/services/button/press').length,
      0,
      'HA button/press MUST NOT fire after isCancelled flips true during _ensureAngle'
    );

    // Also test pan+tilt different angles: cancel after pan press -> tilt MUST NOT run
    const haPtz2 = new HomeAssistantPTZ();
    const haCalls2 = [];
    let cancelled2 = false;
    haPtz2.lastAngle = 20;
    haPtz2.haRequest = async (reqPath, payload = null) => {
      haCalls2.push({ reqPath, payload });
      if (reqPath === '/api/services/button/press' && payload?.entity_id === 'button.tapo_c660_move_right') {
        cancelled2 = true;
      }
      return [];
    };
    const res2 = await haPtz2.move({
      panDir: 'right',
      panDeg: 20,
      tiltDir: 'up',
      tiltDeg: 10,
      isCancelled: () => cancelled2,
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.cancelled, true);
    assert.equal(res2.transport, 'ha-fallback');
    assert.equal(
      haCalls2.some((c) => c.payload?.entity_id === 'button.tapo_c660_move_up'),
      false,
      'Second axis tilt button/press MUST NOT fire after cancel'
    );
  }

  // R1b: DirectTapoPTZ checks isCancelled before direct dispatch AND before delegating to fallbackPtz
  {
    let cancelled = false;
    const fb = makeMockFallback();
    const ptz = new DirectTapoPTZ({
      host: '127.0.0.1',
      fallbackPtz: fb,
    });
    ptz._sendDaemon = async () => {
      // Simulate pre-dispatch failure while caller cancels -> fallbackPtz MUST NOT be called!
      cancelled = true;
      return { ok: false, dispatched: false, errorKind: 'unreachable', error: 'refused' };
    };
    const res = await ptz.move({ xDeg: 15, yDeg: 0, isCancelled: () => cancelled });
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(fb.moves.length, 0, 'fallbackPtz.move MUST NOT be invoked when cancelled before fallback');
  }
  console.log('  [PASS] R1: isCancelled stops DirectTapoPTZ & HomeAssistantPTZ before fallback and button/press');

  // R4: FrigatePersonTracker.aimAtPoint aborts after stopFollow and passes isCancelled to ptz.move
  {
    const stopGate = makeDeferred();
    let cancelled = false;
    const moves = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: false,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: false, hwSmartTrackPeople: false };
      },
      async setHwAutoTrack() {
        return { ok: true, verified: true, hwAutoTrack: false, hwSmartTrackPeople: false };
      },
      async move(arg) {
        moves.push(arg);
        if (arg?.isCancelled?.()) return { ok: false, cancelled: true, moved: [] };
        return { ok: true, moved: ['right:20'], x: arg.xDeg, y: arg.yDeg };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    tracker.follow = {
      id: 'p1',
      label: 'person',
      status: 'locked',
      pausedHwTrack: false,
      handoffEnabledHw: false,
      hwRestored: false,
      hwRestorePromise: stopGate.promise,
    };
    const aimP = tracker.aimAtPoint(0.85, 0.5, true, { isCancelled: () => cancelled });
    await sleep(5);
    cancelled = true;
    stopGate.resolve({ ok: true, restored: false });
    const aimRes = await aimP;
    assert.equal(aimRes.ok, false);
    assert.equal(aimRes.cancelled, true);
    assert.equal(moves.length, 0, 'ptz.move MUST NOT run when aimAtPoint is cancelled during stopFollow');

    // Also verify isCancelled is forwarded to ptz.move when not yet cancelled before move
    let passedFn = null;
    mockPtz.move = async (arg) => {
      passedFn = arg.isCancelled;
      return { ok: false, cancelled: true, moved: [] };
    };
    let checks = 0;
    const resForward = await tracker.aimAtPoint(0.85, 0.5, false, {
      isCancelled: () => (++checks) > 2,
    });
    assert.equal(typeof passedFn, 'function', 'aimAtPoint must forward isCancelled to ptz.move');
    assert.equal(resForward.cancelled, true);
  }
  console.log('  [PASS] R4: aimAtPoint checks isCancelled immediately after stopFollow and forwards to ptz.move');

  // R6: Manual override (stopFollow({ restoreHw: false })) during pending software-follow -> NPU handoff
  // retains paused switch baseline in pendingHwRestore for later explicit stopFollow({ restoreHw: true })
  {
    const aimGate = makeDeferred();
    const setHwCalls = [];
    const mockPtz = {
      busy: false,
      hwAutoTrack: true,
      hwSmartTrackPeople: false,
      async readTrackSwitches() {
        return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async setHwAutoTrack(spec) {
        setHwCalls.push(spec);
        if (typeof spec === 'boolean') {
          this.hwAutoTrack = spec;
          this.hwSmartTrackPeople = spec;
        } else {
          if (typeof spec.autoTrack === 'boolean') this.hwAutoTrack = spec.autoTrack;
          if (typeof spec.smartTrackPeople === 'boolean') this.hwSmartTrackPeople = spec.smartTrackPeople;
        }
        return { ok: true, verified: true, hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople };
      },
      async move() {
        await aimGate.promise;
        return { ok: true, moved: ['right:15'], x: 15, y: 0, rttMs: 10, transport: 'direct-443' };
      },
    };
    const tracker = new FrigatePersonTracker(mockPtz);
    // Start software follow: pauses only autoTrack (true -> false); smartTrackPeople was already false
    await tracker.startFollow({ x: 0.5, y: 0.5, handoffToNpu: false });
    assert.equal(mockPtz.hwAutoTrack, false);
    assert.equal(mockPtz.hwSmartTrackPeople, false);
    assert.equal(tracker.follow?.pausedHwTrack, true);

    // Transition to NPU handoff while aim is pending
    const handoffP = tracker.startFollow({ x: 0.85, y: 0.5, handoffToNpu: true });
    await sleep(10);
    assert.equal(tracker.follow?.status, 'npu-handoff');
    assert.equal(tracker.follow?.pausedHwTrack, true);

    // Manual joystick override cancels with restoreHw: false -> MUST retain paused baseline, NOT restore yet
    const overrideSt = await tracker.stopFollow({ restoreHw: false });
    assert.equal(overrideSt.follow, null);
    assert.equal(overrideSt.hwRestorePending, true);
    assert.deepEqual(tracker.pendingHwRestore, { autoTrack: true }, 'Only paused switch baseline should be retained');
    assert.equal(mockPtz.hwAutoTrack, false, 'Manual override must not immediately restore paused switch');

    // Late aim completion must not touch switches or clear pendingHwRestore
    aimGate.resolve();
    await handoffP;
    assert.deepEqual(tracker.pendingHwRestore, { autoTrack: true });

    // Later explicit stopFollow({ restoreHw: true }) restores originally-enabled autoTrack cleanly!
    const finalSt = await tracker.stopFollow({ restoreHw: true });
    assert.equal(finalSt.hwRestorePending, false);
    assert.equal(tracker.pendingHwRestore, null);
    assert.equal(mockPtz.hwAutoTrack, true);
    assert.equal(mockPtz.hwSmartTrackPeople, false);
    assert.deepEqual(setHwCalls, [{ autoTrack: false }, { autoTrack: true }]);
  }
  console.log('  [PASS] R6: Manual override during pending follow->handoff retains paused switch baseline for later explicit stop');

  // R7: DirectTapoPTZ.stopMove() preserves stopUnconfirmed: true even when supported === false
  {
    const ptz = new DirectTapoPTZ({ host: '127.0.0.1' });
    ptz._sendDaemon = async () => ({
      ok: false,
      errorKind: 'unsupported',
      stopUnconfirmed: true,
      error: 'stop_move unsupported (code=-40105)',
    });
    const res = await ptz.stopMove();
    assert.equal(res.ok, false);
    assert.equal(res.supported, false);
    assert.equal(res.stopUnconfirmed, true, 'DirectTapoPTZ.stopMove must preserve stopUnconfirmed: true when supported === false');

    // Also when errorKind is not unsupported but res.supported === false & stopUnconfirmed === true
    const ptz2 = new DirectTapoPTZ({ host: '127.0.0.1' });
    ptz2._sendDaemon = async () => ({
      ok: false,
      supported: false,
      stopUnconfirmed: true,
      error: 'stop failed',
    });
    const res2 = await ptz2.stopMove();
    assert.equal(res2.ok, false);
    assert.equal(res2.supported, false);
    assert.equal(res2.stopUnconfirmed, true);
  }
  console.log('  [PASS] R7: DirectTapoPTZ.stopMove preserves stopUnconfirmed: true even when supported === false');

  // R2 & R3: Server motor control (zero-delta binary step no-op, stop retry survives mc.gen changes,
  // rejected speed update preserves original deadManDeadlineMs)
  {
    const mc = createMotorControl();
    assert.equal(mc.deadManDeadlineMs, 0);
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
    const fakeClient = { ws: fakeWs, awaitingKey: false, backpressured: false, backpressuredSince: 0, oversizedDrainPending: false };

    let manualMoveImpl = async () => ({ ok: true });
    let stopCalls = 0;
    let stopImpl = async () => {
      stopCalls++;
      return stopCalls === 1 ? { ok: false, error: 'transient' } : { ok: true };
    };
    const fakePtz = {
      stopSupported: true,
      _capabilities: {},
      async move() { return { ok: true, moved: ['right:5'], rttMs: 1 }; },
      async manualMove(xs, ys) { return manualMoveImpl(xs, ys); },
      async stopMove() { return stopImpl(); },
    };
    const fakeTracker = { follow: null, addWsListener: () => () => {}, broadcast() {} };

    const detach = attachControlChannel(fakeClient, {
      ptz: fakePtz,
      tracker: fakeTracker,
      motorControl: mc,
      deadmanMs: 140,
      stopRetryDelayMs: 40,
    });

    try {
      // R3: Start manual_move (ok=true) -> records deadManDeadlineMs
      await msgHandler(JSON.stringify({ type: 'manual_move', xSpeed: 30, ySpeed: 0, reqId: 1 }), false);
      assert.equal(mc.active, true);
      const origDeadline = mc.deadManDeadlineMs;
      assert.ok(origDeadline > Date.now(), 'deadManDeadlineMs must be armed after successful manual_move');

      // Rejected speed update MUST preserve origDeadline without extending it
      await sleep(25);
      manualMoveImpl = async () => ({ ok: false, error: 'busy' });
      await msgHandler(JSON.stringify({ type: 'manual_move', xSpeed: 60, ySpeed: 0, reqId: 2 }), false);
      assert.equal(mc.deadManDeadlineMs, origDeadline, 'Rejected speed update must preserve original deadManDeadlineMs');

      // Successful speed update extends deadManDeadlineMs
      manualMoveImpl = async () => ({ ok: true });
      await msgHandler(JSON.stringify({ type: 'manual_move', xSpeed: 50, ySpeed: 0, reqId: 3 }), false);
      assert.ok(mc.deadManDeadlineMs > origDeadline, 'Successful speed update should refresh deadManDeadlineMs');

      // R2: Zero-delta binary 0x10 frame must NOT increment mc.gen
      const genBeforeZero = mc.gen;
      const zeroFrame = Buffer.from([0x10, 0, 0, 0, 0, 9]);
      await msgHandler(zeroFrame, true);
      assert.equal(mc.gen, genBeforeZero, 'Zero-delta binary 0x10 frame must NOT increment mc.gen');
      const zeroAck = sent.find((m) => m.type === 'ptz_ack' && m.seq === 9);
      assert.equal(zeroAck?.ok, true);
      assert.deepEqual(zeroAck?.moved, []);

      // R2: Stop retry MUST NOT be aborted when mc.gen increments from a discrete step during retry delay
      const stopP = msgHandler(JSON.stringify({ type: 'stop_move', reqId: 4 }), false);
      await sleep(10);
      assert.equal(stopCalls, 1);
      // Fire a discrete binary move while stop_move is waiting to retry -> increments mc.gen!
      await msgHandler(Buffer.from([0x10, 5, 0, 0, 0, 10]), true);
      await stopP;
      assert.equal(stopCalls, 2, 'confirmManualStop retry MUST run even after discrete move incremented mc.gen');
      const stopAck = sent.find((m) => m.type === 'cmd_ack' && m.cmd === 'stop_move' && m.reqId === 4);
      assert.equal(stopAck?.ok, true);
      assert.equal(mc.active, false);
    } finally {
      detach();
    }
  }
  console.log('  [PASS] R2 & R3: Stop retries survive mc.gen changes, zero-delta 0x10 is no-op, rejected speed updates preserve deadManDeadlineMs');
}

async function runR5ActuationGuardTests() {
  console.log('=== 2b. R5 Per-Move Daytime Recheck & Stop-on-First-Uncertain/Limited Tests ===');

  // 1) Daytime rechecked before EACH of the 4 moves when all succeed
  {
    let daytimeChecks = 0;
    const dispatched = [];
    const mockPtz = {
      async move(spec) {
        dispatched.push(spec);
        return { ok: true, x: spec.xDeg, y: spec.yDeg, rttMs: 12, limitReached: false };
      },
    };
    const res = await runActuationSequence(mockPtz, {
      checkDaytime: () => { daytimeChecks++; return { isDaytime: true, label: '12:00 UTC' }; },
      delay: async () => {},
      quiet: true,
    });
    assert.equal(res.liveVerified, true);
    assert.equal(res.commandsAcknowledged, true);
    assert.equal(res.positionUnverified, true, 'Relative moves without encoder/visual readout keep positionUnverified=true');
    assert.equal(daytimeChecks, 4, 'Must recheck daytime immediately before EACH of the 4 moves');
    assert.equal(dispatched.length, 4);
  }

  // 2) Daytime window expires between pan restore and tilt -> stops before tilt with commandsAcknowledged=false, positionUnverified=true
  {
    let daytimeChecks = 0;
    const dispatched = [];
    const mockPtz = {
      async move(spec) {
        dispatched.push(spec);
        return { ok: true, x: spec.xDeg, y: spec.yDeg, rttMs: 12 };
      },
    };
    const res = await runActuationSequence(mockPtz, {
      checkDaytime: () => {
        daytimeChecks++;
        if (daytimeChecks === 3) {
          throw new Error('Outside UTC daytime window (17:00)');
        }
      },
      delay: async () => {},
      quiet: true,
    });
    assert.equal(res.liveVerified, false);
    assert.equal(res.commandsAcknowledged, false);
    assert.equal(res.positionUnverified, true);
    assert.equal(dispatched.length, 2, 'Tilt MUST NOT run after daytime window closes');
  }

  // 3) First move returns limitReached / outcomeUnknown / ok:false -> stops immediately, NEVER proceeds to restore or tilt
  for (const badMove of [
    { ok: true, limitReached: true, rttMs: 10 },
    { ok: false, outcomeUnknown: true, rttMs: 10 },
    { ok: false, error: 'motor error', rttMs: 10 },
  ]) {
    const dispatched = [];
    const mockPtz = {
      async move(spec) {
        dispatched.push(spec);
        return badMove;
      },
    };
    const res = await runActuationSequence(mockPtz, {
      checkDaytime: () => {},
      delay: async () => {},
      quiet: true,
    });
    assert.equal(res.liveVerified, false);
    assert.equal(res.commandsAcknowledged, false);
    assert.equal(res.positionUnverified, true);
    assert.equal(dispatched.length, 1, 'Must stop on FIRST limited/uncertain/failed move without restore or tilt');
  }

  // 4) Pan restore (-10°) returns limitReached or outcomeUnknown -> NEVER proceeds to tilt
  {
    const dispatched = [];
    const mockPtz = {
      async move(spec) {
        dispatched.push(spec);
        if (dispatched.length === 2) {
          return { ok: false, outcomeUnknown: true, error: 'dropped reply on pan restore' };
        }
        return { ok: true, x: spec.xDeg, y: spec.yDeg, rttMs: 10 };
      },
    };
    const res = await runActuationSequence(mockPtz, {
      checkDaytime: () => {},
      delay: async () => {},
      quiet: true,
    });
    assert.equal(res.liveVerified, false);
    assert.equal(res.commandsAcknowledged, false);
    assert.equal(res.positionUnverified, true);
    assert.equal(dispatched.length, 2, 'Must NEVER proceed to tilt after uncertain pan restore');
  }
  console.log('  [PASS] R5 per-move daytime recheck & stop on first limited/uncertain/failed move');
}

async function runUnitAndIntegrationTests() {
  const preExistingDaemonPids = getDaemonPids();
  console.log('=== 1. Offline Unit & Mock-Daemon IPC Integration Tests ===');

  // 1a. Axis sign & clamping tests
  assert.deepEqual(resolveMoveDelta({ xDeg: 10, yDeg: 5 }), { x: 10, y: 5 });
  assert.deepEqual(resolveMoveDelta({ xDeg: -10, yDeg: -5 }), { x: -10, y: -5 });
  assert.deepEqual(resolveMoveDelta({ panDir: 'right', panDeg: 17, tiltDir: 'up', tiltDeg: 9 }), { x: 17, y: 9 });
  assert.deepEqual(resolveMoveDelta({ panDir: 'left', panDeg: 23, tiltDir: 'down', tiltDeg: 11 }), { x: -23, y: -11 });
  assert.deepEqual(
    resolveMoveDelta({ xDeg: 999, yDeg: -999 }, { minX: -120, maxX: 120, minY: -60, maxY: 60 }),
    { x: 120, y: -60 }
  );
  assert.deepEqual(resolveMoveDelta({}), { x: 0, y: 0 });
  console.log('  [PASS] resolveMoveDelta axis signs, 1° precision & clamping');

  // 1a2. Configurable timezone daytime window check (R1)
  assert.equal(getLocalTimeInfo(new Date('2026-12-03T08:59:00Z'), 'UTC').isDaytime, false);
  assert.equal(getLocalTimeInfo(new Date('2026-12-03T09:00:00Z'), 'UTC').isDaytime, true);
  assert.equal(getLocalTimeInfo(new Date('2026-12-03T16:59:00Z'), 'UTC').isDaytime, true);
  assert.equal(getLocalTimeInfo(new Date('2026-12-03T17:00:00Z'), 'UTC').isDaytime, false);
  console.log('  [PASS] R1 configurable timezone 09:00-17:00 daytime window guard');

  // 1b. Full Node <-> Python stdio IPC with mock camera + stopSupported getter + stdin-only secret delivery
  const fb1 = makeMockFallback();
  const testSecret = 'never-in-argv-secret-98765';
  const ptzOk = new DirectTapoPTZ({
    host: '127.0.0.1',
    cloudPassword: testSecret,
    fallbackPtz: fb1,
    daemonArgs: ['--mock', 'ok'],
  });

  try {
    // stopSupported MUST default to false until capability probe confirms real support
    assert.equal(ptzOk.stopSupported, false);

    // R4 helper: warmUp({ probeCapabilities: false }) keeps stopSupported false until probed
    const w0 = await ptzOk.warmUp({ probeCapabilities: false });
    assert.equal(w0.ok, true);
    assert.equal(w0.connected, true);
    assert.equal(w0.transport, 'direct-443');
    const daemonPids = getDaemonPids();
    assert.ok(daemonPids.has(ptzOk._proc.pid), 'cleanup check must see the running mock daemon');
    assert.equal(ptzOk.stopSupported, false, 'stopSupported must stay false when probeCapabilities is false');
    // Verify cloudPassword was NEVER passed in daemon argv!
    assert.equal(ptzOk._proc.spawnargs.join(' ').includes(testSecret), false, 'cloudPassword MUST NEVER appear in daemon argv');

    // Default warmUp() (probeCapabilities=true) lazily populates getCapabilities() once
    const w1 = await ptzOk.warmUp();
    assert.equal(w1.ok, true);
    assert.equal(w1.connected, true);
    assert.equal(w1.transport, 'direct-443');
    assert.equal(w1.stopSupported, true, 'Default warmUp() should lazily populate stopSupported once');
    assert.equal(ptzOk.stopSupported, true);

    // Repeated warmUp is idempotent and non-cold
    const w2 = await ptzOk.warmUp();
    assert.equal(w2.ok, true);
    assert.equal(w2.cold, false);

    // Capabilities + redaction verification (no MAC or device_id leaks)
    const cap = await ptzOk.getCapabilities();
    assert.equal(cap.connected, true);
    assert.equal(cap.transport, 'direct-443');
    assert.deepEqual(cap.motorRange, { minX: -120, maxX: 120, minY: -60, maxY: 60 });
    assert.equal(cap.manualMoveSupported, true);
    assert.equal(cap.stopSupported, true);
    assert.equal(ptzOk.stopSupported, true);
    const serialized = JSON.stringify(cap);
    assert.equal(serialized.includes('AA-BB-CC-DD-EE-FF'), false, 'MAC leaked in capabilities');
    assert.equal(serialized.includes('mock-secret-device-id'), false, 'device_id leaked in capabilities');

    // Simultaneous diagonal move with 1° precision + dynamic y clamping (-60..60)
    const m1 = await ptzOk.move({ xDeg: 17, yDeg: -90 });
    assert.equal(m1.ok, true);
    assert.equal(m1.transport, 'direct-443');
    assert.equal(m1.x, 17);
    assert.equal(m1.y, -60);
    assert.deepEqual(m1.moved, ['right:17', 'down:60']);
    assert.equal(typeof m1.rttMs, 'number');
    assert.equal(fb1.moves.length, 0);

    // Single-flight latest-pending slot coalescing under rapid joystick burst
    const burst = await Promise.all([
      ptzOk.move({ xDeg: 10, yDeg: 0 }),
      ptzOk.move({ xDeg: 11, yDeg: 0 }),
      ptzOk.move({ xDeg: 12, yDeg: 0 }),
      ptzOk.move({ xDeg: 13, yDeg: 0 }),
      ptzOk.move({ xDeg: 14, yDeg: 5 }),
    ]);
    assert.equal(burst[0].ok, true);
    assert.equal(burst[0].coalesced, undefined);
    assert.equal(burst[1].coalesced, true);
    assert.equal(burst[2].coalesced, true);
    assert.equal(burst[3].coalesced, true);
    assert.equal(burst[4].ok, true);
    assert.equal(burst[4].coalesced, undefined);
    assert.equal(burst[4].x, 14);
    assert.equal(burst[4].y, 5);
    assert.equal(ptzOk.busy, false);

    // manualMove + stopMove
    const mm = await ptzOk.manualMove(25, -10);
    assert.equal(mm.ok, true);
    const sm = await ptzOk.stopMove();
    assert.equal(sm.ok, true);

    // Direct track switch read + write with read-back verification (R13) & independent dual-switch write (R3)
    const ts1 = await ptzOk.readTrackSwitches();
    assert.equal(ts1.transport, 'direct-443');
    assert.equal(ts1.hwAutoTrack, true);
    assert.equal(ts1.hwSmartTrackPeople, true);
    const ts2 = await ptzOk.setHwAutoTrack(false);
    assert.equal(ts2.transport, 'direct-443');
    assert.equal(ts2.verified, true);
    assert.equal(ptzOk.hwAutoTrack, false);
    assert.equal(ptzOk.hwSmartTrackPeople, false);
    const ts3 = await ptzOk.setHwAutoTrack({ autoTrack: true, smartTrackPeople: false });
    assert.equal(ts3.transport, 'direct-443');
    assert.equal(ts3.verified, true);
    assert.equal(ptzOk.hwAutoTrack, true);
    assert.equal(ptzOk.hwSmartTrackPeople, false);
  } finally {
    await ptzOk.revoke();
  }
  assert.equal(fb1.revoked, true, 'revoke() should delegate to fallbackPtz');
  console.log('  [PASS] Mock-daemon IPC: warmUp, stopSupported, redacted caps, diagonal move, coalescing, read-back verified switches, revoke');

  // 1b2. stopSupported remains false when camera does not advertise motor.stop (even after warmUp)
  const ptzNoStop = new DirectTapoPTZ({
    host: '127.0.0.1',
    daemonArgs: ['--mock', 'no_stop'],
  });
  try {
    assert.equal(ptzNoStop.stopSupported, false);
    const wns = await ptzNoStop.warmUp();
    assert.equal(wns.ok, true);
    assert.equal(wns.stopSupported, false);
    assert.equal(ptzNoStop.stopSupported, false);
    const cap = await ptzNoStop.getCapabilities();
    assert.equal(cap.stopSupported, false);
    assert.equal(ptzNoStop.stopSupported, false);
  } finally {
    await ptzNoStop.close();
  }
  console.log('  [PASS] R3/R4 stopSupported stays false when camera lacks motor.stop');

  // 1c. Auth circuit breaker + pre-dispatch fallback test
  const fbAuth = makeMockFallback();
  const ptzAuthFail = new DirectTapoPTZ({
    host: '127.0.0.1',
    fallbackPtz: fbAuth,
    daemonArgs: ['--mock', 'auth_fail'],
    authCooldownMs: 60_000,
  });
  try {
    const w = await ptzAuthFail.warmUp();
    assert.equal(w.ok, false);
    assert.equal(w.circuitOpen, true);
    assert.equal(ptzAuthFail.circuitOpen, true);

    // Move while circuit is open MUST immediately use fallbackPtz without hitting direct auth again
    const m = await ptzAuthFail.move({ xDeg: -15, yDeg: 10 });
    assert.equal(m.ok, true);
    assert.equal(m.transport, 'ha-fallback');
    assert.equal(fbAuth.moves.length, 1);
    assert.deepEqual(fbAuth.moves[0], { panDir: 'left', panDeg: 15, tiltDir: 'up', tiltDeg: 10 });

    // Explicit circuit reset
    await ptzAuthFail.resetCircuit();
    assert.equal(ptzAuthFail.circuitOpen, false);
  } finally {
    await ptzAuthFail.close();
  }
  console.log('  [PASS] Auth circuit breaker trips on single auth failure & routes pre-dispatch to fallbackPtz');

  // 1d. Pre-dispatch TCP failure -> safe fallback to fallbackPtz
  const fbPreDispatch = makeMockFallback();
  const ptzPreDispatch = new DirectTapoPTZ({
    host: '127.0.0.1',
    fallbackPtz: fbPreDispatch,
    daemonArgs: ['--mock', 'pre_dispatch_fail'],
  });
  try {
    const w = await ptzPreDispatch.warmUp();
    assert.equal(w.ok, true);
    const m = await ptzPreDispatch.move({ panDir: 'right', panDeg: 20, tiltDir: 'down', tiltDeg: 10 });
    assert.equal(m.ok, true);
    assert.equal(m.transport, 'ha-fallback');
    assert.equal(fbPreDispatch.moves.length, 1);
    assert.deepEqual(fbPreDispatch.moves[0], { panDir: 'right', panDeg: 20, tiltDir: 'down', tiltDeg: 10 });
  } finally {
    await ptzPreDispatch.close();
  }
  console.log('  [PASS] R3 pre-dispatch connection refusal safely falls back to fallbackPtz');

  // 1e. Mid-move post-dispatch network drop -> DO NOT replay move #1; subsequent move #2 falls back while backed off
  const fbMoveDrop = makeMockFallback();
  const ptzMoveDrop = new DirectTapoPTZ({
    host: '127.0.0.1',
    fallbackPtz: fbMoveDrop,
    daemonArgs: ['--mock', 'fail_move'],
  });
  try {
    const w = await ptzMoveDrop.warmUp();
    assert.equal(w.ok, true);
    const m1 = await ptzMoveDrop.move({ panDir: 'right', panDeg: 20, tiltDir: 'down', tiltDeg: 10 });
    assert.equal(m1.ok, false);
    assert.equal(m1.dispatched, true);
    assert.equal(m1.outcomeUnknown, true);
    assert.equal(m1.errorKind, 'transport_uncertain');
    assert.equal(m1.transport, 'direct-443');
    assert.equal(fbMoveDrop.moves.length, 0, 'Mid-move drop after dispatch must NEVER replay via fallbackPtz!');

    // Now unreachable backoff is active (non-dispatch is known) -> move #2 safely uses fallbackPtz
    const m2 = await ptzMoveDrop.move({ panDir: 'left', panDeg: 10 });
    assert.equal(m2.ok, true);
    assert.equal(m2.transport, 'ha-fallback');
    assert.equal(fbMoveDrop.moves.length, 1);
  } finally {
    await ptzMoveDrop.close();
  }
  console.log('  [PASS] R3 post-dispatch drop returns outcomeUnknown=true (0 replays); backed-off next move falls back');

  // 1f. R3 Late-succeeding move (daemon delays > requestTimeoutMs then resolves)
  const fbLate = makeMockFallback();
  const ptzLate = new DirectTapoPTZ({
    host: '127.0.0.1',
    fallbackPtz: fbLate,
    daemonArgs: ['--mock', 'late_move'],
    requestTimeoutMs: 120,
    connectTimeoutMs: 3000,
  });
  try {
    const w = await ptzLate.warmUp();
    assert.equal(w.ok, true);

    // xDeg=17 triggers 350ms delay (> 120ms requestTimeoutMs)
    const m1 = await ptzLate.move({ xDeg: 17, yDeg: 0 });
    assert.equal(m1.ok, false);
    assert.equal(m1.outcomeUnknown, true);
    assert.equal(m1.transport, 'direct-443');
    assert.equal(m1.error, 'Direct PTZ move timed out after dispatch; outcome unknown (not replayed)');
    assert.equal(fbLate.moves.length, 0, 'Late-succeeding move must NOT be replayed on fallbackPtz!');

    // Subsequent move MUST succeed cleanly with recycled daemon and zero stale-ID corruption
    const m2 = await ptzLate.move({ xDeg: 5, yDeg: 0 });
    assert.equal(m2.ok, true);
    assert.equal(m2.transport, 'direct-443');
    assert.equal(m2.x, 5);
    assert.equal(m2.y, 0);
    assert.equal(fbLate.moves.length, 0);
  } finally {
    await ptzLate.close();
  }
  console.log('  [PASS] R3 late-succeeding move returns outcomeUnknown=true (0 fallback calls) & subsequent moves succeed');

  // 1g. Unreachable camera -> fallback without tripping auth circuit breaker
  const fbUnreach = makeMockFallback();
  const ptzUnreach = new DirectTapoPTZ({
    host: '127.0.0.1',
    fallbackPtz: fbUnreach,
    daemonArgs: ['--mock', 'unreachable'],
  });
  try {
    const w = await ptzUnreach.warmUp();
    assert.equal(w.ok, false);
    assert.equal(ptzUnreach.circuitOpen, false, 'Unreachable network error must NOT trip auth circuit breaker');
    const m = await ptzUnreach.move({ xDeg: 10, yDeg: 0 });
    assert.equal(m.ok, true);
    assert.equal(m.transport, 'ha-fallback');
    const sw = await ptzUnreach.readTrackSwitches();
    assert.equal(sw.transport, 'ha-fallback');
    assert.equal(sw.hwAutoTrack, true);

    // R3 (Round 3): DirectTapoPTZ never substitutes cached/target booleans when fallback read-back fails
    fbUnreach.readTrackSwitches = async () => ({ hwAutoTrack: null, hwSmartTrackPeople: null, angle: 20 });
    const swNull = await ptzUnreach.readTrackSwitches();
    assert.equal(swNull.hwAutoTrack, null);
    assert.equal(swNull.hwSmartTrackPeople, null);
    assert.equal(ptzUnreach.hwAutoTrack, null);
    assert.equal(ptzUnreach.hwSmartTrackPeople, null);

    fbUnreach.setHwAutoTrack = async () => ({
      ok: false,
      verified: false,
      hwAutoTrack: null,
      hwSmartTrackPeople: null,
      error: 'Simulated HA read-back failure',
    });
    const setFail = await ptzUnreach.setHwAutoTrack(true);
    assert.equal(setFail.ok, false);
    assert.equal(setFail.verified, false);
    assert.equal(setFail.hwAutoTrack, null);
    assert.equal(setFail.hwSmartTrackPeople, null);
    assert.equal(ptzUnreach.hwAutoTrack, null);
    assert.equal(ptzUnreach.hwSmartTrackPeople, null);
  } finally {
    await ptzUnreach.close();
  }
  console.log('  [PASS] Unreachable camera falls back cleanly without tripping auth circuit breaker');

  // 1h. R13 Partial failure over Node <-> Python IPC
  const ptzPartial = new DirectTapoPTZ({
    host: '127.0.0.1',
    daemonArgs: ['--mock', 'partial_track_fail'],
  });
  try {
    await ptzPartial.warmUp();
    let caught = null;
    try {
      await ptzPartial.setHwAutoTrack(false);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected partial failure error on setHwAutoTrack');
    assert.equal(caught.partialFailure, true);
    assert.equal(caught.hwAutoTrack, false);
    assert.equal(caught.hwSmartTrackPeople, true);
    assert.equal(ptzPartial.hwAutoTrack, false);
    assert.equal(ptzPartial.hwSmartTrackPeople, true);
    assert.ok(caught.switchErrors?.setSmartTrackConfig);
  } finally {
    await ptzPartial.close();
  }
  console.log('  [PASS] R13 partial track-switch failure reports partialFailure=true & actual read-back states');

  // 1i. R4 Capability probe auth failure over Node <-> Python IPC trips circuit breaker
  const ptzCapAuth = new DirectTapoPTZ({
    host: '127.0.0.1',
    daemonArgs: ['--mock', 'cap_auth_fail'],
    authCooldownMs: 60_000,
  });
  try {
    await ptzCapAuth.warmUp();
    const caps = await ptzCapAuth.getCapabilities({ refresh: true });
    assert.equal(caps.circuitOpen, true);
    assert.equal(ptzCapAuth.circuitOpen, true);
    assert.equal(caps.capabilities, null);
  } finally {
    await ptzCapAuth.close();
  }
  console.log('  [PASS] R4 capability probe auth failure aborts & trips circuit breaker over IPC');

  // 1j. Python unit tests for R4 (unrecognized/legacy/lockout discovery + probe abort) & R13
  await runPythonDaemonUnitTests();
  console.log('  [PASS] R4 & R13 Python daemon unit tests (fail-closed discovery, probe abort, strict method match & read-back)');

  await runTrackerR5Tests();
  await runRound5Tests();
  await runR5ActuationGuardTests();

  await sleep(150);
  const newLingering = [...getDaemonPids()].filter((pid) => !preExistingDaemonPids.has(pid));
  assert.equal(newLingering.length, 0, `Expected 0 new lingering tapo_ptz_daemon.py processes, found ${newLingering.length}`);
  console.log('  [PASS] Zero lingering Python daemon processes after offline suite');
}

async function runActuationSequence(
  ptz,
  { checkDaytime = assertActuationAllowed, delay = sleep, quiet = false } = {}
) {
  const log = (...args) => { if (!quiet) console.log(...args); };
  const warn = (...args) => { if (!quiet) console.warn(...args); };
  const steps = [
    { label: 'pan +10°', move: { xDeg: 10, yDeg: 0 }, preDelayMs: 0 },
    { label: 'pan -10° (restore)', move: { xDeg: -10, yDeg: 0 }, preDelayMs: 600 },
    { label: 'tilt +5°', move: { xDeg: 0, yDeg: 5 }, preDelayMs: 600 },
    { label: 'tilt -5° (restore)', move: { xDeg: 0, yDeg: -5 }, preDelayMs: 600 },
  ];

  const results = [];
  for (const step of steps) {
    if (step.preDelayMs > 0) {
      await delay(step.preDelayMs);
    }
    try {
      checkDaytime();
    } catch (err) {
      warn(`  [ABORT] ${step.label} refused by daytime guard: ${err.message}`);
      return {
        liveVerified: false,
        commandsAcknowledged: false,
        positionUnverified: true,
        actuated: results.length > 0,
        stoppedAt: step.label,
        warmRttsMs: results.map((r) => r?.rttMs ?? null),
        limitReached: results.some((r) => Boolean(r?.limitReached)),
        outcomeUnknown: results.some((r) => Boolean(r?.outcomeUnknown)),
        error: err.message,
      };
    }

    const res = await ptz.move(step.move);
    results.push(res);
    log(`  ${step.label}:`, JSON.stringify(res));

    if (!res?.ok || res.outcomeUnknown || res.limitReached) {
      const reason = res?.outcomeUnknown
        ? 'outcomeUnknown'
        : res?.limitReached
          ? 'limitReached'
          : (res?.error || 'ok=false');
      warn(`  [ABORT] ${step.label} returned ${reason}; stopping immediately (positionUnverified=true).`);
      return {
        liveVerified: false,
        commandsAcknowledged: false,
        positionUnverified: true,
        actuated: true,
        stoppedAt: step.label,
        warmRttsMs: results.map((r) => r?.rttMs ?? null),
        limitReached: Boolean(res?.limitReached),
        outcomeUnknown: Boolean(res?.outcomeUnknown),
        error: `Live actuation aborted at ${step.label}: ${reason}`,
      };
    }
  }

  return {
    liveVerified: true,
    commandsAcknowledged: true,
    positionUnverified: true,
    actuated: true,
    warmRttsMs: results.map((r) => r.rttMs),
    limitReached: false,
    outcomeUnknown: false,
  };
}

async function runLiveVerification() {
  if (!HOST) {
    throw new Error('--live requested, but TAPO_HOST is not configured in .env or environment');
  }
  const prePids = getDaemonPids();
  if (ENABLE_ACTUATE) {
    const localTime = assertActuationAllowed();
    console.log(`\n=== 3. Live Tapo C660 (${HOST}:443) Verification + Daytime Actuation (${localTime.label}) ===`);
  } else {
    console.log(`\n=== 3. Live Tapo C660 (${HOST}:443) Read-Only Verification (no actuation) ===`);
  }

  const ptz = new DirectTapoPTZ({
    host: HOST,
    port: cfg.tapoControlPort,
    cloudPassword: cfg.tapoCloudPass,
    cloudPassCmd: cfg.tapoCloudPassCmd,
  });

  try {
    const warm = await ptz.warmUp();
    console.log('  warmUp result:', JSON.stringify(warm));

    if (!warm.ok) {
      console.log(`  [LIVE SKIPPED/OFFLINE] Camera ${HOST}:443 not reachable (${warm.error || 'unknown'})`);
      console.log(`  circuitOpen=${ptz.circuitOpen} (network errors do not trip auth lockout circuit)`);
      if (REQUIRE_LIVE || ENABLE_ACTUATE) {
        throw new Error(`Live camera ${HOST}:443 required but unreachable: ${warm.error}`);
      }
      return { liveVerified: false, reason: warm.error };
    }

    const caps = await ptz.getCapabilities({ refresh: true });
    console.log('\n  --- Redacted Capabilities ---');
    console.log(JSON.stringify(caps, null, 2));

    const switches = await ptz.readTrackSwitches();
    console.log('\n  --- Track Switches (Direct) ---');
    console.log(' ', JSON.stringify(switches));

    if (!ENABLE_ACTUATE) {
      console.log(`\n  [READ-ONLY] Skipping physical motor nudge (pass --live --actuate during 09:00-17:00 ${ACTUATION_TZ} to actuate).`);
      return {
        liveVerified: true,
        actuated: false,
        coldRttMs: warm.rttMs,
        caps,
        switches,
      };
    }

    console.log('\n  --- Tiny Daytime Pan (+10°/-10°) & Tilt (+5°/-5°) Nudges (Per-Move Guarded) ---');
    const actRes = await runActuationSequence(ptz);
    if (!actRes.liveVerified || !actRes.commandsAcknowledged) {
      throw new Error(
        `Live actuation failed (liveVerified=${actRes.liveVerified}, commandsAcknowledged=${actRes.commandsAcknowledged}, positionUnverified=${actRes.positionUnverified}): ${actRes.error || 'aborted'}`
      );
    }

    return {
      ...actRes,
      coldRttMs: warm.rttMs,
      caps,
      switches,
    };
  } finally {
    await ptz.close();
    await sleep(150);
    const lingering = [...getDaemonPids()].filter((pid) => !prePids.has(pid));
    assert.equal(lingering.length, 0, `Expected 0 new lingering tapo_ptz_daemon.py processes after live run, found ${lingering.length}`);
    console.log('  [PASS] Clean close after live check (0 lingering Python processes)');
  }
}

async function main() {
  if (ENABLE_ACTUATE && !ENABLE_LIVE) {
    throw new Error('--actuate requires explicit --live (or --require-live) flag; refusing to run.');
  }
  if (ENABLE_ACTUATE) {
    assertActuationAllowed();
  }

  await runUnitAndIntegrationTests();

  if (ENABLE_LIVE) {
    await runLiveVerification();
  } else {
    console.log('\n[OFFLINE MODE] Live camera probe & actuation skipped by default (pass --live for read-only probe, --live --actuate for daytime nudge).');
  }

  console.log('\nALL CHECKS COMPLETED CLEANLY.');
}

main().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
