/**
 * LIN-4620 (P1 of LIN-4617): the agreement fixture. For one set of runs, every surface reports the same
 * step state and run state for every delivery, and that state is the one the rule in
 * `docs/architecture/runs-and-steps.md` gives.
 *
 * Surfaces covered here (P1): the proxy API's list (`GET /api/proxy/dispatch`) and single read
 * (`GET /api/proxy/dispatch/:id`), and the Dispatch page's history (`GET /workspace/:urlKey/api/dispatch/history`).
 * P2 (LIN-4621) adds the Live console's lanes, events and timeline (`GET /workspace/:urlKey/api/live-console/events`,
 * the section at the end of this file). P3 and P4 add the run, task, Home and
 * Runs pages, the observer, the closer, the KPIs and the records to this same fixture.
 *
 * LIN-4623 (P4) adds the observer (`classifyLoop` over the real Loop read, lib/observer-sweep.js) and the ticket closer
 * (`closerCandidates`, lib/ticket-close-closer.js), read from the same store. They answer in their own words (a census
 * lane; a row to close or not), so they are judged on what those words claim: the observer says a delivery's work has
 * ended (`terminal`, `resolved`) exactly when the rule says its step has, and a finished run shows no lane as working or
 * waiting; the closer never selects a delivery whose step, by its own stored state, has ended. It also adds the KPIs
 * (`groupDispatchLineages`: a lineage's outcome is its step's stored outcome in the KPI words) and the pass records (the
 * run-records seam ends a run exactly when the post is its step's end), follow-up force (forced exactly when the step has
 * ended) and run liveness (the press-time disposition reads the step). Its section follows P2's. LIN-4623's beat 3 adds
 * the liveness detectors' wait state (`computeWait`, the closed stamp included), run-loop-state (`isTerminalLoop`,
 * `enrichLoop`, `sessionIsTerminal`), the effort read-out's row outcome, the stage selector's recent runs
 * (lib/recent-runs.js) and the ship biscuit's session beats (lib/ship-biscuit.js).
 *
 * P3 (LIN-4622) surfaces, at the end of this file: the run page (its view model, `buildRunViewOverRecords` over the run
 * read `getRunsForIssues`, the read the page's route makes), each delivery's step state and its run's state; the task
 * page (`buildTaskPageModel` over `getLoopsForIssue` with `steps`, the loader's read), each session's state and word; and
 * the task timeline, which draws a lane running from the page's open sessions (LIN-4405); the Runs page (its card,
 * `buildSessionPayload` over the lean run read `getRunsForWorkspace`): the run's state and word, and each run segment's;
 * and Home (`buildRowStates` over the lean workspace read with `steps`): the task's row says what its run is doing. These
 * pages read by task, so each scenario is filed under its own task (`rowsOnScenarioTasks`).
 *
 * Each surface reports, per delivery (row), `stepState` and `runState`, words from the vocabulary:
 * queued, working, waiting, parked, done, failed, stopped. Before the rule landed the surfaces reported only
 * the old wire word (`status` on the proxy, `outcome` on the page), so `stateOf` reads the new field when it is
 * there and otherwise translates the old word (`OLD_WORD_STATE`), and a run's state falls back to its supervisor
 * row's, which is the most a reader could do before. That keeps the witness a test of BEHAVIOUR on the old
 * code, not of a missing field; the one test that asks for the fields themselves says so in its name.
 *
 * The fixture lives in `tests/fixtures/step-agreement-cases.js` (moved there unchanged by LIN-4622, so later pieces read
 * the same rows). The four scenarios the plan names (plan-b20c4900):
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
import { createLiveConsoleRoutes } from '../../routes/live-console.js';
import { membership } from '../../lib/step-state.js';
import { NO_REQUEST_RECORDS } from '../fixtures/request-usage-loader.js';
import { seededStore } from '../fixtures/dispatch-list-store.js';
import { URL_KEY, STATES, OLD_WORD_STATE, CASES, NOW, SCENARIO_TASKS, ago, rowsOnScenarioTasks } from '../fixtures/step-agreement-cases.js';
import { getRunsForIssues, getRunsForWorkspace, getLoopsForIssue, getLoopsForWorkspace } from '../../lib/pipeline-loops.js';
import { buildRowStates } from '../../lib/task-page-loader.js';
import { buildSessionPayload } from '../../routes/dashboard-feed.js';
import { buildTaskPageModel } from '../../lib/task-page-loader.js';
import { openItemIdsOf, openStatesOf, taskTimeline } from '../../lib/task-timeline.js';
import { enrichLoop } from '../../lib/run-loop-state.js';
import { deriveSessionWaiting } from '../../routes/dashboard-session-state.js';
import { STAGE_STATE_WORD } from '../../lib/run-view.js';
import { buildRunViewOverRecords } from '../../lib/run-view.js';
import { STEP_STATE_WORDS } from '../../lib/step-state.js';
import { classifyLoop } from '../../lib/observer-sweep.js';
import { computeSupersededLoopIds } from '../../lib/loop-supersede.js';
import { closerCandidates } from '../../lib/ticket-close-closer.js';
import { groupDispatchLineages } from '../../lib/dispatch-lineage.js';
import { createRunRecords } from '../../lib/run-records.js';
import { stepKeyOf, stepsAfterEntry } from '../../lib/step-state.js';
import { followUpForLoop } from '../../lib/follow-up-dispatch.js';
import { resolveDisposition, runStepOf } from '../../lib/run-liveness.js';
import { waitStateOf } from '../../lib/liveness-detectors.js';
import { isTerminalLoop, sessionIsTerminal } from '../../lib/run-loop-state.js';
import { normalizeDispatchRow, computeEffortReadout } from '../../lib/effort-readout.js';
import { stageRuns, WAITING_ON_A_PERSON } from '../../lib/recent-runs.js';
import { buildEditionModel } from '../../lib/ship-biscuit.js';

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

// ─── P3 (LIN-4622): the run page ───────────────────────────────────────────────────────────────────────────────

/** The run page's step state and run state for every delivery: the view the route renders, over the run read it makes. */
async function readRunPage() {
  const dispatchStore = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
  const runs = await getRunsForIssues(URL_KEY, { dispatchStore, agentStatusStore: { listStatus: async () => ({ items: [] }) } }, Object.values(SCENARIO_TASKS));
  const read = new Map();
  for (const run of runs) {
    const view = buildRunViewOverRecords(run, { now: NOW, records: [] });
    for (const step of view.steps) for (const loop of step.loops) read.set(loop.loopId, { stepState: step.state, runState: view.runState, words: step.words });
  }
  return read;
}

test('the run page gives every delivery the rule\'s step state and run state (LIN-4622)', async () => {
  const read = await readRunPage();
  const got = {};
  const want = {};
  for (const c of CASES) {
    const item = read.get(c.row.id);
    assert.ok(item, `the run page shows ${c.row.id}`);
    got[c.row.id] = `${item.stepState} / ${item.runState}`;
    want[c.row.id] = `${c.step} / ${c.runState}`;
  }
  assert.deepEqual(got, want);
});

test('the run page agrees with the proxy API on every delivery, and words each step from STATE_WORDS (LIN-4622)', async () => {
  const [page, surfaces] = await Promise.all([readRunPage(), readSurfaces()]);
  for (const c of CASES) {
    const p = surfaces.proxy.get(c.row.id);
    assert.equal(page.get(c.row.id).stepState, p.stepState, `${c.row.id}: step state, run page vs proxy`);
    assert.equal(page.get(c.row.id).runState, p.runState, `${c.row.id}: run state, run page vs proxy`);
    assert.equal(page.get(c.row.id).words, STEP_STATE_WORDS[c.step], `${c.row.id}: the step's word`);
  }
});

// ─── P3 (LIN-4622): the task page and the task timeline ─────────────────────────────────────────────────────────

/** The step state each task-page session state stands for (the page keeps how a step stopped; all of them are stopped). */
const STEP_OF_SESSION = Object.freeze({ queued: 'queued', running: 'working', waiting: 'waiting', done: 'done', failed: 'failed', aborted: 'stopped', closed: 'stopped', cancelled: 'stopped', expired: 'stopped', stopped: 'stopped' });

/** Each delivery's task-page session (state, word) and whether its task timeline lane draws it running. */
async function readTaskPage() {
  const dispatchStore = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
  const deps = { dispatchStore, agentStatusStore: { listStatus: async () => ({ items: [] }) } };
  const read = new Map();
  for (const identifier of Object.values(SCENARIO_TASKS)) {
    const loops = await getLoopsForIssue(URL_KEY, identifier, { ...deps, horizon: 'all', noPrompt: true, steps: true });
    const model = buildTaskPageModel({ identifier, loops, enrichLoop, deriveSessionWaiting, now: new Date(NOW) });
    // The timeline over one lane per step, as the cost read gives it, with the page's open sessions (LIN-4405).
    const steps = new Map();
    for (const l of loops) { const k = l.lineageId ?? l.loopId; if (!steps.has(k)) steps.set(k, []); steps.get(k).push(l); }
    const sessions = [...steps].map(([rootItemId, ls]) => ({ rootItemId, kind: ls[0].kind, dispatches: ls.map(l => ({ itemId: l.loopId, kind: l.kind, dispatchedAt: l.dispatchedAt, requests: 0 })) }));
    const timeline = taskTimeline({ sessions, openItemIds: openItemIdsOf(model), openStates: openStatesOf(model), now: new Date(NOW) });
    const laneOf = new Map();
    for (const lane of timeline.lanes) for (const [k, ls] of steps) if (k === lane.id) for (const l of ls) laneOf.set(l.loopId, lane);
    for (const sess of model.sessions) {
      const lane = laneOf.get(sess.loopId);
      read.set(sess.loopId, { state: STEP_OF_SESSION[sess.state] ?? `unknown ${sess.state}`, word: STAGE_STATE_WORD[sess.state], laneRunning: lane ? lane.state === 'running' : null, laneState: lane ? lane.stepState : null });
    }
  }
  return read;
}

test('the task page gives every delivery the rule\'s step state, worded from STATE_WORDS (LIN-4622)', async () => {
  const read = await readTaskPage();
  const got = {};
  const want = {};
  for (const c of CASES) {
    const item = read.get(c.row.id);
    assert.ok(item, `the task page shows ${c.row.id}`);
    got[c.row.id] = `${item.state} / ${item.word}`;
    want[c.row.id] = `${c.step} / ${STEP_STATE_WORDS[c.step]}`;
  }
  assert.deepEqual(got, want);
});

test('the task timeline draws a lane running exactly when its step is unfinished, and never under a finished run (LIN-4622)', async () => {
  const read = await readTaskPage();
  const got = {};
  const want = {};
  for (const c of CASES) {
    const item = read.get(c.row.id);
    got[c.row.id] = `${item.laneRunning}${item.laneRunning ? ` ${item.laneState}` : ''}`;
    const unfinished = !['done', 'failed', 'stopped'].includes(c.step);
    want[c.row.id] = `${unfinished}${unfinished ? ` ${c.step}` : ''}`;
  }
  assert.deepEqual(got, want);
  for (const c of CASES.filter(x => x.runState === 'done')) assert.equal(read.get(c.row.id).laneRunning, false, `${c.row.id}: a finished run draws no running lane`);
});

// ─── P3 (LIN-4622): the Runs page and Home ──────────────────────────────────────────────────────────────────────

/** The Runs page's card for every run, and each delivery's run, from the lean run read the feed makes. */
async function readRunsPage() {
  const dispatchStore = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
  const cards = new Map();
  const runOf = new Map();
  for (const run of await getRunsForWorkspace(URL_KEY, { dispatchStore, agentStatusStore: { listStatus: async () => ({ items: [] }) }, lean: true })) {
    cards.set(run.sessionId, buildSessionPayload(run, { urlKey: URL_KEY, name: URL_KEY }));
    for (const loop of run.loops) runOf.set(loop.loopId, run.sessionId);
  }
  return { cards, runOf };
}

test('the Runs page and the run page put every delivery in the same run (LIN-4622)', async () => {
  const [{ runOf }, page] = await Promise.all([readRunsPage(), readRunPage()]);
  for (const c of CASES) assert.equal(runOf.get(c.row.id), c.run, `${c.row.id}: the Runs page's run`);
  assert.equal(page.size, CASES.length, 'the run page shows every delivery');
});

test('the Runs page card says the rule\'s run state, worded from STATE_WORDS; a finished run is terminal and never waiting (LIN-4622)', async () => {
  const { cards } = await readRunsPage();
  const got = {};
  const want = {};
  for (const c of CASES) {
    const card = cards.get(c.run);
    got[c.run] = { runState: card.runState, terminal: card.terminal, waiting: card.waiting };
    want[c.run] = { runState: c.runState, terminal: ['done', 'failed', 'stopped'].includes(c.runState), waiting: false };
    // The word is the run state's, except where the card is idle (a recency flag on an unfinished run, 15 minutes).
    if (card.status === 'stale') assert.ok(!card.terminal, `${c.run}: only an unfinished run is idle`);
    else assert.equal(card.stateWords, STEP_STATE_WORDS[c.runState], `${c.run}: the card's word`);
  }
  assert.deepEqual(got, want);
});

test('every run segment on the Runs page says its step\'s state as its run shows it; none runs under a finished run (LIN-4622)', async () => {
  const { cards } = await readRunsPage();
  const words = new Map();
  for (const card of cards.values()) for (const r of card.runs) words.set(r.loopId, r.words);
  for (const c of CASES) {
    if (!words.has(c.row.id)) continue; // the card's anchor is the card itself, not a segment
    assert.equal(words.get(c.row.id), STEP_STATE_WORDS[c.step], `${c.row.id}: its segment`);
    if (c.runState === 'done') assert.notEqual(words.get(c.row.id), STEP_STATE_WORDS.working, `${c.row.id}: nothing runs under a finished run`);
  }
});

test('Home says what each task\'s run is doing: running while it works, never running once it has finished (LIN-4622)', async () => {
  const dispatchStore = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
  const loops = await getLoopsForWorkspace(URL_KEY, { dispatchStore, agentStatusStore: { listStatus: async () => ({ items: [] }) }, lean: true, steps: true });
  const got = {};
  const want = {};
  for (const [scenario, identifier] of Object.entries(SCENARIO_TASKS)) {
    const states = buildRowStates({ roots: [{ issue: { identifier, state: { type: 'started' } }, children: [] }], loopsByIdentifier: new Map([[identifier, loops.filter(l => l.issueIdentifier === identifier)]]), enrichLoop, deriveSessionWaiting, now: new Date(NOW) });
    const runState = CASES.find(c => c.scenario === scenario).runState;
    got[scenario] = states.get(identifier).state === 'running';
    want[scenario] = runState === 'working';
  }
  assert.deepEqual(got, want);
});

// ─── P3 (LIN-4622, finding-95168e1e): the stored Runs card reads the rule at read time ─────────────────────────────

/**
 * The Runs page's default feed reads the materialized run docs (`ObservationSessionsStore`, routes/dashboard-feed.js
 * `mergeSessions`), and the summary gate reads the same doc (`getSession`). The run rule reads the clock (a worker quiet
 * for 15 minutes under an ended supervisor reads stopped), and nothing rebuilds a doc as time passes, so the stored card
 * must say what the live card says at the moment it is read, not at the moment it was written. D1, written while
 * d-worker-2 is active and read 30 minutes later: the supervisor's step is done and d-worker-2 has gone quiet, so the run
 * is done and d-worker-2 is stopped, on the stored read as on the live one.
 */
test('the stored Runs card says what the live one says 30 minutes after it was written: D1 is done, d-worker-2 stopped (LIN-4622, finding-95168e1e)', async (t) => {
  const { createMockCollection } = await import('../fixtures/mock-collection.js');
  const { ObservationSessionsStore } = await import('../../lib/observation-sessions-store.js');
  const { sessionIsTerminal } = await import('../../lib/run-loop-state.js');
  const deps = { dispatchStore: await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY }), agentStatusStore: { listStatus: async () => ({ items: [] }) }, lean: true };
  const written = (await getRunsForWorkspace(URL_KEY, deps)).find(r => r.sessionId === 'd-sup');
  assert.equal(written.loops.find(l => l.loopId === 'd-sup').runState, 'working', 'at write time D1 is working');
  const collection = createMockCollection();
  const sessionsStore = new ObservationSessionsStore({ collection });
  assert.equal(await sessionsStore.upsertSession(URL_KEY, written), true);
  // The doc keeps the rule's inputs, never a run state frozen at write time (lib/run-view.js `storedRunOf`).
  const storedLoops = collection._docs.find(d => d.sessionId === 'd-sup').session.loops;
  assert.ok(storedLoops.every(l => !('runState' in l) && !('stepWords' in l) && typeof l.stepState === 'string'), 'the stored doc carries each step state, no run state');

  const realNow = Date.now;
  Date.now = () => realNow() + 30 * 60_000;
  t.after(() => { Date.now = realNow; });
  const live = (await getRunsForWorkspace(URL_KEY, deps)).find(r => r.sessionId === 'd-sup');
  const fromPoint = await sessionsStore.getSession(URL_KEY, 'd-sup');
  const fromFeed = (await sessionsStore.findByWorkspace(URL_KEY)).sessions.find(s => s.sessionId === 'd-sup');
  const read = (s) => {
    const card = buildSessionPayload(s, { urlKey: URL_KEY, name: URL_KEY });
    return { status: card.status, runState: card.runState, terminal: card.terminal, worker2: card.runs.find(r => r.loopId === 'd-worker-2')?.words ?? null, summaryGate: sessionIsTerminal(s) };
  };
  const want = { status: read(live).status, runState: 'done', terminal: true, worker2: STEP_STATE_WORDS.stopped, summaryGate: true };
  assert.deepEqual(read(live), want, 'the live card 30 minutes on');
  assert.deepEqual(read(fromFeed), want, 'the stored card (findByWorkspace, the Runs page feed) 30 minutes on');
  assert.deepEqual(read(fromPoint), want, 'the stored run (getSession, the summary gate) 30 minutes on');
});

// The Dispatched Sessions glyph on Home and Swipe (finding-342e6d4b) is checked over this same fixture in
// tests/unit/lin-4016-sessions-fold-parked.test.js: it loads the browser list (public/sessions.js, a classic script), and
// the classic-loader census (tests/unit/classic-loader-census.test.js) is a ratchet that a new classic suite may not join.

// ─── P2 (LIN-4621): the Live console's lanes, events and timeline ────────────────────────────────────────────
//
// The same fixture, read through the Live console's poll (`GET /workspace/:urlKey/api/live-console/events`) over the
// same real store. A lane is one per task, so each scenario is read as its own task (`liveTask`), on a copy: the rows
// above are unchanged. The proxy list is the reference the Live console must agree with, for each delivery: its step
// state and run state, its step's end (`completedAt`) and its step's last activity (`stepLastActivityAt`).
//
// The Live console is read FIRST, before the proxy, so it cannot lean on a self-heal the proxy read happened to write.

/** The one notion of "recently active" (LIN-4617), spelled here so the witness does not read the constant it tests. */
const RECENT_MS = 15 * 60_000;
const ENDED = new Set(['done', 'failed', 'stopped']);
/** The timeline colour (`outcomeKind`) an ended step takes: never amber. A stopped step is never green either. */
const ENDED_KINDS = Object.freeze({ done: ['done'], failed: ['failed'], stopped: ['info', 'failed'] });
/** The stream moments that announce an end. */
const END_MOMENTS = new Set(['finished', 'failed', 'stopped']);

const liveTask = (scenario) => `LIN-4620-${scenario}`;
const ms = (v) => (v == null ? null : new Date(v).getTime());

function buildLiveApp(store) {
  const app = express();
  app.use(createLiveConsoleRoutes({
    workspaceFromUrl: (req, res, next) => {
      req.workspace = { urlKey: URL_KEY, name: 'Acme' };
      req.session = { workspaces: [{ urlKey: URL_KEY, name: 'Acme' }], features: { liveConsole: true } };
      next();
    },
    agentStatusStore: { listStatus: async () => ({ items: [], total: 0 }) },
    dispatchQueueStore: store,
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({})
  }));
  return app;
}

/** Each step's deliveries (by the rule's membership over the fixture's rows), oldest pickup first. */
function stepsOfFixture() {
  const byId = new Map(CASES.map(c => [c.row.id, c.row]));
  const steps = new Map();
  for (const c of CASES) {
    const step = membership(c.row, id => byId.get(id));
    if (!steps.has(step)) steps.set(step, []);
    steps.get(step).push(c.row);
  }
  for (const rows of steps.values()) rows.sort((a, b) => a.takenAt - b.takenAt);
  return steps;
}

/** The Live console's feed, its timeline by delivery (a bar, or a wake marker folded onto its target's bar), and the proxy's items. */
async function readLive() {
  const rows = CASES.map(c => ({ ...structuredClone(c.row), issueIdentifier: liveTask(c.scenario) }));
  const store = await seededStore({ history: rows, urlKey: URL_KEY });
  const live = await call(buildLiveApp(store), `/workspace/${URL_KEY}/api/live-console/events`);
  assert.equal(live.status, 200, `live console answered ${live.status}: ${JSON.stringify(live.body)}`);
  const proxy = await call(buildApps(store).proxy, '/api/proxy/dispatch?limit=100');
  assert.equal(proxy.status, 200, `proxy answered ${proxy.status}: ${JSON.stringify(proxy.body)}`);
  const timeline = new Map();
  for (const bar of live.body.timeline.rows.flat()) {
    timeline.set(bar.id, { ...bar, marker: false });
    for (const m of bar.wakeMarkers || []) timeline.set(m.id, { ...m, marker: true, on: bar.id });
  }
  return { feed: live.body, timeline, proxy: new Map(proxy.body.items.map(i => [i.id, i])) };
}

/** Minutes before the fixture's now, for readable failure output. */
const minAgo = (v) => (v == null ? v : `${((NOW - v) / 60_000).toFixed(1)}m ago`);

describe('P2 (LIN-4621): the Live console agrees with the rule', () => {
  test('LIN-3510\'s shape (scenario A): the timeline draws no amber bar and no stale tail, every delivery in the step\'s outcome colour', async () => {
    const { timeline } = await readLive();
    const got = {};
    const want = {};
    for (const c of CASES.filter(x => x.scenario === 'A')) {
      const t = timeline.get(c.row.id);
      assert.ok(t, `the timeline draws ${c.row.id}`);
      got[c.row.id] = { colour: t.outcomeKind, stillRunning: t.stillRunning };
      want[c.row.id] = { colour: 'done', stillRunning: false };
    }
    assert.deepEqual(got, want);
  });

  test('LIN-3510\'s shape: each bar ends at the earliest of its own end, its step\'s end and the next delivery picked up in its step', async () => {
    const { timeline } = await readLive();
    // The kick-off's step {a-sup, a-wake-1, a-resume, a-wake-2} ended at a-wake-2's [done], 5 minutes ago. a-sup
    // handed on when a-wake-1 was picked up, a-resume when a-wake-2 was; the two workers end at their own [done].
    const WANT_END = { 'a-sup': ago(65.5), 'a-survey': ago(66), 'a-resume': ago(49.5), 'a-plan': ago(50) };
    const got = {};
    const want = {};
    for (const [id, end] of Object.entries(WANT_END)) {
      const t = timeline.get(id);
      assert.ok(t && !t.marker, `the timeline draws ${id} as a bar`);
      got[id] = minAgo(t.end);
      want[id] = minAgo(end.getTime());
    }
    assert.deepEqual(got, want);
  });

  test('a finished run shows nothing running on the Live console: no lane, no amber bar or wake, no open or stale bar (scenarios A and D2)', async () => {
    const { feed, timeline } = await readLive();
    const finished = CASES.filter(c => c.runState === 'done');
    const tasks = new Set(finished.map(c => liveTask(c.scenario)));
    assert.deepEqual(feed.lanes.filter(l => tasks.has(l.task)).map(l => l.task), [], 'no lane for a finished run');
    const running = finished
      .map(c => ({ id: c.row.id, t: timeline.get(c.row.id) }))
      .filter(({ t }) => !t || t.outcomeKind === 'working' || t.stillRunning !== false)
      .map(({ id, t }) => `${id}: ${t ? `${t.outcomeKind}/${t.stillRunning}` : 'not drawn'}`);
    assert.deepEqual(running, []);
  });

  test('timeline: a delivery whose step has ended takes the step\'s outcome colour, is not running, and its bar ends by the step\'s end', async () => {
    const { timeline, proxy } = await readLive();
    const bad = [];
    for (const c of CASES) {
      const p = proxy.get(c.row.id);
      if (!ENDED.has(p.stepState)) continue;
      const t = timeline.get(c.row.id);
      if (!t) { bad.push(`${c.row.id}: not drawn`); continue; }
      if (!ENDED_KINDS[p.stepState].includes(t.outcomeKind)) bad.push(`${c.row.id}: step ${p.stepState}, colour ${t.outcomeKind}`);
      if (t.stillRunning !== false) bad.push(`${c.row.id}: step ${p.stepState}, stillRunning ${t.stillRunning}`);
      const stepEnd = ms(p.completedAt);
      if (!t.marker && stepEnd != null && (t.end == null || t.end > stepEnd)) bad.push(`${c.row.id}: bar ends ${minAgo(t.end)}, after its step's end ${minAgo(stepEnd)}`);
    }
    assert.deepEqual(bad, []);
  });

  test('timeline: only an unfinished step\'s newest delivery, active in the last 15 minutes, is drawn running; every other bar ends by the next pickup in its step', async () => {
    const { timeline, proxy } = await readLive();
    const now = Date.now();
    const bad = [];
    for (const rows of stepsOfFixture().values()) {
      rows.forEach((row, i) => {
        const t = timeline.get(row.id);
        const p = proxy.get(row.id);
        if (!t) { bad.push(`${row.id}: not drawn`); return; }
        const newest = i === rows.length - 1;
        const recent = ms(p.stepLastActivityAt) != null && now - ms(p.stepLastActivityAt) <= RECENT_MS;
        const shouldRun = newest && !ENDED.has(p.stepState) && recent;
        if (shouldRun && t.stillRunning !== true) bad.push(`${row.id}: the active step's newest delivery reads stillRunning ${t.stillRunning}`);
        if (!shouldRun && t.stillRunning === true) bad.push(`${row.id}: drawn running (step ${p.stepState}, newest ${newest}, last activity ${minAgo(ms(p.stepLastActivityAt))})`);
        if (!newest && !t.marker) {
          const next = ms(rows[i + 1].takenAt);
          if (t.end == null || t.end > next) bad.push(`${row.id}: bar ends ${minAgo(t.end)}, after ${rows[i + 1].id} was picked up ${minAgo(next)}`);
        }
      });
    }
    assert.deepEqual(bad, []);
  });

  test('lanes: one per task whose run is unfinished with a step active in the last 15 minutes, none for a finished or quiet run', async () => {
    const { feed, proxy } = await readLive();
    const now = Date.now();
    const got = {};
    const want = {};
    for (const scenario of [...new Set(CASES.map(c => c.scenario))]) {
      const cases = CASES.filter(c => c.scenario === scenario);
      const runState = proxy.get(cases[0].run).runState;
      const active = cases.some(c => {
        const p = proxy.get(c.row.id);
        return !ENDED.has(p.stepState) && ms(p.stepLastActivityAt) != null && now - ms(p.stepLastActivityAt) <= RECENT_MS;
      });
      const lanes = feed.lanes.filter(l => l.task === liveTask(scenario));
      got[scenario] = lanes.length === 0 ? 'no lane' : lanes.map(l => (l.waiting ? 'waiting' : 'working')).join(',');
      want[scenario] = ENDED.has(runState) || !active ? 'no lane' : (runState === 'waiting' ? 'waiting' : 'working');
    }
    assert.deepEqual(got, want);
  });

  test('events: the newest moment the stream shows for each step agrees with the step\'s state', async () => {
    const { feed, proxy } = await readLive();
    const stepOfRow = new Map();
    for (const [step, rows] of stepsOfFixture()) for (const r of rows) stepOfRow.set(r.id, step);
    const newestByStep = new Map();
    for (const e of feed.events.filter(x => x.derived && stepOfRow.has(x.loopId))) {
      const step = stepOfRow.get(e.loopId);
      const prev = newestByStep.get(step);
      if (!prev || e.ts > prev.ts) newestByStep.set(step, e);
    }
    const got = {};
    const want = {};
    for (const [step, rows] of stepsOfFixture()) {
      const p = proxy.get(rows[rows.length - 1].id);
      const e = newestByStep.get(step);
      const end = ms(p.completedAt);
      got[step] = e ? (END_MOMENTS.has(e.moment) ? `${e.moment} ${minAgo(e.ts)}` : 'not an end') : 'no moment';
      want[step] = p.stepState === 'done' && end != null ? `finished ${minAgo(end)}`
        : p.stepState === 'failed' && end != null ? `failed ${minAgo(end)}`
          : 'not an end';
    }
    assert.deepEqual(got, want);
  });

  test('the fields themselves: every timeline bar and wake marker, every derived event and every lane carries the rule\'s step and run state', async () => {
    const { feed, timeline, proxy } = await readLive();
    const bad = [];
    for (const c of CASES) {
      const p = proxy.get(c.row.id);
      const t = timeline.get(c.row.id);
      if (!t) { bad.push(`timeline ${c.row.id}: not drawn`); continue; }
      if (t.stepState !== p.stepState) bad.push(`timeline ${c.row.id}: stepState ${JSON.stringify(t.stepState)}, proxy ${p.stepState}`);
      if (t.runState !== p.runState) bad.push(`timeline ${c.row.id}: runState ${JSON.stringify(t.runState)}, proxy ${p.runState}`);
    }
    for (const e of feed.events.filter(x => x.derived)) {
      const p = proxy.get(e.loopId);
      if (p && e.stepState !== p.stepState) bad.push(`event ${e.id}: stepState ${JSON.stringify(e.stepState)}, proxy ${p.stepState}`);
      if (p && e.runState !== p.runState) bad.push(`event ${e.id}: runState ${JSON.stringify(e.runState)}, proxy ${p.runState}`);
    }
    for (const lane of feed.lanes) {
      const c = CASES.find(x => liveTask(x.scenario) === lane.task);
      const p = c && proxy.get(c.run);
      if (p && lane.runState !== p.runState) bad.push(`lane ${lane.task}: runState ${JSON.stringify(lane.runState)}, proxy ${p.runState}`);
    }
    assert.deepEqual(bad, []);
  });
});

// finding-c35b61bd (M5): the events surface announces each step's end ONCE, on the step's newest delivery, at the
// step's end; a step that has not ended announces none, though a delivery of it posted its own [done] (scenario B's
// build, before its rework). Before this witness only the newest moment per step was read, so an end repeated on
// every delivery of the step passed.
test('P2 (LIN-4621) events: each ended step\'s end is announced once, on its newest delivery; an unfinished step announces none', async () => {
  const { feed, proxy } = await readLive();
  const stepOfRow = new Map();
  for (const [step, rows] of stepsOfFixture()) for (const r of rows) stepOfRow.set(r.id, step);
  const got = {};
  const want = {};
  for (const [step, rows] of stepsOfFixture()) {
    const newest = rows[rows.length - 1];
    const p = proxy.get(newest.id);
    const end = ms(p.completedAt);
    got[step] = feed.events
      .filter(e => e.derived && END_MOMENTS.has(e.moment) && stepOfRow.get(e.loopId) === step)
      .map(e => `${e.moment} on ${e.loopId} ${minAgo(e.ts)}`);
    want[step] = p.stepState === 'done' && end != null ? [`finished on ${newest.id} ${minAgo(end)}`]
      : p.stepState === 'failed' && end != null ? [`failed on ${newest.id} ${minAgo(end)}`]
        : [];
  }
  assert.deepEqual(got, want);
});

// ─── LIN-4623 (P4): the observer and the ticket closer, over the same store ───────────────────────────────────

/** The Loops the observer and the closer read: the real Loop read over the same store (lean, with each loop's step view, `steps`, as the sweep and the closer read). */
async function readLoops() {
  const store = await seededStore({ history: structuredClone(CASES.map(c => c.row)), urlKey: URL_KEY });
  const loops = await getLoopsForWorkspace(URL_KEY, { lean: true, steps: true, dispatchStore: store, agentStatusStore: { listStatus: async () => ({ items: [] }) } });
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

describe('LIN-4623: run liveness reads the rule (runStepOf over the store\'s step view, then resolveDisposition)', () => {
  test('an ended step is resumable within the record window, a step waiting on a person is resumable, a working one is mid-turn', async () => {
    const store = await seededStore({ history: structuredClone(CASES.map(c => c.row)), urlKey: URL_KEY });
    const got = {};
    const want = {};
    for (const c of CASES) {
      const doc = await store.historyCollection.findOne({ _id: c.row.id, urlKey: URL_KEY });
      const view = await store.stepViewOfId(URL_KEY, c.row.id);
      const step = runStepOf(doc, { storedState: view.storedState, completedAt: view.completedAt });
      got[c.row.id] = resolveDisposition(step, { now: new Date(NOW) });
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

// ─── LIN-4623 (P4, beat 3): the remaining surfaces, over the same fixture ─────────────────────────────────────

/** Every fixture row's step as the store shows it (`stepViewOfId`: `storedState`, `status`, `completedAt`). */
async function storedViews() {
  const store = await seededStore({ history: structuredClone(CASES.map(c => c.row)), urlKey: URL_KEY });
  const views = new Map();
  for (const c of CASES) views.set(c.row.id, await store.stepViewOfId(URL_KEY, c.row.id));
  return { store, views };
}

/** The fixture rows grouped into steps by the one membership rule, as the detectors' `rowsByLineage` holds them. */
function rowsByStep(rows) {
  const byId = new Map(rows.map(r => [r.id, { ...r, _id: r.id }]));
  const out = new Map();
  for (const row of byId.values()) {
    const step = membership(row, (id) => byId.get(id));
    if (step == null) continue;
    if (!out.has(step)) out.set(step, []);
    out.get(step).push(row);
  }
  return { out, stepOf: (id) => membership(byId.get(id), (x) => byId.get(x)) };
}

describe('LIN-4623: computeWait reads the rule (the liveness detectors\' wait state, per step)', () => {
  test('a step reads terminal on the detectors exactly when the rule says it has ended (LIN-3510\'s shape and the sibling workers included)', async () => {
    const { views } = await storedViews();
    const { out, stepOf } = rowsByStep(CASES.map(c => structuredClone(c.row)));
    const got = {};
    const want = {};
    for (const c of CASES) {
      got[c.row.id] = waitStateOf(stepOf(c.row.id), { now: NOW, rowsByLineage: out }).kind === 'terminal';
      want[c.row.id] = ENDED_STEP.has(views.get(c.row.id).storedState);
    }
    assert.deepEqual(got, want);
    assert.equal(got['a-sup'], true, 'A: the kick-off\'s step ended on its last wake\'s [done]');
    assert.equal(got['d-worker-2'], false, 'D1: a sibling worker\'s [done] never ends the still-active worker (LIN-1469 I1)');
  });

  test('the closed stamp: a parked step closed by a closer reads terminal on the detectors and stopped (closed) by the rule', async () => {
    const parked = CASES.map(c => structuredClone(c.row)).map(r => (r.id === 'd-worker-2'
      ? { ...r, feedback: [...r.feedback, { message: '[pending] waiting on CI', rootItemId: 'd-worker-2', timestamp: ago(3) }], bookkeeping: { at: ago(2), by: 'harbour', reason: 'ticket-closed' } }
      : r));
    const { out, stepOf } = rowsByStep(parked);
    assert.equal(waitStateOf(stepOf('d-worker-2'), { now: NOW, rowsByLineage: out }).kind, 'terminal', 'a closed step is not waiting');
    const store = await seededStore({ history: parked, urlKey: URL_KEY });
    const view = await store.stepViewOfId(URL_KEY, 'd-worker-2');
    assert.deepEqual({ state: view.storedState, status: view.status }, { state: 'stopped', status: 'closed' });
    // Control: the same parked step without the stamp is waiting (parked) on the detectors.
    const { out: open } = rowsByStep(parked.map(r => (r.id === 'd-worker-2' ? { ...r, bookkeeping: null } : r)));
    assert.equal(waitStateOf(stepOf('d-worker-2'), { now: NOW, rowsByLineage: open }).kind, 'parked');
  });
});

describe('LIN-4623: run-loop-state reads the rule (isTerminalLoop, enrichLoop, sessionIsTerminal)', () => {
  test('a loop is terminal, and has a completion time, exactly when its step as shown in its run has ended', async () => {
    const loops = await readLoops();
    const got = {};
    const want = {};
    for (const c of CASES) {
      const loop = loops.get(c.row.id);
      got[c.row.id] = { terminal: isTerminalLoop(loop), completed: enrichLoop(loop).completedAt != null };
      want[c.row.id] = { terminal: ENDED_STEP.has(c.step), completed: ENDED_STEP.has(c.step) };
    }
    assert.deepEqual(got, want);
  });

  test('a run is terminal exactly when the rule says its run has ended (A and D2 finished; B, C and D1 still running)', async () => {
    // Each scenario on its own task, as the run pages read them (`rowsOnScenarioTasks`).
    const store = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
    const runs = await getRunsForWorkspace(URL_KEY, { dispatchStore: store, agentStatusStore: { listStatus: async () => ({ items: [] }) } });
    const want = Object.fromEntries(CASES.map(c => [c.run, ENDED_STEP.has(c.runState)]));
    const got = {};
    for (const run of Object.keys(want)) {
      const session = runs.find(s => s.loops.some(l => l.loopId === run));
      assert.ok(session, `the run read holds ${run}`);
      got[run] = sessionIsTerminal(session);
    }
    assert.deepEqual(got, want);
  });
});

describe('LIN-4623: the effort read-out reads the rule (normalizeDispatchRow over the history read with the step view)', () => {
  test('each taken row\'s lifecycle status and end are its step\'s stored word and end', async () => {
    const { store, views } = await storedViews();
    const { items } = await store.listHistory(URL_KEY, { limit: 100, withLineage: true });
    const got = {};
    const want = {};
    for (const item of items) {
      const out = normalizeDispatchRow(item, { isLive: false, step: { status: item.outcome, completedAt: item.stepCompletedAt ?? null } });
      got[item.id] = { status: out.lifecycleStatus, ended: out.completedAt != null };
      const view = views.get(item.id);
      want[item.id] = { status: view.status, ended: view.completedAt != null };
    }
    assert.deepEqual(got, want);
    assert.equal(got['b-build'].status, 'taken', 'B: the build\'s own [done] is not its step\'s end: a rework is working');
  });
});

describe('LIN-4623: the effort read-out picks each row\'s step outcome by the rule (computeEffortReadout, finding-6a151a13)', () => {
  // The read-out's own choice of a row's step (stored outcome, else the rule over the whole corpus read) is only seen
  // through its kind cards: a row whose step has not ended counts under `inFlight`, an ended one does not. A per-row
  // read ([row] alone) would end b-build on its own [done] and leave a-sup, whose step ended on a wake's [done], working.
  const ASOF = new Date(NOW).toISOString();
  const inFlightOf = async (historyRows) => {
    const readout = await computeEffortReadout({ liveRows: [], historyRows, asOf: ASOF, urlKey: URL_KEY, requestSource: NO_REQUEST_RECORDS });
    return Object.fromEntries(readout.perKind.map(k => [k.kind, k.inFlight]));
  };

  test('over the history read with the step view and over raw rows with no outcome, a-sup reads done and b-build reads taken', async () => {
    const { store, views } = await storedViews();
    const { items: withView } = await store.listHistory(URL_KEY, { limit: 100, withLineage: true });
    assert.ok(withView.every(i => i.outcome !== undefined), 'the step view read carries each row\'s outcome');
    const { items: raw } = await store.listHistoryWithBodies(URL_KEY, { limit: 100 });
    assert.ok(raw.length === withView.length && raw.every(i => i.outcome === undefined), 'the read with bodies carries every row, its feedback and no outcome');
    // What the rule says is in flight, per kind: a taken row whose step has not ended.
    const want = {};
    for (const c of CASES) {
      const v = views.get(c.row.id);
      if (v.status === 'taken' && v.completedAt == null) want[c.row.kind] = { taken: (want[c.row.kind]?.taken ?? 0) + 1 };
    }
    assert.equal(views.get('a-sup').completedAt != null, true, 'A: a-sup\'s step ended on a wake\'s [done]');
    assert.equal(views.get('b-build').status, 'taken', 'B: b-build\'s step is a rework still working');
    for (const [shape, rows] of [['with the step view', withView], ['raw rows', raw]]) {
      const got = await inFlightOf(rows);
      for (const kind of ['autopilot', 'implementation', 'custom']) {
        assert.deepEqual(got[kind] ?? {}, want[kind] ?? {}, `${shape}: ${kind} rows in flight are those whose step has not ended`);
      }
      assert.ok(got.implementation.taken >= 1, `${shape}: b-build reads taken`);
    }
  });
});

/** The stage selector's outcome word a step's stored state stands for (lib/recent-runs.js `runFact`). */
const RUN_OUTCOME_OF = (view) => (view.storedState === 'waiting' ? WAITING_ON_A_PERSON
  : ENDED_STEP.has(view.storedState) ? view.status
  : 'running');

describe('LIN-4623: the stage selector\'s recent runs read the rule (stageRuns over the history read with the step view)', () => {
  test('each stage run\'s outcome is its step\'s: running while the step works, else its stored word', async () => {
    const { store, views } = await storedViews();
    const { items } = await store.listHistory(URL_KEY, { limit: 100, withLineage: true });
    const runs = stageRuns(items);
    assert.ok(runs.length >= 5, 'the fixture\'s stage runs (survey, plan, implementation) are read');
    const got = Object.fromEntries(runs.map(r => [r.id, r.outcome]));
    const want = Object.fromEntries(runs.map(r => [r.id, RUN_OUTCOME_OF(views.get(r.id))]));
    assert.deepEqual(got, want);
    assert.equal(got['b-build'], 'running', 'B: a rework after [done] is a running stage, not a done one');
    assert.equal(got['d-worker-2'], 'running', 'D1: the live sibling worker is running whatever its sibling posted');
  });
});

describe('LIN-4623: the ship biscuit reads the rule (buildEditionModel over the run read)', () => {
  test('each session beat\'s state is its loop\'s step state as its run shows it; a finished run never reads as running', async () => {
    const store = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
    const sessions = await getRunsForWorkspace(URL_KEY, { lean: true, dispatchStore: store, agentStatusStore: { listStatus: async () => ({ items: [] }) } });
    const model = buildEditionModel({ window: 'week', now: NOW, sessions });
    const slices = model.sources.filter(s => s.kind === 'session');
    assert.ok(slices.length > 0, 'the run read gives the biscuit its sessions');
    // A slice's beats are its run's loops in order (the first twelve): each beat says its loop's step as its run shows it.
    for (const slice of slices) {
      const run = sessions.find(s => s.sessionId === slice.snapshot.sessionId);
      slice.snapshot.beats.forEach((beat, i) => assert.equal(beat.state, run.loops[i].stepState, `${run.sessionId} beat ${i} (${run.loops[i].loopId})`));
    }
    const finished = model.sources.filter(s => s.kind === 'session' && CASES.some(c => c.run === s.snapshot.sessionId && c.runState === 'done'));
    assert.ok(finished.length > 0, 'the finished runs (A, D2) are in the edition');
    for (const s of finished) assert.notEqual(s.snapshot.outcome, 'is still running', `${s.snapshot.sessionId} is finished`);
  });
});
