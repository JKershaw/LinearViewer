/**
 * LIN-4758 (plan-91797cfe item 1): a workspace's first binder is recorded as
 * its owner in ONE write, so no failure between an insert and a later owner
 * mark can leave a workspace owner-less (the crash gap).
 *
 * Two kinds of test live here:
 *   - Characterisation: what `bindAccountToWorkspace` did before LIN-4758 and
 *     still does (the write's key, the clear of a removal mark, a write
 *     failure throwing at the caller, a member's bind, a re-bind, a
 *     concurrent first bind settling on one owner). They passed before the
 *     change and must still pass.
 *   - Witnesses that failed before LIN-4758: a crash right after the first
 *     write, a failing first-edge lookup, and a first-bind race under the same
 *     one-write-per-binder budget.
 *
 * Against a real MangoDB tmpdir with the collection's production indexes
 * (lib/db-indexes.js), as tests/unit/account-workspace-store.test.js does: the
 * `account_workspaces_one_owner` index is what decides a race.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MangoClient } from '@jkershaw/mangodb';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { INDEX_SPECS } from '../../lib/db-indexes.js';

const WRITES = new Set(['findOneAndUpdate', 'updateOne', 'updateMany', 'insertOne', 'insertMany', 'replaceOne']);

describe('LIN-4758: the first bind records the owner in one write', () => {
  let dbDir;
  let client;
  let counter = 0;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin-4758-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });

  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  async function indexedCollection() {
    const collection = client.db(`lin4758_${counter++}`).collection('account-workspaces');
    for (const spec of INDEX_SPECS.filter(s => s.collection === 'account-workspaces')) {
      await collection.createIndex(spec.keySpec, spec.options);
    }
    return collection;
  }

  // The "is this the workspace's first edge?" lookup is a read keyed on the
  // workspace alone (no accountId): that is how both the old post-insert
  // lookup and the new pre-insert one read.
  const isWorkspaceLookup = (filter) => filter && 'workspaceId' in filter && !('accountId' in filter) && !('role' in filter);

  /**
   * Wraps the real collection.
   * - `writeBudget`: writes that land after this many have landed throw, as a
   *   process dying there would leave things. A write that throws (an E11000
   *   loss) has not landed and does not count.
   * - `failLookup`: the first-edge lookup throws.
   * - `lookupBarrier`: the first N first-edge lookups wait for each other, so
   *   concurrent binders all read before any of them goes on.
   * - `calls`: every method call, with its arguments.
   */
  function instrument(target, { writeBudget = Infinity, failLookup = false, lookupBarrier = 0 } = {}) {
    const calls = [];
    let landed = 0;
    let waiting = [];
    let barrierLeft = lookupBarrier;
    const collection = new Proxy(target, {
      get(t, prop) {
        const value = t[prop];
        if (typeof value !== 'function') return value;
        if (WRITES.has(prop)) {
          return async (...args) => {
            calls.push({ method: prop, args });
            if (landed >= writeBudget) throw new Error(`simulated crash before ${prop}`);
            const result = await value.apply(t, args);
            landed += 1;
            return result;
          };
        }
        if (prop === 'findOne') {
          return async (...args) => {
            calls.push({ method: prop, args });
            if (isWorkspaceLookup(args[0])) {
              if (failLookup) throw Object.assign(new Error('simulated first-edge lookup failure'), { code: 91 });
              if (barrierLeft > 0) {
                barrierLeft -= 1;
                await new Promise(resolve => {
                  waiting.push(resolve);
                  if (barrierLeft === 0) { waiting.forEach(r => r()); waiting = []; }
                });
              }
            }
            return value.apply(t, args);
          };
        }
        return value.bind(t);
      }
    });
    return { collection, calls };
  }

  const quietLogger = () => {
    const logged = [];
    return { logged, logger: { error: (...a) => logged.push(a.join(' ')), warn: (...a) => logged.push(a.join(' ')), info() {}, log() {} } };
  };

  // --- Characterisation: behaviours kept from before LIN-4758 ---

  describe('characterisation (passes before and after)', () => {
    test('the edge write is an upsert keyed on {accountId, workspaceId} that clears removedAt and returns the edge after the write', async () => {
      const real = await indexedCollection();
      const { collection, calls } = instrument(real);
      const store = new AccountWorkspaceStore({ collection });
      const accountId = randomUUID();
      const workspaceId = randomUUID();

      const edge = await store.bindAccountToWorkspace(accountId, workspaceId);

      const upsert = calls.find(c => c.method === 'findOneAndUpdate');
      assert.ok(upsert, 'the edge is written by findOneAndUpdate');
      const [filter, update, options] = upsert.args;
      assert.deepStrictEqual(filter, { accountId, workspaceId });
      assert.deepStrictEqual(update.$unset, { removedAt: '' });
      for (const key of ['_id', 'accountId', 'workspaceId', 'createdAt']) {
        assert.ok(key in update.$setOnInsert, `$setOnInsert carries ${key}`);
      }
      assert.strictEqual(options.upsert, true);
      assert.strictEqual(options.returnDocument, 'after');
      assert.deepStrictEqual(await real.findOne({ accountId, workspaceId }), edge, 'the returned edge is the stored edge');
    });

    test('a failing edge write throws at the caller (all four callers rely on a bind that can throw)', async () => {
      const real = await indexedCollection();
      const { collection } = instrument(real, { writeBudget: 0 });
      const store = new AccountWorkspaceStore({ collection, ...quietLogger() });
      const workspaceId = randomUUID();

      await assert.rejects(() => store.bindAccountToWorkspace(randomUUID(), workspaceId), /simulated crash/);
      assert.strictEqual(await real.countDocuments({ workspaceId }), 0);
    });

    test('a member\'s bind on an owned workspace is a plain edge, and the owner edge is untouched', async () => {
      const collection = await indexedCollection();
      const store = new AccountWorkspaceStore({ collection });
      const workspaceId = randomUUID();
      const owner = await store.bindAccountToWorkspace(randomUUID(), workspaceId);
      const ownerBefore = await collection.findOne({ _id: owner._id });

      const member = await store.bindAccountToWorkspace(randomUUID(), workspaceId);

      assert.ok(!('role' in member), 'returned member edge is plain');
      assert.deepStrictEqual(Object.keys(member).sort(), ['_id', 'accountId', 'createdAt', 'workspaceId']);
      assert.deepStrictEqual(await collection.findOne({ _id: owner._id }), ownerBefore);
    });

    test('a workspace whose only edge is marked removed has a first edge already: a new binder is a plain member', async () => {
      const collection = await indexedCollection();
      const store = new AccountWorkspaceStore({ collection });
      const workspaceId = randomUUID();
      await collection.insertOne({
        _id: randomUUID(), accountId: randomUUID(), workspaceId,
        createdAt: new Date(Date.now() - 60_000), removedAt: new Date()
      });

      const edge = await store.bindAccountToWorkspace(randomUUID(), workspaceId);

      assert.ok(!('role' in edge));
      assert.strictEqual(await collection.countDocuments({ workspaceId, role: 'owner' }), 0);
    });

    // Plan witness: "A re-bind and a removal-mark clear leave _id, createdAt and role unchanged."
    for (const who of ['owner', 'member']) {
      test(`witness: a ${who}'s re-bind and a removal-mark clear leave _id, createdAt and role unchanged`, async () => {
        const collection = await indexedCollection();
        const store = new AccountWorkspaceStore({ collection });
        const workspaceId = randomUUID();
        const accountId = randomUUID();
        if (who === 'member') await store.bindAccountToWorkspace(randomUUID(), workspaceId);
        const first = await store.bindAccountToWorkspace(accountId, workspaceId);
        const pick = (e) => ({ _id: e._id, createdAt: e.createdAt?.getTime(), role: e.role });
        assert.strictEqual(first.role, who === 'owner' ? 'owner' : undefined, 'setup');

        const rebound = await store.bindAccountToWorkspace(accountId, workspaceId);
        assert.deepStrictEqual(pick(rebound), pick(first), 're-bind: returned edge');
        assert.deepStrictEqual(pick(await collection.findOne({ accountId, workspaceId })), pick(first), 're-bind: stored edge');

        await collection.updateOne({ accountId, workspaceId }, { $set: { removedAt: new Date() } });
        const cleared = await store.bindAccountToWorkspace(accountId, workspaceId);
        const stored = await collection.findOne({ accountId, workspaceId });
        assert.ok(!('removedAt' in cleared) && !('removedAt' in stored), 'the removal mark is cleared');
        assert.deepStrictEqual(pick(cleared), pick(first), 'clear: returned edge');
        assert.deepStrictEqual(pick(stored), pick(first), 'clear: stored edge');
        assert.strictEqual(await collection.countDocuments({ accountId, workspaceId }), 1);
      });
    }

    test('witness: concurrent first binds of one workspace all succeed, and exactly one is the owner', async () => {
      const collection = await indexedCollection();
      const { logger } = quietLogger();
      const store = new AccountWorkspaceStore({ collection, logger });
      const workspaceId = randomUUID();
      const accounts = Array.from({ length: 5 }, () => randomUUID());

      const edges = await Promise.all(accounts.map(a => store.bindAccountToWorkspace(a, workspaceId)));

      assert.strictEqual(edges.filter(e => e.role === 'owner').length, 1, 'one returned owner');
      assert.strictEqual(await collection.countDocuments({ workspaceId }), 5);
      assert.strictEqual(await collection.countDocuments({ workspaceId, role: 'owner' }), 1, 'one stored owner');
      for (const e of edges) {
        const stored = await collection.findOne({ _id: e._id });
        assert.strictEqual(stored.role, e.role, 'each returned edge says what is stored');
      }
    });

    test('concurrent binds of the same account and workspace (LIN-1337) all succeed with one edge, the owner', async () => {
      const collection = await indexedCollection();
      const store = new AccountWorkspaceStore({ collection, ...quietLogger() });
      const workspaceId = randomUUID();
      const accountId = randomUUID();

      const edges = await Promise.all([1, 2, 3].map(() => store.bindAccountToWorkspace(accountId, workspaceId)));

      assert.strictEqual(await collection.countDocuments({ accountId, workspaceId }), 1);
      const stored = await collection.findOne({ accountId, workspaceId });
      assert.strictEqual(stored.role, 'owner');
      assert.ok(edges.every(e => e._id === stored._id), 'every bind returns the one edge');
    });
  });

  // --- The first-edge rule, read one at a time and in a batch (beat 2) ---

  test('listWorkspacesWithNoEdge and _isFirstEdge agree, workspace by workspace: no edge, a live edge, a removed-only edge, an owner edge', async () => {
    const collection = await indexedCollection();
    const store = new AccountWorkspaceStore({ collection });
    const none = randomUUID();
    const live = randomUUID();
    const removedOnly = randomUUID();
    const owned = randomUUID();
    await collection.insertOne({ _id: randomUUID(), accountId: randomUUID(), workspaceId: live, createdAt: new Date() });
    await collection.insertOne({ _id: randomUUID(), accountId: randomUUID(), workspaceId: removedOnly, createdAt: new Date(), removedAt: new Date() });
    await store.bindAccountToWorkspace(randomUUID(), owned);
    const all = [none, live, removedOnly, owned];

    const batch = await store.listWorkspacesWithNoEdge([...all, none, null]);

    assert.deepStrictEqual(batch, [none], 'only the edgeless workspace, once; a removed edge counts as an edge');
    for (const id of all) {
      assert.strictEqual(await store._isFirstEdge(id), batch.includes(id), `the two readings agree for ${id === none ? 'none' : id === live ? 'live' : id === removedOnly ? 'removedOnly' : 'owned'}`);
    }
    assert.deepStrictEqual(await store.listWorkspacesWithNoEdge([]), []);
  });

  // --- Witnesses that failed before LIN-4758 ---

  describe('witnesses (fail before LIN-4758)', () => {
    test('a first bind gets its owner edge in one write: a crash right after that write still leaves an owner', async () => {
      const real = await indexedCollection();
      const { collection } = instrument(real, { writeBudget: 1 });
      const store = new AccountWorkspaceStore({ collection, ...quietLogger() });
      const accountId = randomUUID();
      const workspaceId = randomUUID();

      let edge = null;
      try { edge = await store.bindAccountToWorkspace(accountId, workspaceId); } catch { /* a crash is allowed to surface */ }

      const stored = await real.findOne({ accountId, workspaceId });
      assert.ok(stored, 'the edge landed');
      assert.strictEqual(stored.role, 'owner', 'the one write that landed already carries role:\'owner\'');
      if (edge) assert.strictEqual(edge.role, 'owner', 'the returned edge says so too');
    });

    test('a failing first-edge lookup throws, and leaves no edge at all', async () => {
      const real = await indexedCollection();
      const { collection } = instrument(real, { failLookup: true });
      const { logger } = quietLogger();
      const store = new AccountWorkspaceStore({ collection, logger });
      const workspaceId = randomUUID();

      await assert.rejects(() => store.bindAccountToWorkspace(randomUUID(), workspaceId), /first-edge lookup failure/);
      assert.strictEqual(await real.countDocuments({ workspaceId }), 0, 'no owner-less edge is left behind');
    });

    test('two accounts race a first bind: exactly one ends owner, the other a plain member, both succeed, one write landing per binder', async () => {
      const real = await indexedCollection();
      // Both binders read the workspace before either goes on, and only two
      // writes may land in all (one per binder): a second write by a binder,
      // such as a later owner mark, is a crash.
      const { collection } = instrument(real, { writeBudget: 2, lookupBarrier: 2 });
      const store = new AccountWorkspaceStore({ collection, ...quietLogger() });
      const workspaceId = randomUUID();
      const a = randomUUID();
      const b = randomUUID();

      const [edgeA, edgeB] = await Promise.all([
        store.bindAccountToWorkspace(a, workspaceId),
        store.bindAccountToWorkspace(b, workspaceId)
      ]);

      const roles = [edgeA.role, edgeB.role].sort();
      assert.deepStrictEqual(roles, ['owner', undefined], 'one returned owner, one plain member');
      const stored = await real.find({ workspaceId }).toArray();
      assert.strictEqual(stored.length, 2, 'both binders hold an edge');
      assert.strictEqual(stored.filter(e => e.role === 'owner').length, 1, 'exactly one stored owner');
      for (const e of [edgeA, edgeB]) {
        assert.strictEqual(stored.find(s => s._id === e._id)?.role, e.role, 'each returned edge says what is stored');
      }
    });
  });
});
