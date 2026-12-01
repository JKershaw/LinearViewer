/**
 * LIN-4622 (P3 of LIN-4617): what the surfaces P3 has not yet moved onto the step-state rule say about the step-agreement
 * fixture (`tests/fixtures/step-agreement-cases.js`), recorded from the real readers over a real store. A
 * characterization, not a spec: each value is the current output, re-recorded with its reason whenever a beat moves it.
 * A surface leaves this file when it reads the rule; the agreement test (`tests/unit/lin-4620-step-agreement.test.js`)
 * then holds it to the rule's state for every delivery.
 *
 *   beat 1  recorded the run page, task page, task timeline, Home and the Runs page as they were;
 *   beat 2  the run page moved (the agreement test holds it); only which run each delivery is in stays here;
 *   beat 3  the task page and the task timeline moved (the agreement test holds them). Home reads its rows through the
 *           task page's sessions, so it moved with them on two scenarios (see TODAY_HOME); its run state is beat 4's,
 *           with the Runs page.
 *
 * The readers, each the one its page calls:
 *   run page    `getRunsForIssues` (non-lean, as `loadSessionWithTranscript` reads it): which run each delivery is in
 *   Runs page   `getRunsForWorkspace` (lean, as the feed reads it) → `buildSessionPayload`: the card's `status`
 *   Home        `getLoopsForWorkspace` (lean, with `steps`, as lib/home-row-states.js reads it) → `buildRowStates`
 *
 * Each scenario is filed under its own task (`SCENARIO_TASKS`): these pages read by task, and one shared task would let
 * the session builder's issue-window claim mix scenarios.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4622-surfaces-characterization.test.js
 */
process.env.NODE_ENV = 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededStore } from '../fixtures/dispatch-list-store.js';
import { URL_KEY, NOW, CASES, SCENARIO_TASKS, rowsOnScenarioTasks } from '../fixtures/step-agreement-cases.js';
import { getRunsForIssues, getRunsForWorkspace, getLoopsForWorkspace } from '../../lib/pipeline-loops.js';
import { enrichLoop } from '../../lib/run-loop-state.js';
import { deriveSessionWaiting } from '../../routes/dashboard-session-state.js';
import { buildRowStates } from '../../lib/task-page-loader.js';
import { buildSessionPayload } from '../../routes/dashboard-feed.js';

/** The run the run page and the Runs page put each delivery in. */
const RUN_OF = Object.freeze({
  'a-sup': 'a-sup', 'a-survey': 'a-sup', 'a-wake-1': 'a-sup', 'a-resume': 'a-sup', 'a-plan': 'a-sup', 'a-wake-2': 'a-sup',
  'b-build': 'b-build', 'b-rework': 'b-build',
  'c-sup': 'c-sup', 'c-worker': 'c-sup', 'c-wake': 'c-sup',
  'd-sup': 'd-sup', 'd-worker-1': 'd-sup', 'd-worker-2': 'd-sup', 'd-wake': 'd-sup',
  'e-sup': 'e-sup', 'e-worker-1': 'e-sup', 'e-worker-2': 'e-sup',
});

/**
 * Today, per run: the Runs page card's status (moves in beat 4). C's card reads done while its wake works; the rule says
 * the run is working.
 */
const TODAY_RUNS = Object.freeze({
  'a-sup':   { runsPage: 'done' },
  'b-build': { runsPage: 'in-progress' },
  'c-sup':   { runsPage: 'done' },
  'd-sup':   { runsPage: 'in-progress' },
  'e-sup':   { runsPage: 'done' },
});

/**
 * Today, per scenario: Home's row for the scenario's task (tracker state "started").
 * Beat 3 moved two values, through the task page's sessions Home reads:
 *   B  todo → running "Build running · 1h 59m": the rework was taken into the Build step after its `[done]`, so the
 *      step is working (the rule); before, the Build delivery read done and the rework, a Prompt row, is not a run.
 *   D2 running → todo: the quiet worker under the finished run reads stopped (the run rule), so a finished run shows
 *      nothing running on Home.
 * C still reads todo while its run is working: Home counts stage runs only, and C's working step is the kick-off's.
 * Home reading the run's state is beat 4's.
 */
const TODAY_HOME = Object.freeze({
  A: { state: 'todo', words: null },
  B: { state: 'running', words: 'Build running · 1h 59m' },
  C: { state: 'todo', words: null },
  D1: { state: 'running', words: 'Build running · 1h 26m' },
  D2: { state: 'todo', words: null },
});

const agentStatusStore = { listStatus: async () => ({ items: [] }) };

async function readToday() {
  const dispatchStore = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
  const deps = { dispatchStore, agentStatusStore };
  const runOf = {};
  const runs = {};
  const home = {};
  for (const run of await getRunsForIssues(URL_KEY, deps, Object.values(SCENARIO_TASKS))) {
    for (const loop of run.loops) runOf[loop.loopId] = run.sessionId;
  }
  for (const run of await getRunsForWorkspace(URL_KEY, { ...deps, lean: true })) {
    runs[run.sessionId] = { runsPage: buildSessionPayload(run, { urlKey: URL_KEY, name: URL_KEY }).status };
    for (const loop of run.loops) assert.equal(runOf[loop.loopId], run.sessionId, `${loop.loopId}: the Runs page and the run page put it in the same run`);
  }
  const loops = await getLoopsForWorkspace(URL_KEY, { ...deps, lean: true, steps: true });
  for (const [scenario, identifier] of Object.entries(SCENARIO_TASKS)) {
    const states = buildRowStates({
      roots: [{ issue: { identifier, state: { type: 'started' } }, children: [] }],
      loopsByIdentifier: new Map([[identifier, loops.filter(l => l.issueIdentifier === identifier)]]),
      enrichLoop,
      deriveSessionWaiting,
      now: new Date(NOW),
    });
    const row = states.get(identifier);
    home[scenario] = { state: row.state, words: row.words ?? null };
  }
  return { runOf, runs, home };
}

test('every delivery is in the run the run page and the Runs page agree on', async () => {
  const { runOf } = await readToday();
  assert.deepEqual(Object.keys(runOf).sort(), CASES.map(c => c.row.id).sort(), 'none dropped');
  assert.deepEqual(runOf, RUN_OF);
});

test('today: the Runs page card, per run', async () => {
  const { runs } = await readToday();
  assert.deepEqual(runs, TODAY_RUNS);
});

test('today: Home\'s row, per scenario task', async () => {
  const { home } = await readToday();
  assert.deepEqual(home, TODAY_HOME);
});
