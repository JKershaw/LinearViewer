// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/run-liveness.js: `resolveDisposition`, the total four-way press-time mapping the answer route reads
 * ("can a follow-up still find the session?"), and the reap window it mirrors from simple-dispatcher.
 *
 * Moved here from tests/unit/unanswered-decisions.test.js when the ruling predicate retired (LIN-4541, LIN-4529 P7b-2):
 * the liveness rule stayed (LIN-4529 plan D3), so its tests stay with it, unchanged in what they assert.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDisposition, REAP_INACTIVITY_MS } from '../../lib/run-liveness.js';

const NOW = new Date('2026-08-22T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

// LIN-4623: `resolveDisposition` reads the run tail's STEP (`runStepOf`: the step-state rule's stored state, its end, the
// row's stamp and whether it was taken), not the row's per-row facts (`terminalStatus`, `wakeMarker`, `agentState`, all
// deleted). Each case below asserts the disposition it always did, given the step those per-row facts stood for:
// `[blocked]` → a waiting step; a terminal marker → an ended step with that end; agent state `running` on a taken row →
// a working step that was taken; the rest → a step with no live writer (still queued).
function step(overrides = {}) {
  return { state: 'working', completedAt: null, closed: false, closedAt: null, taken: true, ...overrides };
}

describe('resolveDisposition (LIN-1728 Revision 3, F8: total mapping)', () => {
  test('permanently-parked [blocked], non-terminal → resumable', () => {
    assert.strictEqual(resolveDisposition(step({ state: 'waiting' }), { now: NOW }), 'resumable');
  });

  test('stamped (closed) running loop ages from the stamp, not mid-turn (LIN-3364 F3)', () => {
    const fresh = step({ closed: true, closedAt: new Date(NOW.getTime() - 1000 * 60 * 5) });
    assert.strictEqual(resolveDisposition(fresh, { now: NOW }), 'resumable');
    const old = step({ closed: true, closedAt: new Date(NOW.getTime() - REAP_INACTIVITY_MS - 1) });
    assert.strictEqual(resolveDisposition(old, { now: NOW }), 'gone');
    assert.strictEqual(resolveDisposition(step(), { now: NOW }), 'mid-turn');
  });

  test('terminal, exactly at the reap-window boundary → resumable (inclusive)', () => {
    const completedAt = new Date(NOW.getTime() - REAP_INACTIVITY_MS);
    assert.strictEqual(resolveDisposition(step({ state: 'done', completedAt: completedAt.toISOString() }), { now: NOW }), 'resumable');
  });

  test('terminal, one ms past the reap-window boundary → gone', () => {
    const completedAt = new Date(NOW.getTime() - REAP_INACTIVITY_MS - 1);
    assert.strictEqual(resolveDisposition(step({ state: 'done', completedAt: completedAt.toISOString() }), { now: NOW }), 'gone');
  });

  test('terminal, well within the reap window → resumable', () => {
    const completedAt = new Date(NOW.getTime() - 1000 * 60 * 5); // 5 min ago
    assert.strictEqual(resolveDisposition(step({ state: 'done', completedAt: completedAt.toISOString() }), { now: NOW }), 'resumable');
  });

  test('terminal, 3 days old (inside the 7-day record window) → resumable', () => {
    const completedAt = new Date(NOW.getTime() - 3 * DAY_MS);
    assert.strictEqual(resolveDisposition(step({ state: 'done', completedAt: completedAt.toISOString() }), { now: NOW }), 'resumable');
  });

  test('terminal, 8 days old (past the 7-day record window) → gone', () => {
    const completedAt = new Date(NOW.getTime() - 8 * DAY_MS);
    assert.strictEqual(resolveDisposition(step({ state: 'done', completedAt: completedAt.toISOString() }), { now: NOW }), 'gone');
  });

  test('terminal with no end time (defensive: missing timestamp) → gone, never resumable by default', () => {
    assert.strictEqual(resolveDisposition(step({ state: 'done', completedAt: null }), { now: NOW }), 'gone');
  });

  test('non-terminal, actively running → mid-turn', () => {
    assert.strictEqual(resolveDisposition(step({ state: 'working' }), { now: NOW }), 'mid-turn');
    assert.strictEqual(resolveDisposition(step({ state: 'parked' }), { now: NOW }), 'mid-turn', 'a [pending] park on a taken row is the live writer too');
  });

  test('the residual non-terminal/non-blocked/non-running case → indeterminate', () => {
    assert.strictEqual(resolveDisposition(step({ state: 'queued', taken: false }), { now: NOW }), 'indeterminate');
    assert.strictEqual(resolveDisposition(step({ state: 'working', taken: false }), { now: NOW }), 'indeterminate', 'no taken row, no live writer');
  });

  test('every branch is reachable and none falls through undefined — exhaustive matrix', () => {
    const cases = [
      step({ state: 'waiting' }),
      step({ state: 'done', completedAt: NOW.toISOString() }),
      step({ state: 'failed', completedAt: new Date(NOW.getTime() - 1000 * 60 * 60 * 24 * 2).toISOString() }),
      step({ state: 'stopped', completedAt: null }),
      step({ state: 'working' }),
      step({ state: 'queued', taken: false }),
      step({ state: 'parked' })
    ];
    const seen = new Set();
    for (const st of cases) {
      const d = resolveDisposition(st, { now: NOW });
      assert.ok(['resumable', 'gone', 'mid-turn', 'indeterminate'].includes(d), `unmapped disposition: ${d}`);
      seen.add(d);
    }
    assert.deepStrictEqual([...seen].sort(), ['gone', 'indeterminate', 'mid-turn', 'resumable'], 'every disposition is reached');
  });
});
