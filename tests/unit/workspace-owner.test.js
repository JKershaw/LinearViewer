// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3131 (LIN-3059 S2b.1) — the workspace-owner seam, and the L2 carry-forward.
 *
 * Two layers:
 *  - `lib/workspace-owner.js`'s `checkWorkspaceOwner` over fakes (boundary cases:
 *    owner / not-owner / no-owner / absent ids / a throwing store) and over the
 *    REAL post-#1601 `AccountWorkspaceStore` (a merged-away owner canonicalises;
 *    a corrupt `mergedInto` chain throws → unavailable).
 *  - the L2 carry-forward from LIN-3129 (comment 1fb65e56): an absent
 *    `workspaceId` must fail closed for BOTH `mintGrantBootstrap` and the
 *    matching exchange. Witnessed through a REAL `ProxyTokenStore` whose seam is
 *    the REAL `checkWorkspaceOwner`, over stores deliberately permissive enough
 *    that, without the seam's own `workspaceId` guard, the absent-id mint and
 *    exchange would both succeed.
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { MangoClient } from '@jkershaw/mangodb';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { INDEX_SPECS } from '../../lib/db-indexes.js';
import { resolveOwnerMintRefusal } from '../../lib/owner-mint-refusals.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { RUNNER_GRANTS } from '../../lib/proxy-scopes.js';
import { checkWorkspaceOwner, createWorkspaceOwnerCheck, isOwnerAnswer, readOwnerSeamStatus, readOwnerStatus } from '../../lib/workspace-owner.js';

// ---------------------------------------------------------------------------
// Fakes for the seam boundary
// ---------------------------------------------------------------------------

/** A store pair permissive to anything: it reports account-A as owner of every
 *  workspace, and canonicalises to itself. If the seam is what fails closed for
 *  an absent id, these fakes cannot be the reason. */
function permissiveDeps() {
  return {
    accountWorkspaceStore: { getWorkspaceOwnerAccountId: async () => 'account-A' },
    accountStore: { resolveCanonicalAccountId: async (id) => id }
  };
}

describe('LIN-3131 — checkWorkspaceOwner seam (fakes)', () => {
  test('owner match returns owner', async () => {
    assert.deepEqual(
      await checkWorkspaceOwner({ workspaceId: 'ws-1', accountId: 'account-A' }, permissiveDeps()),
      { status: 'owner' }
    );
  });

  test('a different canonical account is not-owner', async () => {
    const deps = {
      accountWorkspaceStore: { getWorkspaceOwnerAccountId: async () => 'account-A' },
      accountStore: { resolveCanonicalAccountId: async (id) => id }
    };
    assert.deepEqual(
      await checkWorkspaceOwner({ workspaceId: 'ws-1', accountId: 'account-B' }, deps),
      { status: 'not-owner' }
    );
  });

  test('no owner edge is no-owner', async () => {
    const deps = {
      accountWorkspaceStore: { getWorkspaceOwnerAccountId: async () => null },
      accountStore: { resolveCanonicalAccountId: async (id) => id }
    };
    assert.deepEqual(
      await checkWorkspaceOwner({ workspaceId: 'ws-1', accountId: 'account-A' }, deps),
      { status: 'no-owner' }
    );
  });

  test('L2: an absent workspaceId is no-owner, before any store lookup', async () => {
    let lookedUp = false;
    const deps = {
      accountWorkspaceStore: {
        getWorkspaceOwnerAccountId: async () => { lookedUp = true; return 'account-A'; }
      },
      accountStore: { resolveCanonicalAccountId: async (id) => id }
    };
    for (const workspaceId of [undefined, null, '']) {
      assert.deepEqual(
        await checkWorkspaceOwner({ workspaceId, accountId: 'account-A' }, deps),
        { status: 'no-owner' },
        `workspaceId=${JSON.stringify(workspaceId)} must fail closed`
      );
    }
    assert.equal(lookedUp, false, 'an absent workspaceId must not reach the store as an `undefined` key');
  });

  test('an absent accountId is not-owner', async () => {
    for (const accountId of [undefined, null, '']) {
      assert.deepEqual(
        await checkWorkspaceOwner({ workspaceId: 'ws-1', accountId }, permissiveDeps()),
        { status: 'not-owner' }
      );
    }
  });

  test('a throwing store propagates (the store maps it to unavailable)', async () => {
    const deps = {
      accountWorkspaceStore: { getWorkspaceOwnerAccountId: async () => { throw new Error('store down'); } },
      accountStore: { resolveCanonicalAccountId: async (id) => id }
    };
    await assert.rejects(
      checkWorkspaceOwner({ workspaceId: 'ws-1', accountId: 'account-A' }, deps),
      /store down/
    );
  });

  test('a throwing canonical resolution propagates (unavailable)', async () => {
    const deps = {
      accountWorkspaceStore: { getWorkspaceOwnerAccountId: async () => 'account-A' },
      accountStore: { resolveCanonicalAccountId: async () => { throw new Error('corrupt chain'); } }
    };
    await assert.rejects(
      checkWorkspaceOwner({ workspaceId: 'ws-1', accountId: 'account-A' }, deps),
      /corrupt chain/
    );
  });

  test('createWorkspaceOwnerCheck binds the deps into the seam shape', async () => {
    const seam = createWorkspaceOwnerCheck(permissiveDeps());
    assert.deepEqual(await seam({ workspaceId: 'ws-1', accountId: 'account-A' }), { status: 'owner' });
    // The bound seam still owns the absent-workspaceId guard.
    assert.deepEqual(await seam({ workspaceId: undefined, accountId: 'account-A' }), { status: 'no-owner' });
  });
});

// ---------------------------------------------------------------------------
// The seam over the real post-#1601 AccountWorkspaceStore
// ---------------------------------------------------------------------------

describe('LIN-3131 — checkWorkspaceOwner over the real AccountWorkspaceStore', () => {
  let dbDir;
  let client;
  let counter = 0;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'workspace-owner-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });

  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  async function freshStores() {
    const db = client.db(`wo_${counter++}`);
    const edges = db.collection('account-workspaces');
    for (const spec of INDEX_SPECS.filter(s => s.collection === 'account-workspaces')) {
      await edges.createIndex(spec.keySpec, spec.options);
    }
    return {
      edges,
      accountStore: new AccountStore({ collection: db.collection('accounts') }),
      accountWorkspaceStore: new AccountWorkspaceStore({ collection: edges })
    };
  }

  test('the owner edge is the owner; another member is not-owner', async () => {
    const { accountStore, accountWorkspaceStore } = await freshStores();
    const owner = await accountStore.createAccount();
    const member = await accountStore.createAccount();
    const workspaceId = randomUUID();
    await accountWorkspaceStore.bindAccountToWorkspace(owner._id, workspaceId);
    await accountWorkspaceStore.bindAccountToWorkspace(member._id, workspaceId);

    assert.deepEqual(
      await checkWorkspaceOwner({ workspaceId, accountId: owner._id }, { accountWorkspaceStore, accountStore }),
      { status: 'owner' }
    );
    assert.deepEqual(
      await checkWorkspaceOwner({ workspaceId, accountId: member._id }, { accountWorkspaceStore, accountStore }),
      { status: 'not-owner' }
    );
  });

  test('a workspace with no edges is no-owner', async () => {
    const { accountStore, accountWorkspaceStore } = await freshStores();
    const account = await accountStore.createAccount();
    assert.deepEqual(
      await checkWorkspaceOwner({ workspaceId: randomUUID(), accountId: account._id }, { accountWorkspaceStore, accountStore }),
      { status: 'no-owner' }
    );
  });

  test('a merged-away owner canonicalises: both the merged id and its survivor answer owner', async () => {
    const { accountStore, accountWorkspaceStore } = await freshStores();
    const merged = await accountStore.createAccount();
    const survivor = await accountStore.createAccount();
    const workspaceId = randomUUID();
    await accountWorkspaceStore.bindAccountToWorkspace(merged._id, workspaceId);

    assert.equal((await accountStore.mergeAccounts(survivor._id, merged._id, { accountWorkspaceStore })).ok, true);

    for (const accountId of [merged._id, survivor._id]) {
      assert.deepEqual(
        await checkWorkspaceOwner({ workspaceId, accountId }, { accountWorkspaceStore, accountStore }),
        { status: 'owner' },
        `account ${accountId} must resolve to the canonical owner`
      );
    }
    // A third account that never bound it is still not-owner.
    const outsider = await accountStore.createAccount();
    assert.deepEqual(
      await checkWorkspaceOwner({ workspaceId, accountId: outsider._id }, { accountWorkspaceStore, accountStore }),
      { status: 'not-owner' }
    );
  });

  test('a corrupt mergedInto cycle throws (→ unavailable, fail closed)', async () => {
    const { accountStore, accountWorkspaceStore } = await freshStores();
    const a = await accountStore.createAccount();
    const b = await accountStore.createAccount();
    // `mergeAccounts` refuses to build a cycle, so seed the corruption directly.
    await accountStore.collection.updateOne({ _id: a._id }, { $set: { mergedInto: b._id } });
    await accountStore.collection.updateOne({ _id: b._id }, { $set: { mergedInto: a._id } });

    const workspaceId = randomUUID();
    await accountWorkspaceStore.bindAccountToWorkspace(a._id, workspaceId);

    await assert.rejects(
      checkWorkspaceOwner({ workspaceId, accountId: a._id }, { accountWorkspaceStore, accountStore }),
      /resolveCanonicalAccountId/,
      'a corrupt owner chain must throw so the store fails closed'
    );
  });

  test('a corrupt chain through the wired store maps to OWNER_CHECK_UNAVAILABLE at mint', async () => {
    const { accountStore, accountWorkspaceStore } = await freshStores();
    const a = await accountStore.createAccount();
    const b = await accountStore.createAccount();
    await accountStore.collection.updateOne({ _id: a._id }, { $set: { mergedInto: b._id } });
    await accountStore.collection.updateOne({ _id: b._id }, { $set: { mergedInto: a._id } });
    const workspaceId = randomUUID();
    await accountWorkspaceStore.bindAccountToWorkspace(a._id, workspaceId);

    const proxyCollection = createMockCollection();
    const store = new ProxyTokenStore({ collection: proxyCollection });
    store.setOwnerCheck(createWorkspaceOwnerCheck({ accountWorkspaceStore, accountStore }));

    await assert.rejects(
      store.mintGrantBootstrap({ urlKey: 'acme', workspaceId, ownerAccountId: 'account-A', grants: RUNNER_GRANTS }),
      (err) => {
        assert.equal(err.code, 'OWNER_CHECK_UNAVAILABLE', `expected unavailable, got ${err.code} (${err.message})`);
        assert.equal(err.status, 503);
        assert.equal(err.retryable, true, 'an unavailable owner check is retryable');
        return true;
      }
    );
    assert.equal(proxyCollection._docs().length, 0, 'a refused mint must not write');
  });
});

// ---------------------------------------------------------------------------
// L2 carry-forward — absent workspaceId fails closed through the real store
// ---------------------------------------------------------------------------

/** Minimal in-memory collection (MangoDB-compatible) for the real ProxyTokenStore. */
function createMockCollection() {
  let docs = [];
  const matches = (d, query) => Object.keys(query).every(k => {
    if (k === '$or') return query.$or.some(sub => matches(d, sub));
    const val = query[k];
    if (val && typeof val === 'object') {
      if ('$lt' in val && '$ne' in val) {
        return d[k] !== val.$ne && d[k] !== null && new Date(d[k]) < new Date(val.$lt);
      }
      if ('$lt' in val) return d[k] !== null && new Date(d[k]) < new Date(val.$lt);
      return true;
    }
    return d[k] === val;
  });
  return {
    async insertOne(doc) { docs.push({ ...doc }); return { insertedId: doc._id }; },
    async findOne(query) { return docs.find(d => matches(d, query)) || null; },
    async updateOne(query, update) {
      const idx = docs.findIndex(d => matches(d, query));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(docs[idx], update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(query) {
      const idx = docs.findIndex(d => matches(d, query));
      if (idx === -1) return { deletedCount: 0 };
      docs.splice(idx, 1);
      return { deletedCount: 1 };
    },
    async deleteMany(query) {
      const before = docs.length;
      docs = docs.filter(d => !matches(d, query));
      return { deletedCount: before - docs.length };
    },
    find(query = {}) { return { toArray: async () => docs.filter(d => matches(d, query)) }; },
    _docs: () => docs
  };
}

describe('LIN-3131 — L2: an absent workspaceId fails closed for mint and exchange', () => {
  // The seam is the REAL `checkWorkspaceOwner`; the wrapped stores are
  // deliberately permissive (they report account-A as owner of ANY workspace and
  // canonicalise to the input). Without the seam's own workspaceId guard, the
  // `undefined` key would reach these stores and be answered `owner`.
  function storeWithRealSeamOverPermissiveStores() {
    const collection = createMockCollection();
    const store = new ProxyTokenStore({ collection });
    store.setOwnerCheck(createWorkspaceOwnerCheck(permissiveDeps()));
    return { store, collection };
  }

  async function seedGrantBootstrap(collection, plain) {
    const doc = {
      _id: randomUUID(),
      urlKey: 'acme',
      tokenHash: createHash('sha256').update(plain).digest('hex'),
      label: 'runner-bootstrap', scope: 'readWrite', kind: 'bootstrap', singleUse: true,
      createdBy: 'account-A', grants: RUNNER_GRANTS.slice(), parentTokenId: null,
      workspaceId: null, createdAt: new Date(), lastUsedAt: null, expiresAt: null, consumed: false
    };
    await collection.insertOne(doc);
    return doc;
  }

  test('mintGrantBootstrap with no workspaceId refuses and writes nothing', async () => {
    const { store, collection } = storeWithRealSeamOverPermissiveStores();
    await assert.rejects(
      store.mintGrantBootstrap({ urlKey: 'acme', ownerAccountId: 'account-A', grants: RUNNER_GRANTS }),
      (err) => {
        assert.equal(err.code, 'WORKSPACE_OWNER_UNSET', `expected a refusal, got ${err.code} (${err.message})`);
        assert.equal(err.status, 409);
        assert.equal(err.retryable, false);
        return true;
      }
    );
    assert.equal(collection._docs().length, 0, 'a refused mint must not write');
  });

  test('the matching exchange of an absent-workspaceId grant document fails closed and spends the bootstrap', async () => {
    const { store, collection } = storeWithRealSeamOverPermissiveStores();
    const plain = 'boot-' + randomUUID();
    const boot = await seedGrantBootstrap(collection, plain);

    assert.equal(
      await store.exchangeBootstrapToken(plain),
      null,
      'an absent-workspaceId grant bootstrap must not exchange'
    );
    assert.equal(collection._docs().find(d => d._id === boot._id).consumed, true, 'the bootstrap is spent, not left live');
    assert.equal(
      collection._docs().filter(d => d.kind === 'standard').length,
      0,
      'no working token may be minted'
    );
  });
});

describe('LIN-3655 — a throwing status getter at grant mint fails closed with a coded 503', () => {
  function storeWithSeam(ownerCheck) {
    const collection = createMockCollection();
    const store = new ProxyTokenStore({ collection });
    store.setOwnerCheck(ownerCheck);
    return { store, collection };
  }
  const mint = (store) => store.mintGrantBootstrap({
    urlKey: 'acme', workspaceId: 'ws-1', ownerAccountId: 'account-A', grants: RUNNER_GRANTS
  });
  const assertUnavailable = (err) => {
    assert.equal(err.code, 'OWNER_CHECK_UNAVAILABLE', `expected unavailable, got ${err.code} (${err.message})`);
    assert.equal(err.status, 503);
    assert.equal(err.retryable, true);
    return true;
  };

  test('an object answer whose status getter throws is OWNER_CHECK_UNAVAILABLE, logged, and mints nothing', async () => {
    const { store, collection } = storeWithSeam(async () => ({ get status() { throw new Error('boom'); } }));
    const logged = [];
    const original = console.error;
    console.error = (...args) => { logged.push(args); };
    try {
      await assert.rejects(mint(store), assertUnavailable);
    } finally {
      console.error = original;
    }
    assert.deepEqual(logged, [['Owner check failed during grant mint:', 'boom']]);
    assert.equal(collection._docs().length, 0, 'a refused mint must not write');
  });

  test('a function-shaped answer with a throwing getter is unchanged: never read, refused as unavailable', async () => {
    let reads = 0;
    const answer = Object.defineProperty(() => {}, 'status', { get() { reads++; throw new Error('getter'); } });
    const { store, collection } = storeWithSeam(async () => answer);
    await assert.rejects(mint(store), assertUnavailable);
    assert.equal(reads, 0, 'the getter on a function-shaped answer is never read');
    assert.equal(collection._docs().length, 0);
  });
});

// ---------------------------------------------------------------------------
// LIN-3648 — the one reader of the answer contract
// ---------------------------------------------------------------------------

describe('LIN-3648 — readOwnerStatus / isOwnerAnswer', () => {
  const fnWith = (status) => Object.assign(() => {}, { status });
  const countingGetter = (target) => {
    let reads = 0;
    Object.defineProperty(target, 'status', { get() { reads++; return 'owner'; } });
    return () => reads;
  };

  test('recognised statuses on a plain object are returned as they are', () => {
    for (const status of ['owner', 'not-owner', 'no-owner']) {
      assert.equal(readOwnerStatus({ status }), status);
    }
  });

  test('isOwnerAnswer is true only for an object whose status is owner', () => {
    assert.equal(isOwnerAnswer({ status: 'owner' }), true);
    assert.equal(isOwnerAnswer(Object.assign([], { status: 'owner' })), true);
    for (const answer of [
      { status: 'not-owner' }, { status: 'no-owner' }, { status: 'unavailable' }, { status: 'weird' },
      {}, [], null, undefined, 5, 'owner', true,
      fnWith('owner'), fnWith('not-owner'), fnWith('no-owner'), fnWith(undefined)
    ]) {
      assert.equal(isOwnerAnswer(answer), false, String(JSON.stringify(answer)));
    }
  });

  test('every unrecognised answer reads as unavailable', () => {
    for (const answer of [null, undefined, 5, 'owner', true, {}, [], { status: 'weird' }, { status: 'unavailable' }, fnWith('owner')]) {
      assert.equal(readOwnerStatus(answer), 'unavailable');
    }
  });

  test('shape first: status is read exactly once off an object, never off a function', () => {
    const obj = {};
    const objReads = countingGetter(obj);
    assert.equal(readOwnerStatus(obj), 'owner');
    assert.equal(objReads(), 1);

    const fn = () => {};
    const fnReads = countingGetter(fn);
    assert.equal(readOwnerStatus(fn), 'unavailable');
    assert.equal(isOwnerAnswer(fn), false);
    assert.equal(fnReads(), 0);
  });

  test('a throwing status getter on an object or array propagates; on a function it is never read', () => {
    const boom = () => { throw new Error('getter'); };
    const obj = Object.defineProperty({}, 'status', { get: boom });
    const arr = Object.defineProperty([], 'status', { get: boom });
    const fn = Object.defineProperty(() => {}, 'status', { get: boom });
    assert.throws(() => readOwnerStatus(obj), /getter/);
    assert.throws(() => isOwnerAnswer(arr), /getter/);
    assert.equal(readOwnerStatus(fn), 'unavailable');
  });
});

// ---------------------------------------------------------------------------
// LIN-3673 — the total entry point: the seam call itself, never throws
// ---------------------------------------------------------------------------

describe('LIN-3673 — readOwnerSeamStatus', () => {
  const fnWith = (status) => Object.assign(() => {}, { status });
  const boom = () => { throw new Error('getter'); };
  const revoked = () => { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; };

  test('the 11 answer kinds read as readOwnerStatus does, with threw false', async () => {
    const answers = [
      { status: 'owner' }, { status: 'not-owner' }, { status: 'no-owner' }, { status: 'weird' },
      {}, [], null, undefined, 5, 'owner', fnWith('owner')
    ];
    for (const answer of answers) {
      const result = await readOwnerSeamStatus(() => answer);
      assert.deepEqual(result, { status: readOwnerStatus(answer), threw: false, error: undefined });
    }
  });

  test('a resolved promise is awaited', async () => {
    assert.deepEqual(await readOwnerSeamStatus(async () => ({ status: 'owner' })), { status: 'owner', threw: false, error: undefined });
  });

  test('a sync throw, a rejection and any thrown value read as unavailable and are returned untouched', async () => {
    const thrown = [new Error('x'), null, undefined, 'str', 7, revoked(), Object.create(null), { get message() { throw new Error('fmt'); } }];
    for (const value of thrown) {
      const sync = await readOwnerSeamStatus(() => { throw value; });
      assert.equal(sync.status, 'unavailable');
      assert.equal(sync.threw, true);
      assert.equal(sync.error, value);
      const rejected = await readOwnerSeamStatus(() => Promise.reject(value));
      assert.equal(rejected.status, 'unavailable');
      assert.equal(rejected.threw, true);
      assert.equal(rejected.error, value);
    }
  });

  test('a throwing status getter on an object or array reads as unavailable and carries the getter error', async () => {
    const obj = Object.defineProperty({}, 'status', { get: boom });
    const arr = Object.defineProperty([], 'status', { get: boom });
    for (const answer of [obj, arr]) {
      const result = await readOwnerSeamStatus(() => answer);
      assert.equal(result.status, 'unavailable');
      assert.equal(result.threw, true);
      assert.match(result.error.message, /getter/);
    }
  });

  test('a function carrying status is never read; a revoked Proxy answer reads as unavailable', async () => {
    let reads = 0;
    const fn = Object.defineProperty(() => {}, 'status', { get() { reads++; return 'owner'; } });
    assert.deepEqual(await readOwnerSeamStatus(() => fn), { status: 'unavailable', threw: false, error: undefined });
    assert.equal(reads, 0);
    const result = await readOwnerSeamStatus(() => revoked());
    assert.equal(result.status, 'unavailable');
    assert.equal(result.threw, true);
  });

  test('a thenable with a throwing then is a throw', async () => {
    const then = () => { throw new Error('then'); };
    const result = await readOwnerSeamStatus(() => ({ then }));
    assert.equal(result.status, 'unavailable');
    assert.equal(result.threw, true);
  });

  test('a non-function thunk is a throw, not a rejection of the entry point', async () => {
    for (const thunk of [undefined, null, {}, 'x']) {
      const result = await readOwnerSeamStatus(thunk);
      assert.equal(result.status, 'unavailable');
      assert.equal(result.threw, true);
      assert.ok(result.error instanceof TypeError);
    }
  });

  test('the thunk is called exactly once and status is read exactly once', async () => {
    let calls = 0;
    let reads = 0;
    const answer = Object.defineProperty({}, 'status', { get() { reads++; return 'owner'; } });
    const result = await readOwnerSeamStatus(() => { calls++; return answer; });
    assert.equal(result.status, 'owner');
    assert.equal(calls, 1);
    assert.equal(reads, 1);
  });
});

describe('LIN-3673 — resolveOwnerMintRefusal hook and the grant mint on thrown values', () => {
  const args = (ownerCheck, extra = {}) => ({ ownerCheck, workspaceId: 'ws-1', accountId: 'account-A', subject: 'x', ...extra });
  const thrower = (value) => async () => { throw value; };

  test('the hook is called once with the carried value, including undefined, and the refusal is unchanged', async () => {
    for (const value of [new Error('x'), undefined, null, 'str']) {
      const seen = [];
      const refusal = await resolveOwnerMintRefusal(args(thrower(value), { onOwnerCheckThrew: (e) => seen.push(e) }));
      assert.equal(refusal.code, 'OWNER_CHECK_UNAVAILABLE');
      assert.equal(seen.length, 1);
      assert.equal(seen[0], value);
    }
  });

  test('the hook is not called for an unrecognised answer, an early refusal, an owner or a non-function seam', async () => {
    const seen = [];
    const onOwnerCheckThrew = (e) => seen.push(e);
    assert.equal((await resolveOwnerMintRefusal(args(async () => null, { onOwnerCheckThrew }))).code, 'OWNER_CHECK_UNAVAILABLE');
    assert.equal((await resolveOwnerMintRefusal(args(async () => ({ status: 'owner' }), { onOwnerCheckThrew }))), null);
    assert.equal((await resolveOwnerMintRefusal(args(thrower(1), { accountId: '', onOwnerCheckThrew }))).code, 'GRANT_OWNERLESS');
    assert.equal((await resolveOwnerMintRefusal(args(null, { onOwnerCheckThrew }))).code, 'OWNER_CHECK_UNAVAILABLE');
    assert.deepEqual(seen, []);
  });

  test('without a hook a throw, or a throwing getter, is the silent unavailable refusal', async () => {
    const getter = async () => ({ get status() { throw new Error('g'); } });
    for (const check of [thrower(new Error('x')), thrower(undefined), getter]) {
      assert.equal((await resolveOwnerMintRefusal(args(check))).code, 'OWNER_CHECK_UNAVAILABLE');
    }
  });

  test('a hook that throws rejects the call; it is not swallowed into a refusal', async () => {
    await assert.rejects(
      resolveOwnerMintRefusal(args(thrower(new Error('x')), { onOwnerCheckThrew: () => { throw new Error('hook'); } })),
      /hook/
    );
  });

  test('the grant mint rejects uncoded, with no log, when the thrown value cannot be formatted', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const store = new ProxyTokenStore({ collection: createMockCollection() });
    for (const value of [revoked.proxy, { get message() { throw new Error('fmt'); } }]) {
      store.setOwnerCheck(thrower(value));
      const logged = [];
      const original = console.error;
      console.error = (...a) => { logged.push(a); };
      try {
        await assert.rejects(
          store.mintGrantBootstrap({ urlKey: 'acme', workspaceId: 'ws-1', ownerAccountId: 'account-A', grants: RUNNER_GRANTS }),
          (err) => err.code === undefined
        );
      } finally {
        console.error = original;
      }
      assert.deepEqual(logged, []);
    }
  });

  test('the grant mint logs a thrown undefined and a thrown string as it always did, then refuses 503', async () => {
    const store = new ProxyTokenStore({ collection: createMockCollection() });
    const cases = [[undefined, undefined], ['oops', 'oops']];
    for (const [value, expected] of cases) {
      store.setOwnerCheck(thrower(value));
      const logged = [];
      const original = console.error;
      console.error = (...a) => { logged.push(a); };
      try {
        await assert.rejects(
          store.mintGrantBootstrap({ urlKey: 'acme', workspaceId: 'ws-1', ownerAccountId: 'account-A', grants: RUNNER_GRANTS }),
          (err) => err.code === 'OWNER_CHECK_UNAVAILABLE' && err.status === 503 && err.retryable === true
        );
      } finally {
        console.error = original;
      }
      assert.deepEqual(logged, [['Owner check failed during grant mint:', expected]]);
    }
  });
});
