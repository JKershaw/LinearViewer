// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4700 (piece 1 of LIN-4652, D2 of plan-38a81de8): a removed edge counts for the edge's six other readers exactly
 * as a live one does.
 *
 * Removal marks the account-workspace edge (`removedAt`) instead of deleting it, because these readers count a present
 * edge and are tuned to that; deleting would move a workspace's owner, its foreign-holder answer and the abandoned
 * sweep on every removal. Each case below drives the real reader over the real AccountWorkspaceStore on MangoDB
 * (tests/fixtures/mango-tmpdir.js), takes its answer with the edge live, marks the edge removed through
 * `markRemovedForGroup` (what `POST /workspace/:urlKey/remove` calls), and asserts the same answer. Each also pins
 * the answer itself, and a control without the edge shows the edge is what decides it, so no case passes vacuously.
 *
 * The readers' own test files stay as they are (the ticket: "the six other edge readers' tests stay green
 * untouched"); these are the one new removed-edge case each.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4700-removed-edge-readers.test.js
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { LocalStore } from '../../lib/local-store.js';
import { checkWorkspaceOwner } from '../../lib/workspace-owner.js';
import { createListWorkspacePeople } from '../../lib/workspace-people.js';
import { getUnattendedOpenRouterKey } from '../../lib/openrouter-key-resolver.js';
import { createWorkspaceUrlKeyResolver } from '../../lib/workspace-urlkey.js';
import { sweepAbandonedLocalAccounts, ABANDONED_LOCAL_GRACE_MS } from '../../lib/abandoned-local-accounts.js';
import { establishAccount } from '../../lib/account-session.js';
import { recordWorkspace } from '../../lib/workspace-registry.js';
import { starterSeed } from '../../lib/starter-seed.js';
import { upsertWorkspace, linkProvider } from '../../lib/workspace.js';
import { writeSessionRow } from '../../lib/session-codec.js';

const harness = createMangoTmpdir('lin-4700-readers-');
before(() => harness.connect());
after(() => harness.close());

const quiet = { log() {}, warn() {}, error() {}, info() {} };

let db, accountStore, accountWorkspaceStore;
beforeEach(() => {
  db = harness.freshDb();
  accountStore = new AccountStore({ collection: db.collection('accounts') });
  accountWorkspaceStore = new AccountWorkspaceStore({ collection: db.collection('account-workspaces'), logger: quiet });
});

const newAccount = async () => (await accountStore.createAccount())._id;
const markRemoved = (accountId, workspaceId) => accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId, workspaceId });
async function assertMarked(accountId, workspaceId) {
  const edge = await db.collection('account-workspaces').findOne({ accountId, workspaceId });
  assert.ok(edge?.removedAt instanceof Date, 'precondition: the edge carries the removal mark');
}

describe('a removed edge counts exactly as before, for each of the six other readers', () => {
  test('1. getWorkspaceOwnerAccountId: the owner of a removed workspace is still its owner', async () => {
    const owner = await newAccount();
    const member = await newAccount();
    await accountWorkspaceStore.bindAccountToWorkspace(owner, 'W');
    await accountWorkspaceStore.bindAccountToWorkspace(member, 'W');
    const live = await accountWorkspaceStore.getWorkspaceOwnerAccountId('W', accountStore);
    assert.equal(live, owner);

    await markRemoved(owner, 'W');
    await assertMarked(owner, 'W');

    assert.equal(await accountWorkspaceStore.getWorkspaceOwnerAccountId('W', accountStore), live);
    assert.equal(await accountWorkspaceStore.getWorkspaceOwnerAccountId('NO-EDGE', accountStore), null, 'control: no edge, no owner');
  });

  test('2. lib/workspace-people.js: a member whose edge is removed is still listed', async () => {
    const alice = await newAccount();
    await accountStore.linkIdentity(alice, 'linear', 'user-alice', {}, { name: 'Alice' });
    await accountWorkspaceStore.bindAccountToWorkspace(alice, 'W');
    const workspaceStore = { async getWorkspaceByUrlKey(urlKey) { return urlKey === 'acme' ? { id: 'W', provider: 'linear' } : urlKey === 'empty' ? { id: 'NO-EDGE', provider: 'linear' } : null; } };
    const listPeople = createListWorkspacePeople({ workspaceStore, accountStore, accountWorkspaceStore });
    const live = await listPeople('acme');
    assert.deepEqual(live, [{ accountId: alice, name: 'Alice', trackerUserId: 'user-alice' }]);

    await markRemoved(alice, 'W');
    await assertMarked(alice, 'W');

    assert.deepEqual(await listPeople('acme'), live);
    assert.deepEqual(await listPeople('empty'), [], 'control: no edge, nobody listed');
  });

  test('3. lib/openrouter-key-resolver.js: the urlKey tier still finds the consented owner through a removed edge', async () => {
    const owner = await newAccount();
    await accountWorkspaceStore.bindAccountToWorkspace(owner, 'W');
    const userPreferencesStore = {
      async getOpenRouterApiKey(id) { return id === owner ? 'sk-or-v1-owner' : null; },
      async getOpenRouterConsent(id) { return id === owner ? '2026-08-01T00:00:00.000Z' : null; },
    };
    const sessionsCollection = { find: () => ({ toArray: async () => [{ session: JSON.stringify({ workspaces: [{ id: 'W', urlKey: 'acme' }, { id: 'NO-EDGE', urlKey: 'empty' }] }) }] }) };
    const deps = { userPreferencesStore, sessionsCollection, accountWorkspaceStore, accountStore };
    const live = await getUnattendedOpenRouterKey(deps, { urlKey: 'acme' });
    assert.equal(live, 'sk-or-v1-owner');

    await markRemoved(owner, 'W');
    await assertMarked(owner, 'W');

    assert.equal(await getUnattendedOpenRouterKey(deps, { urlKey: 'acme' }), live);
    const origWarn = console.warn; const origLog = console.log; console.warn = () => {}; console.log = () => {};
    try {
      assert.equal(await getUnattendedOpenRouterKey(deps, { urlKey: 'empty' }), null, 'control: no edge, no key');
    } finally { console.warn = origWarn; console.log = origLog; }
  });

  test('4. hasForeignHolder (lib/workspace-urlkey.js): a holder with a removed edge to W is still not foreign', async () => {
    const alice = await newAccount();
    const bob = await newAccount();
    await accountWorkspaceStore.bindAccountToWorkspace(bob, 'org-1');
    const resolve = createWorkspaceUrlKeyResolver({
      findUrlKeyHolders: async (key) => (key === 'acme' ? [{ accountId: bob }] : []),
      listAccountsForWorkspace: (workspaceId) => accountWorkspaceStore.listAccountsForWorkspace(workspaceId),
      resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
    });
    const linear = (W) => resolve({ arm: 'linear', provider: 'linear', scope: W, workspaceId: W, ids: { orgKey: 'acme' }, session: { accountId: alice, workspaces: [] } });
    const live = await linear('org-1');
    assert.deepEqual(live, { urlKey: 'acme', source: 'derived' });

    await markRemoved(bob, 'org-1');
    await assertMarked(bob, 'org-1');

    assert.deepEqual(await linear('org-1'), live);
    assert.deepEqual((await linear('org-2')).refused, { reason: 'foreign-holder' }, 'control: no edge to W, Bob is foreign');
  });

  test('5. the owner check behind lib/connection-credential.js (checkWorkspaceOwner): a removed owner edge still answers owner', async () => {
    const owner = await newAccount();
    const other = await newAccount();
    await accountWorkspaceStore.bindAccountToWorkspace(owner, 'W');
    const check = (accountId, workspaceId = 'W') => checkWorkspaceOwner({ workspaceId, accountId }, { accountWorkspaceStore, accountStore });
    const live = [await check(owner), await check(other)];
    assert.deepEqual(live, [{ status: 'owner' }, { status: 'not-owner' }]);

    await markRemoved(owner, 'W');
    await assertMarked(owner, 'W');

    assert.deepEqual([await check(owner), await check(other)], live);
    assert.deepEqual(await check(owner, 'NO-EDGE'), { status: 'no-owner' }, 'control: no edge, no owner');
  });

  test('6. rule 3 of lib/abandoned-local-accounts.js: another account\'s removed edge to its workspace still keeps it', async () => {
    const stores = {
      workspaceStore: new WorkspaceStore({ collection: db.collection('workspaces') }),
      localStore: new LocalStore({ collection: db.collection('local-issues') }),
    };
    // What `POST /workspace/new` writes (as tests/unit/lin-4686-abandoned-local-accounts.test.js makes it), with an
    // expired session, so only rule 3 can keep the account.
    async function makeLocalAccount() {
      const urlKey = `local-${randomBytes(4).toString('hex')}`;
      const workspace = { id: randomUUID(), name: 'local', urlKey, addedAt: Date.now() };
      linkProvider(workspace, 'local', urlKey, { token: urlKey, tokenExpiresAt: Number.MAX_SAFE_INTEGER });
      const session = {};
      upsertWorkspace(session, workspace);
      session.activeWorkspaceId = workspace.id;
      assert.ok((await establishAccount(session, accountStore, accountWorkspaceStore, 'local', urlKey, {}, workspace.id)).ok);
      await recordWorkspace(stores.workspaceStore, workspace, { logger: quiet });
      await stores.localStore.seed(urlKey, starterSeed(urlKey));
      await writeSessionRow(db.collection('sessions'), `sid-${randomUUID()}`, session, { expires: new Date(Date.now() - 1000) });
      return { accountId: session.accountId, workspaceId: workspace.id };
    }
    const kept = await makeLocalAccount();
    const swept = await makeLocalAccount();
    const other = await newAccount();
    await accountWorkspaceStore.bindAccountToWorkspace(other, kept.workspaceId);
    await markRemoved(other, kept.workspaceId);
    await assertMarked(other, kept.workspaceId);

    const result = await sweepAbandonedLocalAccounts({ db, now: new Date(Date.now() + ABANDONED_LOCAL_GRACE_MS + 60 * 60 * 1000) });

    assert.deepEqual(result.swept, [swept.accountId], 'control: the account no one else has an edge to is swept');
    assert.equal(await db.collection('accounts').countDocuments({ _id: kept.accountId }), 1, 'the removed edge still reaches it, as a live one does');
  });
});
