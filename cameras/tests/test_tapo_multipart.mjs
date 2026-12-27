import assert from 'node:assert/strict';
import { createTapoMultipartReader } from '../tapo_multipart.mjs';

function part(type, payload, encrypted = false) {
  const header = '----device-stream-boundary--\r\n' +
    `Content-Type: ${type}\r\nContent-Length: ${payload.length}\r\nX-If-Encrypt: ${Number(encrypted)}\r\n\r\n`;
  return Buffer.concat([Buffer.from(header), payload, Buffer.from('\r\n')]);
}

const first = Buffer.from('one\r\n----device-stream-boundary--\r\ninside the video');
const last = Buffer.from([0, 1, 2, 0xff]);
const wire = Buffer.concat([
  part('video/mp2t', first, true),
  part('application/json', Buffer.from('{}')),
  Buffer.from('----device-stream-boundary--\nContent-Type: video/mp2t\r\nContent-Length: 0\r\n\r\n'),
  part('Video/MP2T; version=1', last),
]);

for (let split = 0; split <= wire.length; split++) {
  const received = [];
  const read = createTapoMultipartReader((data, encrypted) => received.push([data, encrypted]), assert.fail);
  read(wire.subarray(0, split));
  read(wire.subarray(split));
  assert.deepEqual(received, [[first, true], [last, false]], `split at ${split}`);
}

{
  const received = [];
  const read = createTapoMultipartReader((data) => received.push(data), assert.fail);
  for (let i = 0; i < wire.length; i++) read(wire.subarray(i, i + 1));
  assert.deepEqual(received, [first, last]);
}

{
  const video = Buffer.alloc(256 * 1024, 0x47);
  const packet = part('video/mp2t', video);
  const received = [];
  const read = createTapoMultipartReader((data) => received.push(data), assert.fail);
  const incomplete = packet.subarray(0, -3);
  for (let i = 0; i < incomplete.length; i += 1460) read(incomplete.subarray(i, i + 1460));
  assert.equal(received.length, 0);
  read(Buffer.concat([packet.subarray(-3), wire]));
  assert.deepEqual(received, [video, first, last]);
}

{
  const received = [];
  let resets = 0;
  const read = createTapoMultipartReader((data) => received.push(data), () => resets++);
  read(Buffer.from('----device-stream-boundary--\r\nContent-Type: video/mp2t\r\nContent-Length: 99999999\r\n\r\n'));
  const chunk = Buffer.alloc(64 * 1024);
  for (let i = 0; i < 128; i++) read(chunk);
  assert.equal(resets, 1);
  read(wire);
  assert.deepEqual(received, [first, last]);
}
console.log('PASS: Tapo multipart boundaries, fragmented video, and overflow recovery');
