// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3364: `closeLineageRows` / `closeIssueRows` — bulk, select-then-guarded-
 * write forms of `stampBookkeeping`. Real MangoDB tmpdir (not the mock): the
 * filters use engine `null` semantics and the first `$not`/`$elemMatch`-on-regex
 * over `feedback`, which the mock collection cannot evaluate faithfully.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';

const URL_KEY = 'acme';
const T = (m) => new Date(`2026-08-01T00:${String(m).padStart(2, '0')}:00.000Z`);

describe('bulk close (real MangoDB tmpdir, LIN-3364)', () => {
  let dbDir, client, store, history, notified;
  let counter = 0;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'dispatch-store-close-rows-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    const db = client.db(`close_${counter++}`);
    history = db.collection('dispatch-history');
    store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
    notified = [];
    store._notifyWriteForDoc = (doc) => { notified.push(doc._id); };
  });

  async function seed(id, o = {}) {
    await history.insertOne({
      _id: id, urlKey: URL_KEY, issueIdentifier: 'LIN-1', stepId: 'root-1', kind: 'wake',
      dispatchedAt: T(1), status: 'taken', feedback: [], bookkeeping: null, ...o
    });
  }
  const stamped = async (id) => (await history.findOne({ _id: id })).bookkeeping;

  describe('closeLineageRows', () => {
    test('closes only taken, unstamped, non-terminal rows of the lineage dispatched before the bound', async () => {
      await seed('a');
      await seed('b', { feedback: [{ message: '[pending] waiting', timestamp: T(2) }] });
      await seed('terminal', { feedback: [{ message: '[done] ok', timestamp: T(2) }] });
      await seed('already', { bookkeeping: { at: T(9), by: 'x', reason: 'fossil-pass-lin2633' } });
      await seed('cancelled', { status: 'cancelled' });
      await seed('sibling', { stepId: 'root-2' });
      await seed('newer', { dispatchedAt: T(30) });
      await seed('norootid', { stepId: undefined });

      const r = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), reason: 'handed-on', by: 'acct' });
      assert.equal(r.ok, true);
      assert.deepEqual(r.closedIds.sort(), ['a', 'b']);
      assert.equal((await stamped('a')).reason, 'handed-on');
      assert.equal((await stamped('a')).by, 'acct');
      for (const id of ['terminal', 'cancelled', 'sibling', 'newer', 'norootid']) {
        assert.equal(await stamped(id) ?? null, null, `${id} untouched`);
      }
      assert.equal((await stamped('already')).by, 'x', 'existing stamp untouched');
      assert.deepEqual(notified.sort(), ['a', 'b'], 'each closed row notified once');
    });

    test('takenBefore leaves a row taken at/after the bound open; unset is unchanged (LIN-3365)', async () => {
      await seed('early', { resolvedAt: T(2) });
      await seed('late', { resolvedAt: T(25) });
      await seed('tie', { resolvedAt: T(10) });
      const r = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), takenBefore: T(10), reason: 'lineage-terminal' });
      assert.deepEqual(r.closedIds, ['early']);
      const rest = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), reason: 'lineage-terminal' });
      assert.deepEqual(rest.closedIds.sort(), ['late', 'tie']);
    });

    test('ids closes only the named rows, composes with exceptId, and still re-asserts the other bounds (LIN-3365)', async () => {
      await seed('a');
      await seed('b');
      await seed('c');
      await seed('terminal', { feedback: [{ message: '[done] ok', timestamp: T(2) }] });
      const r = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), ids: ['a', 'b', 'terminal'], exceptId: 'b', reason: 'handed-on' });
      assert.deepEqual(r.closedIds, ['a']);
      assert.equal(await stamped('c') ?? null, null);
      assert.equal(await stamped('terminal') ?? null, null, 'named but terminated: the write filter still refuses it');
      const none = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), ids: [], reason: 'handed-on' });
      assert.deepEqual(none.closedIds, [], 'an empty ids list closes nothing, it does not mean "all"');
    });

    test('exceptId and kinds narrow the set; wrong urlKey never matches', async () => {
      await seed('keep');
      await seed('go');
      await seed('other-kind', { kind: 'implementation' });
      const r = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), exceptId: 'keep', kinds: ['wake'], reason: 'lineage-terminal' });
      assert.deepEqual(r.closedIds, ['go']);
      assert.equal(await stamped('keep') ?? null, null);
      assert.equal(await stamped('other-kind') ?? null, null);
      const wrong = await store.closeLineageRows('other', 'root-1', { beforeDispatchedAt: T(20), reason: 'x' });
      assert.deepEqual(wrong.closedIds, []);
    });

    test('idempotent: a second call closes nothing and keeps the first stamp', async () => {
      await seed('a');
      const first = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), reason: 'handed-on' });
      const at = (await stamped('a')).at.getTime();
      const second = await store.closeLineageRows(URL_KEY, 'root-1', { beforeDispatchedAt: T(20), reason: 'ticket-closed' });
      assert.deepEqual(first.closedIds, ['a']);
      assert.deepEqual(second.closedIds, []);
      assert.equal((await stamped('a')).at.getTime(), at);
      assert.equal((await stamped('a')).reason, 'handed-on');
    });

    test('missing arguments are refused without throwing', async () => {
      assert.deepEqual(await store.closeLineageRows(URL_KEY, null, { beforeDispatchedAt: T(1) }), { ok: false, closedIds: [] });
      assert.deepEqual(await store.closeLineageRows(URL_KEY, 'root-1', {}), { ok: false, closedIds: [] });
    });
  });

  describe('closeIssueRows', () => {
    test('closes only the given ids that are quiet', async () => {
      await seed('q1', { feedback: [{ message: '[pending] x', timestamp: T(2) }] });
      await seed('q2');
      await seed('not-given');
      const r = await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: ['q1', 'q2'], quietSince: T(10), reason: 'ticket-closed' });
      assert.deepEqual(r.closedIds.sort(), ['q1', 'q2']);
      assert.equal(await stamped('not-given') ?? null, null);
      assert.deepEqual(notified.sort(), ['q1', 'q2']);
    });

    test('a row that gained feedback after quietSince (resumed) is NOT closed', async () => {
      await seed('resumed', { feedback: [{ message: '[working] Session resumed.', timestamp: T(15) }] });
      await seed('quiet');
      const r = await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: ['resumed', 'quiet'], quietSince: T(10), reason: 'ticket-closed' });
      assert.deepEqual(r.closedIds, ['quiet']);
      assert.equal(await stamped('resumed') ?? null, null);
    });

    test('a row that resumes between the select and the write is NOT closed (guarded updateMany, review F2)', async () => {
      await seed('resumes');
      await seed('quiet');
      const real = history.updateMany.bind(history);
      history.updateMany = async (...args) => {
        await history.updateOne({ _id: 'resumes' }, { $push: { feedback: { message: '[working] Session resumed.', timestamp: T(15) } } });
        return real(...args);
      };
      const r = await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: ['resumes', 'quiet'], quietSince: T(10), reason: 'ticket-closed' });
      assert.deepEqual(r.closedIds, ['quiet']);
      assert.equal(await stamped('resumes') ?? null, null);
      assert.notEqual(await stamped('quiet'), null);
    });

    test('a fresh [stalled?] heartbeat is not activity: the row closes (LIN-3358)', async () => {
      await seed('stalled', { feedback: [
        { kind: 'heartbeat', message: '[stalled?] no tool activity for 9551m in RESUMING', timestamp: T(15) },
        { kind: 'heartbeat', message: '[stalled?] the opencode runner may have died', timestamp: T(16) }
      ] });
      const r = await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: ['stalled'], quietSince: T(10), reason: 'ticket-closed' });
      assert.deepEqual(r.closedIds, ['stalled']);
      assert.notEqual(await stamped('stalled'), null);
    });

    test('a fresh [working] heartbeat, or any non-heartbeat entry, still refuses (LIN-3358)', async () => {
      await seed('working', { feedback: [{ kind: 'heartbeat', message: '[working] 12 tools', timestamp: T(15) }] });
      await seed('plain-stalled-text', { feedback: [{ message: '[stalled?] typed by a person', timestamp: T(15) }] });
      await seed('stalled-then-working', { feedback: [
        { kind: 'heartbeat', message: '[stalled?] no tool activity', timestamp: T(14) },
        { kind: 'status', message: '[working] Session resumed.', timestamp: T(16) }
      ] });
      const r = await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: ['working', 'plain-stalled-text', 'stalled-then-working'], quietSince: T(10), reason: 'ticket-closed' });
      assert.deepEqual(r.closedIds, []);
    });

    test('a row with its own terminal marker is skipped; wrong issue is not reached', async () => {
      await seed('done', { feedback: [{ message: '[done] ok', timestamp: T(2) }] });
      await seed('other-issue', { issueIdentifier: 'LIN-2' });
      const r = await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: ['done', 'other-issue'], quietSince: T(10), reason: 'ticket-closed' });
      assert.deepEqual(r.closedIds, []);
    });

    test('empty ids / missing quietSince are refused', async () => {
      assert.equal((await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: [], quietSince: T(1), reason: 'r' })).ok, false);
      assert.equal((await store.closeIssueRows(URL_KEY, 'LIN-1', { ids: ['a'], reason: 'r' })).ok, false);
    });
  });
});
