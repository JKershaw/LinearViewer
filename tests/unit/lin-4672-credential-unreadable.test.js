// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4672 — a workspace whose stored credential is missing or does not open says so and offers a re-link.
 *
 * LIN-4661 seals every stored provider secret to its place, so one that does not open reads ABSENT. For a
 * connection-backed binding (the default since LIN-3124) the workspace is then hydrated with no token on every
 * request. Before this change: Jira failed inside its provider client with a plain error before any refresh arm and
 * every page drew the generic upstream page; Linear reached the 401 ladder and answered a generic 503 page, or
 * (legacy shape) removed the workspace. Now the request gate in `ensureValidToken` and the two failure ladders ask
 * ONE read-based check (`createCredentialReadability`) and draw the credential notice: 401, the workspace and
 * session kept, nothing deleted or evicted, a re-link that signs in at the provider.
 *
 * `ensureValidToken` and `handleUnauthorizedError` live in server.js, which is not import-safe in a unit test, so,
 * like the LIN-1885 / LIN-3124 harnesses, their REAL bodies are sliced and run in a node:vm context, over the REAL
 * stores (MangoDB on a tmpdir, so a sealed credential really reads absent) and the real credential-readability check.
 * Only the provider network and the page render are faked.
 *
 * Every "unreadable" case plants the bad credential by sealing a value for ANOTHER place, as a key or storage
 * fault would leave it, and never compares stored bytes (LIN-4661).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4672-credential-unreadable.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { ConnectionStore, CONNECTIONS_COLLECTION, CONNECTION_TOKEN_PATH } from '../../lib/connection-store.js';
import { OwnerCredentialStore, OWNER_CREDENTIALS_COLLECTION } from '../../lib/owner-credential-store.js';
import * as seam from '../../lib/connection-credential.js';
import * as bindingModule from '../../lib/connection-binding.js';
import * as ws from '../../lib/workspace.js';
import { sealCredential } from '../../lib/credential-envelope.js';
import { REFRESH_STRATEGY, refreshDeclarationFor, relinkNotice } from '../../lib/refresh-strategy.js';
import { renderSourceErrorPage } from '../../lib/render-pages.js';
import { errorReference } from '../../lib/errors.js';
import { isDefinitiveRevocation, isTransientRefreshFailure, TokenRefreshError } from '../../lib/token-refresh.js';
import { TOKEN_REFRESH_BUFFER_MS, selectOwnerSessionRow } from '../../lib/workspace-token-resolver.js';
import { fingerprintCredential } from '../../lib/credential-diagnostics.js';
import { CREDENTIAL_LIFECYCLE_EVENT_KINDS } from '../../lib/credential-lifecycle-events.js';
import { createRefreshOnResolveGate } from '../../lib/refresh-on-resolve-gate.js';
import { withCredentialReadability } from './helpers/credential-readability-world.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { createWorkspaceRestore } from '../../lib/account-workspace-restore.js';

const SERVER_SRC = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
const ACCT = 'acct-4672';

/** A top-level `[async ]function NAME(` of server.js, to its top-level close. */
function sliceServerFunction(name) {
  const asyncStart = SERVER_SRC.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : SERVER_SRC.indexOf(`\nfunction ${name}(`) + 1;
  assert.ok(start > 0, `${name} not found in server.js`);
  return SERVER_SRC.slice(start, SERVER_SRC.indexOf('\n}\n', start) + 2);
}

function makeRes() {
  return {
    statusCode: 200, body: null, redirectedTo: null,
    status(code) { this.statusCode = code; return this; },
    send(body) { this.body = body; return this; },
    redirect(url) { this.redirectedTo = url; return this; },
  };
}

describe('LIN-4672: no readable stored credential at the point of use', () => {
  const harness = createMangoTmpdir('lin-4672-');
  let db;
  before(() => harness.connect());
  after(() => harness.close());

  function stores() {
    db = harness.freshDb();
    return {
      db,
      connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
      ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    };
  }

  /** A secret sealed for ANOTHER place: what a key change or a copied row leaves behind. It never opens here. */
  const elsewhere = (collection, field) => sealCredential('not-this-places-secret', { collection, id: 'some-other-id', field });

  /** Make a connection-backed binding's stored credential unreadable, in every home it has. */
  async function plantUnreadableConnection(s, connectionId, { connection = true, record = true } = {}) {
    if (connection) {
      await db.collection('connections').updateOne({ _id: connectionId }, { $set: { [CONNECTION_TOKEN_PATH]: elsewhere(CONNECTIONS_COLLECTION, CONNECTION_TOKEN_PATH) } });
    }
    if (record) {
      await db.collection('owner-credentials').updateOne({ _id: connectionId }, { $set: {
        token: elsewhere(OWNER_CREDENTIALS_COLLECTION, 'token'),
        refreshToken: elsewhere(OWNER_CREDENTIALS_COLLECTION, 'refreshToken'),
      } });
    }
  }

  /** A connection-backed session, round-tripped and hydrated exactly as the middleware does, BEFORE any planting. */
  async function connectionBackedSession(s, { provider = 'linear', expiresAt = Date.now() + 3600_000 } = {}) {
    const credentials = provider === 'jira'
      ? { token: 'ACCESS', authType: 'oauth', cloudId: 'cid', tokenExpiresAt: expiresAt }
      : { token: 'ACCESS', tokenExpiresAt: expiresAt };
    const scope = provider === 'jira' ? 'https://acme.atlassian.net' : 'org-1';
    const session = { accountId: ACCT, workspaces: [{ id: 'ws-1', urlKey: 'acme', bindings: [] }] };
    ws.linkProvider(session.workspaces[0], provider, scope, credentials);
    const out = await seam.convertToConnectionBacked({ connectionStore: s.connectionStore, ownerCredentialStore: s.ownerCredentialStore, session, accountId: ACCT, workspaceId: 'ws-1', provider, scope, credentials, refreshToken: 'R1', prior: 'none', writesEnabled: true });
    assert.equal(out.connectionBacked, true);
    return { session, connectionId: out.connectionId };
  }

  /** The request as it arrives: a fresh copy of the persisted session, hydrated from the stores. */
  async function hydrated(s, session) {
    const fresh = structuredClone(session);
    fresh.destroy = (cb) => { fresh.__destroyed = true; cb?.(); };
    await seam.hydrateSession(fresh, { connectionStore: s.connectionStore });
    return fresh;
  }

  /** A legacy (session-carried, durable-record-keyed) Linear workspace with an expired token. */
  async function legacyLinearSession(s, { record = true } = {}) {
    const session = {
      accountId: ACCT,
      activeWorkspaceId: 'ws-1',
      workspaces: [{ id: 'ws-1', urlKey: 'acme', provider: 'linear', accessToken: 'ACCESS', tokenExpiresAt: Date.now() - 60_000 }],
    };
    if (record) await s.ownerCredentialStore.put(ACCT, 'acme', { provider: 'linear', scope: 'ws-1', token: 'ACCESS', refreshToken: 'R1', tokenExpiresAt: Date.now() - 60_000 });
    session.destroy = (cb) => { session.__destroyed = true; cb?.(); };
    return session;
  }
  async function plantUnreadableLegacy(s) {
    await db.collection('owner-credentials').updateOne({ _id: s.ownerCredentialStore._id(ACCT, 'acme', 'linear') }, { $set: {
      token: elsewhere(OWNER_CREDENTIALS_COLLECTION, 'token'),
      refreshToken: elsewhere(OWNER_CREDENTIALS_COLLECTION, 'refreshToken'),
    } });
  }

  function connectionAccessFor(s, refreshConnection) {
    return seam.createConnectionAccess({
      connectionStore: s.connectionStore, ownerCredentialStore: s.ownerCredentialStore, refreshConnection,
      selectOwnerSessionRow, normalizeProvider: ws.normalizeProvider, fingerprintCredential,
      gate: createRefreshOnResolveGate(), bufferMs: TOKEN_REFRESH_BUFFER_MS,
    });
  }

  /** The free identifiers of the sliced server.js bodies. Reads go to the REAL stores; the render and provider are faked. */
  function serverContext(s, calls, extra = {}) {
    const context = vm.createContext({
      REFRESH_STRATEGY, refreshDeclarationFor, normalizeProvider: ws.normalizeProvider, isDefinitiveRevocation, isTransientRefreshFailure,
      rehydrateAfterRefresh: seam.rehydrateAfterRefresh,
      activeConnectionBackedBinding: bindingModule.activeConnectionBackedBinding,
      isConnectionBacked: bindingModule.isConnectionBacked,
      getActiveWorkspace: ws.getActiveWorkspace, getWorkspaceTokenExpiry: ws.getWorkspaceTokenExpiry,
      applyAccessTokenToWorkspace: ws.applyAccessTokenToWorkspace, removeWorkspace: ws.removeWorkspace,
      TOKEN_REFRESH_BUFFER_MS, fingerprintCredential, CREDENTIAL_LIFECYCLE_EVENT_KINDS,
      connectionStore: s.connectionStore, ownerCredentialStore: s.ownerCredentialStore,
      releaseConnectionCredential: async () => { calls.released = (calls.released || 0) + 1; },
      workspaceRemovalRevoker: { revoke: async () => ({}) },
      evictReferentFor: () => () => {},
      evictWorkspaceTokenPair: (_e, urlKey) => { (calls.evictions ||= []).push(urlKey); },
      // LIN-4701 (D10): an account without an email identity ends its session as before.
      keepsSignedInWithoutWorkspaces: async () => false,
      evictWorkspaceToken: () => {}, evictAllWorkspaceTokens: () => {},
      refreshOnResolveGate: { shouldAttempt: () => true },
      credentialLifecycleEventStore: { recordEvent: async () => {} },
      refreshExchangeFor: () => async () => ({}),
      remintActiveCredential: async () => {},
      getProviderForWorkspace: () => ({}),
      refreshOwnerCredential: async () => null,
      saveSession: async () => {},
      renderSourceErrorPage, errorReference, relinkNotice,
      renderErrorPage: (title, message, opts) => { (calls.pages ||= []).push({ title, message, opts }); return `<${title}>`; },
      handleWorkspaceRemoval: async (_session, id, res, deleteDurable) => { calls.removal = { id, deleteDurable }; return res.status(302).send('removed'); },
      renderDashboardAfterRefresh: async () => 'rendered',
      handleTokenRefreshAndRetry: async () => { throw new Error('legacy retry not expected'); },
      console: { log() {}, warn() {}, error() {} },
      ...extra,
    });
    return withCredentialReadability(context);
  }

  function runSliced(context, name) {
    return vm.runInContext([
      sliceServerFunction('activeConnectionIdForWorkspace'),
      sliceServerFunction('sendRelinkNotice'),
      sliceServerFunction('sendUnreadableCredentialNotice'),
      sliceServerFunction('sendNotice'),
      sliceServerFunction(name),
      name,
    ].join('\n'), context);
  }

  /** Drive ensureValidToken for a hydrated session; resolves with what happened. */
  async function request(s, session, calls, extra) {
    const context = serverContext(s, calls, extra);
    const ensureValidToken = runSliced(context, 'ensureValidToken');
    const res = makeRes();
    let nextCalled = false;
    await ensureValidToken({ session }, res, () => { nextCalled = true; });
    return { res, nextCalled };
  }

  /** Drive handleUnauthorizedError (the 401 ladder). */
  async function ladder(s, workspace, session, calls, extra) {
    const context = serverContext(s, calls, extra);
    const fn = runSliced(context, 'handleUnauthorizedError');
    const res = makeRes();
    await fn(workspace, session, 'team-1', { selectedAssignee: 'all', resolvedAssigneeName: null }, null, res);
    return { res };
  }

  const assertCredentialNotice = (calls, res, { actionUrl }) => {
    assert.equal(res.statusCode, 401);
    assert.equal(calls.pages?.length, 1, 'one page is drawn');
    assert.equal(calls.pages[0].title, 'Credential Not Readable');
    assert.match(calls.pages[0].message, /no readable stored credential/);
    assert.equal(calls.pages[0].opts.actionUrl, actionUrl, 'the re-link signs in at the provider');
    assert.doesNotMatch(calls.pages[0].opts.actionUrl, /\/settings/, 'never back into the failing workspace');
    assert.equal(calls.removal, undefined, 'the workspace is not removed');
    assert.equal(calls.released, undefined, 'no credential is released');
    assert.equal(calls.evictions, undefined, 'nothing is evicted');
  };

  // ---------------------------------------------------------------------------
  // The request gate: before any refresh arm, before any route
  // ---------------------------------------------------------------------------
  describe('the request gate (a connection-backed binding hydrated with no token)', () => {
    test('connection-backed Jira OAuth, token unreadable, expiry in the FUTURE: the credential notice with the Jira re-link, before any route runs', async () => {
      const s = stores();
      const { session, connectionId } = await connectionBackedSession(s, { provider: 'jira' });
      await plantUnreadableConnection(s, connectionId);
      const request1 = await hydrated(s, session);
      assert.equal(ws.getWorkspaceToken(request1.workspaces[0]), undefined, 'precondition: hydration left no token');
      assert.ok(ws.getWorkspaceTokenExpiry(request1.workspaces[0]) > Date.now(), 'precondition: the unsealed expiry still reads as in the future');

      const calls = {};
      const refreshes = [];
      const { res, nextCalled } = await request(s, request1, calls, { connectionAccess: connectionAccessFor(s, async (id) => { refreshes.push(id); return null; }) });

      assert.equal(nextCalled, false, 'the route never runs, so no page draws the generic upstream error');
      assertCredentialNotice(calls, res, { actionUrl: '/auth/jira/oauth?mode=add-source&workspace=acme' });
      assert.match(calls.pages[0].message, /Jira/);
      assert.deepEqual(refreshes, [], 'nothing to refresh');
      assert.equal(request1.workspaces.length, 1, 'the workspace stays on the session');
      assert.equal(request1.__destroyed, undefined);
    });

    test('connection-backed Linear, token unreadable: the credential notice, no refresh, no removal', async () => {
      const s = stores();
      const { session, connectionId } = await connectionBackedSession(s, { provider: 'linear' });
      await plantUnreadableConnection(s, connectionId);
      const request1 = await hydrated(s, session);

      const calls = {};
      const refreshes = [];
      const { res, nextCalled } = await request(s, request1, calls, { connectionAccess: connectionAccessFor(s, async (id) => { refreshes.push(id); return null; }) });

      assert.equal(nextCalled, false);
      assertCredentialNotice(calls, res, { actionUrl: '/auth/linear' });
      assert.deepEqual(refreshes, []);
      assert.equal(request1.workspaces.length, 1);
    });

    test('the Connection row is GONE (its credential is missing, not just unreadable): the same notice', async () => {
      const s = stores();
      const { session, connectionId } = await connectionBackedSession(s, { provider: 'jira' });
      await db.collection('connections').deleteOne({ _id: connectionId });
      await db.collection('owner-credentials').deleteOne({ _id: connectionId });
      const request1 = await hydrated(s, session);

      const calls = {};
      const { res } = await request(s, request1, calls, { connectionAccess: connectionAccessFor(s, async () => null) });
      assertCredentialNotice(calls, res, { actionUrl: '/auth/jira/oauth?mode=add-source&workspace=acme' });
    });

    test('only the Connection mirror is unreadable and the refresh record reads: it SELF-HEALS through a refresh, no notice', async () => {
      const s = stores();
      const { session, connectionId } = await connectionBackedSession(s, { provider: 'linear' });
      await plantUnreadableConnection(s, connectionId, { connection: true, record: false });
      const request1 = await hydrated(s, session);
      assert.equal(ws.getWorkspaceToken(request1.workspaces[0]), undefined, 'precondition');

      const calls = {};
      const refreshes = [];
      const access = connectionAccessFor(s, async (id) => { refreshes.push(id); return { token: 'MINTED', expiresAt: Date.now() + 3600_000, provider: 'linear' }; });
      const { res, nextCalled } = await request(s, request1, calls, { connectionAccess: access });

      assert.deepEqual(refreshes, [connectionId], 'an absent token counts as needing a refresh (before: NaN, so nothing ever repaired it)');
      assert.equal(nextCalled, true, 'the request proceeds on the re-minted token');
      assert.equal(calls.pages, undefined, 'no notice');
      assert.equal(res.statusCode, 200);
      assert.equal(ws.getWorkspaceToken(request1.workspaces[0]), 'MINTED');
    });

    test('a failed READ is "unknown": the request proceeds as before, with no notice and no refresh', async () => {
      const s = stores();
      const { session, connectionId } = await connectionBackedSession(s, { provider: 'linear' });
      await plantUnreadableConnection(s, connectionId);
      const request1 = await hydrated(s, session);
      const failing = Object.create(s.ownerCredentialStore);
      failing.getByConnection = async () => { throw new Error('store is down'); };

      const calls = {};
      const refreshes = [];
      const { res, nextCalled } = await request(s, request1, calls, {
        ownerCredentialStore: failing,
        connectionAccess: connectionAccessFor(s, async (id) => { refreshes.push(id); return null; }),
      });
      assert.equal(nextCalled, true);
      assert.equal(calls.pages, undefined, 'an outage is not "your credential is unreadable"');
      assert.deepEqual(refreshes, []);
      assert.equal(res.statusCode, 200);
    });

    test('a HEALTHY request pays no store read for the check', async () => {
      const s = stores();
      const { session } = await connectionBackedSession(s, { provider: 'linear' });
      const request1 = await hydrated(s, session);
      assert.ok(ws.getWorkspaceToken(request1.workspaces[0]), 'precondition: hydrated with a token');
      const reads = [];
      const counting = Object.create(s.ownerCredentialStore);
      counting.getByConnection = async (...a) => { reads.push('getByConnection'); return s.ownerCredentialStore.getByConnection(...a); };
      const countingConnections = Object.create(s.connectionStore);
      countingConnections.readConnectionOutcome = async (...a) => { reads.push('readConnectionOutcome'); return s.connectionStore.readConnectionOutcome(...a); };

      const calls = {};
      const { nextCalled } = await request(s, request1, calls, { ownerCredentialStore: counting, connectionStore: countingConnections, connectionAccess: connectionAccessFor(s, async () => null) });
      assert.equal(nextCalled, true);
      assert.deepEqual(reads, []);
    });
  });

  // ---------------------------------------------------------------------------
  // The proactive failure arm (a refresh that found nothing to refresh)
  // ---------------------------------------------------------------------------
  describe('ensureValidToken: a refresh that finds nothing to refresh', () => {
    test('legacy Linear, expired token, owner record unreadable: the notice, the workspace is KEPT (it was removed)', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      await plantUnreadableLegacy(s);

      const calls = {};
      const { res, nextCalled } = await request(s, session, calls);
      assert.equal(nextCalled, false);
      assertCredentialNotice(calls, res, { actionUrl: '/auth/linear' });
      assert.equal(session.workspaces.length, 1);
      assert.equal(session.__destroyed, undefined, 'the session is not destroyed');
    });

    test('legacy Linear, owner record ABSENT: the same', async () => {
      const s = stores();
      const session = await legacyLinearSession(s, { record: false });
      const calls = {};
      const { res } = await request(s, session, calls);
      assertCredentialNotice(calls, res, { actionUrl: '/auth/linear' });
      assert.equal(session.workspaces.length, 1);
    });

    // The cases the changed guard was there to protect: the change keys on the READ, never on a null or a message.
    test('guard: a null refresh with a READABLE record still removes the Linear workspace, as before', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      const calls = {};
      const { res } = await request(s, session, calls);
      assert.equal(session.workspaces.length, 0, 'unchanged: the old removal for a failure that is not "nothing readable"');
      assert.equal(calls.pages, undefined);
      assert.equal(res.statusCode, 200);
    });

    test('guard: a definitive revocation still removes the Linear workspace and deletes the credential', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      const calls = {};
      const { nextCalled } = await request(s, session, calls, { refreshOwnerCredential: async () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); } });
      assert.equal(nextCalled, false);
      assert.equal(session.workspaces.length, 0);
      assert.equal(await s.ownerCredentialStore.get(ACCT, 'acme', 'linear'), null, 'the dead credential is deleted');
      assert.equal(calls.pages, undefined);
    });

    test('guard: even with an unreadable record, a revocation answer still wins (the store is not asked)', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      await plantUnreadableLegacy(s);
      const calls = {};
      await request(s, session, calls, { refreshOwnerCredential: async () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); } });
      assert.equal(session.workspaces.length, 0, 'revocation removes, as before');
      assert.equal(calls.pages, undefined);
    });

    test('guard: a transient failure still answers 503 and keeps everything', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      const calls = {};
      const { res } = await request(s, session, calls, { refreshOwnerCredential: async () => { throw new TokenRefreshError('upstream 503', 'NETWORK'); } });
      assert.equal(res.statusCode, 503);
      assert.equal(session.workspaces.length, 1);
    });

    test('guard: connection-backed Linear, expired token, refresh answers null (a gate suppression) with a READABLE record: not "unreadable", behaves as before', async () => {
      const s = stores();
      const { session } = await connectionBackedSession(s, { provider: 'linear', expiresAt: Date.now() - 60_000 });
      const request1 = await hydrated(s, session);
      assert.ok(ws.getWorkspaceToken(request1.workspaces[0]), 'precondition: the token is there but expired');
      const calls = {};
      const { res } = await request(s, request1, calls, { connectionAccess: connectionAccessFor(s, async () => null) });
      assert.equal(calls.pages, undefined, 'no credential notice: the record reads');
      assert.equal(request1.workspaces.length, 0, 'the old removal, unchanged');
      assert.equal(res.statusCode, 200);
    });
  });

  // ---------------------------------------------------------------------------
  // The 401 ladder
  // ---------------------------------------------------------------------------
  describe('handleUnauthorizedError (the 401 ladder)', () => {
    test('connection-backed Linear, record unreadable: the credential notice, NOT the generic 503 source page', async () => {
      const s = stores();
      const { session, connectionId } = await connectionBackedSession(s, { provider: 'linear' });
      await plantUnreadableConnection(s, connectionId, { connection: false, record: true });
      const request1 = await hydrated(s, session);
      const calls = {};
      const { res } = await ladder(s, request1.workspaces[0], request1, calls, { connectionAccess: connectionAccessFor(s, async () => null) });
      assertCredentialNotice(calls, res, { actionUrl: '/auth/linear' });
      assert.equal(request1.workspaces.length, 1);
    });

    test('guard: the same 401 with a READABLE record and a null refresh keeps the old 503 page', async () => {
      const s = stores();
      const { session } = await connectionBackedSession(s, { provider: 'linear' });
      const request1 = await hydrated(s, session);
      const calls = {};
      const { res } = await ladder(s, request1.workspaces[0], request1, calls, { connectionAccess: connectionAccessFor(s, async () => null) });
      assert.equal(res.statusCode, 503);
      assert.notEqual(calls.pages?.[0]?.title, 'Credential Not Readable');
    });

    test('connection-backed Jira OAuth, record unreadable: the notice says so (it said only "no longer valid")', async () => {
      const s = stores();
      const { session, connectionId } = await connectionBackedSession(s, { provider: 'jira' });
      await plantUnreadableConnection(s, connectionId, { connection: false, record: true });
      const request1 = await hydrated(s, session);
      const calls = {};
      const { res } = await ladder(s, request1.workspaces[0], request1, calls, { connectionAccess: connectionAccessFor(s, async () => null) });
      assertCredentialNotice(calls, res, { actionUrl: '/auth/jira/oauth?mode=add-source&workspace=acme' });
    });

    test('legacy Linear, no readable record (the durableRecord miss): the notice, the workspace is kept (it was removed)', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      await plantUnreadableLegacy(s);
      const calls = {};
      const { res } = await ladder(s, session.workspaces[0], session, calls);
      assertCredentialNotice(calls, res, { actionUrl: '/auth/linear' });
      assert.equal(session.workspaces.length, 1);
    });

    test('legacy Linear, a READABLE record that is gone or sealed elsewhere when the refresh re-reads it (the `No durable` throw): the notice, the workspace is kept', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      const calls = {};
      // The record reads at the top of the ladder (so `durableRecord.refreshToken` is truthy), then the refresh seam finds
      // it sealed elsewhere and throws the plain `No durable ...` Error. The retry is the only thing between the two reads.
      const { res } = await ladder(s, session.workspaces[0], session, calls, {
        handleTokenRefreshAndRetry: async () => {
          await plantUnreadableLegacy(s);
          throw new Error('No durable linear credential to refresh workspace ws-1');
        },
      });
      assertCredentialNotice(calls, res, { actionUrl: '/auth/linear' });
      assert.equal(session.workspaces.length, 1);
      assert.equal(calls.removal, undefined);
    });

    test('guard: the same plain failure with a READABLE record afterwards is not "unreadable": it keeps the old 503 page and the workspace', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      const calls = {};
      const { res } = await ladder(s, session.workspaces[0], session, calls, {
        handleTokenRefreshAndRetry: async () => { throw new Error('post-refresh render failed'); },
      });
      assert.equal(res.statusCode, 503);
      assert.notEqual(calls.pages?.[0]?.title, 'Credential Not Readable');
      assert.equal(calls.removal, undefined);
    });

    test('legacy Linear, the durableRecord miss with a FAILED read: "unknown", not "unreadable" — the pre-LIN-4672 removal, as ensureValidToken does', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      await plantUnreadableLegacy(s);
      const calls = {};
      // `get` swallows a failed read into null (the miss), but the readability check asks for the error to surface.
      const failing = Object.create(s.ownerCredentialStore);
      failing.get = async (...args) => {
        if (args[3]?.rethrow) throw new Error('store is down');
        return null;
      };
      await ladder(s, session.workspaces[0], session, calls, { ownerCredentialStore: failing });
      assert.equal(calls.pages, undefined, 'an outage is not "your credential is unreadable"');
      assert.deepEqual(calls.removal, { id: 'ws-1', deleteDurable: undefined });
    });

    test('guard: a definitive revocation on the ladder still removes the Linear workspace', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      const calls = {};
      await ladder(s, session.workspaces[0], session, calls, { handleTokenRefreshAndRetry: async () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); } });
      assert.deepEqual(calls.removal, { id: 'ws-1', deleteDurable: true });
      assert.equal(calls.pages, undefined);
    });

    test('guard: a transient failure on the ladder still answers 503', async () => {
      const s = stores();
      const session = await legacyLinearSession(s);
      const calls = {};
      const { res } = await ladder(s, session.workspaces[0], session, calls, { handleTokenRefreshAndRetry: async () => { throw new TokenRefreshError('upstream 503', 'NETWORK'); } });
      assert.equal(res.statusCode, 503);
      assert.equal(calls.removal, undefined);
    });
  });
  // ---------------------------------------------------------------------------
  // LIN-4701 (D2 outcome 3, D10; plan witness 8): the same 1754 arm on an account with an email identity.
  // ---------------------------------------------------------------------------
  describe('LIN-4701: a lost Linear credential whose Connection is kept does not loop or sign an email account out', () => {
    /** The restore over the same real stores, for an account (ACCT) with an email identity, its edge and registry row. */
    async function restoreFor(s) {
      const accountWorkspaceStore = new AccountWorkspaceStore({ collection: db.collection('account-workspaces') });
      const workspaceStore = new WorkspaceStore({ collection: db.collection('workspaces') });
      await accountWorkspaceStore.bindAccountToWorkspace(ACCT, 'ws-1');
      await workspaceStore.registerWorkspace({ id: 'ws-1', urlKey: 'acme', provider: 'linear' });
      const accountStore = { resolveCanonicalAccountId: async (id) => id, listMergedAccounts: async () => [], listEmailIdentities: async () => ['person@x.io'] };
      return createWorkspaceRestore({
        accountStore, accountWorkspaceStore, workspaceStore,
        readAccountReferents: seam.createAccountReferentReader({ connectionStore: s.connectionStore }),
      });
    }

    /** One page load that fails its refresh non-definitively (a null refresh with a readable record: the 1754 arm). */
    async function failingLoad(s, session, keeps) {
      const calls = {};
      const { res } = await request(s, session, calls, {
        connectionAccess: connectionAccessFor(s, async () => null),
        keepsSignedInWithoutWorkspaces: async () => keeps,
      });
      return { res, calls };
    }

    test('the drop keeps the session, lands on /account, and the reconcile does not put it back (no loop)', async () => {
      const s = stores();
      const { session } = await connectionBackedSession(s, { provider: 'linear', expiresAt: Date.now() - 60_000 });
      const restore = await restoreFor(s);
      const page1 = await hydrated(s, session);

      const { res } = await failingLoad(s, page1, true);
      assert.equal(page1.workspaces.length, 0, 'the failed workspace leaves the session (as before)');
      assert.equal(page1.__destroyed, undefined, 'the session is kept: the account has an email identity');
      assert.equal(res.redirectedTo, '/account');
      assert.deepEqual(ws.lostWorkspaces(page1).map(e => e.urlKey), ['acme'], 'it is on the lost list');

      // The next page after the stamp lapses: the Connection is still there, so without the lost list this re-adds it.
      const reconciled = await restore.reconcile(page1);
      assert.ok(reconciled.ok);
      assert.deepEqual(reconciled.added, [], 'not re-added: no second failure follows');
      assert.equal(page1.workspaces.length, 0);
      const view = await restore.accountPageView(page1);
      assert.deepEqual(view.reconnect.map(r => r.urlKey), ['acme'], 'shown as Reconnect on the account page');
    });

    test('the bound: a fresh sign-in restores it once, one more failure drops it once; re-adding clears the Reconnect', async () => {
      const s = stores();
      await connectionBackedSession(s, { provider: 'linear', expiresAt: Date.now() - 60_000 });
      const restore = await restoreFor(s);

      // A fresh sign-in: a new session, no lost list.
      const fresh = { accountId: ACCT, workspaces: [] };
      fresh.destroy = (cb) => { fresh.__destroyed = true; cb?.(); };
      const first = await restore.reconcile(fresh);
      assert.deepEqual(first.added, ['acme'], 'tried once more on a fresh sign-in (today\'s self-heal-on-re-login)');
      await seam.hydrateSession(fresh, { connectionStore: s.connectionStore });
      await failingLoad(s, fresh, true);
      assert.equal(fresh.workspaces.length, 0, 'it still fails, so it drops once more');
      assert.deepEqual((await restore.reconcile(fresh)).added, [], 'and stays dropped for this sign-in');

      // Re-adding it (any add path goes through upsertWorkspace) takes it off the lost list.
      ws.upsertWorkspace(fresh, { id: 'ws-1', urlKey: 'acme', name: 'Acme', provider: 'linear', bindings: [{ provider: 'linear', scope: 'org-1', connectionId: `${ACCT}::linear::org-1` }], activeBinding: { provider: 'linear', scope: 'org-1' } });
      assert.deepEqual(ws.lostWorkspaces(fresh), []);
      assert.deepEqual((await restore.accountPageView(fresh)).reconnect, []);
    });

    test('an account without an email identity: the session ends exactly as before', async () => {
      const s = stores();
      const { session } = await connectionBackedSession(s, { provider: 'linear', expiresAt: Date.now() - 60_000 });
      const page1 = await hydrated(s, session);
      const { res } = await failingLoad(s, page1, false);
      assert.equal(page1.workspaces.length, 0);
      assert.equal(page1.__destroyed, true, 'destroyed, as today');
      assert.equal(res.redirectedTo, '/');
    });
  });
});
