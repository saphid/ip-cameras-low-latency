#!/usr/bin/env node
/**
 * Offline Chrome test for the viewers' bare=1 mode and the viewer:set / viewer:state
 * message API (zero LAN, camera, HA or go2rtc traffic: the viewers are served by a stub
 * that answers 404 and refuses WebSockets, so no stream and no control can ever start).
 *
 * For each viewer (Reolink doorbell, Tapo C660, Tapo C210) a parent page on one origin
 * frames the viewer from another origin, as a kitchen kiosk does, and checks:
 *   - bare=1 hides every control, and real clicks/keys on where the controls are press nothing
 *     (no WebSocket send, no POST, no remount, no window.open, no fullscreen, no UI toggle);
 *   - viewer:set bare:false shows the controls live (same document, no remount, video box unmoved)
 *     and real input works again; viewer:set bare:true hides them again;
 *   - viewer:set muted, including an unmute the autoplay policy blocks (reported as
 *     audioBlocked) and the tap on the bare tile that then unlocks it;
 *   - messages from anything but window.parent, unknown types and bad values are ignored;
 *   - the Fullscreen button is hidden without the fullscreen permission and shown with it.
 *
 * Usage:
 *   PLAYWRIGHT_PATH=/path/to/playwright node test_viewer_bare_mode.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CHROME_BIN = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PLAYWRIGHT_PATH = (process.env.PLAYWRIGHT_PATH || '').trim();

const VIEWERS = {
  doorbell: path.join(ROOT, 'cameras/reolink-doorbell/index.html'),
  c660: path.join(ROOT, 'cameras/tapo-c660/public/index.html'),
  c210: path.join(ROOT, 'cameras/tapo-c210/index.html'),
};

const require = createRequire(import.meta.url);
let pw = null;
for (const mod of PLAYWRIGHT_PATH ? [PLAYWRIGHT_PATH, 'playwright'] : ['playwright']) {
  try { pw = require(mod); break; } catch {}
}
if (!pw?.chromium) {
  console.log('[SKIP] Playwright not installed (set PLAYWRIGHT_PATH or install playwright)');
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function listen(handler) {
  const srv = http.createServer(handler);
  srv.on('upgrade', (_req, socket) => socket.destroy());
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

// Viewer origin (http://localhost:<port>/<id>/): the page, everything else 404.
const viewerSrv = await listen((req, res) => {
  const m = /^\/(doorbell|c660|c210)\/(\?.*)?$/.exec(req.url);
  if (m) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(VIEWERS[m[1]]));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('stub');
});
const viewerOrigin = `http://localhost:${viewerSrv.address().port}`;

// Parent origin (http://127.0.0.1:<port>/): a kiosk-like page that frames one viewer.
const parentSrv = await listen((req, res) => {
  const u = new URL(req.url, 'http://x');
  const src = u.searchParams.get('src');
  const allow = u.searchParams.get('allow') || 'autoplay';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><body style="margin:0;background:#222">
<iframe id="cam" src="${src}" sandbox="allow-scripts allow-same-origin" allow="${allow}"
  style="position:absolute;left:20px;top:20px;width:960px;height:540px;border:0"></iframe>
<iframe id="other" srcdoc="<p>sibling</p>" style="position:absolute;left:0;top:600px;width:10px;height:10px;border:0"></iframe>
<script>
  window.__msgs = [];
  const cam = document.getElementById('cam');
  addEventListener('message', (e) => { if (e.source === cam.contentWindow) window.__msgs.push(e.data); });
  window.send = (msg) => cam.contentWindow.postMessage(msg, '*');
</script></body></html>`);
});
const parentOrigin = `http://127.0.0.1:${parentSrv.address().port}`;

// Runs in every frame: record anything that would reach a camera or change the page.
function recorder() {
  const log = (window.__sideEffects = []);
  window.__errors = [];
  addEventListener('error', (e) => window.__errors.push(String(e.message)));
  addEventListener('unhandledrejection', (e) => window.__errors.push('rejection: ' + String(e.reason)));
  const wsSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (...a) { log.push('ws.send'); return wsSend.apply(this, a); };
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const method = String(init?.method || 'GET').toUpperCase();
    if (method !== 'GET') log.push(`fetch ${method} ${input}`);
    return origFetch.call(this, input, init);
  };
  const xhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...a) { log.push('xhr.send'); return xhrSend.apply(this, a); };
  const replace = history.replaceState;
  window.__remounts = 0;
  history.replaceState = function (...a) { window.__remounts++; return replace.apply(this, a); };
  window.open = (...a) => { log.push(`window.open ${a[0]}`); return null; };
  Element.prototype.requestFullscreen = function () { log.push('requestFullscreen'); return Promise.resolve(); };

  // Automated Chrome starts audio without a gesture whatever --autoplay-policy says, and
  // Playwright's evaluate() counts as user activation, so apply the autoplay rule here, keyed on
  // real (trusted) input in this frame. Registered before the viewer's own listeners.
  let gesture = false;
  for (const t of ['pointerdown', 'keydown']) addEventListener(t, (e) => { if (e.isTrusted) gesture = true; }, true);
  const activated = () => gesture;
  const RealAudioContext = window.AudioContext;
  window.AudioContext = class extends RealAudioContext {
    constructor(...a) { super(...a); if (!activated()) super.suspend(); }
    resume() { return activated() ? super.resume() : new Promise(() => {}); }
  };
  const realPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!this.muted && !activated()) {
      this.pause();
      return Promise.reject(new DOMException('play() needs a user gesture', 'NotAllowedError'));
    }
    return realPlay.call(this);
  };
}

const browser = await pw.chromium.launch({
  ...(fs.existsSync(CHROME_BIN) ? { executablePath: CHROME_BIN } : {}),
  headless: true,
  args: ['--no-sandbox', '--disable-gpu-sandbox'],
});

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failures++;
    console.log(`  [FAIL] ${name}\n         ${err.stack || err}`);
  }
}

async function waitFor(fn, what, timeoutMs = 5000) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeoutMs) {
    last = await fn();
    if (last) return last;
    await sleep(60);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

const lastState = (page) => page.evaluate(() => window.__msgs.filter((m) => m?.type === 'viewer:state').at(-1) || null);
const stateCount = (page) => page.evaluate(() => window.__msgs.filter((m) => m?.type === 'viewer:state').length);
async function waitState(page, pred, what, timeoutMs) {
  return waitFor(async () => { const s = await lastState(page); return s && pred(s) ? s : null; }, what, timeoutMs);
}

// Chrome (every child of #stage except the media) as page-coordinate centres of visible boxes.
async function chromeTargets(frame, frameBox) {
  const pts = await frame.evaluate(() => {
    const media = new Set(['poster', 'canvas', 'video']);
    const out = [];
    for (const top of document.getElementById('stage').children) {
      if (media.has(top.id)) continue;
      for (const el of [top, ...top.querySelectorAll('button, input, a, [data-stream], [data-zoom], [data-ctrl], .pad-btn, .stick-base')]) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        out.push({ id: el.id || el.className || el.tagName, x: r.left + r.width / 2, y: r.top + r.height / 2 });
      }
    }
    return out;
  });
  return pts
    .filter((p) => p.x >= 0 && p.y >= 0 && p.x < frameBox.width && p.y < frameBox.height)
    .map((p) => ({ ...p, x: frameBox.x + p.x, y: frameBox.y + p.y }));
}

const uiSnapshot = (frame) => frame.evaluate(() => ({
  bodyClass: [...document.body.classList].filter((c) => c !== 'idle').sort().join(' '),
  zoom: window.__viewerState?.().zoom,
  remounts: window.__remounts,
}));

const mediaRects = (frame) => frame.evaluate(() => Object.fromEntries(['stage', 'poster', 'canvas', 'video', 'det-layer']
  .map((id) => document.getElementById(id))
  .filter(Boolean)
  .map((el) => { const r = el.getBoundingClientRect(); return [el.id, [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10)]; })));

for (const id of Object.keys(VIEWERS)) {
  console.log(`\n=== ${id} ===`);
  const context = await browser.newContext({ viewport: { width: 1000, height: 640 } });
  await context.addInitScript(recorder);
  const page = await context.newPage();
  const viewerUrl = `${viewerOrigin}/${id}/?embed=1&hidePopout=1&noSnap=1&bare=1`;
  await page.goto(`${parentOrigin}/?src=${encodeURIComponent(viewerUrl)}`);
  const frame = await waitFor(() => page.frames().find((f) => f.url().startsWith(viewerOrigin)), 'viewer frame');
  const frameBox = await page.locator('#cam').boundingBox();
  const centre = { x: frameBox.x + frameBox.width / 2, y: frameBox.y + frameBox.height / 2 };

  await check('posts viewer:state on load (bare, muted, not live)', async () => {
    const s = await waitState(page, () => true, 'first viewer:state');
    assert.deepEqual(
      { bare: s.bare, muted: s.muted, live: s.live, audioBlocked: s.audioBlocked, hasAudio: typeof s.hasAudio },
      { bare: true, muted: true, live: false, audioBlocked: false, hasAudio: 'boolean' },
    );
  });

  await check('bare=1 hides every control; nothing but the media is visible', async () => {
    const visible = await frame.evaluate(() => {
      const media = new Set(['poster', 'canvas', 'video']);
      return [...document.querySelectorAll('#stage *')]
        .filter((el) => ![...media].some((m) => el.id === m))
        .filter((el) => getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).display !== 'none')
        .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
        .map((el) => el.id || el.className || el.tagName);
    });
    assert.deepEqual(visible, []);
    const hit = await frame.evaluate(() => {
      const ids = new Set();
      for (let x = 5; x < innerWidth; x += 40) for (let y = 5; y < innerHeight; y += 40) {
        const el = document.elementFromPoint(x, y);
        ids.add(el?.id || el?.tagName);
      }
      return [...ids].sort();
    });
    for (const h of hit) assert.ok(['stage', 'canvas', 'video', 'poster', 'BODY', 'HTML'].includes(h), `hit-test reached ${h}`);
  });

  await check('Fullscreen button hidden when the frame lacks the fullscreen permission', async () => {
    const r = await frame.evaluate(() => ({
      enabled: document.fullscreenEnabled,
      display: getComputedStyle(document.getElementById('fs-btn')).display,
    }));
    assert.deepEqual(r, { enabled: false, display: 'none' });
  });

  await check('unmute without a user gesture is blocked and reported (stays muted)', async () => {
    await page.evaluate(() => window.send({ type: 'viewer:set', muted: false }));
        const s = await waitState(page, (x) => x.audioBlocked === true, 'audioBlocked', 4000);
    assert.equal(s.muted, true);
    assert.equal(await frame.evaluate(() => document.getElementById('video').muted), true);
  });

  await check('a tap on the bare tile after a blocked unmute unlocks sound and presses nothing', async () => {
    const before = await uiSnapshot(frame);
    await page.mouse.click(centre.x, centre.y);
    const s = await waitState(page, (x) => x.muted === false && x.audioBlocked === false, 'unmuted after tap', 4000);
    assert.equal(s.bare, true);
    await sleep(900); // past the 800 ms autoplay check: still unmuted
    assert.equal((await lastState(page)).muted, false);
    assert.deepEqual(await uiSnapshot(frame), before);
    assert.deepEqual(await frame.evaluate(() => window.__sideEffects), []);
  });

  await check('viewer:set muted:true mutes', async () => {
    await page.evaluate(() => window.send({ type: 'viewer:set', muted: true }));
    await waitState(page, (x) => x.muted === true && x.audioBlocked === false, 'muted');
  });

  await check('real clicks, double-clicks, wheel and keys on the bare tile press nothing', async () => {
    const before = await uiSnapshot(frame);
    const targets = await chromeTargets(frame, frameBox);
    assert.ok(targets.length >= 8, `expected chrome targets, got ${targets.length}`);
    for (const t of targets) await page.mouse.click(t.x, t.y);
    await page.mouse.dblclick(centre.x, centre.y);
    await page.mouse.move(centre.x, centre.y);
    await page.mouse.wheel(0, -300);
    for (const key of ['w', 'a', 's', 'd', 'ArrowUp', 'Space', 'Enter', 'm', 'f', 'z', 'c', 'r', 'g', '+', '-', 'Escape']) {
      await page.keyboard.press(key);
    }
    await sleep(300);
    assert.deepEqual(await frame.evaluate(() => window.__sideEffects), []);
    assert.deepEqual(await uiSnapshot(frame), before);
    assert.equal((await lastState(page)).muted, true);
  });

  let rectsBare;
  await check('viewer:set bare:false shows the controls live: same document, no remount, video box unmoved', async () => {
    rectsBare = await mediaRects(frame);
    // Past the 4.5 s idle fade, so the wake-up on enlarge is what makes the controls full strength.
    await frame.waitForFunction(() => document.body.classList.contains('idle'), null, { timeout: 8000 });
    await frame.evaluate(() => { window.__sameDocument = 'yes'; });
    const remounts = await frame.evaluate(() => window.__remounts);
    await page.evaluate(() => window.send({ type: 'viewer:set', bare: false }));
    await waitState(page, (x) => x.bare === false, 'bare:false');
    const r = await frame.evaluate(() => ({
      same: window.__sameDocument,
      remounts: window.__remounts,
      hud: [...document.querySelectorAll('.hud')].map((el) => getComputedStyle(el).visibility),
      mute: getComputedStyle(document.getElementById('mute-btn')).visibility,
      fs: getComputedStyle(document.getElementById('fs-btn')).display,
      idle: document.body.classList.contains('idle'),
    }));
    assert.deepEqual(r, { same: 'yes', remounts, hud: ['visible', 'visible'], mute: 'visible', fs: 'none', idle: false });
    assert.deepEqual(await mediaRects(frame), rectsBare);
  });

  await check('in full mode real input works again (mute button)', async () => {
    const box = await frame.locator('#mute-btn').boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await waitState(page, (x) => x.muted === false, 'unmuted via mute button');
    await page.evaluate(() => window.send({ type: 'viewer:set', muted: true }));
    await waitState(page, (x) => x.muted === true, 'muted again');
  });

  await check('viewer:set bare:true hides the controls again', async () => {
    await page.evaluate(() => window.send({ type: 'viewer:set', bare: true }));
    await waitState(page, (x) => x.bare === true, 'bare:true');
    const vis = await frame.evaluate(() => [...document.querySelectorAll('.hud')].map((el) => getComputedStyle(el).visibility));
    assert.deepEqual(vis, ['hidden', 'hidden']);
    assert.deepEqual(await mediaRects(frame), rectsBare);
  });

  await check('ignores messages not from window.parent, unknown types and bad values', async () => {
    const n0 = await stateCount(page);
    await page.evaluate(() => document.getElementById('other').contentWindow.eval(
      "parent.document.getElementById('cam').contentWindow.postMessage({ type: 'viewer:set', bare: false }, '*')",
    ));
    await frame.evaluate(() => window.postMessage({ type: 'viewer:set', bare: false }, '*'));
    await page.evaluate(() => window.send({ type: 'viewer:zap', bare: false }));
    await page.evaluate(() => window.send('viewer:set'));
    await page.evaluate(() => window.send(null));
    await sleep(500);
    assert.equal(await frame.evaluate(() => document.body.classList.contains('bare')), true);
    assert.equal(await stateCount(page), n0, 'no reply to ignored messages');
    await page.evaluate(() => window.send({ type: 'viewer:set', bare: 'false', muted: 0 }));
    await waitFor(async () => (await stateCount(page)) > n0, 'reply to viewer:set with bad values');
    const s = await lastState(page);
    assert.deepEqual({ bare: s.bare, muted: s.muted }, { bare: true, muted: true });
  });

  await check('no script errors and no side effects in the viewer', async () => {
    assert.deepEqual(await frame.evaluate(() => window.__errors), []);
    assert.deepEqual(await frame.evaluate(() => window.__sideEffects), []);
  });
  await context.close();

  // With allow="fullscreen" the button stays; top level (not embedded) bare=1 also works and posts nothing.
  const ctx2 = await browser.newContext({ viewport: { width: 1000, height: 640 } });
  await ctx2.addInitScript(recorder);
  const page2 = await ctx2.newPage();
  await page2.goto(`${parentOrigin}/?allow=${encodeURIComponent('autoplay; fullscreen')}&src=${encodeURIComponent(`${viewerOrigin}/${id}/?embed=1`)}`);
  const frame2 = await waitFor(() => page2.frames().find((f) => f.url().startsWith(viewerOrigin)), 'viewer frame 2');
  await check('Fullscreen button shown when the frame has the fullscreen permission', async () => {
    await waitState(page2, () => true, 'state');
    const r = await frame2.evaluate(() => ({ enabled: document.fullscreenEnabled, display: getComputedStyle(document.getElementById('fs-btn')).display, bare: document.body.classList.contains('bare') }));
    assert.equal(r.enabled, true);
    assert.notEqual(r.display, 'none');
    assert.equal(r.bare, false);
  });
  await page2.goto(`${viewerOrigin}/${id}/?bare=1`);
  await check('top-level bare=1: controls hidden, Fullscreen allowed, no errors', async () => {
    await page2.waitForFunction(() => typeof window.__viewerState === 'function');
    const r = await page2.evaluate(() => ({
      bare: document.body.classList.contains('bare'),
      hud: [...document.querySelectorAll('.hud')].map((el) => getComputedStyle(el).visibility),
      noFs: document.body.classList.contains('no-fullscreen'),
      errors: window.__errors,
    }));
    assert.deepEqual(r, { bare: true, hud: ['hidden', 'hidden'], noFs: false, errors: [] });
  });
  await ctx2.close();
}

await browser.close();
viewerSrv.close();
parentSrv.close();
if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll bare-mode / message API checks passed.');
