// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3597: a routing stream that goes quiet after its response headers has a deadline.
 *
 * getRecommendationStream used to clear its REQUEST_TIMEOUT_MS timer as soon as the
 * fetch resolved, then read the SSE body in an unguarded loop. A provider that sent its
 * headers and then stalled mid-body held the leaf `GET .../api/recommend/:issueId/stream`
 * open (the SSE keepalive kept the socket busy) until the person left the page.
 *
 * The fix mirrors requestChatOnce (LIN-4358): the same span of silence between body
 * chunks aborts the call, and the existing error path reports it as the OpenRouter
 * timeout. These tests stall a fake stream after its headers:
 *
 * - library: silence before the first chunk and silence after a chunk both reject with
 *   the timeout, a chunk restarts the deadline, and no `done` fires;
 * - library: a finished call leaves no deadline timer armed and no listener on the
 *   caller's signal;
 * - route: the leaf SSE ends with the fixed OPENROUTER_TIMEOUT error event.
 *
 * The transport is the `setFetchImpl` seam, so the real getRecommendationStream runs.
 * Nothing here touches the network.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-3597-recommend-stream-stall.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { getRecommendationStream, setFetchImpl } from '../../lib/openrouter.js';
import { createWorkspaceApiRoutes } from '../../routes/workspace-api.js';
import { registerProvider } from '../../lib/providers/registry.js';
import { guardNetwork } from '../fixtures/network-guard.js';

// A started leaf: no code route settles it, so the routing call is made (as in
// tests/unit/lin-4358-routing-budget.test.js).
const ISSUE = {
  id: 'iss-3597', identifier: 'LIN-3597', title: 'A leaf task', description: 'Do the thing.',
  url: 'https://linear.app/test/issue/LIN-3597', state: { name: 'In Progress', type: 'started' },
  labels: [], createdAt: '2026-10-17T00:00:00.000Z',
};
const CONTEXT = { parent: null, siblings: [], project: { description: '' }, children: [], comments: [], focusedChild: null };
const REPLY_HEAD = '## Reasoning\n→ **research**\n';
const REPLY_FULL = `${REPLY_HEAD}Look into it.\n**Next:** plan`;

const enc = new TextEncoder();
const contentBlock = (content) => enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);

const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

/**
 * A fake OpenRouter response whose headers arrive at once and whose body sends
 * `chunksBeforeStall` content chunks (each only after `releaseNext()`), then never
 * another byte: only an abort of the request's signal ends it, as real fetch does.
 */
function stallingTransport({ chunksBeforeStall }) {
  const state = { calls: 0, signal: null };
  let pulled; state.firstPull = new Promise(r => { pulled = r; });
  let stalled; state.stalled = new Promise(r => { stalled = r; });
  const releases = [];
  const gates = Array.from({ length: chunksBeforeStall }, () => new Promise(r => releases.push(r)));
  state.releaseNext = () => releases.shift()();
  state.fetch = async (_url, init) => {
    state.calls += 1;
    state.signal = init.signal;
    return {
      ok: true,
      body: (async function* () {
        pulled();
        for (const gate of gates) {
          await gate;
          yield contentBlock(REPLY_HEAD);
        }
        stalled();
        await new Promise((_, reject) => init.signal.addEventListener('abort', () => {
          const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
        }));
      })(),
    };
  };
  return state;
}

function completeTransport() {
  const blocks = [
    contentBlock(REPLY_FULL),
    enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 12 } })}\n\n`),
    enc.encode('data: [DONE]\n\n'),
  ];
  return async () => ({ ok: true, body: (async function* () { for (const b of blocks) yield b; })() });
}

describe('getRecommendationStream: a body that stalls after the headers has its own deadline (LIN-3597)', () => {
  let savedProxy;

  beforeEach(() => {
    savedProxy = Object.fromEntries(PROXY_KEYS.map(k => [k, process.env[k]]));
    for (const k of PROXY_KEYS) delete process.env[k]; // the stream path streams only with no proxy
  });

  afterEach(() => {
    mock.timers.reset();
    setFetchImpl(null);
    for (const [k, v] of Object.entries(savedProxy)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('headers, then silence: the call rejects with the timeout 120s later, and no done fires', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const t = stallingTransport({ chunksBeforeStall: 0 });
    setFetchImpl(t.fetch);
    const events = [];
    let settled = null;
    getRecommendationStream(ISSUE, CONTEXT, { apiKey: 'k', model: 'unlisted/model' }, (type, data) => events.push([type, data]))
      .then(v => { settled = { v }; }, e => { settled = { e }; });

    await t.stalled;
    await flush();
    mock.timers.tick(119000);
    await flush();
    assert.equal(settled, null, 'still inside the deadline 119s after the headers');
    mock.timers.tick(1000);
    await flush();
    assert.ok(settled?.e, 'the stalled body rejected');
    assert.equal(settled.e.reason, 'timeout');
    assert.match(settled.e.message, /OpenRouter request timed out/);
    assert.equal(t.signal.aborted, true, 'the request was aborted, so the provider connection is let go');
    assert.ok(!events.some(([type]) => type === 'done'), 'no done fired');
  });

  test('the deadline restarts on every chunk, and silence after the last one rejects', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const t = stallingTransport({ chunksBeforeStall: 1 });
    setFetchImpl(t.fetch);
    const events = [];
    let settled = null;
    getRecommendationStream(ISSUE, CONTEXT, { apiKey: 'k', model: 'unlisted/model' }, (type, data) => events.push([type, data]))
      .then(v => { settled = { v }; }, e => { settled = { e }; });

    await t.firstPull;
    mock.timers.tick(100000);       // 100s of silence before the first chunk: inside the deadline
    t.releaseNext();
    await t.stalled;
    await flush();
    mock.timers.tick(100000);       // 200s since the headers, 100s since the chunk
    await flush();
    assert.equal(settled, null, 'the chunk restarted the deadline, so 100s after it the call is still open');
    assert.ok(events.some(([type, data]) => type === 'delta' && data.section === 'reasoning'), 'the chunk streamed live');
    mock.timers.tick(20000);        // 120s of silence since the chunk
    await flush();
    assert.ok(settled?.e, 'the stalled body rejected');
    assert.equal(settled.e.reason, 'timeout');
    assert.ok(!events.some(([type]) => type === 'done'), 'no done fired');
  });

  test('a finished call leaves no deadline armed and no listener on the caller signal', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    let requestSignal = null;
    const complete = completeTransport();
    setFetchImpl(async (url, init) => { requestSignal = init.signal; return complete(url, init); });
    const caller = new AbortController();
    const added = [];
    const removed = [];
    const origAdd = caller.signal.addEventListener.bind(caller.signal);
    const origRemove = caller.signal.removeEventListener.bind(caller.signal);
    caller.signal.addEventListener = (type, fn, o) => { added.push([type, fn]); return origAdd(type, fn, o); };
    caller.signal.removeEventListener = (type, fn, o) => { removed.push([type, fn]); return origRemove(type, fn, o); };
    const events = [];

    const result = await getRecommendationStream(ISSUE, CONTEXT, { apiKey: 'k', model: 'unlisted/model', signal: caller.signal }, (type, data) => events.push([type, data]));

    assert.equal(result.recommendedAction, 'research');
    assert.ok(events.some(([type]) => type === 'done'), 'done fired');
    const abortAdds = added.filter(([type]) => type === 'abort');
    assert.equal(abortAdds.length, 1, 'one abort listener was linked');
    assert.ok(removed.some(([type, fn]) => type === 'abort' && fn === abortAdds[0][1]), 'and it was removed when the call finished');
    // No deadline outlives the call: ticking far past it aborts nothing.
    mock.timers.tick(10 * 120000);
    await flush();
    assert.equal(requestSignal.aborted, false, 'no deadline timer was left armed after the call finished');
  });
});

// --- the leaf route, end to end ---------------------------------------------------------

const PROVIDER_NAME = 'lin-3597-stall-fake';

function buildApp() {
  registerProvider({
    name: PROVIDER_NAME,
    ui: { write: true, comments: true, estimates: true, subtasks: true, displayName: 'Linear' },
    supports: () => true,
    async fetchRecommendationContext() { return { issue: ISSUE, ...CONTEXT }; },
  });
  const app = express();
  app.use(express.json());
  app.use(createWorkspaceApiRoutes({
    workspaceFromUrl: (req, _res, next) => {
      // Neither the data mock nor the AI mock fires: the route reaches the real getRecommendationStream.
      req.workspace = { urlKey: req.params.urlKey, provider: PROVIDER_NAME, accessToken: 'ws-token' };
      req.session = { openRouterApiKey: 'sk-test', features: {} };
      next();
    },
    freeTierStore: { tryUse: async () => ({ allowed: true }) },
    workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
    getOpenRouterSource: () => null,
    userPreferencesStore: {},
    customPromptsStore: {},
    reportHistoryStore: {},
    agentStatusStore: {},
    promptTraceStore: {},
  }));
  return app;
}

describe('leaf GET /api/recommend/:issueId/stream: a stalled model stream ends the SSE with the timeout (LIN-3597)', () => {
  let savedProxy;
  let networkGuard;
  let server;

  beforeEach(() => {
    savedProxy = Object.fromEntries(PROXY_KEYS.map(k => [k, process.env[k]]));
    for (const k of PROXY_KEYS) delete process.env[k];
    networkGuard = guardNetwork();
  });

  afterEach(async () => {
    mock.timers.reset();
    setFetchImpl(null);
    if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
    server = null;
    networkGuard.restore();
    for (const [k, v] of Object.entries(savedProxy)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    assert.equal(networkGuard.attempts.length, 0, `unexpected transport attempts: ${JSON.stringify(networkGuard.attempts)}`);
  });

  test('the SSE ends with the fixed OPENROUTER_TIMEOUT error and no done', async () => {
    const t = stallingTransport({ chunksBeforeStall: 0 });
    setFetchImpl(t.fetch);
    server = buildApp().listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const { port } = server.address();

    // Only setTimeout is faked: the SSE keepalive (setInterval) and the sockets keep real time.
    mock.timers.enable({ apis: ['setTimeout'] });
    const res = await fetch(`http://127.0.0.1:${port}/workspace/acme/api/recommend/${ISSUE.id}/stream`);
    assert.equal(res.status, 200);
    let text = null;
    // The read rejects only when a failing run's teardown cuts the open socket.
    res.text().then(v => { text = v; }, () => {});

    await t.stalled;
    await flush();
    assert.equal(text, null, 'the SSE is open while the model body is silent');
    mock.timers.tick(120000);
    // A real-time guard (setInterval is not faked): without the deadline the SSE never
    // ends, so fail with a message instead of hanging the suite.
    const guardEnds = Date.now() + 5000;
    await new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        if (text !== null) { clearInterval(poll); resolve(); }
        else if (Date.now() > guardEnds) { clearInterval(poll); reject(new Error('the SSE was still open 120s (fake) after the model body stalled')); }
      }, 10);
    });

    assert.equal(t.calls, 1);
    assert.equal(t.signal.aborted, true, 'the model request was aborted');
    assert.match(text, /event: error\ndata: .*"code":"OPENROUTER_TIMEOUT"/, `the SSE names the timeout: ${text}`);
    assert.doesNotMatch(text, /event: done/, 'no done event');
  });
});
