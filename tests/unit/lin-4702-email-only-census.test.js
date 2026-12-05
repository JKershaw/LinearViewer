/**
 * LIN-4702 (D5, D6 of plan-38a81de8, witness 5): the email-only sign-in census.
 *
 * With `HARBOUR_SIGN_IN=email` no Linear, Jira, GitHub, local or held-connection start may mint an account or sign a
 * person in while the session holds no account. The plan's list of doors is not how completeness is known; this is:
 *
 *   1. every `establishAccount(` call in production code is in CALLERS, with how the policy reaches it. A new caller
 *      fails here until it is classified (and, if it is a way in, driven below);
 *   2. every `sign-in`, `account` and `token` row of PUBLIC_ROUTES (the one list of what a signed-out request reaches,
 *      lib/public-routes.js) says what it is under the policy (`emailOnly`), and every `redirect` row is redirected to
 *      `/auth/email` by the real gate for a session with no account, and left alone for one with an account and with
 *      the policy unset;
 *   3. every `seam` site (a callback or pick reached with a valid OAuth state or pending pick) is driven signed out
 *      through its real handler over real MangoDB stores: it answers "sign in with email first" and no account,
 *      edge or registry row is written, and the arriving workspace and any pending pick leave the session. With the
 *      policy unset the same signed-out Linear sign-in mints an account, as today.
 *
 * The boot refusal and the doors through the real server are tests/unit/lin-4702-sign-in-policy-boot.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4702-email-only-census.test.js
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { createGitHubAuthRoutes } from '../../routes/github-auth.js';
import { createGitHubProjectsAuthRoutes } from '../../routes/github-projects-auth.js';
import { createJiraAuthRoutes } from '../../routes/jira-auth.js';
import { createAuthRoutes } from '../../routes/auth.js';
import { createWorkspaceRoutes } from '../../routes/workspace.js';
import { handlerOnlyLimiter } from '../fixtures/handler-only-limiter.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { DispatchTokenStore } from '../../lib/dispatch-tokens.js';
import { createStoreBackedResolver } from './lin-3382-resolver-harness.js';
import { deriveUrlKey } from '../../lib/workspace-urlkey.js';
import { getHandler, makeRes, makeSession } from '../fixtures/github-install-flow-branches.js';
import { PUBLIC_ROUTES, signedOutGate, emailFirstRedirect } from '../../lib/public-routes.js';
import { establishAccount } from '../../lib/account-session.js';
import { EMAIL_FIRST_REASON } from '../../lib/sign-in-policy.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const RSA_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });
const ENV = [
  'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG',
  'LINEAR_CLIENT_ID', 'LINEAR_CLIENT_SECRET', 'LINEAR_REDIRECT_URI', 'CONNECTION_BACKED_WRITES', 'LINEAR_ACCESS_TOKEN',
  'JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'JIRA_REDIRECT_URI', 'HARBOUR_SIGN_IN'
];

let dbDir;
let client;
let counter = 0;
let savedEnv;
let quiet;
const realFetch = globalThis.fetch;

before(async () => {
  savedEnv = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 's', GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: RSA_PEM, GITHUB_APP_SLUG: 'app',
    LINEAR_CLIENT_ID: 'set', LINEAR_CLIENT_SECRET: 'set', LINEAR_REDIRECT_URI: 'set',
    JIRA_CLIENT_ID: 'jira-cid', JIRA_CLIENT_SECRET: 'jira-secret', JIRA_REDIRECT_URI: 'https://harbour.example/auth/jira/oauth/callback'
  });
  delete process.env.CONNECTION_BACKED_WRITES;
  delete process.env.LINEAR_ACCESS_TOKEN;
  delete process.env.HARBOUR_SIGN_IN;
  dbDir = mkdtempSync(join(tmpdir(), 'lin4702-census-'));
  client = new MangoClient(dbDir);
  await client.connect();
  // The sites log by design (an expected refusal); keep the run readable.
  quiet = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = () => {};
});
after(async () => {
  Object.assign(console, quiet);
  globalThis.fetch = realFetch;
  if (client?.close) await client.close();
  if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  for (const k of ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const policyOn = () => { process.env.HARBOUR_SIGN_IN = 'email'; };
const policyOff = () => { delete process.env.HARBOUR_SIGN_IN; };

// =================================================================================
// 1. Every establishAccount( caller is classified
// =================================================================================

/**
 * file -> the number of `establishAccount(` calls in it, and how the email-only policy reaches each.
 *   seam:        reached signed out only through a callback or pick; driven in SEAM_SITES below
 *   email:       the email door itself (provider 'email'); the policy lets it through by design
 *   unreachable: cannot run under the policy, with the reason
 */
const CALLERS = {
  'lib/github-install-flow.js': { calls: 3, how: 'seam: the add-source, live-container and new-container arms of the pick (POST /auth/github/link, /auth/github-projects/link)' },
  'routes/auth.js': { calls: 2, how: 'seam: the Linear callback (GET /auth/callback), add-source and new arms' },
  'routes/jira-auth.js': { calls: 3, how: 'seam: the Jira OAuth callback and pick (completeJiraOAuthLink, completeJiraNewLogin)' },
  'routes/workspace.js': { calls: 1, how: 'seam backing the gate up: POST /workspace/new on a session with no account is already redirected by the gate, with or without workspaces' },
  'routes/email-auth.js': { calls: 2, how: 'email: POST /auth/email/confirm, provider \'email\'' },
  'lib/pat-session.js': { calls: 1, how: 'unreachable: server.js refuses to boot with HARBOUR_SIGN_IN=email and PAT mode on (signInPolicyBootRefusal)' },
};
/** Not callers: the seam's own definition, and the test-only routes (mounted only on the explicit test flag). */
const NOT_CALLERS = new Set(['lib/account-session.js', 'routes/test.js']);

describe('every establishAccount( caller is classified (LIN-4702)', () => {
  const walk = dir => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []);
  const code = file => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const calls = file => (code(file).match(/\bestablishAccount\(/g) || []).length;

  test('the production callers are exactly CALLERS, with the counts it names', () => {
    const found = {};
    for (const file of [...walk('lib'), ...walk('routes'), 'server.js']) {
      if (NOT_CALLERS.has(file)) continue;
      const n = calls(file);
      if (n) found[file] = n;
    }
    assert.deepEqual(found, Object.fromEntries(Object.entries(CALLERS).map(([f, { calls: n }]) => [f, n])),
      'a new establishAccount( caller: classify it in CALLERS and, if it can sign a session with no account in, drive it in SEAM_SITES');
  });

  test('the email callers pass provider \'email\', the one the policy lets through', () => {
    const text = code('routes/email-auth.js');
    const sites = [...text.matchAll(/establishAccount\(([^)]*)\)/g)].map(m => m[1]);
    assert.equal(sites.length, CALLERS['routes/email-auth.js'].calls);
    for (const args of sites) assert.match(args, /^[^,]+,[^,]+,[^,]+,\s*'email',/, `an email-door call with another provider: ${args}`);
  });

  test('the seam refuses a non-email identity for a session with no account, before any write', async () => {
    policyOn();
    try {
      const reads = [];
      const spy = new Proxy({}, { get: (_, name) => async () => { reads.push(name); return null; } });
      for (const provider of ['linear', 'github', 'jira', 'local']) {
        const session = {};
        const out = await establishAccount(session, spy, spy, provider, 'scope', {}, 'ws-1');
        assert.deepEqual(out, { ok: false, reason: EMAIL_FIRST_REASON }, provider);
        assert.deepEqual(session, {}, `${provider}: the session is untouched`);
      }
      assert.deepEqual(reads, [], 'no store was read or written');
    } finally { policyOff(); }
  });

  test('the seam lets email through, and a session with an account through, under the policy', async () => {
    policyOn();
    try {
      const world = makeWorld();
      const signedIn = {};
      const viaEmail = await establishAccount(signedIn, world.accountStore, world.accountWorkspaceStore, 'email', 'a@example.com', {}, null);
      assert.equal(viaEmail.ok, true, 'email signs a session with no account in');
      const added = await establishAccount(signedIn, world.accountStore, world.accountWorkspaceStore, 'linear', 'v1', {}, 'ws-1');
      assert.deepEqual(added, { ok: true, accountId: viaEmail.accountId }, 'a provider links onto the live account: adding a workspace');
    } finally { policyOff(); }
  });
});

// =================================================================================
// 2. Every signed-out row says what it is, and the gate redirects exactly the starts
// =================================================================================

const CLASSES = new Set(['redirect', 'seam', 'email', 'needs-account', 'not-sign-in']);
const SIGN_IN_KINDS = new Set(['sign-in', 'account', 'token']);
/** A concrete request path for a row's Express path. */
const concrete = p => p.replace(':provider', 'github').replace(':token', 'tok').replace(':file', 'kit.js');

function gate(req) {
  let nexted = false;
  const res = {
    statusCode: 200, location: null,
    redirect(a, b) { if (typeof a === 'number') { this.statusCode = a; this.location = b; } else { this.statusCode = 302; this.location = a; } return this; },
    status(c) { this.statusCode = c; return this; }, json() { return this; }, send() { return this; }, set() { return this; }
  };
  signedOutGate(req, res, () => { nexted = true; });
  return { nexted, res };
}

describe('every signed-out row says what it is under the policy (LIN-4702)', () => {
  const rows = PUBLIC_ROUTES.filter(r => SIGN_IN_KINDS.has(r.kind));

  test('each sign-in, account and token row that does not refuse carries an emailOnly class', () => {
    for (const row of rows) {
      if (row.refuses) {
        assert.ok(row.emailOnly === undefined || row.emailOnly === 'redirect', `${row.method} ${row.path}: a refusing row is redirected or left to refuse`);
        continue;
      }
      assert.ok(CLASSES.has(row.emailOnly), `${row.method} ${row.path} has no emailOnly class (one of ${[...CLASSES].join(', ')})`);
    }
  });

  test('the named starts are all redirect rows (the plan\'s list, as a floor, not the proof)', () => {
    const redirects = new Set(rows.filter(r => r.emailOnly === 'redirect').map(r => `${r.method} ${r.path}`));
    for (const start of [
      'POST /auth/linear', 'POST /auth/github', 'POST /auth/github-projects', 'GET /auth/jira', 'POST /auth/jira/oauth',
      'POST /auth/jira/link', 'GET /connect/:provider/held', 'POST /connect/:provider/held/bind', 'POST /workspace/new'
    ]) assert.ok(redirects.has(start), `${start} is a redirect row`);
  });

  describe('through the real gate', () => {
    beforeEach(policyOn);
    afterEach(policyOff);

    for (const row of PUBLIC_ROUTES.filter(r => r.emailOnly === 'redirect')) {
      test(`${row.method} ${row.path}: a session with no account is sent to /auth/email`, () => {
        for (const session of [{}, undefined, { workspaces: [{ id: 'legacy', urlKey: 'legacy' }] }]) {
          const { nexted, res } = gate({ method: row.method, path: concrete(row.path), session });
          assert.equal(nexted, false, 'the handler never runs');
          assert.equal(res.statusCode, 303);
          assert.equal(res.location, '/auth/email');
        }
      });
      test(`${row.method} ${row.path}: a session with an account goes on to the handler (adding a workspace)`, () => {
        const { nexted } = gate({ method: row.method, path: concrete(row.path), session: { accountId: 'a1', workspaces: [] } });
        assert.equal(nexted, true);
      });
    }

    for (const row of PUBLIC_ROUTES.filter(r => r.emailOnly && r.emailOnly !== 'redirect')) {
      test(`${row.method} ${row.path} (${row.emailOnly}): not redirected`, () => {
        assert.equal(emailFirstRedirect({ method: row.method, path: concrete(row.path), session: {} }), false);
      });
    }
  });

  test('with the policy unset no row is redirected and the gate passes the starts as before', () => {
    policyOff();
    for (const row of PUBLIC_ROUTES.filter(r => r.emailOnly === 'redirect' && !r.refuses)) {
      const { nexted } = gate({ method: row.method, path: concrete(row.path), session: {} });
      assert.equal(nexted, true, `${row.method} ${row.path}`);
    }
  });

  test('a value other than "email" is not the policy (and server.js refuses to boot on it)', () => {
    for (const value of ['Email', 'EMAIL', 'emails', 'true', '1']) {
      process.env.HARBOUR_SIGN_IN = value;
      assert.equal(emailFirstRedirect({ method: 'POST', path: '/auth/linear', session: {} }), false, value);
    }
    policyOff();
  });
});

// =================================================================================
// 3. Every seam site, driven signed out with a valid state, mints nothing
// =================================================================================

function makeWorld() {
  const db = client.db(`census_${counter++}`);
  const world = {
    connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
    ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
    workspaceStore: new WorkspaceStore({ collection: db.collection('workspaces') }),
    proxyTokenStore: new ProxyTokenStore({ collection: db.collection('proxy-tokens') }),
    dispatchTokenStore: new DispatchTokenStore({ collection: db.collection('dispatch-tokens') }),
  };
  world.resolve = createStoreBackedResolver(world);
  return world;
}

/** What a sign-in would have written: accounts, account-workspace edges, registry rows, connections. */
async function written(world) {
  const all = c => c.collection.find({}).toArray();
  return {
    accounts: (await all(world.accountStore)).length,
    edges: (await all(world.accountWorkspaceStore)).length,
    registry: (await all(world.workspaceStore)).length,
    connections: (await all(world.connectionStore)).length,
  };
}
const NOTHING = { accounts: 0, edges: 0, registry: 0, connections: 0 };

const pending = (over = {}) => ({ token: 'gho_token', mode: 'new', fresh: false, login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2030-06-25T20:00:00Z', ...over });
const fakeGithub = name => ({
  name,
  beginAuth: ({ state }) => `https://github.com/login/oauth/authorize?state=${state}`,
  beginInstall: ({ state }) => `https://github.com/apps/app/installations/new?state=${state}`,
  completeInstallation: async (id) => ({ token: 'ghs', login: 'octocat', userId: '42', installationId: String(id), tokenExpiresAt: '2030-06-25T20:00:00Z' }),
  listRepos: async () => [], completeAuth: async () => ({ access_token: 'gho' }), listReboundableRepos: async () => [],
  fetchViewer: async () => ({ id: 'human-42', login: 'octocat', name: 'The Octocat' })
});
const LEGACY = { id: 'w-legacy', name: 'Legacy', urlKey: 'legacy', provider: 'linear', bindings: [{ provider: 'linear', scope: 'org' }] };

async function githubLink(world, session, mount = 'github') {
  const factory = mount === 'github' ? createGitHubAuthRoutes : createGitHubProjectsAuthRoutes;
  const router = factory({
    provider: fakeGithub(mount), accountStore: world.accountStore, accountWorkspaceStore: world.accountWorkspaceStore,
    connectionStore: world.connectionStore, resolveWorkspaceUrlKey: world.resolve, workspaceStore: world.workspaceStore
  });
  const res = makeRes();
  const body = mount === 'github' ? { repo: 'octocat/hello-world' } : { board: 'octocat/7' };
  await getHandler(router, 'post', `/auth/${mount}/link`)({ body, session }, res);
  return res;
}

const ACME = { id: 'org-1', name: 'Acme', urlKey: 'acme' };
const linearProvider = () => ({
  name: 'linear',
  beginAuth: ({ state }) => `https://linear.app/oauth/authorize?state=${state}`,
  completeAuth: async () => ({ access_token: 'lin_tok', refresh_token: 'lin_refresh', expires_in: 86400 }),
  fetchOrganization: async () => ACME,
  fetchViewer: async () => ({ id: 'v1', name: 'V' })
});
async function linearCallback(world, session) {
  const router = createAuthRoutes({
    provider: linearProvider(), accountStore: world.accountStore, accountWorkspaceStore: world.accountWorkspaceStore,
    ownerCredentialStore: world.ownerCredentialStore, connectionStore: world.connectionStore,
    resolveWorkspaceUrlKey: world.resolve, workspaceStore: world.workspaceStore
  });
  const res = makeRes();
  await getHandler(router, 'get', '/auth/callback')({ query: { code: 'c', state: 'real' }, session }, res);
  return res;
}

const MYSELF = { accountId: '557058:abc', emailAddress: 'j@example.com', displayName: 'J' };
const SITE = { cloudId: 'cid-1', url: 'https://acme.atlassian.net', name: 'Acme' };
const JIRA_W = `jira:${MYSELF.accountId}`;
const JIRA_KEY = deriveUrlKey('jira', { cloudId: SITE.cloudId, workspaceId: JIRA_W });
const jiraRouter = world => createJiraAuthRoutes({
  provider: { validateCredential: async () => MYSELF },
  accountStore: world.accountStore, accountWorkspaceStore: world.accountWorkspaceStore,
  ownerCredentialStore: world.ownerCredentialStore, connectionStore: world.connectionStore,
  resolveWorkspaceUrlKey: world.resolve, workspaceStore: world.workspaceStore
});
const jiraPending = (over = {}) => ({ mode: 'new', sites: [SITE], accessToken: 'jira-access', expiresIn: 3600, refreshToken: 'ROTATING', createdAt: Date.now(), ...over });
async function jiraPick(world, session) {
  const res = makeRes();
  await getHandler(jiraRouter(world), 'post', '/auth/jira/oauth/link')({ body: { cloudId: SITE.cloudId }, session }, res);
  return res;
}
/** The Jira OAuth callback with a valid state and one site: it skips the picker and links at once. */
async function jiraCallback(world, session) {
  globalThis.fetch = async (url) => {
    if (String(url).includes('accessible-resources')) return { ok: true, status: 200, json: async () => [{ id: SITE.cloudId, url: SITE.url, name: SITE.name }] };
    if (String(url).includes('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'jira-access', refresh_token: 'ROTATING', expires_in: 3600 }) };
    throw new Error(`unstubbed fetch: ${url}`);
  };
  try {
    const res = makeRes();
    await getHandler(jiraRouter(world), 'get', '/auth/jira/oauth/callback')({ query: { code: 'c', state: 'real' }, session }, res);
    return res;
  } finally { globalThis.fetch = realFetch; }
}

/**
 * One row per way a session with no account reaches `establishAccount` once the gate has let it through: a callback
 * with a valid OAuth state, or a pick with a pending pick (which only such a callback leaves). `label` is the identity
 * the email-first page names.
 */
const SEAM_SITES = [
  {
    site: 'routes/auth.js: Linear callback, new login (signed out, valid state)', label: 'Linear',
    session: () => makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'linear' } }),
    run: linearCallback,
  },
  {
    site: 'routes/auth.js: Linear callback, add-source on a session with no account', label: 'Linear',
    session: () => makeSession({ oauthState: 'real', oauthIntent: { mode: 'add-source', provider: 'linear', workspaceUrlKey: 'legacy' }, workspaces: [structuredClone(LEGACY)], activeWorkspaceId: LEGACY.id }),
    run: linearCallback,
  },
  {
    site: 'routes/jira-auth.js: Jira OAuth callback, one site, new login (signed out, valid state)', label: 'Jira',
    session: () => makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'jira' }, workspaces: [] }),
    run: jiraCallback,
  },
  {
    site: 'routes/jira-auth.js: Jira pick, new container', label: 'Jira',
    session: () => makeSession({ workspaces: [], jiraPending: jiraPending() }),
    run: jiraPick,
  },
  {
    site: 'routes/jira-auth.js: Jira pick, live container with no account', label: 'Jira',
    session: () => makeSession({ jiraPending: jiraPending(), workspaces: [{ id: JIRA_W, name: 'Acme', urlKey: JIRA_KEY, provider: 'jira', bindings: [] }] }),
    run: jiraPick,
  },
  {
    site: 'routes/jira-auth.js: Jira pick, add-source on a session with no account', label: 'Jira',
    session: () => makeSession({ workspaces: [structuredClone(LEGACY)], activeWorkspaceId: LEGACY.id, jiraPending: jiraPending({ mode: 'add-source', workspaceUrlKey: 'legacy' }) }),
    run: jiraPick,
  },
  {
    site: 'lib/github-install-flow.js: GitHub pick, new container', label: 'GitHub',
    session: () => makeSession({ githubHumanId: 'human-42', githubPending: pending(), workspaces: [] }),
    run: (world, session) => githubLink(world, session, 'github'),
  },
  {
    site: 'lib/github-install-flow.js: GitHub Projects pick, new container', label: 'GitHub',
    session: () => makeSession({ githubHumanId: 'human-42', githubProjectsPending: pending(), workspaces: [] }),
    run: (world, session) => githubLink(world, session, 'github-projects'),
  },
  {
    site: 'lib/github-install-flow.js: GitHub pick, live account container with no account', label: 'GitHub',
    session: () => makeSession({ githubHumanId: 'human-42', githubPending: pending(), workspaces: [{ id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github', bindings: [] }] }),
    run: (world, session) => githubLink(world, session, 'github'),
  },
  {
    site: 'lib/github-install-flow.js: GitHub pick, add-source on a session with no account', label: 'GitHub',
    session: () => makeSession({ githubHumanId: 'human-42', githubPending: pending({ mode: 'add-source', workspaceUrlKey: 'legacy' }), workspaces: [structuredClone(LEGACY)], activeWorkspaceId: LEGACY.id }),
    run: (world, session) => githubLink(world, session, 'github'),
  },
  {
    site: 'routes/workspace.js: POST /workspace/new on a session with workspaces and no account', label: 'local',
    session: () => makeSession({ workspaces: [structuredClone(LEGACY)], activeWorkspaceId: LEGACY.id }),
    run: async (world, session) => {
      const router = createWorkspaceRoutes({
        creationLimiter: handlerOnlyLimiter,
        accountStore: world.accountStore, accountWorkspaceStore: world.accountWorkspaceStore,
        ownerCredentialStore: world.ownerCredentialStore, connectionStore: world.connectionStore,
        resolveWorkspaceUrlKey: world.resolve, workspaceStore: world.workspaceStore
      });
      const res = makeRes();
      await getHandler(router, 'post', '/workspace/new')({ body: { name: 'My Space' }, session }, res);
      return res;
    },
  },
];

const PENDING_KEYS = ['githubPending', 'githubProjectsPending', 'jiraPending'];

describe('every seam site, signed out with a valid state, mints nothing under the policy (LIN-4702)', () => {
  beforeEach(policyOn);
  afterEach(policyOff);

  for (const row of SEAM_SITES) {
    test(row.site, async () => {
      const world = makeWorld();
      const session = row.session();
      const before = (session.workspaces || []).map(w => w.id);
      const activeBefore = session.activeWorkspaceId;
      const res = await row.run(world, session);
      assert.equal(res.statusCode, 403, `the email-first answer (${String(res.body).slice(0, 300)})`);
      assert.match(String(res.body), /Sign in with email first/);
      assert.match(String(res.body), new RegExp(`add your ${row.label} workspace`));
      assert.match(String(res.body), /href="\/auth\/email"/);
      assert.doesNotMatch(String(res.body), /Account Conflict|merge/i, 'never the conflict or merge page');
      assert.deepEqual(await written(world), NOTHING, 'no account, edge, registry row or connection');
      assert.ok(!session.accountId, 'the session is not signed in to an account');
      assert.deepEqual((session.workspaces || []).map(w => w.id), before, 'the arriving workspace left the session');
      assert.equal(session.activeWorkspaceId, activeBefore);
      for (const key of PENDING_KEYS) assert.equal(session[key], undefined, `${key} was dropped with its token`);
    });
  }

  test('a session with an account still adds a Linear workspace under the policy (add-source untouched)', async () => {
    const world = makeWorld();
    const account = await world.accountStore.createAccount();
    await world.accountStore.linkIdentity(account._id, 'email', 'a@example.com', {});
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'add-source', provider: 'linear', workspaceUrlKey: 'legacy' }, accountId: account._id, workspaces: [structuredClone(LEGACY)], activeWorkspaceId: LEGACY.id });
    const res = await linearCallback(world, session);
    assert.match(String(res.redirectedTo), /provider_ok=linear/);
    assert.equal(session.accountId, account._id);
    assert.ok(session.workspaces.some(w => w.urlKey === 'acme'), 'the Linear workspace was added to the account');
    assert.equal((await written(world)).accounts, 1, 'no second account');
  });
});

describe('with the policy unset, signed-out provider sign-in is as today', () => {
  test('the signed-out Linear callback mints one account and signs the session in', async () => {
    policyOff();
    const world = makeWorld();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'linear' } });
    const res = await linearCallback(world, session);
    assert.notEqual(res.statusCode, 403);
    assert.ok(session.accountId, 'signed in');
    assert.equal((await written(world)).accounts, 1);
  });

  test('POST /workspace/new signed out mints a local account, as today', async () => {
    policyOff();
    const world = makeWorld();
    const session = makeSession({ workspaces: [] });
    const router = createWorkspaceRoutes({
      creationLimiter: handlerOnlyLimiter,
      accountStore: world.accountStore, accountWorkspaceStore: world.accountWorkspaceStore,
      ownerCredentialStore: world.ownerCredentialStore, connectionStore: world.connectionStore,
      resolveWorkspaceUrlKey: world.resolve, workspaceStore: world.workspaceStore
    });
    const res = makeRes();
    await getHandler(router, 'post', '/workspace/new')({ body: { name: 'My Space' }, session }, res);
    assert.match(String(res.redirectedTo), /^\/workspace\//);
    assert.equal((await written(world)).accounts, 1);
  });
});
