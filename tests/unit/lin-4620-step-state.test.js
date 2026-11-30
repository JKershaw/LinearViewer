/**
 * LIN-4620 (P1 of LIN-4617): the step-state rule, lib/step-state.js.
 *
 * Two halves:
 *   - "the stored step values" drives the store's write path (`recomputeLineageRows`, `persistLineageForEntry`, the
 *     archive and the closer) over a real DispatchQueueStore on mock collections, and asserts what every row of a step
 *     stores. It exercises only exports the per-row derivation also had, so it runs against that derivation too: that
 *     run is the "failed before" witness for each rule change.
 *   - "the pure rule" pins `membership`, `deriveStepState` and `deriveRunState` directly.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4620-step-state.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import * as stepState from '../../lib/step-state.js';
import { STATE_WORDS } from '../../lib/task-state.js';

const URL_KEY = 'acme';
const TOKEN = 'consumer-1';
const T0 = Date.parse('2026-11-30T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60_000);

const entry = (message, min, rootItemId) => ({ message, timestamp: at(min), ...(rootItemId ? { rootItemId } : {}) });
/** A taken history row. `min` is its dispatch (and take) time in minutes after T0. */
function taken(id, min, extra = {}) {
  return { _id: id, urlKey: URL_KEY, status: 'taken', issueIdentifier: 'LIN-4620', dispatchedAt: at(min), resolvedAt: at(min), feedback: [], bookkeeping: null, takenByTokenLabel: TOKEN, takenByTokenId: null, rootItemId: id, ...extra };
}

async function storeWith(rows) {
  const history = createMockCollection();
  for (const r of rows) await history.insertOne(structuredClone(r));
  const store = new DispatchQueueStore({ collection: createMockCollection(), historyCollection: history });
  store._notifyWriteForDoc = () => {};
  return { store, history };
}

async function statusesAfterRecompute(rows, ids = rows.map(r => r._id)) {
  const { history } = await storeWith(rows);
  await stepState.recomputeLineageRows(history, URL_KEY, ids);
  const out = {};
  for (const r of rows) out[r._id] = (await history.findOne({ _id: r._id })).lineageStatus ?? null;
  return out;
}

// ─── The stored step values (write path; also run against the per-row derivation) ──────────────────────────

describe('the stored step values: every row of a step stores the step\'s state', () => {
  test('a rework after [done]: the first row reads working too, not done', async () => {
    const got = await statusesAfterRecompute([
      taken('b', 0, { feedback: [entry('[done] PR opened', 10, 'b')] }),
      taken('b-rework', 20, { followUpTo: 'b', rootItemId: 'b', feedback: [entry('addressing review', 25, 'b')] })
    ]);
    assert.deepEqual(got, { b: null, 'b-rework': null });
  });

  test('a wake not yet tagged belongs to its followUpTo target\'s step: the handed-on supervisor reads working', async () => {
    const got = await statusesAfterRecompute([
      taken('sup', 0, { kind: 'autopilot', feedback: [entry('working', 1, 'sup')], bookkeeping: { at: at(30), by: 'closer', reason: 'handed-on' } }),
      taken('wake', 30, { kind: 'wake', followUpTo: 'sup', sessionId: 'sup' })
    ]);
    assert.deepEqual(got, { sup: null, wake: null });
  });

  test('a wake\'s [done] ends the supervisor\'s step on every row, the untagged wake included', async () => {
    const got = await statusesAfterRecompute([
      taken('sup', 0, { kind: 'autopilot', feedback: [entry('working', 1, 'sup')] }),
      taken('wake-1', 30, { kind: 'wake', followUpTo: 'sup', sessionId: 'sup' }),
      taken('wake-2', 40, { kind: 'wake', followUpTo: 'sup', sessionId: 'sup', rootItemId: 'sup', feedback: [entry('[done] finished', 45, 'sup')] })
    ]);
    assert.deepEqual(got, { sup: 'done', 'wake-1': 'done', 'wake-2': 'done' });
  });

  test('sibling workers never collapse: one worker\'s [done] leaves the other working (LIN-1469 I1, LIN-1468)', async () => {
    const got = await statusesAfterRecompute([
      taken('sup', 0, { kind: 'autopilot', sessionGroupId: 'sup' }),
      taken('w1', 1, { sessionId: 'sup', sessionGroupId: 'sup', feedback: [entry('[done] half', 10, 'w1')] }),
      taken('w2', 2, { sessionId: 'sup', sessionGroupId: 'sup', feedback: [entry('building', 11, 'w2')] }),
      taken('wake', 10, { kind: 'wake', followUpTo: 'sup', sessionId: 'sup', sessionGroupId: 'sup' })
    ]);
    assert.deepEqual(got, { sup: null, w1: 'done', w2: null, wake: null });
  });

  test('an [aborted] on the step is final: a later [done] does not revive it (LIN-4080)', async () => {
    const got = await statusesAfterRecompute([
      taken('a', 0, { feedback: [entry('[aborted] stopped by the operator', 5, 'a'), entry('[done] finished anyway', 6, 'a')] })
    ]);
    assert.deepEqual(got, { a: 'aborted' });
  });

  test('the latest status event decides: a [blocked] after a [done] reads blocked', async () => {
    const got = await statusesAfterRecompute([
      taken('s', 0, { feedback: [entry('[done] first pass', 5, 's'), entry('[blocked] which branch?', 6, 's')] })
    ]);
    assert.deepEqual(got, { s: 'blocked' });
  });

  test('a harvested abort stops the whole step, not only the row it targets', async () => {
    const got = await statusesAfterRecompute([
      taken('s', 0, { feedback: [entry('working', 1, 's')] }),
      taken('s-follow', 5, { followUpTo: 's', rootItemId: 's', feedback: [entry('more', 6, 's')] }),
      taken('stop', 7, { abort: true, abortTo: 's-follow', rootItemId: 'stop', feedback: [entry('[aborted] stopped', 8)] })
    ], ['s', 's-follow']);
    assert.deepEqual({ s: got.s, 's-follow': got['s-follow'] }, { s: 'aborted', 's-follow': 'aborted' });
  });

  test('a handed-on stamp is not an end; a stamp with an outcome on the newest delivery reads closed', async () => {
    const handedOn = await statusesAfterRecompute([
      taken('h', 0, { feedback: [entry('[pending] waiting on CI', 3, 'h')], bookkeeping: { at: at(5), by: 'closer', reason: 'handed-on' } })
    ]);
    assert.deepEqual(handedOn, { h: null });
    const closed = await statusesAfterRecompute([
      taken('c', 0, { feedback: [entry('[blocked] which branch?', 3, 'c')], bookkeeping: { at: at(5), by: 'acct', reason: 'ticket-closed' } })
    ]);
    assert.deepEqual(closed, { c: 'closed' });
  });

  test('taking a delivery into a finished step re-derives every row of it (the archive)', async () => {
    const { store, history } = await storeWith([taken('done-step', 0, { feedback: [entry('[done] shipped', 5, 'done-step')] })]);
    await stepState.recomputeLineageRows(history, URL_KEY, ['done-step']);
    assert.equal((await history.findOne({ _id: 'done-step' })).lineageStatus, 'done');
    const followUp = await store.addItem(URL_KEY, { prompt: 'rework', issueIdentifier: 'LIN-4620', followUpTo: 'done-step', rootItemId: 'done-step' });
    await store.takeItem(followUp._id, URL_KEY, TOKEN);
    assert.equal((await history.findOne({ _id: 'done-step' })).lineageStatus, null, 'the earlier row reads working again');
  });

  test('a status entry on an untagged wake re-derives the supervisor\'s step', async () => {
    const { store, history } = await storeWith([
      taken('sup', 0, { kind: 'autopilot', feedback: [entry('working', 1, 'sup')] }),
      taken('wake', 30, { kind: 'wake', followUpTo: 'sup', sessionId: 'sup' })
    ]);
    await stepState.recomputeLineageRows(history, URL_KEY, ['sup', 'wake']);
    await store.addFeedback('wake', URL_KEY, { message: '[blocked] which branch?' }, TOKEN);
    assert.equal((await history.findOne({ _id: 'sup' })).lineageStatus, 'blocked');
    assert.equal((await history.findOne({ _id: 'wake' })).lineageStatus, 'blocked');
  });
});

// ─── The pure rule ─────────────────────────────────────────────────────────────────────────────────────────

describe('stepIdOf and membership', () => {
  const { membership, stepIdOf } = stepState;
  const lookupOf = (...rows) => (id) => rows.find(r => r._id === id);

  test('stepIdOf reads the stored step id (rootItemId until R3), null when absent', () => {
    assert.equal(stepIdOf({ rootItemId: 'r' }), 'r');
    assert.equal(stepIdOf({}), null);
  });

  test('an abort row is never a member', () => {
    assert.equal(membership({ _id: 'x', abort: true, abortTo: 't', rootItemId: 'x' }), null);
  });

  test('a row: its step id, else its first tagged feedback entry, else its own id; never sessionId/sessionGroupId', () => {
    assert.equal(membership({ _id: 'x', rootItemId: 'r', sessionId: 's', sessionGroupId: 'g' }), 'r');
    assert.equal(membership({ _id: 'x', feedback: [{ message: 'a' }, { message: 'b', rootItemId: 'f' }], sessionId: 's' }), 'f');
    assert.equal(membership({ id: 'x', sessionId: 's', sessionGroupId: 'g' }), 'x');
  });

  test('a wake joins its followUpTo target\'s step, resolved recursively, whatever its own stored id says', () => {
    const sup = { _id: 'sup', rootItemId: 'step-1' };
    const wake = { _id: 'w', kind: 'wake', followUpTo: 'sup', rootItemId: 'w' };
    const wakeOfWake = { _id: 'ww', kind: 'wake', followUpTo: 'w', rootItemId: 'ww' };
    assert.equal(membership(wake, lookupOf(sup)), 'step-1');
    assert.equal(membership(wakeOfWake, lookupOf(sup, wake)), 'step-1');
  });

  test('a wake whose target is outside the read: its own step id once it differs from its own id, else followUpTo', () => {
    assert.equal(membership({ _id: 'w', kind: 'wake', followUpTo: 'sup', rootItemId: 'step-1' }), 'step-1');
    assert.equal(membership({ _id: 'w', kind: 'wake', followUpTo: 'sup', rootItemId: 'w' }), 'sup');
    assert.equal(membership({ _id: 'w', kind: 'wake', followUpTo: 'sup' }), 'sup');
  });

  test('a cycle of wakes terminates', () => {
    const a = { _id: 'a', kind: 'wake', followUpTo: 'b', rootItemId: 'a' };
    const b = { _id: 'b', kind: 'wake', followUpTo: 'a', rootItemId: 'b' };
    assert.ok(['a', 'b'].includes(membership(a, lookupOf(a, b))));
  });

  test('a wake joins the supervisor\'s step, never a worker\'s (sibling guarantee)', () => {
    const sup = { _id: 'sup', rootItemId: 'sup' };
    const worker = { _id: 'w1', rootItemId: 'w1', sessionId: 'sup' };
    const wake = { _id: 'k', kind: 'wake', followUpTo: 'sup', sessionId: 'sup', rootItemId: 'k' };
    assert.equal(membership(wake, lookupOf(sup, worker)), 'sup');
    assert.equal(membership(worker, lookupOf(sup, wake)), 'w1');
  });
});

describe('deriveStepState', () => {
  const { deriveStepState } = stepState;
  const row = (id, min, extra = {}) => ({ _id: id, status: 'taken', dispatchedAt: at(min), resolvedAt: at(min), feedback: [], ...extra });

  test('no taken delivery: queued; a cancelled or abort row is not a delivery of the step', () => {
    assert.equal(deriveStepState([]).state, 'queued');
    assert.equal(deriveStepState([{ _id: 'q', status: 'cancelled' }, row('x', 0, { abort: true })]).state, 'queued');
  });

  test('taken, no event: working', () => {
    const s = deriveStepState([row('a', 0, { feedback: [entry('progress', 1, 'a')] })], { stepId: 'a' });
    assert.deepEqual({ state: s.state, status: s.status, completedAt: s.completedAt, feedbackCount: s.feedbackCount }, { state: 'working', status: null, completedAt: null, feedbackCount: 1 });
  });

  test('ends: done ([done] and [complete]), failed, each with its completedAt', () => {
    assert.deepEqual(pick(deriveStepState([row('a', 0, { feedback: [entry('[done] x', 3, 'a')] })], { stepId: 'a' })), { state: 'done', status: 'done', completedAt: at(3) });
    assert.deepEqual(pick(deriveStepState([row('a', 0, { feedback: [entry('[complete] x', 3, 'a')] })], { stepId: 'a' })), { state: 'done', status: 'done', completedAt: at(3) });
    assert.deepEqual(pick(deriveStepState([row('a', 0, { feedback: [entry('[failed] x', 3, 'a')] })], { stepId: 'a' })), { state: 'failed', status: 'failed', completedAt: at(3) });
  });

  test('pauses: [blocked] is waiting on you, [pending] is parked; a resume after either is working', () => {
    assert.equal(deriveStepState([row('a', 0, { feedback: [entry('[blocked] q', 3, 'a')] })], { stepId: 'a' }).state, 'waiting');
    assert.equal(deriveStepState([row('a', 0, { feedback: [entry('[pending] ci', 3, 'a')] })], { stepId: 'a' }).state, 'parked');
    assert.equal(deriveStepState([row('a', 0, { feedback: [entry('[blocked] q', 3, 'a'), entry('[working] Session resumed. go', 4, 'a')] })], { stepId: 'a' }).state, 'working');
  });

  test('the latest event decides only if it is not older than the newest delivery taken', () => {
    const steps = [
      row('a', 0, { feedback: [entry('[done] x', 3, 'a')] }),
      row('b', 5, { rootItemId: 'a' })
    ];
    assert.equal(deriveStepState(steps, { stepId: 'a' }).state, 'working', 'a delivery taken after the end');
    const taken = [row('a', 0, { feedback: [entry('[done] x', 6, 'a')] }), row('b', 5, { rootItemId: 'a' })];
    assert.equal(deriveStepState(taken, { stepId: 'a' }).state, 'done', 'an end after the newest delivery');
  });

  test('a delivery is never taken before it was dispatched (resolvedAt earlier than dispatchedAt reads as dispatchedAt)', () => {
    const steps = [
      row('a', 0, { feedback: [entry('[done] x', 3, 'a')] }),
      { ...row('b', 5, { rootItemId: 'a' }), resolvedAt: at(0) }
    ];
    assert.equal(deriveStepState(steps, { stepId: 'a' }).state, 'working');
  });

  test('an [aborted] is final; a harvested abort counts only when not older than the last end (LIN-1261 F1)', () => {
    const own = deriveStepState([row('a', 0, { feedback: [entry('[aborted] x', 3, 'a'), entry('[done] y', 4, 'a'), entry('[blocked] z', 5, 'a')] })], { stepId: 'a' });
    assert.deepEqual(pick(own), { state: 'stopped', status: 'aborted', completedAt: at(3) });
    const harvestedAfter = deriveStepState([row('a', 0, { feedback: [entry('[done] y', 4, 'a')] })], { stepId: 'a', abortEntries: [entry('[aborted] stop', 6)] });
    assert.equal(harvestedAfter.status, 'aborted');
    const harvestedBefore = deriveStepState([row('a', 0, { feedback: [entry('[done] y', 4, 'a')] })], { stepId: 'a', abortEntries: [entry('[aborted] stop', 2)] });
    assert.equal(harvestedBefore.status, 'done', 'an abort never relabels an end that came after it');
    const harvestedOnRunning = deriveStepState([row('a', 0)], { stepId: 'a', abortEntries: [entry('[aborted] stop', 2)] });
    assert.deepEqual(pick(harvestedOnRunning), { state: 'stopped', status: 'aborted', completedAt: at(2) });
  });

  test('closed: only the newest delivery\'s stamp, never handed-on, never over an end', () => {
    const stamp = (reason) => ({ at: at(9), by: 'x', reason });
    assert.equal(deriveStepState([row('a', 0, { bookkeeping: stamp('operator') })], { stepId: 'a' }).state, 'stopped');
    assert.equal(deriveStepState([row('a', 0, { bookkeeping: stamp('operator') })], { stepId: 'a' }).status, 'closed');
    assert.equal(deriveStepState([row('a', 0, { bookkeeping: stamp('handed-on') })], { stepId: 'a' }).state, 'working');
    assert.equal(deriveStepState([row('a', 0, { bookkeeping: stamp('operator'), feedback: [entry('[done] x', 3, 'a')] })], { stepId: 'a' }).state, 'done');
    assert.equal(deriveStepState([row('a', 0, { bookkeeping: stamp('operator') }), row('b', 5, { rootItemId: 'a' })], { stepId: 'a' }).state, 'working', 'an older row\'s stamp does not close the step');
    assert.equal(deriveStepState([row('a', 0, { bookkeeping: stamp('operator'), feedback: [entry('[blocked] q', 3, 'a')] })], { stepId: 'a' }).status, 'closed', 'closed beats a pause');
  });

  test('entries: untagged and step-tagged entries count; another step\'s tag does not; a child agent\'s marker does not speak for the step', () => {
    const s = deriveStepState([row('a', 0, { feedback: [entry('one', 1), entry('two', 2, 'a'), entry('[done] other step', 3, 'zzz'), { ...entry('[done] child', 4), kind: 'agent-text' }] })], { stepId: 'a' });
    assert.equal(s.state, 'working');
    assert.equal(s.feedbackCount, 3);
  });

  test('lastActivityAt is the latest entry or take time', () => {
    const s = deriveStepState([row('a', 0, { feedback: [entry('one', 7, 'a')] }), row('b', 3, { rootItemId: 'a' })], { stepId: 'a' });
    assert.equal(s.lastActivityAt, at(7).getTime());
  });

  function pick(s) { return { state: s.state, status: s.status, completedAt: s.completedAt }; }
});

describe('deriveRunState', () => {
  const { deriveRunState, RECENT_ACTIVITY_MS } = stepState;
  const now = T0 + 1000 * 60 * 60;
  const recent = now - 5 * 60_000;
  const quiet = now - 90 * 60_000;

  test('the one clock is 15 minutes', () => {
    assert.equal(RECENT_ACTIVITY_MS, 15 * 60 * 1000);
  });

  test('a run reads its supervisor step\'s state while that has not ended', () => {
    for (const state of ['queued', 'working', 'waiting', 'parked']) {
      assert.equal(deriveRunState({ supervisor: { state }, workers: [{ state: 'done' }], now }).state, state);
    }
  });

  test('an ended run with an unfinished worker active in the last 15 minutes reads working', () => {
    const r = deriveRunState({ supervisor: { state: 'done' }, workers: [{ state: 'done' }, { state: 'working', lastActivityAt: recent }], now });
    assert.equal(r.state, 'working');
    assert.deepEqual(r.workers.map(w => w.state), ['done', 'working']);
  });

  test('an ended run whose unfinished worker went quiet reads the supervisor\'s end, and the worker reads stopped', () => {
    const r = deriveRunState({ supervisor: { state: 'done' }, workers: [{ state: 'working', lastActivityAt: quiet }, { state: 'failed' }], now });
    assert.equal(r.state, 'done');
    assert.deepEqual(r.workers.map(w => w.state), ['stopped', 'failed']);
  });

  test('exactly 15 minutes is still active; just past it is quiet', () => {
    assert.equal(deriveRunState({ supervisor: { state: 'failed' }, workers: [{ state: 'waiting', lastActivityAt: now - RECENT_ACTIVITY_MS }], now }).state, 'working');
    assert.equal(deriveRunState({ supervisor: { state: 'failed' }, workers: [{ state: 'waiting', lastActivityAt: now - RECENT_ACTIVITY_MS - 1 }], now }).state, 'failed');
  });

  test('a worker with no activity time under an ended run is quiet', () => {
    assert.deepEqual(deriveRunState({ supervisor: { state: 'stopped' }, workers: [{ state: 'queued' }], now }), { state: 'stopped', workers: [{ state: 'stopped' }] });
  });
});

describe('the states and their words', () => {
  test('seven states, each with its word from STATE_WORDS', () => {
    assert.deepEqual([...stepState.STEP_STATES], ['queued', 'working', 'waiting', 'parked', 'done', 'failed', 'stopped']);
    assert.deepEqual(Object.keys(stepState.STEP_STATE_WORDS), [...stepState.STEP_STATES]);
    for (const [state, word] of Object.entries(stepState.STEP_STATE_WORDS)) {
      assert.ok(Object.values(STATE_WORDS).includes(word), `${state}: ${word} is a STATE_WORDS word`);
    }
    assert.equal(stepState.STEP_STATE_WORDS.waiting, STATE_WORDS['needs-you']);
  });
});
