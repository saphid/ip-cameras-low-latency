/**
 * Home Assistant Custom Lovelace Card: custom:tapo-c660-viewer-card
 *
 * Embeds the Tapo C660 Ultra-Low-Latency Direct Viewer (AES-128-CBC port-8800
 * WebCodecs/WebRTC + 16kHz audio + 11ms direct port-443 TPAP joystick/tap-to-aim/
 * Frigate person-lock/NPU handoff) directly inside Home Assistant dashboards,
 * with a one-tap Native HA Stream fallback (camera.tapo_c660_direct) for devices
 * that cannot reach the viewer, and a one-tap 4K HTTPS pop-out when HA is viewed over HTTP.
 *
 * Install: copy this file to <HA config>/www/, add it as a dashboard resource
 * (/local/tapo-c660-viewer-card.js, JavaScript module), then add a card:
 *
 *   type: custom:tapo-c660-viewer-card
 *   viewer_url: https://viewer.example.com/   # required: the viewer's URL (https for 4K WebCodecs)
 *   fallback_camera: camera.tapo_c660_direct  # optional HA camera for "Native HA"
 *   entity_prefix: tapo_c660_direct           # optional: HA_MQTT_PREFIX of the viewer's MQTT bridge
 *   battery_entity: sensor.tapo_c660_battery  # optional
 *   stream: 4k                                # optional: 4k | 720p | 1080p | 4k-mse | 720p-webrtc
 *   title: Tapo C660 Direct                   # optional
 *
 * The viewer must allow the HA origin to frame it: set FRAME_ANCESTORS on the viewer
 * (and ALLOWED_ORIGINS if HA is served from another origin).
 */

const DEFAULT_FALLBACK_CAMERA = 'camera.tapo_c660_direct';
const DEFAULT_ENTITY_PREFIX = 'tapo_c660_direct';
const DEFAULT_BATTERY_ENTITY = 'sensor.tapo_c660_battery';
const ALLOWED_STREAMS = new Set(['4k', '720p', '1080p', '4k-mse', '720p-webrtc']);

/** Parse an http(s) URL; returns null for anything else. */
export function parseViewerUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u : null;
  } catch {
    return null;
  }
}

/** Viewer URL for the iframe: embed=1 + hidePopout=1 (the card has its own pop-out), chosen stream. */
export function buildEmbedUrl(viewerUrl, stream, canWebCodecs) {
  const u = new URL(viewerUrl);
  u.searchParams.set('embed', '1');
  u.searchParams.set('hidePopout', '1');
  u.searchParams.set('stream', stream || (canWebCodecs ? '4k' : '720p-webrtc'));
  return u.toString();
}

/** Standalone viewer URL for the pop-out link. */
export function buildPopoutUrl(viewerUrl) {
  const u = new URL(viewerUrl);
  u.searchParams.delete('embed');
  u.searchParams.delete('hidePopout');
  return u.toString();
}

/** Validate card config (throws on a missing or invalid viewer_url, like built-in HA cards do). */
export function normalizeCardConfig(config) {
  if (!config || typeof config !== 'object') {
    throw new Error('Invalid tapo-c660-viewer-card configuration');
  }
  const viewer = parseViewerUrl(config.viewer_url);
  if (!viewer) {
    throw new Error('tapo-c660-viewer-card: viewer_url (http/https URL of the viewer) is required');
  }
  const stream = ALLOWED_STREAMS.has(config.stream) ? config.stream : null;
  const aspectRatio =
    typeof config.aspect_ratio === 'string' && /^\d+\s*\/\s*\d+$/.test(config.aspect_ratio.trim())
      ? config.aspect_ratio.trim()
      : '16 / 9';
  const minHeight = Number.isFinite(Number(config.min_height))
    ? Math.max(240, Math.min(1200, Math.round(Number(config.min_height))))
    : 360;
  const entityPrefix =
    typeof config.entity_prefix === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(config.entity_prefix)
      ? config.entity_prefix
      : DEFAULT_ENTITY_PREFIX;
  return {
    viewer_url: viewer.toString(),
    fallback_camera:
      typeof config.fallback_camera === 'string' && config.fallback_camera.startsWith('camera.')
        ? config.fallback_camera
        : DEFAULT_FALLBACK_CAMERA,
    entity_prefix: entityPrefix,
    battery_entity:
      typeof config.battery_entity === 'string' && config.battery_entity.startsWith('sensor.')
        ? config.battery_entity
        : DEFAULT_BATTERY_ENTITY,
    stream,
    aspect_ratio: aspectRatio,
    min_height: minHeight,
    title: typeof config.title === 'string' ? config.title : 'Tapo C660 Direct',
  };
}

const CardBase = typeof HTMLElement !== 'undefined' ? HTMLElement : class {};

class TapoC660ViewerCard extends CardBase {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._config = null;
    this._hass = null;
    this._mode = 'viewer'; // 'viewer' | 'native'
    this._rendered = false;
    this._mountGen = 0;
    this._iframe = null;
    this._nativeCard = null;
    this._stageEl = null;
    this._btnViewer = null;
    this._btnNative = null;
    this._statusText = null;
  }

  setConfig(config) {
    this._config = normalizeCardConfig(config);

    if (this.isConnected) {
      this._render();
    }
  }

  set hass(hass) {
    this._hass = hass;
    if (this._nativeCard) {
      this._nativeCard.hass = hass;
    }
    this._updateStatusChip();
  }

  connectedCallback() {
    if (this._config) {
      this._render();
    }
  }

  disconnectedCallback() {
    this._mountGen++;
    this._teardownIframe();
    this._teardownNative();
    this._rendered = false;
  }

  getCardSize() {
    return 7;
  }

  getGridOptions() {
    return {
      columns: 12,
      min_columns: 6,
      rows: 7,
      min_rows: 5,
    };
  }

  _buildEmbedUrl() {
    const canWebCodecs = Boolean(window.isSecureContext && typeof window.VideoDecoder !== 'undefined');
    return buildEmbedUrl(this._config.viewer_url, this._config.stream, canWebCodecs);
  }

  _buildPopoutUrl() {
    return buildPopoutUrl(this._config.viewer_url);
  }

  _teardownIframe() {
    if (this._iframe) {
      try {
        this._iframe.src = 'about:blank';
      } catch {}
      this._iframe.remove();
      this._iframe = null;
    }
  }

  _teardownNative() {
    if (this._nativeCard) {
      this._nativeCard.remove();
      this._nativeCard = null;
    }
  }

  _updateStatusChip() {
    if (!this._statusText || !this._hass) return;
    const p = this._config.entity_prefix;
    const lat = this._hass.states?.[`sensor.${p}_ptz_latency`]?.state;
    const tr = this._hass.states?.[`sensor.${p}_ptz_transport`]?.state;
    const bat = this._hass.states?.[this._config.battery_entity]?.state;
    const parts = [];
    if (tr && tr !== 'unknown' && tr !== 'unavailable') {
      parts.push(tr === 'direct-443' ? 'Direct 443' : tr);
    }
    if (lat && !Number.isNaN(Number(lat))) {
      parts.push(`${Math.round(Number(lat))} ms`);
    }
    if (bat && !Number.isNaN(Number(bat))) {
      parts.push(`🔋 ${Math.round(Number(bat))}%`);
    }
    this._statusText.textContent = parts.join(' · ');
  }

  _setMode(mode) {
    if (mode !== 'viewer' && mode !== 'native') return;
    this._mode = mode;
    this._mountActiveView();
  }

  async _mountNativeCard(gen) {
    const cfg = {
      type: 'picture-entity',
      entity: this._config.fallback_camera,
      camera_view: 'live',
      show_name: false,
      show_state: false,
      fit_mode: 'contain',
    };
    let card = null;
    try {
      if (typeof window.loadCardHelpers === 'function') {
        const helpers = await window.loadCardHelpers();
        card = await helpers.createCardElement(cfg);
      } else {
        card = document.createElement('hui-picture-entity-card');
        if (typeof card.setConfig === 'function') {
          card.setConfig(cfg);
        }
      }
    } catch {
      return;
    }

    // Discard stale async result if card disconnected, re-rendered, or user switched back to Viewer (R4)
    if (!this.isConnected || this._mode !== 'native' || gen !== this._mountGen || !this._stageEl || !card) {
      return;
    }
    this._teardownNative();
    card.className = 'native-card';
    if (this._hass) card.hass = this._hass;
    this._nativeCard = card;
    this._stageEl.appendChild(card);
  }

  _mountActiveView() {
    if (!this._stageEl || !this._config) return;
    const gen = ++this._mountGen;
    if (this._btnViewer) this._btnViewer.classList.toggle('active', this._mode === 'viewer');
    if (this._btnNative) this._btnNative.classList.toggle('active', this._mode === 'native');

    if (this._mode === 'viewer') {
      this._teardownNative();
      if (!this._iframe) {
        const iframe = document.createElement('iframe');
        iframe.className = 'viewer-frame';
        iframe.src = this._buildEmbedUrl();
        iframe.allow = 'autoplay; fullscreen';
        iframe.setAttribute('allowfullscreen', '');
        iframe.setAttribute('playsinline', '');
        iframe.title = this._config.title || 'Tapo C660 Direct Viewer';
        this._iframe = iframe;
        this._stageEl.appendChild(iframe);
      }
      return;
    }

    this._teardownIframe();
    if (!this._nativeCard) {
      this._mountNativeCard(gen);
    }
  }

  _render() {
    if (!this._config) return;
    this._teardownIframe();
    this._teardownNative();

    const root = this.shadowRoot;
    while (root.firstChild) root.removeChild(root.firstChild);

    const style = document.createElement('style');
    style.textContent = `
      :host {
        display: block;
        width: 100%;
      }
      ha-card {
        overflow: hidden;
        background: #050608;
        color: #f3f5f8;
      }
      .bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
        padding: 8px 12px;
        background: rgba(14, 17, 24, 0.92);
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        font-size: 13px;
      }
      .title-wrap {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
      }
      .title {
        font-weight: 600;
        color: #f8fafc;
        white-space: nowrap;
      }
      .meta {
        font-size: 12px;
        color: #94a3b8;
        white-space: nowrap;
      }
      .actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .pill-btn {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.16);
        background: rgba(255, 255, 255, 0.06);
        color: #e2e8f0;
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        text-decoration: none;
        line-height: 1.4;
      }
      .pill-btn:hover {
        background: rgba(255, 255, 255, 0.14);
      }
      .pill-btn.active {
        background: rgba(56, 189, 248, 0.22);
        border-color: rgba(56, 189, 248, 0.7);
        color: #e0f2fe;
      }
      .stage {
        position: relative;
        width: 100%;
        aspect-ratio: ${this._config.aspect_ratio};
        min-height: ${this._config.min_height}px;
        max-height: 82vh;
        background: #000;
      }
      .viewer-frame {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
        background: #000;
      }
      .native-card {
        display: block;
        width: 100%;
        height: 100%;
      }
      @media (max-width: 600px) {
        .stage {
          min-height: 260px;
        }
      }
    `;

    const card = document.createElement('ha-card');

    const bar = document.createElement('div');
    bar.className = 'bar';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'title-wrap';
    const titleEl = document.createElement('span');
    titleEl.className = 'title';
    titleEl.textContent = this._config.title;
    const statusEl = document.createElement('span');
    statusEl.className = 'meta';
    this._statusText = statusEl;
    titleWrap.append(titleEl, statusEl);

    const actions = document.createElement('div');
    actions.className = 'actions';

    const btnViewer = document.createElement('button');
    btnViewer.type = 'button';
    btnViewer.className = 'pill-btn';
    btnViewer.textContent = 'Direct Viewer';
    btnViewer.title = 'Ultra-low-latency direct viewer with audio, joystick, tap-to-aim & person tracking';
    btnViewer.addEventListener('click', () => this._setMode('viewer'));
    this._btnViewer = btnViewer;

    const btnNative = document.createElement('button');
    btnNative.type = 'button';
    btnNative.className = 'pill-btn';
    btnNative.textContent = 'Native HA';
    btnNative.title = 'Native Home Assistant WebRTC/HLS fallback (works without Tailscale)';
    btnNative.addEventListener('click', () => this._setMode('native'));
    this._btnNative = btnNative;

    const popout = document.createElement('a');
    popout.className = 'pill-btn';
    popout.href = this._buildPopoutUrl();
    popout.target = '_blank';
    popout.rel = 'noopener noreferrer';
    popout.textContent = '↗ 4K Ultra';
    popout.title = 'Open full HTTPS 4K WebCodecs viewer in a new tab';

    actions.append(btnViewer, btnNative, popout);
    bar.append(titleWrap, actions);

    const stage = document.createElement('div');
    stage.className = 'stage';
    this._stageEl = stage;

    card.append(bar, stage);
    root.append(style, card);

    this._rendered = true;
    this._updateStatusChip();
    this._mountActiveView();
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('tapo-c660-viewer-card')) {
  customElements.define('tapo-c660-viewer-card', TapoC660ViewerCard);
}

if (typeof window !== 'undefined') {
  window.customCards = window.customCards || [];
  if (!window.customCards.some((c) => c && c.type === 'tapo-c660-viewer-card')) {
    window.customCards.push({
      type: 'tapo-c660-viewer-card',
      name: 'Tapo C660 Direct Viewer',
      description: 'Ultra-low-latency Tapo C660 4K/WebRTC viewer + direct port-443 PTZ & Frigate person tracking.',
    });
  }
}
