#!/usr/bin/env node
/**
 * Offline tests for the opt-in FRAME_ANCESTORS setting (zero LAN or camera traffic).
 *
 * Usage:
 *   node test_frame_ancestors.mjs
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { createHubServer, frameAncestorsCsp, parseFrameAncestors } from '../server.mjs';

function get(port, reqPath, host) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: reqPath, headers: { Host: host } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    }).on('error', reject);
  });
}

// ==================== 1. PARSING & CSP FORMATTING ====================
assert.deepEqual(parseFrameAncestors(''), { accepted: [], rejected: [] });
assert.deepEqual(parseFrameAncestors(undefined), { accepted: [], rejected: [] });
assert.deepEqual(
  parseFrameAncestors("https://screen.example:8448, http://192.0.2.5:4183 * https://a.example; script-src 'unsafe-inline' javascript:alert(1)"),
  {
    accepted: ['https://screen.example:8448', 'http://192.0.2.5:4183'],
    rejected: ['*', 'https://a.example;', 'script-src', "'unsafe-inline'", 'javascript:alert(1)'],
  },
);
assert.equal(frameAncestorsCsp([]), "frame-ancestors 'self'");
assert.equal(frameAncestorsCsp(['https://screen.example:8448']), "frame-ancestors 'self' https://screen.example:8448");

// ==================== 2. PROXIED CAMERA PAGE vs HUB PAGE HEADERS ====================
const upstream = http.createServer((_req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/html',
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
  });
  res.end('<!doctype html><title>viewer</title>');
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const camera = {
  id: 'cam',
  name: 'Cam',
  subtitle: 'Mock',
  upstreamHost: '127.0.0.1',
  upstreamPort: upstream.address().port,
  standaloneUrl: './cam/cam/',
  aspect: '16 / 9',
  audioCodec: 'pcmu',
  streams: { balanced: '720p', max: '720p', eco: '720p', fallback: '720p' },
  hasPtz: false,
  hasDoorbell: false,
  allowedWsPaths: new Set(['/api/raw-ws']),
};

for (const [label, frameAncestors, expectCamCsp, expectXfo] of [
  ['unset', parseFrameAncestors(''), "frame-ancestors 'self'", 'SAMEORIGIN'],
  ['set', parseFrameAncestors('https://screen.example:8448 *'), "frame-ancestors 'self' https://screen.example:8448", undefined],
]) {
  const { server, originPolicy } = createHubServer({ port: 0, cameras: [camera], envAllowedOrigins: '', frameAncestors });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  originPolicy.setPort(port);
  const host = `127.0.0.1:${port}`;
  const cam = await get(port, '/cam/cam/', host);
  assert.equal(cam.status, 200, label);
  assert.equal(cam.headers['content-security-policy'], expectCamCsp, `${label}: camera page CSP`);
  assert.equal(cam.headers['x-frame-options'], expectXfo, `${label}: camera page X-Frame-Options`);
  const hub = await get(port, '/', host);
  assert.equal(hub.status, 200, `${label}: hub page`);
  assert.equal(hub.headers['content-security-policy'], "frame-ancestors 'self'", `${label}: hub page stays self-only`);
  await new Promise((r) => server.close(r));
}
upstream.close();
console.log('PASS offline FRAME_ANCESTORS parsing + camera-page CSP (unset and set) + hub page stays self-only');
