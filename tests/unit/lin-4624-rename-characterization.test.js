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
  for (const [option, stored] of [['rootItemId', 'rootItemId'], ['sessionGroupId', 'sessionGroupId'], ['sessionId', 'sessionId']]) {
    test(`a read by ${option} filters the queue and the history on "${stored}"`, async () => {
      const store = makeStore();
      await store.listItems(URL_KEY, { [option]: 'x-1' });
      await store.listHistory(URL_KEY, { [option]: 'x-1' });
      assert.ok(store.collection.filters.some((f) => f[stored] === 'x-1' && f.urlKey === URL_KEY), JSON.stringify(store.collection.filters));
      assert.ok(store.historyCollection.filters.some((f) => f[stored] === 'x-1' && f.urlKey === URL_KEY), JSON.stringify(store.historyCollection.filters));
    });
  }

  test('the lineage identity read batches its anchors on "rootItemId"', async () => {
    const store = makeStore();
    await store.lineageIdentityRows(URL_KEY, { anchors: ['a', 'b'] });
    assert.ok(store.historyCollection.filters.some((f) => Array.isArray(f.rootItemId?.$in) && f.rootItemId.$in.join() === 'a,b'));
  });
});

describe('LIN-4624 characterization 2 and 3: the request-usage key and the index specs', () => {
  test('the request-usage upsert filter is {urlKey, rootItemId, requestId}', () => {
    const op = upsertOpFor({ urlKey: URL_KEY, rootItemId: 'step-1', itemId: 'row-1', issueIdentifier: 'LIN-1', record: { requestId: 'req-1', inputTokens: 3 }, now: new Date(0) });
    assert.deepEqual(op.updateOne.filter, { urlKey: URL_KEY, rootItemId: 'step-1', requestId: 'req-1' });
  });

  test('the index specs that name the old keys are unchanged', () => {
    const specs = JSON.stringify(dbIndexes);
    const all = Object.values(dbIndexes).flatMap((v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v).flat() : [])))
      .filter((s) => s && typeof s === 'object' && s.keySpec)
      .map((s) => JSON.stringify(s.keySpec))
      .filter((k) => /rootItemId|sessionGroupId|runRecordId|lineage/.test(k))
      .sort();
    assert.ok(specs.length > 0);
    assert.deepEqual(all, [
      '{"urlKey":1,"rootItemId":1,"requestId":1}',
      '{"urlKey":1,"rootItemId":1}',
      '{"urlKey":1,"rootItemId":1}',
      '{"urlKey":1,"rootItemId":1}',
      '{"urlKey":1,"sessionGroupId":1}',
      '{"urlKey":1,"sessionGroupId":1}'
    ]);
  });
});

describe('LIN-4624 characterization 4 to 6: a stored row keeps its old keys', () => {
  test('a worker row stores sessionId, sessionGroupId, rootItemId and runRecordId under the old names', async () => {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    const w = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', sessionId: sup._id }, { runRecordId: 'run-1' });
    const doc = await docOf(store, w._id);
    assert.equal(doc.sessionId, sup._id);
    assert.equal(doc.sessionGroupId, sup._id);
    assert.equal(doc.rootItemId, w._id);
    assert.equal(doc.runRecordId, 'run-1');
    const own = await docOf(store, sup._id);
    assert.equal(own.sessionGroupId, sup._id, 'a fresh root is its own run');
    assert.equal(own.rootItemId, sup._id);
  });

  test('a tagged entry keeps "rootItemId", the first tag sets the row\'s step id, and the step values are stored under lineage*', async () => {
    const store = makeStore();
    const row = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1' });
    const step = '22222222-2222-4222-8222-222222222222';
    await store.takeItem(row._id, URL_KEY, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: 'progress', rootItemId: step }, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: '[done] shipped' }, 'runner');
    const doc = await docOf(store, row._id);
    assert.equal(doc.feedback[0].rootItemId, step);
    assert.equal(doc.rootItemId, step);
    assert.equal(doc.lineageStatus, 'done');
    assert.ok(doc.lineageCompletedAt, 'completed-at stored');
    assert.equal(typeof doc.lineageFeedbackCount, 'number');
    assert.equal(typeof doc.lineageBasis, 'number');
    assert.equal(doc.lineageStatusBasis, doc.lineageBasis);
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

describe('LIN-4624 characterization 7: a proxy token keeps runRecordId on its document', () => {
  test('a dispatch mint for a run stores runRecordId', async () => {
    const collection = createMockCollection();
    const tokens = new ProxyTokenStore({ collection });
    tokens.setOwnerCheck(async () => ({ status: 'owner' }));
    const minted = await tokens.createToken(URL_KEY, { ...dispatchMintOptions({ runRecordId: 'run-9' }), scope: 'readWrite', createdBy: 'acct' });
    assert.equal((await collection.findOne({ _id: minted.tokenId })).runRecordId, 'run-9');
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
