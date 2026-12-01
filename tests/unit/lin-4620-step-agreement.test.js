/**
 * LIN-4620 (P1 of LIN-4617): the agreement fixture. For one set of runs, every surface reports the same
 * step state and run state for every delivery, and that state is the one the rule in
 * `docs/architecture/runs-and-steps.md` gives.
 *
 * Surfaces covered here (P1): the proxy API's list (`GET /api/proxy/dispatch`) and single read
 * (`GET /api/proxy/dispatch/:id`), and the Dispatch page's history (`GET /workspace/:urlKey/api/dispatch/history`). P2 to P4 add the Live console, the run, task, Home and
 * Runs pages, the observer, the closer, the KPIs and the records to this same fixture.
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
import { seededStore } from '../fixtures/dispatch-list-store.js';
import { URL_KEY, STATES, OLD_WORD_STATE, CASES, NOW, SCENARIO_TASKS, rowsOnScenarioTasks } from '../fixtures/step-agreement-cases.js';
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

// ─── P3 (LIN-4622, finding-342e6d4b): the Dispatched Sessions glyph on Home and Swipe ──────────────────────────────

/**
 * The Dispatched Sessions list (public/sessions.js, on Home and Swipe) over the real route
 * (`GET /workspace/:urlKey/api/sessions/:identifier`, routes/workspace-api-run-evidence.js) on this fixture: each row's
 * glyph and `data-agent-state` say the rule's state for that run (`state`), never the agent's own per-row report
 * (`agentState`), so a finished run never shows the running glyph beside a finished word.
 */
async function readSessionsList(identifier, { home }) {
  const { createWorkspaceApiRoutes } = await import('../../routes/workspace-api.js');
  const { findRouteLayer } = await import('./lib/route-layer.js');
  const { escapeHtml } = await import('../../lib/utils/html.js');
  const { loadWorld } = await import('./helpers/client-world.js');
  const dispatchQueueStore = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
  const router = createWorkspaceApiRoutes({ workspaceFromUrl: (req, res, next) => next(), dispatchQueueStore, agentStatusStore: { listStatus: async () => ({ items: [] }) } });
  const layer = findRouteLayer(router, 'get', '/workspace/:urlKey/api/sessions/:identifier');
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await layer.route.stack[layer.route.stack.length - 1].handle({ workspace: { urlKey: URL_KEY }, params: { urlKey: URL_KEY, identifier }, query: {} }, res, (err) => { if (err) throw err; });
  assert.equal(res.statusCode, 200);
  const world = loadWorld({ window: { escapeHtml, relativeTime: () => '', runPageHref: () => null, taskPageHref: () => '#', api: async () => res.body }, scripts: ['sessions.js'] });
  const container = world.makeContainer();
  world.window.SessionsSection.init(container, { urlKey: URL_KEY, identifier, home, stageWords: {} });
  for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0));
  // One entry per session, newest first, as the route sends them.
  const entries = [...container.innerHTML.matchAll(/<div class="session-entry" data-agent-state="([^"]*)">\s*<div class="session-header">\s*<span class="session-state ([^"]*)">/g)]
    .map(m => ({ attr: m[1], css: m[2] }));
  return res.body.sessions.map((s, i) => ({ loopId: s.loopId, state: s.state, ...entries[i] }));
}

for (const home of [true, false]) {
  test(`the Dispatched Sessions list on ${home ? 'Home' : 'Swipe'} draws no running glyph on a session the rule does not call running (LIN-4622, finding-342e6d4b)`, async () => {
    const rows = [...await readSessionsList(SCENARIO_TASKS.A, { home }), ...await readSessionsList(SCENARIO_TASKS.D2, { home })];
    for (const id of ['a-survey', 'a-plan', 'e-worker-1', 'e-worker-2']) assert.ok(rows.some(r => r.loopId === id), `${id} is listed`);
    const mismatches = rows.filter(r => r.state !== 'running' && (r.css === 'state-running' || r.attr === 'running'));
    assert.deepEqual(mismatches, [], 'no row the rule does not call running carries the running glyph');
    for (const r of rows.filter(r => r.state === 'running')) assert.equal(r.css, 'state-running', `${r.loopId}: a running session shows the running glyph`);
  });
}
