// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3365: the lineage-close backfill. Real MangoDB tmpdir. Dry run writes
 * nothing; execute equals the dry run's set; a second run is a no-op; the 30-day
 * horizon excludes (and counts) older rows; a workspace read failure stamps
 * nothing for it.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { runLineageBackfill } from '../../scripts/lineage-close-backfill-lin3365.js';

const NOW = Date.UTC(2026, 9, 1);
const ago = (days, min = 0) => new Date(NOW - days * 86400000 + min * 60000);

describe('lineage-close backfill (LIN-3365)', () => {
  let dbDir, client, store, history, counter = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lineage-backfill-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    const db = client.db(`bf_${counter++}`);
    history = db.collection('dispatch-history');
    store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
    store._notifyWriteForDoc = () => {};
  });

  const seed = (id, o = {}) => history.insertOne({
    _id: id, urlKey: 'acme', issueIdentifier: 'LIN-1', stepId: 'P', kind: 'implementation', status: 'taken',
    dispatchedAt: ago(2, 1), resolvedAt: ago(2, 2), followUpTo: 'P', feedback: [], bookkeeping: null, ...o
  });
  const stampOf = async (id) => (await history.findOne({ _id: id })).bookkeeping ?? null;

  async function fixture() {
    await seed('P', { followUpTo: null, dispatchedAt: ago(2), resolvedAt: ago(2), feedback: [{ message: '[done] ok', timestamp: ago(2, 30), stepId: 'P' }] });
    await seed('beat'); // in-flight beat of the ended lineage
    await seed('queued-busy', { resolvedAt: ago(2, 45) }); // taken after the terminal
    await seed('old', { dispatchedAt: ago(40), resolvedAt: ago(40) }); // outside the horizon, same lineage
    await seed('noroot', { stepId: undefined });
    await seed('open-lineage', { stepId: 'Z', followUpTo: null });
  }
  const run = (o = {}) => runLineageBackfill({ dispatchStore: store, urlKeys: ['acme'], now: NOW, ...o });

  test('dry run writes nothing and reports the set, the holds and the horizon count', async () => {
    await fixture();
    const r = await run();
    assert.equal(r.execute, false);
    assert.equal(await stampOf('beat'), null);
    assert.match(r.report, /DRY RUN/);
    assert.match(r.report, /Would stamp: 1\b/);
    assert.match(r.report, /taken-after-event\s+1\b/);
    assert.match(r.report, /older rows in touched lineages\s+1\b/);
    assert.match(r.report, /no-stepId\s+1\b/);
    assert.match(r.report, /HEAD:/);
  });

  test('execute stamps exactly the dry run set, leaves the held/old rows open, and a second run is a no-op', async () => {
    await fixture();
    const dry = await run();
    const wouldStamp = dry.perWorkspace[0].writable.map(c => c.id).sort();
    const ex = await run({ execute: true, by: 'tester' });
    assert.deepEqual(ex.stamped.filter(s => s.ok).map(s => s.id).sort(), wouldStamp);
    assert.deepEqual(wouldStamp, ['beat']);
    assert.equal((await stampOf('beat')).reason, 'lineage-terminal');
    assert.equal((await stampOf('beat')).by, 'tester');
    for (const id of ['queued-busy', 'old', 'noroot', 'open-lineage', 'P']) assert.equal(await stampOf(id), null, `${id} open`);
    assert.equal(ex.remaining, 0);
    assert.match(ex.report, /Idempotence check: 0 remaining/);
    const again = await run({ execute: true });
    assert.equal(again.stamped.length, 0);
    assert.equal((await stampOf('beat')).by, 'tester', 'first stamp kept');
  });

  test('a per-workspace read failure stamps nothing for that workspace', async () => {
    await fixture();
    const real = store.historyCollection.find.bind(store.historyCollection);
    store.historyCollection.find = () => { throw new Error('read boom'); };
    try {
      const r = await run({ execute: true });
      assert.equal(r.perWorkspace[0].readFailed, true);
      assert.match(r.report, /1 FAILED: acme/);
    } finally { store.historyCollection.find = real; }
    assert.equal(await stampOf('beat'), null);
  });

  test('execute groups writes by the row\'s CURRENT root, not the event root (N1)', async () => {
    // X: tagged A, then an untagged [done]. m: follow-up of X, joined A when taken, moved to B later.
    await seed('X', { stepId: 'A', followUpTo: null, dispatchedAt: ago(2), resolvedAt: ago(2), feedback: [
      { message: '[working] hi', timestamp: ago(2, 1), stepId: 'A' },
      { message: '[done] ok', timestamp: ago(2, 5) }
    ] });
    await seed('m', { stepId: 'B', followUpTo: 'X', dispatchedAt: ago(2, 2), resolvedAt: ago(2, 3), feedback: [
      { message: '[working] a', timestamp: ago(2, 3), stepId: 'A' },
      { message: '[working] b', timestamp: ago(2, 8), stepId: 'B' }
    ] });
    const dry = await run();
    const wouldStamp = dry.perWorkspace[0].writable.map(c => c.id).sort();
    assert.deepEqual(wouldStamp, ['m']);
    const ex = await run({ execute: true, by: 'tester' });
    assert.deepEqual(ex.stamped.filter(s => s.ok).map(s => s.id).sort(), wouldStamp);
    assert.equal((await stampOf('m')).reason, 'lineage-terminal');
    assert.equal(ex.remaining, 0);
    assert.match(ex.report, /Idempotence check: 0 remaining/);
  });
});

// ─── LIN-4670: the backfill closes rows a fresh root run's take overtook (superseded) ────────────────────────────

describe('lineage-close backfill: superseded (LIN-4670)', async () => {
  const S = await import('../fixtures/lin-4670-takeover-scenario.js');
  const KEY = 'lin-4670-backfill';
  let dbDir, client, store, history, counter = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lineage-backfill-4670-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    const db = client.db(`bf4670_${counter++}`);
    history = db.collection('dispatch-history');
    store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
    store._notifyWriteForDoc = () => {};
  });
  const stampOf = async (id) => (await history.findOne({ _id: id }))?.bookkeeping ?? null;
  // The fresh kickoff on the ticket, taken an hour ago: before the take-time closer existed, it closed nothing.
  const freshDoc = () => S.supervisorDoc('fresh', { urlKey: KEY, dispatched: S.ago(61), feedback: [S.progress('fresh', 30, 'working on the ticket')] });
  const run = (o = {}) => runLineageBackfill({ dispatchStore: store, urlKeys: [KEY], now: Date.now(), ...o });

  /** Insert docs as stored under an OLDER rule: never derived (no step fields) or derived under rule version 1. */
  async function seedStale(docs) {
    for (const [i, d] of docs.entries()) {
      const stale = i % 2 === 0 ? { stepState: 'working', stepStatus: null, stepRuleVersion: 1, stepStatusBasis: 0, stepBasis: 0 } : {};
      await history.insertOne({ ...structuredClone(d), ...stale });
    }
  }

  test('rows stored under an older rule are not found by the live closer\'s stored-state read, and the backfill reaches them: dry run, execute, no-op', async () => {
    await seedStale([...S.lin4647Docs({ urlKey: KEY }), freshDoc()]);
    // The live closer's read (stored stepState 'waiting') does not see these rows: this is the gap the backfill closes.
    const live = await store.closeSupersededSteps({ ...freshDoc(), _id: 'fresh-again' }, new Date());
    assert.deepEqual(live, [], 'the stored-state query finds no waiting step among stale rows');

    const dry = await run();
    assert.equal(dry.execute, false);
    assert.deepEqual(dry.perWorkspace[0].writable.map(c => [c.id, c.reason]).sort(), [['old-sup', 'superseded'], ['old-wake-2', 'superseded']]);
    assert.match(dry.report, /DRY RUN/);
    assert.match(dry.report, /superseded\s+2\b/);
    for (const id of ['old-sup', 'old-wake-2']) assert.equal(await stampOf(id), null, `${id}: a dry run writes nothing`);

    const ex = await run({ execute: true });
    for (const id of ['old-sup', 'old-wake-2']) {
      assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: stamped`);
      assert.equal((await stampOf(id))?.by, 'lineage-close-backfill-lin3365', `${id}: by the backfill`);
    }
    assert.equal((await stampOf('old-wake-1')).reason, 'handed-on', 'an existing stamp is kept');
    for (const id of ['old-survey', 'old-build', 'fresh']) assert.equal(await stampOf(id), null, `${id}: not stamped`);
    assert.equal(ex.remaining, 0, 'idempotent: nothing remains');
    assert.equal((await history.findOne({ _id: 'old-sup' })).stepState, 'stopped', 'the stamp re-derives the step: it reads stopped');
    const again = await run({ execute: true });
    assert.equal(again.stamped.length, 0, 'a second run stamps nothing');
  });

  test('the backfill keeps the closer\'s guards: an epic supervisor waiting via a wake under the ticket, and a wait on another ticket, stay open', async () => {
    await S.seedHistory(history, [...S.epicDocs({ urlKey: KEY }), ...S.waitingWorkerDocs({ urlKey: KEY }), ...S.lin4647Docs({ urlKey: KEY, issue: 'LIN-9999', prefix: 'other' }), freshDoc()]);
    const dry = await run();
    assert.deepEqual(dry.perWorkspace[0].writable.map(c => c.id).sort(), ['w-worker']);
  });
});
