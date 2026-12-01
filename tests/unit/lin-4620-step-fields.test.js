/**
 * LIN-4620 (P1 of LIN-4617): every row stores its step's values with a rule version; a row stored under an older rule
 * is never fresh, never served as stored, and is re-derived on read and by the deferred backfill; a run's state is
 * read from the stored values with no extra read.
 *
 *   - stored: `stepState`, `stepLastActivityAt`, `stepRuleVersion` beside the lineage fields (names unchanged until R3);
 *   - the legacy-row witness: a row derived under the per-row rule (no version; stored `done`, fresh by basis) for a
 *     step that has since been reworked reads working on the proxy list and on backfill, and `?status=done` drops it;
 *   - `backfillStepRuleVersion` over a mixed store, twice (idempotent), resumable, never throws;
 *   - `runStatesOf` over stored rows; `scheduleStepBackfills` runs both backfills after its delay and cancels cleanly.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4620-step-fields.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import * as stepState from '../../lib/step-state.js';

const { STEP_RULE_VERSION, isLineageFresh, recomputeLineageRows } = stepState;
const URL_KEY = 'acme';
const TOKEN = 'consumer-1';
const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000);
const silent = () => {};

const entry = (message, min, rootItemId) => ({ message, timestamp: ago(min), ...(rootItemId ? { rootItemId } : {}) });
function row(id, min, extra = {}) {
  return {
    _id: id, urlKey: URL_KEY, status: 'taken', issueIdentifier: 'LIN-4620', promptName: 'p', kind: 'implementation', target: 'cli', prompt: 'p',
    dispatchedAt: ago(min), resolvedAt: ago(min), feedback: [], bookkeeping: null, takenByTokenLabel: TOKEN, takenByTokenId: null,
    rootItemId: id, feedbackVersion: 0, ...extra
  };
}
/** A row as the per-row rule left it: fresh by basis, no rule version, its own (now stale) status. */
const legacy = (r, lineageStatus, extra = {}) => ({ ...r, lineageStatus, lineageCompletedAt: null, lineageFeedbackCount: r.feedback.length, lineageBasis: 0, lineageStatusBasis: 0, ...extra });

async function storeWith(history = [], queue = []) {
  const h = createMockCollection();
  const q = createMockCollection();
  for (const r of history) await h.insertOne(structuredClone(r));
  for (const r of queue) await q.insertOne(structuredClone(r));
  const store = new DispatchQueueStore({ collection: q, historyCollection: h });
  store._notifyWriteForDoc = () => {};
  return { store, history: h, queue: q };
}

function proxyApp(store) {
  const app = express();
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore: { validateToken: async () => ({ tokenId: 't1', urlKey: URL_KEY, label: 'test', scope: 'read', createdBy: 'u1' }) },
    proxyEventStore: { recordEvent: async () => {} },
    resolveWorkspaceAccess: async () => ({ token: 'test-token', reason: 'ok' }),
    getWorkspaceAccessToken: async () => 'test-token',
    getWorkspaceOpenRouterKey: async () => null,
    agentStatusStore: {},
    dispatchQueueStore: store,
    workspaceFromUrl: (req, res, next) => next(),
    freeTierStore: { tryUse: async () => ({ allowed: true }) }
  }));
  return app;
}
async function get(app, path) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { Authorization: 'Bearer x' } });
    return await res.json();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

/** The reworked step: b's [done], then b-rework taken after it. b was stored under the per-row rule as `done`. */
function reworkedStep() {
  const b = row('b', 120, { feedback: [entry('[done] PR opened', 100, 'b')] });
  const rework = row('b-rework', 30, { followUpTo: 'b', rootItemId: 'b', feedback: [entry('addressing review', 5, 'b')] });
  return { legacyB: legacy(b, 'done', { lineageCompletedAt: ago(100) }), rework };
}

describe('every row stores its step\'s values with the rule version', () => {
  test('state, last activity and version on every row of a step; a never-ran row reads stopped', async () => {
    const { history } = await storeWith([
      row('s', 60, { feedback: [entry('[done] x', 40, 's')] }),
      row('s-rework', 20, { followUpTo: 's', rootItemId: 's', feedback: [entry('more', 3, 's')] }),
      row('never', 50, { status: 'cancelled' })
    ]);
    await recomputeLineageRows(history, URL_KEY, ['s', 's-rework', 'never']);
    for (const id of ['s', 's-rework']) {
      const r = await history.findOne({ _id: id });
      assert.equal(r.stepState, 'working', id);
      assert.equal(r.stepRuleVersion, STEP_RULE_VERSION, id);
      assert.equal(r.stepLastActivityAt.getTime(), ago(3).getTime(), `${id}: the step's latest entry`);
      assert.ok(isLineageFresh(r));
    }
    const never = await history.findOne({ _id: 'never' });
    assert.equal(never.stepState, 'stopped');
    assert.equal(never.stepRuleVersion, STEP_RULE_VERSION);
  });

  test('a tagged entry carries the step clock to the step\'s other rows ($max in the fan-out) and to its own row', async () => {
    const { store, history } = await storeWith([row('s', 60), row('s-2', 50, { followUpTo: 's', rootItemId: 's' })]);
    await recomputeLineageRows(history, URL_KEY, ['s', 's-2']);
    const before = (await history.findOne({ _id: 's' })).stepLastActivityAt.getTime();
    await store.addFeedback('s-2', URL_KEY, { message: 'heartbeat', rootItemId: 's' }, TOKEN);
    const s = await history.findOne({ _id: 's' });
    const s2 = await history.findOne({ _id: 's-2' });
    assert.ok(s.stepLastActivityAt.getTime() > before, 'the sibling\'s clock moved');
    assert.equal(s.stepLastActivityAt.getTime(), s2.stepLastActivityAt.getTime(), 'own row and sibling agree');
  });

  test('the archive seeds carry the version: a cancelled archive is born fresh, a taken one is not', () => {
    assert.ok(isLineageFresh({ ...stepState.LINEAGE_STATIC_SEED }));
    assert.equal(isLineageFresh({ ...stepState.LINEAGE_TAKEN_SEED }), false);
    assert.equal(isLineageFresh({ lineageBasis: 0, lineageStatusBasis: 0 }), false, 'no version: never fresh');
    assert.equal(isLineageFresh({ lineageBasis: 0, lineageStatusBasis: 0, stepRuleVersion: STEP_RULE_VERSION - 1 }), false, 'an older version: never fresh');
  });
});

describe('the legacy-row witness: a row derived under the old rule is re-derived, never served as stored', () => {
  test('on read: the proxy list reports the reworked step as running, and ?status=done drops the legacy row', async () => {
    const { legacyB, rework } = reworkedStep();
    const { store, history } = await storeWith([legacyB, rework]);
    await recomputeLineageRows(history, URL_KEY, ['b-rework']);
    assert.equal((await history.findOne({ _id: 'b' })).lineageStatus, 'done', 'precondition: stored done under the old rule');
    const app = proxyApp(store);
    const done = await get(app, '/api/proxy/dispatch?status=done');
    assert.deepEqual(done.items.map(i => i.id), [], 'the persisted done is not served under ?status=done');
    const list = await get(app, '/api/proxy/dispatch');
    assert.equal(list.items.find(i => i.id === 'b').status, 'taken', 'served as the step\'s state: working');
    const healed = await history.findOne({ _id: 'b' });
    assert.equal(healed.lineageStatus, null, 'written back');
    assert.equal(healed.stepState, 'working');
    assert.equal(healed.stepRuleVersion, STEP_RULE_VERSION);
  });

  test('on backfill: the legacy row is re-derived under the current rule', async () => {
    const { legacyB, rework } = reworkedStep();
    const { history } = await storeWith([legacyB, rework]);
    const out = await stepState.backfillStepRuleVersion({ history, log: silent });
    assert.equal(out.rederived, 2);
    const b = await history.findOne({ _id: 'b' });
    assert.equal(b.lineageStatus, null);
    assert.equal(b.stepState, 'working');
    assert.equal(b.stepRuleVersion, STEP_RULE_VERSION);
  });
});

describe('backfillStepRuleVersion over a mixed store', () => {
  function mixed() {
    const { legacyB, rework } = reworkedStep();
    return {
      history: [
        legacyB,
        legacy(rework, null),
        legacy(row('old-done', 300, { feedback: [entry('[done] finished', 290, 'old-done')] }), 'done'),
        legacy(row('old-cancelled', 280, { status: 'cancelled' }), null),
        legacy(row('old-abort', 270, { abort: true, abortTo: 'old-done', feedback: [entry('[aborted] stop', 269)] }), 'aborted'),
        legacy(row('sup', 260, { kind: 'autopilot', feedback: [entry('working', 259, 'sup')] }), null),
        legacy(row('old-wake', 250, { kind: 'wake', followUpTo: 'sup' }), null)
      ],
      queue: [{ _id: 'q', urlKey: URL_KEY, status: 'queued', kind: 'implementation', prompt: 'p', dispatchedAt: ago(1), expiresAt: new Date(NOW + 86400000) }]
    };
  }

  test('every old-version row is re-derived once; a current row and the queue are untouched; twice is idempotent', async () => {
    const m = mixed();
    const { history, queue } = await storeWith(m.history, m.queue);
    const current = row('current', 10, { feedback: [entry('[done] ok', 9, 'current')] });
    await history.insertOne(structuredClone(current));
    await recomputeLineageRows(history, URL_KEY, ['current']);
    const currentBefore = await history.findOne({ _id: 'current' });

    const first = await stepState.backfillStepRuleVersion({ history, log: silent, batch: 3 });
    assert.deepEqual(first, { scanned: 7, rederived: 7, failed: 0, cancelled: false });
    for (const r of await history.find({ urlKey: URL_KEY }).toArray()) assert.equal(r.stepRuleVersion, STEP_RULE_VERSION, r._id);
    const byId = new Map((await history.find({ urlKey: URL_KEY }).toArray()).map(r => [r._id, r]));
    assert.equal(byId.get('b').stepState, 'working', 'the rework-after-done step');
    assert.equal(byId.get('b-rework').stepState, 'working');
    assert.equal(byId.get('old-done').stepState, 'stopped', 'old-abort\'s [aborted] landed after its [done] (LIN-1261 F1 lets a later abort win)');
    assert.equal(byId.get('old-cancelled').stepState, 'stopped');
    assert.equal(byId.get('old-abort').stepState, 'stopped', 'an abort row reads its own outcome');
    assert.equal(byId.get('old-wake').stepState, 'working', 'an unstamped wake joins its supervisor\'s step');
    assert.equal(byId.get('sup').stepState, 'working');
    assert.deepEqual(byId.get('current'), currentBefore, 'a current-version row is not touched');
    assert.equal((await queue.findOne({ _id: 'q' })).stepRuleVersion, undefined, 'the queue is not touched');

    const second = await stepState.backfillStepRuleVersion({ history, log: silent, batch: 3 });
    assert.deepEqual(second, { scanned: 0, rederived: 0, failed: 0, cancelled: false });
  });

  test('a dry run counts and writes nothing; a cancelled run stops between batches and the next run finishes', async () => {
    const m = mixed();
    const { history } = await storeWith(m.history);
    const dry = await stepState.backfillStepRuleVersion({ history, write: false, log: silent });
    assert.equal(dry.scanned, 7);
    assert.equal((await history.findOne({ _id: 'b' })).stepRuleVersion, undefined);

    let batches = 0;
    const cut = await stepState.backfillStepRuleVersion({ history, batch: 3, log: silent, isCancelled: () => batches++ >= 1 });
    assert.equal(cut.cancelled, true);
    assert.equal(cut.rederived, 3);
    const rest = await stepState.backfillStepRuleVersion({ history, log: silent });
    assert.equal(rest.rederived, 4);
  });

  test('a read fault never throws: one line, counted, the next run resumes', async () => {
    const { history } = await storeWith(mixed().history);
    const realFind = history.find.bind(history);
    history.find = () => { throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); };
    const lines = [];
    const out = await stepState.backfillStepRuleVersion({ history, log: (l) => lines.push(l) });
    history.find = realFind;
    assert.equal(out.failed, 1);
    assert.ok(lines.some(l => /stopped early \(ECONNRESET\)/.test(l)));
    // LIN-4621 bumped STEP_RULE_VERSION to 2: the line names the current version, read from the constant.
    assert.ok(lines.some(l => new RegExp(`^\\[step-rule-backfill\\] version=${STEP_RULE_VERSION} mode=write`).test(l)));
    assert.equal((await stepState.backfillStepRuleVersion({ history, log: silent })).rederived, 7);
  });
});

describe('runStatesOf: a run\'s state from the stored rows alone', () => {
  async function storedRun(workerActivityMin) {
    const { history } = await storeWith([
      row('sup', 90, { kind: 'autopilot', sessionGroupId: 'sup' }),
      row('w1', 88, { sessionId: 'sup', sessionGroupId: 'sup', feedback: [entry('[done] half', 30, 'w1')] }),
      row('w2', 87, { sessionId: 'sup', sessionGroupId: 'sup', feedback: [entry('building', workerActivityMin, 'w2')] }),
      row('wake', 30, { kind: 'wake', followUpTo: 'sup', sessionId: 'sup', sessionGroupId: 'sup', rootItemId: 'sup', feedback: [entry('[done] all dispatched', 10, 'sup')] })
    ]);
    await recomputeLineageRows(history, URL_KEY, ['sup', 'w1', 'w2', 'wake']);
    return (await history.find({ urlKey: URL_KEY }, { projection: { prompt: 0, feedback: 0, feedbackDigest: 0 } }).toArray());
  }

  test('an ended supervisor with a worker active in the last 15 minutes: working (the lean read, no feedback)', async () => {
    const rows = await storedRun(3);
    const run = stepState.runStatesOf(rows, { now: NOW }).get('sup');
    assert.equal(run.state, 'working');
    assert.equal(run.stepStates.get('w2'), 'working');
    assert.equal(run.stepStates.get('w1'), 'done');
    assert.equal(run.stepStates.get('sup'), 'done');
  });

  test('an ended supervisor with a quiet unfinished worker: done, and the worker reads stopped', async () => {
    const rows = await storedRun(90);
    const run = stepState.runStatesOf(rows, { now: NOW }).get('sup');
    assert.equal(run.state, 'done');
    assert.equal(run.stepStates.get('w2'), 'stopped');
  });

  test('a run whose root row is not among the rows is left out (the caller reads it, never guesses)', async () => {
    const rows = (await storedRun(3)).filter(r => r._id !== 'sup');
    assert.equal(stepState.runStatesOf(rows, { now: NOW }).has('sup'), false);
  });
});

describe('scheduleStepBackfills', () => {
  test('after its delay it runs the wake backfill, then the rule backfill', async () => {
    const { history, queue } = await storeWith([legacy(row('sup', 60, { kind: 'autopilot' }), null), legacy(row('w', 50, { kind: 'wake', followUpTo: 'sup' }), null)]);
    const handle = stepState.scheduleStepBackfills({ queue, history, delayMs: 0, log: silent });
    const out = await handle.done;
    assert.equal(out.wakes.stamped, 1);
    assert.equal(out.rule.rederived, 2);
    assert.equal((await history.findOne({ _id: 'w' })).rootItemId, 'sup');
  });

  test('cancelled before it starts, it resolves null and writes nothing', async () => {
    const { history } = await storeWith([legacy(row('a', 60), null)]);
    const handle = stepState.scheduleStepBackfills({ history, delayMs: 60_000, log: silent });
    handle.cancel();
    assert.equal(await handle.done, null);
    assert.equal((await history.findOne({ _id: 'a' })).stepRuleVersion, undefined);
  });
});
