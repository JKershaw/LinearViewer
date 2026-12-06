/**
 * LIN-4758 (plan-91797cfe item 2): a workspace the session holds that has NO edge document of any kind (edges marked
 * removed count) is bound to the viewer by `reconcile` (lib/account-workspace-restore.js) through
 * `bindAccountToWorkspace`, so the viewer is its first binder and so its owner, as at sign-in. Nothing here reads edges
 * to choose an owner: a workspace that has edges, none of them the owner, stays owner-less, and `checkWorkspaceOwner`
 * keeps answering `no-owner` for it.
 *
 * Over real MangoDB stores in a tmpdir with the edge collection's production indexes (lib/db-indexes.js).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MangoClient } from '@jkershaw/mangodb';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { INDEX_SPECS } from '../../lib/db-indexes.js';
import { createWorkspaceRestore } from '../../lib/account-workspace-restore.js';
import { checkWorkspaceOwner } from '../../lib/workspace-owner.js';
import { linkProvider } from '../../lib/workspace.js';
import { WORKSPACE_RECONCILE_INTERVAL_MS } from '../../lib/session-codec.js';

describe('LIN-4758: reconcile binds a session workspace that has no edge at all', () => {
  let dbDir;
  let client;
  let counter = 0;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin-4758-reconcile-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });

  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  async function world({ wrapEdgeStore = (store) => store, now = () => Date.now() } = {}) {
    const db = client.db(`lin4758r_${counter++}`);
    const edges = db.collection('account-workspaces');
    for (const spec of INDEX_SPECS.filter(s => s.collection === 'account-workspaces')) {
      await edges.createIndex(spec.keySpec, spec.options);
    }
    const accountStore = new AccountStore({ collection: db.collection('accounts') });
    const accountWorkspaceStore = new AccountWorkspaceStore({ collection: edges });
    const workspaceStore = new WorkspaceStore({ collection: db.collection('workspaces') });
    const logged = { error: [], info: [] };
    const logger = { error: (...a) => logged.error.push(a.join(' ')), info: (...a) => logged.info.push(a.join(' ')) };
    const restore = createWorkspaceRestore({
      accountStore,
      accountWorkspaceStore: wrapEdgeStore(accountWorkspaceStore),
      workspaceStore,
      readAccountReferents: async () => [],
      logger,
      now,
    });
    const owner = (workspaceId, accountId) => checkWorkspaceOwner({ workspaceId, accountId }, { accountWorkspaceStore, accountStore });
    return { db, edges, accountStore, accountWorkspaceStore, workspaceStore, restore, owner, logged };
  }

  /** A local workspace entry as the test seam and old sign-ins hold one: working, with no edge written. */
  function localSessionEntry(urlKey, id = `ws-${urlKey}-${randomUUID()}`) {
    const workspace = { id, name: urlKey, urlKey, addedAt: Date.now() };
    linkProvider(workspace, 'local', urlKey, { token: urlKey, tokenExpiresAt: Number.MAX_SAFE_INTEGER });
    return workspace;
  }

  const account = async (w) => (await w.accountStore.createAccount())._id;
  const sessionOf = (accountId, ...workspaces) => ({ accountId, workspaces, activeWorkspaceId: workspaces[0]?.id });
  const htmlGet = (session) => ({ method: 'GET', get: (h) => (h.toLowerCase() === 'accept' ? 'text/html' : undefined), session });

  test('a session workspace with zero edges: reconcile binds the viewer as owner; a second viewer afterwards is a member', async () => {
    const w = await world();
    const A = await account(w);
    const B = await account(w);
    const entry = localSessionEntry('zero-edges');

    const out = await w.restore.reconcile(sessionOf(A, entry));

    assert.equal(out.ok, true);
    assert.deepEqual(out.healed, [entry.id], 'the result names the workspace it bound');
    const edge = await w.edges.findOne({ accountId: A, workspaceId: entry.id });
    assert.ok(edge, 'the viewer is bound');
    assert.equal(edge.role, 'owner', 'as its first binder, the owner');
    assert.deepEqual(await w.owner(entry.id, A), { status: 'owner' });
    assert.ok(w.logged.info.some(l => /healed=1\b/.test(l)), `one count line: ${JSON.stringify(w.logged.info)}`);
    const row = (await w.workspaceStore.getRegistryEntriesByIds([entry.id])).get(entry.id);
    assert.equal(row?.urlKey, 'zero-edges', 'the registry row is recorded beside the bind (LIN-3700)');
    assert.equal(row?.provider, 'local');

    // A second viewer holding it: the workspace now has an edge, so reconcile does not bind them, and
    // they are never its owner; their bind (as at sign-in) is a plain member edge.
    const second = await w.restore.reconcile(sessionOf(B, { ...entry }));
    assert.deepEqual(second.healed, [], 'a workspace with an edge is not bound by reconcile');
    assert.deepEqual(await w.owner(entry.id, B), { status: 'not-owner' });
    const member = await w.accountWorkspaceStore.bindAccountToWorkspace(B, entry.id);
    assert.ok(!('role' in member), 'the second viewer is a plain member');
    assert.equal(await w.edges.countDocuments({ workspaceId: entry.id, role: 'owner' }), 1);
  });

  test('a due reconcile that finds no edgeless workspace logs no healed line (the file header and auth.md say so)', async () => {
    const w = await world();
    const A = await account(w);
    const B = await account(w);
    const entry = localSessionEntry('someone-elses');
    await w.accountWorkspaceStore.bindAccountToWorkspace(A, entry.id);

    // B holds a workspace that has A's edge: it is outside B's group, but not edgeless, so nothing is healed or logged.
    const out = await w.restore.reconcile(sessionOf(B, { ...entry }));

    assert.deepEqual(out.healed, []);
    assert.deepEqual(w.logged.info, [], `no count line: ${JSON.stringify(w.logged.info)}`);
    assert.deepEqual(w.logged.error, []);
  });

  test('a session holding a workspace whose only edge is marked removed is not bound', async () => {
    const w = await world();
    const A = await account(w);
    const C = await account(w);

    // Its own removed edge: reconcile drops the entry, and binds nothing.
    const own = localSessionEntry('own-removed');
    await w.edges.insertOne({ _id: randomUUID(), accountId: A, workspaceId: own.id, createdAt: new Date(), removedAt: new Date() });
    // Another account's removed edge (not in the viewer's group): the entry stays, and is not bound either.
    const theirs = localSessionEntry('their-removed');
    await w.edges.insertOne({ _id: randomUUID(), accountId: C, workspaceId: theirs.id, createdAt: new Date(), removedAt: new Date() });

    const session = sessionOf(A, own, theirs);
    const out = await w.restore.reconcile(session);

    assert.deepEqual(out.dropped, ['own-removed'], 'the removed entry is dropped first');
    assert.deepEqual(out.healed, []);
    assert.equal(await w.edges.countDocuments({ workspaceId: own.id }), 1, 'no edge added to the removed workspace');
    assert.equal(await w.edges.countDocuments({ workspaceId: theirs.id }), 1, 'a removed edge counts as an edge');
    assert.equal(await w.edges.countDocuments({ role: 'owner' }), 0);
  });

  test('erasure took the owner\'s edges: reconcile for M1 and M2 leaves W with no owner edge, and checkWorkspaceOwner answers no-owner', async () => {
    const w = await world();
    const O = await account(w);
    const M1 = await account(w);
    const M2 = await account(w);
    const W = localSessionEntry('erased-owner');
    await w.accountWorkspaceStore.bindAccountToWorkspace(O, W.id);
    await w.accountWorkspaceStore.bindAccountToWorkspace(M1, W.id);
    await w.accountWorkspaceStore.bindAccountToWorkspace(M2, W.id);
    assert.deepEqual(await w.owner(W.id, O), { status: 'owner' }, 'setup: O is the owner');

    // Erasure's group-rows step (lib/account-erasure.js INVENTORY, `account-workspaces` found by accountId over the group).
    await w.edges.deleteMany({ accountId: { $in: [O] } });

    for (const M of [M1, M2]) {
      const out = await w.restore.reconcile(sessionOf(M, { ...W }));
      assert.equal(out.ok, true);
      assert.deepEqual(out.healed, [], 'W has edges: not bound');
    }
    assert.equal(await w.edges.countDocuments({ workspaceId: W.id, role: 'owner' }), 0, 'W still has no owner edge');
    assert.deepEqual(await w.owner(W.id, M1), { status: 'no-owner' });
    assert.deepEqual(await w.owner(W.id, M2), { status: 'no-owner' });
  });

  test('an owner-less workspace that has edges stays no-owner after reconcile runs, for a member and for a newcomer', async () => {
    const w = await world();
    const M = await account(w);
    const N = await account(w);
    const W = localSessionEntry('ownerless-with-edges');
    // The crash gap's shape from before LIN-4758: a role-less first edge.
    await w.edges.insertOne({ _id: randomUUID(), accountId: M, workspaceId: W.id, createdAt: new Date(Date.now() - 60_000) });

    await w.restore.reconcile(sessionOf(M, { ...W }));
    const out = await w.restore.reconcile(sessionOf(N, { ...W }));

    assert.deepEqual(out.healed, [], 'a newcomer holding it is not bound: it has an edge');
    assert.equal(await w.edges.countDocuments({ workspaceId: W.id }), 1, 'no edge written');
    assert.deepEqual(await w.owner(W.id, M), { status: 'no-owner' });
    assert.deepEqual(await w.owner(W.id, N), { status: 'no-owner' });
  });

  test('reconcile does not change a member of an owned workspace (nor the owner edge)', async () => {
    const w = await world();
    const O = await account(w);
    const M = await account(w);
    const W = localSessionEntry('owned');
    await w.accountWorkspaceStore.bindAccountToWorkspace(O, W.id);
    await w.accountWorkspaceStore.bindAccountToWorkspace(M, W.id);
    const before = await w.edges.find({ workspaceId: W.id }).sort({ _id: 1 }).toArray();

    const out = await w.restore.reconcile(sessionOf(M, { ...W }));

    assert.deepEqual(out.healed, []);
    assert.deepEqual(await w.edges.find({ workspaceId: W.id }).sort({ _id: 1 }).toArray(), before, 'every edge byte-identical');
    assert.deepEqual(await w.owner(W.id, M), { status: 'not-owner' });
  });

  test('a throwing bind inside reconcile fails neither the reconcile nor the request; the other workspace is still bound', async () => {
    let failFor = null;
    const w = await world({
      wrapEdgeStore: (store) => new Proxy(store, {
        get(target, prop) {
          if (prop === 'bindAccountToWorkspace') {
            return async (accountId, workspaceId) => {
              if (workspaceId === failFor) throw Object.assign(new Error('simulated first-edge lookup failure'), { code: 91 });
              return target.bindAccountToWorkspace(accountId, workspaceId);
            };
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        }
      })
    });
    const A = await account(w);
    const broken = localSessionEntry('bind-throws');
    const fine = localSessionEntry('bind-works');
    failFor = broken.id;
    const session = sessionOf(A, broken, fine);

    let nextCalled = false;
    let nextArg;
    await w.restore.reconcileMiddleware()(htmlGet(session), {}, (arg) => { nextCalled = true; nextArg = arg; });

    assert.equal(nextCalled, true, 'the request goes on');
    assert.equal(nextArg, undefined, 'with no error');
    assert.deepEqual(session.workspaces.map(x => x.urlKey), ['bind-throws', 'bind-works'], 'the session keeps both');
    assert.equal(await w.edges.countDocuments({ workspaceId: broken.id }), 0, 'the failed bind wrote nothing');
    assert.equal((await w.edges.findOne({ workspaceId: fine.id }))?.role, 'owner', 'the other workspace is still bound');
    assert.ok(w.logged.error.some(l => /bind/.test(l)), `the failure is logged: ${JSON.stringify(w.logged.error)}`);
    assert.ok(w.logged.info.some(l => /healed=1\b/.test(l)), 'the count line counts only what was bound');
  });

  test('the once-a-minute limit holds for the bind, and a personal-token session is never bound', async () => {
    let clock = 1_000_000_000;
    const w = await world({ now: () => clock });
    const A = await account(w);
    const first = localSessionEntry('minute-1');
    const session = sessionOf(A, first);
    const mw = w.restore.reconcileMiddleware();
    const go = () => mw(htmlGet(session), {}, () => {});

    await go();
    assert.equal(await w.edges.countDocuments({ workspaceId: first.id }), 1, 'the first navigation binds');

    const later = localSessionEntry('minute-2');
    session.workspaces.push(later);
    clock += WORKSPACE_RECONCILE_INTERVAL_MS - 1;
    await go();
    assert.equal(await w.edges.countDocuments({ workspaceId: later.id }), 0, 'within the minute: no reconcile, no bind');
    clock += 1;
    await go();
    assert.equal((await w.edges.findOne({ workspaceId: later.id }))?.role, 'owner', 'after the minute: bound');

    const P = await account(w);
    const pat = { id: `pat-${randomUUID()}`, urlKey: 'pat', isPAT: true, accessToken: 'x' };
    const patSession = sessionOf(P, pat);
    const out = await w.restore.reconcile(patSession);
    assert.equal(out.ok, false, 'a personal-token session is not reconciled');
    assert.equal(await w.edges.countDocuments({ workspaceId: pat.id }), 0, 'and not bound');
  });
});
