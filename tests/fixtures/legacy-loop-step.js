// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4623: a hand-built loop written in the per-row words the Loop builder used to derive (`terminalStatus`,
 * `terminalCompletedAt`, `agentState`, `wakeMarker`, plus the row's stamp), as the loop a run read gives: the step view
 * the store's `steps` read puts on every loop (`stepState`, `stepStatus`, `stepCompletedAt`, `storedStepState`,
 * `stepLastActivityAt`; lib/pipeline-loops.js `_loopRecord`), and without the deleted keys.
 *
 * The code under test reads only the step view (lib/step-state.js `stepStateOfLoop`); a fixture that says "this
 * delivery's step failed at 10:02" in the old words is translated here, once, rather than restated in every suite. The
 * translation is the reading a single-delivery step gets from those facts, in the step-state rule's order: still queued
 * reads queued, a row that never ran stopped, an abort stopped, then the end the row posted (a pause posted after it
 * decides instead), then a closing stamp (never `handed-on`) stopped with no end, then a pause (`[blocked]` waiting,
 * `[pending]` parked), else working. `agentState` other than `queued` is the agent-status channel's report and decides
 * nothing (LIN-4622 already read it so: an agent that reported "completed" with no end marker is still working).
 *
 * A loop that already carries `stepState` is returned as given (it is already in the new shape), and a loop whose
 * evidence is its raw `feedback` (no `terminalStatus` key) only loses the deleted keys: the rule reads its feedback.
 */
import { toEpochMs } from '../../lib/utils/time.js';
import { deriveRunState } from '../../lib/step-state.js';

const NEVER_RAN = new Set(['cancelled', 'expired']);
const LEGACY_KEYS = ['terminalStatus', 'terminalCompletedAt', 'agentState'];

const lastActivityOf = (loop) => {
  const beats = Array.isArray(loop.telemetry?.metrics) ? loop.telemetry.metrics : [];
  const entries = Array.isArray(loop.feedback) ? loop.feedback : [];
  const times = [
    loop.dispatchedAt, loop.takenAt, loop.agentTimestamp,
    beats.length ? beats[beats.length - 1]?.timestamp : null,
    entries.length ? entries[entries.length - 1]?.timestamp : null,
    Number.isFinite(loop.lineageLastActivityMs) ? loop.lineageLastActivityMs : null
  ].map(toEpochMs).filter(ms => ms != null);
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
};

/** The step `{state, status, completedAt}` the legacy per-row words stand for. */
export function legacyStepOf(loop) {
  const end = loop.terminalStatus ?? null;
  const at = loop.terminalCompletedAt ?? null;
  if (end === 'aborted') return { state: 'stopped', status: 'aborted', completedAt: at };
  if (loop.source === 'live' || loop.agentState === 'queued') return { state: 'queued', status: 'queued', completedAt: null };
  if (NEVER_RAN.has(loop.historyStatus)) return { state: 'stopped', status: loop.historyStatus, completedAt: null };
  if (NEVER_RAN.has(end)) return { state: 'stopped', status: end, completedAt: null };
  const wake = loop.wakeMarker ?? null;
  const paused = wake === 'blocked' || wake === 'pending';
  const pausedLast = paused && (!end || (toEpochMs(loop.wakeAt) ?? -Infinity) > (toEpochMs(at) ?? Infinity));
  if (end === 'failed' && !pausedLast) return { state: 'failed', status: 'failed', completedAt: at };
  if (end && !pausedLast) return { state: 'done', status: end === 'skipped' ? 'skipped' : 'done', completedAt: at };
  if (loop.bookkeeping && loop.bookkeeping.reason !== 'handed-on') return { state: 'stopped', status: 'closed', completedAt: null };
  if (wake === 'blocked') return { state: 'waiting', status: 'blocked', completedAt: null };
  if (wake === 'pending') return { state: 'parked', status: 'taken', completedAt: null };
  return { state: 'working', status: 'taken', completedAt: null };
}

/**
 * @param {Object} loop  a hand-built loop in the legacy per-row words
 * @returns {Object} the loop with its step view (and `ownEnd`, the end it posted, from `terminalStatus` /
 *   `terminalCompletedAt`) and without `terminalStatus` / `terminalCompletedAt` / `agentState`
 */
export function withStep(loop) {
  if (!loop || typeof loop.stepState === 'string') return loop;
  const out = { ...loop };
  for (const key of LEGACY_KEYS) delete out[key];
  // The end the delivery itself posted is the same fact under its new name, the Loop's `ownEnd` event.
  if (loop.ownEnd === undefined && loop.terminalStatus !== undefined) {
    out.ownEnd = loop.terminalStatus ? { status: loop.terminalStatus, at: loop.terminalCompletedAt ?? null } : null;
  }
  // A fixture whose evidence is its raw feedback (no build-time `terminalStatus`, or no end and no build-time
  // `wakeMarker`) is read by the rule itself, over that feedback (`stepViewOfLoop`'s single-delivery form): no view here.
  const feedbackOnly = Array.isArray(loop.feedback) && loop.feedback.length
    && (loop.terminalStatus === undefined || (!loop.terminalStatus && loop.wakeMarker === undefined));
  if (feedbackOnly) return out;
  const step = legacyStepOf(loop);
  return {
    ...out,
    stepState: step.state,
    storedStepState: step.state,
    stepStatus: step.status,
    stepCompletedAt: step.completedAt,
    stepLastActivityAt: lastActivityOf(loop)
  };
}

/** `withStep` over a list. */
export const withSteps = (loops) => (Array.isArray(loops) ? loops.map(withStep) : loops);

/**
 * A session (a run) whose loops are written in the legacy per-row words, as the store's run read gives it: each loop's
 * step view (`withStep`), then the run rule over the run's steps (`deriveRunState`, as `runStatesOf` applies it over a
 * run's rows), so a worker's `stepState` is the step as its run shows it (an unfinished worker quiet past the window
 * under an ended supervisor reads stopped) and every loop carries the run's `runState`. The supervisor step is the
 * run's root loop's (its id is the session id), else the first; steps are loops by `lineageId`, else their own id. A
 * loop already in the new shape is left as it is.
 *
 * @param {Object} session
 * @param {{now?: *}} [opts]
 * @returns {Object}
 */
export function sessionWithSteps(session, { now } = {}) {
  if (!session || !Array.isArray(session.loops)) return session;
  if (session.loops.every(l => !l || typeof l.stepState === 'string')) return session;
  const loops = session.loops.map(withStep);
  const viewed = loops.filter(l => l && typeof l.stepState === 'string' && l.stepState !== 'queued');
  if (!viewed.length) return { ...session, loops };
  const steps = new Map();
  for (const l of viewed) {
    const key = l.lineageId ?? l.loopId;
    const ms = toEpochMs(l.stepLastActivityAt);
    const prev = steps.get(key);
    if (!prev) steps.set(key, { state: l.stepState, lastActivityAt: ms, loops: [l] });
    else { prev.loops.push(l); if (ms != null && (prev.lastActivityAt == null || ms > prev.lastActivityAt)) prev.lastActivityAt = ms; }
  }
  const rootKey = [...steps].find(([, st]) => st.loops.some(l => String(l.loopId) === String(session.runId)))?.[0] ?? [...steps.keys()][0];
  const workers = [...steps].filter(([key]) => key !== rootKey);
  const run = deriveRunState({ supervisor: steps.get(rootKey), workers: workers.map(([, st]) => st), now: toEpochMs(now) ?? Date.now() });
  const shown = new Map();
  for (const l of steps.get(rootKey).loops) shown.set(l, l.stepState);
  workers.forEach(([, st], k) => { for (const l of st.loops) shown.set(l, run.workers[k].state); });
  return {
    ...session,
    loops: loops.map(l => (shown.has(l) ? { ...l, stepState: shown.get(l), runState: run.state } : l))
  };
}


/**
 * Loops (already in the new shape, or translated by `withStep`) as a run read gives them: every delivery of one step
 * reports the step's state (lib/dispatch-store.js `stepViewsOf`), the state of its newest taken delivery. A step is the
 * loops sharing a `lineageId`, else the head of their `followUpTo` chain among the loops given (a reply is taken into
 * the step it answers). A delivery still queued keeps its own view.
 *
 * @param {Array<Object>} loops
 * @returns {Array<Object>}
 */
export function oneViewPerStep(loops) {
  const list = withSteps(loops) || [];
  const byId = new Map(list.filter(Boolean).map(l => [l.loopId, l]));
  const keyOf = (loop) => {
    if (loop.lineageId != null) return loop.lineageId;
    let at = loop;
    const seen = new Set([at.loopId]);
    while (at.followUpTo && byId.has(at.followUpTo) && !seen.has(at.followUpTo)) { at = byId.get(at.followUpTo); seen.add(at.loopId); }
    return at.lineageId ?? at.loopId;
  };
  const taken = (l) => l && l.source !== 'live' && l.stepState !== 'queued';
  const newest = new Map();
  for (const l of list) {
    if (!taken(l)) continue;
    const key = keyOf(l);
    const ms = toEpochMs(l.takenAt ?? l.resolvedAt ?? l.dispatchedAt) ?? 0;
    if (!newest.has(key) || ms >= newest.get(key).ms) newest.set(key, { ms, loop: l });
  }
  return list.map((l) => {
    if (!taken(l)) return l;
    const head = newest.get(keyOf(l))?.loop;
    if (!head || head === l) return l;
    return { ...l, stepState: head.stepState, storedStepState: head.storedStepState, stepStatus: head.stepStatus, stepCompletedAt: head.stepCompletedAt, stepLastActivityAt: head.stepLastActivityAt };
  });
}
