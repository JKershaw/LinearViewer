// Is this run or session over? Decided by the dispatch terminal markers
// (lib/dispatch-terminal.js), so it lives with Runs & dispatch rather than in a
// Web route (LIN-3717). Moved byte for byte out of routes/dashboard.js, which
// re-exports `enrichLoop`, `isTerminalLoop` and `sessionIsTerminal` so existing
// importers (server.js, routes/task-chat.js) keep resolving there.
import { deriveTerminalStatus, deriveCompletedAt, isRowClosed, findWakeEvent, isWaitingWakeMarker } from './dispatch-terminal.js';
import { runStatesOfSession } from './run-view.js';
import { isEndedState } from './step-state.js';

// A run is summarisable only once it is immutable. agentState is terminal at
// 'complete'/'error'; until then a summary would snapshot a moving target and
// the cache (keyed on the immutable run) would serve stale content.
export const TERMINAL_AGENT_STATES = new Set(['complete', 'error']);

// Map a dispatch terminal-feedback marker → a Loop agentState. `skipped`
// (LIN-946/LIN-951) is terminal-BENIGN → 'complete', NOT 'error': the runner
// refused a cascade abort into a human-continued session, which is an ended run,
// not a failed one. Deliberately distinct from `aborted` (→ 'error') so a skip is
// never rendered as an errored/aborted session.
export const MARKER_TO_AGENT_STATE = { done: 'complete', failed: 'error', aborted: 'error', skipped: 'complete' };

/**
 * Derive the *effective* agent state for a run.
 *
 * The Loop builder (lib/pipeline-loops.js) leaves a taken dispatch as 'running'
 * until a agent 'completed'/'failed' entry decorates it. But the dispatch
 * runner's own terminal signal is a "[done]"/"[failed]"/"[aborted]" feedback
 * marker (lib/dispatch-terminal.js — the same seam the proxy watch endpoint
 * reads). Without folding that in, every marker-but-no-agent run shows
 * "running" forever — the "all sessions appear in progress" report (LIN-509),
 * which also left the summary button permanently disabled. A terminal marker
 * therefore wins over a non-terminal derived state. Read-only; never mutates a
 * stored record, and never downgrades a state the builder already called terminal.
 *
 * @param {Object} loop
 * @returns {string} effective agentState
 */
export function effectiveAgentState(loop) {
  if (!loop) return 'running';
  if (TERMINAL_AGENT_STATES.has(loop.agentState)) return loop.agentState;
  // Prefer the terminal status pipeline-loops pre-derived at build time (present
  // on every reconstructed loop); fall back to scanning raw feedback for loops
  // built elsewhere. The lean feed drops raw feedback[], so this read must not
  // depend on it (LIN-622).
  const marker = loop.terminalStatus !== undefined ? loop.terminalStatus : deriveTerminalStatus(loop.feedback);
  if (marker) return MARKER_TO_AGENT_STATE[marker];
  // LIN-3364: a row closed at the source (bookkeeping stamp) is complete, so the
  // enriched agentState agrees with isTerminalLoop (precedent: skipped -> complete).
  return isRowClosed(loop) ? 'complete' : loop.agentState;
}

// Exported (LIN-2773 Area 4) so every "is this loop terminal" reader reuses this EXACT predicate rather than hand-rolling an equivalent: two independently-maintained checks is a
// disagreement class LIN-1728 already met as a prior incident.
export function isTerminalLoop(loop) {
  return !!loop && (TERMINAL_AGENT_STATES.has(loop.agentState) || isRowClosed(loop));
}

// Marker-aware terminal check for a raw session loop (loops from
// getRunsForWorkspace / the read-model are not pre-enriched).
export function loopIsTerminal(loop) {
  return isTerminalLoop(enrichLoop(loop));
}

/**
 * Has the run ended (cacheable / summarisable)? The step-state rule's run state (LIN-4622: `runStatesOfSession`,
 * lib/run-view.js; docs/architecture/runs-and-steps.md): done, failed or stopped. A run whose supervisor step ended is
 * still running while a worker is unfinished and active in the last 15 minutes, and a quiet unfinished worker under it
 * reads stopped, so a finished run never shows anything running. Exported (LIN-632) so the run page, the Runs page, the
 * background summary precompute (server.js → materializer) and the chat tools share this one gate. It replaces the
 * anchor-loop terminality this module read off the markers before.
 *
 * @param {Object} session - A run record (getRunsForWorkspace shape, lean or not).
 * @returns {boolean}
 */
export function sessionIsTerminal(session) {
  const loops = Array.isArray(session?.loops) ? session.loops : [];
  return loops.length > 0 && isEndedState(runStatesOfSession(session).runState);
}

/**
 * Enrich a Loop with its effective (marker-aware) agentState and completion
 * time. Returns a shallow copy; the stored record is never mutated.
 * @param {Object} loop
 * @returns {Object}
 */
// Exported (LIN-2444) so every reader that shapes loops shares one enrichment:
// `resolveDisposition` (lib/run-liveness.js) reads `agentState`, and a second local
// enrichment would drift from this one silently, so two readers would then disagree
// about whether a run can take a reply.
export function enrichLoop(loop) {
  // Prefer the build-time terminal completion (present on every reconstructed
  // loop); fall back to scanning raw feedback for loops built elsewhere. The
  // lean feed drops raw feedback[], so this must not depend on it (LIN-622).
  const terminalCompletedAt = loop.terminalCompletedAt !== undefined
    ? loop.terminalCompletedAt
    : deriveCompletedAt(loop.feedback);
  return {
    ...loop,
    agentState: effectiveAgentState(loop),
    // LIN-3364: a closed row's completion is the close time, not its resolvedAt.
    completedAt: terminalCompletedAt
      || (isRowClosed(loop) ? (loop.bookkeeping.at || null) : (isTerminalLoop(loop) ? (loop.resolvedAt || null) : null))
  };
}

/**
 * Is a single ENRICHED loop (effectiveAgentState applied) waiting on a human?
 *
 * Two independent runner channels, unioned (LIN-1005 — neither subsumes the
 * other): (a) an agent-status `blocked` entry surfaces as `agentState==='waiting'`
 * (lib/pipeline-loops.js `_deriveAgentState`), and (b) a `[blocked]`
 * *feedback* marker (`WAITING_WAKE_MARKERS`, lib/dispatch-terminal.js; `[pending]`
 * is not a wait, LIN-1025), pre-derived at build time as `wakeMarker` so this read is
 * lean-safe (never touches raw `feedback[]`, which the feed drops). Terminal wins:
 * a run that actually finished (a terminal feedback marker folded in by
 * `effectiveAgentState`, or a native complete/error) is never waiting.
 *
 * @param {Object} loop - enriched loop (post-`enrichLoop`)
 * @returns {boolean}
 */
export function loopIsWaiting(loop) {
  if (!loop || isTerminalLoop(loop)) return false;
  if (loop.agentState === 'waiting') return true;
  // Prefer the build-time `wakeMarker` (present on every reconstructed loop, lean
  // or not); fall back to scanning raw feedback for loops built elsewhere.
  const marker = loop.wakeMarker !== undefined
    ? loop.wakeMarker
    : (findWakeEvent(loop.feedback)?.marker || null);
  return isWaitingWakeMarker(marker);
}

// ─── A loop read without its step: the per-row rule (LIN-4621) ─────────────────────────────────────────────────
//
// The Live console reads its loops with each row's step (`getLoopsForWorkspace`'s `withSteps`) and decides from the
// step-state rule (lib/step-state.js). The readers that still hand lib/live-console.js a loop WITHOUT a step (the
// observer sweep's `classifyLoop` through `isLoopActive`, the closer and chat tool through the sweep, and the tests that
// build bare loops) keep the per-row answer they had. That rule moved here unchanged from lib/live-console.js, so the
// Live console holds no per-row finished-ness rule of its own; LIN-4623 retires it with its last reader.

/**
 * Is a loop read without its step a running agent, by its own row? A build-time terminal fact wins over a stale
 * agent state, and a row closed at the source (bookkeeping stamp, LIN-3364) is not running. Byte for byte the
 * `isLoopActive` body before LIN-4621.
 * @param {Object} loop
 * @returns {boolean}
 */
export function rowLoopIsRunning(loop) {
  if (!loop || typeof loop !== 'object') return false;
  if (loop.terminalStatus) return false;
  if (isRowClosed(loop)) return false;
  return loop.agentState === 'running';
}

/**
 * A loop's own end, from its row: the terminal status its own feedback carries and that entry's time (the build-time
 * `terminalStatus` / `terminalCompletedAt`, lib/pipeline-loops.js). For a loop read without its step this is its
 * outcome; for one read with its step it is only "its own end", a time on the timeline, never an outcome (the step's
 * state decides that).
 * @param {Object} loop
 * @returns {{status: string|null, completedAt: *}}
 */
export function rowLoopEnd(loop) {
  return { status: loop?.terminalStatus || null, completedAt: loop?.terminalCompletedAt || null };
}
