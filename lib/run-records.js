// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4493 (piece 2): the run lifecycle seam. A run record opens when its dispatch row is taken and ends when that
 * row stops being live, and the one place that does both is here. It is called from the dispatch store's take,
 * feedback and closure paths (lib/dispatch-store.js `takeItem`, `addFeedback`, `_closeRows`, `stampBookkeeping`), so
 * the seam does not depend on which route a row came by (proxy runner, dispatch API, Harbour's own take).
 *
 * Which run a row belongs to is lib/run-identity.js's rule (`passIdFor`):
 * - a stage row, a leftover and a Periodical row start their own run, whose id is their own row id;
 * - a follow-up or wake row belongs to the run it resumes (its `passId`, stamped from the parent at mint):
 *   a kind-less `custom` resume and a wake both reopen that run when taken (decision 2c: an ended run goes back to
 *   `open` as a new version, and the row's own terminal ends it again). A stage-kind follow-up starts its own run.
 *   Engineering decision (LIN-4493 review, gap 3): a wake reopens its parent's run, like a custom resume, because a
 *   wake is a message delivered into the same session; the alternative left a woken session's writes refused under
 *   a run that its own later terminal could never reopen.
 * - a row with no `passId` (a kickoff's follow-up, a chat, a legacy parent) belongs to no run of its own: a follow-up inherits the
 *   run it resumes. A FRESH autopilot kickoff starts one since LIN-4531 (`startsRunRow`, lib/run-identity.js).
 *
 * How a run ends (LIN-4623: when its step ends, by the step-state rule, lib/step-state.js; never a reading of the
 * entry's own marker):
 * - a status post on its row whose step ends on that post: done (`[done]`/`[complete]`), failed, or stopped by an abort
 *   (`[aborted]`), from the step values the store reads after the write (`stepsAfterEntry`). A `[skipped]` end (an
 *   abort row whose cancel was refused) ends nothing; nor does a post that is not the step's end (an entry tagged with
 *   another step speaks for that step; a post after an abort, which is final);
 * - an abort row's `[aborted]` (a Stop, a cascade, a halt sweep) ends the run of the row it targets (`abortTo`) when
 *   that row's step ends on it, not the abort row's own run: the target never receives that marker as its own feedback;
 * - the row's closure by the lineage closers and the ticket closer (`onClosed`): the row stops being live without a
 *   marker of its own. Its run ends as the lineage's terminal status, or `aborted` when no status came with the
 *   closure. A `handed-on` closure ends nothing: the successor that replaced the row carries the run on.
 *
 * The account is the run's final assistant text (lib/digest-feedback.js `correlateDecisionCase`, the one reader).
 *
 * Best-effort, like the store's other side hooks: a records fault is logged by the caller and never changes the
 * take, the feedback or the closure. It imports Platform-level leaves (run-identity, the step-state rule,
 * digest-feedback); the records store, the row reader and the task seam (`taskOfTicket`, LIN-4501) are injected, not
 * imported. A run that starts on a take opens in its ticket's task: the held one, else one the seam makes, else none,
 * with a `task-missing-at-take` line naming why.
 */
import { startsRunRow, passIdFor } from './run-identity.js';
import { isEndedState } from './step-state.js';
import { toEpochMs } from './utils/time.js';
import { correlateDecisionCase } from './digest-feedback.js';
import { endCarriedPersonFindings } from './comment-ingest.js';

/** The closure reasons a run continues through rather than ends with (a successor row carries it on). */
const CARRIED_ON = ['handed-on'];
/**
 * LIN-4670: the closure reasons that end a run from outside, before it did its work: a fresh root run took its ticket
 * over (`superseded`, lib/lineage-closure.js). The run ends (aborted), but the person findings its brief carried are not
 * ended with it: it never acted on them, and the run that overtook it is briefed on them next.
 */
const OVERTAKEN = ['superseded'];

/**
 * The state a run ends in when `entry` is its step's end (LIN-4623), from the step values the rule derived after the
 * write: null when the step has not ended, when it ended on another entry (an earlier abort, which is final; an entry
 * tagged with another step), or when it ended `[skipped]` (an abort row whose cancel was refused: nothing ended).
 */
function runEndOf(step, entry) {
  if (!step || !isEndedState(step.stepState)) return null;
  const endMs = toEpochMs((step?.stepCompletedAt ?? null));
  if (endMs == null || endMs !== toEpochMs(entry?.timestamp)) return null;
  if (step.stepState === 'done') return (step?.stepStatus ?? null) === 'skipped' ? null : 'done';
  if (step.stepState === 'failed') return 'failed';
  return (step?.stepStatus ?? null) === 'aborted' ? 'aborted' : null;
}

/**
 * LIN-4515: the stages whose done run that reported a PR gets a change record from Harbour, when the stage wrote none
 * (lib/change-records.js backstopChangeFor). The stage kind of an audit is `retrospective-audit` (lib/prompts/stage-kinds.js).
 */
const CHANGE_STAGES = ['implementation', 'retrospective-audit'];

/**
 * @param {Object} deps
 * @param {import('./records-store.js').RecordsStore} deps.recordsStore
 * @param {(urlKey: string, id: string) => Promise<object|null>} [deps.readRow] - the dispatch history row `id`, for an
 *   abort row's target (its run and its final text)
 * @param {(urlKey: string, ticket: string) => Promise<{id: string}|{problem: string}>} [deps.taskOfTicket] - the task
 *   for a ticket, made if it has none (server.js `taskForTicketAt` over lib/records/writes.js `taskOfTicket`, whose
 *   writer `by` is the seam's). A take with no claimed task makes it here, before the run opens (LIN-4501).
 * @param {() => Date} [deps.now]
 */
export function createRunRecords({ recordsStore, readRow = null, taskOfTicket = null, changeBackstop = null, now = () => new Date() }) {
  /**
   * The task a run-starting row opens its run in (LIN-4501). A held task is read with no tracker read. Otherwise the
   * task is made through the checked path; when that fails too, the run opens task-less and the miss is logged with its
   * reason, so the held-run readings can count it. A row with no ticket belongs to no task. Never throws.
   */
  async function taskForTake(row) {
    const ticket = row.issueIdentifier;
    if (!ticket) return null;
    const missing = (reason) => {
      console.log(`[task-missing-at-take] (${row.urlKey} ${ticket}) ${reason}; the run opens without a task`);
      return null;
    };
    try {
      const held = await recordsStore.taskForTicket(row.urlKey, ticket);
      if (held) return held;
      if (!taskOfTicket) return missing('no task seam');
      const made = await taskOfTicket(row.urlKey, ticket);
      if (made?.id) {
        console.log(`[task-made-at-take] (${row.urlKey} ${ticket}) no claimed task; made ${made.id}`);
        return made.id;
      }
      return missing(made?.problem || 'no task made');
    } catch (err) {
      return missing(`the task fallback failed (${err?.message || err})`);
    }
  }

  /** The run a row belongs to: its own id for a row that starts one, the run it resumes or wakes otherwise. */
  function runOfRow(row) {
    if (!row) return null;
    return passIdFor({ kind: row.kind ?? null, id: String(row._id), resumedPassId: (row?.passId || null), followUpTo: row.followUpTo ?? null });
  }

  /**
   * The run's final text: the assistant text that runs up to `index` in the row's feedback. A terminal marker is at
   * `length - 1`, so its text is the run just before it; a run that ends with no marker of its own (a closure, an
   * abort target) has its text at the end, `length`.
   */
  const accountOf = (feedback, index) => correlateDecisionCase(feedback || [], index).join('\n') || null;

  /**
   * LIN-4535 (D5, the ender, finding-cc3d47df): a run that ends ends the person findings its brief carried. The brief
   * records what it carried (lib/records/run-brief.js, the query log); a run that composed no brief ends none, so a
   * finding nobody was briefed on stays open for the next run. Harbour ends them (by `harbour`, never the agent).
   */
  async function endCarriedFindings(urlKey, runId) {
    const carried = await recordsStore.carriedOfRun(urlKey, runId);
    if (!carried.size) return [];
    const { versions } = await recordsStore.read(urlKey, runId);
    const taskId = versions.at(-1)?.in ?? null;
    if (!taskId) return [];
    const findings = await recordsStore.find(urlKey, { kind: 'finding', state: 'open', inRef: taskId });
    return endCarriedPersonFindings({ urlKey, runId, carried, findings });
  }

  async function endRunOf(urlKey, row, state, feedback, index, { keepCarried = false } = {}) {
    const runId = runOfRow(row);
    if (!runId) return null;
    const ended = await recordsStore.endRun(urlKey, runId, { state, account: accountOf(feedback, index), at: now().toISOString() });
    if (keepCarried) return ended;
    // Best effort, like the run's other records: the run has ended, and a finding that is not ended is ended by the next run that carries it.
    try {
      await endCarriedFindings(urlKey, runId);
    } catch (err) {
      console.error(`[run-records] the findings carried by run ${runId} were not ended: ${err?.message || err}`);
    }
    return ended;
  }

  return {
    /** A row was taken: open its run (or reopen the run a custom resume or a wake carries). */
    async onTaken(row) {
      const runId = runOfRow(row);
      if (!runId) return null;
      const starts = startsRunRow({ kind: row.kind, followUpTo: row.followUpTo ?? null });
      // LIN-4501: a run that starts here opens in its ticket's task (taskForTake). A resume or wake keeps the task its
      // run already has, so it names none.
      const taskId = starts ? await taskForTake(row) : null;
      return recordsStore.openRun(row.urlKey, {
        id: runId,
        stage: starts ? row.kind : null,
        taskId,
        // Only a run-starting row names its lineage; a resume or wake keeps the lineage its run already has.
        lineage: starts ? String(row?.stepId || runId) : null,
        at: now().toISOString()
      });
    },

    /**
     * Feedback landed on a row. `entry` is the entry just written; `feedback` is the row's whole feedback, in order;
     * `steps` the step values the store read after the write (`stepsAfterEntry`, lib/step-state.js: the row's, and for
     * an abort row its target's), null when the entry states no status. The run ends when its step ended on this entry
     * (LIN-4623, the step-state rule); any other entry changes nothing.
     */
    async onFeedback(row, entry, feedback, steps = null) {
      if (!steps) return null;
      if (row.abort === true) {
        // An abort row's [aborted] stops the run of the row it targets; the target's own feedback carries the text.
        if (!readRow || !row.abortTo) return null;
        const status = runEndOf(steps.get(row.abortTo), entry);
        if (!status) return null;
        const target = await readRow(row.urlKey, row.abortTo);
        return target ? endRunOf(row.urlKey, target, status, target.feedback, (target.feedback || []).length) : null;
      }
      const status = runEndOf(steps.get(row._id), entry);
      if (!status) return null;
      const ended = await endRunOf(row.urlKey, row, status, feedback, (feedback || []).length - 1);
      // LIN-4515: a done implementation or audit run gets the change for the PR it reported, if its stage wrote none.
      // Fire-and-forget (finding-a8b61efc): the backstop reads the PR over the network, and the run has already ended
      // above, so the runner's terminal feedback write never waits on GitHub. The other merge recorders do the same.
      if (status === 'done' && changeBackstop && CHANGE_STAGES.includes(row.kind)) {
        const started = Promise.resolve().then(() => changeBackstop({ urlKey: row.urlKey, runId: runOfRow(row), feedback }));
        started.catch((err) => console.log(`[change-backstop] ${row.urlKey} ${runOfRow(row)}: ${err?.message || err}`));
      }
      return ended;
    },

    /**
     * Rows were closed by a bookkeeping stamp (lib/dispatch-store.js `_closeRows`, `stampBookkeeping`).
     * @param {object[]} rows - the closed rows as written (with their feedback)
     * @param {{reason: string, terminal?: 'done'|'failed'|'aborted'|null}} closure
     */
    async onClosed(rows, { reason, terminal = null }) {
      if (CARRIED_ON.includes(reason)) return 0;
      const keepCarried = OVERTAKEN.includes(reason);
      let ended = 0;
      for (const row of rows) {
        if (await endRunOf(row.urlKey, row, terminal ?? 'aborted', row.feedback, (row.feedback || []).length, { keepCarried })) ended += 1;
      }
      return ended;
    }
  };
}
