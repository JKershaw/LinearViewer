// LIN-4626 (R3 of LIN-4617), beat 2: the stored-key migration (lib/stored-key-migration.js) on a seeded copy, real engine.
//
// The seed holds every document shape the migration meets (finding-bb245287): old keys only (written before R1), both
// names (written by R1, its new-name counters lagging the stored ones), new keys only (already migrated), and documents
// with no renamed key at all. A full run is the three phases in their deploy order: `backfill` while the old key is the
// stored one (authority `old`), then, after the STORED_KEYS flip (beat 3), `kind` and `unset` (authority `new`).
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { INVENTORY } from '../../lib/account-erasure.js';
import { URLKEY_SOURCES } from '../../scripts/dry-run-urlkey-duplicates.mjs';
import {
  RENAMED_COLLECTIONS, migrateStoredKeys, phaseRefusal, MIGRATION_PHASES, NEW_INDEXES, OLD_INDEXES, indexState, indexLabel
} from '../../lib/stored-key-migration.js';

const URL_KEY = 'lin-4626-migrate';
const AT = new Date('2026-11-30T18:12:00.000Z');
const NAMES = RENAMED_COLLECTIONS.map((c) => c.collection);

/** The seeded copy: every shape in every renamed collection. */
async function seed(db) {
  const row = (id, keys, feedback = []) => ({ _id: id, urlKey: URL_KEY, kind: 'implementation', prompt: 'p', status: 'taken', dispatchedAt: AT, feedback, ...keys });
  const oldStep = { rootItemId: 'step-A', sessionId: 'sup-A', sessionGroupId: 'run-A', runRecordId: 'pass-A', lineageStatus: 'done', lineageCompletedAt: AT, lineageFeedbackCount: 3, lineageBasis: 5, lineageStatusBasis: 5 };
  const newStep = { stepId: 'step-A', reportsTo: 'sup-A', runId: 'run-A', passId: 'pass-A', stepStatus: 'done', stepCompletedAt: AT, stepFeedbackCount: 3, stepBasis: 5, stepStatusBasis: 5 };
  await db.collection('dispatch-history').insertMany([
    row('row-old', oldStep, [{ message: 'a' }, { message: 'b', rootItemId: 'step-A' }, { message: '[done] c' }]),
    // R1 bumps the counters on the stored (old) key only: the new-name copies lag (stepBasis 4 < 9, stepFeedbackCount 2 < 7).
    row('row-both', { ...oldStep, ...newStep, lineageFeedbackCount: 7, lineageBasis: 9, lineageStatusBasis: 9, stepFeedbackCount: 2, stepBasis: 4, stepStatusBasis: 4 },
      [{ message: 'a', rootItemId: 'step-A', stepId: 'step-A' }, { message: 'b' }]),
    row('row-new', newStep, [{ message: 'a', stepId: 'step-A' }]),
    row('row-null', { rootItemId: 'row-null', sessionId: null, sessionGroupId: 'row-null', lineageStatusBasis: null })
  ]);
  await db.collection('dispatch-queue').insertMany([
    { ...row('q-old', { rootItemId: 'q-old', sessionId: 'sup-A', sessionGroupId: 'run-A' }, [{ message: 'x', rootItemId: 'q-old' }]), status: 'queued' }
  ]);
  await db.collection('request-usage').insertMany([
    { urlKey: URL_KEY, itemId: 'row-old', requestId: 'r1', rootItemId: 'step-A', inputTokens: 1, at: AT },
    { urlKey: URL_KEY, itemId: 'row-both', requestId: 'r2', rootItemId: 'step-A', stepId: 'step-A', inputTokens: 2, at: AT },
    { urlKey: URL_KEY, itemId: 'row-new', requestId: 'r3', stepId: 'step-A', inputTokens: 3, at: AT }
  ]);
  await db.collection('proxy-tokens').insertMany([
    { _id: 'tok-old', urlKey: URL_KEY, tokenHash: 'h1', runRecordId: 'pass-A' },
    { _id: 'tok-both', urlKey: URL_KEY, tokenHash: 'h2', runRecordId: 'pass-A', passId: 'pass-A' },
    { _id: 'tok-new', urlKey: URL_KEY, tokenHash: 'h3', passId: 'pass-A' },
    { _id: 'tok-none', urlKey: URL_KEY, tokenHash: 'h4' }
  ]);
  const ver = (id, v, extra) => ({ urlKey: URL_KEY, id, v, op: v === 1 ? 'add' : 'end', at: '2026-11-30T10:00:00.000Z', by: 'implementation', state: 'open', links: {}, fields: {}, ...extra });
  await db.collection('records').insertMany([
    ver('row-old', 1, { kind: 'run', lineage: 'step-A' }),
    ver('row-old', 2, { kind: 'run', lineage: 'step-A', state: 'done' }),
    ver('row-both', 1, { kind: 'run', lineage: 'step-A', step: 'step-A' }),
    ver('row-new', 1, { kind: 'pass', step: 'step-A' }),
    ver('finding-0000000a', 1, { kind: 'finding', run: 'row-old' }),
    ver('finding-0000000b', 1, { kind: 'finding', run: 'row-both', pass: 'row-both' }),
    ver('finding-0000000c', 1, { kind: 'finding', pass: 'row-new' }),
    ver('task-00000001', 1, { kind: 'task' })
  ]);
}

/** Every renamed collection's documents, sorted, so two copies compare whole. Records' engine `_id`s are dropped. */
async function dump(db) {
  const out = {};
  for (const name of NAMES) {
    const docs = await db.collection(name).find({}).toArray();
    out[name] = docs.map((d) => (name === 'records' || name === 'request-usage' ? (({ _id, ...rest }) => rest)(d) : d))
      .map((d) => JSON.parse(JSON.stringify(d)))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return out;
}

const quiet = { info() {}, warn() {} };
const run = (db, phase, authority, extra = {}) => migrateStoredKeys(db, { phase, authority, logger: quiet, ...extra });
async function fullRun(db) {
  return [await run(db, 'backfill', 'old'), await run(db, 'indexes', 'old'), await run(db, 'kind', 'new'), await run(db, 'unset', 'new')];
}
const byName = (report) => Object.fromEntries(report.collections.map((c) => [c.collection, c]));
const doc = (db, name, filter) => db.collection(name).findOne(filter);

describe('LIN-4626: the stored-key migration on a seeded copy', () => {
  const harness = createMangoTmpdir('lin-4626-migrate-');
  let db;
  before(() => harness.connect());
  after(() => harness.close());
  beforeEach(async () => { db = harness.freshDb(); await seed(db); });

  test('the phases, in deploy order', () => {
    assert.deepEqual([...MIGRATION_PHASES], ['dry-run', 'backfill', 'indexes', 'kind', 'unset']);
    assert.deepEqual(NAMES, ['dispatch-queue', 'dispatch-history', 'request-usage', 'proxy-tokens', 'records']);
  });

  test('step a: every shape ends holding the new keys with the stored values, old keys kept', async () => {
    await run(db, 'backfill', 'old');
    for (const id of ['row-old', 'row-both', 'row-new']) {
      const d = await doc(db, 'dispatch-history', { _id: id });
      assert.equal(d.stepId, 'step-A', id);
      assert.equal(d.reportsTo, 'sup-A', id);
      assert.equal(d.runId, 'run-A', id);
      assert.equal(d.passId, 'pass-A', id);
      assert.equal(d.stepStatus, 'done', id);
      assert.equal(new Date(d.stepCompletedAt).getTime(), AT.getTime(), id);
    }
    const old = await doc(db, 'dispatch-history', { _id: 'row-old' });
    assert.equal(old.rootItemId, 'step-A', 'step a never unsets');
    assert.deepEqual(old.feedback, [{ message: 'a' }, { message: 'b', rootItemId: 'step-A', stepId: 'step-A' }, { message: '[done] c' }], 'tag set at its position, untagged entries untouched');
    const nul = await doc(db, 'dispatch-history', { _id: 'row-null' });
    assert.ok(Object.prototype.hasOwnProperty.call(nul, 'reportsTo') && nul.reportsTo === null, 'a stored null is copied as null');
    assert.equal(nul.stepStatusBasis, null);
    assert.ok(!Object.prototype.hasOwnProperty.call(nul, 'stepStatus'), 'a key the row never had stays absent (sparse stays sparse)');
    assert.equal((await doc(db, 'dispatch-queue', { _id: 'q-old' })).feedback[0].stepId, 'q-old');
    for (const r of await db.collection('request-usage').find({}).toArray()) assert.equal(r.stepId, 'step-A');
    for (const id of ['tok-old', 'tok-both', 'tok-new']) assert.equal((await doc(db, 'proxy-tokens', { _id: id })).passId, 'pass-A', id);
    assert.ok(!('passId' in await doc(db, 'proxy-tokens', { _id: 'tok-none' })));
    for (const r of await db.collection('records').find({ id: { $in: ['row-old', 'row-both', 'row-new'] } }).toArray()) assert.equal(r.step, 'step-A');
    assert.equal((await doc(db, 'records', { id: 'finding-0000000a' })).pass, 'row-old');
    assert.equal((await doc(db, 'records', { id: 'row-old', v: 1 })).kind, 'run', 'the kind is step d, not step a');
  });

  test('step a: a both-keys row whose new-name counters lag ends with the stored values', async () => {
    await run(db, 'backfill', 'old');
    const d = await doc(db, 'dispatch-history', { _id: 'row-both' });
    assert.equal(d.stepBasis, 9);
    assert.equal(d.stepFeedbackCount, 7);
    assert.equal(d.stepStatusBasis, 9);
  });

  test('a full run leaves only the new names in every collection, and the pass kind is pass', async () => {
    await fullRun(db);
    const all = await dump(db);
    const OLD = ['rootItemId', 'sessionId', 'sessionGroupId', 'runRecordId', 'lineageStatus', 'lineageCompletedAt', 'lineageFeedbackCount', 'lineageBasis', 'lineageStatusBasis', 'lineage', 'run'];
    for (const [name, docs] of Object.entries(all)) {
      for (const d of docs) {
        for (const k of OLD) assert.ok(!(k in d), `${name} ${d._id ?? d.id} still holds ${k}`);
        for (const f of d.feedback || []) assert.ok(!('rootItemId' in f), `${name} ${d._id} feedback tag`);
        if (name === 'records') assert.notEqual(d.kind, 'run');
      }
    }
    const both = await doc(db, 'dispatch-history', { _id: 'row-both' });
    assert.equal(both.stepBasis, 9);
    assert.deepEqual(both.feedback, [{ message: 'a', stepId: 'step-A' }, { message: 'b' }]);
    assert.equal((await db.collection('records').countDocuments({ kind: 'pass' })), 4);
  });

  test('a double run on the seeded copy gives the identical result, and the second run writes nothing', async () => {
    const seeded = await dump(db);
    await fullRun(db);
    const first = await dump(db);
    assert.notDeepEqual(first, seeded, 'the first run migrated something (idempotence of a no-op proves nothing)');
    const again = await fullRun(db);
    assert.deepEqual(await dump(db), first);
    for (const report of again) assert.equal(report.written, 0, `${report.phase} wrote on the second run`);
  });

  test('the dry run writes nothing and counts both, per collection; after a run it counts zero old keys', async () => {
    const before = await dump(db);
    const dry = byName(await run(db, 'dry-run', 'old'));
    assert.deepEqual(await dump(db), before, 'a dry run writes nothing');
    assert.deepEqual(Object.fromEntries(NAMES.map((n) => [n, [dry[n].missingNew, dry[n].holdingOld]])), {
      'dispatch-queue': [1, 1],
      'dispatch-history': [3, 3],
      'request-usage': [1, 2],
      'proxy-tokens': [1, 2],
      records: [3, 5]
    });
    assert.equal(dry.records.oldKind, 3);

    await fullRun(db);
    const after = byName(await run(db, 'dry-run', 'new'));
    for (const n of NAMES) {
      assert.equal(after[n].missingNew, 0, `${n} missing a new key`);
      assert.equal(after[n].holdingOld, 0, `${n} holding an old key`);
    }
    assert.equal(after.records.oldKind, 0);
  });

  test('resume: a run interrupted mid-collection continues to the same result as an uninterrupted one, with no marker', async () => {
    const clean = harness.freshDb();
    await seed(clean);
    await run(clean, 'backfill', 'old');
    const expected = await dump(clean);

    let writes = 0;
    const faulty = {
      collection(name) {
        const c = db.collection(name);
        return new Proxy(c, {
          get(target, prop) {
            if (prop === 'bulkWrite') {
              return async (...args) => {
                if (name === 'dispatch-history' && ++writes === 2) throw new Error('connection lost mid-run');
                return target.bulkWrite(...args);
              };
            }
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
          }
        });
      }
    };
    await assert.rejects(run(faulty, 'backfill', 'old', { batchSize: 1 }), /connection lost mid-run/);
    const half = byName(await run(db, 'dry-run', 'old'));
    assert.ok(half['dispatch-history'].missingNew > 0 && half['dispatch-history'].missingNew < 3, `interrupted part-way: ${half['dispatch-history'].missingNew}`);
    assert.equal(half['dispatch-queue'].missingNew, 0, 'the collection before it finished');

    const resumed = await run(db, 'backfill', 'old', { batchSize: 1 });
    assert.deepEqual(await dump(db), expected);
    assert.equal(byName(resumed)['dispatch-queue'].written, 0, 'nothing already done is redone');
    const names = (await db.listCollections().toArray()).map((c) => c.name).sort();
    assert.deepEqual(names, (await clean.listCollections().toArray()).map((c) => c.name).sort(), 'no progress collection');
  });

  test('a write that races the read is not lost: the compare-and-set misses and the next pass copies the new value', async () => {
    let raced = false;
    const racing = {
      collection(name) {
        const c = db.collection(name);
        return new Proxy(c, {
          get(target, prop) {
            if (prop === 'bulkWrite' && name === 'dispatch-history') {
              return async (...args) => {
                if (!raced) { raced = true; await target.updateOne({ _id: 'row-old' }, { $inc: { lineageBasis: 1 } }); }
                return target.bulkWrite(...args);
              };
            }
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
          }
        });
      }
    };
    const report = byName(await run(racing, 'backfill', 'old'));
    assert.ok(report['dispatch-history'].conflicts >= 1, 'the raced row missed its compare-and-set');
    assert.equal(report['dispatch-history'].missingNewAfter, 0);
    assert.equal((await doc(db, 'dispatch-history', { _id: 'row-old' })).stepBasis, 6, 'the raced increment is kept');
  });

  test('after the flip the new key is the stored one: backfill fills only what is missing, unset keeps the new value', async () => {
    await run(db, 'backfill', 'old');
    // After the flip the app writes only the new names, so the old copy goes stale.
    await db.collection('dispatch-history').updateOne({ _id: 'row-both' }, { $set: { stepBasis: 12 } });
    await run(db, 'backfill', 'new');
    assert.equal((await doc(db, 'dispatch-history', { _id: 'row-both' })).stepBasis, 12, 'a stale old copy never overwrites');
    await run(db, 'indexes', 'new');
    await run(db, 'unset', 'new');
    const d = await doc(db, 'dispatch-history', { _id: 'row-both' });
    assert.equal(d.stepBasis, 12);
    assert.ok(!('lineageBasis' in d));
  });

  test('unset copies an old key it finds with no new copy before removing it', async () => {
    // Indexes are built over the backfilled copy, then the row is put back to old-only: the case unset must not lose.
    await run(db, 'backfill', 'old');
    await run(db, 'indexes', 'old');
    await db.collection('dispatch-history').updateOne({ _id: 'row-old' }, { $unset: { stepId: '', stepBasis: '', 'feedback.1.stepId': '' } });
    await run(db, 'unset', 'new');
    const d = await doc(db, 'dispatch-history', { _id: 'row-old' });
    assert.equal(d.stepId, 'step-A');
    assert.equal(d.stepBasis, 5);
    assert.ok(!('rootItemId' in d));
    assert.deepEqual(d.feedback, [{ message: 'a' }, { message: 'b', stepId: 'step-A' }, { message: '[done] c' }]);
  });

  test('kind and unset refuse while the old key is still the stored one; backfill and the dry run run in either', async () => {
    for (const phase of ['kind', 'unset']) {
      assert.match(phaseRefusal(phase, 'old') ?? '', /STORED_KEYS/);
      await assert.rejects(run(db, phase, 'old'), /STORED_KEYS/);
    }
    for (const phase of ['dry-run', 'backfill', 'indexes']) for (const a of ['old', 'new']) assert.equal(phaseRefusal(phase, a), null);
    assert.match(phaseRefusal('nonsense', 'old') ?? '', /unknown phase/);
  });
});

describe('LIN-4626: the indexes (step b, and the drops in step e)', () => {
  const harness = createMangoTmpdir('lin-4626-indexes-');
  let db;
  before(() => harness.connect());
  after(() => harness.close());
  beforeEach(async () => {
    db = harness.freshDb();
    await seed(db);
    // The indexes lib/db-indexes.js builds at boot today, on the old keys.
    for (const spec of OLD_INDEXES) await db.collection(spec.collection).createIndex(spec.key, spec.options);
  });

  test('the eight new indexes and the eight old ones; the unique request-usage key is dropped first', () => {
    assert.equal(NEW_INDEXES.length, 8);
    assert.equal(OLD_INDEXES.length, 8);
    assert.equal(indexLabel(OLD_INDEXES[0]), 'request-usage {urlKey:1,rootItemId:1,requestId:1} unique');
    assert.deepEqual(NEW_INDEXES.filter((i) => i.options.unique).map(indexLabel), ['request-usage {urlKey:1,stepId:1,requestId:1} unique']);
  });

  test('indexes refuses while anything is missing a new key', async () => {
    await assert.rejects(run(db, 'indexes', 'old'), /run "backfill" first.*dispatch-history 2/);
    assert.ok((await indexState(db)).new.every((i) => !i.present), 'nothing built');
  });

  test('a new key present but different from the old one does not block the build; an absent one does', async () => {
    // Production, 1 Dec: live rows post while R1 runs, and R1 bumps lineageFeedbackCount on the old key alone, so a
    // both-names row that is posting lags (lineageFeedbackCount 15, stepFeedbackCount 13). That is no null in an index.
    await run(db, 'backfill', 'old');
    await db.collection('dispatch-history').updateOne({ _id: 'row-old' }, { $inc: { lineageFeedbackCount: 2 } });
    const dry = byName(await run(db, 'dry-run', 'old'));
    assert.equal(dry['dispatch-history'].missingNew, 1, 'the lagging row still counts as missing (backfill would rewrite it)');
    assert.equal(dry['dispatch-history'].absentNew, 0);
    const built = await run(db, 'indexes', 'old');
    assert.equal(built.indexes.built.length, 8);
    await db.collection('request-usage').updateOne({ itemId: 'row-old' }, { $unset: { stepId: '' } });
    await assert.rejects(run(db, 'indexes', 'old'), /no document lacks a new key.*request-usage 1/);
  });

  test('after backfill, indexes builds every new index; a second run is a no-op', async () => {
    await run(db, 'backfill', 'old');
    const first = await run(db, 'indexes', 'old');
    assert.deepEqual(first.indexes.built, NEW_INDEXES.map(indexLabel));
    assert.ok(first.indexes.state.new.every((i) => i.present));
    assert.ok(first.indexes.state.old.every((i) => i.present), 'the old indexes stay until unset');
    const again = await run(db, 'indexes', 'old');
    assert.deepEqual(again.indexes.built, []);
    assert.equal(again.written, 0);
  });

  test('the new unique index enforces one record per request per step', async () => {
    await run(db, 'backfill', 'old');
    await run(db, 'indexes', 'old');
    const usage = db.collection('request-usage');
    await assert.rejects(usage.insertOne({ urlKey: URL_KEY, stepId: 'step-A', requestId: 'r1', itemId: 'row-x' }), /duplicate|unique|E11000/i);
    await usage.insertOne({ urlKey: URL_KEY, stepId: 'step-B', requestId: 'r1', itemId: 'row-y', rootItemId: 'step-B' });
  });

  test('unset refuses while a new index is missing, and drops nothing', async () => {
    await run(db, 'backfill', 'old');
    await assert.rejects(run(db, 'unset', 'new'), /run "indexes" first/);
    assert.ok((await indexState(db)).old.every((i) => i.present));
  });

  test('unset drops the old indexes, unique request-usage first, before it removes any key; a second run drops nothing', async () => {
    await run(db, 'backfill', 'old');
    await run(db, 'indexes', 'old');
    await run(db, 'kind', 'new');
    const events = [];
    const watched = {
      collection(name) {
        const c = db.collection(name);
        return new Proxy(c, {
          get(target, prop) {
            if (prop === 'dropIndex') return async (n) => { events.push(`drop ${name} ${n}`); return target.dropIndex(n); };
            if (prop === 'bulkWrite') return async (...a) => { events.push(`write ${name}`); return target.bulkWrite(...a); };
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
          }
        });
      }
    };
    const report = await run(watched, 'unset', 'new');
    assert.deepEqual(report.indexes.dropped, OLD_INDEXES.map(indexLabel));
    assert.match(events[0], /^drop request-usage .*rootItemId.*requestId/);
    const firstWrite = events.findIndex((e) => e.startsWith('write'));
    assert.ok(firstWrite > events.filter((e) => e.startsWith('drop')).length - 1, events.join('\n'));
    assert.ok(report.indexes.state.old.every((i) => !i.present));
    assert.ok(report.indexes.state.new.every((i) => i.present));
    const again = await run(db, 'unset', 'new');
    assert.deepEqual(again.indexes.dropped, []);
    assert.equal(again.written, 0);
  });

  test('the dry run reports which new and old indexes exist', async () => {
    const before = await run(db, 'dry-run', 'old');
    assert.ok(before.indexes.state.old.every((i) => i.present) && before.indexes.state.new.every((i) => !i.present));
    await fullRun(db);
    const after = await run(db, 'dry-run', 'new');
    assert.ok(after.indexes.state.old.every((i) => !i.present) && after.indexes.state.new.every((i) => i.present));
  });
});

describe('LIN-4626: the renamed collections stay in the three inventories (docs/areas/records.md)', () => {
  // The migration renames fields inside these collections; it adds, drops and renames no collection, and keeps no
  // progress collection of its own. Each stays in the account-erasure INVENTORY, the urlkey census's COLLECTION_CLASSES
  // (tests/unit/urlkey-holders.test.js, not exported, so read as text) and the dry run's URLKEY_SOURCES.
  const classes = readFileSync(new URL('./urlkey-holders.test.js', import.meta.url), 'utf8');
  for (const { collection } of RENAMED_COLLECTIONS) {
    test(`${collection} is in all three`, () => {
      assert.ok(INVENTORY.some((e) => e.collection === collection), `${collection} in INVENTORY (lib/account-erasure.js)`);
      assert.match(classes, new RegExp(`'${collection}': '[A-Z]'`), `${collection} in COLLECTION_CLASSES`);
      assert.ok(URLKEY_SOURCES.some((src) => src.collection === collection), `${collection} in URLKEY_SOURCES (scripts/dry-run-urlkey-duplicates.mjs)`);
    });
  }
});

describe('LIN-4626: the operator script', () => {
  test('parses a phase and a batch size, dry run by default, and refuses anything else', async () => {
    const { parseArgs } = await import('../../scripts/migrate-stored-keys-lin4626.mjs');
    assert.deepEqual(parseArgs([]), { phase: 'dry-run', batchSize: 500 });
    assert.deepEqual(parseArgs(['--phase=backfill', '--batch=50']), { phase: 'backfill', batchSize: 50 });
    assert.match(parseArgs(['--phase=drop']).error, /unknown phase/);
    assert.match(parseArgs(['--batch=0']).error, /positive integer/);
    assert.match(parseArgs(['--execute']).error, /unknown argument/);
  });

  test('the report names both counts per collection and says when a phase left work', async () => {
    const { formatReport } = await import('../../scripts/migrate-stored-keys-lin4626.mjs');
    const c = (collection, after) => ({ collection, missingNew: 2, holdingOld: 3, oldKind: 1, written: 2, conflicts: 0, missingNewAfter: after, holdingOldAfter: 3, oldKindAfter: 1 });
    const dry = formatReport({ phase: 'dry-run', authority: 'old', collections: [c('dispatch-history', 2), c('records', 2)] });
    assert.match(dry, /dispatch-history +missing a new key 2  holding an old key 3/);
    assert.match(dry, /records +missing a new key 2  holding an old key 3  old kind 1/);
    assert.match(dry, /nothing was written/);
    assert.match(formatReport({ phase: 'backfill', authority: 'old', collections: [c('dispatch-history', 0)] }), /Finished: nothing left for backfill/);
    assert.match(formatReport({ phase: 'backfill', authority: 'old', collections: [c('dispatch-history', 1)] }), /NOT FINISHED: dispatch-history 1 left/);
  });
});
