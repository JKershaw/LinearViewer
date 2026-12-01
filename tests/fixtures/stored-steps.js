/**
 * The stored step state a hand-built fixture loop stands for (LIN-4622).
 *
 * In production every loop the run builders return carries its step's stored state (`stepState`, written by the
 * step-state rule on every row, lib/step-state.js) and the run page reads that (lib/run-view.js). The run-page fixtures
 * predate it: they describe a loop by its build-time facts (`terminalStatus`, a closed stamp, a `[blocked]`), often
 * without the feedback entries that would back them, so the rule itself cannot re-derive them. This helper gives each
 * fixture loop the `stepState` a store would hold for the row it describes, so those tests keep asserting what they
 * always asserted, now through the page's one reading. A loop that already says its `stepState` keeps it.
 *
 * Test-only. It is a description of fixtures, not a second rule: the run page never calls it, and
 * `tests/unit/lin-4622-surfaces-characterization.test.js` reads real stored rows through the real store instead.
 */
import { findWakeEvent } from '../../lib/dispatch-terminal.js';

const END_STATE = Object.freeze({ done: 'done', skipped: 'done', complete: 'done', failed: 'failed', aborted: 'stopped' });

/** The stored state of the row a fixture loop describes. */
export function storedStepOf(loop) {
  if (!loop) return loop;
  if (loop.source === 'live' || loop.agentState === 'queued') return 'queued';
  if (loop.terminalStatus) return END_STATE[loop.terminalStatus] ?? 'stopped';
  if (loop.bookkeeping && loop.bookkeeping.reason !== 'handed-on') return 'stopped';
  const marker = loop.wakeMarker !== undefined ? loop.wakeMarker : (findWakeEvent(loop.feedback)?.marker || null);
  if (marker === 'blocked') return 'waiting';
  if (marker === 'pending') return 'parked';
  return 'working';
}

/** A copy of `session` whose every loop says the stored step state it stands for (`storedStepOf`). */
export function withStoredSteps(session) {
  if (!session || !Array.isArray(session.loops)) return session;
  return { ...session, loops: session.loops.map(loop => (loop && loop.stepState === undefined ? { ...loop, stepState: storedStepOf(loop) } : loop)) };
}
