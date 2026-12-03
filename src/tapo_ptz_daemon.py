#!/usr/bin/env python3
"""
Persistent Direct Port-443 Tapo C660 PTZ Daemon (newline-delimited JSON over stdio).

Design & safety guarantees:
- Persistent requests.Session with TCP_NODELAY + SO_KEEPALIVE so warm PTZ moves
  execute in a single LAN HTTPS round-trip with zero TLS / SPAKE2+ re-handshake.
- Zero background polling (solar/battery camera friendly): sends packets ONLY on
  explicit commands from stdin.
- Acquires the Tapo cloud password strictly in memory:
    1) Passed once over stdin JSON (`init` / `connect` with `cloudPassword`), OR
    2) Executed lazily on demand via `TAPO_CLOUD_PASS_CMD` / `--cloud-pass-cmd`
       (e.g. a local secret manager CLI printing the password to stdout).
  Never reads/writes passwords from argv or logs/returns passwords, tokens,
  session keys, nonces, or MAC addresses.
- Strict auth circuit breaker (default >= 300s cooldown on any auth/lockout error)
  plus fast TCP reachability pre-check so we NEVER hammer or lock out the camera.
- Non-idempotent relative motor.move uses a single-attempt, zero-retry TPAP
  AES-128-CCM send with redirects disabled and strict response validation.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import socket
import struct
import subprocess
import sys
import time
import warnings
from typing import Any

import requests
import urllib3
from urllib3.connection import HTTPConnection, HTTPSConnection

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
warnings.filterwarnings("ignore")

# Enable TCP_NODELAY and SO_KEEPALIVE on every urllib3/requests socket from packet #1
# so the TLS keep-alive socket opened during Tapo.__init__ is reused directly on the
# very first warm PTZ move with zero extra TLS handshake.
for _conn_cls in (HTTPConnection, HTTPSConnection):
    _opts = list(getattr(_conn_cls, "default_socket_options", []))
    for _opt in (
        (socket.IPPROTO_TCP, socket.TCP_NODELAY, 1),
        (socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1),
    ):
        if _opt not in _opts:
            _opts.append(_opt)
    _conn_cls.default_socket_options = _opts

DEFAULT_HOST = ""
DEFAULT_PORT = 443
DEFAULT_AUTH_COOLDOWN_SEC = 300.0
DEFAULT_UNREACHABLE_COOLDOWN_SEC = 15.0
TCP_PROBE_TIMEOUT_SEC = 2.5
REQUEST_TIMEOUT_SEC = 6.0

SENSITIVE_KEYS = {
    "password",
    "cloudpassword",
    "cloud_password",
    "pass",
    "passwd",
    "pwd",
    "secret",
    "token",
    "stok",
    "key",
    "nonce",
    "mac",
    "bssid",
    "device_id",
    "dev_id",
    "hw_id",
    "oem_id",
    "serial",
    "sn",
    "imei",
    "uuid",
    "user",
    "username",
    "account",
    "email",
    "ssid",
    "ip",
    "ipaddr",
    "gateway",
    "mask",
    "dns",
    "cnonce",
    "user_share",
    "user_confirm",
    "dev_confirm",
    "dev_share",
}

MAC_RE = re.compile(r"(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}|\b[0-9a-fA-F]{12}\b")
LOCKOUT_SEC_RE = re.compile(r"Try again in\s+(\d+)\s+seconds", re.IGNORECASE)
# Note: -40209 is mislabeled "Invalid login credentials" in pytapo/const.py, but on
# Tapo C660 TPAP firmware it is returned for unsupported legacy {"method":"get"} calls
# (e.g. getMotorCapability / getModuleSpec) inside an already-authenticated session.
# Real TPAP login failures return -40401/-40418, TpapError("pake_* failed"), or
# "Invalid authentication data" / "Temporary Suspension", which still trip the breaker.
AUTH_ERROR_CODES = {-40404, -40408, -40412, -40414, -40418, -40420, -3, 401, -71103}
SESSION_EXPIRED_CODES = {-40401, -40421, -1102}
BENIGN_UNSUPPORTED_CODES = {-40105, -40106, -40210, -40101, -40211, -64324}


class AuthCircuitError(RuntimeError):
    """Raised when camera auth/lockout fails and must trip the circuit breaker."""

    def __init__(self, message: str, code: int | None = None, cooldown_sec: float = DEFAULT_AUTH_COOLDOWN_SEC):
        super().__init__(message)
        self.code = code
        self.cooldown_sec = float(cooldown_sec)


class DiscoveryTransportError(RuntimeError):
    """Raised when login/discover fails closed without attempting legacy login."""

    def __init__(self, message: str, error_kind: str = "discovery_failed", code: int | None = None):
        super().__init__(message)
        self.error_kind = error_kind
        self.code = code


def redact(obj: Any) -> Any:
    """Recursively strip secrets, tokens, and MAC addresses from any structure."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            kl = str(k).lower()
            if any(kl == s or s in kl for s in SENSITIVE_KEYS):
                out[k] = "<redacted>"
            else:
                out[k] = redact(v)
        return out
    if isinstance(obj, list):
        return [redact(x) for x in obj]
    if isinstance(obj, str):
        if MAC_RE.search(obj):
            return MAC_RE.sub("<redacted-mac>", obj)
        return obj
    return obj


def sanitize_error(msg: str) -> str:
    """Ensure error strings never expose MACs or long hex/base64 tokens."""
    text = str(msg or "")
    text = MAC_RE.sub("<redacted-mac>", text)
    text = re.sub(r"stok=[^/\s\"']+", "stok=<redacted>", text)
    text = re.sub(r'("(?:password|cloudPassword)"\s*:\s*)"[^"]*"', r'\1"<redacted>"', text, flags=re.IGNORECASE)
    return text[:400]


def extract_error_code(err: Exception) -> int | None:
    code = getattr(err, "code", None)
    if isinstance(code, int):
        return code
    m = re.search(r'"error_code"\s*:\s*(-?\d+)', str(err))
    if m:
        return int(m.group(1))
    m = re.search(r"error_code=(-?\d+)", str(err))
    if m:
        return int(m.group(1))
    return None


def is_auth_error(err: Exception) -> tuple[bool, float]:
    """Return (is_auth_failure, suggested_cooldown_seconds)."""
    if isinstance(err, AuthCircuitError):
        return True, max(DEFAULT_AUTH_COOLDOWN_SEC, float(err.cooldown_sec))
    msg = str(err)
    m = LOCKOUT_SEC_RE.search(msg)
    if m:
        sec_left = int(m.group(1))
        return True, max(DEFAULT_AUTH_COOLDOWN_SEC, float(sec_left + 30))
    code = extract_error_code(err)
    if code in AUTH_ERROR_CODES:
        return True, DEFAULT_AUTH_COOLDOWN_SEC
    lower = msg.lower()
    if any(
        needle in lower
        for needle in (
            "invalid authentication data",
            "temporary suspension",
            "device_blocked",
            "system_blocked",
            "pake_register failed",
            "pake_share failed",
            "device confirmation mismatch",
            "tpap_authentication_failed",
            "tpap_slp_auth_tag_sig_fail",
            "digest_authorize_fail",
            "unauthorized",
        )
    ):
        return True, DEFAULT_AUTH_COOLDOWN_SEC
    return False, 0.0


def is_network_error(err: Exception) -> bool:
    if isinstance(err, (OSError, TimeoutError, requests.RequestException)):
        return True
    lower = str(err).lower()
    return any(
        needle in lower
        for needle in (
            "no route to host",
            "connection refused",
            "connection reset",
            "timed out",
            "network is unreachable",
            "max retries exceeded",
            "remote disconnected",
            "connection aborted",
        )
    )


def is_pre_dispatch_network_error(err: Exception) -> bool:
    """Return True ONLY when a network error proves TCP connect failed before HTTP dispatch."""
    if isinstance(err, (requests.exceptions.ConnectTimeout, ConnectionRefusedError)):
        return True
    lower = str(err).lower()
    return any(
        needle in lower
        for needle in (
            "connection refused",
            "no route to host",
            "network is unreachable",
            "failed to establish a new connection",
        )
    )


def is_benign_unsupported_error(err: Exception) -> bool:
    """Return True ONLY for benign unsupported-method/parameter/privacy errors.

    Auth, lockout, session-expired (-40401/-40421), and network errors NEVER return True.
    """
    auth_fail, _ = is_auth_error(err)
    if auth_fail:
        return False
    code = extract_error_code(err)
    if code in SESSION_EXPIRED_CODES:
        return False
    if is_network_error(err):
        return False
    if code in BENIGN_UNSUPPORTED_CODES:
        return True
    lower = str(err).lower()
    if code == -40209 and '"method": "login"' not in lower and "pake_" not in lower:
        return True
    return any(
        needle in lower
        for needle in (
            "method does not exist",
            "unsupported_method",
            "method_do_not_exist",
            "parameter to set does not exist",
            "missing_necessary_params",
        )
    )


def extract_lockout_seconds(payload: Any) -> int:
    """Extract lockout seconds (sec_left / lock_time) from a Tapo response dict."""
    if not isinstance(payload, dict):
        return 0
    holders = (
        payload,
        payload.get("error_info"),
        payload.get("data"),
        (payload.get("result") or {}).get("data") if isinstance(payload.get("result"), dict) else None,
        payload.get("result") if isinstance(payload.get("result"), dict) else None,
    )
    for holder in holders:
        if not isinstance(holder, dict):
            continue
        for key in ("sec_left", "lock_time"):
            raw = holder.get(key)
            try:
                val = int(raw or 0)
            except (TypeError, ValueError):
                val = 0
            if val > 0:
                return val
    return 0


def _default_tpap_from_discover(res: Any) -> dict[str, Any] | None:
    tpap = (res.get("result") or {}).get("tpap") if isinstance(res, dict) else None
    if isinstance(tpap, dict) and 2 in (tpap.get("pake") or []):
        return tpap
    return None


def validate_discovery_response(
    discovery: Any,
    tpap_from_discover_fn=None,
    auth_cooldown_sec: float = DEFAULT_AUTH_COOLDOWN_SEC,
) -> dict[str, Any]:
    """Strictly validate login/discover response and FAIL CLOSED without legacy fallback.

    - Raises AuthCircuitError if lockout or auth error code/text is present.
    - Raises DiscoveryTransportError ('unsupported_transport' or 'discovery_failed') if
      the response is unrecognized, contains a non-zero error_code, or lacks TPAP support.
    - Returns the validated TPAP info dict ONLY when TPAP (PAKE v2) is explicitly advertised.
    """
    if not isinstance(discovery, dict):
        raise DiscoveryTransportError(
            "Unrecognized login/discover response type; failing closed",
            error_kind="discovery_failed",
        )

    sec_left = extract_lockout_seconds(discovery)
    raw_code = discovery.get("error_code")
    err_code: int | None = None
    if raw_code is not None:
        try:
            err_code = int(raw_code)
        except (TypeError, ValueError):
            raise DiscoveryTransportError(
                "Malformed error_code in login/discover response; failing closed",
                error_kind="discovery_failed",
            )

    probe_exc = RuntimeError(json.dumps(redact(discovery), separators=(",", ":")))
    msg_auth_fail, msg_cooldown = is_auth_error(probe_exc)
    if sec_left > 0 or err_code in AUTH_ERROR_CODES or msg_auth_fail:
        cooldown = max(float(auth_cooldown_sec), msg_cooldown)
        if sec_left > 0:
            cooldown = max(cooldown, float(sec_left + 30))
        raise AuthCircuitError(
            f"Camera login/discover rejected auth (error_code={err_code}, sec_left={sec_left})",
            code=err_code,
            cooldown_sec=cooldown,
        )

    extract_fn = tpap_from_discover_fn or _default_tpap_from_discover
    tpap_info = extract_fn(discovery)

    if err_code not in (None, 0):
        # Legacy encrypt_type-3 cameras answer discover with -40413 (INVALID_NONCE).
        # Refuse to fall back to legacy login or re-probe.
        kind = "unsupported_transport" if err_code == -40413 else "discovery_failed"
        raise DiscoveryTransportError(
            f"Camera login/discover returned error_code={err_code} without TPAP; failing closed",
            error_kind=kind,
            code=err_code,
        )

    if not isinstance(tpap_info, dict):
        raise DiscoveryTransportError(
            "Camera login/discover did not advertise TPAP support; failing closed without legacy login",
            error_kind="unsupported_transport",
        )

    return tpap_info


def fetch_password_from_cmd(pass_cmd: str) -> str:
    """Fetch Tapo cloud password strictly in memory by executing a configured command."""
    cmd_str = str(pass_cmd or "").strip()
    if not cmd_str:
        raise RuntimeError(
            "Tapo cloud password not configured (pass cloudPassword over stdin init/connect or set TAPO_CLOUD_PASS_CMD)"
        )
    argv = shlex.split(cmd_str)
    if not argv:
        raise RuntimeError("Empty TAPO_CLOUD_PASS_CMD")
    proc = subprocess.run(
        argv,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"TAPO_CLOUD_PASS_CMD failed (rc={proc.returncode})")
    pw = proc.stdout.rstrip("\r\n")
    if not pw:
        raise RuntimeError("TAPO_CLOUD_PASS_CMD returned empty secret")
    return pw


def tcp_reachable(host: str, port: int, timeout: float = TCP_PROBE_TIMEOUT_SEC) -> None:
    """Fast TCP connect pre-check so offline/sleeping camera fails cleanly without touching auth."""
    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)


def parse_motor_range(motor_cap: Any) -> dict[str, int]:
    """Extract pan/tilt step min/max degrees from getMotorCapability response."""
    bounds = {"minX": -120, "maxX": 120, "minY": -120, "maxY": 120}
    if not isinstance(motor_cap, dict):
        return bounds

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for key_min, key_max, out_min, out_max in (
                ("x_coord_min", "x_coord_max", "minX", "maxX"),
                ("pan_min", "pan_max", "minX", "maxX"),
                ("y_coord_min", "y_coord_max", "minY", "maxY"),
                ("tilt_min", "tilt_max", "minY", "maxY"),
            ):
                if key_min in node and key_max in node:
                    try:
                        bounds[out_min] = int(node[key_min])
                        bounds[out_max] = int(node[key_max])
                    except (TypeError, ValueError):
                        pass
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(motor_cap)
    return bounds


_MODULE_CONTAINER_KEYS = {
    "function",
    "module_spec",
    "device_capability",
    "devicecapability",
    "result",
    "data",
}

_MOTOR_CAP_DIRECT_KEYS = {
    "capability",
    "methods",
    "method",
    "supported_methods",
    "actions",
    "support",
    "cmd",
    "cmds",
    "manual_move",
    "manualmove",
    "motormanualmove",
    "stop",
    "motorstop",
    "stopmove",
    "x_coord_min",
    "x_coord_max",
    "y_coord_min",
    "y_coord_max",
    "pan_min",
    "pan_max",
    "tilt_min",
    "tilt_max",
}

_MOTOR_METHOD_LIST_KEYS = {
    "methods",
    "method",
    "supported_methods",
    "actions",
    "support",
    "cmd",
    "cmds",
}

_MOTOR_CAP_FLAG_KEYS = {
    "manual_move",
    "manualmove",
    "motormanualmove",
    "stop",
    "motorstop",
    "stopmove",
}

_AFFIRMATIVE_CAP_STRINGS = {"1", "true", "yes", "on", "supported"}


def _is_explicit_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _is_affirmative_cap_scalar(val: Any) -> bool:
    """Return True ONLY for explicitly affirmative scalar capability values."""
    if val is True:
        return True
    if _is_explicit_int(val):
        return val == 1
    if isinstance(val, str):
        return val.strip().lower() in _AFFIRMATIVE_CAP_STRINGS
    return False


def _is_affirmative_cap_value(val: Any) -> bool:
    """Return True ONLY for explicitly affirmative capability values (scalar or dict)."""
    if _is_affirmative_cap_scalar(val):
        return True
    if isinstance(val, dict):
        flag_vals = [
            fv
            for fk, fv in val.items()
            if str(fk).lower() in ("supported", "enabled", "support")
        ]
        if not flag_vals:
            return False
        return all(_is_affirmative_cap_scalar(fv) for fv in flag_vals)
    return False


def _find_motor_sections(node: Any) -> list[Any]:
    """Locate `motor` module sections without descending into non-motor modules."""
    found: list[Any] = []
    if not isinstance(node, dict):
        return found
    for k, v in node.items():
        kl = str(k).lower()
        if kl == "motor":
            found.append(v)
        elif kl in _MODULE_CONTAINER_KEYS and isinstance(v, dict):
            found.extend(_find_motor_sections(v))
    return found


def _collect_motor_section_tokens(section: Any, tokens: set[str]) -> None:
    """Collect method names strictly from a `motor` section/capability payload."""
    if isinstance(section, list):
        for item in section:
            if isinstance(item, str):
                tokens.add(item.strip().lower())
    elif isinstance(section, dict):
        for k, v in section.items():
            kl = str(k).lower()
            if kl in _MOTOR_METHOD_LIST_KEYS:
                if isinstance(v, list):
                    for item in v:
                        if isinstance(item, str):
                            tokens.add(item.strip().lower())
                elif isinstance(v, str):
                    tokens.add(v.strip().lower())
            elif kl == "capability":
                _collect_motor_section_tokens(v, tokens)
            elif kl in _MOTOR_CAP_FLAG_KEYS:
                if _is_affirmative_cap_value(v):
                    tokens.add(kl)


def detect_motor_methods(motor_cap: Any, module_spec: Any) -> tuple[bool, bool]:
    """Detect whether camera advertises motor.manual_move and motor.stop methods.

    Scoped strictly to the `motor` capability payload / `motor` module entry;
    methods advertised by non-motor modules (e.g. alarm, cruise, audio, playback)
    are ignored.
    """
    motor_tokens: set[str] = set()

    if isinstance(motor_cap, dict):
        motor_sections = _find_motor_sections(motor_cap)
        if motor_sections:
            for sec in motor_sections:
                _collect_motor_section_tokens(sec, motor_tokens)
        elif any(str(k).lower() in _MOTOR_CAP_DIRECT_KEYS for k in motor_cap.keys()):
            _collect_motor_section_tokens(motor_cap, motor_tokens)
    elif isinstance(motor_cap, list):
        _collect_motor_section_tokens(motor_cap, motor_tokens)

    if isinstance(module_spec, dict):
        for sec in _find_motor_sections(module_spec):
            _collect_motor_section_tokens(sec, motor_tokens)

    manual_supported = (
        "manual_move" in motor_tokens
        or "manualmove" in motor_tokens
        or "motormanualmove" in motor_tokens
    )
    stop_supported = (
        "stop" in motor_tokens
        or "motorstop" in motor_tokens
        or "stopmove" in motor_tokens
    )
    return manual_supported, stop_supported


def detect_smart_track_people_key(smart_track: Any) -> tuple[bool, str | None, bool | None]:
    """Inspect getSmartTrackConfig response to locate the people tracking toggle key."""
    if not isinstance(smart_track, dict):
        return False, None, None
    info = (
        smart_track.get("smart_track", {}).get("smart_track_info")
        if isinstance(smart_track.get("smart_track"), dict)
        else smart_track
    )
    if not isinstance(info, dict):
        return False, None, None
    for candidate in ("people_enabled", "person_enabled", "people", "person"):
        if candidate in info:
            raw = info[candidate]
            if raw == "on" or raw is True:
                return True, candidate, True
            if raw == "off" or raw is False:
                return True, candidate, False
            return True, candidate, None
    return False, None, None


class MockTapoClient:
    """In-memory mock Tapo camera client for automated tests (never used by default)."""

    def __init__(self, host: str, port: int, mode: str = "ok"):
        self.host = host
        self.controlPort = port
        self.mode = mode
        self.basicInfo = {
            "device_info": {
                "basic_info": {
                    "device_model": "C660",
                    "device_type": "SMART.IPCAMERA",
                    "sw_version": "1.0.0-mock",
                    "hw_version": "1.0",
                    "mac": "AA-BB-CC-DD-EE-FF",
                    "device_id": "mock-secret-device-id-1234",
                }
            }
        }
        self.transport = type(
            "MockTransport",
            (),
            {
                "method": "tpap",
                "expiresAt": time.time() + 3600,
                "session": requests.Session(),
            },
        )()
        self.auto_track = True
        self.smart_track_people = True
        self.moves: list[tuple[int, int]] = []
        self.probe_calls: list[str] = []

    def getMotorCapability(self):
        self.probe_calls.append("getMotorCapability")
        methods = ["move", "movestep", "cruise", "manual_move"]
        if self.mode != "no_stop":
            methods.append("stop")
        return {
            "motor": {
                "capability": {
                    "x_coord_min": -120,
                    "x_coord_max": 120,
                    "y_coord_min": -60,
                    "y_coord_max": 60,
                    "methods": methods,
                }
            },
            "error_code": 0,
        }

    def getModuleSpec(self):
        self.probe_calls.append("getModuleSpec")
        if self.mode == "cap_auth_fail":
            raise RuntimeError('Error: TPAP_AUTHENTICATION_FAILED, Response: {"error_code": -40418}')
        motor_methods = ["move", "movestep", "manual_move", "cruise"]
        if self.mode != "no_stop":
            motor_methods.append("stop")
        return {
            "function": {
                "module_spec": {
                    "motor": motor_methods,
                    "smart_track": ["smart_track_info"],
                    "target_track": ["target_track_info"],
                }
            }
        }

    def getVideoCapability(self):
        self.probe_calls.append("getVideoCapability")
        return {
            "video_capability": {
                "main": {
                    "frame_rates": ["65551"],
                    "resolutions": ["3840*2160"],
                    "bitrates": ["2048", "4096"],
                },
                "minor": {
                    "frame_rates": ["65551"],
                    "resolutions": ["1280*720"],
                    "bitrates": ["512", "1024"],
                },
            }
        }

    def getVideoQualities(self):
        self.probe_calls.append("getVideoQualities")
        return {
            "video": {
                "main": {"resolution": "3840*2160", "frame_rate": "65551", "bitrate": "2048"},
                "minor": {"resolution": "1280*720", "frame_rate": "65551", "bitrate": "512"},
            }
        }

    def getAutoTrackTarget(self):
        self.probe_calls.append("getAutoTrackTarget")
        return {"enabled": "on" if self.auto_track else "off"}

    def getSmartTrackConfig(self):
        self.probe_calls.append("getSmartTrackConfig")
        return {
            "smart_track": {
                "smart_track_info": {
                    "people_enabled": "on" if self.smart_track_people else "off",
                    "pet_enabled": "off",
                }
            }
        }

    def setAutoTrackTarget(self, enabled: bool):
        self.auto_track = bool(enabled)
        return {"error_code": 0}

    def setSmartTrackConfig(self, track_type: str, enabled: bool):
        if track_type == "people_enabled":
            self.smart_track_people = bool(enabled)
        return {"error_code": 0}

    def moveMotor(self, x: int, y: int):
        if self.mode == "pre_dispatch_fail":
            raise ConnectionRefusedError("Simulated TCP connection refused before dispatch")
        if self.mode == "fail_move":
            raise requests.exceptions.ConnectionError("Simulated network drop during move")
        if self.mode == "late_move" and abs(x) >= 15:
            time.sleep(0.35)
            self.moves.append((x, y))
            return {"error_code": 0}
        time.sleep(0.015)  # simulate ~15ms LAN RTT
        self.moves.append((x, y))
        return {"error_code": 0}

    def executeFunction(self, method: str, params: dict | None):
        if method == "multipleRequest" and params:
            responses = []
            for req in params.get("requests", []):
                m = req.get("method")
                p = req.get("params") or {}
                if m == "getTargetTrackConfig":
                    responses.append({"method": m, "result": {"target_track": {"target_track_info": self.getAutoTrackTarget()}}, "error_code": 0})
                elif m == "getSmartTrackConfig":
                    responses.append({"method": m, "result": self.getSmartTrackConfig(), "error_code": 0})
                elif m == "setTargetTrackConfig":
                    en = p.get("target_track", {}).get("target_track_info", {}).get("enabled") == "on"
                    self.setAutoTrackTarget(en)
                    responses.append({"method": m, "error_code": 0})
                elif m == "setSmartTrackConfig":
                    if self.mode == "partial_track_fail":
                        responses.append({"method": m, "error_code": -40105, "err_msg": "Method does not exist"})
                    else:
                        info = p.get("smart_track", {}).get("smart_track_info", {})
                        for k, v in info.items():
                            self.setSmartTrackConfig(k, v == "on")
                        responses.append({"method": m, "error_code": 0})
                elif m == "manualMove":
                    time.sleep(0.012)
                    responses.append({"method": m, "error_code": 0})
                elif m == "stopMove":
                    time.sleep(0.010)
                    responses.append({"method": m, "error_code": 0})
                else:
                    responses.append({"method": m, "error_code": -40105})
            return responses
        if method == "manualMove":
            time.sleep(0.012)
            return {"error_code": 0}
        if method == "stopMove":
            time.sleep(0.010)
            return {"error_code": 0}
        raise RuntimeError(f"Unknown mock method {method}")

    def performRequest(self, request_data: dict):
        if request_data.get("method") == "do" and "motor" in request_data:
            time.sleep(0.010)
            return {"error_code": 0}
        return {"error_code": 0}

    def close(self):
        try:
            self.transport.session.close()
        except Exception:
            pass


class TapoPTZDaemon:
    def __init__(
        self,
        host: str = DEFAULT_HOST,
        port: int = DEFAULT_PORT,
        cloud_pass_cmd: str = "",
        auth_cooldown_sec: float = DEFAULT_AUTH_COOLDOWN_SEC,
        unreachable_cooldown_sec: float = DEFAULT_UNREACHABLE_COOLDOWN_SEC,
        mock_mode: str | None = None,
    ):
        self.host = host
        self.port = port
        self.cloud_pass_cmd = str(cloud_pass_cmd or os.environ.get("TAPO_CLOUD_PASS_CMD", "")).strip()
        self._cloud_password: str | None = None
        self.auth_cooldown_sec = max(300.0, float(auth_cooldown_sec)) if not mock_mode else float(auth_cooldown_sec)
        self.unreachable_cooldown_sec = float(unreachable_cooldown_sec)
        self.request_timeout_sec = float(REQUEST_TIMEOUT_SEC)
        self.mock_mode = mock_mode

        self.tapo: Any = None
        self.transport_method: str | None = None
        self.last_rtt_ms: float | None = None
        self.last_error: str | None = None

        # Circuit breakers
        self.auth_circuit_until: float = 0.0
        self.unreachable_until: float = 0.0

        # Cached read-only capabilities
        self.capabilities: dict[str, Any] | None = None
        self.motor_range: dict[str, int] = {"minX": -120, "maxX": 120, "minY": -120, "maxY": 120}
        self.manual_move_supported: bool = False
        self.stop_supported: bool = False
        self.auto_track_supported: bool | None = None
        self.smart_track_supported: bool | None = None
        self.smart_track_people_key: str | None = None

        # Optional test-injection hooks (None in production -> real pytapo/socket functions)
        self._tcp_reachable_fn: Any = None
        self._discover_login_fn: Any = None
        self._tpap_from_discover_fn: Any = None
        self._tapo_cls: Any = None
        self._fetch_password_fn: Any = None

    def _auth_circuit_remaining(self) -> float:
        return max(0.0, self.auth_circuit_until - time.monotonic())

    def _unreachable_remaining(self) -> float:
        return max(0.0, self.unreachable_until - time.monotonic())

    def _trip_auth_circuit(self, cooldown_sec: float, reason: str) -> None:
        effective = max(self.auth_cooldown_sec, cooldown_sec)
        self.auth_circuit_until = max(self.auth_circuit_until, time.monotonic() + effective)
        self.last_error = sanitize_error(reason)
        self._cloud_password = None
        self._drop_client()

    def _trip_unreachable(self, reason: str) -> None:
        self.unreachable_until = max(
            self.unreachable_until, time.monotonic() + self.unreachable_cooldown_sec
        )
        self.last_error = sanitize_error(reason)
        self._drop_client()

    def _drop_client(self) -> None:
        if self.tapo is not None:
            try:
                sess = getattr(getattr(self.tapo, "transport", None), "session", None)
                if sess is not None:
                    sess.close()
            except Exception:
                pass
            try:
                self.tapo.close()
            except Exception:
                pass
            for obj in (self.tapo, getattr(self.tapo, "transport", None)):
                if obj is None:
                    continue
                for attr in ("password", "cloudPassword", "key", "nonce", "stok"):
                    if hasattr(obj, attr):
                        try:
                            setattr(obj, attr, None)
                        except Exception:
                            pass
            self.tapo = None

    def _configure_keepalive_session(self, tapo: Any) -> None:
        sess = getattr(getattr(tapo, "transport", None), "session", None)
        if isinstance(sess, requests.Session):
            sess.headers.update({"Connection": "keep-alive"})

    def _resolve_cloud_password(self, explicit_pw: str | None = None) -> str:
        if explicit_pw:
            return explicit_pw
        if self._cloud_password:
            return self._cloud_password
        fetch_pw = self._fetch_password_fn or fetch_password_from_cmd
        return fetch_pw(self.cloud_pass_cmd)

    def _connect(self, password: str | None = None) -> tuple[bool, float]:
        """Establish persistent Tapo session if not already connected. Returns (was_cold, rtt_ms)."""
        if self.tapo is not None:
            return False, 0.0

        auth_rem = self._auth_circuit_remaining()
        if auth_rem > 0:
            raise RuntimeError(
                f"AUTH_CIRCUIT_OPEN: Auth circuit breaker active ({int(auth_rem)}s remaining)"
            )

        unreach_rem = self._unreachable_remaining()
        if unreach_rem > 0:
            raise ConnectionError(
                f"CAMERA_UNREACHABLE_BACKOFF: Camera unreachable ({int(unreach_rem)}s backoff remaining)"
            )

        t0 = time.perf_counter()

        if self.mock_mode:
            if self.mock_mode == "auth_fail":
                err = RuntimeError("Invalid authentication data")
                self._trip_auth_circuit(self.auth_cooldown_sec, str(err))
                raise err
            if self.mock_mode == "unreachable":
                err = ConnectionError("Mock camera unreachable (No route to host)")
                self._trip_unreachable(str(err))
                raise err
            self.tapo = MockTapoClient(self.host, self.port, mode=self.mock_mode)
            self._configure_keepalive_session(self.tapo)
            self.transport_method = "tpap"
            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms
            self.last_error = None
            return True, rtt_ms

        if not self.host:
            raise RuntimeError("TAPO_HOST is not configured")

        # 1. Fast TCP reachability pre-check BEFORE fetching credentials or calling pytapo
        tcp_probe = self._tcp_reachable_fn or tcp_reachable
        try:
            tcp_probe(self.host, self.port, timeout=TCP_PROBE_TIMEOUT_SEC)
        except OSError as exc:
            self._trip_unreachable(f"TCP connect {self.host}:{self.port} failed: {exc}")
            raise ConnectionError(f"Camera {self.host}:{self.port} unreachable: {exc}") from exc

        # 2. Discover transport method explicitly and FAIL CLOSED without legacy login fallback
        discover_fn = self._discover_login_fn
        tpap_extract_fn = self._tpap_from_discover_fn
        tapo_cls = self._tapo_cls
        if discover_fn is None or tpap_extract_fn is None or tapo_cls is None:
            from pytapo import Tapo
            from pytapo.transport.tpap.tpap import discover_login, tpap_from_discover

            if discover_fn is None:
                discover_fn = discover_login
            if tpap_extract_fn is None:
                tpap_extract_fn = tpap_from_discover
            if tapo_cls is None:
                tapo_cls = Tapo

        discovery = discover_fn(self.host, self.port, timeout=REQUEST_TIMEOUT_SEC)
        if discovery is None:
            self._trip_unreachable(f"Tapo login/discover failed on {self.host}:{self.port}")
            raise ConnectionError(f"Camera {self.host}:{self.port} did not answer login/discover")

        try:
            tpap_info = validate_discovery_response(
                discovery,
                tpap_from_discover_fn=tpap_extract_fn,
                auth_cooldown_sec=self.auth_cooldown_sec,
            )
        except AuthCircuitError as exc:
            self._trip_auth_circuit(exc.cooldown_sec, str(exc))
            raise
        except DiscoveryTransportError as exc:
            self.last_error = sanitize_error(str(exc))
            raise

        # 3. Acquire password in memory only (ONLY after TPAP discovery succeeded!)
        pw = self._resolve_cloud_password(password)

        try:
            # Always pin transportMethod="tpap" (NEVER pass transportMethod=None, which would
            # re-enter pytapo discovery and probe legacy encrypt_type-3 login).
            tapo = tapo_cls(
                self.host,
                "admin",
                pw,
                controlPort=self.port,
                isKLAP=False,
                transportMethod="tpap",
                printDebugInformation=False,
                printWarnInformation=False,
                redactConfidentialInformation=True,
            )
            pw = None
            self._configure_keepalive_session(tapo)
            if tpap_info is not None and hasattr(tapo.transport, "tpapInfo") and tapo.transport.tpapInfo is None:
                tapo.transport.tpapInfo = tpap_info
            self.tapo = tapo
            self.transport_method = getattr(tapo.transport, "method", "tpap")
            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms
            self.last_error = None
            return True, rtt_ms
        except Exception as exc:
            pw = None
            auth_fail, cooldown = is_auth_error(exc)
            if auth_fail:
                self._trip_auth_circuit(cooldown, str(exc))
            elif is_network_error(exc):
                self._trip_unreachable(str(exc))
            else:
                self.last_error = sanitize_error(str(exc))
            raise

    def _is_tpap_transport(self, tapo: Any) -> bool:
        transport = getattr(tapo, "transport", None)
        if transport is None:
            return False
        return (
            getattr(transport, "method", None) == "tpap"
            and hasattr(transport, "session")
            and hasattr(transport, "baseUrl")
            and hasattr(transport, "_headers")
            and hasattr(transport, "_loggedIn")
            and hasattr(transport, "_dropSession")
        )

    def _send_tpap_no_retry(
        self,
        request_obj: dict[str, Any],
        timeout: float | None = None,
    ) -> dict[str, Any]:
        """Strict single-attempt, zero-retry TPAP AES-128-CCM send for non-idempotent moves.

        Matches pytapo.transport.tpap.Tpap._roundTrip framing & sequence increments 100%,
        while guaranteeing ZERO SDK/transport retries after the HTTP POST is dispatched.
        """
        from Crypto.Cipher import AES
        from pytapo.transport.tpap.tpap import TpapError

        if not self._is_tpap_transport(self.tapo):
            raise RuntimeError("No-retry TPAP send requires an active TPAP transport")

        transport = self.tapo.transport
        effective_timeout = self.request_timeout_sec if timeout is None else float(timeout)

        if not transport._loggedIn():
            try:
                transport._login()
            except Exception as exc:
                setattr(exc, "pre_dispatch", True)
                raise

        if (
            not getattr(transport, "stok", None)
            or not getattr(transport, "key", None)
            or not getattr(transport, "nonce", None)
            or getattr(transport, "seq", None) is None
        ):
            err = RuntimeError("TPAP transport session incomplete before dispatch")
            setattr(err, "pre_dispatch", True)
            raise err

        child_id = getattr(self.tapo, "childID", None)
        if child_id:
            full_request: dict[str, Any] = {
                "method": "multipleRequest",
                "params": {
                    "requests": [
                        {
                            "method": "controlChild",
                            "params": {
                                "childControl": {
                                    "device_id": child_id,
                                    "request_data": request_obj,
                                }
                            },
                        }
                    ]
                },
            }
        else:
            full_request = request_obj

        single = full_request.get("method") != "multipleRequest"
        inner = (
            {"method": "multipleRequest", "params": {"requests": [full_request]}}
            if single
            else full_request
        )
        payload = json.dumps(inner, separators=(",", ":")).encode()

        seq = int(transport.seq)
        transport.seq = seq + 1
        nonce = transport.nonce[:8] + struct.pack(">I", seq & 0xFFFFFFFF)
        cipher = AES.new(transport.key, AES.MODE_CCM, nonce=nonce, mac_len=16)
        body = (
            struct.pack(">I", seq & 0xFFFFFFFF)
            + cipher.encrypt(payload)
            + cipher.digest()
        )

        # STRICT SINGLE ATTEMPT: zero retries in pytapo or here; never follow redirects.
        try:
            res = transport.session.post(
                f"{transport.baseUrl}/stok={transport.stok}/ds",
                data=body,
                headers=transport._headers("application/octet-stream"),
                timeout=effective_timeout,
                verify=False,
                allow_redirects=False,
            )
            raw = res.content
        except Exception as exc:
            transport._dropSession()
            if is_pre_dispatch_network_error(exc):
                setattr(exc, "pre_dispatch", True)
            else:
                setattr(exc, "dispatched", True)
            raise

        status_code = int(getattr(res, "status_code", 0) or 0)
        if getattr(res, "is_redirect", False) or (300 <= status_code < 400):
            transport._dropSession()
            msg = f"Unexpected HTTP redirect ({status_code}) on relative move"
            err = TpapError(None, msg)
            setattr(err, "dispatched", True)
            setattr(err, "direct_error_msg", msg)
            raise err

        if raw[:1] == b"{":  # refused before decryption, sent in plain JSON
            try:
                code = json.loads(raw).get("error_code")
            except ValueError:
                code = None
            transport._dropSession()
            err = TpapError(code, "request refused")
            setattr(err, "pre_execution", True)
            raise err

        if len(raw) < 20:
            transport._dropSession()
            err = TpapError(
                None, f"short reply ({len(raw)} bytes, HTTP {res.status_code})"
            )
            setattr(err, "dispatched", True)
            raise err

        reply_seq = struct.unpack(">I", raw[:4])[0]
        reply_nonce = transport.nonce[:8] + struct.pack(">I", reply_seq & 0xFFFFFFFF)
        decipher = AES.new(transport.key, AES.MODE_CCM, nonce=reply_nonce, mac_len=16)
        try:
            plain = decipher.decrypt_and_verify(raw[4:-16], raw[-16:])
            decoded = json.loads(plain)
        except Exception as exc:
            transport._dropSession()
            err = TpapError(None, f"reply failed authentication: {exc}")
            setattr(err, "dispatched", True)
            raise err from exc

        if single:
            responses = (decoded.get("result") or {}).get("responses") or []
            if responses:
                return responses[0]
        return decoded

    def _execute_relative_move_no_retry(self, x: int, y: int) -> bool:
        """Execute a single non-idempotent relative motor.move with zero SDK retries.

        Returns True iff the camera explicitly reported motor limit reached (-64304).
        """
        if isinstance(self.tapo, MockTapoClient):
            try:
                self.tapo.moveMotor(x, y)
                return False
            except Exception as exc:
                if extract_error_code(exc) == -64304:
                    return True
                raise

        req_obj = {
            "method": "multipleRequest",
            "params": {
                "requests": [
                    {
                        "method": "motorMove",
                        "params": {"motor": {"move": {"x_coord": str(x), "y_coord": str(y)}}},
                    }
                ]
            },
        }
        resp = self._send_tpap_no_retry(req_obj, timeout=self.request_timeout_sec)

        def _malformed(detail: str = "Malformed or mismatched motorMove response") -> None:
            if self._is_tpap_transport(self.tapo):
                try:
                    self.tapo.transport._dropSession()
                except Exception:
                    pass
            err = RuntimeError(detail)
            setattr(err, "dispatched", True)
            setattr(err, "direct_error_msg", "Malformed or mismatched motorMove response")
            raise err

        if not isinstance(resp, dict):
            _malformed("Unexpected non-dict TPAP motorMove response")

        if "error_code" in resp:
            top_code = resp.get("error_code")
            if not _is_explicit_int(top_code):
                _malformed("Non-integer top-level error_code in motorMove response")
            if top_code != 0:
                if resp.get("method") == "motorMove" and top_code == -64304:
                    return True
                err = RuntimeError(f"Error: TPAP error, Response: {json.dumps(redact(resp))}")
                setattr(err, "code", top_code)
                if top_code in SESSION_EXPIRED_CODES or top_code in AUTH_ERROR_CODES:
                    setattr(err, "pre_execution", True)
                else:
                    setattr(err, "dispatched", True)
                raise err

        result_obj = resp.get("result")
        if isinstance(result_obj, dict) and "responses" in result_obj:
            responses = result_obj.get("responses")
            if not isinstance(responses, list) or not responses:
                _malformed("Empty or non-list responses in TPAP multipleRequest reply")

            if (
                len(responses) == 1
                and isinstance(responses[0], dict)
                and responses[0].get("method") == "controlChild"
            ):
                child_item = responses[0]
                child_code = child_item.get("error_code")
                if not _is_explicit_int(child_code):
                    _malformed("Missing or non-integer error_code in controlChild reply")
                if child_code != 0:
                    err = RuntimeError(
                        f"Error: controlChild motorMove failed, Response: {json.dumps(redact(child_item))}"
                    )
                    setattr(err, "code", child_code)
                    if child_code in AUTH_ERROR_CODES:
                        setattr(err, "pre_execution", True)
                    else:
                        setattr(err, "dispatched", True)
                    raise err
                inner_resp = (child_item.get("result") or {}).get("response_data")
                if not isinstance(inner_resp, dict):
                    _malformed("Missing response_data in controlChild motorMove reply")
                if "error_code" in inner_resp:
                    inner_top = inner_resp.get("error_code")
                    if not _is_explicit_int(inner_top):
                        _malformed("Non-integer error_code in controlChild response_data")
                    if inner_top != 0:
                        err = RuntimeError(
                            f"Error: motorMove failed, Response: {json.dumps(redact(inner_resp))}"
                        )
                        setattr(err, "code", inner_top)
                        if inner_top in AUTH_ERROR_CODES:
                            setattr(err, "pre_execution", True)
                        else:
                            setattr(err, "dispatched", True)
                        raise err
                responses = (inner_resp.get("result") or {}).get("responses")
                if not isinstance(responses, list) or not responses:
                    _malformed("Empty or non-list inner responses in controlChild motorMove reply")

            motor_entries = [
                it for it in responses
                if isinstance(it, dict) and it.get("method") == "motorMove"
            ]
            if len(motor_entries) != 1:
                _malformed("Missing or mismatched motorMove entry in responses")

            item = motor_entries[0]
            item_code = item.get("error_code")
            if not _is_explicit_int(item_code):
                _malformed("Missing or non-integer error_code in motorMove entry")
        elif resp.get("method") == "motorMove" and _is_explicit_int(resp.get("error_code")):
            item = resp
            item_code = resp["error_code"]
        else:
            _malformed("Malformed or mismatched motorMove response")

        if item_code == -64304:
            return True
        if item_code != 0:
            err = RuntimeError(f"Error: motorMove failed, Response: {json.dumps(redact(item))}")
            setattr(err, "code", item_code)
            if item_code in AUTH_ERROR_CODES:
                setattr(err, "pre_execution", True)
            else:
                setattr(err, "dispatched", True)
            raise err
        return False

    def _validate_stop_move_reply(
        self, resp: Any, expected_method: str = "stopMove"
    ) -> tuple[bool, int | None, str | None, bool]:
        """Strictly validate a stopMove reply.

        Returns (confirmed, error_code, error_message, malformed_or_mismatched).
        Requires an explicit entry matching `expected_method` with an explicit
        integer (non-bool) `error_code == 0`.
        """

        def _raise_if_auth_or_session(code: int, payload: Any) -> None:
            if code in AUTH_ERROR_CODES or code in SESSION_EXPIRED_CODES:
                err = RuntimeError(
                    f"Error: {expected_method} rejected (error_code={code}), "
                    f"Response: {json.dumps(redact(payload))}"
                )
                setattr(err, "code", code)
                raise err

        responses: list[Any] | None = None

        if isinstance(resp, list):
            responses = resp
        elif isinstance(resp, dict):
            if "error_code" in resp:
                top_code = resp.get("error_code")
                if not _is_explicit_int(top_code):
                    return (
                        False,
                        None,
                        f"Malformed {expected_method} response: non-integer top-level error_code",
                        True,
                    )
                if top_code != 0:
                    _raise_if_auth_or_session(top_code, resp)
                    return (
                        False,
                        top_code,
                        sanitize_error(
                            resp.get("err_msg")
                            or f"{expected_method} failed (error_code={top_code})"
                        ),
                        False,
                    )

            result_obj = resp.get("result")
            if isinstance(result_obj, dict) and "responses" in result_obj:
                raw_responses = result_obj.get("responses")
                if not isinstance(raw_responses, list) or not raw_responses:
                    return (
                        False,
                        None,
                        f"Malformed {expected_method} response: empty or non-list responses",
                        True,
                    )
                if (
                    len(raw_responses) == 1
                    and isinstance(raw_responses[0], dict)
                    and raw_responses[0].get("method") == "controlChild"
                ):
                    child_item = raw_responses[0]
                    child_code = child_item.get("error_code")
                    if not _is_explicit_int(child_code):
                        return (
                            False,
                            None,
                            f"Malformed controlChild {expected_method} response: missing or non-integer error_code",
                            True,
                        )
                    if child_code != 0:
                        _raise_if_auth_or_session(child_code, child_item)
                        return (
                            False,
                            child_code,
                            sanitize_error(
                                child_item.get("err_msg")
                                or f"controlChild {expected_method} failed (error_code={child_code})"
                            ),
                            False,
                        )
                    inner_resp = (child_item.get("result") or {}).get("response_data")
                    if not isinstance(inner_resp, dict):
                        return (
                            False,
                            None,
                            f"Malformed controlChild {expected_method} response: missing response_data",
                            True,
                        )
                    if "error_code" in inner_resp:
                        inner_top = inner_resp.get("error_code")
                        if not _is_explicit_int(inner_top):
                            return (
                                False,
                                None,
                                f"Malformed controlChild {expected_method} response: non-integer response_data error_code",
                                True,
                            )
                        if inner_top != 0:
                            _raise_if_auth_or_session(inner_top, inner_resp)
                            return (
                                False,
                                inner_top,
                                sanitize_error(
                                    inner_resp.get("err_msg")
                                    or f"{expected_method} failed (error_code={inner_top})"
                                ),
                                False,
                            )
                    inner_responses = (inner_resp.get("result") or {}).get("responses")
                    if not isinstance(inner_responses, list) or not inner_responses:
                        return (
                            False,
                            None,
                            f"Malformed controlChild {expected_method} response: empty or non-list inner responses",
                            True,
                        )
                    responses = inner_responses
                else:
                    responses = raw_responses
            elif resp.get("method") == expected_method:
                item_code = resp.get("error_code")
                if not _is_explicit_int(item_code):
                    return (
                        False,
                        None,
                        f"Malformed {expected_method} response: missing or non-integer error_code",
                        True,
                    )
                if item_code != 0:
                    _raise_if_auth_or_session(item_code, resp)
                    return (
                        False,
                        item_code,
                        sanitize_error(
                            resp.get("err_msg")
                            or f"{expected_method} failed (error_code={item_code})"
                        ),
                        False,
                    )
                return True, 0, None, False
            else:
                return (
                    False,
                    None,
                    f"Malformed or mismatched {expected_method} response (method={resp.get('method')!r})",
                    True,
                )
        else:
            return (
                False,
                None,
                f"Malformed {expected_method} response: unexpected reply type {type(resp).__name__}",
                True,
            )

        assert responses is not None
        for it in responses:
            if isinstance(it, dict):
                it_code = it.get("error_code")
                if _is_explicit_int(it_code) and (
                    it_code in AUTH_ERROR_CODES or it_code in SESSION_EXPIRED_CODES
                ):
                    _raise_if_auth_or_session(it_code, it)

        matched = [
            it
            for it in responses
            if isinstance(it, dict) and it.get("method") == expected_method
        ]
        if len(matched) != 1:
            seen = [it.get("method") if isinstance(it, dict) else type(it).__name__ for it in responses]
            return (
                False,
                None,
                f"Malformed or mismatched {expected_method} response (methods={seen!r})",
                True,
            )

        item = matched[0]
        item_code = item.get("error_code")
        if not _is_explicit_int(item_code):
            return (
                False,
                None,
                f"Malformed {expected_method} response: missing or non-integer error_code",
                True,
            )
        if item_code != 0:
            _raise_if_auth_or_session(item_code, item)
            return (
                False,
                item_code,
                sanitize_error(
                    item.get("err_msg")
                    or f"{expected_method} failed (error_code={item_code})"
                ),
                False,
            )
        return True, 0, None, False

    def _execute_stop_move(
        self, tapo: Any, method_name: str = "stopMove"
    ) -> tuple[bool, int | None, str | None]:
        """Execute motor stop and strictly validate the matching stop entry."""
        req_obj = {
            "method": "multipleRequest",
            "params": {
                "requests": [
                    {
                        "method": method_name,
                        "params": {"motor": {"stop": "null"}},
                    }
                ]
            },
        }
        if self._is_tpap_transport(tapo):
            resp = self._send_tpap_no_retry(req_obj, timeout=self.request_timeout_sec)
        else:
            resp = tapo.executeFunction("multipleRequest", req_obj["params"])

        confirmed, err_code, err_msg, malformed = self._validate_stop_move_reply(
            resp, expected_method=method_name
        )
        if not confirmed and malformed and self._is_tpap_transport(tapo):
            try:
                tapo.transport._dropSession()
            except Exception:
                pass
        return confirmed, err_code, err_msg

    def _call_with_session_guard(self, fn):
        """Run a Tapo SDK operation with single re-auth guard and circuit breaker protection."""
        self._connect()
        try:
            return fn(self.tapo)
        except Exception as exc:
            code = extract_error_code(exc)
            auth_fail, cooldown = is_auth_error(exc)
            if auth_fail:
                self._trip_auth_circuit(cooldown, str(exc))
                raise
            if is_network_error(exc):
                self._trip_unreachable(str(exc))
                raise
            if code in SESSION_EXPIRED_CODES:
                self._drop_client()
                try:
                    self._connect()
                    return fn(self.tapo)
                except Exception as exc2:
                    auth_fail2, cooldown2 = is_auth_error(exc2)
                    if auth_fail2 or extract_error_code(exc2) in SESSION_EXPIRED_CODES:
                        self._trip_auth_circuit(
                            max(cooldown2, self.auth_cooldown_sec),
                            f"Re-authentication failed: {exc2}",
                        )
                    elif is_network_error(exc2):
                        self._trip_unreachable(str(exc2))
                    raise
            raise

    def _probe_capabilities(self, tapo: Any) -> dict[str, Any]:
        """Probe read-only camera capabilities.

        Aborts the entire probe sequence immediately on the first auth/lockout,
        session-expired (-40401/-40421), network, or non-benign error. Only benign
        unsupported-method/parameter errors are captured per-probe.
        """
        out: dict[str, Any] = {}
        bi = (tapo.basicInfo or {}).get("device_info", {}).get("basic_info", {})
        out["device"] = {
            k: bi.get(k)
            for k in ("device_model", "device_type", "sw_version", "hw_version", "region")
            if k in bi
        }

        def safe_call(fn):
            try:
                return {"ok": True, "data": redact(fn())}
            except Exception as e:
                if is_benign_unsupported_error(e):
                    return {"ok": False, "error": sanitize_error(str(e)), "code": extract_error_code(e)}
                raise

        out["motor"] = safe_call(tapo.getMotorCapability)
        out["moduleSpec"] = safe_call(tapo.getModuleSpec)
        out["videoCapability"] = safe_call(tapo.getVideoCapability)
        out["videoQualities"] = safe_call(tapo.getVideoQualities)
        out["autoTrack"] = safe_call(tapo.getAutoTrackTarget)
        out["smartTrack"] = safe_call(tapo.getSmartTrackConfig)
        return out

    def _read_track_switches_once(self) -> tuple[bool | None, bool | None, dict[str, Any]]:
        """Read both target_track and smart_track switches in one multipleRequest."""

        def _read(tapo: Any):
            reqs = [
                {
                    "method": "getTargetTrackConfig",
                    "params": {"target_track": {"name": ["target_track_info"]}},
                },
                {
                    "method": "getSmartTrackConfig",
                    "params": {"smart_track": {"name": "smart_track_info"}},
                },
            ]
            return tapo.executeFunction("multipleRequest", {"requests": reqs})

        responses = self._call_with_session_guard(_read)
        hw_auto: bool | None = None
        hw_people: bool | None = None
        read_errors: dict[str, Any] = {}

        by_method: dict[str, dict[str, Any]] = {}
        fallback_items: list[dict[str, Any]] = []
        for item in responses if isinstance(responses, list) else []:
            if not isinstance(item, dict):
                continue
            code = item.get("error_code", 0)
            if isinstance(code, int) and code in AUTH_ERROR_CODES:
                err = AuthCircuitError(
                    f"Camera rejected track switch read (error_code={code})",
                    code=code,
                    cooldown_sec=self.auth_cooldown_sec,
                )
                self._trip_auth_circuit(err.cooldown_sec, str(err))
                raise err
            method_name = item.get("method")
            if isinstance(method_name, str):
                by_method[method_name] = item
            else:
                fallback_items.append(item)

        tt_item = by_method.get("getTargetTrackConfig")
        if tt_item is None:
            for item in fallback_items:
                if "target_track" in (item.get("result") or {}):
                    tt_item = item
                    break
        if tt_item is None:
            read_errors["getTargetTrackConfig"] = "Missing response for getTargetTrackConfig"
        elif tt_item.get("error_code", 0) != 0:
            read_errors["getTargetTrackConfig"] = sanitize_error(
                tt_item.get("err_msg") or f"error_code={tt_item.get('error_code')}"
            )
        else:
            res = tt_item.get("result") or {}
            info = (res.get("target_track") or {}).get("target_track_info") or {}
            if "enabled" in info:
                raw_en = info["enabled"]
                if raw_en == "on" or raw_en is True:
                    hw_auto = True
                    self.auto_track_supported = True
                elif raw_en == "off" or raw_en is False:
                    hw_auto = False
                    self.auto_track_supported = True
                else:
                    read_errors["getTargetTrackConfig"] = "Unrecognized target_track_info.enabled value"
            else:
                read_errors["getTargetTrackConfig"] = "Missing target_track_info.enabled in response"

        st_item = by_method.get("getSmartTrackConfig")
        if st_item is None:
            for item in fallback_items:
                if "smart_track" in (item.get("result") or {}):
                    st_item = item
                    break
        if st_item is None:
            read_errors["getSmartTrackConfig"] = "Missing response for getSmartTrackConfig"
        elif st_item.get("error_code", 0) != 0:
            read_errors["getSmartTrackConfig"] = sanitize_error(
                st_item.get("err_msg") or f"error_code={st_item.get('error_code')}"
            )
        else:
            res = st_item.get("result") or {}
            st_ok, st_key, st_val = detect_smart_track_people_key(res)
            if st_ok and st_val is not None:
                self.smart_track_supported = True
                self.smart_track_people_key = st_key
                hw_people = st_val
            else:
                if st_ok:
                    self.smart_track_supported = True
                    self.smart_track_people_key = st_key
                read_errors["getSmartTrackConfig"] = (
                    "Unrecognized smart_track people toggle value"
                    if st_ok
                    else "Unrecognized smart_track people toggle key"
                )

        return hw_auto, hw_people, read_errors

    def handle_command(self, req: dict[str, Any]) -> dict[str, Any]:
        cmd = req.get("cmd")
        # Extract & remove any secret fields immediately so req can never accidentally retain them
        pw = req.pop("cloudPassword", None)
        if pw is None:
            pw = req.pop("password", None)
        pass_cmd = req.pop("cloudPassCmd", None)

        if pw:
            self._cloud_password = str(pw)
        if pass_cmd:
            self.cloud_pass_cmd = str(pass_cmd).strip()

        if cmd == "ping":
            return {"ok": True, "pong": True}

        if cmd == "status":
            return {
                "ok": True,
                "connected": self.tapo is not None,
                "transport": "direct-443",
                "transportMethod": self.transport_method,
                "lastRttMs": self.last_rtt_ms,
                "circuitOpen": self._auth_circuit_remaining() > 0,
                "circuitRemainingSec": round(self._auth_circuit_remaining(), 1),
                "unreachableBackoffSec": round(self._unreachable_remaining(), 1),
                "capabilitiesCached": self.capabilities is not None,
                "motorRange": self.motor_range,
                "manualMoveSupported": self.manual_move_supported,
                "stopSupported": self.stop_supported,
                "autoTrackSupported": self.auto_track_supported,
                "smartTrackSupported": self.smart_track_supported,
                "lastError": self.last_error,
            }

        if cmd == "reset_circuit":
            self.auth_circuit_until = 0.0
            self.unreachable_until = 0.0
            self.last_error = None
            return {"ok": True, "circuitOpen": False}

        if cmd == "close":
            self._cloud_password = None
            self._drop_client()
            return {"ok": True, "closed": True}

        if cmd in ("init", "connect"):
            if req.get("host"):
                new_host = str(req["host"])
                if new_host != self.host:
                    self._drop_client()
                    self.host = new_host
            if req.get("port"):
                new_port = int(req["port"])
                if new_port != self.port:
                    self._drop_client()
                    self.port = new_port
            if cmd == "init" and req.get("connect", False) is False:
                pw = None
                return {
                    "ok": True,
                    "initialized": True,
                    "connected": self.tapo is not None,
                    "transport": "direct-443",
                }
            was_cold, rtt_ms = self._connect(password=pw)
            pw = None
            return {
                "ok": True,
                "connected": True,
                "cold": was_cold,
                "rttMs": rtt_ms,
                "transport": "direct-443",
                "transportMethod": self.transport_method,
            }

        if cmd == "capabilities":
            refresh = bool(req.get("refresh", False))
            if self.capabilities is not None and not refresh:
                return {
                    "ok": True,
                    "cached": True,
                    "transport": "direct-443",
                    "motorRange": self.motor_range,
                    "manualMoveSupported": self.manual_move_supported,
                    "stopSupported": self.stop_supported,
                    "autoTrackSupported": self.auto_track_supported,
                    "smartTrackSupported": self.smart_track_supported,
                    "capabilities": self.capabilities,
                }

            t0 = time.perf_counter()
            caps = self._call_with_session_guard(self._probe_capabilities)
            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms
            self.capabilities = caps

            motor_data = caps["motor"].get("data") if caps["motor"].get("ok") else None
            spec_data = caps["moduleSpec"].get("data") if caps["moduleSpec"].get("ok") else None
            self.motor_range = parse_motor_range(motor_data)
            self.manual_move_supported, self.stop_supported = detect_motor_methods(motor_data, spec_data)
            self.auto_track_supported = bool(caps["autoTrack"].get("ok"))
            st_ok, st_key, _ = detect_smart_track_people_key(
                caps["smartTrack"].get("data") if caps["smartTrack"].get("ok") else None
            )
            self.smart_track_supported = st_ok
            self.smart_track_people_key = st_key

            return {
                "ok": True,
                "cached": False,
                "rttMs": rtt_ms,
                "transport": "direct-443",
                "motorRange": self.motor_range,
                "manualMoveSupported": self.manual_move_supported,
                "stopSupported": self.stop_supported,
                "autoTrackSupported": self.auto_track_supported,
                "smartTrackSupported": self.smart_track_supported,
                "smartTrackPeopleKey": self.smart_track_people_key,
                "capabilities": caps,
            }

        if cmd == "move":
            x_raw = int(round(float(req.get("x", 0))))
            y_raw = int(round(float(req.get("y", 0))))
            x = max(self.motor_range["minX"], min(self.motor_range["maxX"], x_raw))
            y = max(self.motor_range["minY"], min(self.motor_range["maxY"], y_raw))
            if x == 0 and y == 0:
                return {"ok": True, "x": 0, "y": 0, "rttMs": 0.0, "transport": "direct-443"}

            t0 = time.perf_counter()
            limit_reached = False
            self._connect()

            def _transport_uncertain_reply(exc: Exception) -> dict[str, Any]:
                if is_network_error(exc):
                    self._trip_unreachable(str(exc))
                else:
                    self.last_error = sanitize_error(str(exc))
                direct_msg = getattr(exc, "direct_error_msg", None)
                err_msg = (
                    direct_msg
                    if isinstance(direct_msg, str) and direct_msg
                    else f"Direct PTZ move failed after dispatch; outcome unknown (not replayed): {exc}"
                )
                return {
                    "ok": False,
                    "dispatched": True,
                    "outcomeUnknown": True,
                    "errorKind": "transport_uncertain",
                    "circuitOpen": self._auth_circuit_remaining() > 0,
                    "circuitRemainingSec": round(self._auth_circuit_remaining(), 1),
                    "unreachableBackoffSec": round(self._unreachable_remaining(), 1),
                    "transport": "direct-443",
                    "error": sanitize_error(err_msg),
                }

            try:
                limit_reached = self._execute_relative_move_no_retry(x, y)
            except Exception as exc:
                code = extract_error_code(exc)
                auth_fail, cooldown = is_auth_error(exc)
                pre_dispatch = bool(getattr(exc, "pre_dispatch", False)) or is_pre_dispatch_network_error(exc)
                pre_execution = bool(getattr(exc, "pre_execution", False))

                if pre_dispatch:
                    if auth_fail:
                        self._trip_auth_circuit(cooldown, str(exc))
                    elif is_network_error(exc):
                        self._trip_unreachable(str(exc))
                    else:
                        self.last_error = sanitize_error(str(exc))
                    raise

                if auth_fail:
                    self._trip_auth_circuit(cooldown, str(exc))
                    if pre_execution:
                        raise
                    return _transport_uncertain_reply(exc)

                if pre_execution and code in SESSION_EXPIRED_CODES:
                    self._drop_client()
                    self._connect()
                    try:
                        limit_reached = self._execute_relative_move_no_retry(x, y)
                    except Exception as exc2:
                        auth_fail2, cooldown2 = is_auth_error(exc2)
                        pre_dispatch2 = bool(getattr(exc2, "pre_dispatch", False)) or is_pre_dispatch_network_error(exc2)
                        pre_exec2 = bool(getattr(exc2, "pre_execution", False))
                        if auth_fail2 or (pre_exec2 and extract_error_code(exc2) in SESSION_EXPIRED_CODES):
                            self._trip_auth_circuit(
                                max(cooldown2, self.auth_cooldown_sec),
                                f"Re-authentication failed: {exc2}",
                            )
                            if pre_dispatch2 or pre_exec2:
                                raise
                            return _transport_uncertain_reply(exc2)
                        if pre_dispatch2:
                            if is_network_error(exc2):
                                self._trip_unreachable(str(exc2))
                            else:
                                self.last_error = sanitize_error(str(exc2))
                            raise
                        return _transport_uncertain_reply(exc2)
                else:
                    return _transport_uncertain_reply(exc)

            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms
            return {
                "ok": True,
                "x": x,
                "y": y,
                "limitReached": limit_reached,
                "rttMs": rtt_ms,
                "transport": "direct-443",
            }

        if cmd == "manual_move":
            if self.capabilities is not None and not self.manual_move_supported:
                return {
                    "ok": False,
                    "errorKind": "unsupported",
                    "error": "Camera does not advertise motor.manual_move support",
                }
            xs = int(round(float(req.get("xSpeed", 0))))
            ys = int(round(float(req.get("ySpeed", 0))))
            t0 = time.perf_counter()
            try:
                self._call_with_session_guard(
                    lambda tapo: tapo.executeFunction(
                        "manualMove",
                        {"motor": {"manual_move": {"x_coord": str(xs), "y_coord": str(ys)}}},
                    )
                )
            except Exception as exc:
                code = extract_error_code(exc)
                if code in (-40105, -40106, -40210):
                    self.manual_move_supported = False
                    return {
                        "ok": False,
                        "errorKind": "unsupported",
                        "error": f"manual_move unsupported (code={code})",
                    }
                raise
            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms
            return {
                "ok": True,
                "xSpeed": xs,
                "ySpeed": ys,
                "rttMs": rtt_ms,
                "transport": "direct-443",
            }

        if cmd == "stop_move":
            if self.capabilities is not None and not self.stop_supported:
                return {
                    "ok": False,
                    "stopUnconfirmed": True,
                    "errorKind": "unsupported",
                    "transport": "direct-443",
                    "error": "Camera does not advertise motor.stop support",
                }
            t0 = time.perf_counter()
            try:
                confirmed, stop_code, stop_err = self._call_with_session_guard(
                    self._execute_stop_move
                )
            except Exception as exc:
                code = extract_error_code(exc)
                if code in (-40105, -40106, -40210):
                    self.stop_supported = False
                    return {
                        "ok": False,
                        "stopUnconfirmed": True,
                        "errorKind": "unsupported",
                        "transport": "direct-443",
                        "error": f"stop_move unsupported (code={code})",
                    }
                auth_fail, _ = is_auth_error(exc)
                if auth_fail or "AUTH_CIRCUIT_OPEN" in str(exc):
                    raise
                if is_network_error(exc) or "CAMERA_UNREACHABLE_BACKOFF" in str(exc):
                    return {
                        "ok": False,
                        "stopUnconfirmed": True,
                        "errorKind": "unreachable",
                        "unreachableBackoffSec": round(self._unreachable_remaining(), 1),
                        "transport": "direct-443",
                        "error": sanitize_error(f"stop_move failed: {exc}"),
                    }
                return {
                    "ok": False,
                    "stopUnconfirmed": True,
                    "errorKind": "transport_uncertain",
                    "transport": "direct-443",
                    "error": sanitize_error(f"stop_move unconfirmed: {exc}"),
                }

            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms
            if not confirmed:
                if stop_code in (-40105, -40106, -40210):
                    self.stop_supported = False
                    return {
                        "ok": False,
                        "stopUnconfirmed": True,
                        "errorKind": "unsupported",
                        "rttMs": rtt_ms,
                        "transport": "direct-443",
                        "error": sanitize_error(
                            stop_err or f"stop_move unsupported (code={stop_code})"
                        ),
                    }
                return {
                    "ok": False,
                    "stopUnconfirmed": True,
                    "errorKind": "transport_uncertain",
                    "rttMs": rtt_ms,
                    "transport": "direct-443",
                    "error": sanitize_error(
                        stop_err or "Malformed or mismatched stopMove response"
                    ),
                }
            return {"ok": True, "rttMs": rtt_ms, "transport": "direct-443"}

        if cmd == "read_track_switches":
            t0 = time.perf_counter()
            hw_auto, hw_people, read_errors = self._read_track_switches_once()
            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms

            if hw_auto is None and hw_people is None:
                return {
                    "ok": False,
                    "errorKind": "unsupported",
                    "hwAutoTrack": None,
                    "hwSmartTrackPeople": None,
                    "switchErrors": read_errors,
                    "error": "Direct track switch read returned no recognized track config",
                }
            reply: dict[str, Any] = {
                "ok": True,
                "hwAutoTrack": hw_auto,
                "hwSmartTrackPeople": hw_people,
                "smartTrackPeopleKey": self.smart_track_people_key,
                "rttMs": rtt_ms,
                "transport": "direct-443",
            }
            if read_errors:
                reply["switchErrors"] = read_errors
            return reply

        if cmd == "set_hw_auto_track":
            target_auto: bool | None = None
            target_smart: bool | None = None
            explicit_smart = False

            raw_enabled = req.get("enabled")
            if isinstance(raw_enabled, dict):
                if "autoTrack" in raw_enabled and raw_enabled["autoTrack"] is not None:
                    target_auto = bool(raw_enabled["autoTrack"])
                if "smartTrackPeople" in raw_enabled and raw_enabled["smartTrackPeople"] is not None:
                    target_smart = bool(raw_enabled["smartTrackPeople"])
                    explicit_smart = True
            elif raw_enabled is not None:
                target_auto = bool(raw_enabled)
                target_smart = bool(raw_enabled)

            if "autoTrack" in req and req["autoTrack"] is not None:
                target_auto = bool(req["autoTrack"])
            if "smartTrackPeople" in req and req["smartTrackPeople"] is not None:
                target_smart = bool(req["smartTrackPeople"])
                explicit_smart = True

            if target_auto is None and target_smart is None:
                return {
                    "ok": False,
                    "errorKind": "bad_request",
                    "error": "set_hw_auto_track requires boolean enabled or autoTrack/smartTrackPeople",
                }

            t0 = time.perf_counter()

            if (
                target_smart is not None
                and self.smart_track_people_key is None
                and self.smart_track_supported is not False
            ):
                try:
                    st = self._call_with_session_guard(lambda tapo: tapo.getSmartTrackConfig())
                    st_ok, st_key, _ = detect_smart_track_people_key(st)
                    self.smart_track_supported = st_ok
                    self.smart_track_people_key = st_key
                except Exception as exc:
                    if is_benign_unsupported_error(exc):
                        self.smart_track_supported = False
                    else:
                        raise

            expect_smart = bool(
                target_smart is not None and self.smart_track_supported and self.smart_track_people_key
            )
            expected_methods: list[str] = []
            if target_auto is not None:
                expected_methods.append("setTargetTrackConfig")
            if expect_smart:
                expected_methods.append("setSmartTrackConfig")

            if not expected_methods:
                return {
                    "ok": False,
                    "partialFailure": False,
                    "verified": False,
                    "errorKind": "unsupported",
                    "error": "Requested tracking switch is not supported by camera",
                    "transport": "direct-443",
                }

            def _write(tapo: Any):
                reqs: list[dict[str, Any]] = []
                if target_auto is not None:
                    reqs.append(
                        {
                            "method": "setTargetTrackConfig",
                            "params": {
                                "target_track": {
                                    "target_track_info": {
                                        "enabled": "on" if target_auto else "off"
                                    }
                                }
                            },
                        }
                    )
                if expect_smart:
                    reqs.append(
                        {
                            "method": "setSmartTrackConfig",
                            "params": {
                                "smart_track": {
                                    "smart_track_info": {
                                        self.smart_track_people_key: "on" if target_smart else "off"
                                    }
                                }
                            },
                        }
                    )
                return tapo.executeFunction("multipleRequest", {"requests": reqs})

            responses = self._call_with_session_guard(_write)

            by_method: dict[str, dict[str, Any]] = {}
            for item in responses if isinstance(responses, list) else []:
                if not isinstance(item, dict):
                    continue
                code = item.get("error_code", 0)
                if isinstance(code, int) and code in AUTH_ERROR_CODES:
                    err = AuthCircuitError(
                        f"Camera rejected track switch write (error_code={code})",
                        code=code,
                        cooldown_sec=self.auth_cooldown_sec,
                    )
                    self._trip_auth_circuit(err.cooldown_sec, str(err))
                    raise err
                m_name = item.get("method")
                if isinstance(m_name, str):
                    by_method[m_name] = item

            write_results: dict[str, dict[str, Any]] = {}
            switch_errors: dict[str, str] = {}
            for m_name in expected_methods:
                item = by_method.get(m_name)
                if item is None:
                    msg = f"Missing response for {m_name}"
                    write_results[m_name] = {"ok": False, "code": None, "error": msg}
                    switch_errors[m_name] = msg
                elif item.get("error_code", 0) != 0:
                    code = item.get("error_code")
                    msg = sanitize_error(item.get("err_msg") or f"{m_name} failed (error_code={code})")
                    write_results[m_name] = {"ok": False, "code": code, "error": msg}
                    switch_errors[m_name] = msg
                else:
                    write_results[m_name] = {"ok": True, "code": 0}

            if explicit_smart and not expect_smart:
                msg = "smartTrackPeople not supported by camera"
                write_results["setSmartTrackConfig"] = {"ok": False, "code": None, "error": msg}
                switch_errors["setSmartTrackConfig"] = msg

            hw_auto: bool | None = None
            hw_people: bool | None = None
            read_errors: dict[str, Any] = {}
            readback_ok = True
            try:
                hw_auto, hw_people, read_errors = self._read_track_switches_once()
            except Exception as exc:
                auth_fail, _ = is_auth_error(exc)
                if auth_fail:
                    raise
                readback_ok = False
                switch_errors["readBack"] = sanitize_error(f"Switch read-back failed: {exc}")

            if readback_ok:
                if target_auto is not None and hw_auto is not target_auto:
                    readback_ok = False
                    switch_errors["targetTrackReadBack"] = (
                        f"Expected hwAutoTrack={target_auto}, read back {hw_auto}"
                        + (f" ({read_errors['getTargetTrackConfig']})" if "getTargetTrackConfig" in read_errors else "")
                    )
                if expect_smart and hw_people is not target_smart:
                    readback_ok = False
                    switch_errors["smartTrackReadBack"] = (
                        f"Expected hwSmartTrackPeople={target_smart}, read back {hw_people}"
                        + (f" ({read_errors['getSmartTrackConfig']})" if "getSmartTrackConfig" in read_errors else "")
                    )

            rtt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            self.last_rtt_ms = rtt_ms

            all_writes_ok = all(r["ok"] for r in write_results.values())
            any_writes_ok = any(r["ok"] for r in write_results.values())

            if all_writes_ok and readback_ok:
                return {
                    "ok": True,
                    "verified": True,
                    "hwAutoTrack": hw_auto,
                    "hwSmartTrackPeople": hw_people,
                    "writeResults": write_results,
                    "rttMs": rtt_ms,
                    "transport": "direct-443",
                }

            all_unsupported = (
                not any_writes_ok
                and len(write_results) > 0
                and all(r.get("code") in BENIGN_UNSUPPORTED_CODES for r in write_results.values())
            )
            partial_failure = (any_writes_ok and not all_writes_ok) or (all_writes_ok and not readback_ok)
            error_kind = (
                "unsupported"
                if all_unsupported
                else "partial_failure"
                if partial_failure
                else "write_failed"
            )
            detail = "; ".join(f"{k}: {v}" for k, v in switch_errors.items()) or "Track switch write failed"
            return {
                "ok": False,
                "partialFailure": partial_failure,
                "verified": False,
                "errorKind": error_kind,
                "hwAutoTrack": hw_auto,
                "hwSmartTrackPeople": hw_people,
                "writeResults": write_results,
                "switchErrors": switch_errors,
                "rttMs": rtt_ms,
                "transport": "direct-443",
                "error": sanitize_error(detail),
            }

        return {"ok": False, "errorKind": "bad_request", "error": f"Unknown command: {cmd}"}


def main() -> int:
    parser = argparse.ArgumentParser(description="Direct port-443 Tapo C660 PTZ stdio daemon")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--cloud-pass-cmd", default=os.environ.get("TAPO_CLOUD_PASS_CMD", ""))
    parser.add_argument("--auth-cooldown-sec", type=float, default=DEFAULT_AUTH_COOLDOWN_SEC)
    parser.add_argument("--unreachable-cooldown-sec", type=float, default=DEFAULT_UNREACHABLE_COOLDOWN_SEC)
    parser.add_argument(
        "--mock",
        choices=[
            "ok",
            "auth_fail",
            "unreachable",
            "fail_move",
            "late_move",
            "pre_dispatch_fail",
            "partial_track_fail",
            "cap_auth_fail",
            "no_stop",
        ],
        default=None,
    )
    args = parser.parse_args()

    # Reserve fd 1 exclusively for protocol JSON lines; route any stray library prints to stderr.
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    proto_out = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)

    daemon = TapoPTZDaemon(
        host=args.host,
        port=args.port,
        cloud_pass_cmd=args.cloud_pass_cmd,
        auth_cooldown_sec=args.auth_cooldown_sec,
        unreachable_cooldown_sec=args.unreachable_cooldown_sec,
        mock_mode=args.mock,
    )

    def send(payload: dict[str, Any]) -> None:
        proto_out.write(json.dumps(payload, separators=(",", ":")) + "\n")
        proto_out.flush()

    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                if not isinstance(req, dict):
                    send({"id": None, "ok": False, "errorKind": "bad_request", "error": "JSON object required"})
                    continue
                req_id = req.get("id")
                res = daemon.handle_command(req)
                res["id"] = req_id
                send(res)
                if req.get("cmd") == "close":
                    break
            except Exception as exc:
                auth_fail, _ = is_auth_error(exc)
                if isinstance(exc, DiscoveryTransportError):
                    err_kind = exc.error_kind
                elif "AUTH_CIRCUIT_OPEN" in str(exc) or auth_fail:
                    err_kind = "auth_circuit"
                elif is_network_error(exc) or "CAMERA_UNREACHABLE_BACKOFF" in str(exc):
                    err_kind = "unreachable"
                else:
                    err_kind = "error"
                pre_dispatch = err_kind in (
                    "auth_circuit",
                    "unreachable",
                    "unsupported_transport",
                    "discovery_failed",
                )
                send(
                    {
                        "id": req_id,
                        "ok": False,
                        "errorKind": err_kind,
                        "dispatched": False if pre_dispatch else None,
                        "circuitOpen": daemon._auth_circuit_remaining() > 0,
                        "circuitRemainingSec": round(daemon._auth_circuit_remaining(), 1),
                        "unreachableBackoffSec": round(daemon._unreachable_remaining(), 1),
                        "error": sanitize_error(str(exc)),
                    }
                )
    finally:
        daemon._cloud_password = None
        daemon._drop_client()
        try:
            proto_out.close()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
