/**
 * LIN-4627 (R4 of LIN-4617): the old wire names are retired. Every input that R1 (LIN-4624) let take an old name for the
 * compatibility window now refuses it 422 `RETIRED_WIRE_NAME`, naming the replacement (lib/retired-wire-names.js, the
 * LIN-4541 pattern), and writes nothing; the new name works as it did. This file began as R1's window witnesses
 * (both names give the same row); each old-name case is now its refusal, and the new-name cases stay as they were:
 *
 *   - an autopilot worker dispatched with `reportsTo` gets its reports-to edge and wakes its supervisor, and a
 *     child-autopilot kickoff with `reportsTo` and `subscription: everything` does the same;
 *   - `reportsTo` naming a stopped run is refused RUN_STOPPED;
 *   - `reportsTo` under a budgeted run counts toward `maxTasks`, and the 51st task gets BUDGET_EXHAUSTED;
 *   - a records write with `"pass"` is filed under the right writer.
 *
 * Answers carry only the new names (R1's "both names until R4" is over).
 *
 * The proxy lanes run on a real DispatchQueueStore (mock collections), so the edge, the wake, the stop check and the
 * budget are the store's and the factory's own, not stubs.
 */
process.env.NODE_ENV = 'test';

import { test, describe, beforeEach, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installHermeticLinearTransport } from '../fixtures/hermetic-linear.js';
installHermeticLinearTransport();
import express from 'express';
import { createProxyRoutes } from '../../routes/proxy.js';
import { createDispatchRoutes } from '../../routes/dispatch.js';
import { createFlightCompanionRoutes } from '../../routes/flight-companion.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { DispatchTokenStore } from '../../lib/dispatch-tokens.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { dispatchMintOptions } from '../../lib/stage-writes.js';
import { RETIRED_WIRE_NAME } from '../../lib/retired-wire-names.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { createRecordsRouteHarness } from '../helpers/records-route-harness.js';
import { READ_WRITE } from '../../lib/proxy-scopes.js';
import { withStepViewByRule } from '../fixtures/step-view-stub.js';
import { BASE_DEPS } from './lib/proxy-fake-deps.js';

const URL_KEY = 'acme';

/** A 422 RETIRED_WIRE_NAME that names the retired name and its replacement. */
function assertRetired(res, oldName, newName) {
  assert.equal(res.status, 422, JSON.stringify(res.body));
  assert.equal(res.body.code, RETIRED_WIRE_NAME);
  assert.equal(res.body.retired, oldName);
  assert.equal(res.body.use, newName);
  assert.match(res.body.error, new RegExp(`"${oldName}".*"${newName}"`), 'the text names the old name and its replacement');
}

const makeStore = () => new DispatchQueueStore({ collection: createMockCollection(), historyCollection: createMockCollection() });
const allRows = (store) => [...store.collection._docs, ...store.historyCollection._docs];
const rowOf = async (store, id) => (await store.collection.findOne({ _id: id })) ?? (await store.historyCollection.findOne({ _id: id }));

/** One server for many calls (the budget witness makes 51). */
async function serve(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, headers = {}) => {
    const opts = { method, headers: { Authorization: 'Bearer anything', ...headers } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`${base}${path}`, opts);
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  };
  try { return await fn(call); } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

/** Keys that differ between any two writes (ids, clocks, and the prompt and its proxy block, which name the row id). */
const VOLATILE = new Set(['_id', 'id', 'dispatchedAt', 'expiresAt', 'consumerLastSeenAt', 'prompt', 'createdAt', 'updatedAt', 'budgetPosition']);
/**
 * A row or answer with its volatile keys dropped at every depth, and each id named in `ids` replaced by its placeholder,
 * so two writes into two stores compare by shape and by which row each id points at.
 */
function stable(obj, ids = {}) {
  const byValue = new Map(Object.entries(ids).map(([name, id]) => [id, `<${name}>`]));
  const walk = (v) => {
    if (typeof v === 'string') return byValue.get(v) ?? v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !VOLATILE.has(k)).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(obj ?? {});
}

function proxyApp(store) {
  return (() => {
    const app = express();
    app.use(express.json());
    app.use(createProxyRoutes({
      ...BASE_DEPS(),
      proxyTokenStore: {
        ...BASE_DEPS().proxyTokenStore,
        validateToken: async () => ({ tokenId: 't1', urlKey: URL_KEY, label: 'runner', scope: 'readWrite', createdBy: 'u1', grants: ['take', 'dispatch'], workspaceId: 'ws-acme' }),
        mintGrantBootstrap: async () => ({ token: 'bootstrap-xyz', kind: 'bootstrap', scope: 'readWrite' }),
        createToken: async () => ({ token: 'bootstrap-xyz', kind: 'bootstrap', scope: 'readWrite' })
      },
      // No provider: the test-mode token reads its own fixture issues (TEST-1), as the recommend-and-dispatch tests do.
      provider: undefined,
      dispatchQueueStore: store,
      workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) }
    }));
    return app;
  })();
}

const KICKOFF = '/api/proxy/autopilot/kickoff';
const DISPATCH = '/api/proxy/dispatch';
const RECOMMEND = '/api/proxy/recommend-and-dispatch';
const worker = (issueIdentifier = 'LIN-1', extra = {}) => ({ prompt: 'work on it', promptName: 'implementation', issueIdentifier, target: 'cli', ...extra });

// ─── POST /api/proxy/dispatch, POST /api/proxy/recommend-and-dispatch: `sessionId` is retired for `reportsTo` ────────

for (const [label, path, bodyOf] of [
  ['POST /api/proxy/dispatch', DISPATCH, (edge) => worker('LIN-1', edge)],
  ['POST /api/proxy/recommend-and-dispatch', RECOMMEND, (edge) => ({ issueIdentifier: 'TEST-1', kind: 'implementation', target: 'cli', ...edge })]
]) {
  describe(`LIN-4627: ${label} refuses \`sessionId\` and takes \`reportsTo\``, () => {
    test('`sessionId` is refused 422 naming `reportsTo`, and nothing is written', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
        assert.equal(sup.status, 201, JSON.stringify(sup.body));
        const before = allRows(store).length;
        assertRetired(await call('POST', path, bodyOf({ sessionId: sup.body.id })), 'sessionId', 'reportsTo');
        assertRetired(await call('POST', path, bodyOf({ sessionId: sup.body.id, reportsTo: sup.body.id })), 'sessionId', 'reportsTo');
        assert.equal(allRows(store).length, before, 'nothing written');
      });
    });

    test('`reportsTo` stores the edge to the supervisor; the answer names it under the new name only', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
        const res = await call('POST', path, bodyOf({ reportsTo: sup.body.id }));
        assert.equal(res.status, 201, JSON.stringify(res.body));
        const row = await rowOf(store, res.body.id);
        assert.equal(row.reportsTo, sup.body.id, 'the stored reports-to edge is the supervisor');
        assert.equal(res.body.reportsTo, sup.body.id, 'the answer names the edge');
        assert.ok(!('sessionId' in res.body), 'the answer no longer carries the old name');
      });
    });

    test('neither name: a row with no reports-to edge, as today', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const res = await call('POST', path, bodyOf({}));
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal((await rowOf(store, res.body.id)).reportsTo, null);
        assert.equal(res.body.reportsTo, null);
      });
    });

    test('a bad `reportsTo` is refused with the error it always had', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const res = await call('POST', path, bodyOf({ reportsTo: '__meta__' }));
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.match(res.body.error, /must not be a reserved value/);
      });
    });
  });
}

describe('LIN-4627: an autopilot worker dispatched with `reportsTo` keeps its reports-to edge and wakes its supervisor', () => {
  test('a worker sent with "reportsTo": its [done] wakes the supervisor', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
      await store.takeItem(sup.body.id, URL_KEY, 'runner');
      const w = await call('POST', DISPATCH, worker('LIN-1', { reportsTo: sup.body.id }));
      assert.equal(w.status, 201, JSON.stringify(w.body));
      await store.takeItem(w.body.id, URL_KEY, 'runner');
      await store.addFeedback(w.body.id, URL_KEY, { message: '[done] shipped' }, 'runner');
      const wakes = await store.collection.find({ urlKey: URL_KEY, kind: 'wake' }).toArray();
      assert.equal(wakes.length, 1, 'the supervisor is woken once');
      assert.equal(wakes[0].followUpTo, sup.body.id, 'the wake resumes the supervisor');
    });
  });

  test('a worker with no edge wakes nobody', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
      await store.takeItem(sup.body.id, URL_KEY, 'runner');
      const w = await call('POST', DISPATCH, worker('LIN-1', { someOtherKey: sup.body.id }));
      await store.takeItem(w.body.id, URL_KEY, 'runner');
      await store.addFeedback(w.body.id, URL_KEY, { message: '[done] shipped' }, 'runner');
      assert.equal((await store.collection.find({ urlKey: URL_KEY, kind: 'wake' }).toArray()).length, 0);
    });
  });
});

describe('LIN-4627: POST /api/proxy/autopilot/kickoff refuses `sessionId` and takes `reportsTo`', () => {
  test('a child kickoff sent with "reportsTo": stored edge, everything subscription, and its [pending] wakes the coordinator', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const coord = await call('POST', KICKOFF, { goal: 'coordinate the epic', target: 'cli' });
      await store.takeItem(coord.body.id, URL_KEY, 'runner');
      const child = await call('POST', KICKOFF, { goal: 'ship LIN-7', target: 'cli', reportsTo: coord.body.id, subscription: 'everything' });
      assert.equal(child.status, 201, JSON.stringify(child.body));
      const row = await rowOf(store, child.body.id);
      assert.equal(row.reportsTo, coord.body.id);
      assert.equal(row.subscription, 'everything');
      await store.takeItem(child.body.id, URL_KEY, 'runner');
      await store.addFeedback(child.body.id, URL_KEY, { message: '[pending] waiting on CI' }, 'runner');
      const wakes = await store.collection.find({ urlKey: URL_KEY, kind: 'wake' }).toArray();
      assert.equal(wakes.length, 1, 'an everything edge wakes the coordinator on a non-terminal event');
      assert.equal(wakes[0].followUpTo, coord.body.id);
    });
  });

  test('a child kickoff sent with "sessionId" is refused 422 naming `reportsTo`, and enqueues nothing', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const coord = await call('POST', KICKOFF, { goal: 'coordinate', target: 'cli' });
      const before = allRows(store).length;
      assertRetired(await call('POST', KICKOFF, { goal: 'child', target: 'cli', sessionId: coord.body.id, subscription: 'everything' }), 'sessionId', 'reportsTo');
      assert.equal(allRows(store).length, before);
    });
  });

  test('a kickoff with neither is a top-level run, as today', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const res = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal((await rowOf(store, res.body.id)).reportsTo, null);
    });
  });
});

describe('LIN-4627: `reportsTo` naming a stopped run is refused RUN_STOPPED', () => {
  test('a worker sent with "reportsTo" into a stopped run: 409 RUN_STOPPED, nothing written', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
      const stop = await call('POST', DISPATCH, { abort: true, abortTo: sup.body.id, target: 'cli' });
      assert.equal(stop.status, 201, JSON.stringify(stop.body));
      const before = allRows(store).length;
      const res = await call('POST', DISPATCH, worker('LIN-1', { reportsTo: sup.body.id }));
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.code, 'RUN_STOPPED');
      assert.equal(allRows(store).length, before, 'nothing written');
    });
  });
});

describe('LIN-4627: `reportsTo` under a budgeted run counts toward maxTasks; the 51st task is BUDGET_EXHAUSTED', () => {
  test('50 workers sent with "reportsTo" are admitted; the 51st new task is refused, naming the run as `reportsTo` only', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const run = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli', maxTasks: 50 });
      assert.equal(run.status, 201, JSON.stringify(run.body));
      for (let i = 1; i <= 50; i++) {
        const res = await call('POST', DISPATCH, worker(`LIN-${i}`, { reportsTo: run.body.id }));
        assert.equal(res.status, 201, `task ${i}: ${JSON.stringify(res.body)}`);
      }
      const fiftyFirst = await call('POST', DISPATCH, worker('LIN-51', { reportsTo: run.body.id }));
      assert.equal(fiftyFirst.status, 409, JSON.stringify(fiftyFirst.body));
      assert.equal(fiftyFirst.body.code, 'BUDGET_EXHAUSTED');
      assert.equal(fiftyFirst.body.maxTasks, 50);
      assert.equal(fiftyFirst.body.count, 50);
      assert.equal(fiftyFirst.body.reportsTo, run.body.id);
      assert.ok(!('sessionId' in fiftyFirst.body), 'the refusal no longer carries the old name');
    });
  });
});

// ─── POST /workspace/:urlKey/api/dispatch (the session-auth twin): `sessionId` is retired for `reportsTo` ─────────────

describe('LIN-4627: the session-auth dispatch twin refuses `sessionId` and takes `reportsTo`', () => {
  function sessionApp(captured) {
    const app = express();
    app.use(express.json());
    app.use(createDispatchRoutes({
      workspaceOwnerCheck: async () => ({ status: 'owner' }),
      dispatchQueueStore: { addItem: async (urlKey, item) => { captured.push(item); return { _id: `disp-${captured.length}`, dispatchedAt: '2026-12-01T00:00:00.000Z', ...item }; } },
      dispatchTokenStore: {},
      workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: req.params.urlKey }; req.session = { accountId: 'u1', linearUserId: 'u1' }; next(); },
      userPreferencesStore: {},
      harbourFeedbackTokenStore: null
    }));
    return app;
  }
  const PATH = '/workspace/acme/api/dispatch';
  const SUP = 'LIN-1117-autopilot-standalone';

  test('`sessionId`: 422 naming `reportsTo`, nothing handed to the store; `reportsTo`: the edge; neither: no edge', async () => {
    const captured = [];
    await serve(sessionApp(captured), async (call) => {
      assertRetired(await call('POST', PATH, { prompt: 'run me', target: 'dash', sessionId: SUP }), 'sessionId', 'reportsTo');
      assert.equal(captured.length, 0);
      const res = await call('POST', PATH, { prompt: 'run me', target: 'dash', reportsTo: SUP });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(captured[0].reportsTo, SUP);
      const plain = await call('POST', PATH, { prompt: 'run me', target: 'dash' });
      assert.equal(plain.status, 201, JSON.stringify(plain.body));
      assert.equal(captured[1].reportsTo, null);
    });
  });
});

// ─── The feedback routes: `rootItemId` is retired for `stepId` ───────────────────────────────────────────────────

describe('LIN-4627: both feedback routes refuse `rootItemId` and take `stepId`', () => {
  const STEP = '22222222-2222-4222-8222-222222222222';

  async function dispatchFeedbackApp(store) {
    const tokens = new DispatchTokenStore({ collection: createMockCollection() });
    const { token } = await tokens.createToken(URL_KEY, 'token-a', 'acct-1');
    const app = express();
    app.use(express.json());
    app.use(createDispatchRoutes({
      dispatchQueueStore: store,
      dispatchTokenStore: tokens,
      workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: URL_KEY }; next(); },
      userPreferencesStore: {},
      workspaceOwnerCheck: async () => ({ status: 'owner' }),
      proxyTokenStore: { createToken: async () => ({ token: 'tok' }) }
    }));
    return { app, headers: { Authorization: `Bearer ${token}` }, label: 'token-a' };
  }

  const routes = [
    ['POST /api/proxy/runner/feedback/:id', async (store) => ({ app: proxyApp(store), headers: {}, label: 'runner', tokenId: 't1' }), (id) => `/api/proxy/runner/feedback/${id}`],
    ['POST /api/dispatch/feedback/:itemId', dispatchFeedbackApp, (id) => `/api/dispatch/feedback/${id}`]
  ];

  for (const [label, appFor, pathOf] of routes) {
    test(`${label}: \`rootItemId\` is refused 422 naming \`stepId\`, and nothing is stored`, async () => {
      const store = makeStore();
      const { app, headers, label: tokenLabel, tokenId } = await appFor(store);
      const item = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-42' });
      await store.takeItem(item._id, URL_KEY, tokenLabel, tokenId ?? null);
      await serve(app, async (call) => {
        assertRetired(await call('POST', pathOf(item._id), { message: 'progress', rootItemId: STEP }, headers), 'rootItemId', 'stepId');
        // Even an invalid value is refused: the name is what is retired, not the value (LIN-1297's tolerance is for values).
        assertRetired(await call('POST', pathOf(item._id), { message: 'progress', rootItemId: 'not-a-uuid' }, headers), 'rootItemId', 'stepId');
      });
      assert.deepEqual((await rowOf(store, item._id)).feedback ?? [], [], 'nothing stored');
    });

    test(`${label}: \`stepId\` tags the entry; a bad \`stepId\` is still dropped, as LIN-1297 says`, async () => {
      const store = makeStore();
      const { app, headers, label: tokenLabel, tokenId } = await appFor(store);
      const item = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-42' });
      await store.takeItem(item._id, URL_KEY, tokenLabel, tokenId ?? null);
      await serve(app, async (call) => {
        const res = await call('POST', pathOf(item._id), { message: 'progress', stepId: STEP }, headers);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const bad = await call('POST', pathOf(item._id), { message: 'progress', stepId: 'not-a-uuid' }, headers);
        assert.equal(bad.status, 200, JSON.stringify(bad.body));
      });
      const fb = (await rowOf(store, item._id)).feedback;
      assert.equal(fb[0].stepId, STEP, 'the entry is tagged with the step');
      assert.equal(fb[1].stepId, undefined, 'its bad id was dropped');
    });

    test(`${label}: neither name stores an untagged entry, as today`, async () => {
      const store = makeStore();
      const { app, headers, label: tokenLabel, tokenId } = await appFor(store);
      const item = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-42' });
      await store.takeItem(item._id, URL_KEY, tokenLabel, tokenId ?? null);
      await serve(app, async (call) => {
        const res = await call('POST', pathOf(item._id), { message: 'progress' }, headers);
        assert.equal(res.status, 200, JSON.stringify(res.body));
      });
      assert.equal((await rowOf(store, item._id)).feedback[0].stepId, undefined);
    });
  }
});

// ─── Flight Companion approve-follow-up: `sessionId` is retired for `runId` ──────────────────────────────────────

describe('LIN-4627: Flight Companion approve-follow-up refuses `sessionId` and takes `runId`', () => {
  const T_DONE = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const history = [{
    id: 'sess-done', kind: 'autopilot', target: 'cli', promptName: 'implementation', prompt: 'p', issueId: 'uuid-500', issueIdentifier: 'LIN-500',
    issueTitle: 'A task', workspace: { urlKey: URL_KEY }, dispatchedAt: new Date(Date.now() - 3600000).toISOString(), dispatchedBy: 'user-1',
    repo: null, status: 'taken', resolvedAt: T_DONE, feedback: [{ message: '[done] Task completed in 8s', timestamp: T_DONE }]
  }];
  function fcApp(addItemCalls) {
    const app = express();
    app.use(express.json());
    app.use(createFlightCompanionRoutes({
      workspaceOwnerCheck: async () => ({ status: 'owner' }),
      workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: URL_KEY }; req.session = { accountId: 'u1', features: { flightCompanion: true } }; next(); },
      getOpenRouterSource: () => null,
      getDeployInfo: () => ({}),
      observerStateStore: null,
      freeTierStore: null,
      workspacePreferencesStore: null,
      dispatchQueueStore: {
        getGrantDeclaration: async () => ({ state: 'none' }),
        listItems: async () => [],
        listHistory: async (_u, opts = {}) => { const items = opts.withLineage ? withStepViewByRule(history) : history; return { items, total: items.length }; },
        getItemStatus: async () => null,
        addItem: async (urlKey, item) => { addItemCalls.push(item); return { _id: `disp-${addItemCalls.length}`, dispatchedAt: new Date().toISOString(), ...item }; }
      },
      agentStatusStore: { listStatus: async () => ({ items: [], total: 0 }) },
      proxyTokenStore: { createToken: async () => ({ token: 'boot-abc123' }) }
    }));
    return app;
  }
  const PATH = '/workspace/acme/api/flight-companion/approve-follow-up';

  test('`sessionId`: 422 naming `runId`, nothing enqueued; `runId`: the follow-up, answered under `runId`', async () => {
    const addItemCalls = [];
    await serve(fcApp(addItemCalls), async (call) => {
      assertRetired(await call('POST', PATH, { sessionId: 'sess-done', prompt: 'please continue' }), 'sessionId', 'runId');
      assert.equal(addItemCalls.length, 0);
      const res = await call('POST', PATH, { runId: 'sess-done', prompt: 'please continue' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.runId, 'sess-done');
      assert.ok(!('sessionId' in res.body), 'the answer no longer carries the old name');
    });
    assert.equal(addItemCalls[0].followUpTo, 'sess-done');
  });

  test('neither: a 400 that names `runId`', async () => {
    const addItemCalls = [];
    await serve(fcApp(addItemCalls), async (call) => {
      const neither = await call('POST', PATH, { prompt: 'p' });
      assert.equal(neither.status, 400);
      assert.equal(neither.body.error, 'approve-follow-up requires a non-empty "runId" string');
    });
    assert.equal(addItemCalls.length, 0);
  });
});

// ─── The store's list and history reads: an old filter name is a caller's bug and throws ─────────────────────────

describe('LIN-4627: the dispatch store\'s list and history filters refuse the old names', () => {
  async function seeded() {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    const w1 = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', reportsTo: sup._id, stepId: sup._id });
    await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-2' });
    for (const row of [sup, w1]) {
      await store.takeItem(row._id, URL_KEY, 'runner');
      await store.addFeedback(row._id, URL_KEY, { message: '[done] ok' }, 'runner');
    }
    const w2 = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-3', reportsTo: sup._id });
    return { store, sup, w1, w2 };
  }

  for (const [oldName, newName] of [['sessionId', 'reportsTo'], ['sessionGroupId', 'runId'], ['rootItemId', 'stepId']]) {
    test(`"${oldName}" throws RETIRED_WIRE_NAME naming "${newName}" on the queue and the history; "${newName}" reads`, async () => {
      const { store, sup } = await seeded();
      const retired = (err) => err.code === RETIRED_WIRE_NAME && err.retired === oldName && err.use === newName;
      await assert.rejects(() => store.listItems(URL_KEY, { [oldName]: sup._id }), retired);
      await assert.rejects(() => store.listHistory(URL_KEY, { [oldName]: sup._id }), retired);
      const viaNew = { queue: await store.listItems(URL_KEY, { [newName]: sup._id }), history: (await store.listHistory(URL_KEY, { [newName]: sup._id })).items };
      assert.ok(viaNew.queue.length + viaNew.history.length > 0, `the ${newName} filter matches something`);
    });
  }

  test('a new filter key still bounds a history read; none is unbounded, as today', async () => {
    const { store, sup } = await seeded();
    await assert.doesNotReject(() => store.listHistory(URL_KEY, { stepId: sup._id }));
    await assert.rejects(() => store.listHistory(URL_KEY, {}), (err) => err.name === 'UnboundedHistoryReadError' || /unbounded/i.test(err.message));
  });
});

// ─── Records write, revise, end, link, find: `"run"` is retired for `"pass"`, kind `run` for kind `pass` ─────────

describe('LIN-4627: the records routes refuse `"run"` and take `"pass"`', () => {
  const RT = 'lin-4627-records-';
  const harness = createMangoTmpdir(RT);
  const RK = 'records-retired-names';
  let rh;
  let tokens;
  before(() => harness.connect());
  after(() => harness.close());
  function credential(req, res, next) {
    const t = tokens[(req.get('authorization') || '').replace(/^Bearer /, '')];
    if (!t) return res.status(401).json({ error: 'no' });
    req.proxyUrlKey = RK;
    req.proxyOrigin = t.origin ?? null;
    req.proxyPassId = t.passId ?? null;
    req.proxyCreatedBy = t.createdBy ?? null;
    req.proxyWrites = t.writes ?? null;
    req.proxyTokenScope = READ_WRITE;
    next();
  }
  beforeEach(async () => {
    rh = await createRecordsRouteHarness({
      harness, urlKey: RK, tickets: new Map(), people: [{ accountId: 'acc-john', name: 'John' }], authenticate: credential, readTicket: async () => null
    });
    tokens = {
      impl: { origin: 'dispatch', passId: 'row-impl', writes: 'implementation' },
      john: { origin: 'person', createdBy: 'acc-john', writes: null }
    };
    await rh.store.openRun(RK, { id: 'row-impl', stage: 'implementation', lineage: 'row-root', at: '2026-12-01T10:00:00.000Z' });
    await rh.store.openRun(RK, { id: 'row-other', stage: 'review', lineage: 'row-elsewhere', at: '2026-12-01T10:00:01.000Z' });
  });
  afterEach(async () => { if (rh) await rh.close(); rh = null; });

  const finding = (extra) => ({ kind: 'finding', to: 'project', says: 'The footer count is off by one.', ...extra });
  const projectCount = async () => (await rh.get('/api/proxy/records?to=project', 'john')).body.records.length;

  test('write: "run" is refused 422 naming "pass" and nothing is filed; "pass" is filed under its writer, answered as "pass" only', async () => {
    const before = await projectCount();
    assertRetired(await rh.post('/api/proxy/records', 'impl', finding({ run: 'row-impl' })), 'run', 'pass');
    assert.equal(await projectCount(), before, 'nothing filed');
    const viaNew = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl' }));
    assert.equal(viaNew.status, 201, JSON.stringify(viaNew.body));
    assert.equal(viaNew.body.by, 'implementation', 'filed under the writer its pass names');
    assert.equal(viaNew.body.pass, 'row-impl');
    assert.ok(!('run' in viaNew.body), 'the answer no longer carries the old name');
  });

  test('write: kind "run" is refused 422 naming kind "pass"', async () => {
    const r = await rh.post('/api/proxy/records', 'impl', { kind: 'run', pass: 'row-impl' });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.equal(r.body.code, RETIRED_WIRE_NAME);
    assert.equal(r.body.use, 'kind=pass');
    assert.match(r.body.error, /kind "run".*kind "pass"/);
  });

  test('find: ?kind=run is refused 422 naming kind "pass"; ?kind=pass reads', async () => {
    const r = await rh.get('/api/proxy/records?kind=run', 'john');
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.equal(r.body.code, RETIRED_WIRE_NAME);
    assert.equal(r.body.use, 'kind=pass');
    const ok = await rh.get('/api/proxy/records?kind=pass', 'john');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.records.length >= 2, 'the two passes opened above');
  });

  test('write: a "pass" naming another step is refused 403; neither is the RUN_NOT_NAMED refusal it always was', async () => {
    const other = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-other' }));
    assert.equal(other.status, 403, JSON.stringify(other.body));
    const neither = await rh.post('/api/proxy/records', 'impl', finding({}));
    assert.equal(neither.status, 403, JSON.stringify(neither.body));
    assert.match(neither.body.error, /send "pass"/);
  });

  test('revise, end and link: "run" is refused 422 naming "pass" on each and nothing changes; "pass" works', async () => {
    const made = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl' }));
    const other = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl', says: 'Another.' }));
    const id = made.body.id;
    for (const [path, body] of [
      [`/api/proxy/records/${id}/revise`, { says: 'Second.', reason: 'sharper' }],
      [`/api/proxy/records/${id}/end`, { state: 'done', reason: 'checked' }],
      [`/api/proxy/records/${id}/link`, { about: other.body.id }]
    ]) {
      assertRetired(await rh.post(path, 'impl', { ...body, run: 'row-impl' }), 'run', 'pass');
    }
    const still = await rh.get(`/api/proxy/records/${id}`, 'john');
    assert.equal(still.body.v ?? still.body.record?.v, 1, 'no new version from a refused revise or link');
    const rev = await rh.post(`/api/proxy/records/${id}/revise`, 'impl', { says: 'Second.', reason: 'sharper', pass: 'row-impl' });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    const link = await rh.post(`/api/proxy/records/${id}/link`, 'impl', { about: other.body.id, pass: 'row-impl' });
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const end = await rh.post(`/api/proxy/records/${other.body.id}/end`, 'impl', { state: 'done', reason: 'checked', pass: 'row-impl' });
    assert.equal(end.status, 200, JSON.stringify(end.body));
  });

  test('a credential reads its pass from `passId`, the one name a mint stores', async () => {
    const collection = createMockCollection();
    const tokenStore = new ProxyTokenStore({ collection });
    tokenStore.setOwnerCheck(async () => ({ status: 'owner' }));
    const minted = await tokenStore.createToken(RK, { ...dispatchMintOptions({ passId: 'row-impl' }), scope: 'readWrite', createdBy: 'acc-john' });
    const doc = await collection.findOne({ _id: minted.tokenId });
    assert.equal(doc.passId, 'row-impl', 'a mint stores the new name');
    const validated = await tokenStore.validateToken(minted.token, { touch: false });
    assert.equal(validated.passId, 'row-impl');
    assert.ok(!('runRecordId' in validated), 'the validated token no longer carries the old name');
    tokens.minted = { origin: validated.origin, passId: validated.passId, writes: 'implementation' };
    const wrote = await rh.post('/api/proxy/records', 'minted', finding({ pass: 'row-impl' }));
    assert.equal(wrote.status, 201, JSON.stringify(wrote.body));
    assert.equal(wrote.body.by, 'implementation');
  });
});
