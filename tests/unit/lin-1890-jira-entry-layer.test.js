// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1890 — the Jira ENTRY layer: "Continue with Jira" for a Jira-only human.
 *
 * LIN-1887 delivered the OAuth mechanism (the 3LO round-trip, cloudId, the real
 * expiry, the provider-declared refresh strategy, the projection discriminator).
 * This file pins the layer on top of it, and deliberately does NOT re-assert any
 * of LIN-1887's own signals — `lin-1887-jira-oauth-routes.test.js` owns those,
 * and double-booking them is the duplication the two tickets were split to stop.
 *
 * What is genuinely new here, in the order it would hurt if it regressed:
 *
 *  1. E2 — a Jira-only sign-in ENDS WITH A USABLE WORKSPACE. Not "the callback
 *     returned 200": a workspace in the session, active, with an OAuth binding,
 *     reachable by its urlKey. That is the user outcome; a 200 is a proxy for it
 *     that can be green while the outcome is wrong.
 *  2. E6a — the COMPOSED join nobody else covers: the binding E2's bootstrap
 *     actually writes, run through the real `getWorkspaceCallScope` /
 *     `getBindingCallScope` projections, produces the OAuth call shape. Each
 *     half is tested elsewhere; that they meet correctly is not.
 *  3. E1 — `mode` selects the entry point, and `add-source` is UNCHANGED. The
 *     default flipped, so the regression this guards against is a settings
 *     "add a source" quietly minting a second workspace.
 *  4. The urlKey derivation, which cannot come from the identity.
 *
 * NOT proven here, stated rather than left implicit — and narrowed at close-out
 * (review F1 corrected plan R1, which had generalised a GitHub measurement to
 * Jira): the ENTRY route is driven as HTTP by the e2e suite, whose server is
 * Jira-OAuth-configured (`landing.spec.js` asserts the `mode=new` 302 to
 * Atlassian, `settings-providers.spec.js` the add-source one). What no test in
 * this repo drives as HTTP is the CALLBACK — the code→token exchange has no stub
 * seam — so everything below fakes that network. This file does not observe
 * Atlassian; what has been seen of it live is recorded in
 * lib/providers/jira/oauth.js ("Runtime contract").
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';

import { createJiraAuthRoutes } from '../../routes/jira-auth.js';
import { deriveUrlKey } from '../../lib/workspace-urlkey.js';
import { createAccountMergeRoutes } from '../../routes/account-merge.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { getWorkspaceCallScope, getBindingCallScope, getWorkspaceToken } from '../../lib/workspace.js';
import { withResolver } from './lin-3382-resolver-harness.js';
import { stampSeededOAuthState } from './helpers/oauth-state-seed.js';

const ENV_KEYS = ['JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'JIRA_REDIRECT_URI'];
let savedEnv;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  process.env.JIRA_CLIENT_ID = 'client-id-1';
  process.env.JIRA_CLIENT_SECRET = 'secret-1';
  process.env.JIRA_REDIRECT_URI = 'https://harbour.example/auth/jira/oauth/callback';
});
afterEach(() => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

// ---------------------------------------------------------------------------
// Harness — mirrors lin-1887-jira-oauth-routes.test.js so the two files read the
// same way, with one addition: `regenerate`, which the `mode: 'new'` path runs
// and the add-source path never touches.
// ---------------------------------------------------------------------------

/**
 * A session that models the ONE behaviour of `express-session.regenerate` this
 * feature depends on: it wipes every field. If the bootstrap forgets to restore
 * `workspaces`, this is what makes that visible instead of silently passing.
 */
function makeSession(over = {}) {
  return stampSeededOAuthState(makeSessionUnstamped(over), over);
}

function makeSessionUnstamped(over = {}) {
  const session = {
    save(cb) { if (cb) cb(null); },
    regenerate(cb) {
      for (const key of Object.keys(this)) {
        if (typeof this[key] !== 'function') delete this[key];
      }
      cb(null);
    },
    ...over,
  };
  return session;
}

/** A session for a Jira-ONLY human: zero Linear and zero GitHub bindings. */
const jiraOnlySession = () => makeSession({ workspaces: [] });

/** A session that already holds a Linear workspace (the co-resident case). */
const withLinearSession = () => makeSession({
  accountId: 'acct-1',
  workspaces: [{ id: 'ws-1', urlKey: 'acme-linear', provider: 'linear', accessToken: 'linear-access', bindings: [{ provider: 'linear', scope: 'org-1', credentials: { token: 'linear-access' } }] }],
  activeWorkspaceId: 'ws-1',
});

function makeStore() {
  const records = new Map();
  return {
    records,
    async put(accountId, urlKey, credential) { records.set(`${accountId}::${urlKey}::${credential.provider || 'linear'}`, credential); return true; },
    async get(accountId, urlKey, provider = 'linear') { return records.get(`${accountId}::${urlKey}::${provider}`) ?? null; },
    async delete() { return true; },
    async deleteAll() { return true; },
  };
}

function makeAccountStores() {
  const identities = new Map();
  const bound = [];
  return {
    bound,
    accountStore: {
      async findAccountByIdentity(provider, scope) { return identities.get(`${provider}:${scope}`) ?? null; },
      async createAccount() { return { _id: 'acct-new' }; },
      async linkIdentity(accountId, provider, scope) { identities.set(`${provider}:${scope}`, { _id: accountId, provider, scope }); return { ok: true }; },
      async getAccount(accountId) {
        const ids = [...identities.values()]
          .filter(v => v._id === accountId)
          .map(v => ({ provider: v.provider, scope: v.scope, credentials: {} }));
        return ids.length ? { _id: accountId, identities: ids } : null;
      },
      async deleteAccount() { return true; },
      // This fake models no merging, so canonicalization is always a no-op —
      // mirrors AccountStore.resolveCanonicalAccountId's no-mergedInto case.
      async resolveCanonicalAccountId(accountId) { return accountId ?? null; },
      // D2 (LIN-1892 S3 review): the chain-aware email read; with no merging
      // modelled, the chain is just the account's own email identities.
      async listEmailIdentities(accountId) {
        return [...identities.values()]
          .filter(v => v._id === accountId && v.provider === 'email')
          .map(v => v.scope);
      },
    },
    accountWorkspaceStore: { async bindAccountToWorkspace(accountId, workspaceId) { bound.push([accountId, workspaceId]); return true; } },
  };
}

/**
 * A preferences store that records the accountId it was asked about. The
 * bootstrap must rehydrate preferences AFTER regenerate() (which wiped them)
 * and against the ESTABLISHED account, not a stale session value.
 */
function makePrefsStore(prefs = { features: { dispatch: true }, theme: 'dark' }) {
  const asked = [];
  return {
    asked,
    async getUserPreferences(accountId) { asked.push(accountId); return prefs; },
  };
}

const realFetch = globalThis.fetch;
let currentApp = null;
const rootApp = express();
rootApp.use((req, res, next) => (currentApp ? currentApp(req, res, next) : next()));
let server;
let baseUrl;

before(async () => {
  await new Promise(resolve => { server = rootApp.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  globalThis.fetch = realFetch;
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
});

function makeApp({ session, store, provider, prefsStore, stores = makeAccountStores(), fetches = {}, connectionStore }) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => { req.session = session; next(); });
  globalThis.fetch = async (url, opts) => {
    for (const [match, handler] of Object.entries(fetches)) {
      if (String(url).includes(match)) return handler(url, opts);
    }
    throw new Error(`unstubbed fetch: ${url}`);
  };
  app.use(createJiraAuthRoutes({ ...withResolver(),
    provider,
    accountStore: stores.accountStore,
    accountWorkspaceStore: stores.accountWorkspaceStore,
    ownerCredentialStore: store,
    userPreferencesStore: prefsStore,
    connectionStore,
  }));
  return app;
}

async function request(app, { method = 'GET', path, body }) {
  currentApp = app;
  const res = await realFetch(`${baseUrl}${path}`, {
    method,
    redirect: 'manual',
    headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  return { status: res.status, location: res.headers.get('location'), text: await res.text() };
}

const MYSELF = { accountId: '557058:2f1c9a0e-1111-2222-3333-444455556666', emailAddress: 'jira.only@example.com', displayName: 'Jira Only' };
const fakeProvider = (myself = MYSELF) => ({
  validateCredential: async (credential) => { fakeProvider.lastCredential = credential; return myself; },
});

const TOKEN_BAG = { access_token: 'jira-access-1', refresh_token: 'atlassian-refresh-ROTATING', expires_in: 3600 };
const ONE_SITE = [{ id: 'cid-1', url: 'https://acme.atlassian.net', name: 'Acme' }];
const TWO_SITES = [...ONE_SITE, { id: 'cid-2', url: 'https://other.atlassian.net', name: 'Other' }];
// LIN-3382: the one rule's Jira key for the Atlassian identity's container on a site.
const jiraKeyFor = cloudId => deriveUrlKey('jira', { cloudId, workspaceId: `jira:${MYSELF.accountId}` });

const stubs = (sites = ONE_SITE, bag = TOKEN_BAG) => ({
  'accessible-resources': async () => ({ ok: true, status: 200, json: async () => sites }),
  '/oauth/token': async () => ({ ok: true, status: 200, json: async () => bag }),
});

/** Drive begin → callback for a `mode: 'new'` login, returning the final response. */
async function signInWithJira({ session, store = makeStore(), prefsStore, stores = makeAccountStores(), sites = ONE_SITE }) {
  const app = makeApp({ session, store, provider: fakeProvider(), prefsStore, stores, fetches: stubs(sites) });
  const begin = await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
  const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
  return { app, begin, callback, store, stores };
}

// ---------------------------------------------------------------------------
// E1 — the entry route accepts `mode: 'new'`, and add-source is unchanged.
// ---------------------------------------------------------------------------

describe('LIN-1890 E1 — mode selects the entry point', () => {
  test('a landing login needs no workspace and records a `new` intent', async () => {
    const session = jiraOnlySession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider() });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });

    assert.equal(res.status, 302, 'a Jira-only visitor with no workspace must reach Atlassian, not a 400');
    assert.equal(new URL(res.location).origin, 'https://auth.atlassian.com');
    assert.deepEqual(session.oauthIntent, { mode: 'new', provider: 'jira' });
    assert.ok(!('workspaceUrlKey' in session.oauthIntent), 'a new login has no target workspace to carry');
  });

  test('`new` is the DEFAULT — a bare /auth/jira/oauth is a login, not a 400', async () => {
    const session = jiraOnlySession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider() });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth' });
    assert.equal(res.status, 302);
    assert.equal(session.oauthIntent.mode, 'new');
  });

  test('state stays an opaque nonce carrying no intent', async () => {
    const session = jiraOnlySession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider() });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const state = new URL(res.location).searchParams.get('state');
    assert.equal(state, session.oauthState);
    assert.doesNotMatch(state, /new|add-source|jira/, 'intent lives in the session (LIN-562), never in state');
  });

  test('CHARACTERIZATION: add-source still refuses an unresolvable workspace', async () => {
    // The guard LIN-1887 shipped, unchanged. `mode` gating it must not have
    // turned it into a soft fallback.
    const app = makeApp({ session: withLinearSession(), store: makeStore(), provider: fakeProvider() });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=not-mine' });
    assert.equal(res.status, 400);
  });

  test('CHARACTERIZATION: add-source carries the target workspace, new does not', async () => {
    const session = withLinearSession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider() });
    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    assert.deepEqual(session.oauthIntent, { mode: 'add-source', provider: 'jira', workspaceUrlKey: 'acme-linear' });
  });

  test('CHARACTERIZATION: an unconfigured server refuses BOTH entry points', async () => {
    // The predicate gates the promise and the route identically — a landing CTA
    // is only rendered when this passes, so the two cannot drift.
    delete process.env.JIRA_CLIENT_SECRET;
    const app = makeApp({ session: jiraOnlySession(), store: makeStore(), provider: fakeProvider() });
    const asNew = await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    assert.equal(asNew.status, 503);
    // LIN-3980: the page names no variable; the missing name goes to the server log.
    assert.match(asNew.text, /Jira sign-in is not set up/);
    assert.doesNotMatch(asNew.text, /JIRA_CLIENT_SECRET/);
  });
});

// ---------------------------------------------------------------------------
// E2 — the bootstrap. The user outcome, not the status code.
// ---------------------------------------------------------------------------

describe('LIN-1890 E2 — a Jira-only sign-in lands in a working workspace', () => {
  test('the session ends with exactly one ACTIVE Jira workspace, reachable by urlKey', async () => {
    const session = jiraOnlySession();
    const { callback } = await signInWithJira({ session });

    assert.equal(callback.status, 302);
    // Lands IN the workspace, not on settings — this is a login, not an add.
    assert.equal(callback.location, `/workspace/${jiraKeyFor('cid-1')}/`); // LIN-3382: id-bearing, not the tenant

    assert.equal(session.workspaces.length, 1, 'a Jira-only login must produce a workspace, not zero');
    const ws = session.workspaces[0];
    assert.equal(ws.id, `jira:${MYSELF.accountId}`, 'the container is keyed on the HUMAN, never the site (LIN-1329 Q1)');
    assert.equal(ws.urlKey, jiraKeyFor('cid-1'));
    assert.equal(session.activeWorkspaceId, ws.id, 'the new workspace must be the active one, or the user lands nowhere');
    assert.equal(ws.provider, 'jira');
  });

  test('the binding is OAuth-shaped with a REAL expiry, and holds no refresh token', async () => {
    const session = jiraOnlySession();
    await signInWithJira({ session });
    const binding = session.workspaces[0].bindings.find(b => b.provider === 'jira');

    assert.equal(binding.scope, 'https://acme.atlassian.net', 'scope stays the human-facing site so deep links keep working');
    assert.equal(binding.credentials.authType, 'oauth');
    assert.equal(binding.credentials.cloudId, 'cid-1');
    assert.equal(binding.credentials.token, 'jira-access-1', 'the ACCESS token must be in `token` or the scalar mirror breaks');
    assert.ok(binding.credentials.tokenExpiresAt < Number.MAX_SAFE_INTEGER, 'a real expiry, never the Basic sentinel');
    assert.ok(binding.credentials.tokenExpiresAt > Date.now(), 'and it must be in the future');
    assert.ok(!('refreshToken' in binding.credentials), 'the rotating credential is durable-store-only (LIN-1524)');
  });

  test('the rotating refresh token reaches the durable store, in the JIRA partition', async () => {
    const session = jiraOnlySession();
    const { store } = await signInWithJira({ session });
    const record = await store.get('acct-new', jiraKeyFor('cid-1'), 'jira');
    assert.ok(record, 'without this the workspace cannot survive its first expiry');
    assert.equal(record.refreshToken, 'atlassian-refresh-ROTATING');
    assert.equal(record.provider, 'jira');
    assert.equal(await store.get('acct-new', jiraKeyFor('cid-1'), 'linear'), null, 'never Linear\'s partition (LIN-1887 F1)');
  });

  test('the refresh token is never left behind in the session', async () => {
    const session = jiraOnlySession();
    await signInWithJira({ session });
    assert.equal(JSON.stringify(session).includes('atlassian-refresh-ROTATING'), false,
      'the single-site path passes it as an argument; the multi-site path deletes it on consumption');
  });

  test('a co-resident Linear workspace SURVIVES the session regenerate', async () => {
    // The regression the plan review re-proved red at `ac6dc725`: regenerate()
    // wipes the session, so failing to restore workspaces destroys everything
    // the user already had.
    const session = withLinearSession();
    await signInWithJira({ session });

    const keys = session.workspaces.map(w => w.urlKey).sort();
    assert.deepEqual(keys, ['acme-linear', jiraKeyFor('cid-1')].sort());
    assert.equal(session.activeWorkspaceId, `jira:${MYSELF.accountId}`);
  });

  test('LIN-4701: the session\'s lost list is carried across the regenerate (same account), and not onto another', async () => {
    // A lost credential must stay lost across a sign-in that keeps the account, or the restore would add it back
    // and the failure would loop. Mutating `carryLostWorkspaces` to a no-op in routes/jira-auth.js goes red here.
    const lost = [{ id: 'ws-x', urlKey: 'x', provider: 'linear', name: 'X' }];
    const session = withLinearSession();
    session.lostWorkspaces = lost.map(e => ({ ...e }));
    await signInWithJira({ session });
    assert.equal(session.accountId, 'acct-1', 'the live account is carried through');
    assert.deepEqual(session.lostWorkspaces, lost);

    const fresh = jiraOnlySession();
    fresh.lostWorkspaces = lost.map(e => ({ ...e }));
    await signInWithJira({ session: fresh });
    assert.equal(fresh.lostWorkspaces, undefined, 'a session with no account carries none');
  });

  test('durable preferences are rehydrated after regenerate, against the ESTABLISHED account', async () => {
    const session = jiraOnlySession();
    const prefsStore = makePrefsStore();
    await signInWithJira({ session, prefsStore });

    assert.deepEqual(prefsStore.asked, ['acct-new'], 'asked exactly once, for the account establishAccount resolved');
    assert.equal(session.features?.dispatch, true, 'regenerate() wiped these; they must come back');
  });

  test('the account is established and bound to the new workspace', async () => {
    const session = jiraOnlySession();
    const stores = makeAccountStores();
    await signInWithJira({ session, stores });
    assert.equal(session.accountId, 'acct-new');
    assert.deepEqual(stores.bound, [['acct-new', `jira:${MYSELF.accountId}`]]);
  });

  test('a returning human with the same accountId re-links the SAME site onto one container (LIN-3334)', async () => {
    const session = jiraOnlySession();
    await signInWithJira({ session });
    assert.equal(session.workspaces.length, 1);

    // Sign in again for the same human. LIN-3334: a second Jira SITE is now
    // refused (one ticket source per kind), so the idempotent same-site re-link
    // is what proves the single container is reused rather than duplicated.
    const second = await signInWithJira({ session });
    assert.equal(second.callback.status, 302);
    assert.equal(session.workspaces.length, 1, 'one human, one Jira container');
    const scopes = session.workspaces[0].bindings.filter(b => b.provider === 'jira').map(b => b.scope);
    assert.deepEqual(scopes, ['https://acme.atlassian.net']);
  });

  test('the multi-site pick completes the same bootstrap, and clears the carried token', async () => {
    const session = jiraOnlySession();
    const store = makeStore();
    const app = makeApp({ session, store, provider: fakeProvider(), fetches: stubs(TWO_SITES) });
    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 200, 'two sites means a pick page, not an immediate link');
    assert.match(callback.text, /jira-site-form/);

    const picked = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });
    assert.equal(picked.status, 302);
    assert.equal(picked.location, `/workspace/${jiraKeyFor('cid-2')}/`, 'the urlKey follows the PICKED site');
    assert.equal(session.workspaces[0].bindings[0].credentials.cloudId, 'cid-2');
    assert.ok(!session.jiraPending, 'pending state — including the carried refresh token — is cleared');

    const record = await store.get('acct-new', jiraKeyFor('cid-2'), 'jira');
    assert.equal(record.refreshToken, 'atlassian-refresh-ROTATING', 'the durable write still happens on the pick path');
  });

  test('a THROWING session.regenerate answers 500 — it must never hang the request', async () => {
    // Found by execution while implementing: a throw escaping an async callback
    // outside Express's middleware chain reaches no error handler, so no
    // response is ever written and the request hangs until the platform kills it
    // — the LIN-761 failure mode verbatim. Answering 500 is strictly better.
    const session = makeSession({ workspaces: [] });
    session.regenerate = () => { throw new Error('session store unavailable'); };
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), fetches: stubs() });
    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const res = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    assert.equal(res.status, 500);
    assert.match(res.text, /Session Error/);
  });

  test('a client cannot assert a site the grant does not reach', async () => {
    const session = jiraOnlySession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), fetches: stubs(TWO_SITES) });
    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    const forged = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-not-granted' } });
    assert.equal(forged.status, 400);
    assert.equal(session.workspaces.length, 0);
  });
});

// ---------------------------------------------------------------------------
// LIN-2267 (class fix of LIN-2233's L2.1, applied to the Jira mode:'new'
// bootstrap): completeJiraNewLogin's regenerate() unconditionally wiped
// session.accountId (see the stale docblock comment this ticket corrected) —
// so a session already holding a live account that then front-doors with a
// BRAND-NEW Jira identity always took the mint branch instead of linking
// onto the live account, forking a second one. Mirrors
// tests/unit/account-identity.test.js's "L6 test 1 — fork-prevention" and
// the sibling GitHub coverage added by this same class fix.
// ---------------------------------------------------------------------------

/**
 * A fork-DETECTING account store: unlike makeAccountStores() above (whose
 * createAccount always returns the same fixed 'acct-new' id, so a second
 * mint would be indistinguishable from the carried id by equality alone),
 * this mints a genuinely fresh id each call and counts mints — the real
 * signal this test needs: "was a second account minted at all".
 */
function makeForkTrackingAccountStores() {
  const identities = new Map();
  const bound = [];
  let nextId = 1;
  let createCount = 0;
  return {
    bound,
    createCount: () => createCount,
    accountStore: {
      async findAccountByIdentity(provider, scope) {
        const id = identities.get(`${provider}:${scope}`);
        return id ? { _id: id } : null;
      },
      async createAccount() { createCount++; return { _id: `acct-${nextId++}` }; },
      async linkIdentity(accountId, provider, scope) { identities.set(`${provider}:${scope}`, accountId); return { ok: true }; },
      async deleteAccount() { return true; },
    },
    accountWorkspaceStore: { async bindAccountToWorkspace(accountId, workspaceId) { bound.push([accountId, workspaceId]); return true; } },
  };
}

describe('LIN-2267 — mode:new carries session.accountId across regenerate', () => {
  test('a brand-new Jira identity arriving in a session that already holds a live account links onto it instead of forking a second one', async () => {
    const session = jiraOnlySession();
    const stores = makeForkTrackingAccountStores();

    // First front-door login mints account A.
    await signInWithJira({ session, stores });
    const accountIdAfterA = session.accountId;
    assert.ok(accountIdAfterA);
    assert.equal(stores.createCount(), 1);

    // Second front-door login, SAME session, a BRAND-NEW Jira identity (a
    // different human, a different Jira tenant). The live accountId must
    // survive completeJiraNewLogin's session.regenerate() and this identity
    // must link onto it, not mint a second account.
    const OTHER_HUMAN = { accountId: 'other-jira-human-999', emailAddress: 'other.human@example.com', displayName: 'Other Human' };
    const app2 = makeApp({
      session, store: makeStore(), provider: fakeProvider(OTHER_HUMAN), stores,
      fetches: stubs([{ id: 'cid-9', url: 'https://othercorp.atlassian.net', name: 'OtherCorp' }]),
    });
    await request(app2, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const callback = await request(app2, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 302);
    assert.strictEqual(session.accountId, accountIdAfterA, 'session.accountId unchanged across the second front-door login — no fork');
    assert.equal(stores.createCount(), 1, 'createAccount called only once — the second identity LINKED onto the live account, not re-minted');
    assert.equal(session.workspaces.length, 2, 'two distinct Jira containers, one per human accountId — the first survives the regenerate too');
    assert.deepEqual(stores.bound.map(([acct]) => acct), [accountIdAfterA, accountIdAfterA], 'both bindings recorded under the SAME account');
  });
});

// ---------------------------------------------------------------------------
// LIN-2267 amendment (review F1 + F2): the accountId-carry above makes an
// `unknown-account` conflict reachable on completeJiraNewLogin's regenerate
// branch for the first time — before the carry, regenerate() always wiped
// session.accountId, so establishAccount's stale-id branch could never fire
// here. Now that it IS reachable, this branch must apply the same
// post-conflict hygiene routes/auth.js's respondToAccountConflict already
// applies (LIN-2266): clear the stale accountId/freshness stamp/OAuth state,
// and restore session.workspaces to its pre-login snapshot.
// ---------------------------------------------------------------------------

/**
 * An account store that models `unknown-account`: `findAccountByIdentity`
 * always misses (a brand-new identity), so `establishAccount` falls through
 * to `else if (session.accountId)` and tries to link onto the CARRIED id —
 * `linkIdentity` then reports it unknown unless it is the one id this store
 * actually minted (`'acct-new'`), mirroring `lib/account-store.js`'s real
 * `getAccount(accountId) === null` branch.
 */
function makeUnknownAccountStores() {
  const bound = []
  return {
    bound,
    accountStore: {
      async findAccountByIdentity() { return null },
      async createAccount() { return { _id: 'acct-new' } },
      async linkIdentity(accountId) {
        if (accountId !== 'acct-new') return { ok: false, reason: 'unknown-account' }
        return { ok: true }
      },
      async deleteAccount() { return true },
      async resolveCanonicalAccountId(accountId) { return accountId ?? null },
    },
    accountWorkspaceStore: { async bindAccountToWorkspace(accountId, workspaceId) { bound.push([accountId, workspaceId]); return true } },
  }
}

describe('LIN-2267 amendment — post-conflict session hygiene on the mode:new unknown-account 409', () => {
  test('clears the stale accountId and restores session.workspaces, so the retry is not a permanent lockout (F1/F2)', async () => {
    const linearWs = { id: 'ws-1', urlKey: 'acme-linear', provider: 'linear', accessToken: 'linear-access', bindings: [{ provider: 'linear', scope: 'org-1', credentials: { token: 'linear-access' } }] }
    const session = makeSession({
      // A stale/unresolvable accountId — the deleted-account or
      // restored/repointed-store case establishAccount's unknown-account
      // branch guards against.
      accountId: 'acct-DELETED',
      identityAuthenticatedAt: Date.now(),
      workspaces: [linearWs],
    })
    const stores = makeUnknownAccountStores()

    const { callback } = await signInWithJira({ session, stores })

    assert.equal(callback.status, 409)
    assert.match(callback.text, /Account Conflict/)
    // F1: the stale accountId (and its freshness stamp) must not survive
    // into the retry, or every subsequent front-door login re-derives the
    // SAME stale id and 409s forever (the LIN-2266 lockout, reintroduced
    // here).
    assert.equal(session.accountId, undefined, 'stale accountId cleared')
    assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared')
    assert.equal(session.oauthState, undefined, 'OAuth state cleared')
    assert.equal(session.oauthIntent, undefined, 'OAuth intent cleared')
    // F2: the arriving (unconfirmed) workspace and its live OAuth credentials
    // must not remain in session.workspaces.
    assert.deepEqual(session.workspaces, [linearWs], 'session.workspaces restored to its pre-login snapshot')
    assert.ok(!JSON.stringify(session.workspaces).includes('jira-access-1'), 'the arriving credential does not leak into the session')
  })
})

// ---------------------------------------------------------------------------
// LIN-2304: the mode:'new' regenerate branch reaches the shared merge offer
// instead of the old dead-end 409 — the FIRST mergeable-conflict coverage
// this branch has ever had (LIN-2267 review ledger item 1).
// ---------------------------------------------------------------------------

describe('LIN-2304 — Jira mode:new regenerate branch reaches the shared merge offer', () => {
  test('a MERGEABLE conflict reaches the shared merge offer (not the old dead-end "Account Conflict" page), preserving session.accountId as canonical', async () => {
    const stores = makeAccountStores()
    await stores.accountStore.linkIdentity('acct-other', 'jira', MYSELF.accountId)
    const session = makeSession({
      // A LIVE session for a DIFFERENT, already-canonical account, freshly
      // authenticated in THIS session — the amendment A1 proof standard.
      accountId: 'acct-canonical',
      identityAuthenticatedAt: Date.now(),
      workspaces: [],
    })

    const { callback } = await signInWithJira({ session, stores })

    assert.equal(callback.status, 409)
    assert.match(callback.text, /Merge these accounts\?/, 'the shared merge offer, not the old dead-end 409')
    assert.match(callback.text, /This Jira account/, 'identityLabel is parameterized to Jira')
    assert.ok(session.pendingMerge, 'a pending merge offer is stored — but nothing written yet')
    assert.strictEqual(session.pendingMerge.canonicalAccountId, 'acct-canonical', 'canonicalAccountId is session.accountId — never undefined')
    assert.strictEqual(session.pendingMerge.mergedAccountId, 'acct-other')
    assert.strictEqual(session.accountId, 'acct-canonical', 'session.accountId (the canonical id) is preserved, not cleared')
  })

  test('refuses a one-click merge and offers re-auth instead when the canonical session is LIVE but STALE', async () => {
    const stores = makeAccountStores()
    await stores.accountStore.linkIdentity('acct-other', 'jira', MYSELF.accountId)
    const session = makeSession({
      accountId: 'acct-canonical',
      // Well outside the 10-minute fresh-auth window.
      identityAuthenticatedAt: Date.now() - 60 * 60 * 1000,
      workspaces: [],
    })

    const { callback } = await signInWithJira({ session, stores })

    assert.equal(callback.status, 409)
    assert.match(callback.text, /Sign in again to confirm/)
    assert.strictEqual(session.pendingMerge, undefined, 'no pending merge is offered when the canonical side is not fresh')
  })

  // === LIN-1892 S3-4: the re-auth an email-only live account is offered ===

  test('S3-4: an email-only stale canonical account on the Jira conflict arm is offered the working email re-proof', async () => {
    const stores = makeAccountStores()
    await stores.accountStore.linkIdentity('acct-other', 'jira', MYSELF.accountId)
    await stores.accountStore.linkIdentity('acct-canonical', 'email', 'p@x.io')
    const session = makeSession({
      accountId: 'acct-canonical',
      identityAuthenticatedAt: Date.now() - 60 * 60 * 1000,
      workspaces: [],
    })

    const { callback } = await signInWithJira({ session, stores })

    assert.equal(callback.status, 409)
    assert.match(callback.text, /data-testid="merge-reauth-required-page"/)
    assert.match(callback.text, /href="\/auth\/email\/reproof"/, 'the working email re-proof, never the arriving provider')
    assert.doesNotMatch(callback.text, /href="\/auth\/email"/)
    assert.strictEqual(session.pendingMerge, undefined, 'LIN-2233 A1: no offer while P is stale')
  })

  test('S3-4 characterization: a provider canonical account on the Jira conflict arm keeps the arriving provider re-auth URL', async () => {
    const stores = makeAccountStores()
    await stores.accountStore.linkIdentity('acct-other', 'jira', MYSELF.accountId)
    await stores.accountStore.linkIdentity('acct-canonical', 'jira', '557058:canonical-self')
    const session = makeSession({
      accountId: 'acct-canonical',
      identityAuthenticatedAt: Date.now() - 60 * 60 * 1000,
      workspaces: [],
    })

    const { callback } = await signInWithJira({ session, stores })

    assert.equal(callback.status, 409)
    assert.match(callback.text, /action="\/auth\/jira\/oauth\?mode=new"/, 'a provider P keeps the arm\'s existing re-auth URL')
    assert.doesNotMatch(callback.text, /href="\/auth\/email\/reproof"/)
  })

  // Credential-write witness (paired with github-auth.test.js's "writes NO
  // owner credential" witness): Jira's rotating refresh token IS threaded
  // into the offer (the closure-scope `refreshToken` completeJiraNewLogin
  // already holds), so a confirmed merge must persist it durably, exactly as
  // `persistRefresh` would have on the non-conflict path.
  test('Jira confirm-to-completion persists the arriving identity\'s rotating refresh token under the CANONICAL account (LIN-2304 finding 1, paired witness)', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'lin-2304-jira-merge-'))
    const dbClient = new MangoClient(dbDir)
    await dbClient.connect()
    try {
      const db = dbClient.db('acct')
      const accountStore = new AccountStore({ collection: db.collection('accounts') })
      const accountWorkspaceStore = new AccountWorkspaceStore({ collection: db.collection('account-workspaces') })
      const canonicalAccount = await accountStore.createAccount()
      const otherAccount = await accountStore.createAccount()
      await accountStore.linkIdentity(otherAccount._id, 'jira', MYSELF.accountId, {})

      const session = makeSession({
        accountId: canonicalAccount._id,
        identityAuthenticatedAt: Date.now(),
        workspaces: [],
      })
      const { callback } = await signInWithJira({ session, stores: { accountStore, accountWorkspaceStore } })
      assert.equal(callback.status, 409)
      assert.ok(session.pendingMerge, 'sanity: the offer was built')
      assert.strictEqual(session.pendingMerge.refreshToken, 'atlassian-refresh-ROTATING', 'sanity: the arriving refresh token was threaded into the offer')

      const credentialCalls = []
      const ownerCredentialStore = { put: async (...args) => { credentialCalls.push(args) } }
      const mergeRouter = createAccountMergeRoutes({ accountStore, accountWorkspaceStore, ownerCredentialStore })
      const confirmHandler = mergeRouter.stack.find(l => l.route?.path === '/auth/merge/confirm').route.stack[0].handle

      const res = { statusCode: 200, redirectedTo: null, status(c) { this.statusCode = c; return this }, send(b) { this.body = b; return this }, redirect(u) { this.redirectedTo = u; return this } }
      await confirmHandler({ session }, res)

      assert.strictEqual((await accountStore.getAccount(otherAccount._id)).mergedInto, canonicalAccount._id, 'mergeAccounts actually ran')
      assert.strictEqual(credentialCalls.length, 1, 'Jira confirm DOES persist an owner credential — unlike GitHub\'s paired witness')
      const [accountId, , credential] = credentialCalls[0]
      assert.strictEqual(accountId, canonicalAccount._id)
      assert.strictEqual(credential.refreshToken, 'atlassian-refresh-ROTATING')
    } finally {
      if (dbClient?.close) await dbClient.close()
      rmSync(dbDir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// LIN-1890 close-out — review F3: the carried refresh token on the FAILURE
// exits. The multi-site `mode: 'new'` pick parks a rotating refresh token in
// the session on the bound "written once, read once, deleted on consumption",
// and `finish()` only runs on success, so every exit that answers an error
// instead must drop it too. LIN-2642 widened the drop to the whole pending pick;
// its block below ("every exit that does not finish the pick drops jiraPending
// whole") is the one owner of the per-exit tests, F3's included.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// LIN-2300 (sibling of LIN-2266/LIN-2267/the LIN-2267-amendment block above):
// the two remaining non-regenerate `establishAccount` exits in this file —
// OAuth add-source (jira-auth.js:519) and OAuth binding-add onto an existing
// container (jira-auth.js:629, exercised above as "the returning-container
// 409") — must ALSO clear a stale, unresolvable session.accountId on an
// unknown-account 409, or the retry 409s forever for as long as the session
// lives (neither of these branches ever regenerates the session).
// ---------------------------------------------------------------------------

describe('LIN-2300 — OAuth add-source and existing-container unknown-account 409s clear the stale session', () => {
  test('OAuth add-source (jira-auth.js:519): an unknown-account 409 clears the stale session.accountId', async () => {
    const linearWs = { id: 'ws-1', urlKey: 'acme-linear', provider: 'linear', accessToken: 'linear-access', bindings: [{ provider: 'linear', scope: 'org-1', credentials: { token: 'linear-access' } }] };
    const session = makeSession({
      accountId: 'acct-DELETED',
      identityAuthenticatedAt: Date.now(),
      workspaces: [linearWs],
      activeWorkspaceId: 'ws-1',
    });
    const stores = makeUnknownAccountStores();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(ONE_SITE) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 409);
    assert.match(callback.text, /Account Conflict/);
    assert.equal(session.accountId, undefined, 'stale accountId cleared');
    assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared');
    assert.equal(session.oauthState, undefined, 'OAuth state cleared');
    assert.equal(session.oauthIntent, undefined, 'OAuth intent cleared');
    // add-source never regenerates, so the pre-existing Linear workspace must
    // remain exactly as it was, with no Jira binding written onto it.
    assert.deepEqual(session.workspaces, [linearWs]);
  });

  test('OAuth binding-add onto an existing container (jira-auth.js:629): an unknown-account 409 clears the stale session.accountId AND still drops the carried refresh token', async () => {
    const session = makeSession({
      accountId: 'acct-DELETED',
      identityAuthenticatedAt: Date.now(),
      workspaces: [{ id: `jira:${MYSELF.accountId}`, urlKey: jiraKeyFor('cid-2'), provider: 'jira', bindings: [] }],
    });
    const stores = makeUnknownAccountStores();
    // TWO_SITES, mirroring "the returning-container 409" above, so the
    // rotating refresh token is parked in session.jiraPending before the pick
    // — the precondition that makes token residue on this exit observable.
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(TWO_SITES) });
    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const pending = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    assert.equal(pending.status, 200, 'the premise: two sites, so the token IS parked in the session');
    assert.equal(session.jiraPending.refreshToken, 'atlassian-refresh-ROTATING');

    const picked = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });

    assert.equal(picked.status, 409);
    assert.match(picked.text, /Account Conflict/);
    assert.equal(session.accountId, undefined, 'stale accountId cleared');
    assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared');
    // LIN-2300 close-out F2: the mutation-check found this exit's oauthState/
    // oauthIntent clearing was unwitnessed (dropping either field failed 7 of
    // 8 tests, not 8) — assert both explicitly, matching the add-source test
    // above and the helper's full four-field contract.
    assert.equal(session.oauthState, undefined, 'OAuth state cleared');
    assert.equal(session.oauthIntent, undefined, 'OAuth intent cleared');
    assert.equal(session.jiraPending?.refreshToken, undefined, 'the carried token is gone (with the whole pending pick since LIN-2642)');
    assert.equal(JSON.stringify(session).includes('atlassian-refresh-ROTATING'), false, 'and nothing else in the session kept a copy of it');
  });
});

// ---------------------------------------------------------------------------
// LIN-2300 close-out F1: the OAuth add-source exit's `!established.conflict`
// guard was unwitnessed — removing it (making the clear unconditional) failed
// zero tests. A mergeable conflict must still preserve session.accountId here,
// exactly as it already does at the binding-add exit above.
// ---------------------------------------------------------------------------

describe('LIN-2300 close-out F1 — OAuth add-source preserves session.accountId on a MERGEABLE conflict', () => {
  test('OAuth add-source (jira-auth.js:519): a MERGEABLE conflict returns 409 and preserves session.accountId', async () => {
    const session = withLinearSession();
    const stores = makeAccountStores();
    stores.accountStore.findAccountByIdentity = async () => ({ _id: 'acct-B' });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(ONE_SITE) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 409);
    // LIN-4704: the join, not the dead end. This live session is not freshly proven, so it is the join's re-auth step.
    assert.doesNotMatch(callback.text, /Account Conflict/);
    assert.match(callback.text, /Sign in again to confirm/);
    assert.equal(session.accountId, 'acct-1', 'session.accountId preserved on a mergeable conflict');
  });
});

// ---------------------------------------------------------------------------
// LIN-2300 close-out — same-session self-heal: an unknown-account 409 on
// attempt 1 must not doom every later attempt on the same session. Attempt 2,
// after the stale id is cleared, mints and lands on a fresh account.
// ---------------------------------------------------------------------------

describe('LIN-2300 close-out — OAuth add-source self-heals across a same-session retry', () => {
  test('OAuth add-source (jira-auth.js:519): after an unknown-account 409 clears the session, a second attempt on the SAME session succeeds', async () => {
    const linearWs = { id: 'ws-1', urlKey: 'acme-linear', provider: 'linear', accessToken: 'linear-access', bindings: [{ provider: 'linear', scope: 'org-1', credentials: { token: 'linear-access' } }] };
    const session = makeSession({
      accountId: 'acct-DELETED',
      workspaces: [linearWs],
      activeWorkspaceId: 'ws-1',
    });
    const stores = makeUnknownAccountStores();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(ONE_SITE) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    const attempt1 = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    assert.equal(attempt1.status, 409, 'attempt 1: the stale accountId fails as before');
    assert.equal(session.accountId, undefined, 'attempt 1: stale accountId cleared, opening the door to a retry');

    // Same session object, second attempt — the account is re-established fresh.
    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    const attempt2 = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(attempt2.status, 302, 'attempt 2: succeeds and redirects');
    assert.equal(attempt2.location, '/workspace/acme-linear/settings/sources?provider_ok=jira');
    assert.ok(session.accountId, 'attempt 2: a fresh accountId is established on the same session');
  });
});

// ---------------------------------------------------------------------------
// E6a — the composed join: the binding the bootstrap WRITES, through the real
// projections. Neither half is new; that they meet correctly is.
// ---------------------------------------------------------------------------

describe('LIN-1890 E6a — bootstrap → projection (composed)', () => {
  test('the workspace E2 wrote projects to the OAuth call scope, not the Basic one', async () => {
    const session = jiraOnlySession();
    await signInWithJira({ session });
    const workspace = session.workspaces[0];

    // The real projection, not a hand-built binding — that is the whole point.
    const scope = getWorkspaceCallScope(workspace);
    assert.equal(scope.authType, 'oauth');
    assert.equal(scope.accessToken, 'jira-access-1');
    assert.equal(scope.cloudId, 'cid-1');
    assert.equal(scope.site, 'https://acme.atlassian.net');
    assert.ok(!('apiToken' in scope), 'a Basic projection here would send an OAuth token in a Basic header');
    assert.ok(!('email' in scope));
  });

  test('the per-binding projection agrees with the workspace-level one', async () => {
    const session = jiraOnlySession();
    await signInWithJira({ session });
    const workspace = session.workspaces[0];
    const binding = workspace.bindings.find(b => b.provider === 'jira');
    assert.deepEqual(getBindingCallScope(binding), getWorkspaceCallScope(workspace),
      'the two projections must not disagree about the same active binding');
  });

  test('the scalar mirror carries the access token, so the headless lane resolves', async () => {
    const session = jiraOnlySession();
    await signInWithJira({ session });
    const workspace = session.workspaces[0];
    assert.equal(getWorkspaceToken(workspace), 'jira-access-1');
    assert.equal(workspace.accessToken, 'jira-access-1');
    assert.ok(workspace.tokenExpiresAt < Number.MAX_SAFE_INTEGER,
      'the scalar expiry mirror must be real too — the headless resolver reads it');
  });
});

// ---------------------------------------------------------------------------
// The urlKey derivation (plan finding N2).
// ---------------------------------------------------------------------------

describe('LIN-1890 — the Jira container urlKey (LIN-3382: `deriveJiraUrlKey` is gone; the resolver derives it)', () => {
  test('a first-time bind is id-bearing: jira-<cloudId>-<sha6(W)>, not the site tenant', () => {
    assert.match(deriveUrlKey('jira', { cloudId: 'cloud-1', workspaceId: 'jira:A' }), /^jira-cloud-1-[0-9a-f]{6}$/);
  });

  test('an Atlassian accountId could never have been used — it fails URL_KEY_REGEX', () => {
    // The finding this derivation exists for: `557058:<uuid>` contains a colon.
    assert.match(MYSELF.accountId, /:/);
    assert.equal(jiraKeyFor('cloud-1').includes(':'), false);
  });

  test('the derived key is always a legal urlKey, however odd the cloud id', () => {
    for (const cloudId of ['cloud-1', 'CLOUD_ID.with/odd chars', 'x'.repeat(80)]) {
      const key = deriveUrlKey('jira', { cloudId, workspaceId: `jira:${MYSELF.accountId}` });
      assert.match(key, /^[a-z0-9-]{1,50}$/, `legal urlKey (got ${key})`);
    }
  });
});


// ---------------------------------------------------------------------------
// LIN-2340 reported that the OAuth add-source `establishAccount` 409 leaks a
// pending rotating refresh token. At the time it could not: the add-source arm
// wrote the token durable-first in the callback, and `jiraPending.refreshToken`
// was parked on `mode: 'new'` multi-site picks only. The exit was made to drop
// the whole pending pick unconditionally anyway (LIN-2642).
//
// LIN-4692 widened that gate on purpose: the durable write now waits for the
// accepted pick on add-source too (a refused or abandoned add-source left an
// encrypted refresh token in the store), so a multi-site add-source pick parks
// the token in `jiraPending` exactly as `mode: 'new'` does. What makes that
// safe is what these tests pin: every exit that answers without finishing the
// pick drops it, and the success path consumes it.
// ---------------------------------------------------------------------------

describe('LIN-2340 / LIN-4692 — where a multi-site pick parks its rotating refresh token', () => {
  test('multi-site add-source: the pick is pending, and jiraPending carries the refresh token (LIN-4692)', async () => {
    const session = withLinearSession();
    const store = makeStore();
    const app = makeApp({ session, store, provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(TWO_SITES) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    const pending = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(pending.status, 200, 'the pick is genuinely still ahead');
    assert.equal(session.jiraPending.refreshToken, 'atlassian-refresh-ROTATING', 'the token waits in the pending pick, not the durable store');
    assert.equal(store.records.size, 0, 'and nothing is durable until the pick is accepted');
  });

  test('the SAME shape under mode=new parks it too', async () => {
    const session = makeSession({});
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(TWO_SITES) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(session.jiraPending.refreshToken, 'atlassian-refresh-ROTATING');
  });
});

describe('LIN-2340 — the add-source 409 exit drops a carried token', () => {
  // Since LIN-4692 a multi-site add-source pick genuinely carries the token,
  // so each case asserts that premise instead of seeding it (LIN-2340 seeded
  // it, standing in for a gate that did not yet park it on add-source).
  const assertCarriedToken = (session) => {
    assert.equal(session.jiraPending.refreshToken, 'atlassian-refresh-ROTATING', 'premise: the pick carries the refresh token');
  };

  test('unknown-account 409: a carried token is dropped, and the stale accountId still cleared', async () => {
    const linearWs = { id: 'ws-1', urlKey: 'acme-linear', provider: 'linear', accessToken: 'linear-access', bindings: [{ provider: 'linear', scope: 'org-1', credentials: { token: 'linear-access' } }] };
    const session = makeSession({
      accountId: 'acct-DELETED',
      identityAuthenticatedAt: Date.now(),
      workspaces: [linearWs],
      activeWorkspaceId: 'ws-1',
    });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeUnknownAccountStores(), fetches: stubs(TWO_SITES) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    assertCarriedToken(session);

    const picked = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });

    assert.equal(picked.status, 409);
    assert.match(picked.text, /Account Conflict/);
    assert.equal(session.jiraPending?.refreshToken, undefined, 'the carried token is dropped');
    assert.equal(JSON.stringify(session).includes('atlassian-refresh-ROTATING'), false, 'and nothing else kept a copy');
    assert.equal(session.accountId, undefined, 'LIN-2300 behaviour on this exit is unchanged');
  });

  test('MERGEABLE conflict 409: the token is dropped HERE TOO, while session.accountId is preserved', async () => {
    // The branch LIN-2300's conditional clear deliberately skips. Both
    // properties are asserted together because they pull opposite ways on one
    // exit: dropping the accountId, or keeping the token, would each be wrong.
    const session = withLinearSession();
    const stores = makeAccountStores();
    stores.accountStore.findAccountByIdentity = async () => ({ _id: 'acct-B' });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(TWO_SITES) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    assertCarriedToken(session);

    const picked = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });

    assert.equal(picked.status, 409);
    assert.equal(session.jiraPending?.refreshToken, undefined, 'dropped on the mergeable branch too — token residue is not the accountId class');
    assert.equal(session.accountId, 'acct-1', 'and session.accountId is STILL preserved — LIN-2300 F1 untouched');
  });

  test('the successful add-source pick is unchanged — it already cleared jiraPending wholesale', async () => {
    const session = withLinearSession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(TWO_SITES) });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    assertCarriedToken(session);

    const picked = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });

    assert.equal(picked.status, 302, 'the pick succeeds');
    assert.equal(session.jiraPending, undefined, 'pending state cleared wholesale on success');
    assert.equal(JSON.stringify(session).includes('atlassian-refresh-ROTATING'), false);
  });
});

// ---------------------------------------------------------------------------
// LIN-2642 — an exit that answers instead of finishing the pick leaves NOTHING
// of the pending pick behind, not just no refresh token.
//
// LIN-1890 F3 / LIN-2340 dropped `jiraPending.refreshToken` on these exits and
// left the rest of `jiraPending` — the live short-lived ACCESS token, the
// grant's site list, the mode and target — in a session no regenerate runs on.
// That half-dropped object was also usable: a re-POST of the pick after the
// refusal resumed it with the refresh token gone, so a `mode: 'new'` login
// completed with no durable refresh credential at all (the retry test below).
// Every exit now drops `jiraPending` whole (`abandonPendingPick`); a retry
// meets "Session Expired" and starts a fresh grant.
//
// One test per exit that runs no regenerate. The workspace-key refusal and the
// resolver's fail-closed exit are driven in `lin-3382-bind-arms.test.js` and
// `lin-3382-hop-class.test.js`, where the resolver seam lives.
// ---------------------------------------------------------------------------

describe('LIN-2642 — every exit that does not finish the pick drops jiraPending whole', () => {
  /** Drive begin → callback with TWO sites, stopping at the pick page. */
  async function pendingPick({ session, mode = 'new', workspace, provider = fakeProvider(), stores = makeAccountStores(), store = makeStore() }) {
    const app = makeApp({ session, store, provider, stores, fetches: stubs(TWO_SITES) });
    const query = mode === 'add-source' ? `mode=add-source&workspace=${workspace}` : 'mode=new';
    await request(app, { method: 'POST', path: `/auth/jira/oauth?${query}` });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });
    assert.equal(callback.status, 200, 'the premise: two sites, so the pick is pending');
    assert.equal(session.jiraPending.accessToken, 'jira-access-1', 'and the pending pick holds the live access token');
    assert.equal(session.jiraPending.refreshToken, 'atlassian-refresh-ROTATING', 'and the parked refresh token, on either mode (LIN-1890 F3, LIN-4692)');
    return app;
  }

  const assertNothingPending = (session) => {
    assert.equal(session.jiraPending, undefined, 'the pending pick is gone, not just its refresh token');
    const dump = JSON.stringify(session);
    assert.equal(dump.includes('jira-access-1'), false, 'the short-lived access token did not outlive the exit');
    assert.equal(dump.includes('atlassian-refresh-ROTATING'), false, 'nor the rotating refresh token (LIN-1890 F3, unchanged)');
  };

  test('the unknown-site 400', async () => {
    const session = jiraOnlySession();
    const app = await pendingPick({ session });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-not-granted' } });
    assert.equal(res.status, 400);
    assert.match(res.text, /Unknown Jira Site/);
    assertNothingPending(session);
  });

  test('the identity-lookup 400', async () => {
    const session = jiraOnlySession();
    const app = await pendingPick({ session, provider: { validateCredential: async () => { throw new Error('jira 500'); } } });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });
    assert.equal(res.status, 400);
    assert.match(res.text, /Authentication Failed/);
    assertNothingPending(session);
  });

  test('the add-source no-active-workspace 400 — the exit that never dropped anything', async () => {
    const session = withLinearSession();
    const app = await pendingPick({ session, mode: 'add-source', workspace: 'acme-linear' });
    session.workspaces = []; // the target was removed in another tab between callback and pick
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });
    assert.equal(res.status, 400);
    assert.match(res.text, /No Active Workspace/);
    assertNothingPending(session);
  });

  test('the add-source second-source 409', async () => {
    const session = withLinearSession();
    const app = await pendingPick({ session, mode: 'add-source', workspace: 'acme-linear' });
    // A Jira site was bound to the target in another tab after the callback
    // filtered the list, so the pick reaches the defence-in-depth refusal.
    session.workspaces[0].bindings.push({ provider: 'jira', scope: 'https://acme.atlassian.net', credentials: { token: 'other' } });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });
    assert.equal(res.status, 409);
    assert.match(res.text, /One source per kind/);
    assertNothingPending(session);
  });

  test('the add-source account-conflict 409 (LIN-2340\'s exit)', async () => {
    const session = withLinearSession();
    const stores = makeAccountStores();
    stores.accountStore.findAccountByIdentity = async () => ({ _id: 'acct-B' });
    const app = await pendingPick({ session, mode: 'add-source', workspace: 'acme-linear', stores });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });
    assert.equal(res.status, 409);
    assert.match(res.text, /Sign in again to confirm/, 'LIN-4704: the join\'s re-auth step (a stale session), not the dead end');
    assertNothingPending(session);
    assert.equal(session.accountId, 'acct-1', 'a mergeable conflict still keeps session.accountId (LIN-2300 F1)');
  });

  test('the new-login second-source 409 on the live container', async () => {
    const session = makeSession({
      accountId: 'acct-1',
      workspaces: [{ id: `jira:${MYSELF.accountId}`, urlKey: jiraKeyFor('cid-1'), provider: 'jira',
        bindings: [{ provider: 'jira', scope: 'https://acme.atlassian.net', credentials: { token: 'old' } }] }],
    });
    const app = await pendingPick({ session });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });
    assert.equal(res.status, 409);
    assert.match(res.text, /One source per kind/);
    assertNothingPending(session);
  });

  test('the new-login returning-container 409', async () => {
    const session = makeSession({
      accountId: 'acct-A',
      workspaces: [{ id: `jira:${MYSELF.accountId}`, urlKey: jiraKeyFor('cid-2'), provider: 'jira', bindings: [] }],
    });
    const stores = makeAccountStores();
    stores.accountStore.findAccountByIdentity = async () => ({ _id: 'acct-B' });
    const app = await pendingPick({ session, stores });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });
    assert.equal(res.status, 409);
    assert.match(res.text, /Sign in again to confirm/, 'LIN-4704: the join\'s re-auth step (a stale session), not the dead end');
    assertNothingPending(session);
    assert.equal(session.accountId, 'acct-A', 'a mergeable conflict still keeps session.accountId (LIN-2300)');
  });

  // LIN-4704: the returning-container arm offers the join to a freshly signed-in live account, and writes nothing first.
  test('the new-login returning-container conflict, fresh: the join is offered and nothing is written before confirm', async () => {
    const live = { id: `jira:${MYSELF.accountId}`, urlKey: jiraKeyFor('cid-2'), provider: 'jira', bindings: [] };
    const session = makeSession({ accountId: 'acct-A', identityAuthenticatedAt: Date.now(), workspaces: [live] });
    const stores = makeAccountStores();
    stores.accountStore.findAccountByIdentity = async () => ({ _id: 'acct-B' });
    const store = makeStore();
    const app = await pendingPick({ session, stores, store });
    const res = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });

    assert.equal(res.status, 409);
    assert.match(res.text, /data-testid="merge-confirm-page"/, 'the join, not the dead end');
    const pending = session.pendingMerge;
    assert.equal(pending.canonicalAccountId, 'acct-A');
    assert.equal(pending.mergedAccountId, 'acct-B');
    assert.equal(pending.provider, 'jira');
    assert.equal(pending.mode, 'new');
    assert.equal(pending.returnUrlKey, live.urlKey);
    assert.equal(pending.refreshToken, 'atlassian-refresh-ROTATING', 'the refresh token waits in the offer');
    assert.deepEqual(pending.workspace.bindings.map(b => [b.provider, b.scope, b.credentials.authType, b.credentials.cloudId]),
      [['jira', 'https://other.atlassian.net', 'oauth', 'cid-2']], 'the offer carries the container with the binding linked as the non-conflict path links it');
    assert.deepEqual(live.bindings, [], 'the live container is untouched before confirm');
    assert.equal(session.jiraPending, undefined, 'the pending pick is dropped, as on every exit');
    assert.equal(store.records.size, 0, 'nothing durable before confirm');
    assert.deepEqual(stores.bound, [], 'no account-workspace edge before confirm');
  });

  test('a retried pick after a refused one starts over — it cannot finish a login with the refresh token already dropped', async () => {
    const session = jiraOnlySession();
    const store = makeStore();
    const app = await pendingPick({ session, store });
    await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-not-granted' } });

    const retry = await request(app, { method: 'POST', path: '/auth/jira/oauth/link', body: { cloudId: 'cid-2' } });

    assert.equal(retry.status, 400, 'the half-dropped pick is not resumable');
    assert.match(retry.text, /Session Expired/);
    assert.equal(store.records.size, 0, 'and nothing was bound without its refresh token');
  });
});

// ---------------------------------------------------------------------------
// LIN-3127 — Jira OAuth Connection dual-write (seams #8 add-source and #9
// new-login, both arms). `completeJiraOAuthLink` writes at the add-source arm;
// `completeJiraNewLogin` writes beside each `persistRefresh` call, using the
// correct workspace object already in scope (N1 — never through the closure).
// ---------------------------------------------------------------------------
describe('LIN-3127 — Jira OAuth Connection dual-write', () => {
  function recordingConnectionStore() {
    const calls = [];
    return {
      calls,
      put: async (accountId, provider, unitId, credentials) => {
        calls.push({ accountId, provider, unitId, credentials });
        return true;
      },
    };
  }

  const SITE_URL = 'https://acme.atlassian.net';

  test('add-source (#8) writes one record (account, jira, site) with the OAuth token', async () => {
    const connectionStore = recordingConnectionStore();
    const session = withLinearSession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(ONE_SITE), connectionStore });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 302);
    assert.equal(connectionStore.calls.length, 1, 'exactly one Connection write');
    const call = connectionStore.calls[0];
    assert.equal(call.provider, 'jira');
    assert.equal(call.unitId, SITE_URL);
    assert.equal(call.credentials.token, 'jira-access-1');
    assert.equal(call.credentials.authType, 'oauth');
    assert.equal(call.credentials.cloudId, 'cid-1');
  });

  test('new-login existing-container arm (#9) writes one record and completes its redirect (no hang)', async () => {
    const connectionStore = recordingConnectionStore();
    const containerId = `jira:${MYSELF.accountId}`;
    const session = makeSession({
      accountId: 'acct-1',
      workspaces: [{ id: containerId, name: 'Acme', urlKey: jiraKeyFor('cid-1'), provider: 'jira' }],
      activeWorkspaceId: containerId,
    });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(ONE_SITE), connectionStore });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 302, 'the existing-container arm completes — no TDZ ReferenceError/hang');
    assert.equal(callback.location, `/workspace/${jiraKeyFor('cid-1')}/`);
    assert.equal(connectionStore.calls.length, 1);
    assert.equal(connectionStore.calls[0].unitId, SITE_URL);
    assert.equal(connectionStore.calls[0].credentials.token, 'jira-access-1');
  });

  test('new-login fresh arm (#9) writes one record', async () => {
    const connectionStore = recordingConnectionStore();
    const session = jiraOnlySession();
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(ONE_SITE), connectionStore });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 302);
    assert.equal(connectionStore.calls.length, 1);
    assert.equal(connectionStore.calls[0].unitId, SITE_URL);
    assert.equal(connectionStore.calls[0].credentials.token, 'jira-access-1');
  });

  test('Basic -> OAuth upgrade-in-place writes the OAuth token AND keeps the non-secret email', async () => {
    const connectionStore = recordingConnectionStore();
    const session = makeSession({
      accountId: 'acct-1',
      workspaces: [{
        id: 'ws-1', urlKey: 'acme', provider: 'jira',
        bindings: [{
          provider: 'jira', scope: SITE_URL,
          credentials: { token: 'basic-old', email: 'jira.only@example.com', tokenExpiresAt: Number.MAX_SAFE_INTEGER },
        }],
      }],
      activeWorkspaceId: 'ws-1',
    });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(ONE_SITE), connectionStore });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 302);
    assert.equal(connectionStore.calls.length, 1);
    const credentials = connectionStore.calls[0].credentials;
    assert.equal(credentials.token, 'jira-access-1', 'the OAuth token replaces the Basic one');
    assert.equal(credentials.email, 'jira.only@example.com', 'the merged binding kept email (post-linkProvider read, not the call literal)');
    assert.equal(credentials.authType, 'oauth');
  });

  // --- refusal paths: no Connection residue ---------------------------------

  test('refusal: OAuth add-source 409 writes NO Connection record', async () => {
    const connectionStore = recordingConnectionStore();
    const session = withLinearSession();
    const stores = makeAccountStores();
    stores.accountStore.findAccountByIdentity = async () => ({ _id: 'acct-B' });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(ONE_SITE), connectionStore });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=add-source&workspace=acme-linear' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 409);
    assert.equal(connectionStore.calls.length, 0, 'no Connection residue on a refused OAuth add-source');
  });

  test('refusal: OAuth new-login existing-container 409 writes NO Connection record', async () => {
    const connectionStore = recordingConnectionStore();
    const containerId = `jira:${MYSELF.accountId}`;
    const session = makeSession({
      accountId: 'acct-1',
      workspaces: [{ id: containerId, name: 'Acme', urlKey: jiraKeyFor('cid-1'), provider: 'jira' }],
      activeWorkspaceId: containerId,
    });
    const stores = makeAccountStores();
    stores.accountStore.findAccountByIdentity = async () => ({ _id: 'acct-B' });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(ONE_SITE), connectionStore });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 409);
    assert.equal(connectionStore.calls.length, 0, 'no Connection residue on a refused existing-container bind');
  });

  test('refusal: OAuth new-login fresh-arm conflict (merge offer) writes NO Connection record', async () => {
    const connectionStore = recordingConnectionStore();
    const stores = makeAccountStores();
    await stores.accountStore.linkIdentity('acct-other', 'jira', MYSELF.accountId);
    const session = makeSession({ accountId: 'acct-canonical', identityAuthenticatedAt: Date.now(), workspaces: [] });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores, fetches: stubs(ONE_SITE), connectionStore });

    await request(app, { method: 'POST', path: '/auth/jira/oauth?mode=new' });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 409);
    assert.ok(session.pendingMerge, 'a merge offer is stored');
    assert.equal(connectionStore.calls.length, 0, 'no Connection residue while a merge is only OFFERED');
  });
});

// ---------------------------------------------------------------------------
// LIN-4705 (witness 5): the Jira choice on Add a workspace says what its start does. Its line (`entryCta.makes`,
// lib/providers/jira/index.js) says a person who already has a Jira workspace is taken back to it. Drive that start, the
// href Add a workspace draws, for a signed-in person who is in a Linear workspace and already has a Jira one: they land
// in the Jira workspace they had, and no workspace is added. If LIN-2819 makes the route mint a fresh one, this fails
// and the line is fixed with it.
// ---------------------------------------------------------------------------
describe('LIN-4705 — the Jira line on Add a workspace is true', () => {
  test('a signed-in person with a Jira workspace who picks Jira is rejoined to it, and no workspace is added', async () => {
    const { getProvider } = await import('../../lib/providers/index.js');
    const jira = getProvider('jira').entryCta;
    assert.match(jira.makes, /If you already have a Jira workspace, this opens that one instead\./, 'the line this test holds true');
    assert.strictEqual(jira.href, '/auth/jira/oauth?mode=new', 'the start Add a workspace draws for Jira');

    const containerId = `jira:${MYSELF.accountId}`;
    const session = makeSession({
      accountId: 'acct-1',
      workspaces: [
        { id: 'org-linear', name: 'Acme Linear', urlKey: 'acme-linear', provider: 'linear' },
        { id: containerId, name: 'Acme', urlKey: jiraKeyFor('cid-1'), provider: 'jira' },
      ],
      activeWorkspaceId: 'org-linear',
    });
    const app = makeApp({ session, store: makeStore(), provider: fakeProvider(), stores: makeAccountStores(), fetches: stubs(ONE_SITE) });

    await request(app, { method: 'POST', path: jira.href });
    const callback = await request(app, { path: `/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(session.oauthState)}` });

    assert.equal(callback.status, 302);
    assert.equal(callback.location, `/workspace/${jiraKeyFor('cid-1')}/`, 'lands in the Jira workspace they already had');
    assert.deepEqual(session.workspaces.map(w => w.id), ['org-linear', containerId], 'no workspace was added');
    assert.equal(session.activeWorkspaceId, containerId, 'and it is the one they are now in');
  });
});
