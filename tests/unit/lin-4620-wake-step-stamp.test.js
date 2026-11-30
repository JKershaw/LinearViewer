/**
 * LIN-4620 (P1 of LIN-4617): wakes carry their target's step id from creation, stored wakes are backfilled, and a
 * sibling's fan-out landing mid-recompute is healed by the compare-and-set.
 *
 *   - `_deliverWake` stamps a wake row's `rootItemId` with its target's step (`wakeStepIdOf`), so the indexed
 *     `{urlKey, rootItemId}` member read and the fan-out reach it from its first moment.
 *   - `backfillWakeStepIds` (the boot step in server.js) stamps wakes stored before that, by the same membership rule:
 *     a chain of wakes resolves to the first non-wake target's step, a target that is gone gives `followUpTo`.
 *     Idempotent and resumable.
 *   - Race: a status entry re-derives the whole step; a sibling's tagged heartbeat lands between that recompute's read
 *     and its write on a (stamped) wake row; the write loses its CAS and the retry persists the post-fan-out values.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4620-wake-step-stamp.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { backfillWakeStepIds, isLineageFresh, recomputeLineageRows, wakeStepIdOf } from '../../lib/step-state.js';

const URL_KEY = 'acme';
const TOKEN = 'consumer-1';
const T0 = Date.parse('2026-11-30T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60_000);
const silent = () => {};

function historyRow(id, min, extra = {}) {
  return {
    _id: id, urlKey: URL_KEY, status: 'taken', issueIdentifier: 'LIN-4620', prompt: 'p', dispatchedAt: at(min), resolvedAt: at(min),
    feedback: [], bookkeeping: null, takenByTokenLabel: TOKEN, takenByTokenId: null, rootItemId: id,
    lineageStatus: null, lineageCompletedAt: null, lineageFeedbackCount: 0, lineageBasis: 0, lineageStatusBasis: 0, feedbackVersion: 0,
    ...extra
  };
}

async function storeWith(history = [], queue = []) {
  const h = createMockCollection();
  const q = createMockCollection();
  for (const r of history) await h.insertOne(structuredClone(r));
  for (const r of queue) await q.insertOne(structuredClone(r));
  const store = new DispatchQueueStore({ collection: q, historyCollection: h });
  store._notifyWriteForDoc = () => {};
  return { store, history: h, queue: q };
}

describe('wakeStepIdOf', () => {
  test('the target\'s step, through a target that is itself a wake; followUpTo when the target is gone', () => {
    const rows = new Map([
      ['sup', { _id: 'sup', rootItemId: 'step-x' }],
      ['w1', { _id: 'w1', kind: 'wake', followUpTo: 'sup', rootItemId: 'w1' }]
    ]);
    assert.equal(wakeStepIdOf('sup', id => rows.get(id)), 'step-x');
    assert.equal(wakeStepIdOf('w1', id => rows.get(id)), 'step-x');
    assert.equal(wakeStepIdOf('gone', id => rows.get(id)), 'gone');
    assert.equal(wakeStepIdOf(null), null);
  });
});

describe('_deliverWake stamps a new wake with its target\'s step id', () => {
  test('a worker\'s [done] mints a wake carrying the supervisor\'s step id, not its own id', async () => {
    // The supervisor row is itself a resumed delivery of step `step-x`, so its step id differs from its row id:
    // the stamp must come from the membership rule, not from `followUpTo`.
    const { store, queue } = await storeWith([
      historyRow('sup', 0, { kind: 'autopilot', rootItemId: 'step-x', sessionGroupId: 'sup' }),
      historyRow('worker', 1, { kind: 'implementation', sessionId: 'sup', sessionGroupId: 'sup' })
    ]);
    await store.addFeedback('worker', URL_KEY, { message: '[done] built', rootItemId: 'worker' }, TOKEN);
    const wakes = (await queue.find({ urlKey: URL_KEY, kind: 'wake' }).toArray());
    assert.equal(wakes.length, 1, 'a wake was minted');
    assert.equal(wakes[0].followUpTo, 'sup');
    assert.equal(wakes[0].rootItemId, 'step-x');
    assert.notEqual(wakes[0].rootItemId, wakes[0]._id, 'never its own id');
  });

  test('a [pending] wake (the unguarded enqueue) is stamped too', async () => {
    const { store, queue } = await storeWith([
      historyRow('sup', 0, { kind: 'autopilot', sessionGroupId: 'sup' }),
      historyRow('worker', 1, { kind: 'implementation', sessionId: 'sup', sessionGroupId: 'sup' })
    ]);
    await store.addFeedback('worker', URL_KEY, { message: '[pending] waiting on CI', rootItemId: 'worker' }, TOKEN);
    const [wake] = await queue.find({ urlKey: URL_KEY, kind: 'wake' }).toArray();
    assert.ok(wake, 'a [pending] wake was minted');
    assert.equal(wake.rootItemId, 'sup');
  });

  test('a stamped wake is reached by the indexed member read once taken: the supervisor\'s step reads its [done]', async () => {
    const { store, history, queue } = await storeWith([
      historyRow('sup', 0, { kind: 'autopilot', sessionGroupId: 'sup', bookkeeping: { at: at(2), by: 'closer', reason: 'handed-on' } }),
      historyRow('worker', 1, { kind: 'implementation', sessionId: 'sup', sessionGroupId: 'sup' })
    ]);
    await store.addFeedback('worker', URL_KEY, { message: '[done] built', rootItemId: 'worker' }, TOKEN);
    const [wake] = await queue.find({ urlKey: URL_KEY, kind: 'wake' }).toArray();
    await store.takeItem(wake._id, URL_KEY, TOKEN);
    await store.addFeedback(wake._id, URL_KEY, { message: '[done] all done' }, TOKEN);
    assert.equal((await history.findOne({ _id: 'sup' })).lineageStatus, 'done');
    const stored = await history.findOne({ _id: wake._id });
    assert.equal(stored.lineageStatus, 'done');
    assert.ok(isLineageFresh(stored), 'a stamped wake is reachable by query, so it is trusted fresh');
  });
});

describe('backfillWakeStepIds: stored wakes get their step id', () => {
  function corpus() {
    return {
      history: [
        historyRow('sup', 0, { kind: 'autopilot', rootItemId: 'step-x' }),
        historyRow('w-one', 10, { kind: 'wake', followUpTo: 'sup' }),
        historyRow('w-chain', 20, { kind: 'wake', followUpTo: 'w-one' }),
        historyRow('w-gone', 30, { kind: 'wake', followUpTo: 'purged-row' }),
        historyRow('w-done', 40, { kind: 'wake', followUpTo: 'sup', rootItemId: 'step-x' }),
        historyRow('w-other-ws', 50, { kind: 'wake', followUpTo: 'sup', urlKey: 'other' }),
        historyRow('plain', 60, { kind: 'implementation' })
      ],
      queue: [
        { _id: 'q-wake', urlKey: URL_KEY, status: 'queued', kind: 'wake', followUpTo: 'sup', rootItemId: 'q-wake', prompt: 'p', dispatchedAt: at(70), expiresAt: new Date(Date.now() + 86400000) }
      ]
    };
  }

  test('a wake, a chain of wakes, a target outside the read, another workspace and the queue; twice is idempotent', async () => {
    const { history, queue } = await storeWith(corpus().history, corpus().queue);
    const first = await backfillWakeStepIds({ queue, history, log: silent, batch: 2 });
    const stepOf = async (c, id) => (await c.findOne({ _id: id })).rootItemId;
    assert.equal(await stepOf(history, 'w-one'), 'step-x', 'a wake joins its target\'s step');
    assert.equal(await stepOf(history, 'w-chain'), 'step-x', 'a chain resolves through the wake it follows');
    assert.equal(await stepOf(history, 'w-gone'), 'purged-row', 'a target outside the read: followUpTo');
    assert.equal(await stepOf(history, 'w-other-ws'), 'sup', 'a target in another workspace is not this wake\'s: followUpTo');
    assert.equal(await stepOf(history, 'w-done'), 'step-x', 'an already stamped wake is left alone');
    assert.equal(await stepOf(history, 'plain'), 'plain', 'a non-wake is never touched');
    assert.equal(await stepOf(queue, 'q-wake'), 'step-x', 'a queued wake is stamped too');
    assert.deepEqual(first, { scanned: 6, unstamped: 5, stamped: 5, raced: 0, failed: 0 });
    assert.equal((await history.findOne({ _id: 'w-one' })).lineageBasis, 1, 'a stamped history wake is marked for a re-derive');
    assert.equal((await queue.findOne({ _id: 'q-wake' })).lineageBasis, undefined, 'a queue row gains no lineage field');

    const second = await backfillWakeStepIds({ queue, history, log: silent, batch: 2 });
    assert.deepEqual(second, { scanned: 6, unstamped: 0, stamped: 0, raced: 0, failed: 0 });
    assert.equal((await history.findOne({ _id: 'w-one' })).lineageBasis, 1, 'no second write');
  });

  test('a dry run plans the same stamps and writes nothing', async () => {
    const { history, queue } = await storeWith(corpus().history, corpus().queue);
    const plan = await backfillWakeStepIds({ queue, history, write: false, log: silent });
    assert.equal(plan.stamped, 5);
    assert.equal((await history.findOne({ _id: 'w-one' })).rootItemId, 'w-one');
  });

  test('resumable: a write that fails is counted, never thrown, and the next run finishes it', async () => {
    const { history, queue } = await storeWith(corpus().history, corpus().queue);
    const real = history.updateOne.bind(history);
    history.updateOne = async (q, u) => { if (q._id === 'w-chain') throw new Error('disk'); return real(q, u); };
    const first = await backfillWakeStepIds({ queue, history, log: silent });
    history.updateOne = real;
    assert.equal(first.failed, 1);
    assert.equal((await history.findOne({ _id: 'w-chain' })).rootItemId, 'w-chain');
    const second = await backfillWakeStepIds({ queue, history, log: silent });
    assert.equal(second.stamped, 1);
    assert.equal((await history.findOne({ _id: 'w-chain' })).rootItemId, 'step-x');
  });

  test('a wake reconciled by a tagged post between the read and the write keeps the post\'s value (compare-and-set)', async () => {
    const { history, queue } = await storeWith(corpus().history, corpus().queue);
    const real = history.updateOne.bind(history);
    history.updateOne = async (q, u) => {
      if (q._id === 'w-one') await real({ _id: 'w-one' }, { $set: { rootItemId: 'from-the-post' } });
      return real(q, u);
    };
    const out = await backfillWakeStepIds({ queue, history, log: silent });
    history.updateOne = real;
    assert.equal(out.raced, 1);
    assert.equal((await history.findOne({ _id: 'w-one' })).rootItemId, 'from-the-post');
  });

  test('a read fault stops the run without throwing and logs one line', async () => {
    const { history, queue } = await storeWith(corpus().history, corpus().queue);
    history.find = () => { throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); };
    const lines = [];
    const out = await backfillWakeStepIds({ queue, history, log: (l) => lines.push(l) });
    assert.equal(out.failed, 1);
    assert.ok(lines.some(l => /stopped early \(ECONNRESET\)/.test(l)));
    assert.ok(lines.some(l => /^\[wake-step-backfill\] mode=write/.test(l)));
  });

  test('until it is backfilled, a stored wake is never trusted fresh (re-derived on every read); after, it is', async () => {
    const { history } = await storeWith([
      historyRow('sup', 0, { kind: 'autopilot' }),
      historyRow('w', 10, { kind: 'wake', followUpTo: 'sup' })
    ]);
    await recomputeLineageRows(history, URL_KEY, ['sup', 'w']);
    assert.equal((await history.findOne({ _id: 'w' })).lineageStatusBasis, null);
    await backfillWakeStepIds({ history, log: silent });
    await recomputeLineageRows(history, URL_KEY, ['w']);
    assert.ok(isLineageFresh(await history.findOne({ _id: 'w' })));
  });
});

describe('race: a sibling\'s fan-out lands mid-recompute and the compare-and-set heals it', () => {
  test('the recompute\'s write on the stamped wake loses, and the retry persists the post-fan-out values', async () => {
    const { store, history } = await storeWith([
      historyRow('sup', 0, { kind: 'autopilot' }),
      // Just archived: the taken seed (`lineageStatusBasis: null`, not yet derived), so the recompute must write it.
      historyRow('wake', 10, { kind: 'wake', followUpTo: 'sup', rootItemId: 'sup', lineageStatusBasis: null })
    ]);
    const real = history.updateOne.bind(history);
    const writes = [];
    let raced = false;
    history.updateOne = async (q, u) => {
      if (!raced && q._id === 'wake' && u.$set && 'lineageStatus' in u.$set) {
        raced = true;
        // The whole-step recompute has read the wake (basis 0, count 0). A sibling's tagged heartbeat lands now.
        history.updateOne = real;
        await store.addFeedback('sup', URL_KEY, { message: 'heartbeat', rootItemId: 'sup' }, TOKEN);
        history.updateOne = async (q2, u2) => {
          const res = await real(q2, u2);
          if (q2._id === 'wake' && u2.$set && 'lineageStatus' in u2.$set) writes.push(res.matchedCount);
          return res;
        };
      }
      const res = await real(q, u);
      if (q._id === 'wake' && u.$set && 'lineageStatus' in u.$set) writes.push(res.matchedCount);
      return res;
    };
    try {
      await recomputeLineageRows(history, URL_KEY, ['sup'], { wholeStep: true });
    } finally {
      history.updateOne = real;
    }
    assert.ok(raced, 'the fan-out landed mid-recompute');
    assert.equal(writes[0], 0, 'the first write lost: the fan-out bumped lineageBasis under it');
    assert.equal(writes[1], 1, 'the retry won');
    const row = await history.findOne({ _id: 'wake' });
    assert.equal(row.lineageFeedbackCount, 1, 'holding the post-fan-out count (the sibling\'s entry, counted once)');
    assert.ok(isLineageFresh(row), `fresh after the retry (basis ${row.lineageBasis} vs status basis ${row.lineageStatusBasis})`);
  });
});
