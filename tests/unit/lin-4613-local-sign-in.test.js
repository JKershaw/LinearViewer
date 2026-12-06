// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4613: local sign-in (`HARBOUR_SIGN_IN=local`, lib/local-sign-in.js), the way `npx @jkershaw/harbour` signs its
 * one person in. Unit witnesses for the policy, the request guard, the automatic sign-in over real stores, and the
 * sweep that must never take the owner account. The real-server witnesses (the cross-site tests over the booted
 * app, the host check, the loopback bind, the production refusal) are in lin-4613-local-sign-in-boot.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4613-local-sign-in.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { LocalStore } from '../../lib/local-store.js';
import { UserPreferencesStore } from '../../lib/user-preferences.js';
import { createWorkspaceRestore } from '../../lib/account-workspace-restore.js';
import { establishAccount } from '../../lib/account-session.js';
import { recordWorkspace } from '../../lib/workspace-registry.js';
import { upsertWorkspace, linkProvider } from '../../lib/workspace.js';
import { addLocalWorkspace } from '../../routes/workspace.js';
import { signInDoors } from '../../lib/components/landing-hero.js';
import { sweepAbandonedLocalAccounts, ABANDONED_LOCAL_GRACE_MS } from '../../lib/abandoned-local-accounts.js';
import { localSignIn, signInPolicyBootRefusal, emailOnlySignIn, LOCAL_OWNER_SCOPE } from '../../lib/sign-in-policy.js';
import {
  createEnsureLocalSession, createLocalRequestGuard, mayStartLocalSession, fromAnotherSite,
  hostnameOf, isLoopbackHost, listenHost, LOCAL_LISTEN_HOST
} from '../../lib/local-sign-in.js';
import { createResolverWorld } from './lin-3382-resolver-harness.js';

const quiet = { log() {}, warn() {}, error() {}, info() {} };

describe('the policy: HARBOUR_SIGN_IN=local (LIN-4613)', () => {
  test('local is on only for the exact value, and is not email-only', () => {
    assert.equal(localSignIn({ HARBOUR_SIGN_IN: 'local' }), true);
    for (const value of [undefined, '', 'Local', 'email', 'LOCAL']) assert.equal(localSignIn({ HARBOUR_SIGN_IN: value }), false, String(value));
    assert.equal(emailOnlySignIn({ HARBOUR_SIGN_IN: 'local' }), false);
  });

  test('boot: accepted outside production with PAT off; refused in production, with production unknown, and with PAT on', () => {
    const env = { HARBOUR_SIGN_IN: 'local' };
    assert.equal(signInPolicyBootRefusal(env, { emailAvailable: false, patOn: false, production: false }), null);
    assert.match(signInPolicyBootRefusal(env, { emailAvailable: true, patOn: false, production: true }), /HARBOUR_SIGN_IN=local .*refused when NODE_ENV=production/);
    assert.match(signInPolicyBootRefusal(env, { emailAvailable: true, patOn: false }), /refused when NODE_ENV=production/, 'a caller that forgets the fact is refused');
    assert.match(signInPolicyBootRefusal(env, { emailAvailable: true, patOn: true, production: false }), /HARBOUR_SIGN_IN=local cannot run with PAT mode/);
  });

  test('boot: an unknown value is still refused, naming both values; email behaves as before', () => {
    assert.match(signInPolicyBootRefusal({ HARBOUR_SIGN_IN: 'loca1' }, { emailAvailable: true, patOn: false, production: false }), /unrecognised value \(expected "email" or "local"/);
    assert.equal(signInPolicyBootRefusal({ HARBOUR_SIGN_IN: 'email' }, { emailAvailable: true, patOn: false, production: true }), null);
  });

  test('the owner scope can never be a local workspace\'s own identity (a urlKey)', () => {
    assert.doesNotMatch(LOCAL_OWNER_SCOPE, /^[a-z0-9-]{1,50}$/i);
  });

  test('the landing offers one door under local sign-in, a link to / (a same-origin GET signs in)', () => {
    assert.deepEqual(signInDoors({ localOnly: true, githubEnabled: true, emailEnabled: true }), [{ id: 'local', label: 'Open your Harbour', href: '/', primary: true }]);
    assert.equal(signInDoors({ localOnly: false })[0].id, 'linear', 'unchanged otherwise');
  });
});

describe('who may be signed in automatically (finding-3232e195)', () => {
  const req = (method, site, extra = {}) => ({ method, headers: { ...(site === undefined ? {} : { 'sec-fetch-site': site }), ...extra } });

  test('GET or HEAD with Sec-Fetch-Site absent, none or same-origin may start a session', () => {
    for (const method of ['GET', 'HEAD']) {
      for (const site of [undefined, 'none', 'same-origin']) assert.equal(mayStartLocalSession(req(method, site)), true, `${method} ${site}`);
    }
  });

  test('cross-site, same-site (another localhost port) and unknown values never start one; nor does any other method', () => {
    for (const site of ['cross-site', 'same-site', 'Same-Origin', 'weird']) assert.equal(mayStartLocalSession(req('GET', site)), false, site);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      for (const site of [undefined, 'none', 'same-origin']) assert.equal(mayStartLocalSession(req(method, site)), false, `${method} ${site}`);
    }
  });

  test('fromAnotherSite: by Sec-Fetch-Site, else by Origin against http://<Host>; neither header is not from another site', () => {
    assert.equal(fromAnotherSite(req('POST', 'cross-site')), true);
    assert.equal(fromAnotherSite(req('POST', 'same-site')), true);
    assert.equal(fromAnotherSite(req('POST', 'same-origin')), false);
    assert.equal(fromAnotherSite(req('POST', undefined, { origin: 'http://evil.example', host: 'localhost:3000' })), true);
    assert.equal(fromAnotherSite(req('POST', undefined, { origin: 'http://localhost:5173', host: 'localhost:3000' })), true);
    assert.equal(fromAnotherSite(req('POST', undefined, { origin: 'http://localhost:3000', host: 'localhost:3000' })), false);
    assert.equal(fromAnotherSite(req('POST', undefined, { host: 'localhost:3000' })), false);
  });
});

describe('the host check and the listen address', () => {
  test('hostnameOf drops the port and keeps a bracketed IPv6 address', () => {
    assert.equal(hostnameOf('localhost:3000'), 'localhost');
    assert.equal(hostnameOf('LOCALHOST'), 'localhost');
    assert.equal(hostnameOf('127.0.0.1:8080'), '127.0.0.1');
    assert.equal(hostnameOf('[::1]:3000'), '[::1]');
    assert.equal(hostnameOf(undefined), '');
  });

  test('only localhost, 127.0.0.1 and [::1] are loopback hosts', () => {
    for (const host of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'localhost']) assert.equal(isLoopbackHost(host), true, host);
    for (const host of ['evil.example', 'evil.example:3000', 'localhost.evil.example', '127.0.0.1.nip.io', '192.168.1.2:3000', '', undefined]) assert.equal(isLoopbackHost(host), false, String(host));
  });

  test('listenHost is 127.0.0.1 under local sign-in and undefined (every interface, as before) otherwise', () => {
    assert.equal(listenHost({ HARBOUR_SIGN_IN: 'local' }), LOCAL_LISTEN_HOST);
    assert.equal(LOCAL_LISTEN_HOST, '127.0.0.1');
    assert.equal(listenHost({}), undefined);
    assert.equal(listenHost({ HARBOUR_SIGN_IN: 'email' }), undefined);
  });

  function run(guard, { method = 'GET', headers }) {
    const out = { status: null, nexted: false, body: null };
    const res = { status(code) { out.status = code; return res; }, type() { return res; }, send(body) { out.body = body; return res; } };
    guard({ method, headers }, res, () => { out.nexted = true; });
    return out;
  }

  test('the guard, on: a foreign Host gets 421; a state-changing request from another site 403; the rest pass', () => {
    const guard = createLocalRequestGuard({ enabled: true });
    assert.equal(run(guard, { headers: { host: 'evil.example' } }).status, 421);
    assert.equal(run(guard, { headers: { host: 'evil.example:3000' } }).nexted, false);
    assert.equal(run(guard, { method: 'POST', headers: { host: 'localhost:3000', 'sec-fetch-site': 'same-site' } }).status, 403);
    assert.equal(run(guard, { method: 'POST', headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' } }).status, 403);
    assert.equal(run(guard, { method: 'POST', headers: { host: 'localhost:3000', origin: 'http://evil.example' } }).status, 403);
    assert.equal(run(guard, { method: 'POST', headers: { host: 'localhost:3000', 'sec-fetch-site': 'same-origin' } }).nexted, true);
    assert.equal(run(guard, { method: 'POST', headers: { host: '127.0.0.1:3000' } }).nexted, true, 'a script or the runner (no browser headers)');
    assert.equal(run(guard, { headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' } }).nexted, true, 'a cross-site GET passes the guard (a link); it just is not signed in');
  });

  test('the guard, off: every request passes, whatever its host or origin', () => {
    const guard = createLocalRequestGuard({ enabled: false });
    assert.equal(run(guard, { headers: { host: 'evil.example' } }).nexted, true);
    assert.equal(run(guard, { method: 'POST', headers: { host: 'harbour.cat', 'sec-fetch-site': 'cross-site' } }).nexted, true);
  });
});

describe('createEnsureLocalSession over real stores', () => {
  const harness = createMangoTmpdir('lin-4613-');
  before(() => harness.connect());
  after(() => harness.close());

  function world({ enabled = true, failAccounts = false } = {}) {
    const db = harness.freshDb();
    const accountStore = new AccountStore({ collection: db.collection('accounts') });
    if (failAccounts) accountStore.findAccountByIdentity = async () => { throw new Error('store down'); };
    const accountWorkspaceStore = new AccountWorkspaceStore({ collection: db.collection('account-workspaces'), logger: quiet });
    const workspaceStore = new WorkspaceStore({ collection: db.collection('workspaces') });
    const localStore = new LocalStore({ collection: db.collection('local-issues') });
    const userPreferencesStore = new UserPreferencesStore({ collection: db.collection('user-preferences') });
    const workspaceRestore = createWorkspaceRestore({ accountStore, accountWorkspaceStore, workspaceStore, readAccountReferents: async () => [], logger: quiet });
    const middleware = createEnsureLocalSession({
      enabled, accountStore, accountWorkspaceStore, workspaceRestore, userPreferencesStore, workspaceStore, localStore,
      resolveWorkspaceUrlKey: createResolverWorld().resolve, addLocalWorkspace, logger: quiet,
    });
    return { db, accountStore, accountWorkspaceStore, workspaceStore, localStore, userPreferencesStore, middleware };
  }

  function session(initial = {}) {
    return { cookie: { maxAge: 1 }, ...initial, save(cb) { cb?.(); } };
  }

  async function visit(middleware, { method = 'GET', path = '/', site, sess = session() } = {}) {
    const headers = site === undefined ? {} : { 'sec-fetch-site': site };
    const cookies = {};
    const res = { cookie(name, value) { cookies[name] = value; } };
    let nexted = false;
    await middleware({ method, path, headers, session: sess }, res, () => { nexted = true; });
    return { sess, nexted, cookies };
  }

  test('a signed-out GET like a typed URL is signed in to the owner account, with a first local workspace', async () => {
    const w = world();
    const { sess, nexted } = await visit(w.middleware, { site: 'none' });
    assert.equal(nexted, true);
    assert.ok(sess.accountId, 'signed in');
    assert.equal(sess.workspaces?.length, 1);
    assert.equal(sess.workspaces[0].provider, 'local');
    assert.equal(sess.activeWorkspaceId, sess.workspaces[0].id);
    const owner = await w.accountStore.findAccountByIdentity('local', LOCAL_OWNER_SCOPE);
    assert.equal(owner?._id, sess.accountId, 'the session holds the account with the owner identity');
    assert.ok((await w.db.collection("local-issues").countDocuments({})) > 0, 'the starter project was seeded');
  });

  test('a fresh session later (expired cookie, second browser) gets the same account and the same workspace back', async () => {
    const w = world();
    const first = (await visit(w.middleware, { site: 'none' })).sess;
    const second = (await visit(w.middleware, { site: 'same-origin' })).sess;
    const third = (await visit(w.middleware, {})).sess;
    assert.equal(second.accountId, first.accountId);
    assert.equal(third.accountId, first.accountId);
    assert.deepEqual(second.workspaces.map(x => x.urlKey), first.workspaces.map(x => x.urlKey), 'restored, not a second workspace');
    assert.deepEqual(third.workspaces.map(x => x.urlKey), first.workspaces.map(x => x.urlKey));
    assert.equal(await w.db.collection('accounts').countDocuments({}), 1, 'one account');
    assert.equal(await w.db.collection('workspaces').countDocuments({}), 1, 'one workspace');
  });

  test('the owner\'s saved preferences (an OpenRouter key, the theme) come back with the session', async () => {
    const w = world();
    const first = (await visit(w.middleware, { site: 'none' })).sess;
    await w.userPreferencesStore.saveUserPreferences(first.accountId, { theme: 'dark', openRouterApiKey: 'sk-or-test' });
    const again = await visit(w.middleware, { site: 'none' });
    assert.equal(again.sess.theme, 'dark');
    assert.equal(again.sess.openRouterApiKey, 'sk-or-test');
    assert.equal(again.cookies.theme, 'dark', 'the pre-paint cookie is seeded, as at the email confirm');
  });

  test('never on a request another site can cause: POST/PUT/DELETE, cross-site or same-site GET, an unknown value', async () => {
    const w = world();
    const cases = [
      { method: 'POST', site: 'cross-site' }, { method: 'POST' }, { method: 'POST', site: 'same-origin' }, { method: 'POST', site: 'none' },
      { method: 'PUT' }, { method: 'DELETE', site: 'same-origin' },
      { site: 'cross-site' }, { site: 'same-site' }, { site: 'unknown' },
    ];
    for (const c of cases) {
      const { sess, nexted } = await visit(w.middleware, c);
      assert.equal(nexted, true);
      assert.equal(sess.accountId, undefined, `${c.method || 'GET'} ${c.site} is not signed in`);
      assert.equal(sess.workspaces, undefined);
    }
    assert.equal(await w.db.collection('accounts').countDocuments({}), 0, 'no account made');
  });

  test('exempt paths and signed-in sessions are left alone; off, it does nothing', async () => {
    const w = world();
    for (const path of ['/auth/linear', '/logout', '/library', '/privacy', '/test/set-session']) {
      const { sess } = await visit(w.middleware, { path, site: 'none' });
      assert.equal(sess.accountId, undefined, path);
    }
    const signedIn = session({ accountId: 'someone-else' });
    await visit(w.middleware, { sess: signedIn, site: 'none' });
    assert.equal(signedIn.accountId, 'someone-else');
    assert.equal(signedIn.workspaces, undefined);
    const off = world({ enabled: false });
    const { sess } = await visit(off.middleware, { site: 'none' });
    assert.equal(sess.accountId, undefined);
  });

  test('a store failure logs and carries on as a signed-out visitor, with the session as it was', async () => {
    const w = world({ failAccounts: true });
    const sess = session({ returnTo: '/x' });
    const before = JSON.stringify(sess);
    const { nexted } = await visit(w.middleware, { sess, site: 'none' });
    assert.equal(nexted, true);
    assert.equal(JSON.stringify(sess), before, 'nothing added, nothing changed, so nothing is saved and no cookie is set');
  });
});

describe('the abandoned-account sweep never takes the local owner account (LIN-4613)', () => {
  const harness = createMangoTmpdir('lin-4613-sweep-');
  before(() => harness.connect());
  after(() => harness.close());

  async function localAccount(db, { owner }) {
    const accountStore = new AccountStore({ collection: db.collection('accounts') });
    const accountWorkspaceStore = new AccountWorkspaceStore({ collection: db.collection('account-workspaces'), logger: quiet });
    const workspaceStore = new WorkspaceStore({ collection: db.collection('workspaces') });
    const urlKey = `local-workspace-${randomBytes(4).toString('hex')}`;
    const session = {};
    if (owner) {
      const established = await establishAccount(session, accountStore, accountWorkspaceStore, 'local', LOCAL_OWNER_SCOPE, {}, null);
      assert.ok(established.ok);
    }
    const workspace = { id: randomUUID(), name: 'w', urlKey, addedAt: Date.now() };
    linkProvider(workspace, 'local', urlKey, { token: urlKey, tokenExpiresAt: Number.MAX_SAFE_INTEGER });
    upsertWorkspace(session, workspace);
    const established = await establishAccount(session, accountStore, accountWorkspaceStore, 'local', urlKey, {}, workspace.id);
    assert.ok(established.ok);
    await recordWorkspace(workspaceStore, workspace, { logger: quiet });
    return session.accountId;
  }

  test('an owner account with no session, past the grace period, is kept; an ordinary local account in the same run is deleted', async () => {
    const db = harness.freshDb();
    const ownerId = await localAccount(db, { owner: true });
    const ordinaryId = await localAccount(db, { owner: false });
    const owner = await db.collection('accounts').findOne({ _id: ownerId });
    assert.deepEqual(owner.identities.map(i => i.provider), ['local', 'local'], 'the owner holds its identity and its workspace\'s');
    const result = await sweepAbandonedLocalAccounts({ db, now: new Date(Date.now() + ABANDONED_LOCAL_GRACE_MS + 60 * 60 * 1000) });
    assert.deepEqual(result.swept, [ordinaryId], 'the control is swept, so the sweep ran');
    assert.equal(await db.collection('accounts').countDocuments({ _id: ownerId }), 1, 'the owner account is kept');
    assert.equal(await db.collection('account-workspaces').countDocuments({ accountId: ownerId }), 1, 'with its workspace');
  });
});
