/**
 * LIN-4531 (LIN-4529 plan D3): run liveness, the one leaf that says whether a run's session can still take a follow-up.
 *
 * Moved unchanged in meaning from the ruling predicate (retired, LIN-4541): `REAP_INACTIVITY_MS` and `resolveDisposition`, the press-time
 * mapping every ask and answer reads (the answer route; the cards' read-only rule, LIN-4532). This module is their one home. Pure:
 * no I/O, `now` injected. `runLoopFactsOf` reads the same facts from a raw dispatch row, so a
 * route that holds only the row (the answer route) asks the same question the cards ask of a loop.
 */

import { isRowClosed, isWaitingWakeMarker } from './dispatch-terminal.js';
import { isEndedState, statusWordOf, stepValuesOf } from './step-state.js';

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
 * Resolve a loop's press-time reply disposition — a TOTAL mapping (LIN-1728
 * Revision 3, F8): every loop state maps to exactly one of four
 * dispositions, resolved fresh at press time and never stored (liveness
 * decays, so a stored flag would lie to the operator by the time they act
 * on it).
 *
 *   - `resumable` — permanently-parked-blocked (never reaped while
 *     `[blocked]`) OR freshly terminal within the reap window. Both take
 *     simple-dispatcher's plain no-force `resume` branch
 *     (`followup.js`'s `resolveFollowUpTarget`: a terminal loop is not an
 *     active phase, so `!active` and `forced: false`) — same button, same
 *     no-force follow-up, so they share one disposition.
 *   - `gone` — terminal, past the reap window. "Reply & start a run" is a
 *     different action, labelled honestly as such by the call site.
 *   - `mid-turn` — non-terminal, actively running. Hold rather than collide
 *     with a live writer.
 *   - `indeterminate` — the residual non-terminal/non-blocked/non-running
 *     case (e.g. a lean loop mid-transition between agent states).
 *     Read-only, distinct wording from `mid-turn` at the call site.
 *
 * @param {{terminalStatus?: string|null, terminalCompletedAt?: string|Date|null, bookkeeping?: object|null, wakeMarker?: string|null, agentState?: string|null}} loop
 * @param {{now: Date}} opts
 * @returns {'resumable'|'gone'|'mid-turn'|'indeterminate'}
 */
export function resolveDisposition(loop, { now }) {
  if (!loop.terminalStatus && isWaitingWakeMarker(loop.wakeMarker)) return 'resumable';
  // A stamped (closed) row has no live writer, whatever its agentState says (LIN-3364):
  // it ages from the stamp like a terminal one.
  if (loop.terminalStatus || isRowClosed(loop)) {
    const endedAt = loop.terminalCompletedAt || loop.bookkeeping?.at;
    const completedAtMs = endedAt ? new Date(endedAt).getTime() : NaN;
    const age = Number.isFinite(completedAtMs) ? now.getTime() - completedAtMs : Infinity;
    return age <= REAP_INACTIVITY_MS ? 'resumable' : 'gone';
  }
  if (loop.agentState === 'running') return 'mid-turn';
  return 'indeterminate';
}

/**
 * The loop-shaped facts `resolveDisposition` reads, for a raw dispatch row (history or queue), from the row's step by the
 * step-state rule (LIN-4623; lib/step-state.js), never from the row's own markers:
 *  - an ended step (done, failed, stopped) is terminal, with its status word and its end (`lineageCompletedAt`);
 *  - a step waiting on a person (`[blocked]`) is the waiting marker that makes a run resumable at any age (LIN-2079);
 *  - a working or parked step on a taken row is the one live writer (`running`);
 *  - anything else (a queued row) has none (`indeterminate`).
 * The row's own stamp is passed through: `resolveDisposition` ages a closed row from it.
 *
 * `step` is the row's step as the store shows it (`stepViewOfId`: `{storedState, status, completedAt}`); a row given
 * alone is read as a step of its own by the same rule.
 * @param {{feedback?: Array, bookkeeping?: object|null, status?: string}} row
 * @param {{storedState: string, status: string|null, completedAt: *}|null} [step]
 * @returns {{terminalStatus: string|null, terminalCompletedAt: string|null, bookkeeping: object|null, wakeMarker: string|null, agentState: string|null}}
 */
export function runLoopFactsOf(row, step = null) {
  const s = step ?? stepOfRowAlone(row);
  const ended = isEndedState(s.storedState);
  return {
    terminalStatus: ended ? (s.status || s.storedState) : null,
    terminalCompletedAt: ended ? (s.completedAt ?? null) : null,
    bookkeeping: row?.bookkeeping || null,
    wakeMarker: s.storedState === 'waiting' ? 'blocked' : null,
    agentState: (s.storedState === 'working' || s.storedState === 'parked') && row?.status === 'taken' ? 'running' : null,
  };
}

/** A row read as a step of its own, by the rule: `{storedState, status, completedAt}`. */
function stepOfRowAlone(row) {
  const values = row ? stepValuesOf([row]).get(row._id ?? row.id) : null;
  if (!values) return { storedState: 'queued', status: null, completedAt: null };
  return {
    storedState: values.stepState,
    status: statusWordOf({ status: row.status, stepState: values.stepState, lineageStatus: values.lineageStatus }),
    completedAt: values.lineageCompletedAt ?? null
  };
}
