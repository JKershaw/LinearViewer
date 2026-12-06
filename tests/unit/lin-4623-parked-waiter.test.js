// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4623 (P4 of LIN-4617): the live-parked-waiter predicate the liveness sweep (`sweepD2`, LIN-3258) and the CI wake
 * sweep (LIN-3661) share reads the step-state rule. Moved from lib/dispatch-terminal.js (`isLiveParkedWaiter`, which read
 * the row's own `[pending]` marker, terminal status, stamp and history status) to lib/step-state.js (`isParkedWaiter`,
 * which reads the step's stored state the Loop carries). Each old case is kept in the rule's terms: its exclusions are
 * now states of the step (waiting, working, done, failed, stopped), and a row stamped closed or one that never ran reads
 * stopped by the rule.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4623-parked-waiter.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isParkedWaiter, storedStateOf } from '../../lib/step-state.js';

describe('isParkedWaiter (LIN-3661 predicate, on the step-state rule since LIN-4623)', () => {
  const parked = { source: 'history', historyStatus: 'taken', storedStepState: 'parked', stepState: 'parked' };

  test('a history loop whose step is parked is a live parked waiter', () => {
    assert.equal(isParkedWaiter(parked), true);
  });

  test('each exclusion (the old cases, as step states)', () => {
    assert.equal(isParkedWaiter(null), false);
    assert.equal(isParkedWaiter({ ...parked, storedStepState: 'waiting' }), false, 'blocked on a person (old: wakeMarker blocked)');
    assert.equal(isParkedWaiter({ ...parked, storedStepState: 'working' }), false, 'no wait (old: wakeMarker null)');
    assert.equal(isParkedWaiter({ ...parked, storedStepState: 'stopped' }), false, 'aborted, or closed by a stamp (old: terminalStatus aborted; bookkeeping)');
    for (const status of ['cancelled', 'expired']) {
      assert.equal(isParkedWaiter({ ...parked, historyStatus: status, storedStepState: storedStateOf({ status }) }), false, `${status}: never ran, reads stopped`);
    }
    for (const state of ['done', 'failed']) assert.equal(isParkedWaiter({ ...parked, storedStepState: state }), false, state);
    assert.equal(isParkedWaiter({ source: 'live', storedStepState: 'queued' }), false, 'a row still queued');
  });

  test('the step, not the row: a row whose own last marker was [pending] does not wait once its step has moved on', () => {
    // A delivery parked, then another delivery of the step was picked up: the step is working, so this row waits on nothing.
    assert.equal(isParkedWaiter({ ...parked, wakeMarker: 'pending', storedStepState: 'working' }), false);
  });
});
