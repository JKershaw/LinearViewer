// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4700 (piece 1 of LIN-4652, D2 of plan-38a81de8): the account-workspace edge records a person's removal.
 *
 *   - `POST /workspace/:urlKey/remove` (routes/workspace.js), on BOTH arms, marks the workspace's edge `removedAt`
 *     for every account in the remover's merge group, for every kind of workspace (Linear, Jira, GitHub, local).
 *     GitHub's Connection is never released, so the mark is what says "removed" there.
 *   - `bindAccountToWorkspace` (any re-add) clears the mark.
 *   - `mergeAccounts` copies the mark with the edge: a removed workspace in a merged account stays removed on the
 *     survivor, and the survivor's own edges are never touched.
 *
 * Real MangoDB over a tmpdir (tests/fixtures/mango-tmpdir.js) and the real router mounted on express, driven over
 * HTTP: the area note's lesson that an inline double hides operator behaviour (LIN-4643, LIN-4659;
 * docs/areas/auth-accounts-and-workspaces.md).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4700-edge-removed-at.test.js
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { handlerOnlyLimiter } from '../fixtures/handler-only-limiter.js';
import { withResolver } from './lin-3382-resolver-harness.js';
import { createWorkspaceRoutes } from '../../routes/workspace.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { AccountMergeLogStore } from '../../lib/account-merge-log.js';

const harness = createMangoTmpdir('lin-4700-');
before(() => harness.connect());
after(() => harness.close());

const quiet = { log() {}, warn() {}, error() {}, info() {} };

/** One workspace of each kind, in the session shapes the app writes (legacy credential or connection-backed). */
const KINDS = {
  linear: { id: 'org-acme', urlKey: 'acme', provider: 'linear', bindings: [{ provider: 'linear', scope: 'org-acme', credentials: { token: 't' } }] },
  jira: { id: 'jira:ACME', urlKey: 'jira-acme', provider: 'jira', bindings: [{ provider: 'jira', scope: 'https://acme.atlassian.net', connectionId: 'conn-jira' }] },
  github: { id: 'github:77', urlKey: 'gh-77', provider: 'github', bindings: [{ provider: 'github', scope: 'alice/foo', connectionId: 'conn-gh' }] },
  local: { id: 'ws-local', urlKey: 'local-1a2b3c4d', provider: 'local', bindings: [{ provider: 'local', scope: 'local-1a2b3c4d', credentials: { token: 'local-1a2b3c4d' } }] },
};
const withActive = (ws) => ({ ...ws, name: ws.urlKey, activeBinding: { provider: ws.bindings[0].provider, scope: ws.bindings[0].scope } });

/**
 * A Connection store that records what the removal asks of it, and would release a Connection if asked. GitHub's
 * Connections are never released (D13, `connectionBackedBindings` in lib/connection-lifecycle.js), so the witness
 * proves the mark does not lean on a Connection being gone.
 */
function recordingConnectionStore() {
  const calls = [];
  return {
    calls,
    async removeReferent(connectionId) { calls.push(['removeReferent', connectionId]); },
    async deleteIfUnreferenced(connectionId) { calls.push(['deleteIfUnreferenced', connectionId]); return true; },
    async deleteConnection() { throw new Error('a removal never revokes'); },
  };
}

function storesOf(db) {
  return {
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces'), logger: quiet }),
    mergeLogStore: new AccountMergeLogStore({ collection: db.collection('account-merge-events') }),
  };
}

/**
 * The real router on express, with each request's session taken from `holder.session` (a test sets it before each
 * call) and given the two methods the route uses.
 */
async function startApp(stores, extra = {}) {
  const holder = { session: null };
  const app = express();
  app.use((req, res, next) => {
    const session = holder.session;
    session.destroyed = false;
    session.save = (cb) => cb && cb();
    session.destroy = (cb) => { session.destroyed = true; cb(); };
    req.session = session;
    next();
  });
  app.use(createWorkspaceRoutes({ creationLimiter: handlerOnlyLimiter, ...withResolver(), ...stores, ...extra }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    holder,
    remove: (urlKey) => fetch(`${base}/workspace/${encodeURIComponent(urlKey)}/remove`, { method: 'POST', redirect: 'manual' }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function edgeOf(db, accountId, workspaceId) {
  return db.collection('account-workspaces').findOne({ accountId, workspaceId });
}

describe('AccountWorkspaceStore: the removal mark', () => {
  let db, stores;
  beforeEach(() => { db = harness.freshDb(); stores = storesOf(db); });

  test('markRemovedForGroup marks the edge for every account in the merge group, and no one else\'s', async () => {
    const { accountStore, accountWorkspaceStore, mergeLogStore } = stores;
    const a = (await accountStore.createAccount())._id;
    const b = (await accountStore.createAccount())._id;
    const stranger = (await accountStore.createAccount())._id;
    for (const id of [a, b, stranger]) await accountWorkspaceStore.bindAccountToWorkspace(id, 'W');
    await accountWorkspaceStore.bindAccountToWorkspace(a, 'OTHER');
    assert.ok((await accountStore.mergeAccounts(a, b, { accountWorkspaceStore, mergeLogStore })).ok);

    const at = new Date('2026-12-05T15:00:00Z');
    // Written from the merged account's id, as an older session holds it: the group still resolves.
    const result = await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: b, workspaceId: 'W', at });

    assert.deepEqual(new Set(result.accountIds), new Set([a, b]));
    assert.equal(result.marked, 2);
    assert.deepEqual((await edgeOf(db, a, 'W')).removedAt, at);
    assert.deepEqual((await edgeOf(db, b, 'W')).removedAt, at);
    assert.equal((await edgeOf(db, stranger, 'W')).removedAt, undefined, 'another person\'s membership is not theirs to remove');
    assert.equal((await edgeOf(db, a, 'OTHER')).removedAt, undefined, 'only the named workspace');
  });

  test('the mark writes no edge that did not exist, and keeps the owner mark', async () => {
    const { accountStore, accountWorkspaceStore } = stores;
    const a = (await accountStore.createAccount())._id;
    const edge = await accountWorkspaceStore.bindAccountToWorkspace(a, 'W');
    assert.equal(edge.role, 'owner');
    await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: a, workspaceId: 'NEVER-BOUND' });
    assert.equal(await db.collection('account-workspaces').countDocuments({ workspaceId: 'NEVER-BOUND' }), 0);
    await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: a, workspaceId: 'W' });
    const marked = await edgeOf(db, a, 'W');
    assert.equal(marked.role, 'owner');
    assert.equal(marked._id, edge._id);
    assert.ok(marked.removedAt instanceof Date);
  });

  test('re-adding through bindAccountToWorkspace clears the mark; the edge is the same edge', async () => {
    const { accountStore, accountWorkspaceStore } = stores;
    const a = (await accountStore.createAccount())._id;
    const first = await accountWorkspaceStore.bindAccountToWorkspace(a, 'W');
    await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: a, workspaceId: 'W' });
    assert.ok((await edgeOf(db, a, 'W')).removedAt);

    const again = await accountWorkspaceStore.bindAccountToWorkspace(a, 'W');

    assert.equal(again.removedAt, undefined, 'the returned edge is live');
    const stored = await edgeOf(db, a, 'W');
    assert.equal(stored.removedAt, undefined, 'the stored edge is live');
    assert.equal(stored._id, first._id);
    assert.equal(stored.role, 'owner', 'the owner mark is untouched by a re-add');
    assert.equal(await db.collection('account-workspaces').countDocuments({ accountId: a, workspaceId: 'W' }), 1);
  });

  test('a fresh bind\'s key set is unchanged by the clear (no removedAt field written)', async () => {
    const { accountStore, accountWorkspaceStore } = stores;
    const a = (await accountStore.createAccount())._id;
    await accountWorkspaceStore.bindAccountToWorkspace(a, 'W');
    const b = (await accountStore.createAccount())._id;
    await accountWorkspaceStore.bindAccountToWorkspace(b, 'W');
    assert.deepEqual(Object.keys(await edgeOf(db, b, 'W')).sort(), ['_id', 'accountId', 'createdAt', 'workspaceId']);
  });
});

describe('mergeAccounts copies the mark with the edge', () => {
  let db, stores;
  beforeEach(() => { db = harness.freshDb(); stores = storesOf(db); });

  test('B holds a removed edge; B merged into A: the survivor\'s copy is still marked, and B\'s live edge copies live', async () => {
    const { accountStore, accountWorkspaceStore, mergeLogStore } = stores;
    const a = (await accountStore.createAccount())._id;
    const b = (await accountStore.createAccount())._id;
    await accountWorkspaceStore.bindAccountToWorkspace(b, 'REMOVED');
    await accountWorkspaceStore.bindAccountToWorkspace(b, 'LIVE');
    const at = new Date('2026-12-01T10:00:00Z');
    await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: b, workspaceId: 'REMOVED', at });

    const merged = await accountStore.mergeAccounts(a, b, { accountWorkspaceStore, mergeLogStore });

    assert.ok(merged.ok);
    assert.deepEqual((await edgeOf(db, a, 'REMOVED')).removedAt, at, 'the removal comes across with the edge');
    assert.equal((await edgeOf(db, a, 'LIVE')).removedAt, undefined);
    assert.deepEqual((await edgeOf(db, b, 'REMOVED')).removedAt, at, 'the merged account\'s own edge is left as it was');
    assert.equal((await edgeOf(db, a, 'REMOVED')).role, undefined, 'a copied edge is never the owner');
    const log = await db.collection('account-merge-events').findOne({ canonicalId: a, mergedId: b });
    assert.deepEqual(new Set(log.workspaceIds), new Set(['REMOVED', 'LIVE']), 'the merge log lists every edge, as before');
  });

  test('the survivor\'s own edge stands, either way round', async () => {
    const { accountStore, accountWorkspaceStore, mergeLogStore } = stores;
    const a = (await accountStore.createAccount())._id;
    const b = (await accountStore.createAccount())._id;
    // A holds X live, B removed it. A removed Y, B holds it live.
    for (const id of [a, b]) for (const w of ['X', 'Y']) await accountWorkspaceStore.bindAccountToWorkspace(id, w);
    await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: b, workspaceId: 'X' });
    const yRemoved = new Date('2026-11-30T00:00:00Z');
    await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: a, workspaceId: 'Y', at: yRemoved });
    const before = await db.collection('account-workspaces').find({ accountId: a }).toArray();

    assert.ok((await accountStore.mergeAccounts(a, b, { accountWorkspaceStore, mergeLogStore })).ok);

    const afterRows = await db.collection('account-workspaces').find({ accountId: a }).toArray();
    const byId = (rows) => Object.fromEntries(rows.map((r) => [r.workspaceId, JSON.stringify(r)]));
    assert.deepEqual(byId(afterRows), byId(before), 'the merge changed none of the survivor\'s existing edges');
  });
});

describe('POST /workspace/:urlKey/remove marks the edge (both arms, every kind, the whole merge group)', () => {
  let db, stores, app, connectionStore;
  beforeEach(() => { db = harness.freshDb(); stores = storesOf(db); connectionStore = recordingConnectionStore(); });

  /** A signed-in person with two merged accounts, both holding an edge to every kind, and a stranger on each. */
  async function personWithEveryKind() {
    const { accountStore, accountWorkspaceStore, mergeLogStore } = stores;
    const a = (await accountStore.createAccount())._id;
    const b = (await accountStore.createAccount())._id;
    const stranger = (await accountStore.createAccount())._id;
    for (const ws of Object.values(KINDS)) {
      await accountWorkspaceStore.bindAccountToWorkspace(a, ws.id);
      await accountWorkspaceStore.bindAccountToWorkspace(b, ws.id);
      await accountWorkspaceStore.bindAccountToWorkspace(stranger, ws.id);
    }
    assert.ok((await accountStore.mergeAccounts(a, b, { accountWorkspaceStore, mergeLogStore })).ok);
    return { a, b, stranger };
  }

  for (const [kind, ws] of Object.entries(KINDS)) {
    test(`${kind}, ordinary arm (one of many): marked for the whole merge group; the session survives`, async () => {
      const { a, b, stranger } = await personWithEveryKind();
      app = await startApp(stores, { connectionStore });
      try {
        const sibling = withActive(Object.values(KINDS).find((k) => k !== ws));
        app.holder.session = { accountId: a, workspaces: [withActive(ws), sibling], activeWorkspaceId: ws.id };

        const res = await app.remove(ws.urlKey);

        assert.equal(res.status, 302);
        assert.equal(app.holder.session.destroyed, false);
        assert.deepEqual(app.holder.session.workspaces.map((w) => w.id), [sibling.id]);
        for (const id of [a, b]) assert.ok((await edgeOf(db, id, ws.id)).removedAt instanceof Date, `${kind}: ${id === a ? 'canonical' : 'merged'} edge marked`);
        assert.equal((await edgeOf(db, stranger, ws.id)).removedAt, undefined, 'another person\'s edge is untouched');
        assert.equal((await edgeOf(db, a, sibling.id)).removedAt, undefined, 'the sibling stays live');
      } finally { await app.close(); }
    });

    test(`${kind}, last-workspace arm: marked for the whole merge group, then the session ends as today`, async () => {
      const { a, b, stranger } = await personWithEveryKind();
      app = await startApp(stores, { connectionStore });
      try {
        // Signed in under the merged account's id: the group is still read from it.
        app.holder.session = { accountId: b, workspaces: [withActive(ws)], activeWorkspaceId: ws.id };

        const res = await app.remove(ws.urlKey);

        assert.equal(res.status, 302);
        assert.equal(res.headers.get('location'), '/');
        assert.equal(app.holder.session.destroyed, true, 'the last-workspace arm still ends the session (D10 is LIN-4701)');
        assert.deepEqual(app.holder.session.workspaces, [], 'the arm drops through removeWorkspace before destroy');
        for (const id of [a, b]) assert.ok((await edgeOf(db, id, ws.id)).removedAt instanceof Date, `${kind}: ${id === a ? 'canonical' : 'merged'} edge marked`);
        assert.equal((await edgeOf(db, stranger, ws.id)).removedAt, undefined);
      } finally { await app.close(); }
    });
  }

  test('GitHub: the Connection is kept, and the edge mark alone records the removal', async () => {
    const { a } = await personWithEveryKind();
    app = await startApp(stores, { connectionStore });
    try {
      app.holder.session = { accountId: a, workspaces: [withActive(KINDS.github), withActive(KINDS.local)], activeWorkspaceId: KINDS.github.id };
      await app.remove(KINDS.github.urlKey);
      assert.deepEqual(connectionStore.calls, [], 'the GitHub Connection is not released, not even its referent');
      assert.ok((await edgeOf(db, a, KINDS.github.id)).removedAt instanceof Date);

      // Jira, a refresh-token kind, is released: the mark is written on both, whatever happens to the Connection.
      app.holder.session = { accountId: a, workspaces: [withActive(KINDS.jira), withActive(KINDS.local)], activeWorkspaceId: KINDS.jira.id };
      await app.remove(KINDS.jira.urlKey);
      assert.deepEqual(connectionStore.calls, [['removeReferent', 'conn-jira'], ['deleteIfUnreferenced', 'conn-jira']]);
      assert.ok((await edgeOf(db, a, KINDS.jira.id)).removedAt instanceof Date);
    } finally { await app.close(); }
  });

  test('re-adding a removed workspace (bindAccountToWorkspace, as every add path does) makes it live again', async () => {
    const { a, b } = await personWithEveryKind();
    app = await startApp(stores, { connectionStore });
    try {
      app.holder.session = { accountId: a, workspaces: [withActive(KINDS.jira), withActive(KINDS.local)], activeWorkspaceId: KINDS.jira.id };
      await app.remove(KINDS.jira.urlKey);
      assert.ok((await edgeOf(db, a, KINDS.jira.id)).removedAt);
      await stores.accountWorkspaceStore.bindAccountToWorkspace(a, KINDS.jira.id);
      assert.equal((await edgeOf(db, a, KINDS.jira.id)).removedAt, undefined);
      // The merged account's copy keeps its mark: the restore (LIN-4701) reads the group, and a live edge anywhere
      // in it is enough, so a re-add need not reach under another id.
      assert.ok((await edgeOf(db, b, KINDS.jira.id)).removedAt);
    } finally { await app.close(); }
  });

  test('a mark that cannot be written tears nothing down: 500, the session and credential untouched', async () => {
    await personWithEveryKind();
    const failing = Object.create(stores.accountWorkspaceStore);
    failing.markRemovedForGroup = async () => { throw new Error('db down'); };
    const deleted = [];
    const ownerCredentialStore = { async deleteAll(accountId, urlKey) { deleted.push(urlKey); } };
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    app = await startApp({ ...stores, accountWorkspaceStore: failing }, { connectionStore, ownerCredentialStore });
    try {
      for (const workspaces of [[withActive(KINDS.linear), withActive(KINDS.local)], [withActive(KINDS.linear)]]) {
        app.holder.session = { accountId: 'acct-x', workspaces, activeWorkspaceId: KINDS.linear.id };
        const res = await app.remove(KINDS.linear.urlKey);
        assert.equal(res.status, 500);
        assert.match(await res.text(), /Could not remove the workspace/);
        assert.equal(app.holder.session.destroyed, false);
        assert.equal(app.holder.session.workspaces.length, workspaces.length);
      }
      assert.deepEqual(deleted, [], 'no durable credential was deleted');
      assert.deepEqual(connectionStore.calls, [], 'no Connection referent was released');
      assert.ok(errors.some((e) => e.includes('could not record the removal')));
    } finally { console.error = origError; await app.close(); }
  });

  test('a session with no account (legacy, PAT) has no edge to mark, and removes as before', async () => {
    app = await startApp(stores, { connectionStore });
    try {
      app.holder.session = { workspaces: [withActive(KINDS.linear), withActive(KINDS.local)], activeWorkspaceId: KINDS.linear.id };
      const res = await app.remove(KINDS.linear.urlKey);
      assert.equal(res.status, 302);
      assert.deepEqual(app.holder.session.workspaces.map((w) => w.id), [KINDS.local.id]);
    } finally { await app.close(); }
  });
});
