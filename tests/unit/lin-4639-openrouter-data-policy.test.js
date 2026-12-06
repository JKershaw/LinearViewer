// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4639 — every OpenRouter request asks providers not to keep or train on our data, and a
 * request no such provider can serve fails with a reason that says so.
 *
 * Harbour sends ticket text (descriptions, comments with their authors' names, children's
 * titles) to OpenRouter. Before this change the request body set no provider controls, so
 * OpenRouter could route it to a provider that logs or trains on prompts. Now every
 * chat-completions body is built by one function (`postChatCompletions`, lib/openrouter.js)
 * that writes `provider: { zdr: true, data_collection: 'deny' }` last, and a refusal caused by
 * that policy has its own class (`no-private-provider`, lib/openrouter-error.js) that every
 * AI route reports.
 *
 * Witnesses, in the plan's order:
 *   1. the body carries the policy on every path (recommend stream, recommend call, streamChat
 *      streaming and proxy branches, streamChatWithTools hop and final answer), other fields unchanged;
 *   2. a source scan: no fifth hand-built body can reach the chat-completions URL;
 *   3. the guard's purpose, tried: a policy refusal (as 404 and as 503) throws
 *      `no-private-provider` after exactly one request, never a retry without the policy; a
 *      plain 404 / 503 keeps its old class; no upstream body or key on the wire;
 *   4. the refusal reaches the person on each route that used to answer a generic failure
 *      (run and session summaries, the edition, the roadmap layers, orientation and chat, the
 *      observer pass), plus a scan that every caller of a call function maps the class.
 *   5. the docs agents read name the new class and the policy.
 */
process.env.NODE_ENV = 'test';

import { test, describe, beforeEach, afterEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MangoClient } from '@jkershaw/mangodb';
import {
  OPENROUTER_REASONS, openRouterHttpError, openRouterFailureOf, chatFailureFrameOf,
  isOpenRouterError, openRouterReasonOf, isDataPolicyRefusal, openRouterReplyOf, CHAT_FAILURE_MESSAGE,
} from '../../lib/openrouter-error.js';
import {
  OPENROUTER_DATA_POLICY, setFetchImpl, streamChat, streamChatWithTools,
  getRecommendation, getRecommendationStream, DEFAULT_MODEL,
} from '../../lib/openrouter.js';
import { seedPinnedCatalog } from './helpers/pinned-catalog.js';
import { createDashboardRoutes } from '../../routes/dashboard.js';
import { createShipBiscuitRoutes } from '../../routes/ship-biscuit.js';
import { createRoadmapRoutes } from '../../routes/workspace-api-roadmap.js';
import { registerProvider } from '../../lib/providers/registry.js';
import { runObserverPass, PASS_INSTANCE_PREFIX } from '../../lib/observer-pass.js';
import { ObserverStateStore } from '../../lib/observer-state-store.js';
import { InMemoryRunSummaryCacheStore } from '../../lib/run-summary-cache.js';
import { InMemorySessionSummaryCacheStore } from '../../lib/session-summary-cache.js';
import { withFreshDigests } from '../fixtures/with-fresh-digests.js';
import { appAround, request } from './lib/entrance-route-sweep.js';
import { routingFixture } from './helpers/routing-fakes.js';
import { guardNetwork } from '../fixtures/network-guard.js';
import { buildInstructions } from '../../lib/proxy-instructions.js';

seedPinnedCatalog();

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];

// OpenRouter's documented answer when no endpoint keeps to the request's data policy. The
// sentinel stands in for anything secret an upstream body might carry: neither may reach a reply.
const KEY_SENTINEL = 'sk-or-v1-SENTINEL-4639-do-not-echo';
const POLICY_REFUSAL_BODY = JSON.stringify({ error: {
  message: 'No endpoints found matching your data policy (Zero data retention). Configure: https://openrouter.ai/settings/privacy',
  code: 404, key: KEY_SENTINEL,
} });
const PLAIN_404_BODY = JSON.stringify({ error: { message: 'Model not found', code: 404 } });
const PLAIN_503_BODY = JSON.stringify({ error: { message: 'Service temporarily unavailable', code: 503 } });

function assertNoUpstreamText(text) {
  assert.ok(!text.includes(KEY_SENTINEL), `the key sentinel reached the wire: ${text}`);
  assert.ok(!text.includes('No endpoints found'), `the upstream body reached the wire: ${text}`);
  assert.ok(!text.includes('OpenRouter API error'), `err.message reached the wire: ${text}`);
}

function assertPolicy(body, where) {
  assert.deepEqual(body.provider, { zdr: true, data_collection: 'deny' }, `${where}: the data policy is on the body`);
}

const enc = new TextEncoder();
function sseResponse(text) {
  const blocks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 3 } })}\n\n`,
    'data: [DONE]\n\n',
  ];
  return { ok: true, status: 200, body: (async function* () { for (const b of blocks) yield enc.encode(b); })() };
}
function jsonResponse(payload) {
  return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
}
function refusal(status, body) {
  return { ok: false, status, text: async () => body, json: async () => JSON.parse(body) };
}

/** A transport that records each parsed body and answers with `answer(body, n)`. */
function recordingTransport(answer) {
  const bodies = [];
  const fn = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return answer(body, bodies.length);
  };
  return { fn, bodies };
}

// A started leaf: no code route settles it, so the routing call is made.
const ISSUE = {
  id: 'iss-4639', identifier: 'LIN-4639', title: 'A leaf task', description: 'Do the thing.',
  url: 'https://linear.app/test/issue/LIN-4639', state: { name: 'In Progress', type: 'started' },
  labels: [], createdAt: '2026-12-03T00:00:00.000Z',
};
const CONTEXT = { parent: null, siblings: [], project: { description: '' }, children: [], comments: [], focusedChild: null };
const ROUTING_REPLY = '## Reasoning\n→ **research**\nLook into it.\n**Next:** plan';

let savedProxy;
function clearProxy() {
  savedProxy = Object.fromEntries(PROXY_KEYS.map(k => [k, process.env[k]]));
  for (const k of PROXY_KEYS) delete process.env[k];
}
function restoreProxy() {
  for (const [k, v] of Object.entries(savedProxy)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

// ─── 1. the body carries the policy on every path ─────────────────────────────

describe('LIN-4639 1: every chat-completions body carries the data policy, other fields unchanged', () => {
  beforeEach(clearProxy);
  afterEach(() => { setFetchImpl(null); restoreProxy(); });

  test('the policy is zdr + deny, frozen', () => {
    assert.deepEqual({ ...OPENROUTER_DATA_POLICY }, { zdr: true, data_collection: 'deny' });
    assert.ok(Object.isFrozen(OPENROUTER_DATA_POLICY));
  });

  test('getRecommendationStream (the recommend stream)', async () => {
    const t = recordingTransport(() => sseResponse(ROUTING_REPLY));
    setFetchImpl(t.fn);
    await getRecommendationStream(ISSUE, CONTEXT, { apiKey: 'k', model: DEFAULT_MODEL }, () => {});
    assert.equal(t.bodies.length, 1);
    assertPolicy(t.bodies[0], 'recommend stream');
    assert.equal(t.bodies[0].stream, true);
    assert.deepEqual(t.bodies[0].usage, { include: true });
    assert.equal(typeof t.bodies[0].max_tokens, 'number');
    assert.equal(t.bodies[0].temperature, 0);
  });

  test('getRecommendation (the non-stream recommend call)', async () => {
    const t = recordingTransport(() => jsonResponse({ choices: [{ message: { content: ROUTING_REPLY }, finish_reason: 'stop' }] }));
    setFetchImpl(t.fn);
    await getRecommendation(ISSUE, CONTEXT, { apiKey: 'k', model: DEFAULT_MODEL });
    assert.equal(t.bodies.length, 1);
    assertPolicy(t.bodies[0], 'recommend call');
    assert.ok(!('stream' in t.bodies[0]));
    assert.deepEqual(t.bodies[0].usage, { include: true });
  });

  test('streamChat, streaming branch: reasoning and max_tokens pass through untouched', async () => {
    const t = recordingTransport(() => sseResponse('hi'));
    setFetchImpl(t.fn);
    await streamChat([{ role: 'user', content: 'x' }], { apiKey: 'k', model: DEFAULT_MODEL, maxTokens: 3000, reasoning: { max_tokens: 1234 } }, () => {});
    assert.equal(t.bodies.length, 1);
    assertPolicy(t.bodies[0], 'streamChat stream');
    assert.equal(t.bodies[0].stream, true);
    assert.equal(t.bodies[0].max_tokens, 3000);
    assert.deepEqual(t.bodies[0].reasoning, { max_tokens: 1234 });
    assert.deepEqual(t.bodies[0].usage, { include: true });
    assert.deepEqual(Object.keys(t.bodies[0]).at(-1), 'provider', 'the policy is written last, over anything else');
  });

  test('streamChat, proxy (non-streaming) branch', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    const t = recordingTransport(() => jsonResponse({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] }));
    setFetchImpl(t.fn);
    await streamChat([{ role: 'user', content: 'x' }], { apiKey: 'k', model: DEFAULT_MODEL, maxTokens: 3000 }, () => {});
    assert.equal(t.bodies.length, 1);
    assertPolicy(t.bodies[0], 'streamChat proxy');
    assert.ok(!('stream' in t.bodies[0]));
    // Sized by the call budget (LIN-4358: reasoning headroom on top of the prose cap), as before.
    assert.ok(t.bodies[0].max_tokens >= 3000);
    assert.deepEqual(t.bodies[0].usage, { include: true });
  });

  test('streamChatWithTools: the tool hop and the final answer', async () => {
    const t = recordingTransport((body, n) => {
      if (body.stream === true) return sseResponse('answer');
      if (n === 1) {
        return jsonResponse({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'get_issue', arguments: '{"id":"LIN-1"}' } },
        ] }, finish_reason: 'tool_calls' }] });
      }
      return jsonResponse({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [] }, finish_reason: 'stop' }] });
    });
    setFetchImpl(t.fn);
    await streamChatWithTools(
      [{ role: 'user', content: 'tell me about LIN-1' }],
      { apiKey: 'k', model: DEFAULT_MODEL, tools: [{ type: 'function', function: { name: 'get_issue' } }], executeTool: async () => 'DATA' },
      () => {}
    );
    const hops = t.bodies.filter(b => b.stream !== true);
    const finals = t.bodies.filter(b => b.stream === true);
    assert.ok(hops.length >= 1 && finals.length === 1, JSON.stringify(t.bodies.map(b => b.stream)));
    for (const b of hops) {
      assertPolicy(b, 'tool hop');
      assert.ok(Array.isArray(b.tools));
      assert.deepEqual(b.usage, { include: true });
    }
    assertPolicy(finals[0], 'final answer');
  });
});

// ─── 2. one way out ──────────────────────────────────────────────────────────

describe('LIN-4639 2: no chat-completions body is built outside postChatCompletions', () => {
  const src = readFileSync(join(ROOT, 'lib/openrouter.js'), 'utf8');

  test('OPENROUTER_API_URL is posted to in exactly one place, postChatCompletions, which writes provider last', () => {
    const uses = [...src.matchAll(/OPENROUTER_API_URL/g)].map(m => m.index);
    // The comment that names the env var, the declaration, and the one post.
    const posts = [...src.matchAll(/\(\s*OPENROUTER_API_URL\b/g)];
    assert.equal(posts.length, 1, 'a fifth hand-built body: post through postChatCompletions instead');
    const fnStart = src.indexOf('function postChatCompletions(');
    const fnEnd = src.indexOf('\n}\n', fnStart);
    assert.ok(posts[0].index > fnStart && posts[0].index < fnEnd, 'the one post is inside postChatCompletions');
    assert.match(src.slice(fnStart, fnEnd), /JSON\.stringify\(\{ \.\.\.fields, provider: \{ \.\.\.OPENROUTER_DATA_POLICY \} \}\)/);
    assert.ok(uses.length <= 4, `unexpected OPENROUTER_API_URL uses: ${uses.length}`);
  });

  test('the four call sites post through it', () => {
    assert.equal([...src.matchAll(/await postChatCompletions\(/g)].length, 4);
  });

  test('nothing else in lib/ or routes/ names the chat-completions endpoint', () => {
    const offenders = [];
    for (const dir of ['lib', 'routes']) {
      for (const f of readdirSync(join(ROOT, dir), { recursive: true })) {
        if (!f.endsWith('.js')) continue;
        const path = `${dir}/${f}`;
        if (path === 'lib/openrouter.js') continue;
        if (/chat\/completions/.test(readFileSync(join(ROOT, path), 'utf8'))) offenders.push(path);
      }
    }
    assert.deepEqual(offenders, []);
  });
});

// ─── 3. the guard's purpose, tried ───────────────────────────────────────────

describe('LIN-4639 3: a refusal under the policy reads as one, and nothing falls back', () => {
  beforeEach(clearProxy);
  afterEach(() => { setFetchImpl(null); restoreProxy(); });

  test('the class row: 502, not retryable, its own code', () => {
    assert.deepEqual({ ...OPENROUTER_REASONS['no-private-provider'] }, { code: 'OPENROUTER_NO_PRIVATE_PROVIDER', http: 502, retryable: false });
  });

  for (const status of [404, 503]) {
    test(`a policy refusal answered as ${status}: one request, with the policy, then no-private-provider`, async () => {
      const t = recordingTransport(() => refusal(status, POLICY_REFUSAL_BODY));
      setFetchImpl(t.fn);
      const guard = guardNetwork();
      try {
        await assert.rejects(streamChat([{ role: 'user', content: 'x' }], { apiKey: 'k', model: 'anthropic/claude-fable-5' }), (err) => {
          assert.ok(isOpenRouterError(err), `${err?.name}: ${err?.message}`);
          assert.equal(err.reason, 'no-private-provider');
          assert.equal(err.code, 'OPENROUTER_NO_PRIVATE_PROVIDER');
          assert.equal(err.upstreamStatus, status);
          const failure = openRouterFailureOf(err);
          assert.equal(failure.status, 502);
          assert.equal(failure.body.retryable, false);
          assert.match(failure.body.error, /OpenRouter had no provider for the requested model that does not train on or routinely keep prompts/);
          assert.match(failure.body.error, /choose another model/);
          assertNoUpstreamText(JSON.stringify(failure.body));
          return true;
        });
      } finally {
        guard.restore();
      }
      assert.equal(t.bodies.length, 1, 'no second request, so never a try without the policy');
      assertPolicy(t.bodies[0], 'the refused request');
    });
  }

  test('a plain 404 "model not found" stays model-unavailable; a plain 503 stays upstream-error', () => {
    assert.equal(openRouterHttpError(404, PLAIN_404_BODY).reason, 'model-unavailable');
    assert.equal(openRouterHttpError(404, 'No endpoints found for anthropic/claude-x.').reason, 'model-unavailable');
    assert.equal(openRouterHttpError(503, PLAIN_503_BODY).reason, 'upstream-error');
    assert.equal(openRouterHttpError(503).reason, 'upstream-error');
  });

  test('the body is read only for 404 and 503: a policy phrase on any other status keeps its status class', () => {
    assert.equal(openRouterReasonOf(500, POLICY_REFUSAL_BODY), 'upstream-error');
    assert.equal(openRouterReasonOf(400, POLICY_REFUSAL_BODY), 'request-rejected');
    assert.equal(openRouterReasonOf(401, POLICY_REFUSAL_BODY), 'key-rejected');
  });

  test('the sniff needs "no endpoints/providers" and a data-policy phrase', () => {
    for (const yes of [
      'No endpoints found matching your data policy',
      '{"error":{"message":"No endpoints available matching your guardrail restrictions and data policy"}}',
      'No allowed providers are available that support ZDR',
      'no endpoints found that satisfy zero data retention',
      'No endpoints found matching your data collection setting',
    ]) assert.ok(isDataPolicyRefusal(yes), yes);
    for (const no of [
      'Model not found', 'No endpoints found for openai/gpt-x', 'data policy', 'Service unavailable', '', undefined, null, 42,
    ]) assert.ok(!isDataPolicyRefusal(no), String(no));
  });

  test('openRouterReplyOf: [status, sentence, facts] for an OpenRouter failure, null for anything else', () => {
    const [status, sentence, facts] = openRouterReplyOf(openRouterHttpError(404, POLICY_REFUSAL_BODY));
    assert.equal(status, 502);
    assert.match(sentence, /^OpenRouter had no provider/);
    assert.deepEqual(facts, { code: 'OPENROUTER_NO_PRIVATE_PROVIDER', provider: 'openrouter', reason: 'no-private-provider', upstreamStatus: 404, retryable: false });
    assert.equal(openRouterReplyOf(new Error('boom')), null);
    assertNoUpstreamText(JSON.stringify([status, sentence, facts]));
  });

  test('no route unpacks the OpenRouter reply body by hand: openRouterReplyOf is its one owner', () => {
    const copies = [];
    for (const dir of ['lib', 'routes']) {
      for (const f of readdirSync(join(ROOT, dir), { recursive: true })) {
        if (!f.endsWith('.js')) continue;
        const path = `${dir}/${f}`;
        if (path === 'lib/openrouter-error.js') continue;
        if (/\{\s*error:\s*sentence\s*,\s*\.\.\.facts\s*\}/.test(readFileSync(join(ROOT, path), 'utf8'))) copies.push(path);
      }
    }
    assert.deepEqual(copies, [], 'use openRouterReplyOf (lib/openrouter-error.js)');
  });

  test('chatFailureFrameOf keeps a route\'s own fallback for a non-OpenRouter error', () => {
    assert.deepEqual(chatFailureFrameOf(new Error('boom')), { message: CHAT_FAILURE_MESSAGE });
    assert.deepEqual(chatFailureFrameOf(new Error('boom'), 'Failed to generate response'), { message: 'Failed to generate response' });
    const frame = chatFailureFrameOf(openRouterHttpError(404, POLICY_REFUSAL_BODY), 'ignored');
    assert.equal(frame.code, 'OPENROUTER_NO_PRIVATE_PROVIDER');
  });
});

// ─── 4. reaching the person ──────────────────────────────────────────────────

const NOW_ISO = new Date().toISOString();
const policyRefusalTransport = () => recordingTransport(() => refusal(404, POLICY_REFUSAL_BODY));

describe('LIN-4639 4a: run and session summaries answer the class, not "Could not generate the run summary"', () => {
  const ENV_KEYS = ['NODE_ENV', 'HARBOUR_DISABLE_AI_MOCK', 'OPENROUTER_API_KEY', 'OPENROUTER_FREE_TIER_KEY'];
  let prev;
  beforeEach(() => {
    prev = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
    process.env.NODE_ENV = 'test';
    process.env.HARBOUR_DISABLE_AI_MOCK = '1';
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_FREE_TIER_KEY;
    clearProxy();
  });
  afterEach(() => {
    setFetchImpl(null);
    restoreProxy();
    for (const k of ENV_KEYS) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  });

  function summaryApp() {
    const done = { message: '[done] all done', timestamp: NOW_ISO };
    const history = [
      { id: 'run-1', issueIdentifier: 'LIN-2', issueTitle: 'Title', promptName: 'implementation', prompt: 'p', dispatchedAt: NOW_ISO, resolvedAt: NOW_ISO, status: 'taken', feedback: [{ message: 'pr opened' }, done] },
      { id: 'sess-1', kind: 'autopilot', issueIdentifier: 'LIN-3', issueTitle: 'Title', promptName: 'autopilot', prompt: 'p', dispatchedAt: NOW_ISO, resolvedAt: NOW_ISO, status: 'taken', feedback: [done] },
      { id: 'sess-1-w', sessionId: 'sess-1', issueIdentifier: 'LIN-4', issueTitle: 'Title', promptName: 'implementation', prompt: 'p', dispatchedAt: NOW_ISO, resolvedAt: NOW_ISO, status: 'taken', feedback: [{ message: 'pr opened' }, done] },
    ];
    const agentStatus = [['run-1', 'LIN-2'], ['sess-1', 'LIN-3'], ['sess-1-w', 'LIN-4']].map(([id, ident]) => ({ id: `as-${id}`, dispatchId: id, taskIdentifier: ident, action: 'implementation', status: 'completed', summary: 'all done', timestamp: NOW_ISO }));
    return appAround(createDashboardRoutes({
      workspaceFromUrl: (req, _res, next) => {
        req.session = { openRouterApiKey: 'sk-or-session' };
        req.workspace = { urlKey: 'ws-a', id: 'ws-a-id', provider: 'linear' };
        next();
      },
      dispatchQueueStore: { async listItems() { return []; }, async listHistory() { return { items: withFreshDigests(history) }; } },
      agentStatusStore: { async listStatus() { return { items: agentStatus }; } },
      runSummaryCacheStore: new InMemoryRunSummaryCacheStore(),
      sessionSummaryCacheStore: new InMemorySessionSummaryCacheStore(),
      freeTierStore: { async tryUse() { return { allowed: true }; } },
      getWorkspaceAccessToken: async () => 'workspace-token',
      fetchIssueContext: async () => ({}),
      fetchWorkspaceIssues: async () => [],
      getOpenRouterSource: () => 'session',
      getDeployInfo: () => ({}),
    }));
  }

  for (const url of ['/workspace/ws-a/api/dashboard/run-summary/run-1', '/workspace/ws-a/api/dashboard/session-summary/sess-1']) {
    test(`POST ${url.split('/').slice(-2, -1)[0]}: 502 OPENROUTER_NO_PRIVATE_PROVIDER`, async () => {
      const t = policyRefusalTransport();
      setFetchImpl(t.fn);
      const res = await request(summaryApp(), 'POST', url);
      assert.equal(res.status, 502, res.text);
      assert.equal(res.body.code, 'OPENROUTER_NO_PRIVATE_PROVIDER');
      assert.equal(res.body.reason, 'no-private-provider');
      assert.match(res.body.error, /^OpenRouter had no provider/);
      assertNoUpstreamText(res.text);
      assert.equal(t.bodies.length, 1);
      assertPolicy(t.bodies[0], 'summary');
    });
  }
});

describe('LIN-4639 4b: the edition answers the class, not "Failed to generate the edition"', () => {
  beforeEach(clearProxy);
  afterEach(() => { setFetchImpl(null); restoreProxy(); });

  function makeRes() {
    return {
      statusCode: 200, headers: {}, jsonBody: null, writes: [], writableEnded: false, destroyed: false,
      status(code) { this.statusCode = code; return this; },
      setHeader(k, v) { this.headers[k] = v; return this; },
      set(obj) { Object.assign(this.headers, obj); return this; },
      flushHeaders() { return this; },
      write(chunk) { this.writes.push(chunk); return true; },
      json(b) { this.jsonBody = b; return this; },
      end(b) { this.endedWith = b; this.writableEnded = true; return this; },
    };
  }

  test('a policy refusal on the editor call: 502 with the class, nothing saved', async () => {
    const t = policyRefusalTransport();
    setFetchImpl(t.fn);
    const saved = [];
    const at = new Date(Date.now() - 86400000).toISOString();
    const router = createShipBiscuitRoutes({
      workspaceFromUrl: (_req, _res, next) => next(),
      freeTierStore: { async tryUse() { return { allowed: true }; } },
      workspacePreferencesStore: null,
      getOpenRouterSource: () => 'oauth',
      getDeployInfo: () => ({}),
      observationSessionsStore: { async findByWorkspace() { return { runs: [] }; } },
      agentStatusStore: { async listStatus() { return { items: [] }; } },
      llmCallLogStore: { async listInHorizon() { return []; } },
      closeOutEventsStore: { async listMergedSince() { return [{ prUrl: 'https://github.com/acme/app/pull/7', issueIdentifier: 'LIN-7', mergedAt: at }]; } },
      fetchWorkspaceIssues: async () => [{ identifier: 'LIN-7', title: 'Seal the hatch', state: { type: 'completed' }, completedAt: at }],
      reportHistoryStore: { async getLatest() { return null; } },
      shipBiscuitHistoryStore: { async save(_k, e) { saved.push(e); return e; } },
    });
    const layer = router.stack.find(l => l.route?.path === '/workspace/:urlKey/api/ship-biscuit/generate');
    const handler = layer.route.stack.at(-1).handle;
    const res = makeRes();
    // A non-local provider and no test token, so the real editor call is made.
    await handler({ workspace: { urlKey: 'ws-a', name: 'Alpha', provider: 'linear' }, session: { features: { shipBiscuit: true }, openRouterApiKey: 'sk-or-session' }, body: {} }, res);
    assert.equal(t.bodies.length, 1, 'the editor call was made');
    assertPolicy(t.bodies[0], 'edition');
    assert.equal(res.statusCode, 502);
    assert.equal(res.jsonBody.code, 'OPENROUTER_NO_PRIVATE_PROVIDER');
    assert.match(res.jsonBody.error, /^OpenRouter had no provider/);
    assertNoUpstreamText(JSON.stringify(res.jsonBody));
    assert.deepEqual(saved, []);
  });
});

describe('LIN-4639 4c: the roadmap layers, orientation and chat report the class', () => {
  const URL_KEY = 'acme';
  const PROVIDER_NAME = 'lin-4639-roadmap-fake-provider';
  let fx;
  beforeEach(() => {
    clearProxy();
    fx = routingFixture();
    registerProvider({ name: PROVIDER_NAME, fetchTeams: async () => [], fetchProjects: async () => ({ projects: [], issues: [] }) });
  });
  afterEach(() => { setFetchImpl(null); restoreProxy(); });

  async function post(path, body) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.session = { features: { roadmap: true }, openRouterApiKey: 'sk-or-paid' };
      req.workspace = { urlKey: URL_KEY, provider: PROVIDER_NAME };
      next();
    });
    app.use(createRoadmapRoutes({
      workspaceFromUrl: (_req, _res, next) => next(),
      freeTierStore: { tryUse: async () => ({ allowed: true }) },
      userPreferencesStore: {},
      workspacePreferencesStore: fx.preferencesStore,
      reportHistoryStore: {},
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/workspace/${URL_KEY}/api/roadmap/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return await res.text();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
  const framesOf = (text) => text.split('\n\n').filter(Boolean).map((block) => {
    const event = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    return { event, data: data ? JSON.parse(data) : null };
  });

  test('generate: the technical layer-error and the orientation notice name the class', async () => {
    const t = policyRefusalTransport();
    setFetchImpl(t.fn);
    const text = await post('generate', { northStar: 'Ship the thing' });
    const frames = framesOf(text);
    const layerError = frames.find(f => f.event === 'layer-error');
    assert.ok(layerError, text);
    assert.equal(layerError.data.layer, 'technical');
    assert.equal(layerError.data.code, 'OPENROUTER_NO_PRIVATE_PROVIDER');
    assert.match(layerError.data.message, /^OpenRouter had no provider/);
    const orientation = frames.find(f => f.event === 'orientation');
    assert.ok(orientation, text);
    assert.equal(orientation.data.code, 'OPENROUTER_NO_PRIVATE_PROVIDER');
    assert.match(orientation.data.notice, /^Orientation bearings could not be generated: OpenRouter had no provider/);
    assertNoUpstreamText(text);
    assert.ok(t.bodies.length >= 2);
    for (const b of t.bodies) assertPolicy(b, 'roadmap');
  });

  test('chat: the error frame names the class; any other error keeps "Failed to generate response"', async () => {
    const t = policyRefusalTransport();
    setFetchImpl(t.fn);
    const text = await post('chat', { question: 'Where are we?', roadmapModel: { recent: [], current: [], upcoming: [] }, history: [] });
    const error = framesOf(text).find(f => f.event === 'error');
    assert.ok(error, text);
    assert.equal(error.data.code, 'OPENROUTER_NO_PRIVATE_PROVIDER');
    assert.match(error.data.message, /^OpenRouter had no provider/);
    assertNoUpstreamText(text);

    setFetchImpl(async () => { throw new Error('socket hang up'); });
    const other = framesOf(await post('chat', { question: 'Where are we?', roadmapModel: { recent: [], current: [], upcoming: [] }, history: [] }))
      .find(f => f.event === 'error');
    assert.deepEqual(other.data, { message: 'Failed to generate response' });
  });
});

describe('LIN-4639 4d: the observer pass records the class as a degraded tick, not a bare throw', () => {
  let dbDir; let client;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin-4639-observer-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  const census = {
    v: 1,
    lanes: { working: 2, silent: 0, blocked: 1, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
    attention: [{ loopId: 'loop-1', issue: 'LIN-100', lane: 'blocked', stage: 'implement', since: new Date().toISOString() }],
    truncated: false,
  };
  async function tick(streamChatWithToolsFake) {
    const observerStateStore = new ObserverStateStore({ collection: client.db(`op_${randomUUID().slice(0, 8)}`).collection('observer-state') });
    const urlKey = `ws-${randomUUID()}`;
    await observerStateStore.ensureSeeded(`sweep:v1:${urlKey}`, census);
    const run = runObserverPass(urlKey, {
      observerStateStore,
      workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
      streamChatWithTools: streamChatWithToolsFake,
      getPaidEnvKey: async () => 'fake-key',
      now: Date.now(),
      logger: { error() {}, warn() {}, log() {} },
    });
    return { run, read: () => observerStateStore.readCurrent(`${PASS_INSTANCE_PREFIX}${urlKey}`) };
  }

  test('a policy refusal: the report says so by its class and the next tick will retry', async () => {
    const { run, read } = await tick(async () => { throw openRouterHttpError(404, POLICY_REFUSAL_BODY); });
    const result = await run;
    assert.equal(result.quiet, false);
    const doc = await read();
    assert.deepEqual(doc.state.report.degraded, { reason: 'llm-refused', code: 'OPENROUTER_NO_PRIVATE_PROVIDER', openRouterReason: 'no-private-provider' });
    assert.match(doc.state.report.narrative, /^The observer pass could not reach a model this cycle: OpenRouter had no provider/);
    assertNoUpstreamText(JSON.stringify(doc.state));
  });

  test('any other error still throws out of the tick, as before', async () => {
    const { run } = await tick(async () => { throw new Error('tool executor exploded'); });
    await assert.rejects(run, /tool executor exploded/);
  });
});

describe('LIN-4639 4e: every caller of an OpenRouter call function maps the class, or says why it need not', () => {
  const CALLS = ['streamChat', 'streamChatWithTools', 'getRecommendation', 'getRecommendationStream'];
  const MAPPER = /\b(openRouterFailureOf|openRouterReplyOf|chatFailureFrameOf|failureOf)\(/;
  // A caller that throws to someone else, or whose failure reaches no person. Each names where
  // the class is mapped instead, and that file is checked to map it.
  const NO_MAPPER_NEEDED = {
    'lib/run-summary.js': { mappedIn: 'routes/dashboard-summaries.js', why: 'throws to the run-summary route' },
    'lib/session-summary.js': { mappedIn: 'routes/dashboard-summaries.js', why: 'throws to the session-summary route; the precompute is background and logs' },
    'lib/run-paragraph.js': { mappedIn: null, why: 'background precompute (lib/run-paragraph-hook.js) that logs and keeps the read-model write; no person waits on it' },
    'lib/feedback-title.js': { mappedIn: null, why: 'best effort: routes/workspace-api-feedback.js falls back to a plain title and files the feedback anyway' },
  };

  function callers() {
    const out = [];
    for (const dir of ['lib', 'routes']) {
      for (const f of readdirSync(join(ROOT, dir), { recursive: true })) {
        if (!f.endsWith('.js')) continue;
        const path = `${dir}/${f}`;
        const src = readFileSync(join(ROOT, path), 'utf8');
        for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"][./]*(?:lib\/)?openrouter\.js['"]/g)) {
          const names = m[1].split(',').map(s => s.trim().split(/\s+as\s+/)[0]);
          if (names.some(n => CALLS.includes(n))) { out.push({ path, src }); break; }
        }
      }
    }
    return out;
  }

  test('the scan finds the known callers (it is not vacuous)', () => {
    const paths = callers().map(c => c.path);
    for (const p of ['routes/dashboard-summaries.js', 'routes/ship-biscuit.js', 'routes/workspace-api-roadmap.js', 'routes/workspace-api.js', 'lib/feedback-title.js']) {
      // dashboard-summaries reaches the call through lib/run-summary.js, so it is checked via NO_MAPPER_NEEDED.
      if (p === 'routes/dashboard-summaries.js') continue;
      assert.ok(paths.includes(p), `${p} missing from ${paths.join(', ')}`);
    }
  });

  test('every caller maps the class, or is listed with where it is mapped instead', () => {
    const offenders = [];
    for (const { path, src } of callers()) {
      if (MAPPER.test(src)) continue;
      const listed = NO_MAPPER_NEEDED[path];
      if (!listed) { offenders.push(path); continue; }
      if (listed.mappedIn) {
        assert.match(readFileSync(join(ROOT, listed.mappedIn), 'utf8'), MAPPER, `${listed.mappedIn} must map the class for ${path}`);
      }
    }
    assert.deepEqual(offenders, [], 'a new caller: map a caught OpenRouterError with openRouterFailureOf / chatFailureFrameOf (lib/openrouter-error.js)');
  });

  test('the observer pass (an injected seam, so not found by import) maps the class', () => {
    assert.match(readFileSync(join(ROOT, 'lib/observer-pass.js'), 'utf8'), /\bopenRouterFailureOf\(/);
  });
});

// ─── 5. docs ─────────────────────────────────────────────────────────────────

describe('LIN-4639 5: the docs agents read name the new class and the policy', () => {
  test('/llms.txt and the proxy instructions carry OPENROUTER_NO_PRIVATE_PROVIDER and the data policy', () => {
    const llms = readFileSync(join(ROOT, 'public/llms.txt'), 'utf8');
    const instructions = buildInstructions({ baseUrl: 'https://harbour.example', scope: 'readWrite' });
    for (const [name, text] of [['public/llms.txt', llms], ['proxy instructions', instructions]]) {
      assert.match(text, /OPENROUTER_NO_PRIVATE_PROVIDER/, name);
      assert.match(text, /zdr: true/, name);
    }
  });
});
