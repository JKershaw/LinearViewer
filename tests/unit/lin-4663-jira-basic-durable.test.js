// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4663 (LIN-1522 piece 5, plan D6), witness W7: a Jira Basic API token lives only as an envelope in its
 * Connection record, and no session row holds a copy.
 *
 * decision-15b9423e (the person who asked) reverses ruling `lin3127-jira-basic-retention`: the token is stored
 * durably, encrypted, and the session copy goes. Everything here runs on a real MangoDB (tests/fixtures/mango-tmpdir.js)
 * with sessions loaded and saved through the real MongoSessionStore, so rows are written exactly as production writes
 * them, through the codec (lib/session-codec.js).
 *
 *   1. End to end: the Basic link lands connection-backed; the session row holds no token; a hydrated request hands the
 *      Jira client `{email, apiToken}`; the proxy's connection-backed resolve and the credential invariant sweep resolve
 *      it from the Connection. A re-link with a rotated token succeeds. OAuth over Basic leaves no Basic token; Basic
 *      over an unreferenced OAuth row replaces it. Every collection is dumped and the sentinel counted: one copy, an
 *      envelope, in `connections`.
 *   2. Legacy OAuth Jira is not caught by the new rule.
 *   3. Legacy Basic sessions, seeded raw as production holds them (plaintext and sealed), are dead: `get` destroys the
 *      row, the shared reader skips it, the purge counts it. A fresh Basic link then holds exactly one envelope; with
 *      CONNECTION_BACKED_WRITES off it fails on the retry page and no document holds the sentinel.
 *   4. The guard being loosened (the reversed ruling): after each delete path (unlink one binding, workspace teardown,
 *      account erasure, merge confirm's orphan sweep) no document in any collection holds the Basic sentinel.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { isCredentialEnvelope } from '../../lib/credential-envelope.js';
import { SESSIONS_COLLECTION, readSessionRows, readSessionRow } from '../../lib/session-codec.js';
import { MongoSessionStore } from '../../lib/session-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { ConnectionStore, CONNECTION_TOKEN_PATH } from '../../lib/connection-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { createJiraAuthRoutes } from '../../routes/jira-auth.js';
import { hydrateSession, createConnectionAccess, createSweepConnectionDataLoader, convertToConnectionBacked, CONNECTION_RETRY_TITLE } from '../../lib/connection-credential.js';
import { releaseConnectionCredential, onAccountMerged } from '../../lib/connection-lifecycle.js';
import { sessionHoldsJiraBasicToken } from '../../lib/connection-binding.js';
import { getWorkspaceCallScope, linkProvider } from '../../lib/workspace.js';
import { fingerprintCredential } from '../../lib/credential-diagnostics.js';
import { findCredentialInvariantViolations, resolveWorkspaceIdMapFromSessions } from '../../lib/credential-invariant-sweep.js';
import { selectOwnerSessionRow } from '../../lib/workspace-token-resolver.js';
import { purgePlaintextCredentials } from '../../lib/credential-purge.js';
import { planErasure, applyErasure } from '../../lib/account-erasure.js';
import { JiraProvider } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { sealSessionRow } from './helpers/stored-credentials.js';
import { withResolver } from './lin-3382-resolver-harness.js';

const SITE = 'https://acme.atlassian.net';
const BASIC = 'SENTINEL-4663-jira-basic-api-token';
const ROTATED = 'SENTINEL-4663-jira-basic-rotated';
const OAUTH_ACCESS = 'SENTINEL-4663-jira-oauth-access';
const OAUTH_REFRESH = 'SENTINEL-4663-jira-oauth-refresh';
const ME = { accountId: 'atl-basic-1', emailAddress: 'ada@acme.test', displayName: 'Ada' };

const ENV = { JIRA_CLIENT_ID: 'set', JIRA_CLIENT_SECRET: 'set', JIRA_REDIRECT_URI: 'https://harbour.example/auth/jira/oauth/callback' };
let savedEnv;
const realFetch = globalThis.fetch;
before(() => {
  savedEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
});
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  globalThis.fetch = realFetch;
});

const harness = createMangoTmpdir('lin-4663-basic-');
before(() => harness.connect());
after(() => harness.close());
beforeEach(() => { globalThis.fetch = realFetch; });

function getHandler(router, method, path) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function makeRes() {
  let settle;
  return {
    statusCode: 200, body: null, redirectedTo: null,
    done: new Promise((r) => { settle = r; }),
    status(code) { this.statusCode = code; return this; },
    send(html) { this.body = html; settle(); return this; },
    redirect(url) { this.redirectedTo = url; settle(); return this; },
  };
}

/** One browser: its session loaded and saved through the real MongoSessionStore around every request. */
function browser(store) {
  const call = (fn, ...args) => new Promise((resolve, reject) => store[fn](...args, (err, v) => (err ? reject(err) : resolve(v))));
  const b = {
    sid: null,
    async request(handler, req = {}) {
      const loaded = b.sid ? await call('get', b.sid) : null;
      if (!loaded) b.sid = randomUUID();
      const session = { ...(loaded || {}) };
      Object.defineProperties(session, {
        save: { value(cb) { call('set', b.sid, this).then(() => cb?.(null), (err) => cb?.(err)); } },
        regenerate: {
          value(cb) {
            call('destroy', b.sid).then(() => {
              b.sid = randomUUID();
              for (const k of Object.keys(this)) delete this[k];
              cb?.(null);
            }, (err) => cb?.(err));
          },
        },
      });
      const res = makeRes();
      await handler({ query: {}, body: {}, headers: {}, protocol: 'https', get: () => 'harbour.example', ...req, session }, res);
      await res.done;
      await call('set', b.sid, session);
      return { res, session };
    },
    async seed(fields) {
      return b.request(async (req, res) => { Object.assign(req.session, fields); res.send('seeded'); });
    },
    async load() {
      return call('get', b.sid);
    },
  };
  return b;
}

function world() {
  const db = harness.freshDb();
  const sessions = db.collection(SESSIONS_COLLECTION);
  const stores = {
    ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
  };
  const sessionStore = new MongoSessionStore({ collection: sessions });
  const jira = createJiraAuthRoutes({ ...withResolver(), provider: { validateCredential: async () => ME }, ...stores });
  return { db, sessions, sessionStore, stores, jira, basicLink: getHandler(jira, 'post', '/auth/jira/link') };
}

/** Every document of every collection. */
async function dumpAll(db) {
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
  const docs = {};
  for (const name of names) docs[name] = await db.collection(name).find({}).toArray();
  return docs;
}

/** Where `sentinel` sits in the database: clear copies anywhere, and every stored envelope that opens to it. */
async function copiesOf(w, sentinel) {
  const docs = await dumpAll(w.db);
  const clear = Object.entries(docs).filter(([, rows]) => JSON.stringify(rows).includes(sentinel)).map(([name]) => name);
  const sealed = [];
  for (const row of docs.connections || []) {
    const opened = await w.stores.connectionStore.readConnectionById(row._id);
    if (opened?.credentials?.token === sentinel) {
      assert.ok(isCredentialEnvelope(row.credentials.token), 'the stored copy is an envelope');
      sealed.push(`connections:${row._id}`);
    }
  }
  if (JSON.stringify(await readSessionRows(w.sessions, { includeExpired: true })).includes(sentinel)) sealed.push('sessions');
  for (const row of docs['owner-credentials'] || []) {
    const opened = row.connectionId
      ? await w.stores.ownerCredentialStore.getByConnection(row._id)
      : await w.stores.ownerCredentialStore.get(row.accountId, row.urlKey, row.provider);
    if (JSON.stringify(opened || {}).includes(sentinel)) sealed.push(`owner-credentials:${row._id}`);
  }
  return { clear, sealed };
}

async function withWrites(value, fn) {
  const prev = process.env.CONNECTION_BACKED_WRITES;
  if (value === undefined) delete process.env.CONNECTION_BACKED_WRITES;
  else process.env.CONNECTION_BACKED_WRITES = value;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.CONNECTION_BACKED_WRITES;
    else process.env.CONNECTION_BACKED_WRITES = prev;
  }
}

const WS = { id: 'ws-basic', name: 'Acme', urlKey: 'acme' };

/**
 * A signed-in browser holding one workspace that links Jira Basic with `token`. The Basic lane is add-source only
 * (LIN-4678): it takes the session's own account and never mints one, so the browser is seeded signed in.
 */
async function linkBasic(w, token = BASIC, b = browser(w.sessionStore), site = SITE) {
  if (!b.sid) await b.seed({ accountId: (await w.stores.accountStore.createAccount())._id, workspaces: [{ ...WS }] });
  const r = await b.request(w.basicLink, { method: 'POST', body: { workspace: WS.urlKey, email: ME.emailAddress, apiToken: token, site } });
  return { b, ...r };
}

describe('W7: a Jira Basic link, end to end', () => {
  test('lands connection-backed: the session row holds no token, exactly one envelope sits in `connections`', async () => {
    const w = world();
    const { b, res, session } = await linkBasic(w);
    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body);
    const connectionId = `${session.accountId}::jira::${SITE}`;
    assert.deepEqual(session.workspaces[0].bindings, [{ provider: 'jira', scope: SITE, connectionId }]);

    const raw = await w.sessions.findOne({ _id: b.sid });
    assert.ok(!JSON.stringify(raw).includes(BASIC), 'no clear copy in the session row');
    assert.equal(raw.session.workspaces[0].bindings[0].credentials, undefined, 'no credential bag on the stored binding');
    assert.equal(raw.session.workspaces[0].accessToken, undefined, 'no scalar mirror');
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [`connections:${connectionId}`] }, 'one copy, an envelope, in connections');
    assert.equal(await w.db.collection('owner-credentials').countDocuments({}), 0, 'Basic has no owner record');
    assert.ok(await b.load(), 'the session is live');
  });

  test('a hydrated request hands the Jira client {email, apiToken} from the Connection', async () => {
    const w = world();
    const { b } = await linkBasic(w);
    const session = await b.load();
    assert.equal(await hydrateSession(session, { connectionStore: w.stores.connectionStore }), 1);
    const scope = getWorkspaceCallScope(session.workspaces[0]);
    assert.deepEqual(scope, { email: ME.emailAddress, apiToken: BASIC, site: SITE });

    const seen = [];
    const provider = new JiraProvider({ clientFactory: (credential) => { seen.push(credential); return createFakeJiraClient({}); } });
    await provider.fetchTeams(scope).catch(() => {});
    assert.deepEqual(seen, [{ email: ME.emailAddress, apiToken: BASIC, site: SITE }], 'the fake got the Basic credential, never an envelope');
  });

  test('the proxy (connection-backed resolve) and the credential invariant sweep resolve it from the Connection', async () => {
    const w = world();
    const { session } = await linkBasic(w);
    const rows = await readSessionRows(w.sessions);
    const access = createConnectionAccess({
      connectionStore: w.stores.connectionStore,
      ownerCredentialStore: w.stores.ownerCredentialStore,
      refreshConnection: async () => { throw new Error('a Basic token is never refreshed'); },
      resolveCanonicalAccountId: async (id) => id,
      selectOwnerSessionRow,
      normalizeProvider: (ws) => ws?.provider || 'linear',
      fingerprintCredential,
      gate: { shouldAttempt: () => true },
      lifecycleEventStore: { recordEvent: async () => {} },
      bufferMs: 60_000,
    });
    const resolved = await access.resolveConnectionBackedAccess({ urlKey: WS.urlKey, ownerAccountId: session.accountId, sessions: rows });
    assert.deepEqual(resolved?.result?.scope, { email: ME.emailAddress, apiToken: BASIC, site: SITE });
    assert.equal(resolved.result.token, BASIC);

    const connectionData = await createSweepConnectionDataLoader(w.stores)();
    const swept = findCredentialInvariantViolations(
      [{ accountId: session.accountId, workspaceId: WS.id }],
      new Map(),
      resolveWorkspaceIdMapFromSessions(rows),
      () => null,
      Date.now(),
      { rows: connectionData.rows, connectionById: new Map(connectionData.rows.map((r) => [r._id, r])), connectionRecordsById: connectionData.recordsById },
    );
    assert.deepEqual(swept.violations, [], 'a Basic Connection needs no owner record');
    assert.equal(swept.checked, 1);
  });

  test('a re-link with a rotated token succeeds (the 409 trap) and replaces the one copy', async () => {
    const w = world();
    const { b, session } = await linkBasic(w);
    const again = await linkBasic(w, ROTATED, b);
    assert.equal(again.res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', again.res.body);
    const connectionId = `${session.accountId}::jira::${SITE}`;
    assert.deepEqual(await copiesOf(w, ROTATED), { clear: [], sealed: [`connections:${connectionId}`] });
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [] }, 'the old token is gone');
  });

  test('OAuth over Basic (same site) leaves no Basic token; the record holds the OAuth token and authType oauth', async () => {
    const w = world();
    const { b, session } = await linkBasic(w);
    const begin = getHandler(w.jira, 'post', '/auth/jira/oauth');
    const callback = getHandler(w.jira, 'get', '/auth/jira/oauth/callback');
    let r = await b.request(begin, { query: { mode: 'add-source', workspace: WS.urlKey } });
    const state = new URL(r.res.redirectedTo).searchParams.get('state');
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('accessible-resources')) return { ok: true, status: 200, json: async () => [{ id: 'cid-1', url: SITE, name: 'Acme' }] };
      if (u.includes('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: OAUTH_ACCESS, refresh_token: OAUTH_REFRESH, expires_in: 3600 }) };
      throw new Error(`unstubbed fetch: ${u}`);
    };
    r = await b.request(callback, { query: { code: 'c', state } });
    assert.equal(r.res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', `${r.res.statusCode} ${r.res.body}`);

    const connectionId = `${session.accountId}::jira::${SITE}`;
    const row = await w.stores.connectionStore.readConnectionById(connectionId);
    assert.equal(row.credentials.authType, 'oauth');
    assert.equal(row.credentials.token, OAUTH_ACCESS);
    assert.equal(row.credentials.email, undefined, 'the record was replaced wholesale');
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [] }, 'no Basic token anywhere');
    assert.deepEqual((await copiesOf(w, OAUTH_ACCESS)).clear, []);
  });

  test('Basic over an OAuth row nobody references any more replaces the record and releases its owner record', async () => {
    const w = world();
    // Establish the account through a first Basic link on another site, then leave an OAuth row on SITE with no
    // referents and its connection-keyed owner record (as a removed OAuth binding whose row could not be deleted would).
    const { session } = await linkBasic(w, 'SENTINEL-4663-other-site', undefined, 'https://other.atlassian.net');
    const accountId = session.accountId;
    const connectionId = `${accountId}::jira::${SITE}`;
    await w.stores.connectionStore.link(accountId, 'jira', SITE, { token: OAUTH_ACCESS, authType: 'oauth', cloudId: 'cid-1', tokenExpiresAt: Date.now() + 3600_000 }, { urlKey: 'gone', provider: 'jira', scope: SITE });
    await w.stores.connectionStore.removeReferent(connectionId, { urlKey: 'gone', provider: 'jira', scope: SITE });
    await w.stores.ownerCredentialStore.putByConnection(connectionId, { accountId, provider: 'jira', unitId: SITE, scope: SITE, token: OAUTH_ACCESS, refreshToken: OAUTH_REFRESH, tokenExpiresAt: Date.now() + 3600_000 });

    const b = browser(w.sessionStore);
    await b.seed({ accountId, workspaces: [{ id: 'ws-2', name: 'Two', urlKey: 'two' }] });
    const r = await b.request(w.basicLink, { method: 'POST', body: { workspace: 'two', email: ME.emailAddress, apiToken: BASIC, site: SITE } });
    assert.equal(r.res.redirectedTo, '/workspace/two/settings/sources?provider_ok=jira', r.res.body);
    const row = await w.stores.connectionStore.readConnectionById(connectionId);
    assert.equal(row.credentials.token, BASIC);
    assert.equal(row.credentials.authType, undefined);
    assert.equal(await w.stores.ownerCredentialStore.getByConnection(connectionId), null, 'the OAuth refresh token is released');
    assert.deepEqual(await copiesOf(w, OAUTH_REFRESH), { clear: [], sealed: [] });
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [`connections:${connectionId}`] });
  });
});

describe('W7: legacy OAuth Jira sessions are not caught by the Basic rule', () => {
  const oauthSession = (token) => ({
    accountId: 'acct-oauth',
    workspaces: [{
      id: 'ws-o', name: 'O', urlKey: 'oauth-ws', provider: 'jira', accessToken: token, tokenExpiresAt: Date.now() + 3600_000,
      credentials: { token },
      bindings: [{ provider: 'jira', scope: SITE, credentials: { token, authType: 'oauth', cloudId: 'cid-1', tokenExpiresAt: Date.now() + 3600_000 } }],
    }],
  });

  test('sealed (as production holds it): get and the shared reader keep the session; the access token is still usable', async () => {
    const w = world();
    await w.sessions.insertOne(sealSessionRow({ _id: 'sess-oauth', session: oauthSession(OAUTH_ACCESS), expires: new Date(Date.now() + 86_400_000) }));
    const { row, dead } = await readSessionRow(w.sessions, 'sess-oauth');
    assert.equal(dead, false);
    assert.equal((await readSessionRows(w.sessions)).length, 1, 'the reader keeps it');
    const loaded = await new Promise((resolve, reject) => w.sessionStore.get('sess-oauth', (err, s) => (err ? reject(err) : resolve(s))));
    assert.ok(loaded, 'MongoSessionStore.get returns the session');
    assert.equal(await w.sessions.countDocuments({}), 1, 'and does not destroy it');
    const scope = getWorkspaceCallScope(row.session.workspaces[0]);
    assert.deepEqual(scope, { authType: 'oauth', accessToken: OAUTH_ACCESS, cloudId: 'cid-1', site: SITE });
    const seen = [];
    const provider = new JiraProvider({ clientFactory: (credential) => { seen.push(credential); return createFakeJiraClient({}); } });
    await provider.fetchTeams(scope).catch(() => {});
    assert.deepEqual(seen, [{ authType: 'oauth', accessToken: OAUTH_ACCESS, cloudId: 'cid-1', site: SITE }]);
    assert.equal((await purgePlaintextCredentials({ collections: { ownerCredentials: w.db.collection('owner-credentials'), connections: w.db.collection('connections'), userPreferences: w.db.collection('user-preferences'), workspaces: w.db.collection('workspaces'), sessions: w.sessions }, connectionTokenPath: CONNECTION_TOKEN_PATH, logger: { log() {} } })).sessionRows, 0, 'the purge leaves it');
  });

  test('plaintext: only the LIN-4662 plaintext rule applies (every plaintext row is dead since then); the Basic predicate does not fire', () => {
    assert.equal(sessionHoldsJiraBasicToken(oauthSession(OAUTH_ACCESS)), false);
  });

  test('an OAuth Jira link with CONNECTION_BACKED_WRITES off keeps a legacy OAuth binding, and the next get still returns the session', async () => {
    const w = world();
    const b = browser(w.sessionStore);
    const begin = getHandler(w.jira, 'post', '/auth/jira/oauth');
    const callback = getHandler(w.jira, 'get', '/auth/jira/oauth/callback');
    await withWrites('off', async () => {
      let r = await b.request(begin, { query: { mode: 'new' } });
      const state = new URL(r.res.redirectedTo).searchParams.get('state');
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('accessible-resources')) return { ok: true, status: 200, json: async () => [{ id: 'cid-1', url: SITE, name: 'Acme' }] };
        if (u.includes('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: OAUTH_ACCESS, refresh_token: OAUTH_REFRESH, expires_in: 3600 }) };
        throw new Error(`unstubbed fetch: ${u}`);
      };
      r = await b.request(callback, { query: { code: 'c', state } });
      assert.ok(r.res.redirectedTo?.startsWith('/workspace/'), `${r.res.statusCode} ${r.res.body}`);
      const binding = r.session.workspaces[0].bindings[0];
      assert.equal(binding.connectionId, undefined, 'legacy (flag off)');
      assert.equal(binding.credentials.authType, 'oauth');
    });
    const loaded = await b.load();
    assert.ok(loaded, 'no sign-out loop');
    assert.equal(loaded.workspaces[0].bindings[0].credentials.token, OAUTH_ACCESS);
  });

  test('the step-0 gate keeps an OAuth site legacy; the session it leaves is live', async () => {
    const w = world();
    // Legacy data from before LIN-3334: a workspace holding a legacy OAuth Jira binding on another site, with phase A
    // of an OAuth add-source on SITE already applied in memory.
    const session = {
      accountId: 'acct-gate',
      workspaces: [{ id: 'ws-g', name: 'G', urlKey: 'gate', bindings: [{ provider: 'jira', scope: 'https://other.atlassian.net', credentials: { token: 'SENTINEL-4663-gate-other', authType: 'oauth', cloudId: 'c0' } }] }],
    };
    const oauth = { token: OAUTH_ACCESS, authType: 'oauth', cloudId: 'cid-1', tokenExpiresAt: Date.now() + 3600_000 };
    session.workspaces[0].bindings.push({ provider: 'jira', scope: SITE, credentials: oauth });
    const out = await convertToConnectionBacked({
      ...w.stores, session, accountId: 'acct-gate', workspaceId: 'ws-g', provider: 'jira', scope: SITE, credentials: oauth, prior: 'none',
      staged: { accountId: 'acct-gate', urlKey: 'gate' }, writesEnabled: true,
    });
    assert.equal(out.connectionBacked, false, 'the gate keeps it legacy');
    await new Promise((resolve, reject) => w.sessionStore.set('sess-gate', session, (err) => (err ? reject(err) : resolve())));
    const loaded = await new Promise((resolve, reject) => w.sessionStore.get('sess-gate', (err, s) => (err ? reject(err) : resolve(s))));
    assert.ok(loaded, 'the legacy OAuth session is live');
  });
});

describe('W7: legacy Basic sessions, seeded raw as production holds them, are dropped; the user re-links', () => {
  const basicSession = () => ({
    accountId: 'acct-legacy',
    workspaces: [{
      id: WS.id, name: WS.name, urlKey: WS.urlKey, provider: 'jira', accessToken: BASIC, tokenExpiresAt: Number.MAX_SAFE_INTEGER,
      credentials: { token: BASIC },
      bindings: [{ provider: 'jira', scope: SITE, credentials: { token: BASIC, email: ME.emailAddress, tokenExpiresAt: Number.MAX_SAFE_INTEGER } }],
    }],
  });
  const collections = (w) => ({ ownerCredentials: w.db.collection('owner-credentials'), connections: w.db.collection('connections'), userPreferences: w.db.collection('user-preferences'), workspaces: w.db.collection('workspaces'), sessions: w.sessions });

  for (const [label, seal] of [['plaintext (before LIN-4662)', false], ['sealed (between LIN-4662 and LIN-4663)', true]]) {
    test(`${label}: the purge counts it, the reader skips it, the first get returns null and destroys the row`, async () => {
      const w = world();
      const row = { _id: 'sess-legacy', session: basicSession(), expires: new Date(Date.now() + 86_400_000) };
      await w.sessions.insertOne(seal ? sealSessionRow(row) : row);

      const dry = await purgePlaintextCredentials({ collections: collections(w), connectionTokenPath: CONNECTION_TOKEN_PATH, logger: { log() {} } });
      assert.equal(dry.sessionRows, 1, 'the purge dry run counts it');
      assert.deepEqual(await readSessionRows(w.sessions), [], 'the shared reader skips it');
      assert.equal((await readSessionRow(w.sessions, 'sess-legacy')).dead, true);
      const loaded = await new Promise((resolve, reject) => w.sessionStore.get('sess-legacy', (err, s) => (err ? reject(err) : resolve(s))));
      assert.equal(loaded, null, 'get returns no session');
      // MongoSessionStore.get starts the destroy and answers without waiting for it.
      for (let i = 0; i < 100 && (await w.sessions.countDocuments({})) > 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(await w.sessions.countDocuments({}), 0, 'and destroys the row');

      // The person signs in again and re-links Basic from a fresh session: one envelope, in the connection.
      const { session } = await linkBasic(w);
      assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [`connections:${session.accountId}::jira::${SITE}`] });
    });
  }

  test('the purge --apply removes a sealed legacy Basic row and keeps a connection-backed Basic session', async () => {
    const w = world();
    const { b } = await linkBasic(w);
    await w.sessions.insertOne(sealSessionRow({ _id: 'sess-legacy', session: basicSession(), expires: new Date(Date.now() + 86_400_000) }));
    const report = await purgePlaintextCredentials({ collections: collections(w), dryRun: false, connectionTokenPath: CONNECTION_TOKEN_PATH, logger: { log() {} } });
    assert.equal(report.sessionRows, 1);
    assert.deepEqual((await w.sessions.find({}).toArray()).map((r) => r._id), [b.sid]);
  });

  test('with CONNECTION_BACKED_WRITES off the Basic link fails on the retry page and no document holds the sentinel', async () => {
    const w = world();
    const { res, session } = await withWrites('off', () => linkBasic(w));
    assert.equal(res.statusCode, 503);
    assert.match(res.body, new RegExp(CONNECTION_RETRY_TITLE));
    assert.equal(session.workspaces[0].bindings, undefined, 'nothing linked in the session');
    const { clear, sealed } = await copiesOf(w, BASIC);
    assert.deepEqual({ clear, sealed }, { clear: [], sealed: [] });
  });

  test('the Basic seam never lands a legacy binding, even from a legacy Basic prior in a live in-memory session', async () => {
    const w = world();
    // A session object that still carries a legacy Basic binding (the codec would drop the stored row; this is the
    // in-memory shape the seam sees if one arrives): the seam reads that prior as `none` and converts.
    const session = basicSession();
    session.accountId = (await w.stores.accountStore.createAccount())._id; // signed in: the lane is add-source only (LIN-4678)
    session.save = (cb) => cb?.();
    const res = makeRes();
    await w.basicLink({ body: { workspace: WS.urlKey, email: ME.emailAddress, apiToken: ROTATED, site: SITE }, session }, res);
    await res.done;
    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body);
    const ws = session.workspaces[0];
    assert.equal(typeof ws.bindings[0].connectionId, 'string');
    assert.equal(ws.bindings[0].credentials, undefined);
    assert.equal(ws.accessToken, undefined, 'the scalar mirror copy is stripped');
    assert.equal(sessionHoldsJiraBasicToken(session), false);
  });
});

describe('W7: the reversed ruling has its delete paths: no document holds the Basic sentinel after each', () => {
  test('unlink one binding (server.js POST …/providers/remove: releaseConnectionCredential mode unlink)', async () => {
    const w = world();
    const { b } = await linkBasic(w);
    const session = await b.load();
    const workspace = session.workspaces[0];
    const out = await releaseConnectionCredential({ ...w.stores, workspace: { urlKey: workspace.urlKey, bindings: workspace.bindings }, provider: 'jira', scope: SITE, mode: 'unlink' });
    assert.equal(out.released, 1);
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [] });
  });

  test('workspace teardown (routes/workspace.js remove: releaseConnectionCredential mode remove)', async () => {
    const w = world();
    const { b } = await linkBasic(w);
    const session = await b.load();
    const out = await releaseConnectionCredential({ ...w.stores, workspace: session.workspaces[0], mode: 'remove' });
    assert.equal(out.released, 1);
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [] });
  });

  test('account erasure (planErasure + applyErasure) removes the Basic Connection row by id prefix', async () => {
    const w = world();
    const { session } = await linkBasic(w);
    const plan = await planErasure({ db: w.db, level: 'standard', root: { accountId: session.accountId } });
    await applyErasure({ db: w.db, plan, settleMs: 0 });
    assert.equal(await w.db.collection('connections').countDocuments({}), 0);
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [] });
  });

  test('merge confirm (routes/account-merge.js: onAccountMerged) removes an unreferenced Basic Connection of the merged account', async () => {
    const w = world();
    const { b, session } = await linkBasic(w);
    // The merged account's Basic binding was unlinked but its row stayed (the referent went, the delete did not land).
    const connectionId = `${session.accountId}::jira::${SITE}`;
    await w.stores.connectionStore.removeReferent(connectionId, { urlKey: WS.urlKey, provider: 'jira', scope: SITE });
    assert.equal((await copiesOf(w, BASIC)).sealed.length, 1, 'the orphan still holds the token');
    await b.request(async (req, res) => { req.session.workspaces = []; res.send('unlinked'); });
    assert.equal(await onAccountMerged({ ...w.stores, mergedAccountId: session.accountId }), 1);
    assert.deepEqual(await copiesOf(w, BASIC), { clear: [], sealed: [] });
  });
});

describe('the Basic-shape predicate is the one discriminator', () => {
  test('legacy Basic is caught; connection-backed Basic, legacy OAuth, other providers and an empty token are not', () => {
    const ws = (bindings) => ({ workspaces: [{ id: 'w', urlKey: 'w', bindings }] });
    assert.equal(sessionHoldsJiraBasicToken(ws([{ provider: 'jira', scope: SITE, credentials: { token: 't', email: 'e' } }])), true);
    assert.equal(sessionHoldsJiraBasicToken(ws([{ provider: 'jira', scope: SITE, connectionId: 'a::jira::s' }])), false);
    assert.equal(sessionHoldsJiraBasicToken(ws([{ provider: 'jira', scope: SITE, credentials: { token: 't', authType: 'oauth' } }])), false);
    assert.equal(sessionHoldsJiraBasicToken(ws([{ provider: 'linear', scope: 'org', credentials: { token: 't' } }])), false);
    assert.equal(sessionHoldsJiraBasicToken(ws([{ provider: 'jira', scope: SITE, credentials: { email: 'e' } }])), false);
    assert.equal(sessionHoldsJiraBasicToken({}), false);
    // linkProvider's phase A over a fresh workspace builds exactly the shape the codec drops.
    const w = { id: 'w', urlKey: 'w', bindings: [] };
    linkProvider(w, 'jira', SITE, { token: 't', email: 'e', tokenExpiresAt: Number.MAX_SAFE_INTEGER });
    assert.equal(sessionHoldsJiraBasicToken({ workspaces: [w] }), true);
  });
});

describe('the test fixtures seed Jira Basic connection-backed (routes/test.js)', () => {
  // CI found this (E2E shard 1, detail-nonactive-binding after connection-backed-fixtures): in one browser context a
  // local seed with a connection-backed OAuth Jira extra links onto the SAME account's Jira Connection under another
  // workspace's referent, so a later Basic seed met a referenced OAuth grant (production rightly refuses that).
  test('a Basic seed starts the (account, site) Connection over, even when another seed left a referenced OAuth grant', async () => {
    const { createTestRoutes } = await import('../../routes/test.js');
    const { LocalStore } = await import('../../lib/local-store.js');
    const w = world();
    const router = createTestRoutes({ ...w.stores, localStore: new LocalStore({ collection: w.db.collection('local-issues') }), resetKeyState: async () => {} });
    let session;
    const context = () => { session = {}; Object.defineProperty(session, 'save', { value: (cb) => cb?.() }); };
    const post = async (path, body) => {
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; }, redirect() { return this; }, type() { return this; }, set() { return this; }, end() { return this; } };
      await getHandler(router, 'post', path)({ query: {}, body, session }, res);
      return res;
    };
    context();
    assert.equal((await post('/test/set-jira-session', {})).statusCode, 200);
    const oauthExtra = { provider: 'jira', scope: SITE, connectionBacked: true, refreshToken: 'r', credentials: { token: 'a', authType: 'oauth', cloudId: 'c', tokenExpiresAt: Date.now() + 3600_000 } };
    assert.equal((await post('/test/set-local-session', { urlKey: 'local-workspace', extraBindings: [oauthExtra] })).statusCode, 200);
    context();
    const res = await post('/test/set-jira-session', {});
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.connectionBacked, true);
  });
});

describe('the Basic guards in lib/connection-credential.js each have a test that goes red without them (review of PR #2599)', () => {
  const spyOwnerStore = (inner) => {
    const calls = [];
    return { calls, store: new Proxy(inner, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { calls.push(String(k)); return t[k](...a); } : t[k]) }) };
  };
  const accessFor = (w, ownerCredentialStore, refreshConnection) => createConnectionAccess({
    connectionStore: w.stores.connectionStore,
    ownerCredentialStore,
    refreshConnection,
    resolveCanonicalAccountId: async (id) => id,
    selectOwnerSessionRow,
    normalizeProvider: (ws) => ws?.provider || 'linear',
    fingerprintCredential,
    gate: { shouldAttempt: () => true },
    lifecycleEventStore: { recordEvent: async () => {} },
    bufferMs: 60_000,
  });

  test('(a) a Basic Jira 401 goes through the suspect refresh: null, no OAuth exchange, no owner record read, and the Basic re-link notice', async () => {
    const { createConnectionRefresher } = await import('../../lib/connection-credential.js');
    const { relinkNotice } = await import('../../lib/refresh-strategy.js');
    const w = world();
    const { b, session } = await linkBasic(w);
    const spy = spyOwnerStore(w.stores.ownerCredentialStore);
    let exchanges = 0;
    const refreshConnection = createConnectionRefresher({
      connectionStore: w.stores.connectionStore,
      ownerCredentialStore: spy.store,
      resolveProvider: () => { exchanges += 1; return null; },
      resolveExchange: () => { exchanges += 1; return async () => { throw new Error('no OAuth exchange for a Basic token'); }; },
      refreshAccessToken: async () => { exchanges += 1; throw new Error('no OAuth exchange for a Basic token'); },
      fetchImpl: async () => { exchanges += 1; throw new Error('no network for a Basic refresh'); },
      now: () => Date.now(),
      evict: () => {},
      lifecycleEventStore: { recordEvent: async () => {} },
    });
    const connectionId = `${session.accountId}::jira::${SITE}`;
    assert.equal(await refreshConnection(connectionId, session.accountId), null, 'the refresher returns null for a Basic row');
    assert.deepEqual(spy.calls, [], 'no owner-record read');
    assert.equal(exchanges, 0, 'no OAuth exchange was reached');

    const access = accessFor(w, spy.store, refreshConnection);
    const suspect = await access.refreshConnectionForSuspect({ urlKey: WS.urlKey, ownerAccountId: session.accountId, provider: 'jira', loadSessions: async () => [] });
    assert.equal(suspect, null, 'the suspect path gets null for a Basic 401');
    assert.deepEqual(spy.calls.filter((c) => c !== 'getByConnection'), [], 'only the gate fingerprint may read; nothing refreshes or writes');
    assert.equal(exchanges, 0);

    const live = await b.load();
    await hydrateSession(live, { connectionStore: w.stores.connectionStore });
    const notice = relinkNotice(live.workspaces[0]);
    assert.equal(notice.title, 'Access Token Invalid');
    assert.match(notice.message, /Your Jira API token is no longer valid/);
    assert.doesNotMatch(notice.actionUrl, /\/auth\/jira\/oauth/);
  });

  test('(b) a Basic Connection row with a stale connection-keyed owner record resolves to the Basic row\'s own token', async () => {
    const w = world();
    const { session } = await linkBasic(w);
    const connectionId = `${session.accountId}::jira::${SITE}`;
    // What a replaced OAuth grant leaves: an owner record keyed by this Connection holding another token.
    await w.stores.ownerCredentialStore.putByConnection(connectionId, { provider: 'jira', token: 'STALE-OAUTH-ACCESS', refreshToken: 'STALE-OAUTH-REFRESH', tokenExpiresAt: Date.now() + 3600_000 });
    const planted = await w.stores.ownerCredentialStore.getByConnection(connectionId);
    assert.equal(planted?.token, 'STALE-OAUTH-ACCESS', 'the stale record is in place');
    const rows = await readSessionRows(w.sessions);
    const access = accessFor(w, w.stores.ownerCredentialStore, async () => { throw new Error('a Basic token is never refreshed'); });
    const resolved = await access.resolveConnectionBackedAccess({ urlKey: WS.urlKey, ownerAccountId: session.accountId, sessions: rows });
    assert.equal(resolved?.result?.token, BASIC, 'the Basic row\'s own token, not the record\'s');
    assert.deepEqual(resolved.result.scope, { email: ME.emailAddress, apiToken: BASIC, site: SITE });
    assert.equal((await w.stores.connectionStore.readConnectionById(connectionId)).credentials.token, BASIC, 'the row was not repaired from the record');
  });
});

describe('LIN-4672 relinkNotice knows a connection-backed Jira binding can be Basic (decision-15b9423e)', () => {
  test('a Basic binding whose Connection token is sealed for another row draws the API-token notice, never the OAuth door', async () => {
    const { relinkNotice, RELINK_CAUSE } = await import('../../lib/refresh-strategy.js');
    const { sealCredential } = await import('../../lib/credential-envelope.js');
    const { CONNECTIONS_COLLECTION } = await import('../../lib/connection-store.js');
    const w = world();
    const { b, session } = await linkBasic(w);
    const connectionId = `${session.accountId}::jira::${SITE}`;
    await w.db.collection('connections').updateOne({ _id: connectionId }, { $set: { [CONNECTION_TOKEN_PATH]: sealCredential('not-this-places-secret', { collection: CONNECTIONS_COLLECTION, id: 'some-other-id', field: CONNECTION_TOKEN_PATH }) } });
    const live = await b.load();
    assert.equal(await hydrateSession(live, { connectionStore: w.stores.connectionStore }), 1);
    const workspace = live.workspaces[0];
    assert.equal(getWorkspaceCallScope(workspace).apiToken, undefined, 'the token does not open');
    const notice = relinkNotice(workspace, { cause: RELINK_CAUSE.NO_READABLE_CREDENTIAL });
    assert.equal(notice.title, 'Access Token Invalid');
    assert.match(notice.message, /Your Jira API token is no longer valid/);
    assert.equal(notice.actionUrl, '/auth/jira?workspace=acme');
    assert.doesNotMatch(notice.actionUrl, /\/auth\/jira\/oauth/);
  });
});
