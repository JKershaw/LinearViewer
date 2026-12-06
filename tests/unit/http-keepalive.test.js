// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/http-keepalive.js: the one keep-alive module behind every slow route (LIN-3293
 * wiring). Heroku's router gives a request 30s from when IT received it to the first
 * response byte, then a rolling 55s between bytes. The JSON framing therefore measures
 * its first-byte deadline from the router's X-Request-Start stamp (not from when the
 * handler got round to arming it), and sends a body byte with the flush rather than
 * bare headers. The SSE framing sends a comment line on the same cadence while a
 * stream is otherwise silent (a slow routing call). clientGoneSignal turns a
 * client hang-up into an abort for the model calls.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import express from 'express';
import {
  armKeepalive, armSseKeepalive, clientGoneSignal, requestArrivedAt,
  FIRST_BYTE_TARGET_MS, HEARTBEAT_INTERVAL_MS
} from '../../lib/http-keepalive.js';
import { loadCommonWindow } from '../fixtures/client-common.js';

function makeRes(headers = null) {
  const res = new EventEmitter();
  Object.assign(res, {
    statusCode: 200,
    headersSet: {},
    flushedAt: null,
    writes: [],
    writableEnded: false,
    writableFinished: false,
    destroyed: false,
    req: headers ? { get: (name) => headers[name.toLowerCase()] } : undefined,
    status(code) { this.statusCode = code; return this; },
    setHeader(k, v) { this.headersSet[k] = v; return this; },
    flushHeaders() { this.flushedAt = Date.now(); return this; },
    write(chunk) { this.writes.push(chunk); return true; },
    json(b) { this.jsonBody = b; return this; },
    end(b) { this.endedWith = b; this.writableEnded = true; this.writableFinished = true; return this; }
  });
  return res;
}

describe('requestArrivedAt (X-Request-Start)', () => {
  const now = 1_800_000_000_000;
  test('reads Heroku\'s epoch-milliseconds stamp', () => {
    assert.equal(requestArrivedAt({ get: () => String(now - 4000) }, now), now - 4000);
  });
  test('reads the t=<seconds> and microsecond forms other routers use', () => {
    assert.equal(requestArrivedAt({ get: () => `t=${(now - 2500) / 1000}` }, now), now - 2500);
    assert.equal(requestArrivedAt({ get: () => String((now - 1000) * 1000) }, now), now - 1000);
  });
  test('ignores a missing, malformed, future or stale stamp', () => {
    assert.equal(requestArrivedAt(undefined, now), null);
    assert.equal(requestArrivedAt({ get: () => undefined }, now), null);
    assert.equal(requestArrivedAt({ get: () => 'soon' }, now), null);
    assert.equal(requestArrivedAt({ get: () => String(now + 5000) }, now), null);
    assert.equal(requestArrivedAt({ get: () => String(now - 10 * 60_000) }, now), null);
  });
});

describe('armKeepalive (JSON framing)', () => {
  test('with a router stamp, the first byte goes out FIRST_BYTE_TARGET_MS after the request ARRIVED', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
    // The handler arms 6s after the router took the request (queueing + preamble).
    const res = makeRes({ 'x-request-start': String(Date.now() - 6000) });
    const ka = armKeepalive(res);
    t.mock.timers.tick(FIRST_BYTE_TARGET_MS - 6000 - 1);
    assert.equal(ka.flushed, false);
    t.mock.timers.tick(1);
    assert.equal(ka.flushed, true, 'flushed 20s after arrival, not 25s after arming');
    ka.stop();
  });

  test('the flush carries a body byte, not bare headers', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const res = makeRes();
    const ka = armKeepalive(res);
    t.mock.timers.tick(25_000);
    assert.equal(ka.flushed, true);
    assert.deepEqual(res.writes, [' '], 'one whitespace byte with the headers');
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
    assert.deepEqual(res.writes, [' ', ' ']);
    ka.stop();
  });

  test('without a stamp it keeps the old 25s-from-arming fallback', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const res = makeRes();
    const ka = armKeepalive(res);
    t.mock.timers.tick(24_999);
    assert.equal(ka.flushed, false);
    t.mock.timers.tick(1);
    assert.equal(ka.flushed, true);
    ka.stop();
  });

  test('send stops the keep-alive: nothing is flushed or written after the reply', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const res = makeRes();
    const ka = armKeepalive(res);
    ka.send(201, { ok: true });
    assert.deepEqual(res.jsonBody, { ok: true });
    assert.equal(res.statusCode, 201);
    t.mock.timers.tick(25_000 + HEARTBEAT_INTERVAL_MS * 2);
    assert.equal(res.flushedAt, null, 'no flush after the reply');
    assert.deepEqual(res.writes, []);
  });

  test('a reply made on res directly is never overwritten by the flush', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const res = makeRes();
    armKeepalive(res);
    res.status(404).json({ error: 'gone' });
    res.headersSent = true;
    t.mock.timers.tick(25_000);
    assert.equal(res.flushedAt, null);
    assert.equal(res.statusCode, 404, 'the flush did not reset the status');
    assert.deepEqual(res.writes, []);
  });

  test('the heartbeat stops when the response closes', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const res = makeRes();
    armKeepalive(res);
    t.mock.timers.tick(25_000);
    assert.deepEqual(res.writes, [' ']);
    res.emit('close');
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS * 3);
    assert.deepEqual(res.writes, [' '], 'no heartbeat after close');
  });

  test('a request already past the target flushes at once', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
    const res = makeRes({ 'x-request-start': String(Date.now() - 27_000) });
    const ka = armKeepalive(res);
    t.mock.timers.tick(0);
    assert.equal(ka.flushed, true);
    ka.send(404, { error: 'Issue not found' });
    assert.deepEqual(JSON.parse(res.endedWith), { error: 'Issue not found', statusCode: 404 });
    ka.stop();
  });
});

describe('armSseKeepalive (SSE framing)', () => {
  test('writes an SSE comment every HEARTBEAT_INTERVAL_MS until stopped', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const res = makeRes();
    const ka = armSseKeepalive(res);
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
    assert.deepEqual(res.writes, [': keepalive\n\n', ': keepalive\n\n']);
    ka.stop();
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS * 3);
    assert.equal(res.writes.length, 2);
  });

  // Runtime witness: a real stream on 127.0.0.1 that stays silent for several
  // intervals, read by the UI's REAL readSSEStream (sliced from public/common.js).
  test('a real silent stream carries comment lines the UI reader skips', async () => {
    const app = express();
    app.get('/stream', (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.flushHeaders();
      const ka = armSseKeepalive(res, { intervalMs: 30 });
      setTimeout(() => {
        ka.stop();
        res.write(`event: done\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        res.end();
      }, 140);
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const url = `http://127.0.0.1:${server.address().port}/stream`;
    try {
      const raw = await (await fetch(url)).text();
      assert.ok(raw.split(': keepalive\n\n').length - 1 >= 3, `the silence was filled: ${JSON.stringify(raw)}`);

      const src = readFileSync(new URL('../../public/common.js', import.meta.url), 'utf8');
      const start = src.indexOf('window.readSSEStream = async function readSSEStream(');
      const end = src.indexOf('\n};', start) + 3;
      const sandbox = { TextDecoder, console };
      vm.runInContext(src.slice(start, end).replace('window.readSSEStream', 'var readSSEStream'), vm.createContext(sandbox));
      const events = [];
      await sandbox.readSSEStream(await fetch(url), (type, data) => events.push({ type, data }));
      // JSON round trip: the vm realm's objects are not this realm's.
      assert.deepEqual(JSON.parse(JSON.stringify(events)), [{ type: 'done', data: { ok: true } }], 'the reader saw only the data event');
    } finally {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
    }
  });

  test('stays quiet once the response has ended', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const res = makeRes();
    const ka = armSseKeepalive(res);
    res.end();
    t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
    assert.deepEqual(res.writes, []);
    ka.stop();
  });
});

describe('clientGoneSignal', () => {
  test('aborts when the connection closes before the response finished', () => {
    const res = makeRes();
    const gone = clientGoneSignal(res);
    assert.equal(gone.signal.aborted, false);
    res.emit('close');
    assert.equal(gone.signal.aborted, true);
    assert.equal(gone.gone, true);
  });

  test('does not abort on the normal close after a finished response', () => {
    const res = makeRes();
    const gone = clientGoneSignal(res);
    res.end('{}');
    res.emit('close');
    assert.equal(gone.signal.aborted, false);
    gone.release();
  });

  test('armed after the client has already gone, it aborts at once', () => {
    const res = makeRes();
    res.destroyed = true;
    const gone = clientGoneSignal(res);
    assert.equal(gone.gone, true, 'a hang-up before arming is not missed');
    gone.release();
  });

  test('armed after a finished response, it stays quiet', () => {
    const res = makeRes();
    res.end('{}');
    res.destroyed = true;
    const gone = clientGoneSignal(res);
    assert.equal(gone.gone, false);
    gone.release();
  });

  // Runtime witness: the client drops while the handler is still in its preamble
  // (prefs read, charge...), before it arms the signal (review follow-up, should-fix 1).
  test('a real client hang-up BEFORE arming is seen when the signal is armed', async () => {
    let result;
    const done = new Promise(resolve => { result = resolve; });
    const app = express();
    app.get('/late', async (req, res) => {
      await new Promise(r => setTimeout(r, 300));
      const gone = clientGoneSignal(res);
      result(gone.gone);
      gone.release();
      if (!res.writableEnded) res.end('ok');
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const { port } = server.address();
    try {
      const ac = new AbortController();
      const pending = fetch(`http://127.0.0.1:${port}/late`, { signal: ac.signal }).catch(() => null);
      setTimeout(() => ac.abort(), 50);
      await pending;
      assert.equal(await done, true);
    } finally {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
    }
  });

  test('a fake res with no event surface never aborts', () => {
    const gone = clientGoneSignal({});
    assert.equal(gone.signal.aborted, false);
    gone.release();
  });

  // Runtime witness: a real 127.0.0.1 server, a real client hang-up mid-request.
  test('a real client hang-up mid-request aborts the signal', async () => {
    let sawAbort;
    const aborted = new Promise(resolve => { sawAbort = resolve; });
    const app = express();
    app.get('/slow', (req, res) => {
      const gone = clientGoneSignal(res);
      gone.signal.addEventListener('abort', () => sawAbort(true));
      setTimeout(() => { if (!res.writableEnded) res.end('late'); }, 2000).unref();
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const { port } = server.address();
    const ac = new AbortController();
    const pending = fetch(`http://127.0.0.1:${port}/slow`, { signal: ac.signal }).catch(() => null);
    setTimeout(() => ac.abort(), 100);
    await pending;
    assert.equal(await Promise.race([aborted, new Promise(r => setTimeout(() => r(false), 1500))]), true);
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  });
});

// LIN-2712: once the flush has committed HTTP 200, a late failure rides inside it as `{...body, statusCode}`. The browser's
// window.api must read that as the same failure it would have thrown before the flush. Real server, real flush, real
// window.api (all of public/common.js in a vm, as the page loads it), real fetch.
describe('a failure after the flush, read by the browser (LIN-2712)', () => {
  /** public/common.js in a vm (tests/fixtures/client-common.js) over the given fetch; returns its window. */
  function commonWindow(fetchImpl) {
    const w = loadCommonWindow();
    w.fetch = fetchImpl;
    w.location = { href: '/page' };
    return w;
  }

  async function lateServer() {
    const app = express();
    // Each route arms with a 10ms first byte and replies at 60ms: the reply always lands after the flush.
    const late = (status, body) => (req, res) => {
      const ka = armKeepalive(res, { delayMs: 10, intervalMs: 1000 });
      setTimeout(() => ka.send(status, body), 60);
    };
    app.get('/late-503', late(503, { error: 'AI unavailable' }));
    app.get('/late-401', late(401, { error: 'Token expired or invalid' }));
    app.get('/late-201', late(201, { id: 'd-1', status: 'queued' }));
    app.get('/late-200', late(200, { rows: [] }));
    app.get('/early-503', (req, res) => armKeepalive(res, { delayMs: 10_000 }).send(503, { error: 'AI unavailable' }));
    app.get('/early-200', (req, res) => armKeepalive(res, { delayMs: 10_000 }).send(200, { rows: [] }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    return {
      base,
      async close() { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
    };
  }

  const plain = (v) => JSON.parse(JSON.stringify(v));

  test('the wire: a late failure is an HTTP 200 whose body carries statusCode (the shape the client must read)', async () => {
    const srv = await lateServer();
    try {
      const res = await fetch(`${srv.base}/late-503`);
      assert.equal(res.status, 200, 'the flush committed 200');
      assert.deepEqual(JSON.parse(await res.text()), { error: 'AI unavailable', statusCode: 503 });
    } finally { await srv.close(); }
  });

  test('window.api throws a flushed 503 exactly as it throws the same 503 before the flush', async () => {
    const srv = await lateServer();
    try {
      const w = commonWindow(fetch);
      const caught = async (path) => {
        try { await w.api(`${srv.base}${path}`); } catch (err) { return err; }
        assert.fail(`${path} resolved; a failure must throw`);
      };
      const late = await caught('/late-503');
      const early = await caught('/early-503');
      assert.equal(late.status, 503);
      assert.equal(late.message, 'AI unavailable');
      assert.equal(late.message, early.message);
      assert.equal(late.body.error, 'AI unavailable');
    } finally { await srv.close(); }
  });

  test('a flushed 401 redirects by default, and throws a branchable 401 with on401:false', async () => {
    const srv = await lateServer();
    try {
      const posted = [];
      const w = commonWindow((url, init) => {
        if (url === '/logout') { posted.push(init?.method); return Promise.resolve({ status: 302 }); }
        return fetch(url, init);
      });
      await assert.rejects(w.api(`${srv.base}/late-401`), (err) => err.status === 401);
      await new Promise(resolve => setImmediate(resolve));
      // LIN-4682: /logout signs out on POST only, so the 401 posts it and then leaves for `/`, as the GET's redirect did.
      assert.deepEqual(posted, ['POST'], 'signed out by POST, as a pre-flush 401 is');
      assert.equal(w.location.href, '/', 'then left for the landing page');
      const w2 = commonWindow(fetch);
      await assert.rejects(w2.api(`${srv.base}/late-401`, { on401: false }), (err) => err.status === 401 && err.body.error === 'Token expired or invalid');
      assert.equal(w2.location.href, '/page', 'on401:false does not redirect');
    } finally { await srv.close(); }
  });

  test('a flushed 201 receipt (lib/dispatch-entrance.js) and a flushed or unflushed 200 resolve unchanged', async () => {
    const srv = await lateServer();
    try {
      const w = commonWindow(fetch);
      assert.deepEqual(plain(await w.api(`${srv.base}/late-201`)), { id: 'd-1', status: 'queued', statusCode: 201 });
      assert.deepEqual(plain(await w.api(`${srv.base}/late-200`)), { rows: [] });
      assert.deepEqual(plain(await w.api(`${srv.base}/early-200`)), { rows: [] });
    } finally { await srv.close(); }
  });

  test('a flushed failure toasts with toastOnError, as a pre-flush one does', async () => {
    const srv = await lateServer();
    try {
      const w = commonWindow(fetch);
      const toasts = [];
      w.toast = (msg, opts) => toasts.push([msg, opts.type]);
      await assert.rejects(w.api(`${srv.base}/late-503`, { toastOnError: true }));
      assert.deepEqual(plain(toasts), [['AI unavailable', 'error']]);
    } finally { await srv.close(); }
  });

  test('flushedFailureStatus reads by value: an integer outside 2xx, and nothing else', () => {
    const { flushedFailureStatus } = commonWindow(fetch);
    for (const code of [401, 404, 422, 429, 500, 502, 503]) assert.equal(flushedFailureStatus({ error: 'x', statusCode: code }), code);
    for (const code of [200, 201, 204]) assert.equal(flushedFailureStatus({ statusCode: code }), null, `${code} is success`);
    assert.equal(flushedFailureStatus({ error: 'x' }), null, 'absent');
    assert.equal(flushedFailureStatus({ statusCode: '503' }), null, 'a string is not a status');
    assert.equal(flushedFailureStatus({ statusCode: 503.5 }), null, 'not an integer');
    assert.equal(flushedFailureStatus(null), null);
    assert.equal(flushedFailureStatus(undefined), null);
    assert.equal(flushedFailureStatus([{ statusCode: 503 }]), null, 'an array body');
    assert.equal(flushedFailureStatus(503), null, 'a non-object body');
    assert.equal(flushedFailureStatus('{"statusCode":503}'), null, 'a string body');
  });
});
