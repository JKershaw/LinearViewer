// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4696: a stored workspace that names a provider Harbour no longer registers fails closed.
//
// Removing the GitHub board provider leaves its name on whatever was stored before the removal: a session entry, a registry row
// and Connection referent the account restore reads, a secondary binding. The invariant: such a workspace never opens,
// and its stored credential is never handed to another provider. Before this change `getProviderForWorkspace` read
// any unknown name as Linear, so the leftover's token went to api.linear.app. The seeded name is a neutral
// `retired-provider`, so the test is "registered or not", never a list of retired names.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import '../../lib/providers/index.js';
import { getProviderForWorkspace, isRegisteredProvider, getAllProviders } from '../../lib/providers/registry.js';
import { REGISTRY_PROVIDERS } from '../../lib/workspace-store.js';
import { setLinearFetchImpl, getLinearFetchImpl } from '../../lib/linear-fetch.js';
import {
  dropUnregisteredProviderEntries,
  lostWorkspaces,
  resolveIssueBinding,
  getActiveWorkspace,
} from '../../lib/workspace.js';
import { createWorkspaceRestore, accountPageViewOf } from '../../lib/account-workspace-restore.js';
import { renderAccountHomePage } from '../../lib/render-account-home.js';

const RETIRED = 'retired-provider';
const SECRET = 'retired-installation-token-SECRET';

/** A session holding a leftover legacy entry with its own credential, a legacy Linear entry (no provider) and a Linear
 *  entry carrying a leftover secondary binding. */
function seededSession() {
  return {
    accountId: 'acct-1',
    activeWorkspaceId: 'ws-retired',
    workspaces: [
      {
        id: 'ws-retired', name: 'Old board', urlKey: 'old-board', provider: RETIRED, accessToken: SECRET,
        bindings: [{ provider: RETIRED, scope: 'org/1', credentials: { token: SECRET } }],
      },
      { id: 'ws-legacy', name: 'Legacy', urlKey: 'legacy', accessToken: 'lin_legacy' },
      {
        id: 'ws-linear', name: 'Linear', urlKey: 'linear-one', provider: 'linear', accessToken: 'lin_tok',
        bindings: [
          { provider: 'linear', scope: 'ws-linear', credentials: { token: 'lin_tok' } },
          { provider: RETIRED, scope: 'org/2', credentials: { token: SECRET } },
        ],
      },
    ],
  };
}

describe('LIN-4696: the Linear fallback is for an absent provider only', () => {
  test('a named, unregistered provider resolves to nothing; an absent one is still Linear', () => {
    assert.equal(isRegisteredProvider(RETIRED), false);
    assert.equal(getProviderForWorkspace({ provider: RETIRED }), undefined);
    assert.equal(getProviderForWorkspace({}).name, 'linear');
    assert.equal(getProviderForWorkspace(undefined).name, 'linear');
    assert.equal(getProviderForWorkspace({ provider: 'github' }).name, 'github');
  });

  describe('the read seam sends nothing anywhere for a leftover workspace', () => {
    const calls = [];
    let previousLinear;
    let previousFetch;
    before(() => {
      previousLinear = getLinearFetchImpl();
      previousFetch = globalThis.fetch;
      const record = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      setLinearFetchImpl(record);
      globalThis.fetch = record;
    });
    after(() => {
      setLinearFetchImpl(previousLinear);
      globalThis.fetch = previousFetch;
    });

    test('resolving and reading the active source fails closed, with no request and no token sent', async () => {
      const workspace = seededSession().workspaces[0];
      const { provider, callScope } = resolveIssueBinding(workspace);
      assert.equal(provider, undefined, 'a leftover workspace must not resolve to a live provider');
      await assert.rejects(async () => provider.fetchProjects(callScope));
      assert.equal(calls.length, 0, `no request may leave; saw ${calls.map(c => c.url).join(', ')}`);
      for (const call of calls) assert.ok(!JSON.stringify(call.init).includes(SECRET));
    });
  });
});

describe('LIN-4696: a session entry naming an unregistered provider leaves the session', () => {
  test('the leftover entry goes to the lost list, a leftover secondary binding is dropped, the rest is untouched', () => {
    const session = seededSession();
    const dropped = dropUnregisteredProviderEntries(session);
    assert.deepEqual(dropped, ['old-board']);
    assert.deepEqual(session.workspaces.map(w => w.id), ['ws-legacy', 'ws-linear']);
    assert.equal(getActiveWorkspace(session).id, 'ws-legacy', 'the active pointer moves off the dropped entry');
    assert.deepEqual(session.workspaces[1].bindings.map(b => b.provider), ['linear']);
    const lost = lostWorkspaces(session);
    assert.deepEqual(lost.map(e => [e.urlKey, e.provider]), [['old-board', RETIRED]]);
    assert.ok(!JSON.stringify(lost).includes(SECRET), 'the lost list carries no credential');
    assert.ok(!JSON.stringify(session.workspaces).includes(SECRET), 'no leftover credential stays in the session');
  });

  test('a session with nothing unregistered is left exactly as it was', () => {
    const session = seededSession();
    session.workspaces.shift();
    session.workspaces[1].bindings.pop();
    session.activeWorkspaceId = 'ws-linear';
    const before = JSON.stringify(session);
    assert.deepEqual(dropUnregisteredProviderEntries(session), []);
    assert.equal(JSON.stringify(session), before);
  });

  test('the account page shows the dropped entry as a Reconnect line with Dismiss and no Connect, and still renders', () => {
    const session = seededSession();
    dropUnregisteredProviderEntries(session);
    const view = accountPageViewOf(session);
    assert.deepEqual(view.reconnect.map(r => r.urlKey), ['old-board']);
    const html = renderAccountHomePage({ emails: ['a@example.com'], ...view });
    assert.match(html, /data-testid="account-home-reconnect-old-board"/);
    assert.match(html, /data-testid="account-home-reconnect-dismiss-old-board"/);
    assert.doesNotMatch(html, /account-home-reconnect-go-old-board/);
    assert.ok(!html.includes(SECRET));
  });
});

describe('LIN-4696: the account restore never rebuilds a workspace of an unregistered provider', () => {
  function restoreWith({ rows, referents }) {
    return createWorkspaceRestore({
      accountStore: { resolveCanonicalAccountId: async (id) => id, listMergedAccounts: async () => [], listEmailIdentities: async () => ['a@example.com'] },
      accountWorkspaceStore: { listEdgesForAccounts: async () => rows.map(r => ({ workspaceId: r.id })) },
      workspaceStore: { getRegistryEntriesByIds: async () => new Map(rows.map(r => [r.id, r])) },
      readAccountReferents: async () => [{ connectionId: 'conn-1', referents }],
      logger: { error() {} },
    });
  }

  test('a registry row naming it is a Reconnect line; a registered row whose only referent names it is too', async () => {
    const restore = restoreWith({
      rows: [
        { id: 'ws-retired', urlKey: 'old-board', provider: RETIRED },
        { id: 'ws-linear', urlKey: 'linear-two', provider: 'linear' },
        { id: 'ws-ok', urlKey: 'linear-ok', provider: 'linear' },
      ],
      referents: [
        { urlKey: 'old-board', provider: RETIRED, scope: 'org/1' },
        { urlKey: 'linear-two', provider: RETIRED, scope: 'org/2' },
        { urlKey: 'linear-ok', provider: 'linear', scope: 'ws-ok' },
      ],
    });
    const read = await restore.readAccountWorkspaces('acct-1');
    assert.equal(read.ok, true);
    assert.deepEqual(read.restorable.map(w => w.urlKey), ['linear-ok']);
    assert.deepEqual(read.reconnect.map(r => r.urlKey).sort(), ['linear-two', 'old-board']);

    const session = { accountId: 'acct-1', workspaces: [] };
    const result = await restore.reconcile(session);
    assert.deepEqual(result.added, ['linear-ok']);
    assert.ok(session.workspaces.every(w => w.provider !== RETIRED));
    assert.ok(session.workspaces.every(w => (w.bindings || []).every(b => b.provider !== RETIRED)));
  });

  // The row guard's own witness: the referent guard cannot catch this row, because its referent names a REGISTERED
  // provider. Without the row guard connectionEntry would restore it as a github workspace (it takes provider from
  // the binding), so a retired row would reopen under another provider.
  test('a registry row naming it is a Reconnect line even when its urlKey has a referent of a registered provider', async () => {
    const restore = restoreWith({
      rows: [{ id: 'ws-mixed', urlKey: 'mixed', provider: RETIRED }],
      referents: [{ urlKey: 'mixed', provider: 'github', scope: 'o/r' }],
    });
    const read = await restore.readAccountWorkspaces('acct-1');
    assert.equal(read.ok, true);
    assert.deepEqual(read.restorable.map(w => w.urlKey), []);
    assert.deepEqual(read.reconnect.map(r => r.urlKey), ['mixed']);
  });
});

describe('LIN-4696: the registry list of stored provider kinds is the registered providers', () => {
  // REGISTRY_PROVIDERS decides which urlKey registry rows may be written; no other test pinned it, so a removed
  // provider could stay valid there unnoticed. This makes the next removal fail here until the list follows.
  test('REGISTRY_PROVIDERS equals the registered provider names', () => {
    assert.deepEqual([...REGISTRY_PROVIDERS].sort(), getAllProviders().map(p => p.name).sort());
  });
});
