// LIN-4626 (R3 of LIN-4617), beat 1: characterization of the READ behaviour on the three document shapes the stored-key
// migration meets, written BEFORE the migration script or the STORED_KEYS flip (finding-bb245287):
//
//   old  written before R1 (LIN-4624): only the old keys (`rootItemId`, `sessionId`, `sessionGroupId`, `runRecordId`,
//        `lineage*`; a record's `run` and `lineage` and kind `run`).
//   both written by R1 during the window: both names. The counters (`lineageBasis`, `lineageFeedbackCount`) are `$inc`ed on
//        the stored (old) key only, so their new-name copies are a snapshot as of the last derive and may LAG.
//   new  what the migration leaves: only the new keys (`stepId`, `reportsTo`, `runId`, `passId`, `step*`; `step`, `pass`
//        and kind `pass`).
//
// What it pinned at main 54b200e51 (STORED_KEYS = the old names), and what the flip (step c, beat 3) changed on purpose:
//   1. The alias helpers read every shape, the STORED key first. Before the flip the stored key was the old one, so on a
//      `both` row whose new copy lagged, the old value won (so the migration copies stored -> new, overwriting, and
//      must finish before the flip). Since the flip the stored key is the new one: on a `both` row the new value wins,
//      and the old name is read only when the new one is absent.
//   2. The indexed store reads (dispatch list/history by step, run and reports-to; request-usage `listForAnchors`) filter
//      on the stored key. Before the flip they found `old` and `both` and missed `new`; since it they find `both` and
//      `new` and MISS `old`. That miss is why the backfill (step a) and the new indexes (step b) must be done before
//      the flip deploys, and why the migration's dry run must read zero documents missing a new key first.
//   3. A proxy token names its pass in every shape (`validateToken` reads through `passIdOf`). Unchanged.
//   4. A pass record reads as a pass in every shape (`run()`, `isPassKind`). Before the flip a find by kind was a query
//      on the one stored kind (`run`), missing a record stored as `pass`; since it a find by the pass kind asks for both
//      values (lib/records-store.js `find`), so every shape is found until the kind phase has rewritten them all.
//
// The shapes are built from OLD_NAMES (the old names, which do not flip), never from STORED_KEYS.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { RequestUsageStore } from '../../lib/request-usage-store.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import {
  OLD_NAMES, OLD_RECORD_NAMES, STORED_KEYS, RECORD_KEYS, STORED_KINDS, PASS_KIND, PASS_KINDS,
  stepIdOf, reportsToOf, runIdOf, passIdOf, stepValueOf, recordStepOf, recordPassOf, isPassKind
} from '../../lib/wire-names.js';

const URL_KEY = 'lin-4626-shapes';

/** The old-only, both-keys and new-only forms of one set of stored step values. */
function shapesOf(values) {
  const old = {};
  const neu = {};
  for (const [newName, oldName] of Object.entries(OLD_NAMES)) {
    if (values[newName] === undefined) continue;
    old[oldName] = values[newName];
    neu[newName] = values[newName];
  }
  return { old, both: { ...old, ...neu }, new: neu };
}

describe('LIN-4626 characterization 1: the alias helpers read all three shapes, the stored key first', () => {
  const values = {
    stepId: 'step-1', reportsTo: 'sup-1', runId: 'run-1', passId: 'pass-1',
    stepStatus: 'done', stepCompletedAt: '2026-11-30T18:12:00.000Z', stepFeedbackCount: 7, stepBasis: 9, stepStatusBasis: 9
  };
  const shapes = shapesOf(values);

  for (const [name, doc] of Object.entries(shapes)) {
    test(`the "${name}" shape reads every value`, () => {
      assert.equal(stepIdOf(doc), 'step-1');
      assert.equal(reportsToOf(doc), 'sup-1');
      assert.equal(runIdOf(doc), 'run-1');
      assert.equal(passIdOf(doc), 'pass-1');
      for (const k of ['stepStatus', 'stepCompletedAt', 'stepFeedbackCount', 'stepBasis', 'stepStatusBasis']) {
        assert.equal(stepValueOf(doc, k), values[k], k);
      }
    });
  }

  test('on a "both" row whose two copies differ, the stored copy wins: the new one since the flip', () => {
    // Since the flip the app counts on the new name, so on a row the unset phase has not reached the old copy is stale.
    const differing = { ...shapes.both, stepBasis: 12, stepFeedbackCount: 8 };
    assert.equal(stepValueOf(differing, 'stepBasis'), 12);
    assert.equal(stepValueOf(differing, 'stepFeedbackCount'), 8);
    // The old copy is read only when the new one is absent.
    assert.equal(stepValueOf(shapes.old, 'stepBasis'), 9);
  });

  test('a stored zero counter is a count, in every shape', () => {
    for (const doc of Object.values(shapesOf({ stepBasis: 0, stepFeedbackCount: 0 }))) {
      assert.equal(stepValueOf(doc, 'stepBasis'), 0);
      assert.equal(stepValueOf(doc, 'stepFeedbackCount'), 0);
    }
  });

  test('a feedback entry\'s step tag reads under either name', () => {
    assert.equal(stepIdOf({ message: 'm', rootItemId: 's' }), 's');
    assert.equal(stepIdOf({ message: 'm', rootItemId: 's', stepId: 's' }), 's');
    assert.equal(stepIdOf({ message: 'm', stepId: 's' }), 's');
  });

  test('a record\'s step and pass read under either name, the stored key first; both pass kinds are a pass', () => {
    for (const rec of [{ lineage: 'L', run: 'P' }, { lineage: 'L', step: 'L', run: 'P', pass: 'P' }, { step: 'L', pass: 'P' }]) {
      assert.equal(recordStepOf(rec), 'L');
      assert.equal(recordPassOf(rec), 'P');
    }
    assert.equal(recordStepOf({ step: 'stored', lineage: 'stale' }), 'stored', 'the stored key (step, since the flip) first');
    assert.equal(recordPassOf({ pass: 'stored', run: 'stale' }), 'stored');
    assert.ok(isPassKind('run'));
    assert.ok(isPassKind('pass'));
    assert.ok(isPassKind({ kind: 'run' }) && isPassKind({ kind: 'pass' }));
  });

  test('the stored names are the new ones since the flip (step c); the old names stay in OLD_NAMES for answers', () => {
    assert.deepEqual({ ...STORED_KEYS }, {
      stepId: 'stepId', reportsTo: 'reportsTo', runId: 'runId', passId: 'passId',
      stepStatus: 'stepStatus', stepCompletedAt: 'stepCompletedAt', stepFeedbackCount: 'stepFeedbackCount',
      stepBasis: 'stepBasis', stepStatusBasis: 'stepStatusBasis'
    });
    assert.deepEqual({ ...OLD_NAMES }, {
      stepId: 'rootItemId', reportsTo: 'sessionId', runId: 'sessionGroupId', passId: 'runRecordId',
      stepStatus: 'lineageStatus', stepCompletedAt: 'lineageCompletedAt', stepFeedbackCount: 'lineageFeedbackCount',
      stepBasis: 'lineageBasis', stepStatusBasis: 'lineageStatusBasis'
    });
    assert.deepEqual({ ...RECORD_KEYS }, { step: 'step', pass: 'pass' });
    assert.deepEqual({ ...OLD_RECORD_NAMES }, { step: 'lineage', pass: 'run' });
    assert.equal(STORED_KINDS[PASS_KIND], 'pass');
    assert.deepEqual([...PASS_KINDS], ['pass', 'run']);
  });
});

describe('LIN-4626 characterization 2-4: store reads over the three shapes (real engine)', () => {
  const harness = createMangoTmpdir('lin-4626-shapes-');
  let db;
  before(() => harness.connect());
  after(() => harness.close());
  beforeEach(() => { db = harness.freshDb(); });

  const at = new Date('2026-11-30T10:00:00.000Z');
  /** A taken history row in one shape, all three sharing one step, run and reports-to. */
  function historyRow(id, shape) {
    const keys = shapesOf({ stepId: 'step-A', reportsTo: 'sup-A', runId: 'run-A' })[shape];
    return { _id: id, urlKey: URL_KEY, kind: 'implementation', issueIdentifier: 'LIN-1', prompt: 'p', status: 'taken', dispatchedAt: at, takenAt: at, feedback: [], ...keys };
  }

  test('dispatch history reads by step, run and reports-to find "both" and "new", and miss "old" (since the flip)', async () => {
    const store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: db.collection('dispatch-history') });
    await db.collection('dispatch-history').insertMany([historyRow('row-old', 'old'), historyRow('row-both', 'both'), historyRow('row-new', 'new')]);
    for (const opt of [{ stepId: 'step-A' }, { runId: 'run-A' }, { reportsTo: 'sup-A' }]) {
      const { items } = await store.listHistory(URL_KEY, opt);
      assert.deepEqual(items.map((i) => i.id ?? i._id).sort(), ['row-both', 'row-new'], JSON.stringify(opt));
    }
  });

  test('a row read by id answers both names in every shape', async () => {
    const store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: db.collection('dispatch-history') });
    await db.collection('dispatch-history').insertMany([historyRow('row-old', 'old'), historyRow('row-both', 'both'), historyRow('row-new', 'new')]);
    for (const id of ['row-old', 'row-both', 'row-new']) {
      const item = await store.getItemStatus(URL_KEY, id);
      assert.ok(item, id);
      assert.equal(stepIdOf(item), 'step-A', id);
      assert.equal(runIdOf(item), 'run-A', id);
      assert.equal(reportsToOf(item), 'sup-A', id);
    }
  });

  test('request-usage listForAnchors finds the records of "both" and "new" member rows, and misses "old" (since the flip)', async () => {
    const history = db.collection('dispatch-history');
    await history.insertMany([historyRow('row-old', 'old'), historyRow('row-both', 'both'), historyRow('row-new', 'new')]);
    const usage = db.collection('request-usage');
    await usage.insertMany(['row-old', 'row-both', 'row-new'].map((itemId, i) => ({ urlKey: URL_KEY, rootItemId: 'step-A', stepId: 'step-A', itemId, requestId: `req-${i}`, inputTokens: 1, at })));
    const store = new RequestUsageStore({ collection: usage, historyCollection: history });
    const records = await store.listForAnchors(URL_KEY, ['step-A']);
    assert.deepEqual(records.map((r) => r.itemId).sort(), ['row-both', 'row-new']);
    for (const r of records) assert.equal(stepIdOf(r), 'step-A');
  });

  test('a proxy token names its pass in every shape', async () => {
    const collection = db.collection('proxy-tokens');
    const tokens = new ProxyTokenStore({ collection });
    const hash = (t) => createHash('sha256').update(t).digest('hex');
    assert.equal(tokens._hashToken('t-old'), hash('t-old'), 'the store hashes as this test does');
    const base = { urlKey: URL_KEY, scope: 'readWrite', kind: 'standard', createdAt: at, expiresAt: new Date(Date.now() + 3_600_000), origin: 'dispatch' };
    await collection.insertMany([
      { _id: 'tok-old', ...base, tokenHash: hash('t-old'), runRecordId: 'pass-1' },
      { _id: 'tok-both', ...base, tokenHash: hash('t-both'), runRecordId: 'pass-1', passId: 'pass-1' },
      { _id: 'tok-new', ...base, tokenHash: hash('t-new'), passId: 'pass-1' }
    ]);
    for (const t of ['t-old', 't-both', 't-new']) {
      const v = await tokens.validateToken(t, { touch: false });
      assert.ok(v, t);
      assert.equal(v.passId, 'pass-1', t);
      assert.equal(v.runRecordId, 'pass-1', `${t}: answered under both names until R4`);
    }
  });

  test('a pass record reads as a pass in every shape; a find by the pass kind, under either name, finds all three', async () => {
    const store = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
    const coll = db.collection(RECORDS_COLLECTION);
    const ver = { urlKey: URL_KEY, v: 1, op: 'add', at: '2026-11-30T10:00:00.000Z', by: 'implementation', state: 'open', links: {}, fields: { stage: 'implementation' }, in: 'task-1' };
    await coll.insertMany([
      { ...ver, id: 'row-old', kind: 'run', lineage: 'step-A' },
      { ...ver, id: 'row-both', kind: 'run', lineage: 'step-A', step: 'step-A' },
      { ...ver, id: 'row-new', kind: 'pass', step: 'step-A' }
    ]);
    for (const id of ['row-old', 'row-both', 'row-new']) {
      const run = await store.run(URL_KEY, id);
      assert.ok(run, id);
      assert.equal(recordStepOf(run), 'step-A', id);
    }
    for (const kind of ['pass', 'run']) {
      const found = await store.find(URL_KEY, { kind, inRef: 'task-1' });
      assert.deepEqual(found.map((r) => r.id).sort(), ['row-both', 'row-new', 'row-old'], kind);
    }
  });

  test('a record filed under a pass names it in every shape', async () => {
    const store = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
    const coll = db.collection(RECORDS_COLLECTION);
    const ver = { urlKey: URL_KEY, v: 1, op: 'add', kind: 'finding', at: '2026-11-30T10:00:00.000Z', by: 'implementation', state: 'open', links: {}, fields: { says: 'x' }, to: 'project' };
    await coll.insertMany([
      { ...ver, id: 'finding-0000000a', run: 'row-1' },
      { ...ver, id: 'finding-0000000b', run: 'row-1', pass: 'row-1' },
      { ...ver, id: 'finding-0000000c', pass: 'row-1' }
    ]);
    for (const id of ['finding-0000000a', 'finding-0000000b', 'finding-0000000c']) {
      assert.equal(recordPassOf(await store.current(URL_KEY, id)), 'row-1', id);
    }
  });
});
