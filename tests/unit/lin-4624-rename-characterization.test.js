// LIN-4624 (R1 of LIN-4617), beat 3: characterization, written BEFORE the rename and kept passing after it. The rename
// changes Harbour's code names and writes the new stored names beside the old ones; what it must not change is listed
// here and pinned against the code as it stood before (commit bc90ec8f6):
//
//   1. Query shape: list and history reads filter on the stored keys (`rootItemId`, `sessionGroupId`, `sessionId`), the
//      keys the {urlKey, rootItemId} and {urlKey, sessionGroupId} indexes serve. R3's migration moves them, not R1.
//   2. The request-usage upsert key stays {urlKey, rootItemId, requestId}, the unique index (one document per request).
//   3. The index key specs naming the old keys are unchanged (R3 rebuilds them).
//   4. A stored row keeps its old keys and their values (old code and R3's migration read them): `sessionId`,
//      `sessionGroupId`, `rootItemId`, `runRecordId`, and the step values under `lineage*`.
//   5. A feedback entry's step tag stays readable as `rootItemId`, and the first tag still sets the row's step id.
//   6. The lean history read still returns `sessionId`, `sessionGroupId` and `rootItemId` on each item (lean readers).
//   7. A proxy token keeps `runRecordId` on its document.
//   8. A records-layer run written before the rename (kind `run`, `lineage`, and a record's `run`) still reads.
//
// Each assertion reads the old name and its value only, never the absence of a new one: the rename adds the new
// names beside the old (dual-write for the window, see lib/wire-names.js), so these hold before and after.
//
// LIN-4626 (R3) moved what 1 to 5 and 7 pin, on purpose: its migration backfilled the new keys and built their indexes,
// then flipped STORED_KEYS, so the queries, the upsert key, the index specs and the stored row name the NEW keys and
// the old ones are no longer written. Those assertions now name the stored key through STORED_KEYS (the new name) and
// add that the old name is not written; each is as strict as before. 6 (the lean read answers both names) and 8 (a
// record written before the rename still reads) hold unchanged: answers keep the old names until R4.
//
// The error strings that must not move are already pinned where they live: validateSessionId's texts
// (tests/unit/dispatch-payload-validation.test.js), the approve-follow-up and RUN_NOT_NAMED texts and BUDGET_EXHAUSTED's
// `sessionId` (tests/unit/lin-4624-wire-inputs.test.js, tests/unit/proxy-kickoff-max-tasks.test.js).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { upsertOpFor } from '../../lib/request-usage-store.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { dispatchMintOptions } from '../../lib/stage-writes.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import * as dbIndexes from '../../lib/db-indexes.js';
import { OLD_NAMES, STORED_KEYS } from '../../lib/wire-names.js';

const URL_KEY = 'acme';

/** A mock collection that records every filter it is asked to find with. */
function spied() {
  const c = createMockCollection();
  c.filters = [];
  const find = c.find.bind(c);
  c.find = (query, options) => { c.filters.push(query); return find(query, options); };
  return c;
}
const makeStore = () => new DispatchQueueStore({ collection: spied(), historyCollection: spied() });
const docOf = async (store, id) => (await store.collection.findOne({ _id: id })) ?? (await store.historyCollection.findOne({ _id: id }));

describe('LIN-4624 characterization 1: list and history reads filter on the stored keys', () => {
  // The stored keys are the new names since R3 (LIN-4626); an old-name option still maps onto them.
  for (const [option, stored] of [['rootItemId', STORED_KEYS.stepId], ['sessionGroupId', STORED_KEYS.runId], ['sessionId', STORED_KEYS.reportsTo]]) {
    test(`a read by ${option} filters the queue and the history on "${stored}"`, async () => {
      const store = makeStore();
      await store.listItems(URL_KEY, { [option]: 'x-1' });
      await store.listHistory(URL_KEY, { [option]: 'x-1' });
      assert.ok(store.collection.filters.some((f) => f[stored] === 'x-1' && f.urlKey === URL_KEY), JSON.stringify(store.collection.filters));
      assert.ok(store.historyCollection.filters.some((f) => f[stored] === 'x-1' && f.urlKey === URL_KEY), JSON.stringify(store.historyCollection.filters));
    });
  }

  test('the lineage identity read batches its anchors on the stored step key ("stepId" since R3)', async () => {
    const store = makeStore();
    await store.lineageIdentityRows(URL_KEY, { anchors: ['a', 'b'] });
    assert.equal(STORED_KEYS.stepId, 'stepId');
    assert.ok(store.historyCollection.filters.some((f) => Array.isArray(f.stepId?.$in) && f.stepId.$in.join() === 'a,b'));
    assert.ok(!store.historyCollection.filters.some((f) => OLD_NAMES.stepId in f), 'no read filters on the old key');
  });
});

describe('LIN-4624 characterization 2 and 3: the request-usage key and the index specs', () => {
  test('the request-usage upsert filter is {urlKey, stepId, requestId} since R3 (an old-name argument still reads)', () => {
    const op = upsertOpFor({ urlKey: URL_KEY, rootItemId: 'step-1', itemId: 'row-1', issueIdentifier: 'LIN-1', record: { requestId: 'req-1', inputTokens: 3 }, now: new Date(0) });
    assert.deepEqual(op.updateOne.filter, { urlKey: URL_KEY, stepId: 'step-1', requestId: 'req-1' });
    assert.ok(!(OLD_NAMES.stepId in op.updateOne.update.$setOnInsert), 'the old name is not written on insert');
  });

  test('no index spec names an old key since R3; the step, run and reports-to specs name the new ones', () => {
    const specs = JSON.stringify(dbIndexes);
    const all = Object.values(dbIndexes).flatMap((v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v).flat() : [])))
      .filter((s) => s && typeof s === 'object' && s.keySpec)
      .map((s) => JSON.stringify(s.keySpec))
      .filter((k) => /rootItemId|sessionGroupId|runRecordId|lineage/.test(k))
      .sort();
    assert.ok(specs.length > 0);
    assert.deepEqual(all, [], 'no spec names rootItemId, sessionGroupId, runRecordId or lineage*');
    const renamed = Object.values(dbIndexes).flatMap((v) => (Array.isArray(v) ? v : []))
      .filter((s) => s && typeof s === 'object' && s.keySpec && ['dispatch-queue', 'dispatch-history', 'request-usage'].includes(s.collection))
      .map((s) => `${s.collection} ${JSON.stringify(s.keySpec)}`)
      .filter((k) => /"(stepId|runId|reportsTo|sessionId)"/.test(k))
      .sort();
    assert.deepEqual(renamed, [
      'dispatch-history {"urlKey":1,"reportsTo":1}',
      'dispatch-history {"urlKey":1,"runId":1}',
      'dispatch-history {"urlKey":1,"stepId":1}',
      'dispatch-queue {"urlKey":1,"reportsTo":1}',
      'dispatch-queue {"urlKey":1,"runId":1}',
      'dispatch-queue {"urlKey":1,"stepId":1}',
      'request-usage {"urlKey":1,"stepId":1,"requestId":1}',
      'request-usage {"urlKey":1,"stepId":1}'
    ], 'the eight specs the migration builds (lib/stored-key-migration.js NEW_INDEXES), and none on sessionId');
  });
});

describe('LIN-4624 characterization 4 to 6: a stored row (the new names since R3) and the lean answer (both names)', () => {
  test('a worker row stores reportsTo, runId, stepId and passId under the new names only (R3)', async () => {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    const w = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', sessionId: sup._id }, { runRecordId: 'run-1' });
    const doc = await docOf(store, w._id);
    assert.equal(doc.reportsTo, sup._id);
    assert.equal(doc.runId, sup._id);
    assert.equal(doc.stepId, w._id);
    assert.equal(doc.passId, 'run-1');
    for (const old of ['sessionId', 'sessionGroupId', 'rootItemId', 'runRecordId']) assert.ok(!(old in doc), `${old} is not stored`);
    const own = await docOf(store, sup._id);
    assert.equal(own.runId, sup._id, 'a fresh root is its own run');
    assert.equal(own.stepId, sup._id);
    for (const old of ['sessionId', 'sessionGroupId', 'rootItemId']) assert.ok(!(old in own), `${old} is not stored`);
  });

  test('a tagged entry stores "stepId", the first tag sets the row\'s step id, and the step values are stored under step* (R3)', async () => {
    const store = makeStore();
    const row = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1' });
    const step = '22222222-2222-4222-8222-222222222222';
    await store.takeItem(row._id, URL_KEY, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: 'progress', rootItemId: step }, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: '[done] shipped' }, 'runner');
    const doc = await docOf(store, row._id);
    assert.equal(doc.feedback[0].stepId, step);
    assert.ok(!('rootItemId' in doc.feedback[0]), 'the old tag name is not stored');
    assert.equal(doc.stepId, step);
    assert.equal(doc.stepStatus, 'done');
    assert.ok(doc.stepCompletedAt, 'completed-at stored');
    assert.equal(typeof doc.stepFeedbackCount, 'number');
    assert.equal(typeof doc.stepBasis, 'number');
    assert.equal(doc.stepStatusBasis, doc.stepBasis);
    for (const old of ['rootItemId', 'lineageStatus', 'lineageCompletedAt', 'lineageFeedbackCount', 'lineageBasis', 'lineageStatusBasis']) {
      assert.ok(!(old in doc), `${old} is not stored`);
    }
  });

  test('the lean history read returns sessionId, sessionGroupId and rootItemId on each item', async () => {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    const row = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', sessionId: sup._id });
    await store.takeItem(row._id, URL_KEY, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: '[done] shipped' }, 'runner');
    const { items } = await store.listHistory(URL_KEY, { issueIdentifier: 'LIN-1' });
    const item = items.find((i) => (i.id ?? i._id) === row._id);
    assert.ok(item, JSON.stringify(items));
    assert.equal(item.sessionId, sup._id);
    assert.equal(item.sessionGroupId, sup._id);
    assert.equal(item.rootItemId, row._id);
  });

  test('a formatted queue row carries sessionId, sessionGroupId and rootItemId', async () => {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', sessionId: sup._id });
    const items = await store.listItems(URL_KEY, { issueIdentifier: 'LIN-1' });
    assert.equal(items.length, 1);
    assert.equal(items[0].sessionId, sup._id);
    assert.equal(items[0].sessionGroupId, sup._id);
    assert.ok(items[0].rootItemId);
  });
});

describe('LIN-4624 characterization 7: a proxy token stores passId (R3) and still answers both names', () => {
  test('a dispatch mint for a run stores passId only, and validation answers passId and runRecordId', async () => {
    const collection = createMockCollection();
    const tokens = new ProxyTokenStore({ collection });
    tokens.setOwnerCheck(async () => ({ status: 'owner' }));
    const minted = await tokens.createToken(URL_KEY, { ...dispatchMintOptions({ runRecordId: 'run-9' }), scope: 'readWrite', createdBy: 'acct' });
    const stored = await collection.findOne({ _id: minted.tokenId });
    assert.equal(stored.passId, 'run-9');
    assert.ok(!('runRecordId' in stored), 'the old name is not stored');
    const valid = await tokens.validateToken(minted.token, { touch: false });
    assert.equal(valid.passId, 'run-9');
    assert.equal(valid.runRecordId, 'run-9', 'answered under the old name until R4');
  });
});

describe('LIN-4624 characterization 8: a records-layer run written before the rename still reads', () => {
  const harness = createMangoTmpdir('lin-4624-char-');
  before(() => harness.connect());
  after(() => harness.close());

  test('a run record of kind "run" with a lineage, and a record filed under it, read back', async () => {
    const d = harness.freshDb();
    const store = new RecordsStore({ records: d.collection(RECORDS_COLLECTION), refs: d.collection(REFS_COLLECTION), queryLog: d.collection(QUERY_LOG_COLLECTION) });
    await store.openRun(URL_KEY, { id: 'row-1', stage: 'implementation', lineage: 'row-root', at: '2026-12-01T10:00:00.000Z' });
    const run = await store.run(URL_KEY, 'row-1');
    assert.ok(run, 'the run reads back');
    assert.equal(run.lineage ?? run.step, 'row-root');
    assert.equal(run.state, 'open');
  });
});
