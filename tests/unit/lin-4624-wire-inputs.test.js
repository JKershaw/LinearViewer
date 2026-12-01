/**
 * LIN-4624 (R1 of LIN-4617), beat 2: every input in R1's table goes through lib/wire-names.js. The witnesses, per row:
 * the old name and the new name give the same stored row and the same answer; both names with different values are
 * refused (400, naming both) with nothing written; neither behaves as today. And the plan's specific ones:
 *
 *   - an autopilot worker dispatched with `sessionId` still gets its reports-to edge and wakes its supervisor, and a
 *     child-autopilot kickoff with `sessionId` and `subscription: everything` does the same;
 *   - `sessionId` naming a stopped run is still refused RUN_STOPPED;
 *   - `sessionId` under a budgeted run still counts toward `maxTasks`, and the 51st task gets BUDGET_EXHAUSTED;
 *   - a records write with `"run"` is filed under the right writer, and a credential minted before R1 still writes.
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
import { OLD_NAMES, STORED_KEYS, WIRE_INPUTS, WIRE_NAME_CONFLICT } from '../../lib/wire-names.js';
import { oldNameUses, resetOldNameUses } from './helpers/old-name-uses.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { createRecordsRouteHarness } from '../helpers/records-route-harness.js';
import { READ_WRITE } from '../../lib/proxy-scopes.js';
import { withStepViewByRule } from '../fixtures/step-view-stub.js';
import { BASE_DEPS } from './lib/proxy-fake-deps.js';

const URL_KEY = 'acme';
const usesOf = (input, oldName) => oldNameUses().inputs.find(u => u.input === input && u.oldName === oldName).count;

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

beforeEach(() => resetOldNameUses());

// ─── POST /api/proxy/dispatch, POST /api/proxy/recommend-and-dispatch: `sessionId` → `reportsTo` ─────────────────────

for (const [label, path, input, bodyOf] of [
  ['POST /api/proxy/dispatch', DISPATCH, WIRE_INPUTS.PROXY_DISPATCH, (edge) => worker('LIN-1', edge)],
  ['POST /api/proxy/recommend-and-dispatch', RECOMMEND, WIRE_INPUTS.RECOMMEND_AND_DISPATCH, (edge) => ({ issueIdentifier: 'TEST-1', kind: 'implementation', target: 'cli', ...edge })]
]) {
  describe(`LIN-4624: ${label} takes \`sessionId\` and \`reportsTo\` as one field`, () => {
    test('old name and new name give the same stored row and the same answer, and the edge is the supervisor', async () => {
      const results = {};
      for (const name of ['sessionId', 'reportsTo']) {
        const store = makeStore();
        await serve(proxyApp(store), async (call) => {
          const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
          assert.equal(sup.status, 201, JSON.stringify(sup.body));
          const res = await call('POST', path, bodyOf({ [name]: sup.body.id }));
          assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
          const row = await rowOf(store, res.body.id);
          // LIN-4626 (R3): stored under the stored key (`reportsTo` since the flip), and the old name is no longer written.
          assert.equal(row[STORED_KEYS.reportsTo], sup.body.id, `${name}: the stored reports-to edge is the supervisor`);
          assert.ok(!(OLD_NAMES.reportsTo in row) || OLD_NAMES.reportsTo === STORED_KEYS.reportsTo, `${name}: the old name is not stored`);
          assert.equal(res.body.sessionId, sup.body.id, `${name}: the answer names the edge`);
          const ids = { supervisor: sup.body.id, row: res.body.id };
          results[name] = { row: stable(row, ids), answer: stable(res.body, ids) };
        });
      }
      assert.deepEqual(results.reportsTo.row, results.sessionId.row, 'the same stored row');
      assert.deepEqual(results.reportsTo.answer, results.sessionId.answer, 'the same answer');
      assert.equal(usesOf(input, 'sessionId'), 1, 'the old name is counted once, against this input');
    });

    test('both names with different values are refused 400, naming both, and nothing is written', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
        const before = allRows(store).length;
        const res = await call('POST', path, bodyOf({ sessionId: sup.body.id, reportsTo: 'someone-else' }));
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, WIRE_NAME_CONFLICT);
        assert.match(res.body.error, /"sessionId"/);
        assert.match(res.body.error, /"reportsTo"/);
        assert.equal(allRows(store).length, before, 'nothing written');
      });
    });

    test('both names with the same value are accepted as one', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
        const res = await call('POST', path, bodyOf({ sessionId: sup.body.id, reportsTo: sup.body.id }));
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal((await rowOf(store, res.body.id))[STORED_KEYS.reportsTo], sup.body.id);
      });
    });

    test('neither name: a row with no reports-to edge, as today, and nothing counted', async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const res = await call('POST', path, bodyOf({}));
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal((await rowOf(store, res.body.id))[STORED_KEYS.reportsTo], null);
        assert.equal(res.body.sessionId, null);
      });
      assert.equal(usesOf(input, 'sessionId'), 0);
    });

    test('a bad value is refused under either name with the error it always had', async () => {
      for (const name of ['sessionId', 'reportsTo']) {
        const store = makeStore();
        await serve(proxyApp(store), async (call) => {
          const res = await call('POST', path, bodyOf({ [name]: '__meta__' }));
          assert.equal(res.status, 400, JSON.stringify(res.body));
          assert.equal(res.body.error, 'sessionId must not be a reserved value');
        });
      }
    });
  });
}

describe('LIN-4624: an autopilot worker dispatched with `sessionId` keeps its reports-to edge and wakes its supervisor', () => {
  for (const name of ['sessionId', 'reportsTo']) {
    test(`a worker sent with "${name}": its [done] wakes the supervisor`, async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
        await store.takeItem(sup.body.id, URL_KEY, 'runner');
        const w = await call('POST', DISPATCH, worker('LIN-1', { [name]: sup.body.id }));
        assert.equal(w.status, 201, JSON.stringify(w.body));
        await store.takeItem(w.body.id, URL_KEY, 'runner');
        await store.addFeedback(w.body.id, URL_KEY, { message: '[done] shipped' }, 'runner');
        const wakes = await store.collection.find({ urlKey: URL_KEY, kind: 'wake' }).toArray();
        assert.equal(wakes.length, 1, 'the supervisor is woken once');
        assert.equal(wakes[0].followUpTo, sup.body.id, 'the wake resumes the supervisor');
      });
    });
  }

  test('a worker with no edge wakes nobody (the stall the window guards against, shown on the unwired path)', async () => {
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

describe('LIN-4624: a child-autopilot kickoff with `sessionId` and `subscription: everything` keeps its edge', () => {
  for (const name of ['sessionId', 'reportsTo']) {
    test(`a child kickoff sent with "${name}": stored edge, everything subscription, and its [pending] wakes the coordinator`, async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const coord = await call('POST', KICKOFF, { goal: 'coordinate the epic', target: 'cli' });
        await store.takeItem(coord.body.id, URL_KEY, 'runner');
        const child = await call('POST', KICKOFF, { goal: 'ship LIN-7', target: 'cli', [name]: coord.body.id, subscription: 'everything' });
        assert.equal(child.status, 201, JSON.stringify(child.body));
        const row = await rowOf(store, child.body.id);
        assert.equal(row[STORED_KEYS.reportsTo], coord.body.id);
        assert.equal(row.subscription, 'everything');
        // The kickoff's own answer names the child's own id as its `sessionId` (the id its workers carry, LIN-569).
        await store.takeItem(child.body.id, URL_KEY, 'runner');
        await store.addFeedback(child.body.id, URL_KEY, { message: '[pending] waiting on CI' }, 'runner');
        const wakes = await store.collection.find({ urlKey: URL_KEY, kind: 'wake' }).toArray();
        assert.equal(wakes.length, 1, 'an everything edge wakes the coordinator on a non-terminal event');
        assert.equal(wakes[0].followUpTo, coord.body.id);
      });
      assert.equal(usesOf(WIRE_INPUTS.AUTOPILOT_KICKOFF, 'sessionId'), name === 'sessionId' ? 1 : 0);
    });
  }

  test('a child kickoff naming both with different values is refused 400 and enqueues nothing', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const coord = await call('POST', KICKOFF, { goal: 'coordinate', target: 'cli' });
      const before = allRows(store).length;
      const res = await call('POST', KICKOFF, { goal: 'child', target: 'cli', sessionId: coord.body.id, reportsTo: 'other', subscription: 'everything' });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.code, WIRE_NAME_CONFLICT);
      assert.equal(allRows(store).length, before);
    });
  });

  test('a kickoff with neither is a top-level run, as today', async () => {
    const store = makeStore();
    await serve(proxyApp(store), async (call) => {
      const res = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.equal((await rowOf(store, res.body.id))[STORED_KEYS.reportsTo], null);
    });
  });
});

describe('LIN-4624: `sessionId` naming a stopped run is still refused RUN_STOPPED', () => {
  for (const name of ['sessionId', 'reportsTo']) {
    test(`a worker sent with "${name}" into a stopped run: 409 RUN_STOPPED, nothing written`, async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const sup = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli' });
        const stop = await call('POST', DISPATCH, { abort: true, abortTo: sup.body.id, target: 'cli' });
        assert.equal(stop.status, 201, JSON.stringify(stop.body));
        const before = allRows(store).length;
        const res = await call('POST', DISPATCH, worker('LIN-1', { [name]: sup.body.id }));
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.code, 'RUN_STOPPED');
        assert.equal(allRows(store).length, before, 'nothing written');
      });
    });
  }
});

describe('LIN-4624: `sessionId` under a budgeted run still counts toward maxTasks; the 51st task is BUDGET_EXHAUSTED', () => {
  for (const name of ['sessionId', 'reportsTo']) {
    test(`50 workers sent with "${name}" are admitted; the 51st new task is refused`, async () => {
      const store = makeStore();
      await serve(proxyApp(store), async (call) => {
        const run = await call('POST', KICKOFF, { goal: 'stack walk', target: 'cli', maxTasks: 50 });
        assert.equal(run.status, 201, JSON.stringify(run.body));
        for (let i = 1; i <= 50; i++) {
          const res = await call('POST', DISPATCH, worker(`LIN-${i}`, { [name]: run.body.id }));
          assert.equal(res.status, 201, `task ${i}: ${JSON.stringify(res.body)}`);
        }
        const fiftyFirst = await call('POST', DISPATCH, worker('LIN-51', { [name]: run.body.id }));
        assert.equal(fiftyFirst.status, 409, JSON.stringify(fiftyFirst.body));
        assert.equal(fiftyFirst.body.code, 'BUDGET_EXHAUSTED');
        assert.equal(fiftyFirst.body.maxTasks, 50);
        assert.equal(fiftyFirst.body.count, 50);
        assert.equal(fiftyFirst.body.sessionId, run.body.id, 'the refusal still names the run under its old name');
      });
      assert.equal(usesOf(WIRE_INPUTS.PROXY_DISPATCH, 'sessionId'), name === 'sessionId' ? 51 : 0);
    });
  }
});

// ─── POST /workspace/:urlKey/api/dispatch (the session-auth twin): `sessionId` → `reportsTo` ─────────────────────────

describe('LIN-4624: the session-auth dispatch twin takes `sessionId` and `reportsTo` as one field', () => {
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

  test('old name and new name give the same row handed to the store and the same answer', async () => {
    const captured = [];
    const answers = [];
    await serve(sessionApp(captured), async (call) => {
      for (const name of ['sessionId', 'reportsTo']) {
        const res = await call('POST', PATH, { prompt: 'run me', target: 'dash', [name]: SUP });
        assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
        answers.push(stable(res.body, { row: res.body.item?.id }));
      }
    });
    assert.equal(captured[0][STORED_KEYS.reportsTo], SUP);
    assert.deepEqual(stable(captured[1]), stable(captured[0]));
    assert.deepEqual(answers[1], answers[0]);
    assert.equal(usesOf(WIRE_INPUTS.DISPATCH, 'sessionId'), 1);
  });

  test('both with different values: 400 naming both, nothing handed to the store; neither: no edge', async () => {
    const captured = [];
    await serve(sessionApp(captured), async (call) => {
      const res = await call('POST', PATH, { prompt: 'run me', target: 'dash', sessionId: SUP, reportsTo: 'other' });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.code, WIRE_NAME_CONFLICT);
      assert.deepEqual(res.body.names, ['sessionId', 'reportsTo']);
      assert.equal(captured.length, 0);
      const plain = await call('POST', PATH, { prompt: 'run me', target: 'dash' });
      assert.equal(plain.status, 201, JSON.stringify(plain.body));
      assert.equal(captured[0][STORED_KEYS.reportsTo], null);
    });
  });
});

// ─── The feedback routes: `rootItemId` → `stepId` ────────────────────────────────────────────────────────────────

describe('LIN-4624: both feedback routes take `rootItemId` and `stepId` as one field', () => {
  const STEP = '22222222-2222-4222-8222-222222222222';
  const OTHER = '33333333-3333-4333-8333-333333333333';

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
    ['POST /api/proxy/runner/feedback/:id', WIRE_INPUTS.RUNNER_FEEDBACK, async (store) => ({ app: proxyApp(store), headers: {}, label: 'runner', tokenId: 't1' }), (id) => `/api/proxy/runner/feedback/${id}`],
    ['POST /api/dispatch/feedback/:itemId', WIRE_INPUTS.DISPATCH_FEEDBACK, dispatchFeedbackApp, (id) => `/api/dispatch/feedback/${id}`]
  ];

  for (const [label, input, appFor, pathOf] of routes) {
    test(`${label}: old name and new name store the same entry tag and give the same answer`, async () => {
      const entries = {};
      for (const name of ['rootItemId', 'stepId']) {
        const store = makeStore();
        const { app, headers, label: tokenLabel, tokenId } = await appFor(store);
        const item = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-42' });
        await store.takeItem(item._id, URL_KEY, tokenLabel, tokenId ?? null);
        await serve(app, async (call) => {
          const res = await call('POST', pathOf(item._id), { message: 'progress', [name]: STEP }, headers);
          assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
          // LIN-4626 (R3): the tag is stored under the stored key (`stepId` since the flip), the old name no longer written.
          const stored = (await rowOf(store, item._id)).feedback.at(-1);
          assert.ok(!(OLD_NAMES.stepId in stored), `${name}: the old tag name is not stored`);
          entries[name] = { answer: res.body, tag: stored[STORED_KEYS.stepId] };
        });
      }
      assert.equal(entries.rootItemId.tag, STEP, 'the entry is tagged with the step');
      assert.deepEqual(entries.stepId, entries.rootItemId);
      assert.equal(usesOf(input, 'rootItemId'), 1);
    });

    test(`${label}: both with different values are refused 400 naming both (the exception to LIN-1297's tolerance); nothing stored`, async () => {
      const store = makeStore();
      const { app, headers, label: tokenLabel, tokenId } = await appFor(store);
      const item = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-42' });
      await store.takeItem(item._id, URL_KEY, tokenLabel, tokenId ?? null);
      await serve(app, async (call) => {
        const res = await call('POST', pathOf(item._id), { message: 'progress', rootItemId: STEP, stepId: OTHER }, headers);
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal(res.body.code, WIRE_NAME_CONFLICT);
        assert.deepEqual(res.body.names, ['rootItemId', 'stepId']);
        // Tolerance still holds for one name with a bad value: dropped, not refused.
        const bad = await call('POST', pathOf(item._id), { message: 'progress', rootItemId: 'not-a-uuid' }, headers);
        assert.equal(bad.status, 200, JSON.stringify(bad.body));
      });
      const fb = (await rowOf(store, item._id)).feedback;
      assert.equal(fb.length, 1, 'only the tolerated post was stored');
      assert.equal(fb[0].rootItemId, undefined, 'its bad id was dropped, as LIN-1297 says');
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
      assert.equal((await rowOf(store, item._id)).feedback[0].rootItemId, undefined);
      assert.equal(usesOf(input, 'rootItemId'), 0);
    });
  }
});

// ─── Flight Companion approve-follow-up: `sessionId` → `runId` ───────────────────────────────────────────────────

describe('LIN-4624: Flight Companion approve-follow-up takes `sessionId` and `runId` as one field', () => {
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

  test('old name and new name give the same enqueue and the same answer', async () => {
    const addItemCalls = [];
    const answers = [];
    await serve(fcApp(addItemCalls), async (call) => {
      for (const name of ['sessionId', 'runId']) {
        const res = await call('POST', PATH, { [name]: 'sess-done', prompt: 'please continue' });
        assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.sessionId, 'sess-done');
        answers.push(stable(res.body, { row: res.body.itemId }));
      }
    });
    assert.equal(addItemCalls[0].followUpTo, 'sess-done');
    assert.deepEqual(stable(addItemCalls[1]), stable(addItemCalls[0]));
    assert.deepEqual(answers[1], answers[0]);
    assert.equal(usesOf(WIRE_INPUTS.FLIGHT_COMPANION_FOLLOW_UP, 'sessionId'), 1);
  });

  test('both with different values: 400 naming both, nothing enqueued; neither: the 400 it always was', async () => {
    const addItemCalls = [];
    await serve(fcApp(addItemCalls), async (call) => {
      const res = await call('POST', PATH, { sessionId: 'sess-done', runId: 'sess-other', prompt: 'p' });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.code, WIRE_NAME_CONFLICT);
      assert.deepEqual(res.body.names, ['sessionId', 'runId']);
      const neither = await call('POST', PATH, { prompt: 'p' });
      assert.equal(neither.status, 400);
      assert.equal(neither.body.error, 'approve-follow-up requires a non-empty "sessionId" string');
    });
    assert.equal(addItemCalls.length, 0);
  });
});

// ─── The store's list and history reads: `sessionId`/`sessionGroupId`/`rootItemId` → `reportsTo`/`runId`/`stepId` ────

describe('LIN-4624: the dispatch store\'s list and history filters take both names', () => {
  async function seeded() {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    const w1 = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', sessionId: sup._id, rootItemId: sup._id });
    await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-2' });
    for (const row of [sup, w1]) {
      await store.takeItem(row._id, URL_KEY, 'runner');
      await store.addFeedback(row._id, URL_KEY, { message: '[done] ok' }, 'runner');
    }
    const w2 = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-3', sessionId: sup._id });
    return { store, sup, w1, w2 };
  }
  const ids = (rows) => rows.map(r => r.id ?? String(r._id)).sort();

  for (const [oldName, newName] of [['sessionId', 'reportsTo'], ['sessionGroupId', 'runId'], ['rootItemId', 'stepId']]) {
    test(`"${oldName}" and "${newName}" read the same rows from the queue and the history`, async () => {
      const { store, sup } = await seeded();
      const viaOld = { queue: await store.listItems(URL_KEY, { [oldName]: sup._id }), history: (await store.listHistory(URL_KEY, { [oldName]: sup._id })).items };
      const viaNew = { queue: await store.listItems(URL_KEY, { [newName]: sup._id }), history: (await store.listHistory(URL_KEY, { [newName]: sup._id })).items };
      assert.deepEqual(ids(viaNew.queue), ids(viaOld.queue));
      assert.deepEqual(ids(viaNew.history), ids(viaOld.history));
      assert.ok(viaOld.queue.length + viaOld.history.length > 0, `the ${oldName} filter matches something`);
      assert.equal(usesOf(WIRE_INPUTS.HISTORY_FILTER, oldName), 2);
    });
  }

  test('the filter keys still bound a history read under either name; neither is unbounded, as today', async () => {
    const { store, sup } = await seeded();
    await assert.doesNotReject(() => store.listHistory(URL_KEY, { stepId: sup._id }));
    await assert.doesNotReject(() => store.listHistory(URL_KEY, { rootItemId: sup._id }));
    await assert.rejects(() => store.listHistory(URL_KEY, {}), (err) => err.name === 'UnboundedHistoryReadError' || /unbounded/i.test(err.message));
  });

  test('two names with two values is a caller\'s bug: the read throws, naming both', async () => {
    const { store, sup } = await seeded();
    await assert.rejects(() => store.listHistory(URL_KEY, { sessionId: sup._id, reportsTo: 'other' }), (err) => err.code === WIRE_NAME_CONFLICT && /"sessionId"/.test(err.message) && /"reportsTo"/.test(err.message));
    await assert.rejects(() => store.listItems(URL_KEY, { rootItemId: sup._id, stepId: 'other' }), (err) => err.code === WIRE_NAME_CONFLICT);
  });
});

// ─── Records write, revise, end, link: `"run"` → `"pass"`; credentials minted before R1 ───────────────────────────

describe('LIN-4624: the records routes take `"run"` and `"pass"` as one field', () => {
  const RT = 'lin-4624-records-';
  const harness = createMangoTmpdir(RT);
  const RK = 'records-wire-names';
  let rh;
  let tokens;
  before(() => harness.connect());
  after(() => harness.close());
  function credential(req, res, next) {
    const t = tokens[(req.get('authorization') || '').replace(/^Bearer /, '')];
    if (!t) return res.status(401).json({ error: 'no' });
    req.proxyUrlKey = RK;
    req.proxyOrigin = t.origin ?? null;
    req.proxyPassId = t.runRecordId ?? null;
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
      impl: { origin: 'dispatch', runRecordId: 'row-impl', writes: 'implementation' },
      john: { origin: 'person', createdBy: 'acc-john', writes: null }
    };
    await rh.store.openRun(RK, { id: 'row-impl', stage: 'implementation', lineage: 'row-root', at: '2026-12-01T10:00:00.000Z' });
    await rh.store.openRun(RK, { id: 'row-other', stage: 'review', lineage: 'row-elsewhere', at: '2026-12-01T10:00:01.000Z' });
  });
  afterEach(async () => { if (rh) await rh.close(); rh = null; });

  const finding = (extra) => ({ kind: 'finding', to: 'project', says: 'The footer count is off by one.', ...extra });
  const shape = (r) => ({ status: r.status, kind: r.body.kind, by: r.body.by, run: r.body.run, state: r.body.state, says: r.body.says });

  test('write: "run" and "pass" are filed under the same writer and run, with the same answer', async () => {
    const viaOld = await rh.post('/api/proxy/records', 'impl', finding({ run: 'row-impl' }));
    const viaNew = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl' }));
    assert.equal(viaOld.status, 201, JSON.stringify(viaOld.body));
    assert.equal(viaOld.body.by, 'implementation', 'filed under the writer its run names');
    assert.deepEqual(shape(viaNew), shape(viaOld));
    assert.equal(usesOf(WIRE_INPUTS.RECORDS_WRITE, 'run'), 1);
  });

  test('write: a "run" naming another lineage is still refused, under either name', async () => {
    for (const name of ['run', 'pass']) {
      const r = await rh.post('/api/proxy/records', 'impl', finding({ [name]: 'row-other' }));
      assert.equal(r.status, 403, `${name}: ${JSON.stringify(r.body)}`);
    }
  });

  test('write: both with different values: 400 naming both, nothing filed; neither: the RUN_NOT_NAMED refusal it always was', async () => {
    const before = (await rh.get(`/api/proxy/records?to=project`, 'john')).body.records.length;
    const both = await rh.post('/api/proxy/records', 'impl', finding({ run: 'row-impl', pass: 'row-other' }));
    assert.equal(both.status, 400, JSON.stringify(both.body));
    assert.equal(both.body.code, WIRE_NAME_CONFLICT);
    assert.deepEqual(both.body.names, ['run', 'pass']);
    const neither = await rh.post('/api/proxy/records', 'impl', finding({}));
    assert.equal(neither.status, 403, JSON.stringify(neither.body));
    assert.match(neither.body.error, /send "pass"/); // LIN-4624: the refusal teaches the new name
    assert.equal((await rh.get(`/api/proxy/records?to=project`, 'john')).body.records.length, before);
  });

  test('revise, end and link: "run" and "pass" both work; both-with-different-values is refused on each', async () => {
    const made = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl' }));
    const id = made.body.id;
    const rev = { old: await rh.post(`/api/proxy/records/${id}/revise`, 'impl', { says: 'Second.', reason: 'sharper', run: 'row-impl' }) };
    rev.new = await rh.post(`/api/proxy/records/${id}/revise`, 'impl', { says: 'Third.', reason: 'sharper', pass: 'row-impl' });
    assert.equal(rev.old.status, 200, JSON.stringify(rev.old.body));
    assert.equal(rev.new.status, 200, JSON.stringify(rev.new.body));
    assert.equal(rev.new.body.by, rev.old.body.by);
    const other = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl', says: 'Another.' }));
    const linkOld = await rh.post(`/api/proxy/records/${id}/link`, 'impl', { about: other.body.id, run: 'row-impl' });
    assert.equal(linkOld.status, 200, JSON.stringify(linkOld.body));
    const third = await rh.post('/api/proxy/records', 'impl', finding({ pass: 'row-impl', says: 'Third one.' }));
    const linkNew = await rh.post(`/api/proxy/records/${id}/link`, 'impl', { about: third.body.id, pass: 'row-impl' });
    assert.equal(linkNew.status, 200, JSON.stringify(linkNew.body));
    const endOld = await rh.post(`/api/proxy/records/${other.body.id}/end`, 'impl', { state: 'done', reason: 'checked', run: 'row-impl' });
    const endNew = await rh.post(`/api/proxy/records/${third.body.id}/end`, 'impl', { state: 'done', reason: 'checked', pass: 'row-impl' });
    assert.equal(endOld.status, 200, JSON.stringify(endOld.body));
    assert.deepEqual({ s: endNew.status, state: endNew.body.state, by: endNew.body.endedBy }, { s: endOld.status, state: endOld.body.state, by: endOld.body.endedBy });
    for (const [path, body, input] of [
      [`/api/proxy/records/${id}/revise`, { says: 'x', reason: 'y' }, WIRE_INPUTS.RECORDS_REVISE],
      [`/api/proxy/records/${id}/end`, { state: 'done', reason: 'y' }, WIRE_INPUTS.RECORDS_END],
      [`/api/proxy/records/${id}/link`, { about: other.body.id }, WIRE_INPUTS.RECORDS_LINK]
    ]) {
      const r = await rh.post(path, 'impl', { ...body, run: 'row-impl', pass: 'row-other' });
      assert.equal(r.status, 400, `${path}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, WIRE_NAME_CONFLICT);
      assert.equal(usesOf(input, 'run'), 1, `${input} counted its one old-name use`);
    }
  });

  test('a credential minted before R1 (stored with runRecordId) still writes, and so does one R3 has rewritten (passId)', async () => {
    const collection = createMockCollection();
    const tokenStore = new ProxyTokenStore({ collection });
    tokenStore.setOwnerCheck(async () => ({ status: 'owner' }));
    const minted = await tokenStore.createToken(RK, { ...dispatchMintOptions({ runRecordId: 'row-impl' }), scope: 'readWrite', createdBy: 'acc-john' });
    // LIN-4626 (R3): a mint now stores only `passId`; the shape a credential minted before R1 holds is set by hand.
    assert.equal((await collection.findOne({ _id: minted.tokenId })).passId, 'row-impl', 'a mint stores the new name');
    await collection.updateOne({ _id: minted.tokenId }, { $set: { runRecordId: 'row-impl' }, $unset: { passId: '' } });
    assert.equal((await collection.findOne({ _id: minted.tokenId })).runRecordId, 'row-impl', 'the stored shape before R1');
    const preR1 = await tokenStore.validateToken(minted.token, { touch: false });
    assert.equal(preR1.runRecordId, 'row-impl');
    tokens.preR1 = { origin: preR1.origin, runRecordId: preR1.runRecordId, writes: 'implementation' };
    const wrote = await rh.post('/api/proxy/records', 'preR1', finding({ run: 'row-impl' }));
    assert.equal(wrote.status, 201, JSON.stringify(wrote.body));
    assert.equal(wrote.body.by, 'implementation');

    const doc = await collection.findOne({ _id: minted.tokenId });
    await collection.updateOne({ _id: minted.tokenId }, { $set: { passId: doc.runRecordId }, $unset: { runRecordId: '' } });
    const rewritten = await tokenStore.validateToken(minted.token, { touch: false });
    assert.equal(rewritten.runRecordId, 'row-impl', 'read through passIdOf');
    tokens.r3 = { origin: rewritten.origin, runRecordId: rewritten.runRecordId, writes: 'implementation' };
    const wrote2 = await rh.post('/api/proxy/records', 'r3', finding({ pass: 'row-impl', says: 'After R3.' }));
    assert.equal(wrote2.status, 201, JSON.stringify(wrote2.body));
  });
});
