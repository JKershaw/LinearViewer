// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4701 (piece 2 of LIN-4652, plan-38a81de8 D1-D4, D8-D10): the workspace list is rebuilt from the account on every
 * device, and `/account` is the account page.
 *
 * The plan's witnesses, through the REAL routes over real express-session and real MangoDB stores in a tmpdir (the
 * email-auth harness with `restore: true`, which mounts the restore exactly as server.js does):
 *   1. a removed workspace is not restored on another device or a fresh one; a live edge with nothing to open it with
 *      is a Reconnect line, and Dismiss ends it; re-adding brings it back; more than 10 are shown;
 *   2. a merged account's live Jira workspace (its Connection under the merged account's prefix) is restored and
 *      hydrates; its removed Linear one is not;
 *   3. with 11 restorable workspaces, a Linear add-source and `POST /workspace/new` for a 12th both succeed; a
 *      session-only legacy entry still stops at 10;
 *   6. two devices stay in step through the reconcile: add on one, it appears on the other; remove, it goes;
 *   8. a lost credential (the GitHub re-mint failure, `handleWorkspaceRemoval` with `deleteDurable` false) does not
 *      loop or sign an email account out; a definitive revocation shows Reconnect with no lost-list entry; removing the
 *      last workspace comes back neither restored nor Reconnect; the session is kept for an email account and destroyed
 *      as before otherwise. (The Linear 1754 arm is in tests/unit/lin-4672-credential-unreadable.test.js.)
 *   D9: after a merge confirm, the merged account's workspaces restore into the confirming session.
 * Witness 4 (a second browser uses a restored Linear and Jira workspace) is e2e: tests/e2e/lin-4701-restore.spec.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4701-restore-workspaces.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { startEmailAuthHarness, tokenFromOutbox } from '../fixtures/email-auth-harness.js';
import { createWorkspaceRoutes } from '../../routes/workspace.js';
import { createWorkspaceRestore, accountPageViewOf } from '../../lib/account-workspace-restore.js';
import { createAuthRoutes } from '../../routes/auth.js';
import { onAccountMerged } from '../../lib/connection-lifecycle.js';
import { hydrateSession } from '../../lib/connection-credential.js';
import * as ws from '../../lib/workspace.js';
import { mintFormNonce, WORKSPACE_NEW_NONCE_PURPOSE } from '../../lib/form-nonce.js';
import { withResolver } from './lin-3382-resolver-harness.js';
import { stampSeededOAuthState } from './helpers/oauth-state-seed.js';
import { workspaceReconcileDue, stampWorkspaceReconcile, WORKSPACE_RECONCILE_INTERVAL_MS } from '../../lib/session-codec.js';
import { frameViewer, renderPublicFrame, renderFrame } from '../../lib/components/frame.js';

const NONCE_SECRET = 'lin-4701-nonce-secret';
const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
const HOUR = 3600_000;

/** Mount the real workspace routes (remove, new) on the harness, as server.js does. */
function mountWorkspaceRoutes(app, stores) {
  app.use(createWorkspaceRoutes({
    accountStore: stores.accountStore,
    accountWorkspaceStore: stores.accountWorkspaceStore,
    ownerCredentialStore: stores.ownerCredentialStore,
    connectionStore: stores.connectionStore,
    workspaceStore: stores.workspaceStore,
    creationLimiter: (req, res, next) => next(),
    nonceSecret: NONCE_SECRET,
    ...withResolver(),
  }));
}

/** The session as JSON, read WITHOUT an HTML Accept so the read itself never reconciles. */
async function sessionOf(browser) {
  const res = await browser.get('/__test/session', { headers: { Accept: 'application/json' } });
  return JSON.parse(res.text);
}

const urlKeysOf = (session) => (session.workspaces || []).map(w => w.urlKey).sort();

async function emailAccount(stores, email) {
  const account = await stores.accountStore.createAccount();
  await stores.accountStore.linkIdentity(account._id, 'email', email);
  return account._id;
}

/** A connection-backed workspace the account holds: a live edge, its registry row, and a Connection naming it. */
async function seedConnectionWorkspace(stores, accountId, { provider, urlKey, workspaceId = `ws-${urlKey}`, scope = `scope-${urlKey}`, unitId = scope, token = `tok-${urlKey}` }) {
  await stores.accountWorkspaceStore.bindAccountToWorkspace(accountId, workspaceId);
  await stores.workspaceStore.registerWorkspace({ id: workspaceId, urlKey, provider });
  const credentials = provider === 'jira'
    ? { token, tokenExpiresAt: Date.now() + HOUR, authType: 'oauth', cloudId: `cloud-${urlKey}` }
    : { token, tokenExpiresAt: Date.now() + HOUR };
  assert.ok(await stores.connectionStore.link(accountId, provider, unitId, credentials, { urlKey, provider, scope }));
  return { workspaceId, connectionId: `${accountId}::${provider}::${unitId}` };
}

async function seedLocalWorkspace(stores, accountId, { urlKey, workspaceId = `ws-${urlKey}` }) {
  await stores.accountWorkspaceStore.bindAccountToWorkspace(accountId, workspaceId);
  await stores.workspaceStore.registerWorkspace({ id: workspaceId, urlKey, provider: 'local' });
  return { workspaceId };
}

/** Sign in by email through the real send and confirm routes; returns the browser and the confirm's redirect. */
async function signInByEmail(harness, email) {
  const browser = harness.browser();
  await browser.requestLink(email);
  const t = tokenFromOutbox(harness.transport, email);
  const { nonce } = await browser.openConfirm(t);
  const res = await browser.confirm(t, nonce);
  assert.equal(res.status, 302, `confirm redirects: ${res.text.slice(0, 200)}`);
  return { browser, location: res.location };
}

/** A minute passes for this browser: forget its reconcile stamp, then load a page. */
async function nextPage(browser, path = '/account') {
  await browser.post('/__test/reset-reconcile-stamp', {});
  return browser.get(path);
}

describe('LIN-4701: the workspace list is rebuilt from the account', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ restore: true, mount: mountWorkspaceRoutes }); });
  after(async () => { await harness?.close(); });

  // ---------------------------------------------------------------------------------------------------------------
  // Witness 1
  // ---------------------------------------------------------------------------------------------------------------
  describe('witness 1: removed is not restored; Reconnect and Dismiss; re-add; more than 10', () => {
    test('a fresh email sign-in restores every kind the account holds, connection-backed with no credential in the session', async () => {
      const s = harness.stores;
      const email = 'w1-restore@x.io';
      const A = await emailAccount(s, email);
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w1r-linear' });
      await seedConnectionWorkspace(s, A, { provider: 'jira', urlKey: 'w1r-jira' });
      await seedConnectionWorkspace(s, A, { provider: 'github', urlKey: 'w1r-github' });
      await seedLocalWorkspace(s, A, { urlKey: 'w1r-local' });

      const { browser, location } = await signInByEmail(harness, email);
      assert.match(location, /^\/workspace\/w1r-/, 'lands in a restored workspace, not the empty account page');
      const session = await sessionOf(browser);
      assert.equal(session.accountId, A);
      assert.deepEqual(urlKeysOf(session), ['w1r-github', 'w1r-jira', 'w1r-linear', 'w1r-local']);
      const linear = session.workspaces.find(w => w.urlKey === 'w1r-linear');
      assert.deepEqual(linear.bindings, [{ provider: 'linear', scope: 'scope-w1r-linear', connectionId: `${A}::linear::scope-w1r-linear` }]);
      assert.deepEqual(linear.activeBinding, { provider: 'linear', scope: 'scope-w1r-linear' });
      assert.equal(linear.accessToken, undefined, 'no credential is copied into the session');
      assert.equal(JSON.stringify(session).includes('tok-w1r-'), false, 'no token anywhere in the stored session');
      const local = session.workspaces.find(w => w.urlKey === 'w1r-local');
      assert.equal(ws.normalizeProvider(local), 'local');
      assert.equal(session.accountEmail, email, 'the band\'s email is on the session');
    });

    test('removed through the real route (each kind, the last one included) comes back neither restored nor as Reconnect, on any device', async () => {
      const s = harness.stores;
      const email = 'w1-remove@x.io';
      const A = await emailAccount(s, email);
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w1x-linear' });
      await seedConnectionWorkspace(s, A, { provider: 'jira', urlKey: 'w1x-jira' });
      await seedConnectionWorkspace(s, A, { provider: 'github', urlKey: 'w1x-github' });
      await seedLocalWorkspace(s, A, { urlKey: 'w1x-local' });

      const { browser: laptop } = await signInByEmail(harness, email);
      const { browser: phone } = await signInByEmail(harness, email);
      assert.equal((await sessionOf(phone)).workspaces.length, 4);

      for (const urlKey of ['w1x-linear', 'w1x-jira', 'w1x-github', 'w1x-local']) {
        const res = await laptop.post(`/workspace/${urlKey}/remove`, {});
        assert.equal(res.status, 302, `${urlKey} removed`);
      }
      // D10: the last removal kept the email account signed in, on its account page.
      const afterLast = await sessionOf(laptop);
      assert.equal(afterLast.accountId, A, 'still signed in');
      assert.deepEqual(afterLast.workspaces, []);

      for (const [label, browser] of [['laptop', laptop], ['phone', phone]]) {
        const page = await nextPage(browser);
        assert.equal(page.status, 200);
        assert.deepEqual(urlKeysOf(await sessionOf(browser)), [], `${label}: nothing restored`);
        assert.doesNotMatch(page.text, /account-home-reconnect/, `${label}: no Reconnect lines`);
      }
      const { browser: fresh, location } = await signInByEmail(harness, email);
      assert.equal(location, '/account');
      assert.deepEqual(urlKeysOf(await sessionOf(fresh)), [], 'a fresh device restores none');
      assert.doesNotMatch((await fresh.get('/account')).text, /account-home-reconnect/);
    });

    test('a live edge with nothing to open it with is a Reconnect line; Dismiss ends it on every device', async () => {
      const s = harness.stores;
      const email = 'w1-reconnect@x.io';
      const A = await emailAccount(s, email);
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w1c-live' });
      // A workspace from before Connections (or whose Connection a revocation released): edge and registry row only.
      await s.accountWorkspaceStore.bindAccountToWorkspace(A, 'ws-w1c-stale');
      await s.workspaceStore.registerWorkspace({ id: 'ws-w1c-stale', urlKey: 'w1c-stale', provider: 'linear' });

      const { browser } = await signInByEmail(harness, email);
      assert.deepEqual(urlKeysOf(await sessionOf(browser)), ['w1c-live']);
      const page = await browser.get('/account');
      assert.match(page.text, /data-testid="account-home-reconnect-w1c-stale"/);
      assert.match(page.text, /Reconnect w1c-stale/);
      assert.match(page.text, /data-testid="account-home-reconnect-go-w1c-stale"/, 'the provider\'s add-source sign-in');
      assert.match(page.text, /<form action="\/account\/workspaces\/dismiss" method="POST"[^]*?name="workspaceId" value="ws-w1c-stale"/);

      // Refused cross-site, and for a workspace the session holds.
      assert.equal((await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-w1c-stale', urlKey: 'w1c-stale' }, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
      assert.equal((await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-w1c-live', urlKey: 'w1c-live' }, SAME_ORIGIN)).status, 409);

      const dismissed = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-w1c-stale', urlKey: 'w1c-stale' }, SAME_ORIGIN);
      assert.equal(dismissed.status, 302);
      assert.equal(dismissed.location, '/account');
      assert.doesNotMatch((await browser.get('/account')).text, /account-home-reconnect/);
      const edges = await s.accountWorkspaceStore.listEdgesForAccounts([A]);
      assert.ok(edges.find(e => e.workspaceId === 'ws-w1c-stale').removedAt, 'the edge carries the removal mark');
      const { browser: other } = await signInByEmail(harness, email);
      assert.doesNotMatch((await other.get('/account')).text, /account-home-reconnect/, 'gone on another device too');
    });

    test('re-adding a removed workspace brings it back live', async () => {
      const s = harness.stores;
      const email = 'w1-readd@x.io';
      const A = await emailAccount(s, email);
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w1a-keep' });
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w1a-back' });
      const { browser } = await signInByEmail(harness, email);
      assert.equal((await browser.post('/workspace/w1a-back/remove', {})).status, 302);
      await nextPage(browser);
      assert.deepEqual(urlKeysOf(await sessionOf(browser)), ['w1a-keep']);

      // Any add path binds the edge (clearing the mark) and links the Connection's referent again.
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w1a-back' });
      await nextPage(browser);
      assert.deepEqual(urlKeysOf(await sessionOf(browser)), ['w1a-back', 'w1a-keep']);
    });

    test('more than 10 account-backed workspaces are all shown', async () => {
      const s = harness.stores;
      const email = 'w1-twelve@x.io';
      const A = await emailAccount(s, email);
      for (let i = 0; i < 12; i++) await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: `w1t-${String(i).padStart(2, '0')}` });
      const { browser } = await signInByEmail(harness, email);
      const session = await sessionOf(browser);
      assert.equal(session.workspaces.length, 12);
      const page = await browser.get('/account');
      assert.equal((page.text.match(/data-testid="account-home-workspace-w1t-/g) || []).length, 12);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Witness 2 and D9
  // ---------------------------------------------------------------------------------------------------------------
  describe('witness 2: a merged account\'s workspaces', () => {
    test('B\'s live Jira (its Connection under B\'s prefix) is restored and hydrates; B\'s removed Linear is not', async () => {
      const s = harness.stores;
      const email = 'w2-merge@x.io';
      const A = await emailAccount(s, email);
      const B = (await s.accountStore.createAccount())._id;
      await seedConnectionWorkspace(s, B, { provider: 'jira', urlKey: 'w2-jira', scope: 'https://w2.atlassian.net', token: 'JIRA-B-TOKEN' });
      const { workspaceId: linearId } = await seedConnectionWorkspace(s, B, { provider: 'linear', urlKey: 'w2-linear' });
      await s.accountWorkspaceStore.markRemovedForGroup({ accountStore: s.accountStore, accountId: B, workspaceId: linearId });

      const merged = await s.accountStore.mergeAccounts(A, B, { accountWorkspaceStore: s.accountWorkspaceStore });
      assert.ok(merged.ok);
      await onAccountMerged({ connectionStore: s.connectionStore, ownerCredentialStore: s.ownerCredentialStore, mergedAccountId: B });
      assert.equal((await s.connectionStore.readConnectionsByAccountPrefix(A)).length, 0, 'precondition: A\'s own prefix holds no Connection');

      const { browser } = await signInByEmail(harness, email);
      const session = await sessionOf(browser);
      assert.deepEqual(urlKeysOf(session), ['w2-jira'], 'the Jira restored, the removed Linear not');

      const request = structuredClone(session);
      const hydrated = await hydrateSession(request, { connectionStore: s.connectionStore, resolveCanonicalAccountId: (id) => s.accountStore.resolveCanonicalAccountId(id) });
      assert.equal(hydrated, 1);
      assert.equal(ws.getWorkspaceToken(request.workspaces[0]), 'JIRA-B-TOKEN', 'usable: the merged account\'s Connection hydrates for A');
    });

    test('D9: after a merge confirm, the merged account\'s workspaces come into the confirming session', async () => {
      const s = harness.stores;
      const email = 'w2-d9@x.io';
      const A = await emailAccount(s, email);
      const B = (await s.accountStore.createAccount())._id;
      await seedConnectionWorkspace(s, B, { provider: 'jira', urlKey: 'w2-d9-jira', scope: 'https://d9.atlassian.net' });
      const { browser } = await signInByEmail(harness, email);
      assert.deepEqual(urlKeysOf(await sessionOf(browser)), []);
      // The offer exactly as respondToAccountConflict leaves it after an email session adds B's Jira identity.
      await browser.post('/__test/pending-merge', { canonicalAccountId: A, mergedAccountId: B, provider: 'jira', mode: 'new' });
      const res = await browser.post('/auth/merge/confirm', {});
      assert.equal(res.status, 302);
      assert.deepEqual(urlKeysOf(await sessionOf(browser)), ['w2-d9-jira']);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Witness 3
  // ---------------------------------------------------------------------------------------------------------------
  describe('witness 3: the cap counts session-only entries', () => {
    test('11 restorable: POST /workspace/new for a 12th succeeds (it answered 400 before)', async () => {
      const s = harness.stores;
      const email = 'w3-new@x.io';
      const A = await emailAccount(s, email);
      for (let i = 0; i < 11; i++) await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: `w3n-${String(i).padStart(2, '0')}` });
      const { browser } = await signInByEmail(harness, email);
      assert.equal((await sessionOf(browser)).workspaces.length, 11);
      const nonce = mintFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, { secret: NONCE_SECRET });
      const res = await browser.post('/workspace/new', { name: 'Twelfth', nonce }, SAME_ORIGIN);
      assert.equal(res.status, 302, res.text.slice(0, 300));
      assert.match(res.location, /^\/workspace\/twelfth-/);
      assert.equal((await sessionOf(browser)).workspaces.length, 12);
    });

    test('11 restorable: a Linear add-source for a 12th succeeds; ten session-only legacy entries still stop it', async () => {
      const s = harness.stores;
      const A = await emailAccount(s, 'w3-add@x.io');
      await s.accountStore.linkIdentity(A, 'linear', 'viewer-1', {});
      for (let i = 0; i < 11; i++) await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: `w3a-${String(i).padStart(2, '0')}` });
      const restored = { accountId: A, workspaces: [] };
      await s.workspaceRestore.reconcile(restored);
      assert.equal(restored.workspaces.length, 11);

      const provider = {
        name: 'linear',
        beginAuth: ({ state }) => `https://linear.app/oauth/authorize?state=${state}`,
        completeAuth: async () => ({ access_token: 'lin_tok', refresh_token: 'lin_refresh', expires_in: 86400 }),
        fetchOrganization: async () => ({ id: 'org-12', name: 'Twelfth', urlKey: 'w3a-twelfth' }),
        fetchViewer: async () => ({ id: 'viewer-1' }),
      };
      const router = createAuthRoutes({ ...withResolver(), provider, accountStore: s.accountStore, accountWorkspaceStore: s.accountWorkspaceStore, ownerCredentialStore: s.ownerCredentialStore, connectionStore: s.connectionStore, workspaceStore: s.workspaceStore, env: { LINEAR_CLIENT_ID: 'set', LINEAR_CLIENT_SECRET: 'set', LINEAR_REDIRECT_URI: 'set' } });
      const layer = router.stack.find(l => l.route?.path === '/auth/callback' && l.route.methods.get);
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      const addSource = (workspaces) => {
        const session = stampSeededOAuthState({
          oauthState: 'real', oauthIntent: { mode: 'add-source', provider: 'linear', workspaceUrlKey: workspaces[0].urlKey },
          accountId: A, workspaces, activeWorkspaceId: workspaces[0].id,
          save(cb) { cb?.(); }, regenerate(cb) { cb(); },
        });
        const res = { statusCode: 200, body: null, redirectedTo: null, status(c) { this.statusCode = c; return this; }, send(b) { this.body = b; return this; }, redirect(u) { this.redirectedTo = u; return this; } };
        return { session, res, run: () => handler({ query: { code: 'good-code', state: 'real' }, session }, res) };
      };

      const ok = addSource(structuredClone(restored.workspaces));
      await ok.run();
      assert.notEqual(ok.res.statusCode, 400, `the 12th add goes through: ${ok.res.body?.slice?.(0, 200)}`);
      assert.match(ok.res.redirectedTo || '', /provider_ok=linear/);
      assert.equal(ok.session.workspaces.length, 12);

      // What the cap was for: entries carrying their own credential, held only by this session.
      const legacy = Array.from({ length: 10 }, (_, i) => ({ id: `legacy-${i}`, name: `Legacy ${i}`, urlKey: `w3a-legacy-${i}`, provider: 'linear', accessToken: `t${i}` }));
      const refused = addSource(legacy);
      await refused.run();
      assert.equal(refused.res.statusCode, 400);
      assert.match(refused.res.body, /Workspace Limit Reached/);
      assert.equal(refused.session.workspaces.length, 10);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Witness 6
  // ---------------------------------------------------------------------------------------------------------------
  describe('witness 6: two devices stay in step', () => {
    test('add on the laptop, it appears on the phone after the stamp lapses; remove on the laptop, it goes from the phone', async () => {
      const s = harness.stores;
      const email = 'w6-drift@x.io';
      const A = await emailAccount(s, email);
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w6-base' });
      const { browser: laptop } = await signInByEmail(harness, email);
      const { browser: phone } = await signInByEmail(harness, email);

      const nonce = mintFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, { secret: NONCE_SECRET });
      const created = await laptop.post('/workspace/new', { name: 'Side Project', nonce }, SAME_ORIGIN);
      assert.equal(created.status, 302);
      const added = decodeURIComponent(created.location.split('/')[2]);

      await phone.get('/account');
      assert.deepEqual(urlKeysOf(await sessionOf(phone)), ['w6-base'], 'within the minute the phone has not reconciled');
      await nextPage(phone);
      assert.deepEqual(urlKeysOf(await sessionOf(phone)), [added, 'w6-base'].sort(), 'it appears on the phone');

      assert.equal((await laptop.post(`/workspace/${added}/remove`, {})).status, 302);
      await nextPage(phone);
      assert.deepEqual(urlKeysOf(await sessionOf(phone)), ['w6-base'], 'and goes from the phone');
    });

    test('the stamp: due when absent, stale or in the future; not within the minute', () => {
      const now = 1_000_000;
      assert.equal(workspaceReconcileDue({}, now), true);
      const session = {};
      stampWorkspaceReconcile(session, now);
      assert.equal(workspaceReconcileDue(session, now + WORKSPACE_RECONCILE_INTERVAL_MS - 1), false);
      assert.equal(workspaceReconcileDue(session, now + WORKSPACE_RECONCILE_INTERVAL_MS), true);
      assert.equal(workspaceReconcileDue(session, now - 1), true, 'a stamp from the future does not hold off a reconcile');
    });

    test('a session-only legacy entry is left alone; a personal-token session is not reconciled', async () => {
      const s = harness.stores;
      const A = await emailAccount(s, 'w6-legacy@x.io');
      const { workspaceId } = await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w6-legacy' });
      await s.accountWorkspaceStore.markRemovedForGroup({ accountStore: s.accountStore, accountId: A, workspaceId });
      const legacy = { id: workspaceId, urlKey: 'w6-legacy', provider: 'linear', accessToken: 'own-token' };
      const session = { accountId: A, workspaces: [legacy] };
      await s.workspaceRestore.reconcile(session);
      assert.deepEqual(session.workspaces, [legacy], 'the account cannot judge an entry carrying its own credential');

      const pat = { accountId: A, workspaces: [{ id: 'pat', urlKey: 'pat', isPAT: true, accessToken: 'x' }] };
      const out = await s.workspaceRestore.reconcile(pat);
      assert.equal(out.ok, false);
      assert.equal(pat.workspaces.length, 1);
    });
  });

  // ---------------------------------------------------------------------------------------------------------------
  // Witness 8 (the GitHub arm, revocation, last-workspace removal, D10 at the route)
  // ---------------------------------------------------------------------------------------------------------------
  describe('witness 8: a lost credential does not loop or sign an email account out', () => {
    const SERVER_SRC = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
    function sliceServerFunction(name) {
      const start = SERVER_SRC.indexOf(`async function ${name}(`);
      assert.ok(start >= 0, `${name} not found in server.js`);
      return SERVER_SRC.slice(start, SERVER_SRC.indexOf('\n}\n', start) + 2);
    }
    /** The REAL handleWorkspaceRemoval body, with its free names stubbed and the D10 answer injected. */
    function handleWorkspaceRemovalWith(keeps) {
      const context = vm.createContext({
        removeWorkspace: ws.removeWorkspace, saveSession: async () => {}, getDeployInfo: () => ({}),
        ownerCredentialStore: { deleteAll: async () => { throw new Error('deleteDurable is false on the GitHub arm'); } },
        workspaceRemovalRevoker: { revoke: async () => ({}) }, releaseConnectionCredential: async () => {},
        connectionStore: {}, evictReferentFor: () => () => {}, evictWorkspaceTokenPair: () => {}, evictWorkspaceToken: () => {},
        keepsSignedInWithoutWorkspaces: async () => keeps,
        renderLandingPage: () => '<landing>', getProvider: () => ({ entryCta: { isConfigured: () => false } }), isEmailSignInAvailable: () => true,
        console: { log() {}, warn() {}, error() {} }, Promise,
      });
      return vm.runInContext(`${sliceServerFunction('handleWorkspaceRemoval')}\nhandleWorkspaceRemoval`, context);
    }
    const makeRes = () => ({ redirectedTo: null, body: null, status(c) { this.statusCode = c; return this; }, send(b) { this.body = b; return this; }, redirect(u) { this.redirectedTo = u; return this; } });

    test('GitHub re-mint failure (deleteDurable false) on the only workspace: kept signed in, Reconnect, not re-added; a fresh sign-in tries once', async () => {
      const s = harness.stores;
      const A = await emailAccount(s, 'w8-github@x.io');
      await seedConnectionWorkspace(s, A, { provider: 'github', urlKey: 'w8-gh', scope: 'acme/repo', unitId: '4242' });
      const session = { accountId: A, workspaces: [] };
      await s.workspaceRestore.reconcile(session);
      assert.deepEqual(urlKeysOf(session), ['w8-gh']);
      session.destroy = (cb) => { session.__destroyed = true; cb?.(); };

      const res = makeRes();
      await handleWorkspaceRemovalWith(true)(session, session.workspaces[0].id, res, false);
      assert.equal(session.__destroyed, undefined, 'not signed out');
      assert.equal(res.redirectedTo, '/account');
      assert.deepEqual(ws.lostWorkspaces(session).map(e => e.urlKey), ['w8-gh']);

      const again = await s.workspaceRestore.reconcile(session);
      assert.deepEqual(again.added, [], 'the Connection is still there, but it is not re-added: no loop');
      assert.deepEqual((await s.workspaceRestore.accountPageView(session)).reconnect.map(r => r.urlKey), ['w8-gh']);

      const fresh = { accountId: A, workspaces: [] };
      assert.deepEqual((await s.workspaceRestore.reconcile(fresh)).added, ['w8-gh'], 'a fresh sign-in tries it once more');
    });

    test('the same arm on an account without an email identity ends the session as before', async () => {
      const session = { accountId: 'no-email', workspaces: [{ id: 'g', urlKey: 'g', provider: 'github' }] };
      session.destroy = (cb) => { session.__destroyed = true; cb?.(); };
      const res = makeRes();
      await handleWorkspaceRemovalWith(false)(session, 'g', res, false);
      assert.equal(session.__destroyed, true);
      assert.equal(res.body, '<landing>');
    });

    test('a definitive revocation (the Connection released) shows Reconnect with no lost-list entry', async () => {
      const s = harness.stores;
      const A = await emailAccount(s, 'w8-revoked@x.io');
      const { connectionId } = await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w8-revoked' });
      await s.connectionStore.deleteConnection(connectionId);
      const session = { accountId: A, workspaces: [] };
      assert.deepEqual((await s.workspaceRestore.reconcile(session)).added, []);
      assert.deepEqual(ws.lostWorkspaces(session), []);
      assert.deepEqual((await s.workspaceRestore.accountPageView(session)).reconnect.map(r => r.urlKey), ['w8-revoked']);
    });

    test('removing the last workspace: neither restored nor Reconnect after a fresh sign-in; kept for email, destroyed otherwise', async () => {
      const s = harness.stores;
      const email = 'w8-last@x.io';
      const A = await emailAccount(s, email);
      await seedConnectionWorkspace(s, A, { provider: 'linear', urlKey: 'w8-last' });
      const { browser } = await signInByEmail(harness, email);
      const removed = await browser.post('/workspace/w8-last/remove', {});
      assert.equal(removed.status, 302);
      assert.equal(removed.location, '/account', 'an email account lands on its account page');
      assert.equal((await sessionOf(browser)).accountId, A);
      const { browser: fresh } = await signInByEmail(harness, email);
      assert.deepEqual(urlKeysOf(await sessionOf(fresh)), []);
      assert.doesNotMatch((await fresh.get('/account')).text, /account-home-reconnect/);

      // An account with no email identity (a provider sign-in): the last removal signs out, as before.
      const other = harness.browser();
      await other.post('/__test/sign-in', { provider: 'linear', scope: 'w8-viewer', workspaceId: 'ws-w8-noemail', urlKey: 'w8-noemail' });
      const out = await other.post('/workspace/w8-noemail/remove', {});
      assert.equal(out.status, 302);
      assert.equal(out.location, '/');
      assert.equal((await sessionOf(other)).accountId, undefined, 'the session is gone');
    });
  });
});

// -------------------------------------------------------------------------------------------------------------------
// The pieces, unit by unit
// -------------------------------------------------------------------------------------------------------------------
describe('LIN-4701: countsAgainstCap, the lost list, removingEndsSession', () => {
  test('countsAgainstCap: a legacy entry with its own credential counts; connection-backed and local do not', () => {
    assert.equal(ws.countsAgainstCap({ id: 'a', urlKey: 'a', provider: 'linear', accessToken: 't' }), true);
    assert.equal(ws.countsAgainstCap({ id: 'a', urlKey: 'a' }), true, 'a provider-less legacy entry is a Linear one');
    assert.equal(ws.countsAgainstCap({ id: 'p', urlKey: 'p', isPAT: true, accessToken: 'x' }), true);
    assert.equal(ws.countsAgainstCap({ id: 'c', urlKey: 'c', provider: 'linear', bindings: [{ provider: 'linear', scope: 'o', connectionId: 'x::linear::o' }], activeBinding: { provider: 'linear', scope: 'o' } }), false);
    const local = { id: 'l', urlKey: 'l' };
    ws.linkProvider(local, 'local', 'l', { token: 'l', tokenExpiresAt: Number.MAX_SAFE_INTEGER });
    assert.equal(ws.countsAgainstCap(local), false);
    const mixed = { id: 'm', urlKey: 'm', provider: 'linear', bindings: [{ provider: 'linear', scope: 'o', connectionId: 'x' }, { provider: 'github', scope: 'r', credentials: { token: 'own' } }], activeBinding: { provider: 'linear', scope: 'o' } };
    assert.equal(ws.countsAgainstCap(mixed), true, 'a secondary binding carrying its own credential counts');
  });

  test('upsertWorkspace: the cap counts only counting entries, and refuses only a counting one', () => {
    const backed = (i) => ({ id: `c${i}`, urlKey: `c${i}`, provider: 'linear', bindings: [{ provider: 'linear', scope: `o${i}`, connectionId: `x::linear::o${i}` }], activeBinding: { provider: 'linear', scope: `o${i}` } });
    const legacy = (i) => ({ id: `l${i}`, urlKey: `l${i}`, provider: 'linear', accessToken: `t${i}` });
    const session = { workspaces: Array.from({ length: 15 }, (_, i) => backed(i)) };
    ws.upsertWorkspace(session, legacy(0));
    assert.equal(session.workspaces.length, 16);
    const full = { workspaces: Array.from({ length: ws.MAX_WORKSPACES }, (_, i) => legacy(i)) };
    assert.throws(() => ws.upsertWorkspace(full, legacy(99)), /Maximum of 10 workspaces allowed/);
    ws.upsertWorkspace(full, backed(99));
    assert.equal(full.workspaces.length, 11, 'an account-backed entry is never refused');
  });

  test('a lost drop records the workspace; an add clears it; a regenerate carries it only with an account', () => {
    const session = { accountId: 'A', workspaces: [{ id: 'w', urlKey: 'acme', name: 'Acme', provider: 'linear' }, { id: 'v', urlKey: 'beta' }] };
    ws.removeWorkspace(session, 'v', 'removed');
    assert.deepEqual(ws.lostWorkspaces(session), [], 'a removal is not a loss');
    ws.removeWorkspace(session, 'w', 'lost');
    assert.deepEqual(ws.lostWorkspaces(session), [{ id: 'w', urlKey: 'acme', provider: 'linear', name: 'Acme' }]);
    assert.equal(JSON.stringify(session.lostWorkspaces).includes('token'), false, 'no credential on the list');
    const carried = ws.lostWorkspacesToCarry(session);
    const regenerated = { accountId: 'A' };
    ws.carryLostWorkspaces(regenerated, carried);
    assert.deepEqual(ws.lostWorkspaces(regenerated).map(e => e.urlKey), ['acme']);
    assert.equal(ws.lostWorkspacesToCarry({ lostWorkspaces: carried }), undefined, 'no account, nothing carried');
    ws.upsertWorkspace(session, { id: 'w', urlKey: 'acme', provider: 'linear', accessToken: 't' });
    assert.deepEqual(ws.lostWorkspaces(session), []);
    assert.equal(session.lostWorkspaces, undefined);
  });

  test('removingEndsSession: as before without keepsAccount; never with it', () => {
    assert.equal(ws.removingEndsSession([{ id: 'a' }]), true);
    assert.equal(ws.removingEndsSession([{ id: 'a' }, { id: 'b' }]), false);
    assert.equal(ws.removingEndsSession([{ id: 'a' }], { keepsAccount: true }), false);
    assert.equal(ws.removingEndsSession([], { keepsAccount: false }), true);
  });
});

describe('LIN-4701: the band names who and where', () => {
  test('the reconcile keeps the address the session signed in with while the account has it; else the first', async () => {
    let emails = ['first@x.io', 'second@x.io'];
    const restore = createWorkspaceRestore({
      accountStore: { resolveCanonicalAccountId: async (id) => id, listMergedAccounts: async () => [], listEmailIdentities: async () => emails },
      accountWorkspaceStore: { listEdgesForAccounts: async () => [] },
      workspaceStore: { getRegistryEntriesByIds: async () => new Map() },
      readAccountReferents: async () => [],
    });
    const session = { accountId: 'A', workspaces: [], accountEmail: 'second@x.io' };
    await restore.reconcile(session);
    assert.equal(session.accountEmail, 'second@x.io', 'the sign-in address stays: the band does not flip a minute later');
    emails = ['first@x.io'];
    await restore.reconcile(session);
    assert.equal(session.accountEmail, 'first@x.io', 'an address the account no longer has is replaced');
    emails = [];
    await restore.reconcile(session);
    assert.equal(session.accountEmail, undefined);
  });

  test('frameViewer carries the session\'s email; a session without one is unchanged', () => {
    assert.deepEqual(frameViewer({ accountId: 'A', accountEmail: 'p@x.io', workspaces: [{ id: 'w', urlKey: 'acme', name: 'Acme' }], activeWorkspaceId: 'w' }),
      { signedIn: true, homeHref: '/workspace/acme/', workspaceName: 'Acme', email: 'p@x.io' });
    assert.deepEqual(frameViewer({ accountId: 'A', workspaces: [{ id: 'w', urlKey: 'acme', name: 'Acme' }] }),
      { signedIn: true, homeHref: '/workspace/acme/', workspaceName: 'Acme' });
  });

  test('the public band names the email and the active workspace; the rail names the email; the phone band the workspace', () => {
    const html = renderPublicFrame({ title: 'Your account', viewer: { signedIn: true, homeHref: '/workspace/acme/', workspaceName: 'Acme', email: 'p@x.io' } });
    assert.match(html, /data-testid="frame-who-email">p@x\.io</);
    assert.match(html, /data-testid="frame-who-workspace">Acme</);
    const frame = renderFrame({ place: 'home', urlKey: 'acme', workspaces: [{ id: 'w', urlKey: 'acme', name: 'Acme' }], viewer: { signedIn: true, email: 'p@x.io' } });
    assert.match(frame, /data-testid="rail-account-email">p@x\.io</);
    assert.match(frame, /data-testid="frame-band-workspace">Acme</);
    assert.doesNotMatch(renderFrame({ place: 'home', urlKey: 'acme', viewer: { signedIn: false } }), /rail-account/, 'no email, no line');
  });
});

describe('LIN-4701: the account page view has one home', () => {
  test('with no account read (a router built without the restore), the lost list still shows, held ones never', () => {
    const session = { accountId: 'A', activeWorkspaceId: 'gone', workspaces: [{ id: 'h', urlKey: 'held' }],
      lostWorkspaces: [{ id: 'l', urlKey: 'lost', provider: 'linear', name: 'Lost' }, { id: 'h', urlKey: 'held', provider: 'linear', name: 'Held' }] };
    assert.deepEqual(accountPageViewOf(session), {
      workspaces: [{ id: 'h', urlKey: 'held' }],
      activeWorkspaceId: 'h',
      reconnect: [{ workspaceId: 'l', urlKey: 'lost', provider: 'linear', name: 'Lost' }],
    });
  });
});
