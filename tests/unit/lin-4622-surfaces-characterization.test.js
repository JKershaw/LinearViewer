/**
 * LIN-4622 (P3 of LIN-4617), beat 1: what the run page, the task page, the task timeline, Home and the Runs page say
 * TODAY about the step-agreement fixture (`tests/fixtures/step-agreement-cases.js`), recorded before P3 changes any of
 * them. A characterization, not a spec: every value below is the current output of the real reader over a real store,
 * and the disagreements with the rule are listed on purpose. P3 moves these surfaces onto the step-state rule
 * (`docs/architecture/runs-and-steps.md`); when it does, each value that changes is re-recorded here with its reason, and
 * the agreement test (`tests/unit/lin-4620-step-agreement.test.js`) gains the surfaces.
 *
 * The readers, each the one its page calls:
 *   run page    `getRunsForIssues` (non-lean, as `loadSessionWithTranscript` reads it): only which run each delivery is
 *               in here; its states moved onto the rule in beat 2 and are held by the agreement test
 *   Runs page   `getRunsForWorkspace` (lean, as the feed reads it) → `buildSessionPayload`: the card's `status`
 *   task page   `getLoopsForIssue` (whole life, no prompt) → `buildTaskPageModel`: each session's `state`
 *   timeline    `openItemIdsOf(model)`: the deliveries the task timeline draws as running (LIN-4405)
 *   Home        `buildRowStates` over the task's loops: the row's task state and words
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
import { getRunsForIssues, getRunsForWorkspace, getLoopsForIssue } from '../../lib/pipeline-loops.js';
import { buildRunViewOverRecords } from '../../lib/run-view.js';
import { enrichLoop } from '../../lib/run-loop-state.js';
import { deriveSessionWaiting } from '../../routes/dashboard-session-state.js';
import { buildTaskPageModel, buildRowStates } from '../../lib/task-page-loader.js';
import { openItemIdsOf } from '../../lib/task-timeline.js';
import { buildSessionPayload } from '../../routes/dashboard-feed.js';

/**
 * Today, per delivery: the run the run page and the Runs page put it in (`run`), the task page's state for it
 * (`taskPage`) and whether the task timeline draws it running (`timeline`). The run page left this table in beat 2: it
 * reads the rule, and `tests/unit/lin-4620-step-agreement.test.js` holds it to the rule's state for every delivery.
 */
const TODAY = Object.freeze({
  // A. LIN-3510's shape. The run page folds the kick-off's step (a-sup and its wakes and resume) into one `done`; the
  //    task page shows each delivery on its own and reads the stamped ones `closed` (the ticket's "closed" vs "done").
  'a-sup':      { run: 'a-sup', taskPage: 'closed', timeline: false },
  'a-survey':   { run: 'a-sup', taskPage: 'done', timeline: false },
  'a-wake-1':   { run: 'a-sup', taskPage: 'closed', timeline: false },
  'a-resume':   { run: 'a-sup', taskPage: 'closed', timeline: false },
  'a-plan':     { run: 'a-sup', taskPage: 'done', timeline: false },
  'a-wake-2':   { run: 'a-sup', taskPage: 'done', timeline: false },
  // B. A rework after [done]: the run page reads the step running (its active loop is the rework), the task page reads
  //    the first delivery `done` and the rework running.
  'b-build':    { run: 'b-build', taskPage: 'done', timeline: false },
  'b-rework':   { run: 'b-build', taskPage: 'running', timeline: true },
  // C. A wake not yet tagged: it is its own step on the run page (it carries its own id), running, while the run is
  //    terminal by its closed anchor.
  'c-sup':      { run: 'c-sup', taskPage: 'closed', timeline: false },
  'c-worker':   { run: 'c-sup', taskPage: 'done', timeline: false },
  'c-wake':     { run: 'c-sup', taskPage: 'running', timeline: true },
  // D1. The supervisor's step ended on its wake while d-worker-2 still works. The task page reads the supervisor's
  //     first delivery `continued` (superseded by its wake), not done.
  'd-sup':      { run: 'd-sup', taskPage: 'continued', timeline: false },
  'd-worker-1': { run: 'd-sup', taskPage: 'done', timeline: false },
  'd-worker-2': { run: 'd-sup', taskPage: 'running', timeline: true },
  'd-wake':     { run: 'd-sup', taskPage: 'done', timeline: false },
  // D2. The run is done and e-worker-2 went quiet 90 minutes ago: every page still shows it running.
  'e-sup':      { run: 'e-sup', taskPage: 'done', timeline: false },
  'e-worker-1': { run: 'e-sup', taskPage: 'done', timeline: false },
  'e-worker-2': { run: 'e-sup', taskPage: 'running', timeline: true },
});

/** Today, per run: the Runs page card's status. (The run page's own run state is in the agreement test since beat 2.) */
const TODAY_RUNS = Object.freeze({
  'a-sup':   { runsPage: 'done' },
  'b-build': { runsPage: 'in-progress' },
  'c-sup':   { runsPage: 'done' },
  'd-sup':   { runsPage: 'in-progress' },
  'e-sup':   { runsPage: 'done' },
});

/** Today, per scenario: Home's row for the scenario's task (tracker state "started"). */
const TODAY_HOME = Object.freeze({
  A: { state: 'todo', words: null },
  B: { state: 'todo', words: null },
  C: { state: 'todo', words: null },
  D1: { state: 'running', words: 'Build running · 1h 26m' },
  D2: { state: 'running', words: 'Build running · 3h 8m' },
});

const agentStatusStore = { listStatus: async () => ({ items: [] }) };

async function readToday() {
  const dispatchStore = await seededStore({ history: rowsOnScenarioTasks(), urlKey: URL_KEY });
  const deps = { dispatchStore, agentStatusStore };
  const rows = {};
  const runs = {};
  const home = {};

  for (const session of await getRunsForIssues(URL_KEY, deps, Object.values(SCENARIO_TASKS))) {
    const view = buildRunViewOverRecords(session, { now: NOW, records: [] });
    for (const step of view.steps) {
      for (const loop of step.loops) rows[loop.loopId] = { run: session.sessionId };
    }
  }
  for (const session of await getRunsForWorkspace(URL_KEY, { ...deps, lean: true })) {
    runs[session.sessionId] = { runsPage: buildSessionPayload(session, { urlKey: URL_KEY, name: URL_KEY }).status };
    for (const loop of session.loops) assert.equal(rows[loop.loopId]?.run, session.sessionId, `${loop.loopId}: the Runs page and the run page put it in the same run`);
  }
  for (const [scenario, identifier] of Object.entries(SCENARIO_TASKS)) {
    const loops = await getLoopsForIssue(URL_KEY, identifier, { ...deps, horizon: 'all', noPrompt: true });
    const model = buildTaskPageModel({ identifier, loops, enrichLoop, deriveSessionWaiting, now: new Date(NOW) });
    const open = new Set(openItemIdsOf(model));
    for (const s of model.sessions) Object.assign(rows[s.loopId], { taskPage: s.state, timeline: open.has(s.loopId) });
    const states = buildRowStates({
      roots: [{ issue: { identifier, state: { type: 'started' } }, children: [] }],
      loopsByIdentifier: new Map([[identifier, loops]]),
      enrichLoop,
      deriveSessionWaiting,
      now: new Date(NOW),
    });
    const row = states.get(identifier);
    home[scenario] = { state: row.state, words: row.words ?? null };
  }
  return { rows, runs, home };
}

test('every delivery of the fixture is read by every surface (none dropped)', async () => {
  const { rows } = await readToday();
  assert.deepEqual(Object.keys(rows).sort(), CASES.map(c => c.row.id).sort());
});

test('today: the run each delivery is in, the task page and the task timeline, per delivery', async () => {
  const { rows } = await readToday();
  assert.deepEqual(rows, TODAY);
});

test('today: the Runs page card, per run', async () => {
  const { runs } = await readToday();
  assert.deepEqual(runs, TODAY_RUNS);
});

test('today: Home\'s row, per scenario task', async () => {
  const { home } = await readToday();
  assert.deepEqual(home, TODAY_HOME);
});

/**
 * The words the task page uses today for a step the rule calls `c.step`, so the disagreement below is stated in the
 * rule's vocabulary. `continued` (a superseded delivery) and `closed` are the task page's own words; neither is a state.
 */
const TODAY_WORD_STATE = Object.freeze({ done: 'done', failed: 'failed', running: 'working', closed: 'stopped', continued: 'continued' });

test('today the task page disagrees with the rule on exactly these deliveries (P3 makes this list empty)', async () => {
  const { rows } = await readToday();
  const disagree = [];
  for (const c of CASES) {
    const r = rows[c.row.id];
    if (TODAY_WORD_STATE[r.taskPage] !== c.step) disagree.push(`task page ${c.row.id}: ${r.taskPage}, rule ${c.step}`);
  }
  assert.deepEqual(disagree, [
    'task page a-sup: closed, rule done',
    'task page a-wake-1: closed, rule done',
    'task page a-resume: closed, rule done',
    'task page b-build: done, rule working',
    'task page c-sup: closed, rule working',
    'task page d-sup: continued, rule done',
    'task page e-worker-2: running, rule stopped',
  ]);
});
