// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Characterization tests for GET /workspace/:urlKey/api/prompt-traces
 * (LIN-2246 stage 2: moved from workspace-api.js into
 * workspace-api-prompts.js). No route-level coverage existed for this
 * endpoint before the move; this pins the three branches the handler has
 * always had — no store configured, a successful list, and a store error —
 * so a later change to workspace-api-prompts.js has something to break.
 *
 * LIN-4638: only the workspace owner can read traces. The gate runs before any
 * store read; a member, an ownerless workspace, a session with no account and
 * an absent or failing seam are each refused, and the store is never called.
 *
 * Run with: node --test tests/unit/prompt-traces-route.test.js
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import { createWorkspaceApiRoutes } from '../../routes/workspace-api.js';
import { EMPTY_PROVIDER_CONTEXT } from '../../lib/prompt-trace-store.js';

before(() => { process.env.NODE_ENV = 'test'; });

// LIN-4638: the route is owner-only. Every branch test below reads as the owner
// through a seam that answers 'owner' for OWNER; the gate tests at the end vary it.
const OWNER = 'acct-owner';
const MEMBER = 'acct-member';
const ownerSeam = async ({ workspaceId, accountId }) => {
  assert.equal(workspaceId, 'ws-test');
  return { status: accountId === OWNER ? 'owner' : 'not-owner' };
};

function buildApp({ promptTraceStore, accountId = OWNER, workspaceOwnerCheck = ownerSeam } = {}) {
  const app = express();
  app.use(express.json());
  app.use(createWorkspaceApiRoutes({
    workspaceFromUrl: (req, _res, next) => {
      req.workspace = { urlKey: 'test-workspace', id: 'ws-test', accessToken: 'test-token' };
      req.session = { features: {}, ...(accountId ? { accountId } : {}) };
      next();
    },
    workspaceOwnerCheck,
    freeTierStore: {},
    getOpenRouterSource: () => null,
    userPreferencesStore: {},
    workspacePreferencesStore: {},
    customPromptsStore: {},
    reportHistoryStore: {},
    dispatchQueueStore: {},
    agentStatusStore: {},
    promptTraceStore,
    proxyTokenStore: {},
  }));
  return app;
}

async function get(app, path) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    return await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}${path}`, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(raw) });
          } catch (e) {
            reject(e);
          }
        });
      }).on('error', reject);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('no promptTraceStore configured: 200 with an empty page, never 503', async () => {
  const app = buildApp({ promptTraceStore: null });
  const { status, body } = await get(app, '/workspace/test-workspace/api/prompt-traces');
  assert.equal(status, 200);
  assert.deepEqual(body, { items: [], total: 0, providerContext: EMPTY_PROVIDER_CONTEXT });
});

test('lists traces from the store, forwarding parsed limit/offset', async () => {
  const calls = [];
  const providerContextFixture = { ...EMPTY_PROVIDER_CONTEXT, traces: 3, untracedContext: 1, divergent: 1, expectedDisplayName: 'Linear' };
  const promptTraceStore = {
    listTraces: async (urlKey, opts) => {
      calls.push({ urlKey, opts });
      return { items: [{ id: 't1' }], total: 1 };
    },
    summarizeProviderContext: async () => providerContextFixture
  };
  const app = buildApp({ promptTraceStore });
  const { status, body } = await get(app, '/workspace/test-workspace/api/prompt-traces?limit=10&offset=5');
  assert.equal(status, 200);
  assert.deepEqual(body, { items: [{ id: 't1' }], total: 1, providerContext: providerContextFixture });
  assert.deepEqual(calls, [{ urlKey: 'test-workspace', opts: { limit: 10, offset: 5 } }]);
});

test('clamps limit to [1, 200] and offset to >= 0, defaulting to 50/0', async () => {
  const calls = [];
  const promptTraceStore = {
    listTraces: async (urlKey, opts) => { calls.push(opts); return { items: [], total: 0 }; },
    summarizeProviderContext: async () => EMPTY_PROVIDER_CONTEXT
  };
  const app = buildApp({ promptTraceStore });
  await get(app, '/workspace/test-workspace/api/prompt-traces?limit=9999&offset=-5');
  await get(app, '/workspace/test-workspace/api/prompt-traces');
  assert.deepEqual(calls, [
    { limit: 200, offset: 0 },
    { limit: 50, offset: 0 },
  ]);
});

test('a store error surfaces as 500 { error }, not a crash', async () => {
  // listTraces throws before summarizeProviderContext is ever reached (the
  // route awaits them sequentially), so this fake needs no
  // summarizeProviderContext stub — the assertion below stays byte-identical
  // to the pre-LIN-2357 body on purpose; do not "fix" it into symmetry with
  // the two tests above.
  const promptTraceStore = { listTraces: async () => { throw new Error('boom'); } };
  const app = buildApp({ promptTraceStore });
  const { status, body } = await get(app, '/workspace/test-workspace/api/prompt-traces');
  assert.equal(status, 500);
  assert.deepEqual(body, { error: 'Failed to list prompt traces' });
});

// ---------------------------------------------------------------------------
// LIN-4638: the owner gate. Each refusal asserts the store was never read.
// ---------------------------------------------------------------------------

function spyStore() {
  const calls = [];
  return {
    calls,
    listTraces: async (...a) => { calls.push(['listTraces', ...a]); return { items: [{ id: 't1', metaPrompt: 'ticket text' }], total: 1 }; },
    summarizeProviderContext: async (...a) => { calls.push(['summarizeProviderContext', ...a]); return EMPTY_PROVIDER_CONTEXT; }
  };
}

test('LIN-4638: the owner reads traces (200 with items)', async () => {
  const store = spyStore();
  const { status, body } = await get(buildApp({ promptTraceStore: store }), '/workspace/test-workspace/api/prompt-traces');
  assert.equal(status, 200);
  assert.deepEqual(body.items, [{ id: 't1', metaPrompt: 'ticket text' }]);
  assert.equal(store.calls[0][0], 'listTraces');
});

const REFUSALS = [
  ['a member', { accountId: MEMBER }, 403, 'TRACES_OWNER_ONLY'],
  ['an ownerless workspace', { workspaceOwnerCheck: async () => ({ status: 'no-owner' }) }, 409, 'WORKSPACE_OWNER_UNSET'],
  ['a session with no account', { accountId: null }, 503, 'GRANT_OWNERLESS'],
  ['a throwing seam', { workspaceOwnerCheck: async () => { throw new Error('store down'); } }, 503, 'OWNER_CHECK_UNAVAILABLE'],
  ['an unrecognised seam answer', { workspaceOwnerCheck: async () => ({ status: 'maybe' }) }, 503, 'OWNER_CHECK_UNAVAILABLE'],
  ['no seam wired (never skips the check)', { workspaceOwnerCheck: null }, 503, 'OWNER_CHECK_UNAVAILABLE']
];

for (const [who, opts, wantStatus, wantCode] of REFUSALS) {
  test(`LIN-4638: ${who} is refused ${wantStatus} ${wantCode} and the store is never read`, async () => {
    const store = spyStore();
    const { status, body } = await get(buildApp({ promptTraceStore: store, ...opts }), '/workspace/test-workspace/api/prompt-traces');
    assert.equal(status, wantStatus);
    assert.equal(body.code, wantCode);
    assert.equal(body.items, undefined, 'a refusal carries no trace content');
    assert.deepEqual(store.calls, []);
  });
}

test('LIN-4638: a member is refused even when no store is configured (the gate is first)', async () => {
  const { status, body } = await get(buildApp({ promptTraceStore: null, accountId: MEMBER }), '/workspace/test-workspace/api/prompt-traces');
  assert.equal(status, 403);
  assert.equal(body.code, 'TRACES_OWNER_ONLY');
  assert.equal(body.error, "Only this workspace's owner can read its prompt traces.");
});
