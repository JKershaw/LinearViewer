// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4623 (P4 of LIN-4617): the liveness detectors' wait state (`computeWait`, lib/liveness-detectors.js) honours the
 * closed stamp.
 *
 * A step closed by a closer's stamp (the ticket closer, the lineage closer, an operator; any reason but `handed-on`) has
 * ended with no outcome of its own: the step-state rule reads it stopped (docs/architecture/runs-and-steps.md). Before
 * LIN-4623 `computeWait` read only the wake markers, so a step that had posted `[pending]` and was then closed still
 * read as parked: it could hold a cycle open, or cover a waiter that in fact waits on nothing that will ever answer.
 *
 * Driven through the public detector on the LIN-3238 cycle shape (a parent and a child, each parked on the other).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4623-compute-wait-closed.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { detectStoppedOrCircularWait } from '../../lib/liveness-detectors.js';

const PARENT = '8608873d-0000-0000-0000-000000000001';
const CHILD = '2550fd09-0000-0000-0000-000000000002';
const NOW = Date.parse('2026-10-02T15:20:00.000Z');

function rowsByLineage({ childStamp = null } = {}) {
  return new Map([
    [PARENT, [{
      id: PARENT, kind: 'custom', status: 'taken', reportsTo: null, followUpTo: null, issueIdentifier: 'LIN-3238',
      stepId: PARENT, dispatchedAt: '2026-10-02T14:14:00.000Z', resolvedAt: '2026-10-02T14:14:00.000Z', bookkeeping: null,
      feedback: [{ message: `[pending] waiting on the close-out session (dispatch ${CHILD}) to merge`, timestamp: '2026-10-02T15:04:38.966Z' }]
    }]],
    [CHILD, [{
      id: CHILD, kind: 'close-out', status: 'taken', reportsTo: PARENT, followUpTo: null, issueIdentifier: 'LIN-3238',
      stepId: CHILD, dispatchedAt: '2026-10-02T15:04:00.000Z', resolvedAt: '2026-10-02T15:04:00.000Z', bookkeeping: childStamp,
      feedback: [{ message: '[pending] I am waiting on the orchestrator to dispatch an implementation beat', timestamp: '2026-10-02T15:12:57.700Z' }]
    }]]
  ]);
}

const detect = (rows, now = NOW) => detectStoppedOrCircularWait({ now, waiters: [...rows.keys()].map(lineageId => ({ lineageId })), rowsByLineage: rows });

describe('LIN-4623: computeWait honours the closed stamp', () => {
  test('control: with no stamp the two parked steps form a cycle (LIN-3238)', () => {
    const { chains } = detect(rowsByLineage());
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'cycle');
  });

  test('a closed-stamped step is not waiting: it breaks the cycle and is the dead leaf its waiter was left on', () => {
    const stamp = { at: '2026-10-02T15:14:00.000Z', by: 'harbour', reason: 'ticket-closed' };
    const { chains } = detect(rowsByLineage({ childStamp: stamp }));
    assert.ok(!chains.some(c => c.shape === 'cycle'), 'a closed step cannot hold a cycle open');
    for (const c of chains) assert.ok(!c.waiters.includes(CHILD), 'the closed step is never reported as a waiter');
    const orphan = chains.find(c => c.shape === 'orphan');
    assert.ok(orphan, 'the parent waits on a step that ended without waking it: an orphan');
    assert.deepEqual(orphan.leafLineages, [CHILD]);
  });

  test('a handed-on stamp is not an ending: the step keeps waiting (the cycle stands)', () => {
    const stamp = { at: '2026-10-02T15:14:00.000Z', by: 'harbour', reason: 'handed-on' };
    const { chains } = detect(rowsByLineage({ childStamp: stamp }));
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'cycle');
  });

  test('a stamp written after the instant being read is not yet there (a replay at an earlier tick)', () => {
    const stamp = { at: '2026-10-02T15:30:00.000Z', by: 'harbour', reason: 'ticket-closed' };
    const { chains } = detect(rowsByLineage({ childStamp: stamp }), NOW);
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'cycle');
  });
});
