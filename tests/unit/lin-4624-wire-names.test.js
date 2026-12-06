// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The new wire names (LIN-4624, LIN-4627; docs/architecture/runs-and-steps.md): each input that takes a step, a
 * reports-to edge, a run or a pass takes it under its new name, and the answer carries the new name:
 *
 *   - an autopilot worker dispatched with `reportsTo` gets its reports-to edge and wakes its supervisor, and a
 *     child-autopilot kickoff with `reportsTo` and `subscription: everything` does the same;
 *   - `reportsTo` naming a stopped run is refused RUN_STOPPED;
 *   - `reportsTo` under a budgeted run counts toward `maxTasks`, and the 51st task gets BUDGET_EXHAUSTED;
 *   - both feedback routes tag an entry with `stepId`, and the Flight Companion's follow-up names its run as `runId`;
 *   - the dispatch store's list and history reads filter on `reportsTo`, `runId` and `stepId`;
 *   - a records write with `"pass"` is filed under the right writer.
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
import { createMockCollection } from '../fixtures/mock-collection.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { createRecordsRouteHarness } from '../helpers/records-route-harness.js';
import { READ_WRITE } from '../../lib/proxy-scopes.js';
import { withStepViewByRule } from '../fixtures/step-view-stub.js';
import { BASE_DEPS } from './lib/proxy-fake-deps.js';

const URL_KEY = 'acme';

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

// ─── POST /api/proxy/dispatch, POST /api/proxy/recommend-and-dispatch: `reportsTo` ───────────────────────────────────

for (const [label, path, bodyOf] of [
  ['POST /api/proxy/dispatch', DISPATCH, (edge) => worker('LIN-1', edge)],
  ['POST /api/proxy/recommend-and-dispatch', RECOMMEND, (edge) => ({ issueIdentifier: 'TEST-1', kind: 'implementation', target: 'cli', ...edge })]
]) {
  describe(`LIN-4624: ${label} takes \`reportsTo\``, () => {
    test('`reportsTo` stores the edge to the supervisor; the answer names it', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
        const res = await call('POST', path, bodyOf({ reportsTo: sup.body.id }));
        assert.equal(res.status, 201, JSON.stringify(res.body));
        const row = await rowOf(store, res.body.id);
        assert.equal(row.reportsTo, sup.body.id, 'the stored reports-to edge is the supervisor');
        assert.equal(res.body.reportsTo, sup.body.id, 'the answer names the edge');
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

describe('LIN-4624: an autopilot worker dispatched with `reportsTo` keeps its reports-to edge and wakes its supervisor', () => {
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

describe('LIN-4624: POST /api/proxy/autopilot/kickoff takes `reportsTo`', () => {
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

  test('a kickoff with no edge is a top-level run', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const res = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal((await rowOf(store, res.body.id)).reportsTo, null);
    });
  });
});

describe('LIN-4624: `reportsTo` naming a stopped run is refused RUN_STOPPED', () => {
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

describe('LIN-4624: `reportsTo` under a budgeted run counts toward maxTasks; the 51st task is BUDGET_EXHAUSTED', () => {
  test('50 workers sent with "reportsTo" are admitted; the 51st new task is refused, naming the run as `reportsTo`', async () => {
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
    });
  });
});

// ─── POST /workspace/:urlKey/api/dispatch (the session-auth twin): `reportsTo` ───────────────────────────────────────

describe('LIN-4624: the session-auth dispatch twin takes `reportsTo`', () => {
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

  test('`reportsTo`: the edge; none: no edge', async () => {
    const captured = [];
    await serve(sessionApp(captured), async (call) => {
      const res = await call('POST', PATH, { prompt: 'run me', target: 'dash', reportsTo: SUP });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal(captured[0].reportsTo, SUP);
      const plain = await call('POST', PATH, { prompt: 'run me', target: 'dash' });
      assert.equal(plain.status, 201, JSON.stringify(plain.body));
      assert.equal(captured[1].reportsTo, null);
    });
  });
});

// ─── The feedback routes: `stepId` ───────────────────────────────────────────────────────────────────────────────

describe('LIN-4624: both feedback routes take `stepId`', () => {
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

    test(`${label}: no step id stores an untagged entry`, async () => {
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

// ─── Flight Companion approve-follow-up: `runId` ─────────────────────────────────────────────────────────────────

describe('LIN-4627: Flight Companion approve-follow-up takes `runId`', () => {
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

  test('`runId`: the follow-up is queued on that run', async () => {
    const addItemCalls = [];
    await serve(fcApp(addItemCalls), async (call) => {
      const res = await call('POST', PATH, { runId: 'sess-done', prompt: 'please continue' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.queued, true);
      assert.equal(res.body.itemId, 'disp-1');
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

// ─── The store's list and history reads filter on the new names ──────────────────────────────────────────────────

describe('LIN-4624: the dispatch store\'s list and history filters take the new names', () => {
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

  for (const newName of ['reportsTo', 'runId', 'stepId']) {
    test(`"${newName}" reads on the queue and the history`, async () => {
      const { store, sup } = await seeded();
      const viaNew = { queue: await store.listItems(URL_KEY, { [newName]: sup._id }), history: (await store.listHistory(URL_KEY, { [newName]: sup._id })).items };
      assert.ok(viaNew.queue.length + viaNew.history.length > 0, `the ${newName} filter matches something`);
      for (const row of [...viaNew.queue, ...viaNew.history]) assert.equal(row[newName], sup._id, `${newName} filters`);
      assert.ok(![...viaNew.queue, ...viaNew.history].some((r) => r.issueIdentifier === 'LIN-2'), 'the unrelated row is excluded');
    });
  }

  test('a filter key bounds a history read; none is unbounded', async () => {
    const { store, sup } = await seeded();
    await assert.doesNotReject(() => store.listHistory(URL_KEY, { stepId: sup._id }));
    await assert.rejects(() => store.listHistory(URL_KEY, {}), (err) => err.name === 'UnboundedHistoryReadError' || /unbounded/i.test(err.message));
  });
});

// ─── Records write, revise, end, link, find: `"pass"`, kind `pass` ───────────────────────────────────────────────

describe('LIN-4624: the records routes take `"pass"`', () => {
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

  test('write: "pass" is filed under its writer, answered as "pass"', async () => {
    const viaNew = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl' }));
    assert.equal(viaNew.status, 201, JSON.stringify(viaNew.body));
    assert.equal(viaNew.body.by, 'implementation', 'filed under the writer its pass names');
    assert.equal(viaNew.body.pass, 'row-impl');
  });

  test('find: ?kind=pass reads', async () => {
    const ok = await rh.get('/api/proxy/records?kind=pass', 'john');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.records.length >= 2, 'the two passes opened above');
  });

  test('write: a "pass" naming another step is refused 403; none is the RUN_NOT_NAMED refusal', async () => {
    const other = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-other' }));
    assert.equal(other.status, 403, JSON.stringify(other.body));
    const neither = await rh.post('/api/proxy/records', 'impl', finding({}));
    assert.equal(neither.status, 403, JSON.stringify(neither.body));
    assert.match(neither.body.error, /send "pass"/);
  });

  test('revise, end and link: "pass" works', async () => {
    const made = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl' }));
    const other = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl', says: 'Another.' }));
    const id = made.body.id;
    const rev = await rh.post(`/api/proxy/records/${id}/revise`, 'impl', { says: 'Second.', reason: 'sharper', pass: 'row-impl' });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    const link = await rh.post(`/api/proxy/records/${id}/link`, 'impl', { about: other.body.id, pass: 'row-impl' });
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const end = await rh.post(`/api/proxy/records/${other.body.id}/end`, 'impl', { state: 'done', reason: 'checked', pass: 'row-impl' });
    assert.equal(end.status, 200, JSON.stringify(end.body));
  });

  test('a credential reads its pass from `passId`, the name a mint stores', async () => {
    const collection = createMockCollection();
    const tokenStore = new ProxyTokenStore({ collection });
    tokenStore.setOwnerCheck(async () => ({ status: 'owner' }));
    const minted = await tokenStore.createToken(RK, { ...dispatchMintOptions({ passId: 'row-impl' }), scope: 'readWrite', createdBy: 'acc-john' });
    const doc = await collection.findOne({ _id: minted.tokenId });
    assert.equal(doc.passId, 'row-impl', 'a mint stores the new name');
    const validated = await tokenStore.validateToken(minted.token, { touch: false });
    assert.equal(validated.passId, 'row-impl');
    tokens.minted = { origin: validated.origin, passId: validated.passId, writes: 'implementation' };
    const wrote = await rh.post('/api/proxy/records', 'minted', finding({ pass: 'row-impl' }));
    assert.equal(wrote.status, 201, JSON.stringify(wrote.body));
    assert.equal(wrote.body.by, 'implementation');
  });
});
