/**
 * LIN-4661 (LIN-1522 piece 3), witness W5 and the durable-store sentinel sweep.
 *
 * `owner-credentials.token/refreshToken`, `connections.credentials.token` and
 * `user-preferences.preferences.openRouterApiKey` are stored only as envelopes
 * bound to collection, `_id` and field. A value that does not open reads as
 * absent, is never returned half-open and never reaches a provider; the purge
 * matches only non-envelopes, so a wrong key never causes one.
 *
 * Everything runs on a real MangoDB engine (`tests/fixtures/mango-tmpdir.js`).
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import {
  CREDENTIAL_KEY_ENV, resolveCredentialKey, installCredentialKey, isCredentialEnvelope
} from '../../lib/credential-envelope.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { ConnectionStore, CONNECTION_TOKEN_PATH } from '../../lib/connection-store.js';
import { UserPreferencesStore } from '../../lib/user-preferences.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { refreshOwnerCredential, _resetInflightForTests } from '../../lib/workspace-token-refresh.js';
import { createConnectionRefresher } from '../../lib/connection-credential.js';
import { getWorkspaceOpenRouterKey } from '../../lib/openrouter-key-resolver.js';
import { purgePlaintextCredentials } from '../../lib/credential-purge.js';
import { writeSessionRow, readSessionRow } from '../../lib/session-codec.js';
import { createAuthRoutes } from '../../routes/auth.js';
import { createGitHubAuthRoutes } from '../../routes/github-auth.js';
import { createGitHubProjectsAuthRoutes } from '../../routes/github-projects-auth.js';
import { createOpenRouterAuthRoutes } from '../../routes/openrouter-auth.js';
import { withResolver } from './lin-3382-resolver-harness.js';
import { stampSeededOAuthState } from './helpers/oauth-state-seed.js';
import { seedOAuthState } from '../../lib/oauth-state.js';

const HOUR = 3600_000;
const randomKey = () => randomBytes(32).toString('base64');

/** Runs `fn` with another key installed, then puts the previous one back. */
async function withKey(b64, fn) {
  const previous = installCredentialKey(resolveCredentialKey({ NODE_ENV: 'test', [CREDENTIAL_KEY_ENV]: b64 }));
  try { return await fn(); } finally { if (previous) installCredentialKey(previous); }
}

function getHandler(router, method, path) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function makeRes() {
  return {
    statusCode: 200, body: null, redirectedTo: null,
    status(code) { this.statusCode = code; return this; },
    send(html) { this.body = html; return this; },
    redirect(url) { this.redirectedTo = url; return this; },
  };
}

function makeSession(initial = {}) {
  return stampSeededOAuthState(makeSessionUnstamped(initial), initial);
}

function makeSessionUnstamped(initial = {}) {
  return {
    ...initial,
    save(cb) { if (cb) cb(); },
    regenerate(cb) {
      for (const k of Object.keys(this)) if (typeof this[k] !== 'function') delete this[k];
      cb();
    },
  };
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

const harness = createMangoTmpdir('lin-4661-stores-');
before(() => harness.connect());
after(() => harness.close());
beforeEach(() => _resetInflightForTests());

function world() {
  const db = harness.freshDb();
  return {
    db,
    ownerRaw: db.collection('owner-credentials'),
    connRaw: db.collection('connections'),
    prefsRaw: db.collection('user-preferences'),
    owner: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    conn: new ConnectionStore({ collection: db.collection('connections') }),
    prefs: new UserPreferencesStore({ collection: db.collection('user-preferences') }),
  };
}

const cred = (refreshToken, token = `access-${refreshToken}`) => ({
  provider: 'linear', scope: 'org-1', token, refreshToken, tokenExpiresAt: Date.now() + HOUR,
});

describe('stored only as envelopes, opened by the store (W5)', () => {
  test('every write seals: owner records, Connection rows and the OpenRouter key hold envelopes; the stores read plaintext back', async () => {
    const w = world();
    await w.owner.put('a', 'acme', cred('R0', 'T0'));
    await w.owner.putByConnection('a::linear::org-1', { provider: 'linear', token: 'T1', refreshToken: 'R1' });
    await w.conn.link('a', 'github', '99', { token: 'ghs', installationId: '99', tokenExpiresAt: 5 }, { urlKey: 'acme', provider: 'github', scope: 'o/r' });
    await w.prefs.setOpenRouterApiKey('a', 'sk-or');

    const owner = await w.ownerRaw.findOne({ _id: 'a::acme::linear' });
    const byConn = await w.ownerRaw.findOne({ _id: 'a::linear::org-1' });
    const row = await w.connRaw.findOne({ _id: 'a::github::99' });
    const prefs = await w.prefsRaw.findOne({ _id: 'a' });
    for (const value of [owner.token, owner.refreshToken, byConn.token, byConn.refreshToken, row.credentials.token, prefs.preferences.openRouterApiKey]) {
      assert.ok(isCredentialEnvelope(value), `stored as an envelope: ${value}`);
    }
    assert.equal(row.credentials.installationId, '99', 'non-secret fields stay readable');
    assert.equal(row.credentials.tokenExpiresAt, 5, 'tokenExpiresAt stays readable: updateCredentials guards on it in the database');

    assert.equal((await w.owner.get('a', 'acme', 'linear')).refreshToken, 'R0');
    assert.equal((await w.owner.getByConnection('a::linear::org-1')).token, 'T1');
    assert.equal((await w.conn.readConnectionById('a::github::99')).credentials.token, 'ghs');
    assert.equal(await w.prefs.getOpenRouterApiKey('a'), 'sk-or');
  });

  test('a value sealed under another key reads as ABSENT from every store, never as the envelope and never half-open', async () => {
    const w = world();
    await withKey(randomKey(), async () => {
      await w.owner.put('a', 'acme', cred('R0', 'T0'));
      await w.owner.putByConnection('a::linear::org-1', { provider: 'linear', token: 'T1', refreshToken: 'R1' });
      await w.conn.link('a', 'github', '99', { token: 'ghs', installationId: '99' }, { urlKey: 'acme', provider: 'github', scope: 'o/r' });
      await w.prefs.saveUserPreferences('a', { theme: 'dark', openRouterApiKey: 'sk-or' });
    });
    assert.equal(await w.owner.get('a', 'acme', 'linear'), null, 'the whole record is absent, not one field of it');
    assert.equal(await w.owner.getByConnection('a::linear::org-1'), null);
    const row = await w.conn.readConnectionById('a::github::99');
    assert.equal(row.credentials.token, undefined, 'the Connection token reads as absent');
    assert.equal(row.credentials.installationId, '99', 'the rest of the row is still there');
    for (const rows of [await w.conn.readConnectionsByIds(['a::github::99']), await w.conn.readConnectionsByReferent('acme'), await w.conn.readReferencedConnections(), await w.conn.readConnectionsByAccountPrefix('a')]) {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].credentials.token, undefined);
    }
    assert.equal((await w.conn.readConnectionOutcome('a::github::99')).connection.credentials.token, undefined);
    assert.equal(await w.prefs.getOpenRouterApiKey('a'), null);
    assert.deepEqual(await w.prefs.getUserPreferences('a'), { theme: 'dark' }, 'the key is absent, every other preference stays');
    assert.equal(await getWorkspaceOpenRouterKey(w.prefs, 'a'), null, 'the resolver falls through rather than handing OpenRouter an envelope');
  });

  test('a record where ONE secret opens and the other does not is absent as a whole (never half-open)', async () => {
    const w = world();
    await w.owner.put('a', 'acme', cred('R0', 'T0'));
    const otherToken = await withKey(randomKey(), async () => {
      const scratch = world();
      await scratch.owner.put('a', 'acme', cred('X', 'T-other'));
      return (await scratch.ownerRaw.findOne({ _id: 'a::acme::linear' })).token;
    });
    await w.ownerRaw.updateOne({ _id: 'a::acme::linear' }, { $set: { token: otherToken } });
    assert.equal(await w.owner.get('a', 'acme', 'linear'), null);
  });

  test('a ciphertext copied to another row or another field does not open there', async () => {
    const w = world();
    await w.owner.put('a', 'acme', cred('R-A'));
    await w.owner.put('b', 'acme', cred('R-B'));
    const a = await w.ownerRaw.findOne({ _id: 'a::acme::linear' });
    await w.ownerRaw.updateOne({ _id: 'b::acme::linear' }, { $set: { refreshToken: a.refreshToken } });
    assert.equal(await w.owner.get('b', 'acme', 'linear'), null, 'another row');
    await w.ownerRaw.updateOne({ _id: 'a::acme::linear' }, { $set: { token: a.refreshToken } });
    assert.equal(await w.owner.get('a', 'acme', 'linear'), null, 'another field');

    await w.conn.link('a', 'github', '1', { token: 'ghs-1' });
    await w.conn.link('a', 'github', '2', { token: 'ghs-2' });
    const one = await w.connRaw.findOne({ _id: 'a::github::1' });
    await w.connRaw.updateOne({ _id: 'a::github::2' }, { $set: { 'credentials.token': one.credentials.token } });
    assert.equal((await w.conn.readConnectionById('a::github::2')).credentials.token, undefined);

    await w.prefs.setOpenRouterApiKey('a', 'sk-a');
    const prefsA = await w.prefsRaw.findOne({ _id: 'a' });
    await w.prefsRaw.updateOne({ _id: 'b' }, { $set: { preferences: { openRouterApiKey: prefsA.preferences.openRouterApiKey } } }, { upsert: true });
    assert.equal(await w.prefs.getOpenRouterApiKey('b'), null);
  });

  test('the whole-document read-merge-write and the dotted-path map writes keep the OpenRouter key intact', async () => {
    const w = world();
    await w.prefs.setOpenRouterApiKey('a', 'sk-or');
    await w.prefs.setOpenRouterConsent('a');
    await w.prefs.setSelectedTeam('a', 'acme', 'team-1');
    await w.prefs.saveUserPreferences('a', { ...(await w.prefs.getUserPreferences('a')), theme: 'dark' });
    assert.equal(await w.prefs.getOpenRouterApiKey('a'), 'sk-or');
    assert.equal(await w.prefs.getSelectedTeam('a', 'acme'), 'team-1');
    assert.ok(isCredentialEnvelope((await w.prefsRaw.findOne({ _id: 'a' })).preferences.openRouterApiKey));
    const caller = { openRouterApiKey: 'sk-2' };
    await w.prefs.saveUserPreferences('a', caller);
    assert.equal(caller.openRouterApiKey, 'sk-2', 'the caller\'s object is never sealed in place');
  });

  test('disconnect removes a stored key that does not open, with its consent', async () => {
    const w = world();
    await w.prefsRaw.insertOne({ _id: 'a', preferences: { theme: 'dark', openRouterApiKey: 'sk-plaintext-from-before' } });
    assert.equal(await w.prefs.getOpenRouterApiKey('a'), null);
    assert.equal(await w.prefs.clearOpenRouterApiKey('a'), true);
    assert.deepEqual((await w.prefsRaw.findOne({ _id: 'a' })).preferences, { theme: 'dark' });
  });
});

describe('no provider is ever handed an envelope (W5)', () => {
  test('an owner refresh spends the plaintext refresh token and returns a plaintext access token', async () => {
    const w = world();
    await w.owner.put('a', 'acme', cred('R0', 'T0'));
    const sent = [];
    const out = await refreshOwnerCredential({
      ownerAccountId: 'a', urlKey: 'acme', provider: 'linear', store: w.owner,
      refreshAccessToken: async (rt) => { sent.push(rt); return { access_token: 'T1', refresh_token: 'R1', expires_in: 3600 }; },
    });
    assert.deepEqual(sent, ['R0']);
    assert.ok(!sent.some(isCredentialEnvelope));
    assert.equal(out.token, 'T1');
    assert.ok(isCredentialEnvelope((await w.ownerRaw.findOne({ _id: 'a::acme::linear' })).refreshToken), 'the rotation is stored sealed');
  });

  test('a connection refresh spends the plaintext token, and mirrors the rotation onto the row sealed', async () => {
    const w = world();
    const cid = 'a::linear::org-1';
    await w.conn.link('a', 'linear', 'org-1', { token: 'T0', tokenExpiresAt: Date.now() - 1 }, { urlKey: 'acme', provider: 'linear', scope: 'org-1' });
    await w.owner.putByConnection(cid, { accountId: 'a', provider: 'linear', token: 'T0', refreshToken: 'R0', tokenExpiresAt: Date.now() - 1 });
    const sent = [];
    const refresher = createConnectionRefresher({
      connectionStore: w.conn, ownerCredentialStore: w.owner,
      resolveExchange: () => async (rt) => { sent.push(rt); return { access_token: 'T1', refresh_token: 'R1', expires_in: 3600 }; },
    });
    const out = await refresher(cid, 'a');
    assert.deepEqual(sent, ['R0']);
    assert.equal(out.token, 'T1');
    const row = await w.connRaw.findOne({ _id: cid });
    assert.ok(isCredentialEnvelope(row.credentials.token));
    assert.equal((await w.conn.readConnectionById(cid)).credentials.token, 'T1');
  });

  test('a credential written under another key is never spent: the exchange is not called', async () => {
    const w = world();
    await withKey(randomKey(), () => w.owner.put('a', 'acme', cred('R0', 'T0')));
    const sent = [];
    const out = await refreshOwnerCredential({
      ownerAccountId: 'a', urlKey: 'acme', provider: 'linear', store: w.owner,
      refreshAccessToken: async (rt) => { sent.push(rt); return { access_token: 'x', refresh_token: 'y', expires_in: 3600 }; },
    });
    assert.equal(out, null);
    assert.deepEqual(sent, [], 'nothing reached the provider');
  });
});

describe('the purge matches only non-envelopes (W5, D8)', () => {
  async function seed(w) {
    // Current key.
    await w.owner.put('a', 'sealed', cred('R-sealed'));
    await w.conn.link('a', 'github', 'sealed', { token: 'ghs-sealed', installationId: 'sealed' });
    await w.prefs.setOpenRouterApiKey('sealed', 'sk-sealed');
    // Another key: still envelopes, so a wrong key can never make them look like plaintext.
    await withKey(randomKey(), async () => {
      await w.owner.put('a', 'otherkey', cred('R-other'));
      await w.conn.link('a', 'github', 'otherkey', { token: 'ghs-other', installationId: 'otherkey' });
      await w.prefs.setOpenRouterApiKey('otherkey', 'sk-other');
    });
    // Plaintext, as production holds it before this change.
    await w.ownerRaw.insertOne({ _id: 'a::plain::linear', accountId: 'a', urlKey: 'plain', provider: 'linear', ...cred('R-plain') });
    await w.ownerRaw.insertOne({ _id: 'a::legacy', accountId: 'a', urlKey: 'legacy', provider: 'linear', refreshToken: 'R-2part' });
    await w.ownerRaw.updateOne({ _id: 'a::sealed::linear' }, { $set: { pendingSpend: { refreshToken: 'R-old-marker', attemptedAt: new Date() } } });
    await w.connRaw.insertOne({ _id: 'a::github::plain', accountId: 'a', provider: 'github', unitId: 'plain', credentials: { token: 'ghs-plain', installationId: 'plain' } });
    await w.connRaw.insertOne({ _id: 'a::jira::basic', accountId: 'a', provider: 'jira', unitId: 'basic', credentials: { email: 'e@x' } });
    await w.prefsRaw.insertOne({ _id: 'plain', preferences: { theme: 'dark', openRouterApiKey: 'sk-plain', openRouterDurableConsentAt: new Date() } });
    const workspaces = w.db.collection('workspaces');
    await workspaces.insertOne({ _id: 'ws-creds', id: 'ws-creds', urlKey: 'old', bindings: [{ provider: 'linear', scope: 'o', credentials: { token: 'lin-plain' } }] });
    await workspaces.insertOne({ _id: 'ws-scalar', id: 'ws-scalar', urlKey: 'old2', accessToken: 'lin-plain-2' });
    await workspaces.insertOne({ _id: 'registry-key', id: 'ws-x', urlKey: 'registry-key', provider: 'linear' });
    await workspaces.insertOne({ _id: 'ws-clean', id: 'ws-clean', urlKey: 'clean', bindings: [{ provider: 'linear', scope: 'o' }] });
    // LIN-4662: session rows. Sealed under this key and under another (envelopes either way, so kept), one with no
    // secret at all (kept), and three holding plaintext as rows written before LIN-4662 do: a workspace token, a
    // pending-pick carrier's token, and a string-encoded session.
    const sessions = w.db.collection('sessions');
    const ws = (token) => ({ accountId: 'a', workspaces: [{ urlKey: 'acme', accessToken: token, credentials: { token } }] });
    await writeSessionRow(sessions, 'sess-sealed', ws('lin-sealed-sess'), { expires: new Date(Date.now() + HOUR) });
    await withKey(randomKey(), () => writeSessionRow(sessions, 'sess-otherkey', ws('lin-other-sess'), { expires: new Date(Date.now() + HOUR) }));
    await sessions.insertOne({ _id: 'sess-empty', session: { cookie: { originalMaxAge: 1 } }, expires: new Date(Date.now() + HOUR) });
    await sessions.insertOne({ _id: 'sess-plain', session: ws('lin-plain-sess'), expires: new Date(Date.now() + HOUR) });
    await sessions.insertOne({ _id: 'sess-carrier', session: { accountId: 'a', jiraPending: { accessToken: 'jira-plain-pending', createdAt: Date.now() } }, expires: new Date(Date.now() + HOUR) });
    await sessions.insertOne({ _id: 'sess-string', session: JSON.stringify(ws('lin-plain-string')), expires: new Date(Date.now() + HOUR) });
  }
  const collectionsOf = (w) => ({ ownerCredentials: w.ownerRaw, connections: w.connRaw, userPreferences: w.prefsRaw, workspaces: w.db.collection('workspaces'), sessions: w.db.collection('sessions') });
  const silent = { log() {} };
  const EXPECTED = { ownerCredentialRows: 2, ownerCredentialLegacySpendMarkers: 1, connectionRows: 1, openRouterKeys: 1, workspaceRows: 2, sessionRows: 3 };

  test('the dry run (the default) counts and changes nothing', async () => {
    const w = world();
    await seed(w);
    const before = JSON.stringify(await Promise.all(Object.values(collectionsOf(w)).map((c) => c.find({}).toArray())));
    const report = await purgePlaintextCredentials({ collections: collectionsOf(w), connectionTokenPath: CONNECTION_TOKEN_PATH, logger: silent });
    assert.deepEqual(report, { mode: 'dry-run', ...EXPECTED });
    const after = JSON.stringify(await Promise.all(Object.values(collectionsOf(w)).map((c) => c.find({}).toArray())));
    assert.equal(after, before);
  });

  test('--apply removes exactly the non-envelopes; envelopes under ANY key stay; a second run counts zero', async () => {
    const w = world();
    await seed(w);
    const report = await purgePlaintextCredentials({ collections: collectionsOf(w), connectionTokenPath: CONNECTION_TOKEN_PATH, dryRun: false, logger: silent });
    assert.deepEqual(report, { mode: 'apply', ...EXPECTED });

    assert.deepEqual((await w.ownerRaw.find({}).toArray()).map((r) => r._id).sort(), ['a::otherkey::linear', 'a::sealed::linear']);
    assert.equal((await w.ownerRaw.findOne({ _id: 'a::sealed::linear' })).pendingSpend, null, 'the plaintext marker copy is gone, the row stays');
    assert.equal((await w.owner.get('a', 'sealed', 'linear')).refreshToken, 'R-sealed');
    assert.deepEqual((await w.connRaw.find({}).toArray()).map((r) => r._id).sort(), ['a::github::otherkey', 'a::github::sealed', 'a::jira::basic']);
    assert.equal(await w.prefs.getOpenRouterApiKey('sealed'), 'sk-sealed');
    assert.ok(isCredentialEnvelope((await w.prefsRaw.findOne({ _id: 'otherkey' })).preferences.openRouterApiKey), 'another key\'s envelope is never purged');
    assert.deepEqual((await w.prefsRaw.findOne({ _id: 'plain' })).preferences, { theme: 'dark' }, 'the key and its consent go, the rest stays');
    assert.deepEqual((await w.db.collection('workspaces').find({}).toArray()).map((r) => r._id).sort(), ['registry-key', 'ws-clean']);
    const sessions = w.db.collection('sessions');
    assert.deepEqual((await sessions.find({}).toArray()).map((r) => r._id).sort(), ['sess-empty', 'sess-otherkey', 'sess-sealed'], 'plaintext session rows go; envelopes under any key stay');
    assert.equal((await readSessionRow(sessions, 'sess-sealed')).row.session.workspaces[0].accessToken, 'lin-sealed-sess');

    const again = await purgePlaintextCredentials({ collections: collectionsOf(w), connectionTokenPath: CONNECTION_TOKEN_PATH, dryRun: false, logger: silent });
    assert.deepEqual(again, { mode: 'apply', ownerCredentialRows: 0, ownerCredentialLegacySpendMarkers: 0, connectionRows: 0, openRouterKeys: 0, workspaceRows: 0, sessionRows: 0 });
  });

  test('the report and the log line carry counts only, never an id or a value', async () => {
    const w = world();
    await seed(w);
    const lines = [];
    const report = await purgePlaintextCredentials({ collections: collectionsOf(w), connectionTokenPath: CONNECTION_TOKEN_PATH, logger: { log: (l) => lines.push(l) } });
    const text = JSON.stringify(report) + lines.join('\n');
    for (const leak of ['R-plain', 'ghs-plain', 'sk-plain', 'lin-plain', 'jira-plain', 'a::', 'ws-creds', 'sess-']) assert.ok(!text.includes(leak), leak);
  });
});

// ---------------------------------------------------------------------------
// The durable-store sentinel sweep: link through the real routes, then read
// every document of the three stores raw.
// ---------------------------------------------------------------------------

describe('after linking Linear, GitHub, GitHub Projects and OpenRouter, no durable store holds a secret in clear', () => {
  const S = {
    linAccess: 'SENTINEL-4661-linear-access',
    linRefresh: 'SENTINEL-4661-linear-refresh',
    gh: 'SENTINEL-4661-github-installation',
    ghp: 'SENTINEL-4661-github-projects-installation',
    or: 'SENTINEL-4661-openrouter-key',
  };

  function linearProvider(org) {
    return {
      name: 'linear',
      beginAuth: ({ state }) => `https://linear.app/oauth/authorize?state=${state}`,
      completeAuth: async () => ({ access_token: S.linAccess, refresh_token: S.linRefresh, expires_in: 86400 }),
      fetchOrganization: async () => org,
      fetchViewer: async () => ({ id: `viewer-${org.id}` }),
    };
  }
  const githubFamily = (name, token) => ({
    name,
    ui: { displayName: name },
    beginAuth: ({ state }) => `https://github.com/login/oauth/authorize?state=${state}`,
    beginInstall: ({ state }) => `https://github.com/apps/x/installations/new?state=${state}`,
    completeInstallation: async (installationId) => ({ token, login: 'octocat', userId: '42', installationId: String(installationId), tokenExpiresAt: '2026-06-25T20:00:00Z' }),
    listRepos: async () => [],
    listBoards: async () => [],
    completeAuth: async () => ({ access_token: 'gho_user' }),
    listUserInstallations: async () => ([{ id: '99', account: { login: 'octocat' } }]),
    fetchViewer: async () => ({ id: 'human-42', login: 'octocat', name: 'The Octocat' }),
  });

  // The Linear callback refuses (503) without its OAuth configuration.
  const OAUTH_ENV = ['LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_REDIRECT_URI'];
  let savedEnv;
  before(() => {
    savedEnv = Object.fromEntries(OAUTH_ENV.map((k) => [k, process.env[k]]));
    for (const k of OAUTH_ENV) process.env[k] = 'set';
  });
  after(() => {
    for (const k of OAUTH_ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  });

  async function linkEverything(flag) {
    const w = world();
    const accountStore = new AccountStore({ collection: w.db.collection('accounts') });
    const accountWorkspaceStore = new AccountWorkspaceStore({ collection: w.db.collection('account-workspaces') });
    const stores = { connectionStore: w.conn, ownerCredentialStore: w.owner, accountStore, accountWorkspaceStore };

    await withWrites(flag, async () => {
      // Linear (routes/auth.js callback).
      const linSession = makeSession({});
      seedOAuthState(linSession, 'st');
      const linRes = makeRes();
      await getHandler(createAuthRoutes({ ...withResolver(), provider: linearProvider({ id: 'org-a', name: 'Org A', urlKey: 'org-a' }), ...stores }), 'get', '/auth/callback')({ query: { code: 'c', state: 'st' }, session: linSession }, linRes);
      assert.ok(linSession.accountId, `Linear linked: ${linRes.redirectedTo} ${linRes.statusCode} ${linRes.body}`);

      // GitHub and GitHub Projects (the link routes, new container).
      const gh = makeSession({ githubHumanId: 'human-42', githubPending: { token: S.gh, mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' }, workspaces: [] });
      const ghRes = makeRes();
      await getHandler(createGitHubAuthRoutes({ ...withResolver(), provider: githubFamily('github', S.gh), accountStore, accountWorkspaceStore, connectionStore: w.conn }), 'post', '/auth/github/link')({ body: { repo: 'octocat/repo-a' }, session: gh }, ghRes);
      assert.equal(ghRes.redirectedTo, '/workspace/gh-42/', ghRes.body);
      const ghp = makeSession({ githubHumanId: 'human-43', githubProjectsPending: { token: S.ghp, mode: 'new', login: 'octocat', userId: '43', installationId: '98', tokenExpiresAt: '2026-06-25T20:00:00Z' }, workspaces: [] });
      const ghpRes = makeRes();
      await getHandler(createGitHubProjectsAuthRoutes({ ...withResolver(), provider: githubFamily('github-projects', S.ghp), accountStore, accountWorkspaceStore, connectionStore: w.conn }), 'post', '/auth/github-projects/link')({ body: { board: 'octocat/5' }, session: ghp }, ghpRes);
      assert.ok(ghpRes.redirectedTo?.startsWith('/workspace/'), ghpRes.body);

      // OpenRouter (the PKCE callback; its key exchange is the one network call, faked here).
      const realFetch = globalThis.fetch;
      globalThis.fetch = async () => ({ ok: true, json: async () => ({ key: S.or }) });
      try {
        const orRes = makeRes();
        await getHandler(createOpenRouterAuthRoutes({ userPreferencesStore: w.prefs }), 'get', '/auth/openrouter/callback')({ query: { code: 'c' }, session: Object.assign(linSession, { openRouterCodeVerifier: 'v' }) }, orRes);
        assert.ok(orRes.redirectedTo, orRes.body);
      } finally {
        globalThis.fetch = realFetch;
      }
      w.accountId = linSession.accountId;
    });
    return w;
  }

  for (const [label, flag] of [['connection-backed writes on', undefined], ['connection-backed writes off (legacy records)', 'off']]) {
    test(`${label}: every secret is stored, sealed, and opens through its store`, async () => {
      const w = await linkEverything(flag);
      const dump = JSON.stringify(await Promise.all([w.ownerRaw, w.connRaw, w.prefsRaw].map((c) => c.find({}).toArray())));
      for (const [name, sentinel] of Object.entries(S)) assert.ok(!dump.includes(sentinel), `${name} is in clear in a durable store`);

      // Every stored secret is an envelope, and the sweep is not vacuous: each sentinel was stored.
      const owner = await w.ownerRaw.find({}).toArray();
      const conns = await w.connRaw.find({}).toArray();
      assert.ok(owner.length >= 1 && conns.length >= 3, `owner ${owner.length}, connections ${conns.length}`);
      for (const r of owner) for (const f of ['token', 'refreshToken']) if (r[f] != null) assert.ok(isCredentialEnvelope(r[f]), `${r._id}.${f}`);
      for (const r of conns) if (r.credentials?.token != null) assert.ok(isCredentialEnvelope(r.credentials.token), `${r._id}.credentials.token`);
      const opened = [];
      for (const r of owner) opened.push(...Object.values((r.connectionId ? await w.owner.getByConnection(r._id) : await w.owner.get(r.accountId, r.urlKey, r.provider)) || {}));
      for (const r of conns) opened.push((await w.conn.readConnectionById(r._id)).credentials.token);
      opened.push(await w.prefs.getOpenRouterApiKey(w.accountId));
      for (const [name, sentinel] of Object.entries(S)) assert.ok(opened.includes(sentinel), `${name} was stored and opens through its store`);
    });
  }
});
