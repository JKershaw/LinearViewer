/**
 * LIN-4662 (LIN-1522 piece 4), witness W3, first version: the all-collection sentinel sweep.
 *
 * Drives the real link route handlers for Linear, GitHub, GitHub Projects, Jira OAuth and OpenRouter with sentinel
 * secrets, plus an account-merge offer (`pendingMerge`) and a multi-site Jira pick left unfinished (`jiraPending`),
 * then reads EVERY collection of a fresh MangoDB and fails if any sentinel appears in clear. Each request's session
 * is loaded and saved through the real `MongoSessionStore` (what express-session calls), so session rows are written
 * exactly as production writes them, through the codec (lib/session-codec.js). The sweep is not a path list: a new
 * secret name, carrier or collection that holds a sentinel in clear fails it wherever it is. Piece 5 (LIN-4663) adds
 * the Jira Basic link: with connection-backed writes on, its API token is stored once, sealed, in `connections` and in
 * no session; with them off, the link fails on the retry page and the token is stored nowhere.
 *
 * It also checks the sweep is not vacuous (every sentinel was stored somewhere, sealed), that every session row is
 * live through the codec, and that the parked carriers are gone after the hourly cleanup once 30 minutes old.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { isCredentialEnvelope } from '../../lib/credential-envelope.js';
import { SESSIONS_COLLECTION, SESSION_SECRET_FIELDS, readSessionRows, PENDING_CARRIER_MAX_AGE_MS } from '../../lib/session-codec.js';
import { MongoSessionStore } from '../../lib/session-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { UserPreferencesStore } from '../../lib/user-preferences.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { _resetInflightForTests } from '../../lib/workspace-token-refresh.js';
import { createAuthRoutes } from '../../routes/auth.js';
import { createGitHubAuthRoutes } from '../../routes/github-auth.js';
import { createGitHubProjectsAuthRoutes } from '../../routes/github-projects-auth.js';
import { createOpenRouterAuthRoutes } from '../../routes/openrouter-auth.js';
import { createJiraAuthRoutes } from '../../routes/jira-auth.js';
import { withResolver } from './lin-3382-resolver-harness.js';

// Every secret the sweep plants. A sentinel is a substring no other stored value contains.
const S = {
  linAccess: 'SENTINEL-4662-linear-access',
  linRefresh: 'SENTINEL-4662-linear-refresh',
  mergerAccess: 'SENTINEL-4662-linear-merger-access',
  mergerRefresh: 'SENTINEL-4662-linear-merger-refresh',
  mergeAccess: 'SENTINEL-4662-merge-offer-access',
  mergeRefresh: 'SENTINEL-4662-merge-offer-refresh',
  gh: 'SENTINEL-4662-github-installation',
  ghp: 'SENTINEL-4662-github-projects-installation',
  jiraAccess: 'SENTINEL-4662-jira-access',
  jiraRefresh: 'SENTINEL-4662-jira-refresh',
  pickAccess: 'SENTINEL-4662-jira-pick-access',
  pickRefresh: 'SENTINEL-4662-jira-pick-refresh',
  or: 'SENTINEL-4662-openrouter-key',
  jiraBasic: 'SENTINEL-4663-jira-basic-api-token',
};

const ENV = {
  LINEAR_CLIENT_ID: 'set', LINEAR_CLIENT_SECRET: 'set', LINEAR_REDIRECT_URI: 'https://harbour.example/auth/callback',
  JIRA_CLIENT_ID: 'set', JIRA_CLIENT_SECRET: 'set', JIRA_REDIRECT_URI: 'https://harbour.example/auth/jira/oauth/callback',
};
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

const harness = createMangoTmpdir('lin-4662-sweep-');
before(() => harness.connect());
after(() => harness.close());
beforeEach(() => _resetInflightForTests());

function getHandler(router, method, path) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

/** A response that settles when the handler answers (some answer inside `req.session.save`'s callback). */
function makeRes() {
  let settle;
  const res = {
    statusCode: 200, body: null, redirectedTo: null,
    done: new Promise((r) => { settle = r; }),
    status(code) { this.statusCode = code; return this; },
    send(html) { this.body = html; settle(); return this; },
    redirect(url) { this.redirectedTo = url; settle(); return this; },
  };
  return res;
}

/**
 * One browser: a session cookie (`sid`) whose session is loaded and saved through the real MongoSessionStore around
 * every request, as express-session does. `save` and `regenerate` are the request-session methods the routes call.
 */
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
      await call('set', b.sid, session); // express-session saves the session when the response ends
      return { res, session };
    },
    /** Puts fields into the stored session, as an earlier request of the same flow would have. */
    async seed(fields) {
      return b.request(async (req, res) => { Object.assign(req.session, fields); res.send('seeded'); });
    },
  };
  return b;
}

function linearProvider(next) {
  return {
    name: 'linear',
    beginAuth: ({ state }) => `https://linear.app/oauth/authorize?state=${state}`,
    completeAuth: async () => ({ access_token: next.access, refresh_token: next.refresh, expires_in: 86400 }),
    fetchOrganization: async () => next.org,
    fetchViewer: async () => ({ id: next.viewer, name: next.viewer }),
  };
}
const githubFamily = (name, token) => ({
  name,
  ui: { displayName: name },
  beginAuth: ({ state }) => `https://github.com/login/oauth/authorize?state=${state}`,
  beginInstall: ({ state }) => `https://github.com/apps/x/installations/new?state=${state}`,
  completeInstallation: async (installationId) => ({ token, login: 'octocat', userId: '42', installationId: String(installationId), tokenExpiresAt: '2099-06-25T20:00:00Z' }),
  listRepos: async () => [],
  listBoards: async () => [],
  completeAuth: async () => ({ access_token: 'gho_user' }),
  listUserInstallations: async () => ([{ id: '99', account: { login: 'octocat' } }]),
  fetchViewer: async () => ({ id: 'human-42', login: 'octocat', name: 'The Octocat' }),
});
const ONE_SITE = [{ id: 'cid-1', url: 'https://acme.atlassian.net', name: 'Acme' }];
const TWO_SITES = [{ id: 'cid-2', url: 'https://two.atlassian.net', name: 'Two' }, { id: 'cid-3', url: 'https://three.atlassian.net', name: 'Three' }];
/** Atlassian, faked at the network: the token exchange and accessible-resources (the more specific path first). */
function fakeAtlassian(sites, bag) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('accessible-resources')) return { ok: true, status: 200, json: async () => sites };
    if (u.includes('/oauth/token')) return { ok: true, status: 200, json: async () => bag };
    throw new Error(`unstubbed fetch: ${u}`);
  };
}
const stateOf = (res) => new URL(res.redirectedTo).searchParams.get('state');

async function withWrites(value, fn) {
  const prev = process.env.CONNECTION_BACKED_WRITES;
  if (value === undefined) delete process.env.CONNECTION_BACKED_WRITES;
  else process.env.CONNECTION_BACKED_WRITES = value;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.CONNECTION_BACKED_WRITES;
    else process.env.CONNECTION_BACKED_WRITES = prev;
  }
}

async function linkEverything(flag) {
  const db = harness.freshDb();
  const sessions = db.collection(SESSIONS_COLLECTION);
  const sessionStore = new MongoSessionStore({ collection: sessions });
  const stores = {
    ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
    userPreferencesStore: new UserPreferencesStore({ collection: db.collection('user-preferences') }),
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
  };
  const out = { db, sessions, sessionStore, browsers: {} };

  await withWrites(flag, async () => {
    // Linear: begin, then callback (routes/auth.js). Browser A signs in as viewer A.
    const next = { org: { id: 'org-a', name: 'Org A', urlKey: 'org-a' }, viewer: 'viewer-a', access: S.linAccess, refresh: S.linRefresh };
    const linear = createAuthRoutes({ ...withResolver(), provider: linearProvider(next), ...stores });
    const begin = getHandler(linear, 'post', '/auth/linear');
    const callback = getHandler(linear, 'get', '/auth/callback');
    const a = out.browsers.a = browser(sessionStore);
    let r = await a.request(begin);
    r = await a.request(callback, { query: { code: 'c', state: stateOf(r.res) } });
    assert.ok(r.session.accountId, `Linear linked: ${r.res.statusCode} ${r.res.redirectedTo} ${r.res.body}`);

    // OpenRouter in browser A: begin (PKCE verifier into the session), then the callback; the key exchange is faked.
    const openrouter = createOpenRouterAuthRoutes({ userPreferencesStore: stores.userPreferencesStore });
    await a.request(getHandler(openrouter, 'post', '/auth/openrouter/begin'), { method: 'POST', body: { consent: 'granted' } });
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ key: S.or }) });
    r = await a.request(getHandler(openrouter, 'get', '/auth/openrouter/callback'), { query: { code: 'c' } });
    assert.ok(r.res.redirectedTo, `OpenRouter linked: ${r.res.body}`);

    // Jira Basic (LIN-4663) onto browser A's Linear workspace: POST /auth/jira/link (routes/jira-auth.js).
    const basic = createJiraAuthRoutes({ ...withResolver(), provider: { validateCredential: async () => ({ accountId: 'atl-basic', emailAddress: 'b@x', displayName: 'B' }) }, ...stores });
    const aUrlKey = r.session.workspaces[0].urlKey;
    r = await a.request(getHandler(basic, 'post', '/auth/jira/link'), { method: 'POST', body: { workspace: aUrlKey, email: 'b@x', apiToken: S.jiraBasic, site: 'https://basic.atlassian.net' } });
    out.basicLink = r.res;
    if (flag === 'off') assert.equal(r.res.statusCode, 503, 'writes off: no legacy fallback, the retry page');
    else assert.equal(r.res.redirectedTo, `/workspace/${aUrlKey}/settings/sources?provider_ok=jira`, `Jira Basic linked: ${r.res.statusCode} ${r.res.body}`);

    // A merge offer: browser M signs viewer B in (a second account); then browser A, freshly authenticated, adds a
    // Linear source as viewer B, which belongs to that other account (lib/account-conflict.js parks `pendingMerge`).
    Object.assign(next, { org: { id: 'org-b', name: 'Org B', urlKey: 'org-b' }, viewer: 'viewer-b', access: S.mergerAccess, refresh: S.mergerRefresh });
    const m = out.browsers.m = browser(sessionStore);
    r = await m.request(begin);
    r = await m.request(callback, { query: { code: 'c', state: stateOf(r.res) } });
    assert.ok(r.session.accountId && r.session.accountId !== (await a.request(async (req, res) => res.send(req.session.accountId))).res.body, 'a second account');
    Object.assign(next, { org: { id: 'org-c', name: 'Org C', urlKey: 'org-c' }, access: S.mergeAccess, refresh: S.mergeRefresh });
    r = await a.request(begin, { query: { mode: 'add-source' } });
    r = await a.request(callback, { query: { code: 'c', state: stateOf(r.res) } });
    assert.equal(r.res.statusCode, 409, 'the merge confirm page');
    assert.ok(r.session.pendingMerge?.createdAt, 'browser A holds a pending merge offer');

    // GitHub and GitHub Projects (the link routes, new container); the install callback's pending pick is seeded.
    const gh = out.browsers.gh = browser(sessionStore);
    await gh.seed({ githubHumanId: 'human-42', githubPending: { token: S.gh, mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2099-06-25T20:00:00Z' }, workspaces: [] });
    r = await gh.request(getHandler(createGitHubAuthRoutes({ ...withResolver(), provider: githubFamily('github', S.gh), ...stores }), 'post', '/auth/github/link'), { body: { repo: 'octocat/repo-a' } });
    assert.equal(r.res.redirectedTo, '/workspace/gh-42/', r.res.body);
    const ghp = out.browsers.ghp = browser(sessionStore);
    await ghp.seed({ githubHumanId: 'human-43', githubProjectsPending: { token: S.ghp, mode: 'new', login: 'octocat', userId: '43', installationId: '98', tokenExpiresAt: '2099-06-25T20:00:00Z' }, workspaces: [] });
    r = await ghp.request(getHandler(createGitHubProjectsAuthRoutes({ ...withResolver(), provider: githubFamily('github-projects', S.ghp), ...stores }), 'post', '/auth/github-projects/link'), { body: { board: 'octocat/5' } });
    assert.ok(r.res.redirectedTo?.startsWith('/workspace/'), r.res.body);

    // Jira OAuth, a new login on one site: begin, callback, linked (routes/jira-auth.js).
    const jira = createJiraAuthRoutes({ ...withResolver(), provider: { validateCredential: async () => ({ accountId: 'atl-1', emailAddress: 'a@x', displayName: 'A' }) }, ...stores });
    const jBegin = getHandler(jira, 'post', '/auth/jira/oauth');
    const jCallback = getHandler(jira, 'get', '/auth/jira/oauth/callback');
    const j = out.browsers.j = browser(sessionStore);
    r = await j.request(jBegin, { query: { mode: 'new' } });
    fakeAtlassian(ONE_SITE, { access_token: S.jiraAccess, refresh_token: S.jiraRefresh, expires_in: 3600 });
    r = await j.request(jCallback, { query: { code: 'c', state: stateOf(r.res) } });
    assert.ok(r.res.redirectedTo?.startsWith('/workspace/'), `Jira linked: ${r.res.statusCode} ${r.res.body}`);

    // Jira OAuth, a new login on two sites, left at the picker: `jiraPending` holds the access AND refresh token.
    const p = out.browsers.p = browser(sessionStore);
    r = await p.request(jBegin, { query: { mode: 'new' } });
    fakeAtlassian(TWO_SITES, { access_token: S.pickAccess, refresh_token: S.pickRefresh, expires_in: 3600 });
    r = await p.request(jCallback, { query: { code: 'c', state: stateOf(r.res) } });
    assert.match(r.res.body || '', /jira-site-select-page/, 'the picker');
    assert.equal(typeof r.session.jiraPending?.createdAt, 'number', 'jiraPending carries createdAt (epoch ms)');
    assert.equal(r.session.jiraPending.refreshToken, S.pickRefresh, 'the live session still holds plaintext');
  });
  globalThis.fetch = realFetch;
  return out;
}

/** Every document of every collection in the database. */
async function dumpAll(db) {
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
  const docs = {};
  for (const name of names) docs[name] = await db.collection(name).find({}).toArray();
  return docs;
}

for (const [label, flag] of [['connection-backed writes on', undefined], ['connection-backed writes off (legacy bindings: tokens in the session)', 'off']]) {
  describe(`W3: after linking every provider, a merge offer and a parked Jira pick (${label})`, () => {
    test('no collection holds any sentinel in clear; every session secret is an envelope; every session row is live', async () => {
      const w = await linkEverything(flag);
      const docs = await dumpAll(w.db);
      assert.ok(docs[SESSIONS_COLLECTION]?.length >= 6, 'the sessions were written');
      for (const [collection, rows] of Object.entries(docs)) {
        const text = JSON.stringify(rows);
        for (const [name, sentinel] of Object.entries(S)) assert.ok(!text.includes(sentinel), `${name} is in clear in ${collection}`);
      }

      // Not vacuous: each sentinel was stored somewhere, sealed. Open every session row through the codec and every
      // store through its reader, and find each sentinel among the opened values.
      const opened = JSON.stringify(await readSessionRows(w.sessions));
      assert.equal((await readSessionRows(w.sessions)).length, docs[SESSIONS_COLLECTION].length, 'every session row is live through the codec');
      for (const name of ['pickAccess', 'pickRefresh', 'mergeAccess', 'mergeRefresh', 'or']) {
        assert.ok(opened.includes(S[name]), `${name} is held by a session (sealed) and opens`);
      }
      const ownerOpened = JSON.stringify(await Promise.all(docs['owner-credentials'].map((r) => (r.connectionId
        ? new OwnerCredentialStore({ collection: w.db.collection('owner-credentials') }).getByConnection(r._id)
        : new OwnerCredentialStore({ collection: w.db.collection('owner-credentials') }).get(r.accountId, r.urlKey, r.provider)))));
      const connOpened = JSON.stringify(await Promise.all((docs.connections || []).map((r) => new ConnectionStore({ collection: w.db.collection('connections') }).readConnectionById(r._id))));
      for (const name of ['linAccess', 'linRefresh', 'mergerRefresh', 'jiraRefresh', 'pickRefresh', 'gh', 'ghp', 'jiraAccess']) {
        assert.ok((opened + ownerOpened + connOpened).includes(S[name]), `${name} was stored and opens`);
      }
      // LIN-4663: the Jira Basic token is in no session and no owner record; with writes on it is in exactly one
      // Connection row, sealed; with writes off (the link failed) it is stored nowhere.
      assert.ok(!(opened + ownerOpened).includes(S.jiraBasic), 'jiraBasic is in no session and no owner record');
      const basicRows = (docs.connections || []).filter((_, i) => JSON.stringify(JSON.parse(connOpened)[i]).includes(S.jiraBasic));
      assert.equal(basicRows.length, flag === 'off' ? 0 : 1, 'jiraBasic: one Connection row (writes on) or none (writes off)');
      for (const row of basicRows) assert.ok(isCredentialEnvelope(row.credentials.token), 'the Basic row holds an envelope');
      // Every secret-named string in a session row is an envelope (the codec's rule, checked on the stored rows).
      const walk = (v, secret, path) => {
        if (typeof v === 'string') { if (secret) assert.ok(isCredentialEnvelope(v), `${path} is an envelope`); return; }
        if (v && typeof v === 'object') for (const [k, c] of Object.entries(v)) walk(c, secret || SESSION_SECRET_FIELDS.includes(k), `${path}.${k}`);
      };
      for (const row of docs[SESSIONS_COLLECTION]) walk(row.session, false, row._id);
    });

    test('the parked carriers are gone after the hourly cleanup once older than 30 minutes; the sessions stay live', async () => {
      const w = await linkEverything(flag);
      const holders = async () => (await w.sessions.find({}).toArray()).filter((r) => r.session.pendingMerge || r.session.jiraPending).map((r) => r._id);
      assert.equal((await holders()).length, 2, 'browser A (merge offer) and browser P (Jira pick)');
      await w.sessionStore.cleanup();
      assert.equal((await holders()).length, 2, 'a fresh carrier stays');
      // Age them past 30 minutes, as the clock would.
      const aged = Date.now() - PENDING_CARRIER_MAX_AGE_MS - 60_000;
      await w.sessions.updateMany({ 'session.pendingMerge': { $type: 'object' } }, { $set: { 'session.pendingMerge.createdAt': aged } });
      await w.sessions.updateMany({ 'session.jiraPending': { $type: 'object' } }, { $set: { 'session.jiraPending.createdAt': aged } });
      const realLog = console.log;
      console.log = () => {};
      try { await w.sessionStore.cleanup(); } finally { console.log = realLog; }
      assert.deepEqual(await holders(), []);
      const text = JSON.stringify(await readSessionRows(w.sessions));
      for (const name of ['pickAccess', 'pickRefresh', 'mergeAccess', 'mergeRefresh']) assert.ok(!text.includes(S[name]), `${name} left the session with its carrier`);
      assert.equal((await readSessionRows(w.sessions)).length, (await w.sessions.countDocuments({})), 'every session is still live');
    });
  });
}
