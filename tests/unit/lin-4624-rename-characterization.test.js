// LIN-4624 (R1 of LIN-4617), beat 3: characterization, written BEFORE the rename and kept passing after it, pinning
// what the rename must not change: the query shape, the request-usage upsert key, the index specs, a stored row, a
// feedback entry's tag, the lean history read, a proxy token and a records-layer pass.
//
// LIN-4626 (R3) moved what 1 to 5 and 7 pin to the new stored keys, on purpose. LIN-4627 (R4) ended the window: an old
// name is no longer accepted as an input (lib/retired-wire-names.js refuses it; tests/unit/lin-4627-retired-wire-names.test.js)
// nor answered (6 and 7 now pin that the answer carries the new names and not the old). So each input below is sent
// under its new name, and each assertion names the new key literally; an old name it checks is absent is read from the
// code-side glossary (lib/retired-wire-names.js `RENAMED`), via `OLD`. Each is as strict as before.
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
import { RENAMED } from '../../lib/retired-wire-names.js';

/** The old name a new name replaced, from the code-side glossary (`OLD.stepId` is the step's old name). */
const OLD = Object.fromEntries(Object.entries(RENAMED).map(([oldName, newName]) => [newName, oldName]));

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
  // The stored keys are the new names since R3 (LIN-4626), read by the same names since R4 (LIN-4627).
  for (const [option, stored] of [['stepId', 'stepId'], ['runId', 'runId'], ['reportsTo', 'reportsTo']]) {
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
    assert.ok(store.historyCollection.filters.some((f) => Array.isArray(f.stepId?.$in) && f.stepId.$in.join() === 'a,b'));
    assert.ok(!store.historyCollection.filters.some((f) => OLD.stepId in f), 'no read filters on the old key');
  });
});

describe('LIN-4624 characterization 2 and 3: the request-usage key and the index specs', () => {
  test('the request-usage upsert filter is {urlKey, stepId, requestId} since R3', () => {
    const op = upsertOpFor({ urlKey: URL_KEY, stepId: 'step-1', itemId: 'row-1', issueIdentifier: 'LIN-1', record: { requestId: 'req-1', inputTokens: 3 }, now: new Date(0) });
    assert.deepEqual(op.updateOne.filter, { urlKey: URL_KEY, stepId: 'step-1', requestId: 'req-1' });
    assert.ok(!(OLD.stepId in op.updateOne.update.$setOnInsert), 'the old name is not written on insert');
  });

  test('no index spec names an old key since R3; the step, run and reports-to specs name the new ones', () => {
    const specs = JSON.stringify(dbIndexes);
    const all = Object.values(dbIndexes).flatMap((v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v).flat() : [])))
      .filter((s) => s && typeof s === 'object' && s.keySpec)
      .map((s) => JSON.stringify(s.keySpec))
      .filter((k) => [OLD.stepId, OLD.runId, OLD.passId, OLD.step].some((old) => k.includes(old)))
      .sort();
    assert.ok(specs.length > 0);
    assert.deepEqual(all, [], 'no spec names an old step, run, pass or lineage key');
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

describe('LIN-4624 characterization 4 to 6: a stored row and the lean answer, under the new names only', () => {
  test('a worker row stores reportsTo, runId, stepId and passId under the new names only (R3)', async () => {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    const w = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', reportsTo: sup._id }, { passId: 'run-1' });
    const doc = await docOf(store, w._id);
    assert.equal(doc.reportsTo, sup._id);
    assert.equal(doc.runId, sup._id);
    assert.equal(doc.stepId, w._id);
    assert.equal(doc.passId, 'run-1');
    for (const old of [OLD.reportsTo, OLD.runId, OLD.stepId, OLD.passId]) assert.ok(!(old in doc), `${old} is not stored`);
    const own = await docOf(store, sup._id);
    assert.equal(own.runId, sup._id, 'a fresh root is its own run');
    assert.equal(own.stepId, sup._id);
    for (const old of [OLD.reportsTo, OLD.runId, OLD.stepId]) assert.ok(!(old in own), `${old} is not stored`);
  });

  test('a tagged entry stores "stepId", the first tag sets the row\'s step id, and the step values are stored under step* (R3)', async () => {
    const store = makeStore();
    const row = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1' });
    const step = '22222222-2222-4222-8222-222222222222';
    await store.takeItem(row._id, URL_KEY, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: 'progress', stepId: step }, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: '[done] shipped' }, 'runner');
    const doc = await docOf(store, row._id);
    assert.equal(doc.feedback[0].stepId, step);
    assert.ok(!(OLD.stepId in doc.feedback[0]), 'the old tag name is not stored');
    assert.equal(doc.stepId, step);
    assert.equal(doc.stepStatus, 'done');
    assert.ok(doc.stepCompletedAt, 'completed-at stored');
    assert.equal(typeof doc.stepFeedbackCount, 'number');
    assert.equal(typeof doc.stepBasis, 'number');
    assert.equal(doc.stepStatusBasis, doc.stepBasis);
    for (const old of [OLD.stepId, OLD.stepStatus, OLD.stepCompletedAt, OLD.stepFeedbackCount, OLD.stepBasis, OLD.stepStatusBasis]) {
      assert.ok(!(old in doc), `${old} is not stored`);
    }
  });

  test('the lean history read returns reportsTo, runId and stepId on each item, and not their old names (R4)', async () => {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    const row = await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', reportsTo: sup._id });
    await store.takeItem(row._id, URL_KEY, 'runner');
    await store.addFeedback(row._id, URL_KEY, { message: '[done] shipped' }, 'runner');
    const { items } = await store.listHistory(URL_KEY, { issueIdentifier: 'LIN-1' });
    const item = items.find((i) => (i.id ?? i._id) === row._id);
    assert.ok(item, JSON.stringify(items));
    assert.equal(item.reportsTo, sup._id);
    assert.equal(item.runId, sup._id);
    assert.equal(item.stepId, row._id);
    for (const old of [OLD.reportsTo, OLD.runId, OLD.stepId]) assert.ok(!(old in item), `${old} is not answered`);
  });

  test('a formatted queue row carries reportsTo, runId and stepId, and not their old names (R4)', async () => {
    const store = makeStore();
    const sup = await store.addItem(URL_KEY, { prompt: 'p', kind: 'autopilot' });
    await store.addItem(URL_KEY, { prompt: 'p', kind: 'implementation', issueIdentifier: 'LIN-1', reportsTo: sup._id });
    const items = await store.listItems(URL_KEY, { issueIdentifier: 'LIN-1' });
    assert.equal(items.length, 1);
    assert.equal(items[0].reportsTo, sup._id);
    assert.equal(items[0].runId, sup._id);
    assert.ok(items[0].stepId);
    for (const old of [OLD.reportsTo, OLD.runId, OLD.stepId]) assert.ok(!(old in items[0]), `${old} is not answered`);
  });
});

describe('LIN-4624 characterization 7: a proxy token stores and answers passId only', () => {
  test('a dispatch mint for a pass stores passId only, and validation answers passId and not its old name (R4)', async () => {
    const collection = createMockCollection();
    const tokens = new ProxyTokenStore({ collection });
    tokens.setOwnerCheck(async () => ({ status: 'owner' }));
    const minted = await tokens.createToken(URL_KEY, { ...dispatchMintOptions({ passId: 'run-9' }), scope: 'readWrite', createdBy: 'acct' });
    const stored = await collection.findOne({ _id: minted.tokenId });
    assert.equal(stored.passId, 'run-9');
    assert.ok(!(OLD.passId in stored), 'the old name is not stored');
    const valid = await tokens.validateToken(minted.token, { touch: false });
    assert.equal(valid.passId, 'run-9');
    assert.ok(!(OLD.passId in valid), 'not answered under the old name (R4)');
  });
});

describe('LIN-4624 characterization 8: a records-layer pass reads back with its step', () => {
  const harness = createMangoTmpdir('lin-4624-char-');
  before(() => harness.connect());
  after(() => harness.close());

  test('a pass record (kind "pass") opened with its step reads back', async () => {
    const d = harness.freshDb();
    const store = new RecordsStore({ records: d.collection(RECORDS_COLLECTION), refs: d.collection(REFS_COLLECTION), queryLog: d.collection(QUERY_LOG_COLLECTION) });
    await store.openRun(URL_KEY, { id: 'row-1', stage: 'implementation', lineage: 'row-root', at: '2026-12-01T10:00:00.000Z' });
    const run = await store.run(URL_KEY, 'row-1');
    assert.ok(run, 'the run reads back');
    assert.equal(run.step, 'row-root');
    assert.equal(run.kind, 'pass');
    assert.equal(run.state, 'open');
  });
});
