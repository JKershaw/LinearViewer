/**
 * LIN-4758 (plan-91797cfe witness): the first binder of a new workspace sees the owner's Set up group (`rail-setup`,
 * lib/components/frame.js) without the restore's reconcile having run.
 *
 * The chain a page walks, with each real piece: the first bind (`bindAccountToWorkspace`, as sign-in and
 * `POST /workspace/new` call it) → the owner seam (`createWorkspaceOwnerCheck`, lib/workspace-owner.js) → the run-control
 * flags (`createRunControlsResolver`, lib/run-controls.js, as server.js builds it) → the rail (`renderRail`). Nothing
 * here constructs or calls the restore (lib/account-workspace-restore.js).
 *
 * The second case is the crash gap's moment: the process fails right after the bind's write lands. Before LIN-4758 the
 * owner mark was a second write, so that left a plain edge and a member's rail.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4758-first-binder-rail-setup.test.js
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
import { INDEX_SPECS } from '../../lib/db-indexes.js';
import { createWorkspaceOwnerCheck } from '../../lib/workspace-owner.js';
import { createRunControlsResolver } from '../../lib/run-controls.js';
import { renderRail } from '../../lib/components/frame.js';
import { storesFor } from './helpers/run-flags.js';

const WRITES = new Set(['findOneAndUpdate', 'updateOne', 'updateMany', 'insertOne', 'replaceOne']);

describe('LIN-4758: the first binder of a new workspace sees rail-setup, with no reconcile', () => {
  let dbDir;
  let client;
  let counter = 0;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin-4758-rail-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });

  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  /** Real stores; `writeBudget` writes may land on the edge collection, and any after that throws (a crash there). */
  async function world({ writeBudget = Infinity } = {}) {
    const db = client.db(`lin4758rail_${counter++}`);
    const edges = db.collection('account-workspaces');
    for (const spec of INDEX_SPECS.filter(s => s.collection === 'account-workspaces')) {
      await edges.createIndex(spec.keySpec, spec.options);
    }
    let landed = 0;
    const crashing = new Proxy(edges, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== 'function') return value;
        if (!WRITES.has(prop)) return value.bind(target);
        return async (...args) => {
          if (landed >= writeBudget) throw new Error(`simulated crash before ${prop}`);
          const result = await value.apply(target, args);
          landed += 1;
          return result;
        };
      }
    });
    const accountStore = new AccountStore({ collection: db.collection('accounts') });
    const binder = new AccountWorkspaceStore({ collection: crashing, logger: { error() {} } });
    const reader = new AccountWorkspaceStore({ collection: edges });
    const resolve = createRunControlsResolver({
      ownerCheck: createWorkspaceOwnerCheck({ accountWorkspaceStore: reader, accountStore }),
      ...storesFor({ keys: 'no key' }),
    });
    return { edges, accountStore, binder, resolve };
  }

  const railOf = (workspace, featureFlags) => renderRail({ urlKey: workspace.urlKey, workspaces: [workspace], featureFlags });

  test('a brand-new workspace: its first binder\'s flags say owner, and the rail draws Set up', async () => {
    const w = await world();
    const A = (await w.accountStore.createAccount())._id;
    const workspace = { id: `ws-${randomUUID()}`, urlKey: 'fresh-ws', name: 'Fresh' };

    await w.binder.bindAccountToWorkspace(A, workspace.id);
    const flags = await w.resolve({ workspace, accountId: A });

    assert.deepEqual(flags, { owner: true, runControls: false, runSetup: true });
    assert.match(railOf(workspace, flags), /data-testid="rail-setup"/);
  });

  test('a crash right after the first bind\'s write still leaves its binder with the owner\'s rail', async () => {
    const w = await world({ writeBudget: 1 });
    const A = (await w.accountStore.createAccount())._id;
    const workspace = { id: `ws-${randomUUID()}`, urlKey: 'crash-ws', name: 'Crash' };

    try { await w.binder.bindAccountToWorkspace(A, workspace.id); } catch { /* a crash may surface; the edge is what counts */ }
    assert.equal(await w.edges.countDocuments({ workspaceId: workspace.id }), 1, 'the bind\'s write landed');
    const flags = await w.resolve({ workspace, accountId: A });

    assert.equal(flags.owner, true, 'the first binder is the owner');
    assert.match(railOf(workspace, flags), /data-testid="rail-setup"/, 'the owner\'s Set up group is drawn');
  });

  test('a second binder is a member: no Set up', async () => {
    const w = await world();
    const A = (await w.accountStore.createAccount())._id;
    const B = (await w.accountStore.createAccount())._id;
    const workspace = { id: `ws-${randomUUID()}`, urlKey: 'shared-ws', name: 'Shared' };

    await w.binder.bindAccountToWorkspace(A, workspace.id);
    await w.binder.bindAccountToWorkspace(B, workspace.id);
    const flags = await w.resolve({ workspace, accountId: B });

    assert.deepEqual(flags, { owner: false, runControls: false, runSetup: false });
    assert.doesNotMatch(railOf(workspace, flags), /data-testid="rail-setup"/);
  });
});
