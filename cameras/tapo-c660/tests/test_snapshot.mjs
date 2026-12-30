// Offline route test. Hold each fake child open until the test releases it.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { RawTapoStreamHub } from '../raw_stream_hub.mjs';
import { server, originPolicy } from '../server.mjs';

function setup(t) {
  const jobs = [];
  const captures = [];
  let frame = { codec: 'hevc', annexB: Buffer.from([1, 2]) };
  t.mock.method(RawTapoStreamHub.prototype, 'captureKeyframe', async (stream, { signal }) => {
    captures.push({ stream, signal });
    return { codec: frame.codec, annexB: Buffer.from(frame.annexB) };
  });
  t.mock.method(childProcess, 'spawn', (_, args) => {
    const child = Object.assign(new EventEmitter(), {
      args, exitCode: null, signalCode: null,
      stdout: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), { end(data) { child.input = data; } }),
      kill(signal) { child.signalCode = signal; },
      complete(value = 1) {
        const jpeg = Buffer.alloc(512, value);
        jpeg.writeUInt16BE(0xffd8);
        child.stdout.emit('data', jpeg);
        child.exitCode = 0;
        child.emit('close');
        return jpeg;
      },
    });
    jobs.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  originPolicy.setBoundPort(12345);
  const [route] = server.listeners('request');
  function request(stream = '4k') {
    const req = Object.assign(new EventEmitter(), {
      method: 'GET', url: '/snapshot.jpg?stream=' + stream,
      headers: { host: 'localhost:12345' },
    });
    const res = Object.assign(new EventEmitter(), {
      writeHead(status, headers) { Object.assign(this, { status, headers }); },
      end(body) { this.body = body; },
    });
    return { req, res, done: route(req, res) };
  }
  return { jobs, captures, request, setFrame(next) { frame = next; } };
}

for (const count of [1, 16, 64]) {
  test(`${count} overlapping snapshots`, async t => {
    const { request, jobs, captures } = setup(t);
    const clients = Array.from({ length: count }, () => request());
    await Promise.resolve();
    t.diagnostic(`${captures.length} captures, ${jobs.length} FFmpeg jobs`);
    const [jpeg] = jobs.map(job => job.complete());
    await Promise.all(clients.map(client => client.done));
    assert.equal(captures.length, count);
    for (const { res } of clients) {
      assert.equal(res.status, 200);
      assert.equal(res.headers['Cache-Control'], 'no-store');
      assert.equal(res.headers['Content-Type'], 'image/jpeg');
      assert.equal(res.headers['Content-Length'], jpeg.length);
      assert.deepEqual(res.body, jpeg);
    }
    assert.equal(jobs.length, 1);
  });
}

test('slow encode shares only matching bytes, codec and stream, then expires', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { request, jobs, setFrame } = setup(t);
  const first = request();
  await Promise.resolve();
  t.mock.timers.tick(5000);
  const other = request('720p');
  setFrame({ codec: 'h264', annexB: Buffer.from([1, 2]) });
  const codec = request();
  setFrame({ codec: 'hevc', annexB: Buffer.from([1, 3]) });
  const changed = request();
  setFrame({ codec: 'hevc', annexB: Buffer.from([1, 2]) });
  const late = request();
  await Promise.resolve();
  assert.equal(jobs.length, 4);
  assert.deepEqual(jobs[3].input, Buffer.from([1, 3]));
  assert.ok(jobs[2].args.includes('h264'));
  const images = jobs.map((job, i) => job.complete(i));
  for (const [i, client] of [first, other, codec, changed].entries()) {
    await client.done;
    assert.deepEqual(client.res.body, images[i]);
  }
  await late.done;
  assert.deepEqual(late.res.body, images[0]);
  const fresh = request();
  await Promise.resolve();
  assert.equal(jobs.length, 5);
  const jpeg = jobs[4].complete(5);
  await fresh.done;
  assert.deepEqual(fresh.res.body, jpeg);
});

test('disconnect during capture never joins or starts an encode', async t => {
  const { request, jobs, captures } = setup(t);
  const client = request();
  client.res.emit('close');
  await client.done;
  assert.equal(captures[0].signal.aborted, true);
  assert.equal(jobs.length, 0);
  assert.equal(client.res.body, undefined);
});

test('one disconnect preserves the encode, last disconnect kills it and permits retry', async t => {
  const { request, jobs } = setup(t);
  const a = request(), b = request();
  await Promise.resolve();
  a.req.emit('aborted');
  a.res.emit('close');
  await a.done;
  assert.equal(a.res.body, undefined);
  assert.equal(jobs[0].signalCode, null);
  const jpeg = jobs[0].complete();
  await b.done;
  assert.deepEqual(b.res.body, jpeg);

  const c = request(), d = request();
  await Promise.resolve();
  c.res.emit('close');
  assert.equal(jobs[1].signalCode, null);
  d.req.emit('aborted');
  assert.equal(jobs[1].signalCode, 'SIGKILL');
  const retry = request();
  await Promise.all([c.done, d.done]);
  assert.equal(jobs.length, 3);
  jobs[1].emit('close');
  jobs[2].complete();
  await retry.done;
  assert.equal(retry.res.status, 200);
});

for (const failure of ['timeout', 'error', 'invalid JPEG']) {
  test(`shared ${failure} returns 503 and allows a fresh retry`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { request, jobs } = setup(t);
    const a = request(), b = request();
    await Promise.resolve();
    assert.equal(jobs.length, 1);
    if (failure === 'timeout') {
      t.mock.timers.tick(8000);
      assert.equal(jobs[0].signalCode, 'SIGKILL');
    } else if (failure === 'error') {
      jobs[0].emit('error', new Error('spawn failed'));
    } else {
      jobs[0].emit('close');
    }
    await Promise.all([a.done, b.done]);
    assert.equal(a.res.status, 503);
    assert.equal(b.res.status, 503);
    assert.equal(a.res.body, b.res.body);
    const retry = request();
    await Promise.resolve();
    assert.equal(jobs.length, 2);
    jobs[1].complete();
    await retry.done;
    assert.equal(retry.res.status, 200);
  });
}
