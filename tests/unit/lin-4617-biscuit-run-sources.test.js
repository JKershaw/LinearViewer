// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4617 (decision-4a2b325a, verdict-bb458180 item 3): a Ship's Biscuit run source is `run:<runId>`, kind `run`,
 * `snapshot.runId` (it was `session:<runId>`, kind `session`, `snapshot.sessionId`), and the editions stored before the
 * rename are migrated by `migrateRunSourceIds` (scripts/migrate-biscuit-sources-lin4617.mjs). The store has no
 * read-time alias, so the read-after-migration test fails with the migration removed.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { ShipBiscuitHistoryStore, migrateRunSourceIds, migrateRunSourceRef, editionHoldsOldRunSource } from '../../lib/ship-biscuit-history-store.js';
import { buildEditionModel, RUN_SOURCE_KIND } from '../../lib/ship-biscuit.js';
import { parseArgs, formatReport } from '../../scripts/migrate-biscuit-sources-lin4617.mjs';

const URL_KEY = 'acme';
const NOW = Date.parse('2026-12-01T12:00:00.000Z');

/** An edition as the pre-rename code stored it: one run source, one landed source. */
function oldShapeEdition(id) {
  return {
    _id: id,
    urlKey: URL_KEY,
    generatedAt: new Date(NOW),
    model: 'mock', window: 'week', since: '2026-11-24T12:00:00.000Z', workspaceName: 'Acme', isQuiet: false,
    frontPage: { headline: 'h', standfirst: '', lede: 'l' },
    index: [{
      id: 'art-1', section: 'The Wire', headline: 'LIN-1 shipped', dek: 'd', weight: 5,
      sourceRefs: [
        { id: 'session:run-abc', kind: 'session', headline: 'LIN-1 completed cleanly', snapshot: { sessionId: 'run-abc', outcome: 'completed cleanly', beats: [] } },
        { id: 'landed:LIN-1', kind: 'landed', headline: 'LIN-1', snapshot: { title: 'A task' } }
      ]
    }],
    weather: null
  };
}

describe('a run source is named run', () => {
  test('buildEditionModel gives run:<runId>, kind run, snapshot.runId and counts it under runs', () => {
    const ts = new Date(NOW - 86400000).toISOString();
    const m = buildEditionModel({ window: 'week', now: NOW, runs: [{ runId: 'r1', seedIssue: 'LIN-1', dispatchedAt: ts, completedAt: ts, loops: [] }] });
    const src = m.sources.find((s) => s.kind === RUN_SOURCE_KIND);
    assert.equal(RUN_SOURCE_KIND, 'run');
    assert.equal(src.id, 'run:r1');
    assert.equal(src.snapshot.runId, 'r1');
    assert.ok(!('sessionId' in src.snapshot));
    assert.equal(m.counts.runs, 1);
    assert.ok(!('sessions' in m.counts));
  });
});

describe('migrateRunSourceRef', () => {
  test('renames the id, kind and snapshot key, and keeps everything else', () => {
    const out = migrateRunSourceRef({ id: 'session:x', kind: 'session', headline: 'h', snapshot: { sessionId: 'x', outcome: 'o' } });
    assert.deepEqual(out, { id: 'run:x', kind: 'run', headline: 'h', snapshot: { runId: 'x', outcome: 'o' } });
  });
  test('leaves a new-shape run source and other kinds as they are', () => {
    const run = { id: 'run:x', kind: 'run', headline: 'h', snapshot: { runId: 'x' } };
    const landed = { id: 'landed:LIN-1', kind: 'landed', headline: 'h', snapshot: {} };
    const status = { id: 'status:1', kind: 'status', headline: 'h', snapshot: { summary: 's' } };
    assert.equal(migrateRunSourceRef(run), run);
    assert.equal(migrateRunSourceRef(landed), landed);
    assert.equal(migrateRunSourceRef(status), status);
  });
  test('a truncated snapshot keeps its marker', () => {
    assert.deepEqual(migrateRunSourceRef({ id: 'session:x', kind: 'session', headline: '', snapshot: { truncated: true } }),
      { id: 'run:x', kind: 'run', headline: '', snapshot: { truncated: true } });
  });
});

describe('migrateRunSourceIds over a stored edition (MangoDB)', () => {
  let dbDir;
  let client;
  let collection;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin-4617-biscuit-'));
    client = new MangoClient(dbDir);
    await client.connect();
    collection = client.db('linear-viewer').collection('ship-biscuit-editions');
    await collection.insertOne(oldShapeEdition('ed-old'));
  });
  after(async () => {
    if (client?.close) await client.close();
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('a dry run counts the old edition and writes nothing', async () => {
    const report = await migrateRunSourceIds(collection, { dryRun: true });
    assert.deepEqual(report, { editions: 1, holdingOld: 1, written: 0, holdingOldAfter: 1 });
    assert.ok(editionHoldsOldRunSource(await collection.findOne({ _id: 'ed-old' })));
  });

  test('after the migration the store reads the old edition with the new names', async () => {
    const report = await migrateRunSourceIds(collection);
    assert.deepEqual(report, { editions: 1, holdingOld: 1, written: 1, holdingOldAfter: 0 });
    const store = new ShipBiscuitHistoryStore({ collection });
    const edition = await store.get(URL_KEY, 'ed-old');
    const [runRef, landedRef] = edition.index[0].sourceRefs;
    assert.equal(runRef.id, 'run:run-abc');
    assert.equal(runRef.kind, 'run');
    assert.deepEqual(runRef.snapshot, { runId: 'run-abc', outcome: 'completed cleanly', beats: [] });
    assert.deepEqual(landedRef, { id: 'landed:LIN-1', kind: 'landed', headline: 'LIN-1', snapshot: { title: 'A task' } });
  });

  test('a second run finds nothing and writes nothing (idempotent)', async () => {
    const report = await migrateRunSourceIds(collection);
    assert.deepEqual(report, { editions: 1, holdingOld: 0, written: 0, holdingOldAfter: 0 });
  });
});

describe('the operator script', () => {
  test('dry run is the default; --write writes; anything else is refused', () => {
    assert.deepEqual(parseArgs([]), { write: false });
    assert.deepEqual(parseArgs(['--write']), { write: true });
    assert.match(parseArgs(['--phase=x']).error, /unknown argument/);
  });
  test('the report says what is left', () => {
    assert.match(formatReport({ editions: 3, holdingOld: 2, written: 0, holdingOldAfter: 2 }, { write: false }), /DRY RUN[\s\S]*2 holding an old run source/);
    assert.match(formatReport({ editions: 3, holdingOld: 2, written: 2, holdingOldAfter: 0 }, { write: true }), /2 -> 0[\s\S]*Finished/);
    assert.match(formatReport({ editions: 3, holdingOld: 2, written: 1, holdingOldAfter: 1 }, { write: true }), /NOT FINISHED: 1 left/);
  });
});
