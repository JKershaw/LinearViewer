/**
 * LIN-4623 (P4 of LIN-4617): `followUpForLoop`'s `force` (lib/follow-up-dispatch.js) reads the step-state rule.
 *
 * `force` overrides the runner's liveness guard, so a follow-up can resume a session that has ended. The private rule it
 * replaced (`isLoopTerminal`) was three clauses over the row: `agentState` complete/error, the row's own
 * `terminalStatus` (done/failed/aborted/skipped), or a bookkeeping stamp on the row (`isRowClosed`). Each case below is
 * one behaviour of that rule, driven through the real Loop builder over rows whose step view the rule derives
 * (`withStepViewByRule`, the store's `stepViewsOf` stand-in), and states what the old rule answered beside what the
 * step-state rule answers. Where the two differ, the case says why.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4623-follow-up-terminal.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { __internal } from '../../lib/pipeline-loops.js';
import { followUpForLoop, deriveFollowUpDispatch } from '../../lib/follow-up-dispatch.js';
import { withStepViewByRule } from '../fixtures/step-view-stub.js';

const NOW = new Date('2026-11-30T12:00:00.000Z');
const at = (min) => new Date(NOW.getTime() - min * 60_000).toISOString();

const row = (id, extra = {}) => ({
  id, issueIdentifier: 'LIN-1', kind: 'implementation', promptName: 'implementation', target: 'cli',
  status: 'taken', dispatchedAt: at(120), resolvedAt: at(120), rootItemId: id, feedback: [], ...extra
});

function loopsOf(historyItems, { agentStatusEntries = [], now = NOW } = {}) {
  return __internal._buildLoops({
    historyItems: withStepViewByRule(historyItems, { now: now.getTime() }),
    agentStatusEntries, now, lean: false
  });
}
const forceOf = (historyItems, id, opts) => followUpForLoop(loopsOf(historyItems, opts).find(l => l.loopId === id)).force;

describe('LIN-4623: follow-up force reads the step-state rule (behaviours the old isLoopTerminal had, kept)', () => {
  test('a step that ended [done] forces (old: own terminalStatus done)', () => {
    assert.equal(forceOf([row('a', { feedback: [{ message: '[done] shipped', timestamp: at(60) }] })], 'a'), true);
  });
  test('a step that ended [failed] forces (old: own terminalStatus failed)', () => {
    assert.equal(forceOf([row('a', { feedback: [{ message: '[failed] could not', timestamp: at(60) }] })], 'a'), true);
  });
  test('a step that was [aborted] forces (old: own terminalStatus aborted)', () => {
    assert.equal(forceOf([row('a', { feedback: [{ message: '[aborted] stopped by a person', timestamp: at(60) }] })], 'a'), true);
  });
  test('a row that never ran (cancelled, expired) forces (old: agentState complete / error)', () => {
    assert.equal(forceOf([row('a', { status: 'cancelled' })], 'a'), true);
    assert.equal(forceOf([row('b', { status: 'expired' })], 'b'), true);
  });
  test('a step closed with no outcome (a closer stamp on its newest delivery) forces (old: isRowClosed)', () => {
    const stamped = row('a', { bookkeeping: { at: at(30), by: 'harbour', reason: 'ticket-closed' } });
    assert.equal(forceOf([stamped], 'a'), true);
  });
  test('a step waiting on a person, parked, or working does not force (old: the same)', () => {
    assert.equal(forceOf([row('a', { feedback: [{ message: '[blocked] need a person', timestamp: at(60) }] })], 'a'), false);
    assert.equal(forceOf([row('b', { feedback: [{ message: '[pending] waiting on CI', timestamp: at(60) }] })], 'b'), false);
    assert.equal(forceOf([row('c', { feedback: [{ message: 'tool use heartbeat', timestamp: at(1) }] })], 'c'), false);
  });
  test('sibling isolation (LIN-1469 I1, LIN-1468): a sibling worker\'s [done] never forces another worker of the same run', () => {
    const sup = row('sup', { kind: 'autopilot', sessionGroupId: 'sup', feedback: [{ message: 'tool use heartbeat', timestamp: at(1) }] });
    const done = row('w1', { sessionId: 'sup', sessionGroupId: 'sup', feedback: [{ message: '[done] w1 finished', timestamp: at(30) }] });
    const live = row('w2', { sessionId: 'sup', sessionGroupId: 'sup', feedback: [{ message: 'tool use heartbeat', timestamp: at(2) }] });
    assert.equal(forceOf([sup, done, live], 'w1'), true, 'the worker that finished forces');
    assert.equal(forceOf([sup, done, live], 'w2'), false, 'its sibling, still working, does not');
  });
  test('a rework after [done]: the tail delivery taken after the end does not force (the step is working again)', () => {
    const first = row('a', { feedback: [{ message: '[done] first pass', timestamp: at(90) }] });
    const rework = row('a2', { rootItemId: 'a', followUpTo: 'a', kind: 'custom', dispatchedAt: at(60), resolvedAt: at(60) });
    assert.equal(forceOf([first, rework], 'a2'), false);
  });
});

describe('LIN-4623: where the step-state rule answers differently from the old isLoopTerminal, and why', () => {
  test('the agent-status channel alone no longer forces: "completed" / "failed" with no ending of the step (old: true)', () => {
    // Why: the agent-status store is a self-report through a separate API, not the step's state; the step has not ended,
    // so its session may still be running and the liveness guard keeps protecting it.
    const status = (s) => [{ dispatchId: 'a', taskIdentifier: 'LIN-1', status: s, action: 'implementation', timestamp: at(30) }];
    assert.equal(forceOf([row('a', { feedback: [{ message: 'tool use heartbeat', timestamp: at(40) }] })], 'a', { agentStatusEntries: status('completed') }), false);
    assert.equal(forceOf([row('a', { feedback: [{ message: 'tool use heartbeat', timestamp: at(40) }] })], 'a', { agentStatusEntries: status('failed') }), false);
  });
  test('a handed-on stamp is not an ending: a row stamped handed-on whose step goes on does not force (old: true)', () => {
    // Why: `handed-on` says the session moved on to a later delivery of the same step (docs/architecture/runs-and-steps.md).
    const handed = row('a', { bookkeeping: { at: at(50), by: 'harbour', reason: 'handed-on' } });
    assert.equal(forceOf([handed], 'a'), false);
  });
  test('an earlier delivery of a reworked step reads the step: it does not force once a rework is taken (old: true, from its own [done])', () => {
    // Why: every delivery of a step reports the step's state (LIN-4620); a rework taken after [done] means the step is
    // working again, so following up on its first delivery must not override the live session's guard.
    const first = row('a', { feedback: [{ message: '[done] first pass', timestamp: at(90) }] });
    const rework = row('a2', { rootItemId: 'a', followUpTo: 'a', kind: 'custom', dispatchedAt: at(60), resolvedAt: at(60) });
    assert.equal(forceOf([first, rework], 'a'), false);
  });
  test('a quiet unfinished worker under an ended run forces (old: false)', () => {
    // Why: the run rule shows it stopped (a finished run never shows anything running), so its session is not live.
    const sup = row('sup', { kind: 'autopilot', sessionGroupId: 'sup', feedback: [{ message: '[done] run finished', timestamp: at(40) }] });
    const quiet = row('w1', { sessionId: 'sup', sessionGroupId: 'sup', feedback: [{ message: 'tool use heartbeat', timestamp: at(100) }] });
    assert.equal(forceOf([sup, quiet], 'w1'), true);
  });
});

describe('LIN-4623: deriveFollowUpDispatch reads the tail through the same rule', () => {
  test('an anchor whose step ended forces the follow-up to its lineage tail', () => {
    const loops = loopsOf([row('a', { feedback: [{ message: '[done] shipped', timestamp: at(60) }] })]);
    assert.deepEqual(deriveFollowUpDispatch({ sessionId: 'a', loops }), { followUpTo: 'a', target: 'cli', force: true });
  });
});
