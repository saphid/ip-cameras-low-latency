#!/usr/bin/env node
/** CAMERA_NAME on the C210 viewer: off keeps "Back Deck"; on replaces every visible use; unsafe names are refused. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CAMERA_NAME, applyCameraName, parseCameraName } from '../server.mjs';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.html'), 'utf8');
const uses = html.split(DEFAULT_CAMERA_NAME).length - 1;
assert.ok(uses >= 5, `the page should name the camera in its title, banner, pill, light button and offline text (found ${uses})`);

assert.equal(parseCameraName(undefined), null);
assert.equal(applyCameraName(html, parseCameraName(undefined)), html, 'unset: page unchanged');

const named = applyCameraName(html, parseCameraName('Garden Cam'));
assert.equal(named.includes(DEFAULT_CAMERA_NAME), false);
assert.ok(named.includes('<title>Garden Cam Live · Tapo C210</title>'));
assert.ok(named.includes('<span>Garden Cam</span>'));
assert.ok(named.includes("'📡 Connecting to Garden Cam…'"), 'JS string literal stays valid');

for (const bad of ["Bob's", '</title><script>', 'a`b', '${x}']) assert.equal(parseCameraName(bad), null, bad);
console.log('PASS C210 CAMERA_NAME (off, on, unsafe names refused)');
