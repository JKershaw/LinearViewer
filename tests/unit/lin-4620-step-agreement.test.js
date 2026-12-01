/**
 * LIN-4620 (P1 of LIN-4617): the agreement fixture. For one set of runs, every surface reports the same
 * step state and run state for every delivery, and that state is the one the rule in
 * `docs/architecture/runs-and-steps.md` gives.
 *
 * Surfaces covered here (P1): the proxy API's list (`GET /api/proxy/dispatch`) and single read
 * (`GET /api/proxy/dispatch/:id`), and the Dispatch page's history (`GET /workspace/:urlKey/api/dispatch/history`). P2 to P4 add the Live console, the run, task, Home and
 * Runs pages, the observer, the closer, the KPIs and the records to this same fixture.
 *
 * LIN-4623 (P4) adds the observer (`classifyLoop` over the real Loop read, lib/observer-sweep.js) and the ticket closer
 * (`closerCandidates`, lib/ticket-close-closer.js), read from the same store. They answer in their own words (a census
 * lane; a row to close or not), so they are judged on what those words claim: the observer says a delivery's work has
 * ended (`terminal`, `resolved`) exactly when the rule says its step has, and a finished run shows no lane as working or
 * waiting; the closer never selects a delivery whose step, by its own stored state, has ended. It also adds the KPIs
 * (`groupDispatchLineages`: a lineage's outcome is its step's stored outcome in the KPI words) and the pass records (the
 * run-records seam ends a run exactly when the post is its step's end), follow-up force (forced exactly when the step has
 * ended) and run liveness (the press-time disposition reads the step).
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
import { getLoopsForWorkspace } from '../../lib/pipeline-loops.js';
import { classifyLoop } from '../../lib/observer-sweep.js';
import { computeSupersededLoopIds } from '../../lib/loop-supersede.js';
import { closerCandidates } from '../../lib/ticket-close-closer.js';
import { groupDispatchLineages } from '../../lib/dispatch-lineage.js';
import { createRunRecords } from '../../lib/run-records.js';
import { stepKeyOf, stepsAfterEntry } from '../../lib/step-state.js';
import { followUpForLoop } from '../../lib/follow-up-dispatch.js';
import { resolveDisposition, runLoopFactsOf } from '../../lib/run-liveness.js';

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

// ─── LIN-4623 (P4): the observer and the ticket closer, over the same store ───────────────────────────────────

/** The Loops the observer and the closer read: the real Loop read over the same store (lean, as the sweep reads). */
async function readLoops() {
  const store = await seededStore({ history: structuredClone(CASES.map(c => c.row)), urlKey: URL_KEY });
  const loops = await getLoopsForWorkspace(URL_KEY, { lean: true, dispatchStore: store, agentStatusStore: { listStatus: async () => ({ items: [] }) } });
  return new Map(loops.map(l => [l.loopId, l]));
}

const ENDED_STEP = new Set(['done', 'failed', 'stopped']);
const ENDED_LANE = new Set(['terminal', 'resolved']);
/** A delivery whose session moved on to a later delivery of its step: done with, whatever its step's state. */
const handedOnRow = (c) => c.row.bookkeeping?.reason === 'handed-on';

describe('LIN-4623: the observer reads the rule (classifyLoop over the Loop read)', () => {
  test('the observer says a delivery\'s work ended exactly when the rule says its step ended', async () => {
    const loops = await readLoops();
    const superseded = computeSupersededLoopIds([...loops.values()]);
    const got = {};
    const want = {};
    for (const c of CASES) {
      const loop = loops.get(c.row.id);
      assert.ok(loop, `the Loop read lists ${c.row.id}`);
      const lane = classifyLoop(loop, { superseded, now: NOW });
      got[c.row.id] = ENDED_LANE.has(lane) ? 'ended' : 'not ended';
      want[c.row.id] = ENDED_STEP.has(c.step) || handedOnRow(c) ? 'ended' : 'not ended';
    }
    assert.deepEqual(got, want);
  });

  test('the observer\'s ended lane is the rule\'s outcome: terminal for done or failed, never for a step that is not ended', async () => {
    const loops = await readLoops();
    const superseded = computeSupersededLoopIds([...loops.values()]);
    for (const c of CASES) {
      const lane = classifyLoop(loops.get(c.row.id), { superseded, now: NOW });
      if (c.step === 'done' || c.step === 'failed') assert.equal(lane, 'terminal', `${c.row.id}: a ${c.step} step is terminal`);
      if (!ENDED_STEP.has(c.step)) assert.notEqual(lane, 'terminal', `${c.row.id}: a ${c.step} step is not terminal`);
    }
  });

  test('a finished run shows no delivery as working or waiting on the observer (scenarios A and D2)', async () => {
    const loops = await readLoops();
    const superseded = computeSupersededLoopIds([...loops.values()]);
    for (const c of CASES.filter(x => x.runState === 'done')) {
      const lane = classifyLoop(loops.get(c.row.id), { superseded, now: NOW });
      assert.ok(!['working', 'silent', 'blocked'].includes(lane), `${c.row.id} reads ${lane}`);
    }
  });

  test('sibling isolation (LIN-1469 I1, LIN-1468): a worker\'s [done] never ends its still-active sibling (D1)', async () => {
    const loops = await readLoops();
    const superseded = computeSupersededLoopIds([...loops.values()]);
    assert.equal(classifyLoop(loops.get('d-worker-1'), { superseded, now: NOW }), 'terminal');
    assert.equal(classifyLoop(loops.get('d-worker-2'), { superseded, now: NOW }), 'working');
  });
});

describe('LIN-4623: the ticket closer reads the rule (closerCandidates over the Loop read)', () => {
  test('the closer never selects a delivery whose step, by its stored state, has ended', async () => {
    const loops = await readLoops();
    const { rows } = closerCandidates({ loops: [...loops.values()], now: NOW });
    const selected = new Set(rows.map(r => r.loopId));
    const wrong = CASES.filter(c => selected.has(c.row.id) && ENDED_STEP.has(loops.get(c.row.id).storedStepState)).map(c => c.row.id);
    assert.deepEqual(wrong, [], 'rows of ended steps selected for closing');
    // And every row the rule reads as ended is out of the selection: the kick-off whose step ended on a wake's [done]
    // (A) and the supervisor whose step ended on its wake while its own row posted no end (D1) included.
    for (const id of ['a-sup', 'a-resume', 'd-sup', 'e-sup', 'b-build']) assert.ok(!selected.has(id), `${id} is not selected`);
  });

  test('the closer still selects the quiet unfinished worker left under an ended run, so its stored state follows (D2)', async () => {
    const loops = await readLoops();
    const { rows } = closerCandidates({ loops: [...loops.values()], now: NOW });
    assert.ok(rows.some(r => r.loopId === 'e-worker-2'), 'e-worker-2 (stored working, shown stopped, quiet 90 minutes) is closed');
  });
});

// ─── LIN-4623 (P4): the KPIs and the pass records, over the same fixture ──────────────────────────────────────

/** The KPI word (`groupDispatchLineages`, lib/dispatch-lineage.js) a step's stored status word stands for. */
const KPI_WORD_OF_STATUS = Object.freeze({ done: 'done', skipped: 'skipped', failed: 'failed', aborted: 'aborted', closed: 'aborted' });

describe('LIN-4623: the KPIs read the rule (groupDispatchLineages over the fixture rows)', () => {
  test('each lineage\'s KPI outcome is its step\'s stored outcome, in the KPI words (null for a step that has not ended)', async () => {
    const read = await readSurfaces();
    const lineages = groupDispatchLineages(CASES.map(c => ({ ...structuredClone(c.row), _id: c.row.id })));
    const got = {};
    const want = {};
    for (const c of CASES) {
      const key = String(stepKeyOf(c.row));
      got[c.row.id] = lineages.get(key)?.status ?? null;
      // The proxy's status word is the step's STORED state's word (statusWordOf): the rule's answer for the row.
      want[c.row.id] = KPI_WORD_OF_STATUS[read.proxy.get(c.row.id).status] ?? null;
    }
    assert.deepEqual(got, want);
  });

  test('a rework after [done] counts as not ended, and the kick-off whose step ended on a wake counts as done', () => {
    const lineages = groupDispatchLineages(CASES.map(c => ({ ...structuredClone(c.row), _id: c.row.id })));
    assert.equal(lineages.get('b-build').status, null, 'B: the step is working again, so it is not a done lineage');
    assert.equal(lineages.get('a-sup').status, 'done', 'A: the kick-off\'s step ended on its last wake\'s [done]');
    assert.equal(lineages.get('d-sup').status, 'done', 'D1: the supervisor\'s step ended on its wake, not on its own row');
  });
});

/** The pass-record end each fixture row's last entry makes, when that entry is an end marker: the rule's answer. */
const RUN_END = Object.freeze({
  'a-survey': 'done', 'a-plan': 'done', 'a-wake-2': 'done',
  // B: the build's [done] is not its step's end any more: a rework was taken after it, so the step is working.
  'b-build': null,
  'c-worker': 'done', 'd-worker-1': 'done', 'd-wake': 'done', 'e-sup': 'done', 'e-worker-1': 'done'
});

describe('LIN-4623: the pass records read the rule (the run-records seam over the fixture rows)', () => {
  test('a row\'s run ends on its last end marker exactly when that marker is its step\'s end', async () => {
    const store = await seededStore({ history: structuredClone(CASES.map(c => c.row)), urlKey: URL_KEY });
    const ended = new Map();
    const recordsStore = {
      endRun: async (_u, runId, { state }) => { ended.set(runId, state); return { id: runId, state }; },
      carriedOfRun: async () => new Set()
    };
    const seam = createRunRecords({ recordsStore, readRow: async () => null });
    const got = {};
    for (const id of Object.keys(RUN_END)) {
      const doc = await store.historyCollection.findOne({ _id: id, urlKey: URL_KEY });
      const entry = doc.feedback[doc.feedback.length - 1];
      const steps = await stepsAfterEntry([store.collection, store.historyCollection], doc, entry);
      // Each row is read as a stage run of its own (its own run id), so the end the seam makes is visible.
      await seam.onFeedback({ ...doc, kind: 'review', runRecordId: id }, entry, doc.feedback, steps);
      got[id] = ended.get(id) ?? null;
    }
    assert.deepEqual(got, RUN_END);
  });
});

// ─── LIN-4623 (P4): follow-up force and run liveness, over the same fixture ──────────────────────────────────

describe('LIN-4623: follow-up force reads the rule (followUpForLoop over the Loop read)', () => {
  test('a follow-up is forced exactly when the delivery\'s step, as shown in its run, has ended', async () => {
    const loops = await readLoops();
    const got = {};
    const want = {};
    for (const c of CASES) {
      got[c.row.id] = followUpForLoop(loops.get(c.row.id)).force;
      want[c.row.id] = ENDED_STEP.has(c.step);
    }
    assert.deepEqual(got, want);
  });
});

describe('LIN-4623: run liveness reads the rule (runLoopFactsOf over the store\'s step view, then resolveDisposition)', () => {
  test('an ended step is resumable within the record window, a step waiting on a person is resumable, a working one is mid-turn', async () => {
    const store = await seededStore({ history: structuredClone(CASES.map(c => c.row)), urlKey: URL_KEY });
    const got = {};
    const want = {};
    for (const c of CASES) {
      const doc = await store.historyCollection.findOne({ _id: c.row.id, urlKey: URL_KEY });
      const view = await store.stepViewOfId(URL_KEY, c.row.id);
      const facts = runLoopFactsOf(doc, { storedState: view.storedState, status: view.status, completedAt: view.completedAt });
      got[c.row.id] = resolveDisposition(facts, { now: new Date(NOW) });
      // The step's own stored state (not the run's view): e-worker-2 is stored working (quiet), so it reads mid-turn. A row
      // with a stamp of its own has no live writer and ages from the stamp (resolveDisposition's stamp clause, LIN-3364):
      // c-sup, stamped handed-on, is resumable though its step works on in c-wake.
      const stored = view.storedState;
      want[c.row.id] = ENDED_STEP.has(stored) || stored === 'waiting' || doc.bookkeeping ? 'resumable' : (stored === 'working' || stored === 'parked') ? 'mid-turn' : 'indeterminate';
    }
    assert.deepEqual(got, want);
    assert.equal(got['b-build'], 'mid-turn', 'B: the build\'s own [done] is not its step\'s end: a rework is working, so it is mid-turn');
  });
});
