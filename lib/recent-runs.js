/**
 * The task's recent runs, as the stage selector reads them (LIN-3300).
 *
 * Harbour records every dispatch: its stage (`kind`), when it finished and how it
 * ended. The selector gets the last few as plain facts, so "the plan was revised
 * after the verdict" or "an agent acted since your comment" is visible directly,
 * whatever the ticket's prose says. No runs, no list: the selector then decides from
 * the ticket alone. The same read also gives the code routes every stage run, unsliced: the
 * live-stage wait (LIN-4392) reads which is live, the look-first route (LIN-4370) which steps
 * were attempted and whether an implementation run reported this ticket's own PR (LIN-4497).
 */
import { PROMPT_TEMPLATES } from './prompt-templates.js';
import { terminalPrUrlOfFeedback } from './dispatch-wake.js';
import { isEndedState, statusWordOf, stepValuesOf } from './step-state.js';
import { toEpochMs } from './utils/time.js';
import { BLIND_READ_KIND } from './prompts/blind-read-words.js';
import { QUEUED, RUNNING, isLiveRun } from './run-live-wait.js';
import { stepValueOf } from './wire-names.js';

/** How many runs the selector sees, newest kept. */
export const RECENT_RUNS = 5;

/** The outcome of a taken run that reports blocked. The look-first route reads it too (LIN-4370). */
export const WAITING_ON_A_PERSON = 'waiting on a person';

/** The stage kind that opens a PR and so can carry a ticket's own `pr` (LIN-4497). */
export const IMPLEMENTATION_KIND = 'implementation';

const iso = (t) => (t instanceof Date ? t.toISOString() : t || null);

/**
 * Dispatch rows → run facts, oldest first, every one (LIN-4370: the look-first route reads
 * attempts from this unsliced list; the selector reads recentRuns' slice of it). Only stage
 * runs count: a `custom`, `autopilot`, wake or abort row is not a stage, and a cancelled or
 * expired row never ran. A row still in the queue is `queued`; a taken one reads its STEP, by the
 * step-state rule (LIN-4623, lib/step-state.js; it read the row's own markers before): `running`
 * while the step is working or parked (a ci-wake or held-wake follow-up of a parked stage is in its
 * step, so a parked stage takes its step's end, LIN-4459), `waiting on a person` while it waits on
 * one, else the step's status word (done, skipped, failed, aborted, closed). An abort ends the step,
 * which the rule reads off the abort row (LIN-1257). Age alone never ends a run;
 * this reports what the store says. A run with no time sorts last. `dispatchedAt` is when the
 * run was sent, whatever `at` says (for an ended run `at` is when it ended): "a run sent after
 * a person's comment" reads it (LIN-4346 verdict note 3). `id` is the dispatch id, so a live run
 * the live-stage wait holds on can be named and adopted. Facts only: no run's messages (`pr` below is a
 * URL read from them, never their text).
 * LIN-4497: a done implementation run also carries `pr`, the PR its own report named (ownPrOf), and
 * only then; the key is absent otherwise.
 * @param {Array<Object>} rows - formatted queue and history rows (lib/dispatch-store.js)
 * @returns {Array<{stage: string, at: string|null, outcome: string, dispatchedAt: string|null, id: string|null, pr?: string}>}
 */
export function stageRuns(rows = []) {
  const stepOf = stepsOf(rows);
  return rows
    .filter(r => r && PROMPT_TEMPLATES[r.kind] && !r.abort && (r.status === 'pending' || r.status === 'taken' || !r.status))
    .map(r => {
      const fact = runFact(r, stepOf(r));
      const pr = ownPrOf(r, Array.isArray(r.feedback) ? r.feedback : [], fact);
      return { ...fact, dispatchedAt: iso(r.dispatchedAt), id: r.id == null ? null : String(r.id), ...(pr ? { pr } : {}) };
    })
    .sort((a, b) => {
      const x = toEpochMs(a.at) ?? Infinity;
      const y = toEpochMs(b.at) ?? Infinity;
      return x === y ? 0 : x < y ? -1 : 1;
    });
}

/**
 * Each row's step (LIN-4623): `{state, word, completedAt, lastActivityAt}`. A row read with its step view (`listHistory`
 * under `withLineage`, as `loadRecentRuns` reads) carries it: the step's STORED state (`storedStepState`; the stage's own
 * step, not as its run shows it), its status word (`outcome`, `statusWordOf`), its end and its last activity. A row
 * without one (a hand-built row) is read by the rule itself over the rows given (`stepValuesOf`: steps by membership,
 * aborts harvested from the abort rows among them). A row still queued has no step (null).
 * @param {Array<Object>} rows
 * @returns {(row: Object) => ({state: string, word: string|null, completedAt: *, lastActivityAt: *}|null)}
 */
function stepsOf(rows) {
  const unviewed = rows.filter(r => r && r.status !== 'pending' && r.stepState === undefined && r.storedStepState === undefined);
  // Keyed by the row itself: a row with no id (a hand-built one) still reads its own step.
  const keyOf = new Map(unviewed.map((r, i) => [r, r.id ?? r._id ?? `row-${i}`]));
  const derived = unviewed.length
    ? stepValuesOf(unviewed.map(r => ({ ...r, id: keyOf.get(r), status: r.status || 'taken' })))
    : new Map();
  return (r) => {
    if (r.status === 'pending') return null;
    if (r.stepState !== undefined || r.storedStepState !== undefined) {
      return { state: r.storedStepState ?? r.stepState, word: r.outcome ?? null, completedAt: r.stepCompletedAt ?? null, lastActivityAt: r.stepLastActivityAt ?? null };
    }
    const v = derived.get(keyOf.get(r));
    if (!v) return null;
    return {
      state: v.stepState,
      word: statusWordOf({ status: r.status || 'taken', stepState: v.stepState, stepStatus: stepValueOf(v, 'stepStatus') }),
      completedAt: stepValueOf(v, 'stepCompletedAt'),
      lastActivityAt: v.stepLastActivityAt ?? null
    };
  };
}

/**
 * One stage row's run fact: its stage, the time its outcome is dated by, and the outcome, from its step (`stepsOf`).
 * A step waiting on a person is dated by its last activity (the `[blocked]` that asked); a step closed at the source by
 * the stamp's time (LIN-3364: a null time would sort it newest); an ended step by its end; a working or parked step by
 * the row's dispatch.
 */
function runFact(r, step) {
  if (r.status === 'pending') return { stage: r.kind, at: iso(r.dispatchedAt), outcome: QUEUED };
  if (!step) return { stage: r.kind, at: iso(r.dispatchedAt), outcome: RUNNING };
  if (step.state === 'waiting') return { stage: r.kind, at: iso(step.lastActivityAt ?? r.dispatchedAt), outcome: WAITING_ON_A_PERSON };
  if (step.state === 'stopped' && step.word === 'closed') return { stage: r.kind, at: iso(r.bookkeeping?.at ?? step.completedAt), outcome: 'closed' };
  if (isEndedState(step.state)) return { stage: r.kind, at: iso(step.completedAt), outcome: step.word ?? step.state };
  return { stage: r.kind, at: iso(r.dispatchedAt), outcome: RUNNING };
}

/**
 * The PR this ticket's own implementation run reported (LIN-4497), or null. Only an implementation
 * run whose step ended `done` can own one, read by terminalPrUrlOfFeedback (lib/dispatch-wake.js: cut at
 * its own terminal entry, or read whole for a parked-then-done row, which has none). Aborted, failed
 * and running rows never carry one, and neither does any other stage: scoping, blind-read and
 * survey runs name siblings' PRs. Pure.
 * @returns {string|null}
 */
function ownPrOf(r, feedback, fact) {
  if (r.kind !== IMPLEMENTATION_KIND || fact.outcome !== 'done') return null;
  return terminalPrUrlOfFeedback(feedback);
}

/**
 * The selector's runs: the newest `limit` of stageRuns, each as `{stage, at, outcome}` (the
 * selector's lines read nothing else, so its prompt bytes do not depend on `dispatchedAt`).
 * @param {Array<Object>} rows - formatted queue and history rows (lib/dispatch-store.js)
 * @param {number} [limit]
 * @returns {Array<{stage: string, at: string|null, outcome: string}>}
 */
export function recentRuns(rows = [], limit = RECENT_RUNS) {
  return selectorSlice(stageRuns(rows), limit);
}

/**
 * The selector's slice of the run facts. A `blind-read` run is left out, before the newest `limit`
 * are kept (LIN-4437): the selector never sends one, so a line about it can only mislead the
 * person-comment rule ("unless a later dispatched run"), which would read a read as an agent
 * acting on the person's comment. Both callers (recentRuns, loadRecentRuns) slice here; `allRuns`
 * stays unsliced, so the live-stage wait still sees a live read.
 */
const selectorSlice = (runs, limit = RECENT_RUNS) => runs
  .filter(({ stage }) => stage !== BLIND_READ_KIND)
  .slice(-limit)
  .map(({ stage, at, outcome }) => ({ stage, at, outcome }));

/** The history rows one read asks for: 20 dispatch rows, counted before non-stage rows are dropped. */
export const HISTORY_ROWS = 4 * RECENT_RUNS;

/**
 * Read an issue's runs from the dispatch store, live rows and finished ones, in ONE read
 * (LIN-4370): `runs`, the selector's slice (recentRuns), and `allRuns`, every stage run the
 * read returned (stageRuns), for the live-stage wait (LIN-4392) and the look-first route's
 * attempts and own-PR gate (LIN-4497). The history read is up to
 * HISTORY_ROWS dispatch rows before autopilot, custom, wake and abort rows are filtered out,
 * plus every live row. Never throws. A missing store or a failed read is no runs for the
 * selector and `allRuns: null`, "attempts unknown", so the live-stage wait and the look-first
 * route stand aside rather than hold a ticket or re-send a step they cannot see.
 * @returns {Promise<{runs: ReturnType<typeof recentRuns>, allRuns: ReturnType<typeof stageRuns>|null}>}
 */
export async function loadRecentRuns(store, urlKey, issueIdentifier) {
  if (!store || !urlKey || !issueIdentifier) return { runs: [], allRuns: null };
  try {
    // In parallel; a synchronous throw becomes a rejection, so neither read is left unhandled.
    const read = (fn) => Promise.resolve().then(fn);
    const [live, history] = await Promise.all([
      read(() => store.listItems(urlKey, { issueIdentifier, projection: { prompt: 0 } })),
      // withLineage (LIN-2122, LIN-4459): each row's wire outcome is its lineage's, from the store's one
      // batched lineage read over the page's anchors. It sees a follow-up the filter below drops (a
      // ci-wake or held-wake row), so a parked stage's lineage end is not lost to the filter.
      read(() => store.listHistory(urlKey, { issueIdentifier, limit: HISTORY_ROWS, withLineage: true, projection: { prompt: 0 } }))
    ]);
    const allRuns = stageRuns([...(live || []).map(r => ({ ...r, status: 'pending' })), ...(history?.items || [])]);
    return { runs: selectorSlice(allRuns), allRuns };
  } catch {
    return { runs: [], allRuns: null };
  }
}

/**
 * The selector's run lines, or '' when there are none.
 * @param {ReturnType<typeof recentRuns>} [runs]
 * @returns {string}
 */
export function formatRecentRuns(runs) {
  if (!runs?.length) return '';
  const when = (at) => (at ? String(at).slice(0, 16).replace('T', ' ') : 'undated');
  return [`- Recent runs on this task, from Harbour's dispatch record (oldest first):`,
    ...runs.map(r => `  - ${r.stage}: ${r.outcome}${isLiveRun(r) ? ', started' : ','} ${when(r.at)}`)
  ].join('\n');
}
