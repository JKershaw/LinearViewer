/**
 * The step-agreement fixture (LIN-4617): one set of runs whose every delivery has one step state and one run state,
 * the ones the rule in `docs/architecture/runs-and-steps.md` gives. Written by LIN-4620 (P1) inside
 * `tests/unit/lin-4620-step-agreement.test.js`; moved here unchanged by LIN-4622 (P3) so the run, task, Home and Runs
 * pages are read over the very same rows (`tests/unit/lin-4622-surfaces-characterization.test.js`), not a copy.
 *
 * The four scenarios (plan-b20c4900), each described where its rows are:
 *   A. LIN-3510's shape; B. a rework after `[done]`; C. a wake not yet tagged; D1/D2. two workers under one supervisor.
 *
 * Rows are the stored shape (formatted with `id`, as `seededStore` takes them). Times are relative to `NOW`, the real
 * clock at import, because the 15-minute activity rule reads against the real clock.
 */

export const URL_KEY = 'acme';
export const NOW = Date.now();
/** A time `min` minutes before the fixture's now. The 15-minute activity rule reads against the real clock. */
export const ago = (min) => new Date(NOW - min * 60_000);

export const STATES = Object.freeze(['queued', 'working', 'waiting', 'parked', 'done', 'failed', 'stopped']);

/**
 * The old wire word each surface reported (`wireStatusOf` before LIN-4620, `statusWordOf` after), read in the new vocabulary. Used only when a surface
 * does not report `stepState` itself, so the fixture measures the old behaviour in the words it is judged by.
 */
export const OLD_WORD_STATE = Object.freeze({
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

export const progress = (step, min, text = 'working on it') => ({ message: text, kind: 'progress', rootItemId: step, timestamp: ago(min) });
export const marker = (step, min, text) => ({ message: text, rootItemId: step, timestamp: ago(min) });

/** A delivery that was taken (archived to history with status `taken`). */
export function taken(id, { kind = 'custom', dispatched, takenAt = null, feedback = [], ...rest }) {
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
export const supervisor = (id, opts) => taken(id, { kind: 'autopilot', rootItemId: id, sessionGroupId: id, ...opts });
/** A worker the supervisor dispatched: reports to it, in its run, a step of its own. */
export const worker = (id, sup, opts) => taken(id, { kind: 'implementation', sessionId: sup, sessionGroupId: sup, rootItemId: id, ...opts });
/** A wake delivered into the supervisor's session. `rootItemId` is its own id until a tagged post reconciles it. */
export const wake = (id, sup, opts) => taken(id, { kind: 'wake', followUpTo: sup, sessionId: sup, sessionGroupId: sup, rootItemId: id, ...opts });

export const handedOn = (min) => ({ at: ago(min), by: 'closer', reason: 'handed-on' });
export const lineageTerminal = (min) => ({ at: ago(min), by: 'closer', reason: 'lineage-terminal' });

// ─── The fixture ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Each case: the stored row, the run it belongs to (its supervisor's id) and the expected step and run state.
 * Rows are listed in dispatch order inside each scenario.
 */
export const CASES = [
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

/**
 * The task each scenario is filed under when a surface reads by task (LIN-4622). P1's surfaces read every row by id,
 * so one identifier did; the run, task, Home and Runs pages group by task, and the session builder's issue-window claim
 * (`_claimAutopilotSessions`, lib/pipeline-loops.js) would pull one scenario's rows into another's run if they shared
 * one. A scenario is one task here, as in life.
 */
export const SCENARIO_TASKS = Object.freeze({ A: 'LIN-9101', B: 'LIN-9102', C: 'LIN-9103', D1: 'LIN-9104', D2: 'LIN-9105' });

/** The fixture's rows, each filed under its scenario's task (`SCENARIO_TASKS`); a fresh copy per call. */
export const rowsOnScenarioTasks = () => CASES.map(c => ({ ...structuredClone(c.row), issueIdentifier: SCENARIO_TASKS[c.scenario] }));
