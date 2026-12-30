// Standalone process. Exercise the real fallback pipelines without opening sockets or starting FFmpeg.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createCipheriv, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

process.env = {
  ENV_FILE: '', TAPO_HOST: 'camera.invalid', TAPO_STREAM_USER: 'fixture', TAPO_STREAM_PASS: 'offline',
  GO2RTC_RTSP_URL: 'rtsp://relay.invalid:8554', FRIGATE_TRACKER_DISABLED: '1',
};

class Pipe extends EventEmitter {
  writes = [];
  writableLength = 0;
  write(bytes) {
    this.writes.push(bytes);
    return !this.blocked;
  }
  end() {}
  destroy() { this.destroyed = true; }
}

class Socket extends Pipe {
  paused = false;
  setNoDelay() {}
  setTimeout() {}
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  receive(bytes) { this.emit('data', bytes); }
}

function packet(pid, nal = 1) {
  const bytes = Buffer.alloc(188, nal);
  bytes.set([0x47, pid >> 8, pid & 255, 0x10, 0, 0, 0, 1, nal]);
  return bytes;
}

function part(payload, type = 'video/mp2t', encrypted = false) {
  const header = '----device-stream-boundary--\r\n' +
    `Content-Type: ${type}\r\nContent-Length: ${payload.length}\r\nX-If-Encrypt: ${Number(encrypted)}\r\n\r\n`;
  return Buffer.concat([Buffer.from(header), payload, Buffer.from('\r\n')]);
}

function encrypt(bytes) {
  const md5 = text => createHash('md5').update(text).digest();
  const cipher = createCipheriv('aes-128-cbc', md5('nonce:offline'), md5('fixture:nonce'));
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
}

const response = Buffer.from('HTTP/1.1 200 OK\r\nKey-Exchange: nonce="nonce"\r\n\r\n');
const challengeResponse = Buffer.from('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Digest realm="test", nonce="n"\r\n\r\n');
const sockets = [];
function acceptStream(pub) {
  const challenge = sockets.shift();
  assert.ok(challenge, pub.lastError || 'expected a new connection');
  challenge.receive(challengeResponse.subarray(0, -1));
  assert.ok(!challenge.destroyed);
  challenge.receive(challengeResponse.subarray(-1));
  assert.ok(challenge.destroyed);
  challenge.emit('close');
  assert.equal(pub.sock, sockets.shift());
  return { socket: pub.sock, video: pub.ff.stdio[3], audio: pub.ff.stdio[4] };
}

async function reconnect(pub, socket) {
  socket.emit('close');
  assert.equal(pub.ff, null);
  assert.equal(pub.sock, null);
  assert.ok(pub.reconnectTimer);
  // Skip the backoff delay and run the same pipeline restart as the scheduled callback.
  clearTimeout(pub.reconnectTimer);
  pub.reconnectTimer = null;
  await pub._spawnPipeline();
}

function paddedHeader(header, size) {
  const prefix = Buffer.from('X-Padding: ');
  const split = header.length - 2;
  return Buffer.concat([header.subarray(0, split), prefix,
    Buffer.alloc(size - header.length - prefix.length - 2, 0x61), Buffer.from('\r\n\r\n')]);
}

async function checkHeaderLimit(pub, key) {
  const limit = 64 * 1024;
  for (const header of [response, challengeResponse]) {
    const oversized = paddedHeader(header, limit + 1);
    for (const chunks of [
      [oversized],
      [oversized.subarray(0, 1024), oversized.subarray(1024)],
      [Buffer.alloc(limit, 0x61)],
    ]) {
      const socket = header === response ? acceptStream(pub).socket : sockets.shift();
      const [, , , video, audio] = pub.ff.stdio;
      for (const chunk of chunks) socket.receive(chunk);
      assert.ok(socket.destroyed, 'oversized header must close the socket');
      await reconnect(pub, socket);
      assert.equal(pub.lastError, 'tapo response header too large');
      assert.ok(video.destroyed && audio.destroyed);
      assert.deepEqual(video.writes, []);
      assert.deepEqual(audio.writes, []);
    }
  }

  const { socket, video } = acceptStream(pub);
  const exact = paddedHeader(response, limit);
  socket.receive(exact.subarray(0, -2));
  socket.receive(Buffer.concat([exact.subarray(-2), part(key)]));
  assert.deepEqual(video.writes, [key]);
  await reconnect(pub, socket);

  const next = acceptStream(pub);
  const payload = Buffer.concat(Array(5600).fill(key));
  next.socket.receive(Buffer.concat([response, part(payload)]));
  assert.deepEqual(next.video.writes, [payload]);
  assert.equal(pub.lastError, null);
  await reconnect(pub, next.socket);
}

async function exercise(pub, pausesVideo) {
  // Never poll go2rtc, even if a slow test reaches the C660 readiness timeout.
  if (pub.refreshProducerReady) pub.refreshProducerReady = async () => false;
  pub.running = true;
  pub.refCount = 1;
  await pub._spawnPipeline();
  const key = packet(0x44, pub.videoCodec === 'hevc' ? 0x40 : 0x67);
  await checkHeaderLimit(pub, key);
  const delta = packet(0x44);
  const audio = packet(0x45);
  const pat = packet(0);
  const pmt = packet(0x1000);

  // Drop the connection while a second part is incomplete and the first write is blocked.
  const first = acceptStream(pub);
  first.video.blocked = true;
  const partial = part(Buffer.alloc(4096));
  first.socket.receive(Buffer.concat([response, part(key), partial.subarray(0, partial.length / 2)]));
  assert.deepEqual(first.video.writes, [key]);
  await reconnect(pub, first.socket);
  const { socket, video, audio: sound } = acceptStream(pub);
  first.socket.receive(part(key));
  assert.deepEqual(first.video.writes, [key]);

  // Require a fresh keyframe. Split both headers and payload across event loop turns.
  const wire = Buffer.concat([response, part(Buffer.concat([pat, pmt, delta])), part(key)]);
  video.blocked = true;
  for (const byte of wire.subarray(0, -3)) {
    socket.receive(Buffer.from([byte]));
    await setImmediate();
  }
  assert.deepEqual(video.writes, []);
  socket.receive(wire.subarray(-3));
  const startup = Buffer.concat([pat, pmt, key]);
  assert.deepEqual(video.writes, [startup]);
  assert.equal(socket.paused, pausesVideo);
  if (pausesVideo) assert.ok(pub.pipeStallTimer);
  first.video.emit('drain');
  assert.equal(socket.paused, pausesVideo);
  if (pausesVideo) assert.ok(pub.pipeStallTimer, 'old drain cancelled the current stall timer');
  video.blocked = false;
  video.emit('drain');
  assert.equal(socket.paused, false);
  if (pausesVideo) assert.equal(pub.pipeStallTimer, null);

  socket.receive(Buffer.concat([
    part(key, 'application/json'),
    part(Buffer.of(1), 'video/mp2t', true), // Bad ciphertext must only skip this part.
    part(encrypt(Buffer.concat([delta, audio])), 'Video/MP2T; version=1', true),
    part(key),
  ]));
  sound.writableLength = 16 * 1024;
  socket.receive(part(Buffer.concat([delta, audio])));
  assert.deepEqual(video.writes, [startup, delta, key, delta]);
  assert.deepEqual(sound.writes, [audio.subarray(4)]);
  assert.equal(sockets.length, 0);
}

try {
  mock.method(net, 'connect', () => {
    const socket = new Socket();
    sockets.push(socket);
    return socket;
  });
  mock.method(childProcess, 'spawn', () => Object.assign(new EventEmitter(), {
    stderr: new Pipe(), stdio: [null, null, null, new Pipe(), new Pipe()], kill() {},
  }));
  syncBuiltinESMExports(); // Both servers import spawn by name.
  const { TapoPublisher: C210 } = await import('../tapo-c210/server.mjs');
  const { TapoPublisher: C660 } = await import('../tapo-c660/server.mjs');
  for (const pub of [
    new C210('c210', 'HD', { onStopped: null }),
    new C660('c660', 'HD', 'hevc'),
    new C660('c660', 'VGA', 'h264'),
  ]) {
    try {
      await exercise(pub, pub instanceof C210);
      console.log(`PASS: ${pub.streamName} ${pub.videoCodec} fallback publisher`);
    } finally {
      pub.stop();
    }
  }
} finally {
  mock.reset();
  syncBuiltinESMExports();
}
