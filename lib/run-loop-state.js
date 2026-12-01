// Is this run or session over, and when did a loop's step end? Decided by the step-state rule (lib/step-state.js,
// docs/architecture/runs-and-steps.md), so it lives with Runs & dispatch rather than in a Web route (LIN-3717).
// routes/dashboard.js re-exports `enrichLoop`, `isTerminalLoop` and `sessionIsTerminal` so existing importers
// (server.js, routes/task-chat.js) keep resolving there.
//
// LIN-4623: the per-row rule this module kept (the Loop's own `agentState` and terminal marker folded into an
// "effective" agent state, `loopIsWaiting` over the row's wake marker, and the Live console's per-row fallback,
// `rowLoopIsRunning` / `rowLoopEnd`) is deleted with the Loop fields it read. Every answer here is the loop's step's.
import { runStatesOfSession } from './run-view.js';
import { isEndedState, stepStateOfLoop, stepViewOfLoop } from './step-state.js';

/**
 * Has this loop's work ended? Its step's state (`stepStateOfLoop`: the step view a run read carries, as its run shows
 * it): done, failed or stopped. A sibling worker is another step, so its `[done]` never ends this one (LIN-1469 I1).
 * Exported (LIN-2773 Area 4) so every "is this loop terminal" reader reuses this one predicate.
 * @param {Object} loop
 * @returns {boolean}
 */
export function isTerminalLoop(loop) {
  return !!loop && isEndedState(stepStateOfLoop(loop).state);
}

/**
 * Has the run ended (cacheable / summarisable)? The step-state rule's run state (LIN-4622: `runStatesOfSession`,
 * lib/run-view.js; docs/architecture/runs-and-steps.md): done, failed or stopped. A run whose supervisor step ended is
 * still running while a worker is unfinished and active in the last 15 minutes, and a quiet unfinished worker under it
 * reads stopped, so a finished run never shows anything running. Exported (LIN-632) so the run page, the Runs page, the
 * background summary precompute (server.js → materializer) and the chat tools share this one gate.
 *
 * @param {Object} session - A run record (getRunsForWorkspace shape, lean or not).
 * @returns {boolean}
 */
export function sessionIsTerminal(session) {
  const loops = Array.isArray(session?.loops) ? session.loops : [];
  return loops.length > 0 && isEndedState(runStatesOfSession(session).runState);
}

/**
 * A Loop with its completion time (`completedAt`): when its step ended (`stepViewOfLoop`: the step view's
 * `stepCompletedAt`, else the rule's single-delivery end), or, for a step that ended
 * with no end time of its own, the row's close stamp's time when it carries one (LIN-3364: a closed row completes at
 * the close, or at null for a stamp with no time), else the row's archive time. Null while the step has not ended.
 * Returns a shallow copy; the stored record is never mutated. Exported (LIN-2444) so every reader that shapes loops
 * shares one enrichment.
 * @param {Object} loop
 * @returns {Object}
 */
export function enrichLoop(loop) {
  const step = stepViewOfLoop(loop);
  const fallback = loop?.bookkeeping ? (loop.bookkeeping.at || null) : (loop?.resolvedAt || null);
  return {
    ...loop,
    completedAt: isEndedState(step.state) ? (step.completedAt || fallback) : null
  };
}
