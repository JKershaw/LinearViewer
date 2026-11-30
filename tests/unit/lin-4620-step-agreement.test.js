/**
 * LIN-4620 (P1 of LIN-4617): the agreement fixture. For one set of runs, every surface reports the same
 * step state and run state for every delivery, and that state is the one the rule in
 * `docs/architecture/runs-and-steps.md` gives.
 *
 * Surfaces covered here (P1): the proxy API's list (`GET /api/proxy/dispatch`) and single read
 * (`GET /api/proxy/dispatch/:id`), and the Dispatch page's history (`GET /workspace/:urlKey/api/dispatch/history`). P2 to P4 add the Live console, the run, task, Home and
 * Runs pages, the observer, the closer, the KPIs and the records to this same fixture.
 *
 * Each surface reports, per delivery (row), `stepState` and `runState`, words from the vocabulary:
 * queued, working, waiting, parked, done, failed, stopped. Before the rule landed the surfaces reported only
 * the old wire word (`status` on the proxy, `outcome` on the page), so `stateOf` reads the new field when it is
 * there and otherwise translates the old word (`OLD_WORD_STATE`), and a run's state falls back to its supervisor
 * row's, which is the most a reader could do before. That keeps the witness a test of BEHAVIOUR on the old
 * code, not of a missing field; the one test that asks for the fields themselves says so in its name.
 *
 * The four scenarios the plan names (plan-b20c4900):
 *   A. LIN-3510's shape (2026-11-30): an autopilot whose workers report back through wakes; its last wake
 *      posts `[done]`; the earlier wakes are stamped handed-on and the kick-off row lineage-terminal.
 *   B. A rework after `[done]`: a build posted `[done]`, then a follow-up was taken into the same step and is
 *      still working. The step is working again, on every row of it.
 *   C. A wake not yet tagged: a wake was taken into the supervisor's session but has posted nothing yet, so its
 *      doc-level `rootItemId` is still its own id (`addItem`; reconciled only by a tagged feedback write). It
 *      belongs to its `followUpTo` target's step all the same, and that step is working.
 *   D. Two workers under one supervisor (LIN-1469 I1 / LIN-1468: a sibling's `[done]` never ends another).
 *      D1: the supervisor ended while one worker is still active (last 15 min): the run is working.
 *      D2: the supervisor ended and one worker went quiet without ending: the run is done, the quiet worker
 *      reads stopped, so a finished run shows nothing as running.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4620-step-agreement.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDispatchRoutes } from '../../routes/dispatch.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { seededStore } from '../fixtures/dispatch-list-store.js';

const URL_KEY = 'acme';
const NOW = Date.now();
/** A time `min` minutes before the fixture's now. The 15-minute activity rule reads against the real clock. */
const ago = (min) => new Date(NOW - min * 60_000);

const STATES = Object.freeze(['queued', 'working', 'waiting', 'parked', 'done', 'failed', 'stopped']);

/**
 * The old wire word each surface reported (`wireStatusOf` before LIN-4620, `statusWordOf` after), read in the new vocabulary. Used only when a surface
 * does not report `stepState` itself, so the fixture measures the old behaviour in the words it is judged by.
 */
const OLD_WORD_STATE = Object.freeze({
  queued: 'queued',
  taken: 'working',
  done: 'done',
  skipped: 'done',
  failed: 'failed',
  aborted: 'stopped',
  closed: 'stopped',
  blocked: 'waiting',
  cancelled: 'stopped',
  expired: 'stopped'
});

// ─── Row builders (the stored shape: raw history docs, as the store keeps them) ─────────────────────────────

const progress = (step, min, text = 'working on it') => ({ message: text, kind: 'progress', rootItemId: step, timestamp: ago(min) });
const marker = (step, min, text) => ({ message: text, rootItemId: step, timestamp: ago(min) });

/** A delivery that was taken (archived to history with status `taken`). */
function taken(id, { kind = 'custom', dispatched, takenAt = null, feedback = [], ...rest }) {
  const at = takenAt ?? new Date(dispatched.getTime() + 30_000);
  return {
    id,
    status: 'taken',
    kind,
    promptName: kind,
    issueIdentifier: 'LIN-4620',
    issueUrl: null,
    target: 'cli',
    dispatchedAt: dispatched,
    takenAt: at,
    resolvedAt: at,
    feedback,
    ...rest
  };
}

/** A supervisor (autopilot) row: its own run and its own step. */
const supervisor = (id, opts) => taken(id, { kind: 'autopilot', rootItemId: id, sessionGroupId: id, ...opts });
/** A worker the supervisor dispatched: reports to it, in its run, a step of its own. */
const worker = (id, sup, opts) => taken(id, { kind: 'implementation', sessionId: sup, sessionGroupId: sup, rootItemId: id, ...opts });
/** A wake delivered into the supervisor's session. `rootItemId` is its own id until a tagged post reconciles it. */
const wake = (id, sup, opts) => taken(id, { kind: 'wake', followUpTo: sup, sessionId: sup, sessionGroupId: sup, rootItemId: id, ...opts });

const handedOn = (min) => ({ at: ago(min), by: 'closer', reason: 'handed-on' });
const lineageTerminal = (min) => ({ at: ago(min), by: 'closer', reason: 'lineage-terminal' });

// ─── The fixture ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Each case: the stored row, the run it belongs to (its supervisor's id) and the expected step and run state.
 * Rows are listed in dispatch order inside each scenario.
 */
const CASES = [
  // A. LIN-3510's shape. The kick-off's step is {a-sup, a-wake-1, a-wake-2, a-resume}; it ends on a-wake-2's [done].
  { scenario: 'A', run: 'a-sup', step: 'done', runState: 'done',
    row: supervisor('a-sup', { dispatched: ago(70), feedback: [progress('a-sup', 69)], bookkeeping: lineageTerminal(4) }) },
  { scenario: 'A', run: 'a-sup', step: 'done', runState: 'done',
    row: worker('a-survey', 'a-sup', { kind: 'survey-task', dispatched: ago(68), feedback: [progress('a-survey', 67), marker('a-survey', 66, '[done] surveyed')] }) },
  { scenario: 'A', run: 'a-sup', step: 'done', runState: 'done',
    row: wake('a-wake-1', 'a-sup', { dispatched: ago(66), rootItemId: 'a-sup', feedback: [progress('a-sup', 65)], bookkeeping: handedOn(50) }) },
  { scenario: 'A', run: 'a-sup', step: 'done', runState: 'done',
    row: taken('a-resume', { kind: 'custom', dispatched: ago(55), followUpTo: 'a-sup', rootItemId: 'a-sup', sessionGroupId: 'a-sup', feedback: [progress('a-sup', 54)], bookkeeping: lineageTerminal(4) }) },
  { scenario: 'A', run: 'a-sup', step: 'done', runState: 'done',
    row: worker('a-plan', 'a-sup', { kind: 'plan', dispatched: ago(52), feedback: [progress('a-plan', 51), marker('a-plan', 50, '[done] planned')] }) },
  { scenario: 'A', run: 'a-sup', step: 'done', runState: 'done',
    row: wake('a-wake-2', 'a-sup', { dispatched: ago(50), rootItemId: 'a-sup', feedback: [progress('a-sup', 49), marker('a-sup', 5, '[done] Task completed in 64m 17s')] }) },

  // B. A rework after [done]: b-build's step ended, then b-rework was taken into it and is still working.
  { scenario: 'B', run: 'b-build', step: 'working', runState: 'working',
    row: taken('b-build', { kind: 'implementation', dispatched: ago(120), rootItemId: 'b-build', sessionGroupId: 'b-build', feedback: [progress('b-build', 110), marker('b-build', 100, '[done] PR opened')] }) },
  { scenario: 'B', run: 'b-build', step: 'working', runState: 'working',
    row: taken('b-rework', { kind: 'custom', dispatched: ago(30), followUpTo: 'b-build', rootItemId: 'b-build', sessionGroupId: 'b-build', feedback: [progress('b-build', 5, 'addressing review')] }) },

  // C. A wake not yet tagged: c-wake was taken into c-sup's session and has posted nothing, so its doc-level
  //    rootItemId is still its own id. The closer already stamped c-sup handed-on.
  { scenario: 'C', run: 'c-sup', step: 'working', runState: 'working',
    row: supervisor('c-sup', { dispatched: ago(60), feedback: [progress('c-sup', 59)], bookkeeping: handedOn(19) }) },
  { scenario: 'C', run: 'c-sup', step: 'done', runState: 'working',
    row: worker('c-worker', 'c-sup', { dispatched: ago(58), feedback: [progress('c-worker', 40), marker('c-worker', 21, '[done] built')] }) },
  { scenario: 'C', run: 'c-sup', step: 'working', runState: 'working',
    row: wake('c-wake', 'c-sup', { dispatched: ago(21), takenAt: ago(19), feedback: [] }) },

  // D1. Two workers under one supervisor; the supervisor's step ended on its wake, d-worker-2 is still active.
  { scenario: 'D1', run: 'd-sup', step: 'done', runState: 'working',
    row: supervisor('d-sup', { dispatched: ago(90), feedback: [progress('d-sup', 89)] }) },
  { scenario: 'D1', run: 'd-sup', step: 'done', runState: 'working',
    row: worker('d-worker-1', 'd-sup', { dispatched: ago(88), feedback: [progress('d-worker-1', 60), marker('d-worker-1', 30, '[done] first half')] }) },
  { scenario: 'D1', run: 'd-sup', step: 'working', runState: 'working',
    row: worker('d-worker-2', 'd-sup', { dispatched: ago(87), feedback: [progress('d-worker-2', 3, 'still building')] }) },
  { scenario: 'D1', run: 'd-sup', step: 'done', runState: 'working',
    row: wake('d-wake', 'd-sup', { dispatched: ago(30), rootItemId: 'd-sup', feedback: [progress('d-sup', 28), marker('d-sup', 10, '[done] all workers dispatched')] }) },

  // D2. The supervisor ended; e-worker-2 went quiet 90 minutes ago without an end: the run is done and the quiet
  //     worker reads stopped, never working.
  { scenario: 'D2', run: 'e-sup', step: 'done', runState: 'done',
    row: supervisor('e-sup', { dispatched: ago(200), feedback: [progress('e-sup', 199), marker('e-sup', 40, '[done] finished')] }) },
  { scenario: 'D2', run: 'e-sup', step: 'done', runState: 'done',
    row: worker('e-worker-1', 'e-sup', { dispatched: ago(190), feedback: [marker('e-worker-1', 60, '[done] first half')] }) },
  { scenario: 'D2', run: 'e-sup', step: 'stopped', runState: 'done',
    row: worker('e-worker-2', 'e-sup', { dispatched: ago(189), feedback: [progress('e-worker-2', 90, 'started')] }) }
];

// ─── The two surfaces, over ONE real store ─────────────────────────────────────────────────────────────────

function buildApps(store) {
  const dispatch = express();
  dispatch.use((req, res, next) => { req.session = { accountId: 'acct-1' }; next(); });
  dispatch.use(createDispatchRoutes({
    dispatchQueueStore: store,
    dispatchTokenStore: {},
    workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: URL_KEY }; next(); },
    userPreferencesStore: {},
    workspaceOwnerCheck: async () => ({ status: 'owner' }),
    proxyTokenStore: {}
  }));

  const proxy = express();
  proxy.use(express.json());
  proxy.use(createProxyRoutes({
    proxyTokenStore: {
      validateToken: async () => ({ tokenId: 't1', urlKey: URL_KEY, label: 'test', scope: 'read', createdBy: 'u1' })
    },
    proxyEventStore: { recordEvent: async () => {} },
    resolveWorkspaceAccess: async () => ({ token: 'test-token', reason: 'ok' }),
    getWorkspaceAccessToken: async () => 'test-token',
    getWorkspaceOpenRouterKey: async () => null,
    agentStatusStore: {},
    dispatchQueueStore: store,
    workspaceFromUrl: (req, res, next) => next(),
    freeTierStore: { tryUse: async () => ({ allowed: true }) }
  }));
  return { dispatch, proxy };
}

async function call(app, path) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { Authorization: 'Bearer anything' } });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

/** Each surface's items by row id, with the old word it reported. */
const SURFACES = {
  proxy: { path: '/api/proxy/dispatch?limit=100', app: 'proxy', oldWord: (item) => item.status },
  dispatchPage: { path: `/workspace/${URL_KEY}/api/dispatch/history?limit=100`, app: 'dispatch', oldWord: (item) => item.outcome },
  // One read per delivery (`perRow`): the single read must agree with the list (a handed-on row read closed here).
  proxySingle: { perRow: (id) => `/api/proxy/dispatch/${id}`, app: 'proxy', oldWord: (item) => item.status }
};

/** A surface's step state for an item: its own `stepState`, else its old word translated. */
function stepStateOf(surface, item) {
  if (item.stepState !== undefined) return item.stepState;
  return OLD_WORD_STATE[SURFACES[surface].oldWord(item)] ?? `unknown word ${JSON.stringify(SURFACES[surface].oldWord(item))}`;
}

/** A surface's run state for an item: its own `runState`, else the state that surface gives the run's supervisor row. */
function runStateOf(surface, item, items, runId) {
  if (item.runState !== undefined) return item.runState;
  const sup = items.get(runId);
  return sup ? stepStateOf(surface, sup) : 'no supervisor row';
}

async function readSurfaces() {
  const store = await seededStore({ history: structuredClone(CASES.map(c => c.row)), urlKey: URL_KEY });
  const apps = buildApps(store);
  const read = {};
  for (const [name, s] of Object.entries(SURFACES)) {
    if (s.perRow) {
      read[name] = new Map();
      for (const c of CASES) {
        const { status, body } = await call(apps[s.app], s.perRow(c.row.id));
        assert.equal(status, 200, `${name} ${c.row.id} answered ${status}: ${JSON.stringify(body)}`);
        read[name].set(body.id, body);
      }
      continue;
    }
    const { status, body } = await call(apps[s.app], s.path);
    assert.equal(status, 200, `${name} answered ${status}: ${JSON.stringify(body)}`);
    read[name] = new Map(body.items.map(i => [i.id, i]));
  }
  return read;
}

// ─── The witnesses ──────────────────────────────────────────────────────────────────────────────────────────

test('the fixture only uses the vocabulary\'s states', () => {
  for (const c of CASES) {
    assert.ok(STATES.includes(c.step), `${c.row.id}: ${c.step}`);
    assert.ok(STATES.includes(c.runState), `${c.row.id}: ${c.runState}`);
  }
});

for (const scenario of [...new Set(CASES.map(c => c.scenario))]) {
  const cases = CASES.filter(c => c.scenario === scenario);
  describe(`scenario ${scenario}: the proxy API and the Dispatch page give each delivery the rule's state`, () => {
    test('step state, per delivery, on both surfaces', async () => {
      const read = await readSurfaces();
      const got = {};
      const want = {};
      for (const c of cases) {
        for (const surface of Object.keys(SURFACES)) {
          const item = read[surface].get(c.row.id);
          assert.ok(item, `${surface} lists ${c.row.id}`);
          got[`${surface} ${c.row.id}`] = stepStateOf(surface, item);
          want[`${surface} ${c.row.id}`] = c.step;
        }
      }
      assert.deepEqual(got, want);
    });

    test('run state, per delivery, on both surfaces', async () => {
      const read = await readSurfaces();
      const got = {};
      const want = {};
      for (const c of cases) {
        for (const surface of Object.keys(SURFACES)) {
          got[`${surface} ${c.row.id}`] = runStateOf(surface, read[surface].get(c.row.id), read[surface], c.run);
          want[`${surface} ${c.row.id}`] = c.runState;
        }
      }
      assert.deepEqual(got, want);
    });
  });
}

test('the surfaces agree with each other on every delivery (step and run state, and the status word)', async () => {
  const read = await readSurfaces();
  for (const c of CASES) {
    const p = read.proxy.get(c.row.id);
    for (const other of ['dispatchPage', 'proxySingle']) {
      const d = read[other].get(c.row.id);
      assert.equal(stepStateOf('proxy', p), stepStateOf(other, d), `${c.row.id}: step state, proxy vs ${other}`);
      assert.equal(runStateOf('proxy', p, read.proxy, c.run), runStateOf(other, d, read[other], c.run), `${c.row.id}: run state, proxy vs ${other}`);
      assert.equal(SURFACES.proxy.oldWord(p), SURFACES[other].oldWord(d), `${c.row.id}: status word, proxy vs ${other}`);
    }
  }
});

test('a finished run shows no delivery as working (scenarios A and D2)', async () => {
  const read = await readSurfaces();
  for (const c of CASES.filter(x => x.runState === 'done')) {
    for (const surface of Object.keys(SURFACES)) {
      assert.notEqual(stepStateOf(surface, read[surface].get(c.row.id)), 'working', `${surface} ${c.row.id}`);
    }
  }
});

test('the fields themselves: both surfaces report stepState and runState on every delivery', async () => {
  const read = await readSurfaces();
  for (const surface of Object.keys(SURFACES)) {
    for (const c of CASES) {
      const item = read[surface].get(c.row.id);
      assert.ok(STATES.includes(item.stepState), `${surface} ${c.row.id}: stepState ${JSON.stringify(item.stepState)}`);
      assert.ok(STATES.includes(item.runState), `${surface} ${c.row.id}: runState ${JSON.stringify(item.runState)}`);
    }
  }
});
