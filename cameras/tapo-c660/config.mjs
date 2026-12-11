/**
 * Zero-Dependency Environment & .env Configuration Loader (Node >= 22 ESM)
 *
 * Precedence: explicit `process.env` > optional `.env` file > safe defaults.
 * Never logs or prints passwords, tokens, or secrets.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../..');

/** Parse standard KEY=VALUE lines from a .env file (supports quotes & # comments). */
export function parseDotEnv(text) {
  const out = {};
  if (!text || typeof text !== 'string') return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let key = line.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      const hashIdx = val.indexOf(' #');
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

/** Read an optional .env file; returns {} if absent. */
export function loadEnvFile(envPath = path.join(REPO_ROOT, '.env')) {
  try {
    if (!envPath || !fs.existsSync(envPath)) return {};
    return parseDotEnv(fs.readFileSync(envPath, 'utf8'));
  } catch {
    return {};
  }
}

/** Parse PTZ_DAEMON_ARGS (JSON array or whitespace-delimited string). */
export function parseDaemonArgs(raw) {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {}
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

/** Resolve Python binary: explicit PYTHON_BIN -> repo .venv/bin/python -> python3 on PATH. */
export function resolvePythonBin(env = process.env, repoRoot = REPO_ROOT) {
  const explicit = (env.PYTHON_BIN || '').trim();
  if (explicit) return explicit;
  const candidates = [
    path.join(repoRoot, '.venv', 'bin', 'python'),
    path.join(repoRoot, '.venv', 'bin', 'python3'),
    path.join(repoRoot, '.venv', 'Scripts', 'python.exe'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return 'python3';
}

/** Resolve an external CLI binary (e.g. ffmpeg, ffprobe): explicit env -> PATH name. */
export function resolveBinary(explicitValue, defaultName) {
  const explicit = (explicitValue || '').trim();
  return explicit || defaultName;
}

/**
 * Optional fallback: extract Tapo port-8800 credentials from a Frigate config.yaml
 * containing a `tapo://user:pass@host[:port]` stream URL.
 */
export function loadTapoCredsFromFrigateConfig(configPath, defaultPort = 8800) {
  if (!configPath) {
    throw new Error('No FRIGATE_CONFIG path specified');
  }
  const txt = fs.readFileSync(configPath, 'utf8');
  const m = txt.match(/tapo:\/\/([^:\s]+):([^@\s]+)@([^\s?]+)/);
  if (!m) {
    throw new Error('Could not find tapo:// stream URL in Frigate config');
  }
  let host = m[3];
  let port = defaultPort;
  const colonIdx = host.lastIndexOf(':');
  if (colonIdx > 0 && /^\d+$/.test(host.slice(colonIdx + 1))) {
    port = parseInt(host.slice(colonIdx + 1), 10);
    host = host.slice(0, colonIdx);
  }
  return { user: m[1], pass: m[2], host, port };
}

/**
 * FRAME_ANCESTORS: extra origins allowed to frame the viewer page (space/comma separated,
 * plain http(s) origins only). Unset sends no framing header at all (the default).
 */
export function parseFrameAncestors(raw) {
  const accepted = [];
  const rejected = [];
  for (const origin of String(raw || '').split(/[\s,]+/).filter(Boolean)) {
    (/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) ? accepted : rejected).push(origin);
  }
  return { accepted, rejected };
}

/** Viewer page CSP for the accepted FRAME_ANCESTORS, or null (no header) when none are set. */
export function frameAncestorsCsp(accepted) {
  return accepted && accepted.length ? ["frame-ancestors 'self'", ...accepted].join(' ') : null;
}

/**
 * CAMERA_NAME: display name shown on the viewer page. Letters, digits, spaces and . _ - ( ) only,
 * so it is safe in both HTML text and JS string literals. Returns null when unset or invalid.
 */
export function parseCameraName(raw) {
  const name = String(raw || '').trim();
  if (!name) return null;
  return /^[\p{L}\p{N} ._()-]{1,40}$/u.test(name) ? name : null;
}

/** Replace the page's default camera name with CAMERA_NAME (see parseCameraName for the allowed characters). */
export function applyCameraName(html, name, defaultName) {
  const text = Buffer.isBuffer(html) ? html.toString('utf8') : String(html);
  return name ? text.split(defaultName).join(name) : text;
}

function parseIntOr(val, fallback) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const n = parseInt(String(val), 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseOptionalUrl(raw, allowedProtocols = ['http:', 'https:']) {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (!allowedProtocols.includes(u.protocol)) return null;
    return u.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function deriveFrigateWsUrl(frigateHttpUrl) {
  if (!frigateHttpUrl) return null;
  try {
    const u = new URL(frigateHttpUrl);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/ws`;
    return u.href;
  } catch {
    return null;
  }
}

function deriveGo2rtcRtspUrl(go2rtcHttpUrl) {
  if (!go2rtcHttpUrl) return null;
  try {
    const u = new URL(go2rtcHttpUrl);
    return `rtsp://${u.hostname}:8554`;
  } catch {
    return null;
  }
}

/**
 * Load unified runtime configuration from process.env + optional .env file.
 * Never throws when optional integrations (go2rtc, Frigate, Home Assistant) are unset.
 */
export function loadConfig(env = process.env, { envFile = null, repoRoot = REPO_ROOT } = {}) {
  const resolvedEnvPath = envFile ?? env.ENV_FILE ?? path.join(repoRoot, '.env');
  const fileVars = loadEnvFile(resolvedEnvPath);
  const merged = { ...fileVars };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) merged[k] = v;
  }

  const frigateConfig = (merged.FRIGATE_CONFIG || merged.TAPO_CONFIG_PATH || '').trim() || null;
  const tapoStreamPort = parseIntOr(merged.TAPO_STREAM_PORT ?? merged.RAW_STREAM_PORT, 8800);
  const tapoControlPort = parseIntOr(merged.TAPO_CONTROL_PORT, 443);

  let tapoHost = (merged.TAPO_HOST || '').trim() || null;
  let tapoStreamUser = (merged.TAPO_STREAM_USER || '').trim() || null;
  let tapoStreamPass = merged.TAPO_STREAM_PASS ?? null;
  if (tapoStreamPass === '') tapoStreamPass = null;

  let resolvedStreamPort = tapoStreamPort;
  let tapoStreamCredsFromFile = false;
  if ((!tapoHost || !tapoStreamUser || !tapoStreamPass) && frigateConfig) {
    try {
      const fromFile = loadTapoCredsFromFrigateConfig(frigateConfig, tapoStreamPort);
      if (!tapoHost) tapoHost = fromFile.host;
      if (!tapoStreamUser) tapoStreamUser = fromFile.user;
      if (!tapoStreamPass) tapoStreamPass = fromFile.pass;
      // Only when host, user, pass and port ALL come from the file may the stream hub re-read it per connect;
      // any of them set in env pins the whole set (so env host/port are never replaced by the file's).
      tapoStreamCredsFromFile = !(merged.TAPO_HOST || '').trim() && !(merged.TAPO_STREAM_USER || '').trim() &&
        !merged.TAPO_STREAM_PASS && merged.TAPO_STREAM_PORT === undefined && merged.RAW_STREAM_PORT === undefined;
      if (merged.TAPO_STREAM_PORT === undefined && merged.RAW_STREAM_PORT === undefined) {
        resolvedStreamPort = fromFile.port;
      }
    } catch {
      // Lazy error on stream connect if credentials remain incomplete
    }
  }

  const tapoCloudPass = merged.TAPO_CLOUD_PASS ? String(merged.TAPO_CLOUD_PASS) : null;
  const tapoCloudPassCmd = (merged.TAPO_CLOUD_PASS_CMD || '').trim() || null;

  const go2rtcHttpUrl = parseOptionalUrl(merged.GO2RTC_HTTP_URL, ['http:', 'https:']);
  const go2rtcRtspUrl =
    parseOptionalUrl(merged.GO2RTC_RTSP_URL, ['rtsp:', 'rtsps:']) ||
    (go2rtcHttpUrl ? deriveGo2rtcRtspUrl(go2rtcHttpUrl) : null);

  const frigateDisabled = merged.FRIGATE_TRACKER_DISABLED === '1';
  const frigateUrl = frigateDisabled
    ? null
    : parseOptionalUrl(merged.FRIGATE_URL || merged.FRIGATE_HTTP, ['http:', 'https:']);
  const frigateWsUrl = frigateDisabled
    ? null
    : (parseOptionalUrl(merged.FRIGATE_WS_URL || merged.FRIGATE_WS, ['ws:', 'wss:']) ||
      deriveFrigateWsUrl(frigateUrl));
  const frigateCamera = (merged.FRIGATE_CAMERA || 'tapo_c660').trim() || 'tapo_c660';
  const frigateDetectWidth = parseIntOr(merged.FRIGATE_DETECT_WIDTH, 1280);
  const frigateDetectHeight = parseIntOr(merged.FRIGATE_DETECT_HEIGHT, 720);

  const haUrl = parseOptionalUrl(merged.HA_URL, ['http:', 'https:']);
  const haToken = (merged.HA_TOKEN || '').trim() || null;
  // Without HA_TOKEN, HA_USER_LABEL opts in to HA's trusted_networks login (short-lived sessions as that user)
  const haUserLabel = (merged.HA_USER_LABEL || '').trim() || null;
  const haStreamHold = merged.HA_STREAM_HOLD === '1';
  const frameAncestors = parseFrameAncestors(merged.FRAME_ANCESTORS);
  const cameraNameRaw = (merged.CAMERA_NAME || '').trim();
  const cameraName = parseCameraName(cameraNameRaw);
  const haEntityPrefix = (merged.HA_ENTITY_PREFIX || 'tapo_c660').trim() || 'tapo_c660';
  const ptzPresetName = String(merged.PTZ_PRESET_NAME || 'Overview').trim().slice(0, 64) || 'Overview';

  const port = parseIntOr(merged.PORT, 8865);
  const bindHost = (merged.BIND_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const allowedOriginsRaw = (merged.ALLOWED_ORIGINS || '').trim();
  const idleShutdownMs = Math.max(200, parseIntOr(merged.IDLE_SHUTDOWN_MS, 25_000));

  const ffmpegBin = resolveBinary(merged.FFMPEG_BIN, 'ffmpeg');
  const ffprobeBin = resolveBinary(merged.FFPROBE_BIN, 'ffprobe');
  const pythonBin = resolvePythonBin(merged, repoRoot);
  const ptzDaemonArgs = parseDaemonArgs(merged.PTZ_DAEMON_ARGS || '');
  const actuationTz = (merged.ACTUATION_TZ || merged.TZ || 'UTC').trim() || 'UTC';

  const out = {
    tapoHost,
    tapoStreamPort: resolvedStreamPort,
    tapoControlPort,
    tapoStreamUser,
    tapoStreamPass,
    // true when stream user/pass were filled from FRIGATE_CONFIG (the stream hub then re-reads it per connect)
    tapoStreamCredsFromFile,
    tapoCloudPass,
    tapoCloudPassCmd,
    frigateConfig,
    go2rtcHttpUrl,
    go2rtcRtspUrl,
    frigateUrl,
    frigateWsUrl,
    frigateCamera,
    frigateDetectWidth,
    frigateDetectHeight,
    haUrl,
    haToken,
    haUserLabel,
    haStreamHold,
    frameAncestors,
    cameraName,
    cameraNameRejected: Boolean(cameraNameRaw && !cameraName),
    haEntityPrefix,
    ptzPresetName,
    port,
    bindHost,
    allowedOriginsRaw,
    idleShutdownMs,
    ffmpegBin,
    ffprobeBin,
    pythonBin,
    ptzDaemonArgs,
    actuationTz,
  };
  // The merged settings (process.env over the .env file) for modules with their own parsers (HA_MQTT_*).
  // Non-enumerable so the config object never serialises secrets by accident.
  Object.defineProperty(out, 'env', { value: Object.freeze({ ...merged }), enumerable: false });
  return out;
}
