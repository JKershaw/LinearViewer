// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4701 close-out witnesses (review and blind-read findings to close-out on PR #2625).
 *
 *   - Dismiss on a Reconnect line is the same act as removing the workspace: a lost entry whose Connection was kept
 *     loses its proxy token, owner credentials and Connection referent (finding-e87fdc3c).
 *   - Settings › Sources' remove ask tells the truth about the last workspace, through the real settings route that
 *     reads the account's emails (finding-9d46db3c, finding-4dc089b0).
 *   - What one reconcile reads, and that two page loads inside a minute reconcile once (finding-dca3cec9, D3).
 *
 * (The same-account carry of the lost list at the four regenerate sites, finding-993c6b81, is witnessed beside each
 * site's own driver: tests/unit/regenerate-survival.test.js for Linear, GitHub and the email confirm, and
 * tests/unit/lin-1890-jira-entry-layer.test.js for Jira.)
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4701-close-out.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSettingsRouter } from '../../routes/settings.js';
import { WorkspaceChangeLogStore } from '../../lib/workspace-change-log.js';
import { WorkspaceHaltStore } from '../../lib/workspace-halt.js';
import { getWorkspaceFeatures, setWorkspaceFeature, resolveWorkspaceModel } from '../../lib/workspace-preferences.js';
import { projectLegacy } from '../../lib/model-routing.js';
import { getProvider, getProviderForWorkspace } from '../../lib/providers/registry.js';
import '../../lib/providers/index.js';
import { memoryCollection, routingFixture } from './helpers/routing-fakes.js';
import { startEmailAuthHarness, tokenFromOutbox } from '../fixtures/email-auth-harness.js';
import { createWorkspaceRestore } from '../../lib/account-workspace-restore.js';
import { createAccountReferentReader } from '../../lib/connection-credential.js';
import { createWorkspaceRemovalRevoker } from '../../lib/workspace-removal-revocation.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { DispatchTokenStore } from '../../lib/dispatch-tokens.js';
import { TaskShareStore } from '../../lib/task-share-store.js';
import * as ws from '../../lib/workspace.js';
import { workspaceTokenCacheKey } from '../../lib/workspace-token-cache.js';

const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
const HOUR = 3600_000;

async function sessionOf(browser) {
  const res = await browser.get('/__test/session', { headers: { Accept: 'application/json' } });
  return JSON.parse(res.text);
}

async function emailAccount(stores, email) {
  const account = await stores.accountStore.createAccount();
  await stores.accountStore.linkIdentity(account._id, 'email', email);
  return account._id;
}

async function seedConnectionWorkspace(stores, accountId, { provider, urlKey, workspaceId = `ws-${urlKey}`, scope = `scope-${urlKey}`, unitId = scope }) {
  await stores.accountWorkspaceStore.bindAccountToWorkspace(accountId, workspaceId);
  await stores.workspaceStore.registerWorkspace({ id: workspaceId, urlKey, provider });
  const credentials = { token: `tok-${urlKey}`, tokenExpiresAt: Date.now() + HOUR };
  assert.ok(await stores.connectionStore.link(accountId, provider, unitId, credentials, { urlKey, provider, scope }));
  return { workspaceId, connectionId: `${accountId}::${provider}::${unitId}` };
}

async function signInByEmail(harness, email) {
  const browser = harness.browser();
  await browser.requestLink(email);
  const t = tokenFromOutbox(harness.transport, email);
  const { nonce } = await browser.openConfirm(t);
  const res = await browser.confirm(t, nonce);
  assert.equal(res.status, 302, `confirm redirects: ${res.text.slice(0, 200)}`);
  return browser;
}

describe('LIN-4701 close-out: Dismiss ends what the person made for the workspace (finding-e87fdc3c)', () => {
  let harness, proxy, dispatch, shares;
  const evicted = [];
  const restoreRead = { fail: false };
  before(async () => {
    // The revoker is built over real stores on the harness's own database, as server.js builds it; the harness mounts
    // the real email routes with it.
    let revoker;
    harness = await startEmailAuthHarness({
      restore: true,
      emailRoutes: {
        revokeWorkspaceArtifacts: (args) => revoker.revoke(args),
        // The cache eviction, recorded: every key evicted, in order.
        evictWorkspaceToken: (key) => evicted.push(key),
        // The harness's own restore, with a switch that makes the account read fail.
        workspaceRestore: new Proxy({}, {
          get: (_t, prop) => (prop === 'readAccountWorkspaces' && restoreRead.fail
            ? () => Promise.resolve({ ok: false })
            : (...args) => harness.stores.workspaceRestore[prop](...args)),
        }),
      },
      mount: (app) => {
        // A harness-only stand-in for the credential failure that puts a workspace on the lost list.
        app.post('/__test/lose-workspace', async (req, res) => {
          ws.removeWorkspace(req.session, req.body.workspaceId, 'lost');
          await ws.saveSession(req.session);
          res.json({ lost: ws.lostWorkspaces(req.session) });
        });
      },
    });
    const db = harness.db;
    proxy = new ProxyTokenStore({ collection: db.collection('proxy-tokens') });
    dispatch = new DispatchTokenStore({ collection: db.collection('dispatch-tokens') });
    shares = new TaskShareStore({ collection: db.collection('task_share_links') });
    revoker = createWorkspaceRemovalRevoker({
      proxyTokenStore: proxy, dispatchTokenStore: dispatch, taskShareStore: shares,
      workspaceOwnerCheck: async () => ({ status: 'not-owner' }),
      resolveCanonicalAccountId: (id) => harness.stores.accountStore.resolveCanonicalAccountId(id),
    });
  });
  after(async () => { await harness?.close(); });

  // D13 (lib/connection-lifecycle.js): only refresh-token kinds (Linear, Jira) are ever released; a GitHub Connection is
  // retained on every removal, `POST /workspace/:urlKey/remove` included. Dismiss does the same, no more and no less.
  for (const { provider, scope, unitId, connectionGoes } of [
    { provider: 'linear', scope: 'org-1', unitId: 'org-1', connectionGoes: true },
    { provider: 'github', scope: 'acme/repo', unitId: '4242', connectionGoes: false },
  ]) {
    test(`a lost ${provider} entry with its Connection kept: Dismiss revokes the keys and owner credentials${connectionGoes ? ' and releases the Connection referent' : ' (a GitHub Connection is retained, as on removal)'}`, async () => {
      const s = harness.stores;
      const urlKey = `co-${provider}`;
      const email = `co-dismiss-${provider}@x.io`;
      const A = await emailAccount(s, email);
      const { workspaceId, connectionId } = await seedConnectionWorkspace(s, A, { provider, urlKey, scope, unitId });
      const browser = await signInByEmail(harness, email);
      assert.deepEqual((await sessionOf(browser)).workspaces.map(w => w.urlKey), [urlKey]);

      // The person's own artifacts for the workspace, and an owner credential row.
      const token = await proxy.createToken(urlKey, { label: 'mine', createdBy: A, scope: 'readWrite' });
      const dispatchToken = await dispatch.createToken(urlKey, 'mine', A);
      const other = await proxy.createToken('co-other', { label: 'other workspace', createdBy: A, scope: 'readWrite' });
      assert.ok(await s.ownerCredentialStore.put(A, urlKey, { provider, scope, token: 'owner-tok', tokenExpiresAt: Date.now() + HOUR }));
      assert.ok(await s.ownerCredentialStore.get(A, urlKey, provider), 'precondition: the owner credential is there');

      // The credential failure that keeps the Connection: dropped as lost.
      const lost = JSON.parse((await browser.post('/__test/lose-workspace', { workspaceId })).text).lost;
      assert.deepEqual(lost.map(e => e.urlKey), [urlKey]);
      assert.ok(await s.connectionStore.readConnectionById(connectionId), 'precondition: the Connection is kept');
      assert.ok(await proxy.validateToken(token.token), 'precondition: the key still resolves');

      evicted.length = 0;
      const dismissed = await browser.post('/account/workspaces/dismiss', { workspaceId, urlKey }, SAME_ORIGIN);
      assert.equal(dismissed.status, 302);

      assert.ok(evicted.includes(workspaceTokenCacheKey(urlKey, A)) && evicted.includes(workspaceTokenCacheKey(urlKey)),
        `the cached token is evicted under both keys of the pair: ${JSON.stringify(evicted)}`);
      assert.equal(await proxy.validateToken(token.token), null, 'the proxy token no longer resolves');
      assert.equal(await dispatch.validateToken(dispatchToken.token), null, 'nor does the Simple Dispatcher key');
      assert.ok(await proxy.validateToken(other.token), "another workspace's key is untouched");
      assert.equal(await s.ownerCredentialStore.get(A, urlKey, provider), null, 'no owner credential for (account, urlKey)');
      const referents = (await s.connectionStore.readConnectionReferents(urlKey)).flatMap(c => c.referents).filter(r => r.urlKey === urlKey);
      if (connectionGoes) {
        assert.deepEqual(referents, [], 'the Connection no longer lists the urlKey');
        assert.equal(await s.connectionStore.readConnectionById(connectionId), null, 'it was the last referent: the Connection goes too');
      } else {
        assert.ok(await s.connectionStore.readConnectionById(connectionId), 'D13: a GitHub Connection is retained');
      }
      assert.deepEqual(ws.lostWorkspaces(await sessionOf(browser)), [], 'and it leaves the lost list');
    });
  }

  test('an unreadable account refuses before the mark: 500, the edge is not marked, nothing is revoked, the lost entry stays', async () => {
    const s = harness.stores;
    const email = 'co-dismiss-unreadable@x.io';
    const A = await emailAccount(s, email);
    const { workspaceId, connectionId } = await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'co-unreadable', scope: 'org-u', unitId: 'org-u' });
    const browser = await signInByEmail(harness, email);
    const token = await proxy.createToken('co-unreadable', { label: 'mine', createdBy: A, scope: 'readWrite' });
    await browser.post('/__test/lose-workspace', { workspaceId });

    evicted.length = 0;
    restoreRead.fail = true;
    let refused;
    try {
      refused = await browser.post('/account/workspaces/dismiss', { workspaceId, urlKey: 'co-unreadable' }, SAME_ORIGIN);
    } finally {
      restoreRead.fail = false;
    }
    assert.equal(refused.status, 500);
    assert.match(refused.text, /Nothing was changed; please try again\./);
    const edge = (await s.accountWorkspaceStore.listEdgesForAccounts([A])).find(e => e.workspaceId === workspaceId);
    assert.ok(edge && !edge.removedAt, 'the edge is NOT marked removed');
    assert.ok(await s.connectionStore.readConnectionById(connectionId), 'the Connection is untouched');
    assert.ok(await proxy.validateToken(token.token), 'the key still resolves');
    assert.deepEqual(evicted, [], 'nothing evicted');
    assert.deepEqual(ws.lostWorkspaces(await sessionOf(browser)).map(e => e.urlKey), ['co-unreadable'], 'still on the lost list, so the person can try again');

    // And the retry, once the account reads again, completes the Dismiss.
    const retried = await browser.post('/account/workspaces/dismiss', { workspaceId, urlKey: 'co-unreadable' }, SAME_ORIGIN);
    assert.equal(retried.status, 302);
    assert.equal(await s.connectionStore.readConnectionById(connectionId), null, 'the retry releases the Connection');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Settings › Sources' remove ask, through the real settings route (finding-9d46db3c, finding-4dc089b0)
// ---------------------------------------------------------------------------------------------------------------
describe('LIN-4701 close-out: the Sources remove ask says what the route will do with the last workspace', () => {
  let server, base, fx, state;
  const only = { id: 'ws-alpha', urlKey: 'alpha', name: 'Alpha', provider: 'linear', bindings: [] };
  const ask = (html) => {
    const at = html.indexOf('data-testid="settings-workspace-remove"');
    assert.ok(at >= 0, 'the remove ask is on the Sources page');
    return html.slice(at, html.indexOf('</details>', at));
  };

  before(async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    const workspaceFromUrl = (req, _res, next) => {
      req.workspace = { urlKey: 'alpha', id: 'ws-alpha', name: 'Alpha', provider: 'local', bindings: [] };
      req.session = { accountId: 'acct-1', workspaces: state.workspaces };
      next();
    };
    app.use((req, res, next) => {
      createSettingsRouter({
        workspaceFromUrl,
        getOpenRouterSource: () => null,
        getDeployInfo: () => ({}),
        userPreferencesStore: { getOpenRouterConsent: async () => null },
        workspacePreferencesStore: fx.preferencesStore,
        llmCallLogStore: { listInHorizon: async () => [] },
        promptTraceStore: { summarizeProviderContext: async () => ({}) },
        // The account's own emails, read fresh by the route: the answer the ask depends on.
        accountStore: { listEmailIdentities: async () => state.emails },
        requestFeatureFlags: async () => ({}),
        resolveWorkspaceModel, getWorkspaceFeatures, setWorkspaceFeature, projectLegacy,
        getModelCatalog: async () => [],
        shouldMockAi: () => true,
        suggestedModels: () => [],
        getProvider, getProviderForWorkspace,
        getBindingsForWorkspace: () => [],
        getBindingCredentials: () => ({}),
        isActiveBinding: () => false,
        dispatchPresetsStore: null,
        proxyTokenStore: { listTokens: async () => [] },
        dispatchTokenStore: { listTokens: async () => [] },
        proxyEventStore: null,
        workspaceHaltStore: new WorkspaceHaltStore({ collection: memoryCollection() }),
        workspaceChangeLogStore: new WorkspaceChangeLogStore({ collection: memoryCollection(), resolveActorName: async () => null }),
        modelRoutingStore: fx.routingStore,
        workspaceOwnerCheck: async () => ({ status: 'owner' }),
      })(req, res, next);
    });
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => {
    fx = routingFixture();
    state = { emails: [], workspaces: [only] };
  });

  const sources = async () => {
    const res = await fetch(`${base}/workspace/alpha/settings/sources`);
    assert.equal(res.status, 200);
    return ask(await res.text());
  };

  test('the only workspace, the account has an email: you stay signed in, on your account page', async () => {
    state.emails = ['me@x.io'];
    const text = await sources();
    assert.match(text, /you stay signed in, on your account page/);
    assert.doesNotMatch(text, /signed out too/);
  });

  test('the only workspace, the account has no email: you are signed out too', async () => {
    state.emails = [];
    const text = await sources();
    assert.match(text, /so you are signed out too/);
    assert.doesNotMatch(text, /stay signed in/);
  });

  test('one of several workspaces: neither last-workspace sentence, whatever the account has', async () => {
    state.workspaces = [only, { id: 'ws-beta', urlKey: 'beta', name: 'Beta', provider: 'linear', bindings: [] }];
    for (const emails of [['me@x.io'], []]) {
      state.emails = emails;
      const text = await sources();
      assert.match(text, /your other workspaces are not affected/);
      assert.doesNotMatch(text, /signed out too|stay signed in/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The cost of the reconcile (finding-dca3cec9, D3 of plan-38a81de8)
// ---------------------------------------------------------------------------------------------------------------
describe('LIN-4701 close-out: what a reconcile reads, and how often', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({}); });
  after(async () => { await harness?.close(); });

  /** The real stores behind a counting proxy: one tally per `store.method`, every call counted. */
  function counted(stores) {
    const calls = {};
    const wrap = (name, store) => new Proxy(store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args) => {
          calls[`${name}.${String(prop)}`] = (calls[`${name}.${String(prop)}`] || 0) + 1;
          return value.apply(target, args);
        };
      },
    });
    const accountStore = wrap('accountStore', stores.accountStore);
    const accountWorkspaceStore = wrap('accountWorkspaceStore', stores.accountWorkspaceStore);
    const workspaceStore = wrap('workspaceStore', stores.workspaceStore);
    const connectionStore = wrap('connectionStore', stores.connectionStore);
    const restore = createWorkspaceRestore({
      accountStore, accountWorkspaceStore, workspaceStore,
      readAccountReferents: createAccountReferentReader({
        connectionStore,
        resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
      }),
    });
    return { calls, restore };
  }

  async function accountWith(count, email) {
    const s = harness.stores;
    const A = await emailAccount(s, email);
    for (let i = 0; i < count; i++) {
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: `${email.split('@')[0]}-${i}` });
    }
    return A;
  }

  test('one reconcile of a one-account group makes one batched read of each kind, however many workspaces it holds', async () => {
    const tallies = [];
    for (const [count, email] of [[1, 'cost-one@x.io'], [6, 'cost-six@x.io']]) {
      const A = await accountWith(count, email);
      const { calls, restore } = counted(harness.stores);
      const session = { accountId: A, workspaces: [] };
      const result = await restore.reconcile(session);
      assert.equal(result.added.length, count, 'every workspace restored');
      tallies.push({ count, calls });
    }
    const batched = ['accountWorkspaceStore.listEdgesForAccounts', 'workspaceStore.getRegistryEntriesByIds', 'connectionStore.readConnectionsByAccountPrefix', 'accountStore.listEmailIdentities'];
    for (const key of batched) {
      assert.equal(tallies[0].calls[key], 1, `${key}: once for one workspace`);
      assert.equal(tallies[1].calls[key], 1, `${key}: still once for six`);
    }
    // The only per-row work is the canonical-account check on each Connection row the group's prefix read returns.
    assert.equal(tallies[1].calls['accountStore.resolveCanonicalAccountId'] - tallies[0].calls['accountStore.resolveCanonicalAccountId'] <= 5, true,
      'at most one canonical-account lookup per additional Connection row');
    // No read of a registry or edge per workspace.
    assert.equal(Object.keys(tallies[1].calls).some(k => /^(workspaceStore|accountWorkspaceStore)\./.test(k) && !batched.includes(k) && !k.endsWith('resolveAccountGroup')), false,
      `no per-workspace store read: ${JSON.stringify(tallies[1].calls)}`);
  });

  test('two HTML page loads inside a minute reconcile once; the next minute reconciles again', async () => {
    const A = await accountWith(2, 'cost-throttle@x.io');
    let reads = 0;
    const clock = { ms: Date.now() };
    const middleware = createWorkspaceRestore({
      accountStore: harness.stores.accountStore,
      accountWorkspaceStore: harness.stores.accountWorkspaceStore,
      workspaceStore: harness.stores.workspaceStore,
      readAccountReferents: async () => { reads += 1; return []; },
      now: () => clock.ms,
    }).reconcileMiddleware();
    const session = { accountId: A, workspaces: [] };
    const pageLoad = async (afterMs) => {
      clock.ms = t0 + afterMs;
      await middleware({ method: 'GET', get: () => 'text/html', session }, {}, () => {});
    };
    const t0 = clock.ms;
    await pageLoad(0);
    await pageLoad(1_000);
    await pageLoad(59_000);
    assert.equal(reads, 1, "three loads inside the minute: one read of the account's Connections");
    await pageLoad(61_000);
    assert.equal(reads, 2, 'a load after the minute reads again');
    // A request that is not an HTML page navigation never reconciles.
    clock.ms = t0 + 200_000;
    await middleware({ method: 'GET', get: () => 'application/json', session }, {}, () => {});
    await middleware({ method: 'POST', get: () => 'text/html', session }, {}, () => {});
    assert.equal(reads, 2, 'a JSON GET and a POST do not reconcile');
  });
});
