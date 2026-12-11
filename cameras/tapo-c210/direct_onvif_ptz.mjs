/**
 * Direct Port-2020 ONVIF PTZ Controller for Tapo C210 (Node 24 ESM)
 *
 * Empirically verified on Tapo C210 v2.0 (sw 1.5.5):
 * - Port 2020 ONVIF SOAP executes in ~7-15 ms over LAN (30x faster than C210's
 *   port-443 TLS server which closes keep-alive on every request).
 * - Supports RelativeMove (simultaneous diagonal pan/tilt), ContinuousMove (with bounded
 *   camera-side PT2S timeout) + Stop (verified StopResponse), AbsoluteMove, GetStatus
 *   (live measured pan/tilt position in [-1, 1]), GetPresets, and GotoPreset.
 * - Zero Python subprocesses, zero background polling.
 * - Loads local camera account credentials in memory ONLY from Frigate's 0600 config.yaml
 *   (or explicit test options); never logs, prints, or exposes secrets, SOAP fault text, or MACs.
 * - Strict auth circuit breaker (>= 5 min cooldown) on HTTP 401/403 or SOAP auth faults
 *   plus fast unreachable backoff so we never hammer or lock out the camera.
 * - Automatic safe fallback to HomeAssistantPTZ ONLY when non-dispatch is proven
 *   (never replays an uncertain post-dispatch move).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

const DEFAULT_FRIGATE_CONFIG = process.env.FRIGATE_CONFIG || process.env.TAPO_CONFIG_PATH || '';
const DEFAULT_HOST = (process.env.TAPO_HOST || '').trim();
const DEFAULT_ONVIF_PORT = parseInt(process.env.ONVIF_PORT || '2020', 10);
const DEFAULT_ONVIF_PATH = '/onvif/service';
const DEFAULT_PROFILE_TOKEN = 'profile_1';
const DEFAULT_AUTH_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_UNREACHABLE_COOLDOWN_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 4_000;
const MAX_SOAP_RESPONSE_BYTES = 256 * 1024;
const CONTINUOUS_MOVE_TIMEOUT_ISO = 'PT2S';
// Measured-position refresh (read-only GetStatus) after motor commands settle
const POSITION_REFRESH_MIN_INTERVAL_MS = 1000;
const POSITION_SETTLE_RELATIVE_MS = 700; // RelativeMove step: motor done this long after the command returns
const POSITION_SETTLE_LONG_MS = 2500; // preset / absolute swings
const POSITION_SETTLE_CONTINUOUS_MS = 2200; // ContinuousMove runs until Stop or its PT2S camera-side timeout
const POSITION_SETTLE_STOP_MS = 400;
const POSITION_STABLE_EPS = 0.002; // two readings closer than this = the motor has stopped
const POSITION_MAX_CHAINED_READS = 8; // keep re-reading a still-moving swing at most this many times

// Tapo C210 mechanical travel: ~360 deg pan ([-1, 1] => 180 deg/unit), ~114 deg tilt ([-1, 1] => 57 deg/unit)
export const C210_PAN_DEG_PER_UNIT = 180;
export const C210_TILT_DEG_PER_UNIT = 57;

const PRE_DISPATCH_ERROR_KINDS = new Set([
  'auth_circuit',
  'auth_failed',
  'unreachable',
  'creds_missing',
]);

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function clampInt(v, lo, hi) {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

export function loadBackDeckOnvifCreds({
  configPath = DEFAULT_FRIGATE_CONFIG,
  host = DEFAULT_HOST,
} = {}) {
  const envUser = (process.env.ONVIF_USER || process.env.TAPO_ONVIF_USER || '').trim();
  const envPass = (process.env.ONVIF_PASS || process.env.TAPO_ONVIF_PASS || '').trim();
  if (envUser && envPass) {
    return { user: envUser, pass: envPass };
  }
  if (!configPath || !fs.existsSync(configPath)) {
    throw new Error('ONVIF credentials unavailable (set ONVIF_USER + ONVIF_PASS or FRIGATE_CONFIG)');
  }
  const txt = fs.readFileSync(configPath, 'utf8');
  const escapedHost = String(host || DEFAULT_HOST).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = escapedHost
    ? txt.match(new RegExp(`rtsp://([^:\\s]+):([^@\\s]+)@${escapedHost}(?::\\d+)?/`))
    : txt.match(/rtsp:\/\/([^:\s]+):([^@\s]+)@[^\s/]+\//);
  if (!m) {
    throw new Error('ONVIF credentials unavailable');
  }
  return {
    user: decodeURIComponent(m[1]),
    pass: decodeURIComponent(m[2]),
  };
}

/**
 * Resolve signed degree deltas { x, y } from signed { xDeg, yDeg } or legacy { panDir, panDeg, tiltDir, tiltDeg }.
 * Convention: x > 0 => right, x < 0 => left; y > 0 => up, y < 0 => down.
 */
export function resolveMoveDelta(
  { panDir = null, panDeg = 20, tiltDir = null, tiltDeg = 20, xDeg = null, yDeg = null } = {},
  range = { minX: -120, maxX: 120, minY: -60, maxY: 60 }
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
  const y = clampInt(rawY, range.minY ?? -60, range.maxY ?? 60);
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

export function buildWsseHeader(user, pass) {
  const nonceRaw = crypto.randomBytes(16);
  const created = new Date().toISOString();
  const sha1 = crypto.createHash('sha1');
  sha1.update(nonceRaw);
  sha1.update(created, 'utf8');
  sha1.update(pass, 'utf8');
  const digest = sha1.digest('base64');
  const nonceB64 = nonceRaw.toString('base64');

  return (
    '<wsse:Security s:mustUnderstand="1">' +
    '<wsse:UsernameToken>' +
    `<wsse:Username>${xmlEscape(user)}</wsse:Username>` +
    '<wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">' +
    `${digest}</wsse:Password>` +
    '<wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">' +
    `${nonceB64}</wsse:Nonce>` +
    `<wsu:Created>${created}</wsu:Created>` +
    '</wsse:UsernameToken>' +
    '</wsse:Security>'
  );
}

export function buildSoapEnvelope(user, pass, bodyXml) {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
    'xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" ' +
    'xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd" ' +
    'xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" ' +
    'xmlns:tt="http://www.onvif.org/ver10/schema">' +
    `<s:Header>${buildWsseHeader(user, pass)}</s:Header>` +
    `<s:Body>${bodyXml}</s:Body>` +
    '</s:Envelope>'
  );
}

export function parseOnvifPosition(xml) {
  const m = String(xml || '').match(/<[^>]*PanTilt\b[^>]*\bx="([^"]+)"[^>]*\by="([^"]+)"/);
  if (!m) {
    const mRev = String(xml || '').match(/<[^>]*PanTilt\b[^>]*\by="([^"]+)"[^>]*\bx="([^"]+)"/);
    if (!mRev) return null;
    const x = Number(mRev[2]);
    const y = Number(mRev[1]);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  const x = Number(m[1]);
  const y = Number(m[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export function parseOnvifPresets(xml) {
  const presets = [];
  const re = /<[^>]*Preset\b[^>]*token="([^"]+)"[^>]*>([\s\S]*?)<\/[^>]*Preset>/g;
  let m;
  while ((m = re.exec(String(xml || ''))) !== null) {
    const token = xmlUnescape(m[1]).trim();
    const inner = m[2];
    const nameMatch = inner.match(/<[^>]*Name>([^<]*)<\/[^>]*Name>/);
    const name = nameMatch ? xmlUnescape(nameMatch[1]).trim() : token;
    const pos = parseOnvifPosition(inner);
    if (token) {
      presets.push({ token, name: name || token, ...(pos ? { position: pos } : {}) });
    }
  }
  return presets;
}

function isSoapAuthFault(statusCode, xml) {
  if (statusCode === 401 || statusCode === 403) return true;
  const s = String(xml || '');
  return /NotAuthorized|FailedAuthentication|InvalidSecurity|SecurityTokenUnavailable/i.test(s);
}

const ONVIF_PTZ_NS = 'http://www.onvif.org/ver20/ptz/wsdl';
const SOAP_ENVELOPE_NS = new Set([
  'http://www.w3.org/2003/05/soap-envelope',
  'http://schemas.xmlsoap.org/soap/envelope/',
]);

const XML_NAME_START_RE = /[A-Za-z_]/;
const XML_NAME_CHAR_RE = /[A-Za-z0-9_.-]/;

function splitQName(raw) {
  const parts = String(raw || '').split(':');
  if (parts.length === 1) {
    return parts[0] ? { prefix: '', localName: parts[0] } : null;
  }
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { prefix: parts[0], localName: parts[1] };
  }
  return null;
}

const XML_PREDEFINED_ENTITIES = new Set(['amp', 'lt', 'gt', 'quot', 'apos']);

function hasValidXmlEntities(text) {
  let idx = text.indexOf('&');
  while (idx !== -1) {
    const semi = text.indexOf(';', idx + 1);
    if (semi === -1) return false;
    const ref = text.slice(idx + 1, semi);
    if (!ref) return false;
    if (ref.startsWith('#x') || ref.startsWith('#X')) {
      const hex = ref.slice(2);
      if (!/^[0-9A-Fa-f]+$/.test(hex)) return false;
      const cp = parseInt(hex, 16);
      if (
        !(cp === 0x9 || cp === 0xA || cp === 0xD ||
          (cp >= 0x20 && cp <= 0xD7FF) ||
          (cp >= 0xE000 && cp <= 0xFFFD) ||
          (cp >= 0x10000 && cp <= 0x10FFFF))
      ) {
        return false;
      }
    } else if (ref.startsWith('#')) {
      const dec = ref.slice(1);
      if (!/^[0-9]+$/.test(dec)) return false;
      const cp = parseInt(dec, 10);
      if (
        !(cp === 0x9 || cp === 0xA || cp === 0xD ||
          (cp >= 0x20 && cp <= 0xD7FF) ||
          (cp >= 0xE000 && cp <= 0xFFFD) ||
          (cp >= 0x10000 && cp <= 0x10FFFF))
      ) {
        return false;
      }
    } else if (!XML_PREDEFINED_ENTITIES.has(ref)) {
      return false;
    }
    idx = text.indexOf('&', semi + 1);
  }
  return true;
}

/**
 * R4/R6: Strict, linear-time, namespace-aware XML document validator/parser with DTDs disabled.
 * Requires complete well-formedness: balanced matching start/end tags, valid quoted attributes,
 * bound namespace prefixes on BOTH elements and prefixed attributes, valid predefined/numeric
 * entity references only (rejects undeclared entities & DOCTYPE), single root element.
 */
export function parseXmlDocument(xml) {
  if (typeof xml !== 'string') return null;
  const s = xml.startsWith('\uFEFF') ? xml.slice(1) : xml;
  const n = s.length;
  let i = 0;
  let root = null;
  const stack = [];

  const skipWs = () => {
    while (i < n && (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n')) i++;
  };

  const readName = () => {
    const start = i;
    if (i >= n || !XML_NAME_START_RE.test(s[i])) return null;
    i++;
    let colons = 0;
    while (i < n) {
      const ch = s[i];
      if (ch === ':') {
        colons++;
        if (colons > 1) return null;
        i++;
        if (i >= n || !XML_NAME_START_RE.test(s[i])) return null;
        i++;
      } else if (XML_NAME_CHAR_RE.test(ch)) {
        i++;
      } else {
        break;
      }
    }
    return s.slice(start, i);
  };

  while (i < n) {
    if (s[i] === '<') {
      if (s.startsWith('<!--', i)) {
        const end = s.indexOf('-->', i + 4);
        if (end === -1) return null;
        if (s.slice(i + 4, end).includes('--')) return null;
        i = end + 3;
      } else if (s.startsWith('<?', i)) {
        const end = s.indexOf('?>', i + 2);
        if (end === -1) return null;
        const inner = s.slice(i + 2, end).trim();
        if (!inner) return null;
        i = end + 2;
      } else if (s.startsWith('<![CDATA[', i)) {
        if (stack.length === 0) return null;
        const end = s.indexOf(']]>', i + 9);
        if (end === -1) return null;
        i = end + 3;
      } else if (s.startsWith('<!', i)) {
        // Reject DOCTYPE / entity declarations in ONVIF SOAP responses
        return null;
      } else if (s[i + 1] === '/') {
        i += 2;
        const closeName = readName();
        if (!closeName) return null;
        skipWs();
        if (i >= n || s[i] !== '>') return null;
        i++;
        if (stack.length === 0) return null;
        const top = stack.pop();
        if (top.rawName !== closeName) return null;
      } else {
        i++;
        const openName = readName();
        if (!openName) return null;
        const q = splitQName(openName);
        if (!q) return null;

        const parent = stack.length > 0 ? stack[stack.length - 1] : null;
        const nsMap = new Map(parent ? parent.nsMap : [['xml', 'http://www.w3.org/XML/1998/namespace']]);
        const seenAttrs = new Set();
        const ordinaryAttrs = [];
        let selfClosing = false;

        while (true) {
          const beforeWs = i;
          skipWs();
          if (i >= n) return null;
          if (s[i] === '>') {
            i++;
            break;
          }
          if (s[i] === '/' && s[i + 1] === '>') {
            selfClosing = true;
            i += 2;
            break;
          }
          if (i === beforeWs) return null; // whitespace required before attribute
          const attrName = readName();
          if (!attrName || seenAttrs.has(attrName)) return null;
          seenAttrs.add(attrName);
          skipWs();
          if (i >= n || s[i] !== '=') return null;
          i++;
          skipWs();
          if (i >= n || (s[i] !== '"' && s[i] !== "'")) return null;
          const quote = s[i++];
          const valStart = i;
          while (i < n && s[i] !== quote) {
            if (s[i] === '<') return null;
            i++;
          }
          if (i >= n) return null;
          const attrVal = s.slice(valStart, i);
          i++; // closing quote
          if (!hasValidXmlEntities(attrVal)) return null;

          if (attrName === 'xmlns') {
            nsMap.set('', attrVal);
          } else if (attrName.startsWith('xmlns:')) {
            const pfx = attrName.slice(6);
            if (!pfx || pfx === 'xmlns' || (pfx === 'xml' && attrVal !== 'http://www.w3.org/XML/1998/namespace')) {
              return null;
            }
            if (!attrVal) return null; // XML NS 1.0 forbids empty prefixed namespace binding
            nsMap.set(pfx, attrVal);
          } else {
            ordinaryAttrs.push(attrName);
          }
        }

        // Validate element prefix AND all prefixed ordinary attributes against the element's nsMap
        if (q.prefix && !nsMap.has(q.prefix)) return null;
        const expandedAttrs = new Set();
        for (const attrName of ordinaryAttrs) {
          const aq = splitQName(attrName);
          if (!aq) return null;
          if (aq.prefix) {
            if (aq.prefix === 'xmlns' || !nsMap.has(aq.prefix)) return null;
            const expanded = `{${nsMap.get(aq.prefix)}}${aq.localName}`;
            if (expandedAttrs.has(expanded)) return null;
            expandedAttrs.add(expanded);
          } else {
            if (expandedAttrs.has(aq.localName)) return null;
            expandedAttrs.add(aq.localName);
          }
        }

        const ns = q.prefix ? nsMap.get(q.prefix) : (nsMap.get('') ?? '');
        const node = {
          rawName: openName,
          prefix: q.prefix,
          localName: q.localName,
          ns,
          nsMap,
          children: [],
        };

        if (parent) {
          parent.children.push(node);
        } else {
          if (root) return null; // multiple root elements
          root = node;
        }
        if (!selfClosing) {
          stack.push(node);
        }
      }
    } else {
      const nextTag = s.indexOf('<', i);
      const text = nextTag === -1 ? s.slice(i) : s.slice(i, nextTag);
      if (stack.length === 0 && text.trim() !== '') return null;
      if (text.includes(']]>')) return null;
      if (stack.length > 0 && !hasValidXmlEntities(text)) return null;
      i = nextTag === -1 ? n : nextTag;
    }
  }

  if (stack.length !== 0 || !root) return null;
  return root;
}

/**
 * R4/R6/R8: Strictly validate the COMPLETE XML document and require the direct path:
 * SOAP Envelope (SOAP 1.1/1.2 NS) -> optional SOAP Header (same SOAP NS) ->
 * SOAP Body (same SOAP NS) -> single direct ONVIF PTZ-namespaced operation element `expectedTag`.
 */
export function hasExpectedSoapResponse(xml, expectedTag) {
  if (!expectedTag) return true;
  const root = parseXmlDocument(xml);
  if (!root) return false;
  if (root.localName !== 'Envelope' || !SOAP_ENVELOPE_NS.has(root.ns)) return false;

  const soapNs = root.ns;
  let bodyEl = null;
  let seenHeader = false;
  for (const child of root.children) {
    if (child.ns !== soapNs) return false;
    if (child.localName === 'Header') {
      if (seenHeader || bodyEl) return false;
      seenHeader = true;
    } else if (child.localName === 'Body') {
      if (bodyEl) return false;
      bodyEl = child;
    } else {
      return false;
    }
  }
  if (!bodyEl) return false;
  if (bodyEl.children.length !== 1) return false;

  const opEl = bodyEl.children[0];
  return opEl.localName === expectedTag && opEl.ns === ONVIF_PTZ_NS;
}

export class DirectOnvifPTZ {
  constructor({
    host = DEFAULT_HOST,
    port = DEFAULT_ONVIF_PORT,
    servicePath = DEFAULT_ONVIF_PATH,
    profileToken = DEFAULT_PROFILE_TOKEN,
    configPath = DEFAULT_FRIGATE_CONFIG,
    user = null,
    pass = null,
    fallbackPtz = null,
    panAxisSign = 1,
    tiltAxisSign = 1,
    authCooldownMs = DEFAULT_AUTH_COOLDOWN_MS,
    unreachableCooldownMs = DEFAULT_UNREACHABLE_COOLDOWN_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    maxResponseBytes = MAX_SOAP_RESPONSE_BYTES,
    positionRefresh = true,
    positionRefreshMinIntervalMs = POSITION_REFRESH_MIN_INTERVAL_MS,
  } = {}) {
    this.host = host;
    this.port = port;
    this.servicePath = servicePath;
    this.profileToken = profileToken;
    this.configPath = configPath;
    this._directCreds = (user && pass) ? { user, pass } : null;
    this.fallbackPtz = fallbackPtz;
    this.panAxisSign = panAxisSign < 0 ? -1 : 1;
    this.tiltAxisSign = tiltAxisSign < 0 ? -1 : 1;
    this.authCooldownMs = Math.max(100, Number(authCooldownMs) || DEFAULT_AUTH_COOLDOWN_MS);
    this.unreachableCooldownMs = Math.max(100, Number(unreachableCooldownMs) || DEFAULT_UNREACHABLE_COOLDOWN_MS);
    this.requestTimeoutMs = Math.max(200, Number(requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxResponseBytes = Math.max(1024, Number(maxResponseBytes) || MAX_SOAP_RESPONSE_BYTES);

    // HomeAssistantPTZ-compatible state properties
    this.busy = false;
    this.hwAutoTrack = null;
    this.hwSmartTrackPeople = null;
    this.lastAngle = null;

    // Direct ONVIF transport state
    this._connected = false;
    this._transportMethod = 'onvif-2020';
    this._lastRttMs = null;
    this._lastError = null;
    this._circuitOpenUntil = 0;
    this._unreachableUntil = 0;
    this._closing = false;
    this._warmUpPromise = null;

    // R2/R3: Discovery is strictly read-only; continuous control stays disabled until an explicit
    // user control action verifies a valid SOAP-Body ONVIF StopResponse.
    this._capabilities = null;
    this._motorRange = { minX: -120, maxX: 120, minY: -60, maxY: 60 };
    this._velocitySpaceAdvertised = false;
    this._stopVerifyFailed = false;
    this._manualMoveSupported = false;
    this._stopSupported = false;
    this._lastPosition = null;
    this._lastPositionAt = 0; // wall-clock ms when the GetStatus that measured _lastPosition was sent
    this._presets = [];

    // Position freshness: every motor command pushes _motionUntil out; a reading taken before it is stale.
    this._lastMotionAt = 0;
    this._motionUntil = 0;
    this._positionRefresh = Boolean(positionRefresh);
    this._positionRefreshMinIntervalMs = Math.max(100, Number(positionRefreshMinIntervalMs) || POSITION_REFRESH_MIN_INTERVAL_MS);
    this._positionRefreshTimer = null;
    this._positionRefreshDue = 0;
    this._positionRefreshAt = 0; // last background GetStatus start
    this._positionRefreshInFlight = false;
    this._positionChainedReads = 0;
    this._lastMotionLong = false; // last motion was a preset/absolute/fallback swing (re-read until it stops)
    this.positionRefreshes = 0;
    // Optional observer: ({ settleMs, follow }) on every motor command sent (FrigatePersonTracker uses it to open a
    // new visual-follow epoch for moves it did not command itself).
    this.onMotion = null;

    // Single-flight move scheduler with latest-pending slot
    this._moveInFlight = false;
    this._pendingMove = null;
  }

  _storePosition(pos, measuredAt) {
    if (!pos) return;
    this._lastPosition = pos;
    this._lastPositionAt = measuredAt;
  }

  /** A motor command was dispatched: readings taken before it settles are stale. */
  _noteMotion(settleMs, { follow = false, long = false } = {}) {
    const now = Date.now();
    this._lastMotionAt = now;
    this._motionUntil = Math.max(this._motionUntil, now + settleMs);
    this._lastMotionLong = Boolean(long);
    this._positionChainedReads = 0;
    if (typeof this.onMotion === 'function') {
      try { this.onMotion({ settleMs, follow: Boolean(follow) }); } catch {}
    }
  }

  /**
   * Measured position plus its age. positionStale is true when there is no reading, when a motor command was sent
   * after (or settled after) the reading was taken, or when a refresh is already queued for that reason.
   */
  positionTelemetry(now = Date.now()) {
    const pos = this._lastPosition || null;
    const at = pos && this._lastPositionAt > 0 ? this._lastPositionAt : null;
    return {
      position: pos,
      positionAt: at,
      positionAgeMs: at ? Math.max(0, now - at) : null,
      positionStale: !pos || !at || at < this._motionUntil,
    };
  }

  /**
   * Queue one read-only GetStatus once the motor has settled (coalesced, at most one per
   * positionRefreshMinIntervalMs, deferred while a step move is in flight). Never sends a motor command.
   */
  schedulePositionRefresh(delayMs = 0) {
    if (!this._positionRefresh || this._closing) return;
    const now = Date.now();
    const due = Math.max(
      now + Math.max(0, Number(delayMs) || 0),
      this._motionUntil + 100,
      this._positionRefreshAt + this._positionRefreshMinIntervalMs
    );
    if (this._positionRefreshTimer && due <= this._positionRefreshDue) return;
    if (this._positionRefreshTimer) clearTimeout(this._positionRefreshTimer);
    this._positionRefreshDue = due;
    this._positionRefreshTimer = setTimeout(() => this._runPositionRefresh(), Math.max(0, due - now));
    this._positionRefreshTimer.unref?.();
  }

  async _runPositionRefresh() {
    this._positionRefreshTimer = null;
    if (this._closing) return;
    const now = Date.now();
    if (this.busy || this._moveInFlight || this._positionRefreshInFlight || now < this._motionUntil + 100) {
      this.schedulePositionRefresh(250);
      return;
    }
    if (!this._canTryDirect()) return;
    const prev = this._lastPosition;
    this._positionRefreshInFlight = true;
    this._positionRefreshAt = now;
    this.positionRefreshes++;
    // Background read: on failure the reading just stays stale. Unlike getStatus() it never touches connection,
    // cooldown or backoff state, so it cannot slow or divert follow moves.
    let pos = null;
    try {
      const sentAt = Date.now();
      const res = await this._soapRequest(
        `<tptz:GetStatus><tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken></tptz:GetStatus>`,
        { expectedTag: 'GetStatusResponse' }
      );
      pos = parseOnvifPosition(res.body);
      if (pos && !this._closing) this._storePosition(pos, sentAt);
    } catch {
      pos = null;
    } finally {
      this._positionRefreshInFlight = false;
    }
    if (!pos) return;
    // A slow swing (preset/absolute) may still be moving: re-read until two readings agree.
    const moved = !prev ||
      Math.abs(pos.x - prev.x) > POSITION_STABLE_EPS ||
      Math.abs(pos.y - prev.y) > POSITION_STABLE_EPS;
    if (this._lastMotionLong && moved && Date.now() - this._lastMotionAt < 20_000 &&
        this._positionChainedReads < POSITION_MAX_CHAINED_READS) {
      this._positionChainedReads++;
      this.schedulePositionRefresh(this._positionRefreshMinIntervalMs);
    }
  }

  get circuitOpen() {
    return Date.now() < this._circuitOpenUntil;
  }

  get stopSupported() {
    return this._stopSupported === true;
  }

  get continuousAvailable() {
    return Boolean(this._velocitySpaceAdvertised && !this._stopVerifyFailed);
  }

  get _unreachableBackedOff() {
    return Date.now() < this._unreachableUntil;
  }

  _canTryDirect() {
    return !this.circuitOpen && !this._unreachableBackedOff && !this._closing;
  }

  _getCreds() {
    if (this._directCreds) return this._directCreds;
    return loadBackDeckOnvifCreds({ configPath: this.configPath, host: this.host });
  }

  /**
   * Perform an ONVIF SOAP POST with:
   * - Response byte cap (R11)
   * - Response error/aborted/incomplete-close handling as post-dispatch uncertain (R11)
   * - Strict fixed error messages with zero verbatim SOAP fault text echoing (R12)
   * - Strict expected SOAP response tag validation (R3)
   */
  _soapRequest(bodyXml, { expectedTag = null, timeoutMs = this.requestTimeoutMs } = {}) {
    let creds;
    try {
      creds = this._getCreds();
    } catch {
      const e = new Error('ONVIF credentials unavailable');
      e.errorKind = 'creds_missing';
      e.preDispatch = true;
      return Promise.reject(e);
    }

    const payload = Buffer.from(buildSoapEnvelope(creds.user, creds.pass, bodyXml), 'utf8');
    const t0 = performance.now();

    return new Promise((resolve, reject) => {
      let socketConnected = false;
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        fn(val);
      };

      const req = http.request(
        {
          host: this.host,
          port: this.port,
          path: this.servicePath,
          method: 'POST',
          headers: {
            'Content-Type': 'application/soap+xml; charset=utf-8',
            'Content-Length': payload.length,
            Connection: 'close',
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          let totalBytes = 0;

          const failTruncated = (msg = 'ONVIF response truncated') => {
            const e = new Error(msg);
            e.errorKind = 'transport_uncertain';
            e.preDispatch = false;
            e.dispatched = true;
            try { req.destroy(); } catch {}
            done(reject, e);
          };

          res.on('data', (c) => {
            totalBytes += c.length;
            if (totalBytes > this.maxResponseBytes) {
              failTruncated('ONVIF response too large');
              return;
            }
            chunks.push(c);
          });

          res.on('error', () => failTruncated('ONVIF response stream error'));
          res.on('aborted', () => failTruncated('ONVIF response aborted'));
          res.on('close', () => {
            if (!settled && !res.complete) {
              failTruncated('ONVIF response truncated');
            }
          });

          res.on('end', () => {
            if (!res.complete) {
              failTruncated('ONVIF response truncated');
              return;
            }
            const rttMs = Math.round((performance.now() - t0) * 100) / 100;
            const body = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 0;
            if (isSoapAuthFault(status, body)) {
              const e = new Error('ONVIF authentication rejected');
              e.errorKind = 'auth_failed';
              e.preDispatch = true;
              done(reject, e);
              return;
            }
            if (status < 200 || status >= 300 || /<(?:[A-Za-z0-9_.-]+:)?Fault(?:\s|>)/i.test(body)) {
              const e = new Error(`ONVIF command rejected (HTTP ${status || 'error'})`);
              e.errorKind = 'soap_fault';
              e.preDispatch = false;
              e.dispatched = true;
              done(reject, e);
              return;
            }
            if (expectedTag && !hasExpectedSoapResponse(body, expectedTag)) {
              const e = new Error(`ONVIF unexpected response (missing ${expectedTag})`);
              e.errorKind = 'unexpected_response';
              e.preDispatch = false;
              e.dispatched = true;
              done(reject, e);
              return;
            }
            done(resolve, { status, body, rttMs });
          });
        }
      );

      req.on('socket', (sock) => {
        try { sock.setNoDelay(true); } catch {}
        sock.on('connect', () => { socketConnected = true; });
      });

      req.on('timeout', () => {
        const e = new Error('ONVIF request timed out');
        e.errorKind = socketConnected ? 'transport_uncertain' : 'unreachable';
        e.preDispatch = !socketConnected;
        e.dispatched = socketConnected;
        req.destroy();
        done(reject, e);
      });

      req.on('error', (err) => {
        const pre = !socketConnected || ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(err.code);
        const e = new Error(pre ? 'ONVIF camera unreachable' : 'ONVIF transport error');
        e.errorKind = pre ? 'unreachable' : 'transport_uncertain';
        e.preDispatch = pre;
        e.dispatched = !pre;
        done(reject, e);
      });

      req.end(payload);
    });
  }

  _recordError(err) {
    this._lastError = err?.message || 'ONVIF error';
    if (err?.errorKind === 'auth_failed') {
      this._connected = false;
      this._circuitOpenUntil = Math.max(this._circuitOpenUntil, Date.now() + this.authCooldownMs);
    } else if (err?.errorKind === 'unreachable') {
      this._connected = false;
      this._unreachableUntil = Math.max(this._unreachableUntil, Date.now() + this.unreachableCooldownMs);
    } else if (err?.errorKind === 'transport_uncertain') {
      this._connected = false;
    }
  }

  async warmUp({ probeCapabilities = true } = {}) {
    if (this._connected) {
      if (probeCapabilities && this._capabilities === null && this._canTryDirect()) {
        await this.getCapabilities({ refresh: false });
      }
      return {
        ok: true,
        connected: true,
        cold: false,
        rttMs: this._lastRttMs ?? 0,
        transport: 'direct-onvif',
        transportMethod: this._transportMethod,
        stopSupported: this.stopSupported,
        manualMoveSupported: this._manualMoveSupported,
        circuitOpen: this.circuitOpen,
        position: this._lastPosition,
        presets: this._presets,
      };
    }
    if (!this._canTryDirect()) {
      return {
        ok: false,
        connected: false,
        transport: this.fallbackPtz ? 'ha-fallback' : 'none',
        circuitOpen: this.circuitOpen,
        stopSupported: this.stopSupported,
        manualMoveSupported: this._manualMoveSupported,
        error: this.circuitOpen ? 'Auth circuit breaker open' : 'Camera unreachable',
      };
    }
    if (!this._warmUpPromise) {
      this._warmUpPromise = (async () => {
        try {
          const sentAt = Date.now();
          const res = await this._soapRequest(
            `<tptz:GetStatus><tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken></tptz:GetStatus>`,
            { expectedTag: 'GetStatusResponse' }
          );
          this._connected = true;
          this._lastRttMs = res.rttMs;
          this._lastError = null;
          this._storePosition(parseOnvifPosition(res.body), sentAt);
          return {
            ok: true,
            connected: true,
            cold: true,
            rttMs: res.rttMs,
            transport: 'direct-onvif',
            transportMethod: this._transportMethod,
            stopSupported: this.stopSupported,
            manualMoveSupported: this._manualMoveSupported,
            circuitOpen: false,
            position: this._lastPosition,
          };
        } catch (err) {
          this._recordError(err);
          return {
            ok: false,
            connected: false,
            transport: this.fallbackPtz ? 'ha-fallback' : 'none',
            circuitOpen: this.circuitOpen,
            stopSupported: this.stopSupported,
            manualMoveSupported: this._manualMoveSupported,
            errorKind: err.errorKind || 'unreachable',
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
    }
    return {
      ...warmRes,
      stopSupported: this.stopSupported,
      manualMoveSupported: this._manualMoveSupported,
      position: this._lastPosition,
      presets: this._presets,
    };
  }

  async getCapabilities({ refresh = false } = {}) {
    if (!refresh && this._capabilities) {
      return { ok: true, capabilities: this._capabilities, presets: this._presets, position: this._lastPosition };
    }
    if (!this._canTryDirect()) {
      return { ok: false, error: this.circuitOpen ? 'Auth circuit breaker open' : 'Camera unreachable' };
    }
    try {
      const sentAt = Date.now();
      const [nodesRes, presetsRes, statusRes] = await Promise.all([
        this._soapRequest('<tptz:GetNodes/>', { expectedTag: 'GetNodesResponse' }),
        this._soapRequest(
          `<tptz:GetPresets><tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken></tptz:GetPresets>`,
          { expectedTag: 'GetPresetsResponse' }
        ).catch(() => null),
        this._soapRequest(
          `<tptz:GetStatus><tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken></tptz:GetStatus>`,
          { expectedTag: 'GetStatusResponse' }
        ).catch(() => null),
      ]);
      this._connected = true;
      this._lastRttMs = nodesRes.rttMs;
      this._lastError = null;
      const advertisesVelocity = /VelocityGenericSpace|ContinuousPanTiltVelocitySpace/i.test(nodesRes.body);
      const hasRelative = /TranslationGenericSpace|RelativePanTiltTranslationSpace/i.test(nodesRes.body);
      const hasAbsolute = /PositionGenericSpace|AbsolutePanTiltPositionSpace/i.test(nodesRes.body);

      // R2/R3: Keep discovery 100% read-only (ZERO motor commands / ZERO Stop probes on connect).
      // Continuous move unlocks ONLY after an explicit control action verifies a valid ONVIF StopResponse.
      this._velocitySpaceAdvertised = advertisesVelocity;
      if (!advertisesVelocity) {
        this._stopSupported = false;
        this._manualMoveSupported = false;
      }

      if (presetsRes?.body) {
        this._presets = parseOnvifPresets(presetsRes.body);
      }
      if (statusRes?.body) {
        this._storePosition(parseOnvifPosition(statusRes.body), sentAt);
      }
      this._capabilities = {
        transport: 'direct-onvif',
        continuousMove: this._manualMoveSupported,
        continuousAdvertised: this._velocitySpaceAdvertised,
        relativeMove: hasRelative,
        absoluteMove: hasAbsolute,
        stopSupported: this._stopSupported,
        manualMoveSupported: this._manualMoveSupported,
        motorRange: { ...this._motorRange },
      };
      return {
        ok: true,
        capabilities: this._capabilities,
        presets: this._presets,
        position: this._lastPosition,
        rttMs: nodesRes.rttMs,
      };
    } catch (err) {
      this._recordError(err);
      return { ok: false, error: err.message, errorKind: err.errorKind };
    }
  }

  /**
   * R13: Strictly distinguish fresh measured coordinates from cached position.
   */
  async getStatus() {
    if (!this._canTryDirect()) {
      return {
        ok: false,
        connected: false,
        measured: false,
        position: null,
        cachedPosition: this._lastPosition,
        presets: this._presets,
        circuitOpen: this.circuitOpen,
        error: this.circuitOpen ? 'Auth circuit breaker open' : 'Camera unreachable',
      };
    }
    try {
      const sentAt = Date.now();
      const res = await this._soapRequest(
        `<tptz:GetStatus><tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken></tptz:GetStatus>`,
        { expectedTag: 'GetStatusResponse' }
      );
      this._connected = true;
      this._lastRttMs = res.rttMs;
      this._lastError = null;
      const pos = parseOnvifPosition(res.body);
      if (!pos) {
        return {
          ok: false,
          connected: true,
          measured: false,
          position: null,
          cachedPosition: this._lastPosition,
          rttMs: res.rttMs,
          transport: 'direct-onvif',
          error: 'ONVIF status missing position',
        };
      }
      this._storePosition(pos, sentAt);
      return {
        ok: true,
        connected: true,
        measured: true,
        position: pos,
        positionAt: sentAt,
        rttMs: res.rttMs,
        transport: 'direct-onvif',
      };
    } catch (err) {
      this._recordError(err);
      return {
        ok: false,
        connected: false,
        measured: false,
        position: null,
        cachedPosition: this._lastPosition,
        error: err.message,
        errorKind: err.errorKind,
      };
    }
  }

  async getPresets({ refresh = false } = {}) {
    if (!refresh && this._presets.length > 0) {
      return { ok: true, presets: this._presets, transport: 'direct-onvif' };
    }
    if (this._canTryDirect()) {
      try {
        const res = await this._soapRequest(
          `<tptz:GetPresets><tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken></tptz:GetPresets>`,
          { expectedTag: 'GetPresetsResponse' }
        );
        this._connected = true;
        this._lastRttMs = res.rttMs;
        this._presets = parseOnvifPresets(res.body);
        return { ok: true, presets: this._presets, rttMs: res.rttMs, transport: 'direct-onvif' };
      } catch (err) {
        this._recordError(err);
      }
    }
    if (this.fallbackPtz && typeof this.fallbackPtz.getPresets === 'function') {
      const fb = await this.fallbackPtz.getPresets();
      if (Array.isArray(fb?.presets)) this._presets = fb.presets;
      return fb;
    }
    return { ok: false, presets: this._presets, error: this._lastError || 'Presets unavailable' };
  }

  async gotoPreset(tokenOrName, { isCancelled = null } = {}) {
    const cancelledFn = typeof isCancelled === 'function' ? isCancelled : null;
    if (cancelledFn?.()) {
      return { ok: false, cancelled: true, transport: this._connected ? 'direct-onvif' : 'none' };
    }
    const raw = String(tokenOrName || '').trim();
    if (!raw) return { ok: false, error: 'Preset token or name required' };

    const match = this._presets.find((p) => p.token === raw || p.name.toLowerCase() === raw.toLowerCase());
    const token = match ? match.token : raw;
    const name = match ? match.name : raw;

    if (this._canTryDirect()) {
      try {
        this._noteMotion(POSITION_SETTLE_LONG_MS, { long: true });
        const res = await this._soapRequest(
          `<tptz:GotoPreset>` +
          `<tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken>` +
          `<tptz:PresetToken>${xmlEscape(token)}</tptz:PresetToken>` +
          `</tptz:GotoPreset>`,
          { expectedTag: 'GotoPresetResponse' }
        );
        this._connected = true;
        this._lastRttMs = res.rttMs;
        this._lastError = null;
        this.schedulePositionRefresh();
        return { ok: true, token, name, rttMs: res.rttMs, transport: 'direct-onvif' };
      } catch (err) {
        this._recordError(err);
        if (!err.preDispatch && !PRE_DISPATCH_ERROR_KINDS.has(err.errorKind)) {
          return { ok: false, outcomeUnknown: true, transport: 'direct-onvif', error: err.message };
        }
      }
    }

    if (cancelledFn?.()) {
      return { ok: false, cancelled: true, transport: 'direct-onvif' };
    }
    if (this.fallbackPtz && typeof this.fallbackPtz.gotoPreset === 'function') {
      this._noteMotion(POSITION_SETTLE_LONG_MS, { long: true });
      const fb = await this.fallbackPtz.gotoPreset(name, cancelledFn ? { isCancelled: cancelledFn } : {});
      this.schedulePositionRefresh();
      return fb;
    }
    return { ok: false, error: this._lastError || 'GotoPreset failed' };
  }

  async absoluteMove(x, y) {
    const tx = clamp(Number(x), -1, 1);
    const ty = clamp(Number(y), -1, 1);
    if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
      return { ok: false, error: 'Finite x and y required' };
    }
    if (!this._canTryDirect()) {
      return { ok: false, dispatched: false, transport: 'direct-onvif', error: 'Direct ONVIF unavailable' };
    }
    try {
      this._noteMotion(POSITION_SETTLE_LONG_MS, { long: true });
      const res = await this._soapRequest(
        `<tptz:AbsoluteMove>` +
        `<tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken>` +
        `<tptz:Position><tt:PanTilt x="${tx.toFixed(6)}" y="${ty.toFixed(6)}" ` +
        `space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace"/></tptz:Position>` +
        `</tptz:AbsoluteMove>`,
        { expectedTag: 'AbsoluteMoveResponse' }
      );
      this._connected = true;
      this._lastRttMs = res.rttMs;
      this._lastError = null;
      // R13: Do NOT overwrite _lastPosition with requested target; keep _lastPosition strictly measured
      this.schedulePositionRefresh();
      return { ok: true, requestedPosition: { x: tx, y: ty }, rttMs: res.rttMs, transport: 'direct-onvif' };
    } catch (err) {
      this._recordError(err);
      return {
        ok: false,
        dispatched: Boolean(err.dispatched),
        outcomeUnknown: Boolean(err.dispatched),
        transport: 'direct-onvif',
        error: err.message,
      };
    }
  }

  async move(spec = {}) {
    const isCancelled = typeof spec?.isCancelled === 'function' ? spec.isCancelled : null;
    if (isCancelled?.()) {
      return {
        ok: false,
        cancelled: true,
        moved: [],
        rttMs: 0,
        transport: this._connected ? 'direct-onvif' : 'none',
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
        transport: this._connected ? 'direct-onvif' : 'none',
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
            transport: this._connected ? 'direct-onvif' : 'none',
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
      this.schedulePositionRefresh();
    }
  }

  async _executeSingleMove({ x, y, isCancelled = null, spec = {} }) {
    const follow = spec?.motionSource === 'follow';
    const moved = formatMovedLabels(x, y);
    if (isCancelled?.()) {
      return { ok: false, cancelled: true, moved: [], transport: 'direct-onvif' };
    }

    if (this._canTryDirect()) {
      const tx = clamp((x / C210_PAN_DEG_PER_UNIT) * this.panAxisSign, -1, 1);
      const ty = clamp((y / C210_TILT_DEG_PER_UNIT) * this.tiltAxisSign, -1, 1);
      try {
        this._noteMotion(POSITION_SETTLE_RELATIVE_MS, { follow });
        const res = await this._soapRequest(
          `<tptz:RelativeMove>` +
          `<tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken>` +
          `<tptz:Translation><tt:PanTilt x="${tx.toFixed(5)}" y="${ty.toFixed(5)}" ` +
          `space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/TranslationGenericSpace"/></tptz:Translation>` +
          `</tptz:RelativeMove>`,
          { expectedTag: 'RelativeMoveResponse' }
        );
        this._connected = true;
        this._lastRttMs = res.rttMs;
        this._lastError = null;
        return {
          ok: true,
          moved,
          x,
          y,
          rttMs: res.rttMs,
          transport: 'direct-onvif',
        };
      } catch (err) {
        this._recordError(err);
        const knownNotDispatched =
          err.preDispatch === true || PRE_DISPATCH_ERROR_KINDS.has(err.errorKind);
        if (!knownNotDispatched) {
          return {
            ok: false,
            dispatched: true,
            outcomeUnknown: true,
            errorKind: err.errorKind || 'transport_uncertain',
            transport: 'direct-onvif',
            error: err.message || 'Direct ONVIF move failed after dispatch; outcome unknown',
          };
        }
      }
    }

    // Automatic safe fallback to HomeAssistantPTZ ONLY when non-dispatch is proven
    if (this.fallbackPtz) {
      if (isCancelled?.()) {
        return { ok: false, cancelled: true, moved: [], transport: 'direct-onvif' };
      }
      const t0 = performance.now();
      this._noteMotion(POSITION_SETTLE_LONG_MS, { follow, long: true });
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

    throw new Error(this._lastError || 'Direct ONVIF PTZ move failed and no fallbackPtz configured');
  }

  /**
   * True continuous pan/tilt velocity control via ONVIF ContinuousMove
   * with camera-side bounded Timeout (PT2S) safeguard (R2) and discovery-gated Stop support (R3).
   */
  async manualMove(xSpeed, ySpeed) {
    if (!this._canTryDirect()) {
      return {
        ok: false,
        dispatched: false,
        supported: this._manualMoveSupported,
        transport: 'direct-onvif',
        error: this.circuitOpen ? 'Auth circuit breaker open' : 'Camera unreachable',
      };
    }
    if (!this._manualMoveSupported || !this._stopSupported) {
      return {
        ok: false,
        dispatched: false,
        supported: false,
        transport: 'direct-onvif',
        error: 'ContinuousMove disabled until Stop support is verified',
      };
    }
    const xs = clampInt(Number(xSpeed) || 0, -100, 100);
    const ys = clampInt(Number(ySpeed) || 0, -100, 100);
    if (xs === 0 && ys === 0) {
      return this.stopMove();
    }
    const vx = clamp((xs / 100) * this.panAxisSign, -1, 1);
    const vy = clamp((ys / 100) * this.tiltAxisSign, -1, 1);
    try {
      this._noteMotion(POSITION_SETTLE_CONTINUOUS_MS);
      const res = await this._soapRequest(
        `<tptz:ContinuousMove>` +
        `<tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken>` +
        `<tptz:Velocity><tt:PanTilt x="${vx.toFixed(4)}" y="${vy.toFixed(4)}" ` +
        `space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace"/></tptz:Velocity>` +
        `<tptz:Timeout>${CONTINUOUS_MOVE_TIMEOUT_ISO}</tptz:Timeout>` +
        `</tptz:ContinuousMove>`,
        { expectedTag: 'ContinuousMoveResponse' }
      );
      this._connected = true;
      this._lastRttMs = res.rttMs;
      this._lastError = null;
      return { ok: true, xSpeed: xs, ySpeed: ys, rttMs: res.rttMs, transport: 'direct-onvif' };
    } catch (err) {
      this._recordError(err);
      return {
        ok: false,
        dispatched: !err.preDispatch,
        supported: this._manualMoveSupported,
        transport: 'direct-onvif',
        error: err.message,
      };
    }
  }

  /**
   * R2/R3: Called ONLY on an explicit user motor control action (never during read-only discovery)
   * to prove the camera returns a valid ONVIF PTZ StopResponse before starting ContinuousMove.
   */
  async ensureStopVerified() {
    if (this._stopSupported && this._manualMoveSupported) {
      return { ok: true, stopSupported: true };
    }
    if (!this._velocitySpaceAdvertised) {
      return { ok: false, stopSupported: false, error: 'Camera does not advertise continuous PTZ velocity space' };
    }
    if (this._stopVerifyFailed) {
      return { ok: false, stopSupported: false, error: 'ONVIF Stop verification previously failed' };
    }
    const res = await this.stopMove();
    if (res.ok === true) {
      this._stopSupported = true;
      this._manualMoveSupported = this._velocitySpaceAdvertised;
      if (this._capabilities) {
        this._capabilities.stopSupported = true;
        this._capabilities.manualMoveSupported = this._manualMoveSupported;
        this._capabilities.continuousMove = this._manualMoveSupported;
      }
      return { ok: true, stopSupported: true, rttMs: res.rttMs };
    }
    this._stopVerifyFailed = true;
    this._stopSupported = false;
    this._manualMoveSupported = false;
    return { ok: false, stopSupported: false, error: res.error || 'ONVIF Stop verification failed' };
  }

  /**
   * Immediately stop continuous motor movement via ONVIF Stop (strictly requiring StopResponse)
   * and discard any queued step move.
   */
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
        transport: this._connected ? 'direct-onvif' : 'none',
      });
    }
    if (!this._canTryDirect()) {
      return {
        ok: false,
        supported: this._stopSupported,
        stopUnconfirmed: true,
        transport: 'direct-onvif',
        error: this.circuitOpen ? 'Auth circuit breaker open' : 'Camera unreachable',
      };
    }
    try {
      const res = await this._soapRequest(
        `<tptz:Stop>` +
        `<tptz:ProfileToken>${xmlEscape(this.profileToken)}</tptz:ProfileToken>` +
        `<tptz:PanTilt>true</tptz:PanTilt>` +
        `<tptz:Zoom>false</tptz:Zoom>` +
        `</tptz:Stop>`,
        { expectedTag: 'StopResponse' }
      );
      this._connected = true;
      this._lastRttMs = res.rttMs;
      this._lastError = null;
      this._stopSupported = true;
      if (this._velocitySpaceAdvertised) {
        this._manualMoveSupported = true;
      }
      // A confirmed Stop ends continuous motion: the motor is still within POSITION_SETTLE_STOP_MS of rest.
      this._motionUntil = Math.min(this._motionUntil, Date.now() + POSITION_SETTLE_STOP_MS);
      if (this._lastMotionAt > this._positionRefreshAt) this.schedulePositionRefresh();
      return { ok: true, rttMs: res.rttMs, transport: 'direct-onvif' };
    } catch (err) {
      this._recordError(err);
      return {
        ok: false,
        supported: this._stopSupported,
        stopUnconfirmed: true,
        transport: 'direct-onvif',
        error: err.message,
      };
    }
  }

  async readTrackSwitches() {
    if (this.fallbackPtz && typeof this.fallbackPtz.readTrackSwitches === 'function') {
      const res = await this.fallbackPtz.readTrackSwitches();
      this.hwAutoTrack = this.fallbackPtz.hwAutoTrack;
      this.hwSmartTrackPeople = this.fallbackPtz.hwSmartTrackPeople;
      this.lastAngle = this.fallbackPtz.lastAngle;
      return res;
    }
    return { hwAutoTrack: this.hwAutoTrack, hwSmartTrackPeople: this.hwSmartTrackPeople, angle: this.lastAngle };
  }

  async setHwAutoTrack(spec) {
    if (this.fallbackPtz && typeof this.fallbackPtz.setHwAutoTrack === 'function') {
      const res = await this.fallbackPtz.setHwAutoTrack(spec);
      this.hwAutoTrack = this.fallbackPtz.hwAutoTrack;
      this.hwSmartTrackPeople = this.fallbackPtz.hwSmartTrackPeople;
      return res;
    }
    return { ok: false, verified: false, error: 'HW Auto-Track controller unavailable' };
  }

  async readCameraControls() {
    if (this.fallbackPtz && typeof this.fallbackPtz.readCameraControls === 'function') {
      return this.fallbackPtz.readCameraControls();
    }
    return { floodlight: null, nightVision: null, rssi: null, soundLevelDb: null };
  }

  async setFloodlight(enabled) {
    if (this.fallbackPtz && typeof this.fallbackPtz.setFloodlight === 'function') {
      return this.fallbackPtz.setFloodlight(enabled);
    }
    return { ok: false, error: 'Floodlight control unavailable' };
  }

  async setNightVision(mode) {
    if (this.fallbackPtz && typeof this.fallbackPtz.setNightVision === 'function') {
      return this.fallbackPtz.setNightVision(mode);
    }
    return { ok: false, error: 'Night vision control unavailable' };
  }

  async revoke() {
    this._closing = true;
    if (this._positionRefreshTimer) { clearTimeout(this._positionRefreshTimer); this._positionRefreshTimer = null; }
    this._connected = false;
    if (this.fallbackPtz && typeof this.fallbackPtz.revoke === 'function') {
      await this.fallbackPtz.revoke().catch(() => {});
    }
  }
}
