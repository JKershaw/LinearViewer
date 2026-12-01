/**
 * LIN-4531 (LIN-4529 plan D3): run liveness, the one leaf that says whether a run's session can still take a follow-up.
 *
 * Moved unchanged in meaning from the ruling predicate (retired, LIN-4541): `REAP_INACTIVITY_MS` and `resolveDisposition`, the press-time
 * mapping every ask and answer reads (the answer route; the cards' read-only rule, LIN-4532). This module is their one home. Pure:
 * no I/O, `now` injected. LIN-4623: it reads the run tail's STEP (`runStepOf`, the step-state rule), so a route that holds
 * only the row (the answer route) asks the step the same question every surface asks.
 */

import { isEndedState, stepValuesOf } from './step-state.js';
import { stepValueOf } from './wire-names.js';

// Mirrors simple-dispatcher's REAP_INACTIVITY_MS (config.js, LIN-4172): the
// RECORD window. A terminal session's record, the thing a follow-up resumes
// from, is kept this long after its last activity; past it the record is
// deleted and `resumable` no longer applies. This is deliberately NOT SD's
// CLONE_REAP_INACTIVITY_MS (24 h): once the clone is gone a follow-up still
// resumes, because SD re-clones the recorded folder on resume (LIN-4171). So
// the only question this constant answers is "is the record still there?".
// The two repos share no config source of truth, so this is a duplicated
// constant, not an import — the drift risk this creates is tracked as
// LIN-2201 rather than fixed here (routed-around contract gap, small and
// self-limiting: a mislabeled reply-button action, backstopped by SD's own
// async `no-session` rejection when the guess is wrong). It is exported so the
// tests read this one copy instead of keeping their own.
export const REAP_INACTIVITY_MS = 7 * 86400000; // 7d

/**
 * Resolve a run's press-time reply disposition from its tail's STEP (LIN-4623: the step-state rule, lib/step-state.js;
 * never the row's own markers or agent status) — a TOTAL mapping (LIN-1728 Revision 3, F8): every step state maps to
 * exactly one of four dispositions, resolved fresh at press time and never stored (liveness decays, so a stored flag
 * would lie to the operator by the time they act on it).
 *
 *   - `resumable` — a step waiting on a person (`[blocked]`: never reaped while waiting, LIN-2079) OR an ended step
 *     (done, failed, stopped) within the reap window, or a row closed at the source (a stamp) within it. Both take
 *     simple-dispatcher's plain no-force `resume` branch (`followup.js`'s `resolveFollowUpTarget`: a terminal loop is
 *     not an active phase, so `!active` and `forced: false`) — same button, same no-force follow-up.
 *   - `gone` — ended or closed, past the reap window. "Reply & start a run" is a different action, labelled honestly
 *     as such by the call site.
 *   - `mid-turn` — a working or parked step on a taken row: the one live writer. Hold rather than collide with it.
 *   - `indeterminate` — the residual case (a row still queued). Read-only, distinct wording from `mid-turn`.
 *
 * An ended step ages from its end (`completedAt`); a closed row (any stamp, LIN-3364: it has no live writer, whatever
 * its step says) ages from its end, else from the stamp (`closedAt`). No time reads as past the window.
 *
 * @param {{state: string, completedAt?: *, closed?: boolean, closedAt?: *, taken?: boolean}} step  `runStepOf`
 * @param {{now: Date}} opts
 * @returns {'resumable'|'gone'|'mid-turn'|'indeterminate'}
 */
export function resolveDisposition(step, { now }) {
  if (step.state === 'waiting') return 'resumable';
  if (isEndedState(step.state) || step.closed) {
    const endedAt = step.completedAt || step.closedAt;
    const completedAtMs = endedAt ? new Date(endedAt).getTime() : NaN;
    const age = Number.isFinite(completedAtMs) ? now.getTime() - completedAtMs : Infinity;
    return age <= REAP_INACTIVITY_MS ? 'resumable' : 'gone';
  }
  if ((step.state === 'working' || step.state === 'parked') && step.taken) return 'mid-turn';
  return 'indeterminate';
}

/**
 * The step `resolveDisposition` reads, for a raw dispatch row (history or queue): the row's step by the step-state rule
 * (LIN-4623), its stored state and its end (null while it has not ended), plus the row's own stamp (`closed`,
 * `closedAt`: a closed row ages from the stamp) and whether the row was taken (a working step's live writer).
 *
 * `step` is the row's step as the store shows it (`stepViewOfId`: `{storedState, completedAt}`); a row given alone is
 * read as a step of its own by the same rule.
 * @param {{feedback?: Array, bookkeeping?: object|null, status?: string}} row
 * @param {{storedState: string, completedAt: *}|null} [step]
 * @returns {{state: string, completedAt: *, closed: boolean, closedAt: *, taken: boolean}}
 */
export function runStepOf(row, step = null) {
  const s = step ?? stepOfRowAlone(row);
  return {
    state: s.storedState,
    completedAt: isEndedState(s.storedState) ? (s.completedAt ?? null) : null,
    closed: !!row?.bookkeeping,
    closedAt: row?.bookkeeping?.at ?? null,
    taken: row?.status === 'taken',
  };
}

/** A row read as a step of its own, by the rule: `{storedState, completedAt}`. */
function stepOfRowAlone(row) {
  const values = row ? stepValuesOf([row]).get(row._id ?? row.id) : null;
  if (!values) return { storedState: 'queued', completedAt: null };
  return { storedState: values.stepState, completedAt: stepValueOf(values, 'stepCompletedAt') };
}
