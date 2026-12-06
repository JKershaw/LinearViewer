// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4672 — the re-link a "no readable stored credential" page offers must lead to sign-in, and signing in must repair it.
 *
 * Three things, each on its own seam:
 *   - the words and the door (`relinkNotice` with the unreadable-credential cause): Linear signs in at `/auth/linear`,
 *     never at Settings inside the failing workspace; Jira OAuth at its OAuth door; Basic Jira keeps the copy LIN-1885
 *     pins; a `local` workspace is never told to reconnect Jira;
 *   - the repair at the store: a credential that does not open reads absent, and a new write over it reads back, for
 *     the owner record and for the Connection;
 *   - the repair end to end at the Linear login callback: a person who signs in again, for a workspace the session
 *     already holds, ends with ONE workspace, ONE Connection, and a credential that reads, in both binding shapes.
 *
 * Unreadable credentials are planted by sealing for another place (never by comparing stored bytes, LIN-4661), on a
 * real MangoDB (`tests/fixtures/mango-tmpdir.js`), because an inline double cannot say what "does not open" reads as.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4672-relink.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { ConnectionStore, CONNECTIONS_COLLECTION, CONNECTION_TOKEN_PATH } from '../../lib/connection-store.js';
import { OwnerCredentialStore, OWNER_CREDENTIALS_COLLECTION } from '../../lib/owner-credential-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import * as seam from '../../lib/connection-credential.js';
import * as ws from '../../lib/workspace.js';
import { sealCredential } from '../../lib/credential-envelope.js';
import { relinkNotice, RELINK_CAUSE } from '../../lib/refresh-strategy.js';
import { createAuthRoutes } from '../../routes/auth.js';
import { withResolver } from './lin-3382-resolver-harness.js';

const CAUSE = { cause: RELINK_CAUSE.NO_READABLE_CREDENTIAL };

describe('LIN-4672: relinkNotice for a credential that cannot be read', () => {
  test('Linear signs in again at /auth/linear and says why; without the cause it is unchanged (Settings)', () => {
    const workspace = { provider: 'linear', urlKey: 'acme' };
    const notice = relinkNotice(workspace, CAUSE);
    assert.equal(notice.title, 'Credential Not Readable');
    assert.match(notice.message, /no readable stored credential/);
    assert.match(notice.message, /Sign in with Linear again/);
    assert.equal(notice.actionUrl, '/auth/linear');
    assert.doesNotMatch(notice.actionUrl, /settings/, 'Settings is inside the workspace that failed: the dead end');
    assert.equal(relinkNotice(workspace).actionUrl, '/workspace/acme/settings/sources', 'the old cause keeps its old door');
    assert.equal(relinkNotice({ urlKey: 'acme' }, CAUSE).actionUrl, '/auth/linear', 'a legacy providerless workspace is Linear');
  });

  test('Jira OAuth gets the OAuth door, whether the binding says so or is connection-backed with its row gone', () => {
    const oauth = { provider: 'jira', urlKey: 'acme', bindings: [{ provider: 'jira', scope: 'https://a.atlassian.net', credentials: { authType: 'oauth', cloudId: 'c', token: undefined } }] };
    const gone = { provider: 'jira', urlKey: 'acme', activeBinding: { provider: 'jira', scope: 'https://a.atlassian.net' }, bindings: [{ provider: 'jira', scope: 'https://a.atlassian.net', connectionId: 'acct::jira::https://a.atlassian.net' }] };
    for (const workspace of [oauth, gone]) {
      const notice = relinkNotice(workspace, CAUSE);
      assert.equal(notice.title, 'Credential Not Readable');
      assert.match(notice.message, /no readable stored credential for this Jira connection/);
      assert.equal(notice.actionUrl, '/auth/jira/oauth?mode=add-source&workspace=acme');
    }
  });

  test('Basic Jira keeps its LIN-1885 copy (it never stored a refresh token, so "unreadable" is not its failure)', () => {
    const basic = { provider: 'jira', urlKey: 'acme', bindings: [{ provider: 'jira', scope: 'https://a.atlassian.net', credentials: { email: 'a@b.c', token: 'api' } }] };
    assert.deepEqual(relinkNotice(basic, CAUSE), relinkNotice(basic));
    assert.equal(relinkNotice(basic, CAUSE).title, 'Access Token Invalid');
  });

  test('a local workspace is never told to reconnect Jira or Linear, with or without the cause', () => {
    const local = { provider: 'local', urlKey: 'acme' };
    assert.deepEqual(relinkNotice(local, CAUSE), relinkNotice(local));
    assert.doesNotMatch(relinkNotice(local, CAUSE).message, /Jira|Linear/);
  });
});

describe('LIN-4672: the re-link repairs the stored credential', () => {
  const harness = createMangoTmpdir('lin-4672-relink-');
  let db;
  before(() => harness.connect());
  after(() => harness.close());

  function stores() {
    db = harness.freshDb();
    return {
      connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
      ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
      accountStore: new AccountStore({ collection: db.collection('accounts') }),
      accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
    };
  }
  const elsewhere = (collection, field) => sealCredential('not-this-places-secret', { collection, id: 'some-other-id', field });
  const plantOwner = (id) => db.collection('owner-credentials').updateOne({ _id: id }, { $set: {
    token: elsewhere(OWNER_CREDENTIALS_COLLECTION, 'token'),
    refreshToken: elsewhere(OWNER_CREDENTIALS_COLLECTION, 'refreshToken'),
  } });
  const plantConnection = (id) => db.collection('connections').updateOne({ _id: id }, { $set: { [CONNECTION_TOKEN_PATH]: elsewhere(CONNECTIONS_COLLECTION, CONNECTION_TOKEN_PATH) } });

  test('store level: an owner record that does not open reads absent, and a put over it reads back', async () => {
    const s = stores();
    await s.ownerCredentialStore.put('acct', 'acme', { provider: 'linear', scope: 'org', token: 'OLD', refreshToken: 'R-OLD', tokenExpiresAt: 1 });
    await plantOwner(s.ownerCredentialStore._id('acct', 'acme', 'linear'));
    assert.equal(await s.ownerCredentialStore.get('acct', 'acme', 'linear'), null, 'unreadable reads as absent');
    await s.ownerCredentialStore.put('acct', 'acme', { provider: 'linear', scope: 'org', token: 'NEW', refreshToken: 'R-NEW', tokenExpiresAt: 2 });
    const repaired = await s.ownerCredentialStore.get('acct', 'acme', 'linear');
    assert.equal(repaired?.token, 'NEW');
    assert.equal(repaired?.refreshToken, 'R-NEW');
  });

  test('store level: a failed read can be told from an absent record when the caller asks for the throw', async () => {
    const s = stores();
    assert.equal(await s.ownerCredentialStore.get('acct', 'nothing', 'linear', { rethrow: true }), null, 'absent is null, not a throw');
    const broken = new OwnerCredentialStore({ collection: { findOne: async () => { throw new Error('store is down'); } } });
    const quiet = console.error;
    console.error = () => {};
    try {
      assert.equal(await broken.get('acct', 'acme', 'linear'), null, 'the default is unchanged: null');
      await assert.rejects(broken.get('acct', 'acme', 'linear', { rethrow: true }), /store is down/);
      await assert.rejects(broken.getByConnection('conn-1', { rethrow: true }), /store is down/);
    } finally {
      console.error = quiet;
    }
  });

  // The Linear login callback (routes/auth.js, GET /auth/callback) for a workspace the session already holds.
  function linearProvider() {
    return {
      name: 'linear',
      completeAuth: async () => ({ access_token: 'LIN_NEW', refresh_token: 'R-NEW', expires_in: 86400 }),
      fetchOrganization: async () => ({ id: 'org-a', name: 'Org A', urlKey: 'org-a' }),
      fetchViewer: async () => ({ id: 'viewer-a' }),
    };
  }
  async function relogin(s, session) {
    const router = createAuthRoutes({ ...withResolver(), provider: linearProvider(), ...s });
    const layer = router.stack.find(l => l.route?.path === '/auth/callback' && l.route.methods.get);
    const res = { statusCode: 200, redirectedTo: null, body: null, status(c) { this.statusCode = c; return this; }, send(b) { this.body = b; return this; }, redirect(u) { this.redirectedTo = u; return this; } };
    await layer.route.stack[layer.route.stack.length - 1].handle({ query: { code: 'c', state: 'st' }, session }, res);
    return res;
  }
  async function withLinearEnv(fn) {
    const saved = Object.fromEntries(['LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_REDIRECT_URI'].map(k => [k, process.env[k]]));
    for (const k of Object.keys(saved)) process.env[k] = 'set';
    try { return await fn(); } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }
  const sessionFor = (accountId, workspaces) => ({
    accountId, workspaces, activeWorkspaceId: 'org-a', oauthState: 'st', oauthStateAt: Date.now(),
    save(cb) { cb && cb(); },
    regenerate(cb) { for (const k of Object.keys(this)) if (typeof this[k] !== 'function') delete this[k]; cb(); },
  });

  test('callback, LEGACY shape: signing in again over an unreadable owner record leaves one workspace and a credential that reads', async () => {
    await withLinearEnv(async () => {
      const s = stores();
      const acct = await s.accountStore.createAccount();
      await s.accountStore.linkIdentity(acct._id, 'linear', 'viewer-a');
      await s.ownerCredentialStore.put(acct._id, 'org-a', { provider: 'linear', scope: 'org-a', token: 'OLD', refreshToken: 'R-OLD', tokenExpiresAt: 1 });
      await plantOwner(s.ownerCredentialStore._id(acct._id, 'org-a', 'linear'));
      assert.equal(await s.ownerCredentialStore.get(acct._id, 'org-a', 'linear'), null, 'precondition: unreadable');
      const container = { id: 'org-a', name: 'Org A', urlKey: 'org-a', provider: 'linear', accessToken: 'OLD', tokenExpiresAt: 1, bindings: [{ provider: 'linear', scope: 'org-a', credentials: { token: 'OLD', tokenExpiresAt: 1 } }] };
      const session = sessionFor(acct._id, [container]);

      const res = await relogin(s, session);
      assert.equal(res.redirectedTo, '/workspace/org-a/');
      assert.equal(session.workspaces.length, 1, 'one workspace, not a duplicate');
      assert.equal(ws.getWorkspaceToken(session.workspaces[0]), 'LIN_NEW');
      const stored = await s.ownerCredentialStore.get(acct._id, 'org-a', 'linear');
      assert.equal(stored?.refreshToken, 'R-NEW', 'the stored credential reads again');
    });
  });

  test('callback, CONNECTION-BACKED shape: signing in again over an unreadable Connection and record leaves one workspace, ONE Connection, and a credential that reads', async () => {
    await withLinearEnv(async () => {
      const s = stores();
      const acct = await s.accountStore.createAccount();
      await s.accountStore.linkIdentity(acct._id, 'linear', 'viewer-a');
      const credentials = { token: 'OLD', tokenExpiresAt: 1 };
      const container = { id: 'org-a', name: 'Org A', urlKey: 'org-a', bindings: [] };
      const persisted = { accountId: acct._id, workspaces: [container] };
      ws.linkProvider(container, 'linear', 'org-a', credentials);
      const converted = await seam.convertToConnectionBacked({ connectionStore: s.connectionStore, ownerCredentialStore: s.ownerCredentialStore, session: persisted, accountId: acct._id, workspaceId: 'org-a', provider: 'linear', scope: 'org-a', credentials, refreshToken: 'R-OLD', prior: 'none', writesEnabled: true });
      assert.equal(converted.connectionBacked, true, 'precondition: the binding is connection-backed');
      await plantConnection(converted.connectionId);
      await plantOwner(converted.connectionId);
      assert.equal((await s.connectionStore.readConnectionById(converted.connectionId)).credentials.token, undefined, 'precondition: the Connection token is unreadable');
      assert.equal(await s.ownerCredentialStore.getByConnection(converted.connectionId), null, 'precondition: the connection-keyed record is unreadable');

      const session = sessionFor(acct._id, structuredClone(persisted.workspaces));
      const res = await relogin(s, session);
      assert.equal(res.redirectedTo, '/workspace/org-a/');
      assert.equal(session.workspaces.length, 1, 'one workspace, not a duplicate');

      const connections = await db.collection('connections').find({ accountId: acct._id }).toArray();
      assert.equal(connections.length, 1, 'one Connection: the login repairs it rather than minting a second');
      const repaired = await s.connectionStore.readConnectionById(connections[0]._id);
      assert.equal(repaired.credentials.token, 'LIN_NEW', 'the Connection token reads again');
      const record = await s.ownerCredentialStore.getByConnection(connections[0]._id);
      assert.equal(record?.refreshToken, 'R-NEW', 'the connection-keyed refresh record reads again');
    });
  });
});
