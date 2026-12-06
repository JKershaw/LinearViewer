// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4623 (P4 of LIN-4617): a pass record (the records `run` kind) ends when its step ends, by the step-state rule.
 *
 * Until LIN-4623 the end rule in lib/run-records.js was its own: `deriveTerminalStatus([entry])` on the entry just
 * posted, so any terminal marker on the row ended its run, whatever the step's state. Each case below is one behaviour of
 * that rule, driven through the REAL dispatch store (`takeItem`, `addFeedback`) with the seam wired as server.js wires
 * it. Written before the change and run against both rules: every case passes on both. Through the store the two agree,
 * because the store stamps every entry with the time it is posted (so a post is always its step's newest event), a
 * tagged post reconciles the row's own step id to its tag (LIN-1468), and the records store leaves an ended run ended.
 * What changed is where the answer comes from: the rule's step, not the entry's own marker.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4623-run-records-end.test.js
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { createRunRecords } from '../../lib/run-records.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';

const URL_KEY = 'run-end-workspace';
const DISPATCHED = new Date('2026-11-19T10:00:00.000Z');
const harness = createMangoTmpdir('lin-4623-run-end-');
let db;
let records;
let dispatch;

before(() => harness.connect());
after(() => harness.close());
beforeEach(async () => {
  db = harness.freshDb();
  await db.collection(RECORDS_COLLECTION).createIndex({ urlKey: 1, id: 1, v: 1 }, { unique: true });
  records = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
  dispatch = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: db.collection('dispatch-history') });
  dispatch.runRecords = createRunRecords({ recordsStore: records, readRow: (urlKey, id) => dispatch.rowForRunRecords(urlKey, id) });
});

function queued(id, extra = {}) {
  return {
    _id: id, urlKey: URL_KEY, prompt: 'work', promptName: null, kind: 'implementation', target: 'cli', issueIdentifier: 'LIN-1',
    dispatchedAt: DISPATCHED, dispatchedBy: null, followUpTo: null, abort: false, cascade: false, sessionId: null,
    stepId: id, passId: id, feedback: [], expiresAt: new Date('2099-01-01T00:00:00.000Z'), ...extra
  };
}
async function taken(id, extra = {}) {
  await dispatch.collection.insertOne(queued(id, extra));
  await dispatch.takeItem(id, URL_KEY);
}
const post = (id, text, extra = {}) => dispatch.addFeedback(id, URL_KEY, { message: text, ...extra }, null, null);
const runOf = (id) => records.run(URL_KEY, id);

describe('LIN-4623: the pass record ends when its step ends (behaviours the old end rule had, kept)', () => {
  test('[done] ends the run done, with the final assistant text', async () => {
    await taken('r1');
    await post('r1', 'Built it.', { kind: 'assistant-text' });
    await post('r1', '[done] Task completed');
    const run = await runOf('r1');
    assert.equal(run.state, 'done');
    assert.equal(run.fields.account, 'Built it.');
  });

  test('[failed] ends it failed; [aborted] on its own row ends it aborted', async () => {
    await taken('r1');
    await post('r1', '[failed] could not');
    assert.equal((await runOf('r1')).state, 'failed');
    await taken('r2');
    await post('r2', '[aborted] stopped');
    assert.equal((await runOf('r2')).state, 'aborted');
  });

  test('[skipped], [blocked], [pending] and a progress line end nothing', async () => {
    for (const [id, text] of [['s', '[skipped] nothing to do'], ['b', '[blocked] need a person'], ['p', '[pending] waiting on CI'], ['w', 'tool use heartbeat']]) {
      await taken(id);
      await post(id, text);
      assert.equal((await runOf(id)).state, 'open', `${text} ends nothing`);
    }
  });

  test('an abort row\'s [aborted] ends the run of the row it targets, and starts none of its own', async () => {
    await taken('target');
    await taken('abort-1', { abort: true, abortTo: 'target', passId: null, stepId: null, kind: 'custom' });
    await post('abort-1', '[aborted] Aborted by operator');
    assert.equal((await runOf('target')).state, 'aborted');
    assert.equal(await runOf('abort-1'), null);
  });
});

describe('LIN-4623: an abort stays final (kept: the old rule re-ended the run, which the records store leaves ended)', () => {
  test('a [done] after the step was [aborted] does not relabel it: the run stays aborted', async () => {
    // LIN-4080: an abort is final; nothing after it revives the step (docs/architecture/runs-and-steps.md). Under the rule
    // the step's end is the abort, so this post is not the step's end and nothing is asked of the records store.
    await taken('r1');
    await post('r1', '[aborted] stopped by a person');
    await post('r1', '[done] finished anyway');
    assert.equal((await runOf('r1')).state, 'aborted');
  });
});

describe('LIN-4623: a child agent never ends the step (kept: the old rule read only the run\'s own entries too)', () => {
  test('a child agent\'s words that start with [done] are not the step\'s end: the run stays open', async () => {
    // LIN-4559: a child agent's words (`agent-text`) never speak for the step, whatever marker they start with.
    await taken('r1');
    await post('r1', '[done] the sub-agent finished its part', { kind: 'agent-text' });
    assert.equal((await runOf('r1')).state, 'open');
  });
});
