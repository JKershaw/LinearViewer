// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4615 — an OpenRouter failure says OpenRouter and why, never "Issue not found".
 *
 * OpenRouter rejected a workspace's key with `401 {"error":{"message":"User not found."}}`.
 * `recommendErrorResponse` (routes/proxy.js) tested `message.includes('not found')` before
 * `'OpenRouter'`, so every recommend and recommend-and-dispatch answered `404 Issue not
 * found` for tickets that existed. The fix types the error at its source
 * (lib/openrouter-error.js) and maps it by class first, everywhere it is caught.
 *
 * Witnesses, in the plan's order:
 *   1. the mapper and the reason table (pure);
 *   2. the route boundary: GET /recommend, POST /recommend-and-dispatch and the UI recommend
 *      routes, driven through the real transport seam (`setFetchImpl`) with OpenRouter's real
 *      401 body — the LIN-4452 lesson: a typed error reaches a caller only if the route maps it;
 *   3. the key and the upstream text never reach the wire;
 *   4. the chat failure frames (Flight Companion turn and boot, the proxy turn, task chat);
 *   5. a source scan, so a later untyped throw or a message-first ladder fails here;
 *   6. the docs agents read.
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  OpenRouterError, OPENROUTER_REASONS, openRouterHttpError, openRouterTimeoutError,
  openRouterFailureOf, chatFailureFrameOf, isOpenRouterError, openRouterReasonOf, CHAT_FAILURE_MESSAGE,
} from '../../lib/openrouter-error.js';
import { setFetchImpl, streamChat } from '../../lib/openrouter.js';
import { failureOf } from '../../routes/workspace-api-steps.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { createWorkspaceApiRoutes } from '../../routes/workspace-api.js';
import { createFlightCompanionRoutes } from '../../routes/flight-companion.js';
import { createTaskChatRoutes } from '../../routes/task-chat.js';
import { registerProvider } from '../../lib/providers/registry.js';
import { COMPANION_SEED_STATE } from '../../lib/flight-companion-gate.js';
import { buildApp as buildProxyFakeApp, call as proxyCall } from './lib/proxy-fake-deps.js';
import { guardNetwork } from '../fixtures/network-guard.js';
import { buildInstructions } from '../../lib/proxy-instructions.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

// OpenRouter's real answer to a rejected key (the incident body), plus a sentinel standing in
// for anything secret an upstream body might carry. Neither may reach a response.
const KEY_SENTINEL = 'sk-or-v1-SENTINEL-4615-do-not-echo';
const USER_NOT_FOUND_BODY = JSON.stringify({ error: { message: 'User not found.', code: 401, key: KEY_SENTINEL } });

function upstreamReply(status, body) {
  return async () => ({ ok: false, status, text: async () => body, json: async () => JSON.parse(body) });
}

function assertNoUpstreamText(text) {
  assert.ok(!text.includes(KEY_SENTINEL), `the key sentinel reached the wire: ${text}`);
  assert.ok(!text.includes('User not found'), `the upstream body reached the wire: ${text}`);
  assert.ok(!text.includes('OpenRouter API error'), `err.message reached the wire: ${text}`);
}

// ─── 1. the mapper and the table ──────────────────────────────────────────────

describe('LIN-4615 1: an OpenRouter failure maps by its status class, never its text', () => {
  const ROWS = [
    [401, 'key-rejected', 'OPENROUTER_KEY_REJECTED', 502, false],
    [403, 'key-rejected', 'OPENROUTER_KEY_REJECTED', 502, false],
    [402, 'no-credit', 'OPENROUTER_NO_CREDIT', 502, false],
    [404, 'model-unavailable', 'OPENROUTER_MODEL_UNAVAILABLE', 502, false],
    [429, 'rate-limited', 'OPENROUTER_RATE_LIMITED', 503, true],
    [500, 'upstream-error', 'OPENROUTER_UPSTREAM_ERROR', 503, true],
    [503, 'upstream-error', 'OPENROUTER_UPSTREAM_ERROR', 503, true],
    [400, 'request-rejected', 'OPENROUTER_REQUEST_REJECTED', 502, false],
  ];
  for (const [upstream, reason, code, http, retryable] of ROWS) {
    test(`OpenRouter ${upstream} -> ${http} ${code}`, () => {
      const failure = openRouterFailureOf(openRouterHttpError(upstream, 'whatever the body says, "not found" included'));
      assert.equal(failure.status, http);
      assert.deepEqual(
        { code: failure.body.code, reason: failure.body.reason, provider: failure.body.provider, upstreamStatus: failure.body.upstreamStatus, retryable: failure.body.retryable },
        { code, reason, provider: 'openrouter', upstreamStatus: upstream, retryable },
      );
      assert.match(failure.body.error, /OpenRouter/);
      assert.ok(!failure.body.error.includes('not found'), 'the sentence is from the fixed table, not the body');
    });
  }

  test('the incident: OpenRouter 401 "User not found." -> 502 key rejected, naming OpenRouter', () => {
    const err = openRouterHttpError(401, USER_NOT_FOUND_BODY);
    // The log wording is kept: this is what the old ladder misread.
    assert.equal(err.message, `OpenRouter API error: 401 - ${USER_NOT_FOUND_BODY}`);
    const failure = openRouterFailureOf(err);
    assert.equal(failure.status, 502);
    assert.equal(failure.body.code, 'OPENROUTER_KEY_REJECTED');
    assert.equal(failure.body.error, "OpenRouter rejected Harbour's API key (HTTP 401). Reconnect OpenRouter or replace the key; the ticket is not at fault.");
    assertNoUpstreamText(JSON.stringify(failure.body));
  });

  test('a timeout is its own class, with the old message kept for logs', () => {
    const err = openRouterTimeoutError();
    assert.equal(err.message, 'OpenRouter request timed out');
    assert.ok(err instanceof OpenRouterError);
    const failure = openRouterFailureOf(err);
    assert.equal(failure.status, 503);
    assert.deepEqual([failure.body.code, failure.body.reason, failure.body.upstreamStatus, failure.body.retryable], ['OPENROUTER_TIMEOUT', 'timeout', null, true]);
  });

  test('the class comes from the status alone: a body saying "not found" on a 500 is still an upstream error', () => {
    assert.equal(openRouterReasonOf(500), 'upstream-error');
    assert.equal(openRouterHttpError(500, 'Issue not found').reason, 'upstream-error');
  });

  test('every table row has a sentence, and every reason the classifier yields is in the table', () => {
    for (const reason of Object.keys(OPENROUTER_REASONS)) {
      const err = new OpenRouterError('x', { reason, upstreamStatus: 418 });
      assert.match(openRouterFailureOf(err).body.error, /OpenRouter/);
    }
    for (let s = 400; s < 600; s++) assert.ok(Object.hasOwn(OPENROUTER_REASONS, openRouterReasonOf(s)), `status ${s}`);
  });

  test('a provider "Issue not found: X" is not an OpenRouter failure (null), and the UI ladder still answers 404', () => {
    const notFound = new Error('Issue not found: LIN-9');
    assert.equal(openRouterFailureOf(notFound), null);
    assert.equal(isOpenRouterError(notFound), false);
    assert.deepEqual(failureOf(notFound, 'Failed to get recommendation', { openRouter: true }), [404, 'Issue not found: LIN-9']);
  });

  test('the UI ladder (failureOf) maps the incident to 502 key rejected, whatever the route\'s arms', () => {
    for (const arms of [{ openRouter: true }, {}, { notFound: false }]) {
      const [status, message, extra] = failureOf(openRouterHttpError(401, USER_NOT_FOUND_BODY), 'Failed', arms);
      assert.equal(status, 502);
      assert.match(message, /^OpenRouter rejected Harbour's API key/);
      assert.equal(extra.code, 'OPENROUTER_KEY_REJECTED');
      assert.ok(!('message' in extra), 'err.message is not relayed for a typed OpenRouter failure');
    }
  });

  test('the untyped lanes are unchanged: a missing key (LIN-1516) still answers the old 503', () => {
    const [status, message] = failureOf(new Error('OpenRouter API key is not configured.'), 'Failed', { openRouter: true });
    assert.equal(status, 503);
    assert.equal(message, 'AI service temporarily unavailable');
  });

  test('the transport throws the typed error: an already-aborted signal is a timeout', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(streamChat([{ role: 'user', content: 'x' }], { apiKey: 'sk-test', signal: ac.signal }), (err) => {
      assert.ok(isOpenRouterError(err));
      assert.equal(err.reason, 'timeout');
      return true;
    });
  });

  test('the transport throws the typed error: a non-2xx answer carries its status class', async () => {
    const guard = guardNetwork();
    setFetchImpl(upstreamReply(402, '{"error":{"message":"can only afford 1345"}}'));
    try {
      await assert.rejects(streamChat([{ role: 'user', content: 'x' }], { apiKey: 'sk-test' }), (err) => {
        assert.ok(isOpenRouterError(err), `expected an OpenRouterError, got ${err?.name}: ${err?.message}`);
        assert.equal(err.code, 'OPENROUTER_NO_CREDIT');
        return true;
      });
    } finally {
      setFetchImpl(null);
      guard.restore();
    }
  });
});

// ─── 2 + 3. the route boundary ────────────────────────────────────────────────

const PROVIDER = 'lin4615-recommend-fake';
const LEAF = {
  id: 'lin4615-leaf', identifier: 'GH-4615', title: 'A real ticket', description: 'Body.',
  state: { name: 'Todo', type: 'unstarted' }, labels: [], createdAt: '2026-11-01T00:00:00.000Z',
};
const LEAF_CONTEXT = { issue: LEAF, parent: null, siblings: [], project: null, children: [], comments: [], focusedChild: null, attachments: [] };

registerProvider({
  name: PROVIDER,
  ui: { write: true, comments: true, estimates: false, subtasks: false, displayName: 'Fake' },
  supports: () => true,
  async fetchRecommendationContext(_scope, issueId) {
    if (issueId !== LEAF.id && issueId !== LEAF.identifier) throw new Error(`Issue not found: ${issueId}`);
    return LEAF_CONTEXT;
  },
  async issueDetail(_token, issueId) {
    if (issueId !== LEAF.id && issueId !== LEAF.identifier) throw new Error(`Issue not found: ${issueId}`);
    return { ...LEAF, comments: { nodes: [] } };
  },
});

function proxyApp() {
  const app = express();
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore: {
      createToken: async () => ({ token: 'test-bootstrap', kind: 'bootstrap', scope: 'readWrite' }),
      // The dispatch grant, so recommend-and-dispatch reaches its recommendation (LIN-3136).
      validateToken: async () => ({ tokenId: 't1', urlKey: 'acme', label: 'test', scope: 'readWrite', createdBy: 'u1', grants: ['dispatch'], workspaceId: 'ws-acme' }),
    },
    proxyEventStore: { recordEvent: async () => {} },
    // Not 'test-token': the route must reach the real computeRecommendation -> getRecommendation path.
    resolveWorkspaceAccess: async () => ({ token: 'live-access-token', reason: 'ok', provider: PROVIDER }),
    getWorkspaceAccessToken: async () => 'live-access-token',
    getWorkspaceOpenRouterKey: async () => 'sk-test-key',
    agentStatusStore: {},
    dispatchQueueStore: { addItem: async () => { throw new Error('nothing may be enqueued'); } },
    workspaceFromUrl: (req, res, next) => next(),
    workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
    freeTierStore: { tryUse: async () => ({ allowed: true }) },
  }));
  return app;
}

async function http(app, method, path, body) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { Authorization: 'Bearer agent-token', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* SSE */ }
    return { status: res.status, json, text };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function assertKeyRejected({ status, json, text }) {
  assert.equal(status, 502, `expected 502, got ${status}: ${text}`);
  assert.notEqual(json.error, 'Issue not found');
  assert.equal(json.code, 'OPENROUTER_KEY_REJECTED');
  assert.equal(json.provider, 'openrouter');
  assert.equal(json.reason, 'key-rejected');
  assert.equal(json.upstreamStatus, 401);
  assert.equal(json.retryable, false);
  assert.match(json.error, /^OpenRouter rejected Harbour's API key/);
  assertNoUpstreamText(text);
}

describe('LIN-4615 2+3: the recommend routes answer the OpenRouter class, never 404, and never echo the body', () => {
  let guard;
  before(() => { guard = guardNetwork(); });
  after(() => {
    setFetchImpl(null);
    guard.restore();
    assert.equal(guard.attempts.length, 0, `unexpected network: ${JSON.stringify(guard.attempts)}`);
  });

  test('GET /api/proxy/issues/:id/recommend: OpenRouter 401 "User not found." -> 502 key rejected', async () => {
    setFetchImpl(upstreamReply(401, USER_NOT_FOUND_BODY));
    assertKeyRejected(await http(proxyApp(), 'GET', `/api/proxy/issues/${LEAF.id}/recommend`));
  });

  test('POST /api/proxy/recommend-and-dispatch: OpenRouter 401 -> 502 key rejected, nothing enqueued', async () => {
    setFetchImpl(upstreamReply(401, USER_NOT_FOUND_BODY));
    assertKeyRejected(await http(proxyApp(), 'POST', '/api/proxy/recommend-and-dispatch', { issueIdentifier: LEAF.id }));
  });

  test('GET /recommend: OpenRouter 429 -> 503 rate limited (not Harbour\'s own 429)', async () => {
    setFetchImpl(upstreamReply(429, '{"error":{"message":"Rate limit exceeded"}}'));
    const { status, json } = await http(proxyApp(), 'GET', `/api/proxy/issues/${LEAF.id}/recommend`);
    assert.equal(status, 503);
    assert.equal(json.code, 'OPENROUTER_RATE_LIMITED');
    assert.equal(json.retryable, true);
  });

  test('a real issue-not-found (provider lookup) still answers 404 Issue not found', async () => {
    setFetchImpl(async () => { throw new Error('OpenRouter must not be called for a missing issue'); });
    const { status, json } = await http(proxyApp(), 'GET', '/api/proxy/issues/no-such-issue/recommend');
    assert.equal(status, 404);
    assert.deepEqual(json, { error: 'Issue not found' });
  });

  function uiApp() {
    const app = express();
    app.use(express.json());
    app.use(createWorkspaceApiRoutes({
      workspaceFromUrl: (req, _res, next) => {
        req.workspace = { urlKey: 'acme', provider: PROVIDER, accessToken: 'live-token', bindings: [{ provider: PROVIDER, scope: 's', credentials: { token: 'live-token' } }] };
        req.session = { openRouterApiKey: 'sk-test', features: {} };
        next();
      },
      freeTierStore: { tryUse: async () => ({ allowed: true }) },
      workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
      getOpenRouterSource: () => null,
      userPreferencesStore: {}, customPromptsStore: {}, reportHistoryStore: {}, dispatchQueueStore: {},
      agentStatusStore: {}, promptTraceStore: {}, proxyTokenStore: {},
    }));
    return app;
  }

  test('UI GET /workspace/:urlKey/api/recommend/:id: OpenRouter 401 -> 502 key rejected', async () => {
    setFetchImpl(upstreamReply(401, USER_NOT_FOUND_BODY));
    assertKeyRejected(await http(uiApp(), 'GET', `/workspace/acme/api/recommend/${LEAF.id}`));
  });

  test('UI recommend stream: the error frame names OpenRouter and the class, not the upstream body', async () => {
    setFetchImpl(upstreamReply(401, USER_NOT_FOUND_BODY));
    const { text } = await http(uiApp(), 'GET', `/workspace/acme/api/recommend/${LEAF.id}/stream`);
    const frame = parseSSE(text).find(f => f.type === 'error');
    assert.ok(frame, `expected an error frame: ${text}`);
    assert.equal(frame.data.code, 'OPENROUTER_KEY_REJECTED');
    assert.match(frame.data.error, /^OpenRouter rejected Harbour's API key/);
    assertNoUpstreamText(text);
  });
});

// ─── 4. chat failure frames ───────────────────────────────────────────────────

function parseSSE(text) {
  return text.split('\n\n').filter(Boolean).map((frame) => {
    const type = /^event: (.*)$/m.exec(frame)?.[1];
    const data = /^data: (.*)$/m.exec(frame)?.[1];
    return { type, data: data ? JSON.parse(data) : null };
  });
}

function throwingChatClient(makeErr) {
  const boom = async () => { throw makeErr(); };
  return { streamChat: boom, streamChatWithTools: boom };
}

const OPENROUTER_401 = () => openRouterHttpError(401, USER_NOT_FOUND_BODY);
const INTERNAL = () => new Error('internal detail: mongo socket closed at 10.0.0.7');

function assertOpenRouterFrame(text) {
  const frames = parseSSE(text).filter(f => f.type === 'error');
  assert.equal(frames.length, 1, `expected one error frame: ${text}`);
  assert.deepEqual(frames[0].data, chatFailureFrameOf(OPENROUTER_401()));
  assert.equal(frames[0].data.code, 'OPENROUTER_KEY_REJECTED');
  assert.match(frames[0].data.message, /^OpenRouter rejected Harbour's API key/);
  assertNoUpstreamText(text);
}

function assertGenericFrame(text) {
  const frames = parseSSE(text).filter(f => f.type === 'error');
  assert.equal(frames.length, 1, `expected one error frame: ${text}`);
  // Exactly the frame it has always been (LIN-2631): a fixed message, no internal text.
  assert.deepEqual(frames[0].data, { message: CHAT_FAILURE_MESSAGE });
  assert.ok(!text.includes('mongo socket'), 'internal text must not reach the wire');
}

function companionStore({ throwOnSeed = false } = {}) {
  let doc = { rev: 1, state: COMPANION_SEED_STATE };
  const census = { rev: 5, stateHash: 'h', state: { lanes: { working: 1, silent: 0, blocked: 0, terminal: 0, queued: 0, resolved: 0, unknown: 0 }, attention: [] } };
  return {
    async ensureSeeded(key) {
      if (throwOnSeed) throw INTERNAL();
      return { _id: key, rev: doc.rev, state: doc.state };
    },
    async readCurrent(key) {
      if (key.startsWith('sweep:v1:')) return census;
      return { _id: key, rev: doc.rev, state: doc.state, stateHash: JSON.stringify(doc.state) };
    },
    async advance(_key, expectedRev, nextState) {
      if (expectedRev !== doc.rev) return false;
      doc = { rev: doc.rev + 1, state: nextState };
      return true;
    },
  };
}

function companionApp({ chatClient, observerStateStore = companionStore() }) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { features: { flightCompanion: true }, workspaces: [{ urlKey: 'acme' }], openRouterApiKey: 'sk-test-paid-key' };
    next();
  });
  app.use(createFlightCompanionRoutes({
    workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: 'acme' }; next(); },
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({}),
    getModelCatalog: async () => [],
    observerStateStore,
    freeTierStore: { async tryUse() { return { allowed: true }; } },
    chatClient,
  }));
  return app;
}

describe('LIN-4615 4: the chat failure frames carry the OpenRouter class; anything else stays generic', () => {
  for (const [label, path, body] of [
    ['Flight Companion turn', '/workspace/acme/api/flight-companion/turn', { message: 'hello' }],
    ['Flight Companion boot', '/workspace/acme/api/flight-companion/boot', {}],
  ]) {
    test(`${label}: an OpenRouter 401 -> a key-rejected frame`, async () => {
      const { status, text } = await http(companionApp({ chatClient: throwingChatClient(OPENROUTER_401) }), 'POST', path, body);
      assert.equal(status, 200);
      assertOpenRouterFrame(text);
    });

    test(`${label}: any other error -> the generic frame, no internal text`, async () => {
      const { status, text } = await http(companionApp({ chatClient: throwingChatClient(INTERNAL) }), 'POST', path, body);
      assert.equal(status, 200);
      assertGenericFrame(text);
    });
  }

  test('Flight Companion turn: a throw before the stream opens still gets a frame, never a 500 (LIN-2631)', async () => {
    const app = companionApp({ chatClient: throwingChatClient(INTERNAL), observerStateStore: companionStore({ throwOnSeed: true }) });
    const { status, text } = await http(app, 'POST', '/workspace/acme/api/flight-companion/turn', {});
    assert.equal(status, 200);
    assertGenericFrame(text);
  });

  function proxyTurnApp(chatClient) {
    return buildProxyFakeApp({
      getWorkspaceOpenRouterKey: async () => 'sk-secret-openrouter-key-abc',
      workspacePreferencesStore: { async getWorkspacePreferences() { return {}; } },
      agentStatusStore: { async listStatus() { return { items: [], total: 0 }; } },
      dispatchQueueStore: { async listItems() { return []; }, async listHistory() { return { items: [], total: 0 }; } },
      flightCompanionChatClient: chatClient,
    });
  }
  const postProxyTurn = (chatClient, body) => proxyCall(proxyTurnApp(chatClient), 'POST', '/api/proxy/flight-companion/turn', {
    body, headers: { Authorization: 'Bearer proxy-token' },
  });

  test('proxy turn (stream:true): an OpenRouter 401 -> a key-rejected frame', async () => {
    const { status, body } = await postProxyTurn(throwingChatClient(OPENROUTER_401), { message: 'hello', stream: true });
    assert.equal(status, 200);
    assertOpenRouterFrame(body);
  });

  test('proxy turn (stream:true): any other error -> the generic frame', async () => {
    const { body } = await postProxyTurn(throwingChatClient(INTERNAL), { message: 'hello', stream: true });
    assertGenericFrame(body);
  });

  test('proxy turn (JSON): an OpenRouter 401 -> 502 with the class body, not a bare 500', async () => {
    const { status, body: json } = await postProxyTurn(throwingChatClient(OPENROUTER_401), { message: 'hello' });
    const text = JSON.stringify(json);
    // A keepalive reply that already flushed answers 200 with `statusCode`; an unflushed one, the status itself.
    assert.equal(json.statusCode ?? status, 502, text);
    assert.equal(json.code, 'OPENROUTER_KEY_REJECTED');
    assert.match(json.error, /^OpenRouter rejected Harbour's API key/);
    assertNoUpstreamText(text);
  });

  test('proxy turn (JSON): any other error -> the generic 500', async () => {
    const { status, body: json } = await postProxyTurn(throwingChatClient(INTERNAL), { message: 'hello' });
    assert.equal(json.statusCode ?? status, 500);
    assert.equal(json.error, CHAT_FAILURE_MESSAGE);
    assert.ok(!JSON.stringify(json).includes('mongo socket'));
  });

  const TASK_PROVIDER = 'lin4615-task-chat-fake';
  registerProvider({
    name: TASK_PROVIDER,
    supports: () => true,
    ui: { displayName: 'Fake' },
    async fetchRecommendationContext(_scope, issueId) {
      return {
        issue: { id: issueId, identifier: 'LIN-500', title: 'A task', description: '', state: { type: 'started', name: 'In Progress' }, labels: [], url: 'https://x/LIN-500' },
        parent: null, siblings: [], project: null, children: [], comments: [], focusedChild: null,
      };
    },
  });

  function taskChatApp(chatClient) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.session = { features: { taskChat: true }, accountId: 'acct-1', openRouterApiKey: 'sk-test-paid-key' }; next(); });
    app.use(createTaskChatRoutes({
      workspaceFromUrl: (req, res, next) => { req.workspace = { id: 'ws-4615', urlKey: 'acme', provider: TASK_PROVIDER, accessToken: 'tok' }; next(); },
      dispatchQueueStore: {
        getGrantDeclaration: async () => ({ state: 'none' }),
        async listItems() { return []; },
        async listHistory() { return { items: [], total: 0 }; },
        async getItemStatus() { return null; },
      },
      agentStatusStore: { async listStatus() { return { items: [], total: 0 }; } },
      chatClient,
      workspaceOwnerCheck: async () => ({ status: 'owner' }),
    }));
    return app;
  }

  test('task chat: an OpenRouter 401 -> a key-rejected frame', async () => {
    const { text } = await http(taskChatApp(throwingChatClient(OPENROUTER_401)), 'POST', '/workspace/acme/api/task-chat/LIN-500', { question: 'why?' });
    assertOpenRouterFrame(text);
  });

  test('task chat: any other error -> the generic frame', async () => {
    const { text } = await http(taskChatApp(throwingChatClient(INTERNAL)), 'POST', '/workspace/acme/api/task-chat/LIN-500', { question: 'why?' });
    assertGenericFrame(text);
  });
});

// ─── 5. source scan ───────────────────────────────────────────────────────────

function sourceFiles(dir) {
  return readdirSync(join(ROOT, dir), { recursive: true })
    .filter(f => f.endsWith('.js'))
    .map(f => ({ path: `${dir}/${f}`, src: readFileSync(join(ROOT, dir, f), 'utf8') }));
}

describe('LIN-4615 5: no untyped OpenRouter failure, no message-first ladder', () => {
  const FILES = [...sourceFiles('lib'), ...sourceFiles('routes')];

  test('every `new Error(` naming OpenRouter in lib/ and routes/ is a listed untyped lane, not an upstream failure', () => {
    // The untyped lanes carry no upstream status: a missing key (LIN-1516's lane, not this
    // ticket's) and an empty reply. An upstream status or a timeout goes through the factory.
    const ALLOWED = [/OpenRouter API key is not configured/, /No response content from OpenRouter/];
    const offenders = [];
    for (const { path, src } of FILES) {
      if (path === 'lib/openrouter-error.js') continue;
      for (const m of src.matchAll(/new Error\(\s*([`'"])([^`'"]*OpenRouter[^`'"]*)\1/g)) {
        if (!ALLOWED.some(re => re.test(m[2]))) offenders.push(`${path}: ${m[2]}`);
      }
    }
    assert.deepEqual(offenders, [], 'build these with openRouterHttpError / openRouterTimeoutError (lib/openrouter-error.js)');
  });

  test('a ladder that tests a message for "OpenRouter" maps the typed error before its "not found" test', () => {
    const ladders = FILES.filter(({ src }) => /includes\(\s*['"]OpenRouter['"]\s*\)/.test(src));
    assert.deepEqual(ladders.map(f => f.path).sort(), ['routes/proxy.js', 'routes/workspace-api-steps.js'],
      'a new message-matching OpenRouter arm: map `openRouterFailureOf` first instead');
    for (const { path, src } of ladders) {
      // LIN-4639: `openRouterReplyOf` is `openRouterFailureOf` unpacked for a route; either counts.
      const typed = [src.indexOf('openRouterFailureOf('), src.indexOf('openRouterReplyOf(')].filter(i => i > 0).reduce((a, b) => Math.min(a, b), Infinity);
      const notFound = src.indexOf("includes('not found')");
      assert.ok(typed < notFound, `${path}: openRouterFailureOf / openRouterReplyOf must run before the "not found" arm`);
    }
  });
});

// ─── 6. docs ─────────────────────────────────────────────────────────────────

describe('LIN-4615 6: the docs agents read name the new shape', () => {
  test('/llms.txt and the proxy instructions carry OPENROUTER_KEY_REJECTED and the 502-vs-404 line', () => {
    const llms = readFileSync(join(ROOT, 'public/llms.txt'), 'utf8');
    const instructions = buildInstructions({ baseUrl: 'https://harbour.example', scope: 'readWrite' });
    for (const [name, text] of [['public/llms.txt', llms], ['proxy instructions', instructions]]) {
      assert.match(text, /OPENROUTER_KEY_REJECTED/, name);
      assert.match(text, /502 `OPENROUTER_\*` = Harbour's AI credential or model is broken, the ticket is fine; 404 `Issue not found` = the ticket/, name);
    }
  });
});
