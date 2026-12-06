/**
 * LIN-4758 (plan-91797cfe witness): the e2e `/test/set-workspace-ownership?state=ownerless` seam still leaves a
 * workspace owner-less after the restore's reconcile runs, so the specs that drive it (tests/e2e/proxy-runner.spec.js,
 * tests/e2e/runner-enqueue-owner-only.spec.js, tests/e2e/dispatch-token-owner-gate.spec.js) keep their 409
 * WORKSPACE_OWNER_UNSET. The seam clears `role` on the workspace's existing edges; every seed seam binds its workspace
 * (`establishAccount`), so the workspace has an edge and reconcile, which binds only a workspace with no edge at all,
 * leaves it alone.
 *
 * It also pins the one fixture shape that does change: `/test/set-session?multiWorkspace=true` (and `maxWorkspaces`)
 * binds only `workspaces[0]`, so the siblings have no edge, and the next reconcile makes the session account their
 * owner, as a first binder.
 *
 * Driven through the REAL routes/test.js handlers (as tests/unit/key-state-seams.test.js does) and the real restore,
 * over real MangoDB stores in a tmpdir.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4758-ownerless-seam-reconcile.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { createTestRoutes } from '../../routes/test.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { LocalStore } from '../../lib/local-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { INDEX_SPECS } from '../../lib/db-indexes.js';
import { createWorkspaceRestore } from '../../lib/account-workspace-restore.js';
import { checkWorkspaceOwner } from '../../lib/workspace-owner.js';

function getHandler(router, method, path) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
    redirect() { return this; },
    type() { return this; },
    set() { return this; },
    end() { return this; },
  };
}

describe('LIN-4758: the ownerless seam survives reconcile', () => {
  let dbClient;
  let dbDir;
  let counter = 0;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin-4758-seam-'));
    dbClient = new MangoClient(dbDir);
    await dbClient.connect();
  });

  after(async () => {
    if (dbClient?.close) await dbClient.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  async function world() {
    const db = dbClient.db(`lin4758seam_${counter++}`);
    const edges = db.collection('account-workspaces');
    for (const spec of INDEX_SPECS.filter(s => s.collection === 'account-workspaces')) {
      await edges.createIndex(spec.keySpec, spec.options);
    }
    const accountStore = new AccountStore({ collection: db.collection('accounts') });
    const accountWorkspaceStore = new AccountWorkspaceStore({ collection: edges });
    const workspaceStore = new WorkspaceStore({ collection: db.collection('workspaces') });
    const router = createTestRoutes({
      accountStore,
      accountWorkspaceStore,
      workspaceStore,
      localStore: new LocalStore({ collection: db.collection('local-issues') }),
      connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
      ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    });
    const restore = createWorkspaceRestore({
      accountStore, accountWorkspaceStore, workspaceStore, readAccountReferents: async () => [],
      logger: { error() {}, info() {} },
    });
    const session = { save(cb) { if (cb) cb(); } };
    const call = async (method, path, { query = {}, body = {} } = {}) => {
      const res = makeRes();
      await getHandler(router, method, path)({ query, body, session }, res);
      assert.ok(res.statusCode < 400, `${path}: ${res.statusCode} ${JSON.stringify(res.body)}`);
      return res;
    };
    const ownerOf = (workspaceId) => checkWorkspaceOwner({ workspaceId, accountId: session.accountId }, { accountWorkspaceStore, accountStore });
    return { edges, session, call, restore, ownerOf };
  }

  for (const [seed, run] of [
    ['the local seed (seedLocalWorkspace → /test/set-local-session)', (w) => w.call('post', '/test/set-local-session', { body: { urlKey: 'seam-local' } })],
    ['the Linear seed (/test/set-session)', (w) => w.call('get', '/test/set-session', { query: { urlKey: 'seam-linear' } })],
  ]) {
    test(`${seed}: ownerless stays owner-less after reconcile, and no edge is written`, async () => {
      const w = await world();
      await run(w);
      const ws = w.session.workspaces[0];
      assert.deepEqual(await w.ownerOf(ws.id), { status: 'owner' }, 'setup: the seed binds its account as owner');

      await w.call('get', '/test/set-workspace-ownership', { query: { urlKey: ws.urlKey, state: 'ownerless' } });
      assert.deepEqual(await w.ownerOf(ws.id), { status: 'no-owner' }, 'setup: the seam made it owner-less');
      const before = await w.edges.find({ workspaceId: ws.id }).toArray();

      const out = await w.restore.reconcile(w.session);

      assert.equal(out.ok, true);
      assert.deepEqual(out.healed, [], 'the workspace has an edge: reconcile does not bind it');
      assert.deepEqual(await w.edges.find({ workspaceId: ws.id }).toArray(), before, 'its edges are untouched');
      assert.deepEqual(await w.ownerOf(ws.id), { status: 'no-owner' }, 'still owner-less: 409 WORKSPACE_OWNER_UNSET holds');
    });
  }

  test('the one fixture that changes: multiWorkspace binds only the first; reconcile makes the session account owner of the second', async () => {
    const w = await world();
    await w.call('get', '/test/set-session', { query: { multiWorkspace: 'true', urlKey: 'seam-multi' } });
    const [first, second] = w.session.workspaces;
    assert.equal(await w.edges.countDocuments({ workspaceId: second.id }), 0, 'setup: the sibling has no edge');
    assert.deepEqual(await w.ownerOf(second.id), { status: 'no-owner' }, 'before reconcile: no owner');

    const out = await w.restore.reconcile(w.session);

    assert.deepEqual(out.healed, [second.id]);
    assert.deepEqual(await w.ownerOf(second.id), { status: 'owner' }, 'after reconcile: the session account owns it');
    assert.deepEqual(await w.ownerOf(first.id), { status: 'owner' }, 'the first is unchanged');
  });
});
