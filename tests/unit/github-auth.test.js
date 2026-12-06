// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for the GitHub OAuth consumer of the LIN-562 binding seam (LIN-541).
 *
 * Two surfaces:
 *   - the GitHub provider's credential-ACQUISITION primitives (beginAuth /
 *     completeAuth / fetchViewer / listRepos), mirroring the Linear provider;
 *   - the routes/github-auth.js router that drives them and writes the binding
 *     via linkProvider — begin (503 + redirect), callback (state guard + repo
 *     picker), and link (new-container find-or-create + add-source).
 *
 * Run with: node --test tests/unit/github-auth.test.js
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { GitHubProvider } from '../../lib/providers/github/index.js';
import { AuthExchangeError } from '../../lib/providers/interface.js';
import { createGitHubAuthRoutes } from '../../routes/github-auth.js';
import { createFakeGitHubClient } from '../../lib/providers/github/fake-client.js';
import { githubErrorDiagnostic } from '../../lib/errors.js';
import { getMissingGitHubConfig, getGitHubConfigProblems, isGitHubConfigured } from '../../lib/providers/github/app-auth.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { AccountMergeLogStore } from '../../lib/account-merge-log.js';
import { createAccountMergeRoutes } from '../../routes/account-merge.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { getWorkspaceCallScope, resolveIssueBinding } from '../../lib/workspace.js';
import { withResolver } from './lin-3382-resolver-harness.js';
import { openedConnectionRows } from './helpers/stored-credentials.js';
import { stampSeededOAuthState } from './helpers/oauth-state-seed.js';

// Ephemeral RSA keypair so completeInstallation's App-JWT signing (mintAppJwt)
// runs for real against a valid PEM — generated, never on disk.
const { privateKey: RSA_PRIVATE_KEY } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const RSA_PEM = RSA_PRIVATE_KEY.export({ type: 'pkcs1', format: 'pem' });

// LIN-3125 L3: the begin handler stamps `at` (recency) on the session intent;
// these exact-shape assertions compare the meaningful fields without it.
const intentShape = ({ at, ...rest }) => rest;

// ---------------------------------------------------------------------------
// Provider acquisition primitives
// ---------------------------------------------------------------------------

describe('GitHubProvider auth primitives', () => {
  const ENV = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_REDIRECT_URI', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
    process.env.GITHUB_CLIENT_ID = 'cid';
    process.env.GITHUB_CLIENT_SECRET = 'secret';
    process.env.GITHUB_REDIRECT_URI = 'http://localhost:3000/auth/github/callback';
    // GitHub App config (LIN-708). beginAuth ITSELF no longer reads getAppConfig()
    // (LIN-735 turned it into a pure OAuth-authorize-URL builder off CLIENT_ID
    // alone), so this fixture is belt-and-braces for the beginAuth tests below,
    // not load-bearing for them. It IS load-bearing for beginInstall() (LIN-2081
    // review finding 5) and completeInstallation() further down this suite — both
    // call getAppConfig() for `slug`, which validates the FULL PEM shape
    // unconditionally, so the key must be real and PEM-shaped, never a placeholder.
    process.env.GITHUB_APP_ID = '12345';
    process.env.GITHUB_APP_PRIVATE_KEY = RSA_PEM;
    process.env.GITHUB_APP_SLUG = 'my-app';
  });
  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('beginAuth builds the user-to-server OAuth authorize URL with opaque state (LIN-735)', () => {
    const url = new GitHubProvider().beginAuth({ state: 'nonce-123' });
    // Authorize URL now, NOT installations/new — the authorize round-trip always
    // returns a `code` even for an already-installed App (the LIN-728 dead-end fix).
    assert.ok(url.startsWith('https://github.com/login/oauth/authorize?'),
      `expected OAuth authorize URL, got ${url}`);
    const params = new URL(url).searchParams;
    // state passes through unchanged as an opaque nonce.
    assert.equal(params.get('state'), 'nonce-123');
    // The App identifies itself by its OAuth client_id, and the redirect_uri is the
    // Issues callback.
    assert.equal(params.get('client_id'), 'cid');
    assert.equal(params.get('redirect_uri'), 'http://localhost:3000/auth/github/callback');
    // `scope` is still dropped entirely — App permissions declare access, so keeping
    // `repo` would resurrect the over-grant the App migration fixes (security M1, LIN-683).
    assert.equal(params.get('scope'), null);
    assert.doesNotMatch(url, /scope=/);
  });

  test('beginAuth throws when GITHUB_CLIENT_ID is unset (LIN-735)', () => {
    delete process.env.GITHUB_CLIENT_ID;
    assert.throws(() => new GitHubProvider().beginAuth({ state: 'nonce-123' }), /GITHUB_CLIENT_ID/);
  });

  test('beginInstall builds the App installation URL; throws without GITHUB_APP_SLUG (LIN-735)', () => {
    const url = new GitHubProvider().beginInstall({ state: 'nonce-123' });
    // The fresh-install / no-installation fallback still targets installations/new.
    assert.ok(url.startsWith('https://github.com/apps/my-app/installations/new?'),
      `expected App install URL, got ${url}`);
    assert.equal(new URL(url).searchParams.get('state'), 'nonce-123');
    delete process.env.GITHUB_APP_SLUG;
    assert.throws(() => new GitHubProvider().beginInstall({ state: 'n' }), /GITHUB_APP_SLUG/);
  });

  test('completeAuth returns a normalized token bag on success', async () => {
    const realFetch = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'gho_abc', token_type: 'bearer' }) });
    try {
      const bag = await new GitHubProvider().completeAuth('code-1');
      assert.deepEqual(bag, { access_token: 'gho_abc' });
    } finally {
      global.fetch = realFetch;
    }
  });

  test('completeAuth throws AuthExchangeError on an error payload (HTTP 200 + {error})', async () => {
    const realFetch = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ error: 'bad_verification_code' }) });
    try {
      await assert.rejects(
        () => new GitHubProvider().completeAuth('bad'),
        (err) => err instanceof AuthExchangeError && err.provider === 'github'
      );
    } finally {
      global.fetch = realFetch;
    }
  });

  test('fetchViewer + listRepos map the GitHub shape through a per-token client', async () => {
    const provider = new GitHubProvider();
    const fake = createFakeGitHubClient({
      _user: { id: 42, login: 'octocat', name: 'The Octocat' },
      _repos: [
        { full_name: 'octocat/hello-world', private: false },
        { full_name: 'octocat/secret', private: true },
      ],
    });
    provider._clientForToken = () => fake; // inject the fake instead of a real HTTP client

    const viewer = await provider.fetchViewer('gho_abc');
    assert.deepEqual(viewer, { id: '42', login: 'octocat', name: 'The Octocat' });

    const repos = await provider.listRepos('gho_abc');
    assert.deepEqual(repos, [
      { slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false },
      { slug: 'octocat/secret', name: 'octocat/secret', private: true },
    ]);
  });

  test('listReboundableRepos flattens the user installations + their repos with installationId (LIN-728)', async () => {
    const provider = new GitHubProvider();
    const fake = createFakeGitHubClient({
      _installations: [
        { id: 77, account: { login: 'octocat' }, repositories: [
          { full_name: 'octocat/hello-world', private: false },
          { full_name: 'octocat/secret', private: true },
        ] },
        { id: 88, account: { login: 'acme' }, repositories: [
          { full_name: 'acme/widgets', private: false },
        ] },
      ],
    });
    provider._clientForToken = () => fake; // inject the fake instead of a real HTTP client

    const repos = await provider.listReboundableRepos('gho_user');
    // Flattened across BOTH installations, each repo tagged with its installationId
    // so the link step can mint the right installation token server-side.
    assert.deepEqual(repos, [
      { slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false, installationId: '77' },
      { slug: 'octocat/secret', name: 'octocat/secret', private: true, installationId: '77' },
      { slug: 'acme/widgets', name: 'acme/widgets', private: false, installationId: '88' },
    ]);
  });

  // LIN-2820 review: the mutation check found `.map()` dropping the client's
  // `.truncated` own property, and the cross-installation aggregate losing a
  // per-installation truncation, were BOTH unpinned by any test — index.js
  // re-attaches `.truncated` explicitly in each method for exactly this reason
  // (see the comments at listRepos/listReboundableRepos), but nothing proved it.
  test('listRepos re-attaches .truncated across the .map() (LIN-2820)', async () => {
    const provider = new GitHubProvider();
    const cappedRepos = [
      { full_name: 'octocat/hello-world', private: false },
    ];
    cappedRepos.truncated = true;
    provider._clientForToken = () => ({ listRepos: async () => cappedRepos });

    const repos = await provider.listRepos('gho_abc');
    assert.equal(repos.truncated, true, '.map() must not silently drop the client-side truncation flag');
  });

  test('listRepos stays a plain array (no .truncated) when the client read was complete', async () => {
    const provider = new GitHubProvider();
    provider._clientForToken = () => ({
      listRepos: async () => ([{ full_name: 'octocat/hello-world', private: false }]),
    });

    const repos = await provider.listRepos('gho_abc');
    assert.ok(!repos.truncated, 'a complete read must not be flagged truncated');
  });

  test('listReboundableRepos marks the aggregate .truncated when ONE of several installations truncates (LIN-2820)', async () => {
    const provider = new GitHubProvider();
    const completeRepos = [{ full_name: 'octocat/hello-world', private: false }];
    const cappedRepos = [{ full_name: 'acme/widgets', private: false }];
    cappedRepos.truncated = true;
    provider._clientForToken = () => ({
      listUserInstallations: async () => ([
        { id: 77, account: { login: 'octocat' } },
        { id: 88, account: { login: 'acme' } },
      ]),
      listUserInstallationRepos: async (installationId) =>
        installationId === 88 ? cappedRepos : completeRepos,
    });

    const repos = await provider.listReboundableRepos('gho_user');
    assert.equal(repos.truncated, true, 'one truncated installation must truncate the whole flattened aggregate');
  });

  test('completeInstallation mints an installation token and resolves account identity (LIN-709)', async () => {
    process.env.GITHUB_APP_PRIVATE_KEY = RSA_PEM; // real key so mintAppJwt signs
    const realFetch = global.fetch;
    // Route by URL: the access_tokens POST vs the installation GET.
    global.fetch = async (url, init) => {
      if (String(url).endsWith('/access_tokens')) {
        assert.equal(init.method, 'POST');
        return { ok: true, status: 201, text: async () => JSON.stringify({ token: 'ghs_inst', expires_at: '2026-06-25T20:00:00Z' }) };
      }
      // GET /app/installations/42 → identity comes from the installation account.
      assert.match(String(url), /\/app\/installations\/42$/);
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 42, account: { id: 7, login: 'octocat' } }) };
    };
    try {
      const creds = await new GitHubProvider().completeInstallation('42');
      assert.deepEqual(creds, {
        token: 'ghs_inst',
        login: 'octocat',
        userId: '7',
        installationId: '42',
        tokenExpiresAt: '2026-06-25T20:00:00Z',
      });
    } finally {
      global.fetch = realFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// Shared config predicate (LIN-761) — the SINGLE definition of "GitHub configured"
// consumed by the route guards, the settings add affordance, and the landing hero,
// so those three consumers can never drift (root cause C).
// ---------------------------------------------------------------------------

describe('getMissingGitHubConfig / getGitHubConfigProblems / isGitHubConfigured (LIN-761; PEM-shape-aware since LIN-2081 finding 4)', () => {
  const ALL = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'];
  // GITHUB_REDIRECT_URI is optional — it must NOT gate configuration.
  const SAVE = [...ALL, 'GITHUB_REDIRECT_URI'];
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(SAVE.map(k => [k, process.env[k]]));
    for (const k of ALL) process.env[k] = 'set';
    // GITHUB_APP_PRIVATE_KEY is the one var isGitHubConfigured() now shape-checks
    // (LIN-2081 finding 4), so — unlike its bare-presence siblings above — it
    // needs a real PEM, not the 'set' placeholder, or the "reports configured"
    // case below would report false for the wrong reason.
    process.env.GITHUB_APP_PRIVATE_KEY = RSA_PEM;
    delete process.env.GITHUB_REDIRECT_URI;
  });
  afterEach(() => {
    for (const k of SAVE) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test('reports configured when the FULL env set is present (REDIRECT_URI not required)', () => {
    assert.deepEqual(getMissingGitHubConfig(), []);
    assert.equal(isGitHubConfigured(), true);
  });

  test('a partial config (App vars set, GITHUB_CLIENT_ID + SECRET absent) is NOT configured — the exact prod hang class', () => {
    delete process.env.GITHUB_CLIENT_ID;
    delete process.env.GITHUB_CLIENT_SECRET;
    assert.deepEqual(getMissingGitHubConfig(), ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET']);
    assert.equal(isGitHubConfigured(), false);
  });

  test('a missing App var alone is also NOT configured', () => {
    delete process.env.GITHUB_APP_SLUG;
    assert.deepEqual(getMissingGitHubConfig(), ['GITHUB_APP_SLUG']);
    assert.equal(isGitHubConfigured(), false);
  });

  // -------------------------------------------------------------------------
  // LIN-2081 review finding 4 — a PRESENT-but-malformed GITHUB_APP_PRIVATE_KEY
  // must not report "configured": getAppConfig() rejects it unconditionally
  // (including on paths, like the install-URL build, that never sign with
  // it), so promising the flow can complete is the exact LIN-761 root-cause-C
  // drift this predicate exists to prevent.
  // -------------------------------------------------------------------------

  test('a shape-invalid GITHUB_APP_PRIVATE_KEY is NOT configured, even though nothing is literally unset', () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'not-a-pem';
    // getMissingGitHubConfig() keeps its narrower "what's unset" contract — the
    // var IS set, so it reports nothing missing. isGitHubConfigured() is the
    // wider predicate that must still catch this.
    assert.deepEqual(getMissingGitHubConfig(), []);
    assert.equal(isGitHubConfigured(), false);
  });

  test('getGitHubConfigProblems() names the shape defect distinctly from a missing var', () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'not-a-pem';
    assert.deepEqual(getGitHubConfigProblems(), ['GITHUB_APP_PRIVATE_KEY is set but is not a valid PEM key']);
  });

  test('a missing var takes precedence over a shape check that would be meaningless without it', () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'not-a-pem';
    delete process.env.GITHUB_APP_SLUG;
    assert.deepEqual(getGitHubConfigProblems(), ['GITHUB_APP_SLUG']);
  });
});

// ---------------------------------------------------------------------------
// Route harness
// ---------------------------------------------------------------------------

// A fake GitHub provider with deterministic auth primitives — the routes are
// what's under test, not the network.
function fakeProvider() {
  return {
    name: 'github',
    // Mirrors the real provider's `ui.displayName` so the LIN-3334 refusal copy
    // ("already has a GitHub Issues source …") is asserted as production renders it.
    ui: { displayName: 'GitHub Issues' },
    // beginAuth is the authorize URL (LIN-735); beginInstall is the no-installation
    // fallback the callback redirects to.
    beginAuth: ({ state }) => `https://github.com/login/oauth/authorize?client_id=cid&state=${state}`,
    beginInstall: ({ state }) => `https://github.com/apps/my-app/installations/new?state=${state}`,
    // The App-flow acquisition seam (LIN-709): mint installation token + resolve
    // the installation account identity. The route drives this; the network lives
    // behind it (covered by the provider-primitive tests above).
    completeInstallation: async (installationId) => {
      if (installationId === 'bad') throw new Error('GitHub App auth: installation-token request failed');
      return { token: 'ghs_inst', login: 'octocat', userId: '42', installationId: String(installationId), tokenExpiresAt: '2026-06-25T20:00:00Z' };
    },
    listRepos: async () => ([{ slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false }]),
    // Already-installed re-bind seam (LIN-728): the callback exchanges the OAuth
    // `code` for a DISCOVERY-only user token, then enumerates the user's repos.
    completeAuth: async (code) => {
      if (code === 'bad') throw new AuthExchangeError('bad_verification_code', 'github');
      return { access_token: 'gho_user' };
    },
    listReboundableRepos: async () => ([
      { slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false, installationId: '77' },
    ]),
    // LIN-1329: the human GitHub identity, resolved from the discovery user
    // token — distinct from the installation account (`userId` above).
    // LIN-3404: the signed-in user's own installations (fresh-install membership check).
    listUserInstallations: async () => ([{ id: '99', account: { login: 'octocat' } }, { id: 'bad', account: { login: 'octocat' } }]),
    fetchViewer: async () => ({ id: 'human-42', login: 'octocat', name: 'The Octocat' }),
  };
}

function getHandler(router, method, path) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    redirectedTo: null,
    status(code) { this.statusCode = code; return this; },
    send(html) { this.body = html; return this; },
    redirect(url) { this.redirectedTo = url; return this; },
  };
}

function makeSession(initial = {}) {
  return stampSeededOAuthState(makeSessionUnstamped(initial), initial);
}

function makeSessionUnstamped(initial = {}) {
  const session = {
    ...initial,
    save(cb) { if (cb) cb(); },
    regenerate(cb) {
      // Mirror express-session: wipe data fields, keep the methods.
      for (const k of Object.keys(this)) {
        if (typeof this[k] !== 'function') delete this[k];
      }
      cb();
    },
  };
  return session;
}

// The route guards gate on the COMPLETE GitHub config the flow consumes end-to-end
// (LIN-761): the GITHUB_APP_* install/mint vars AND the OAuth client_id/secret the
// authorize begin + code exchange need. A partial config no longer sails past to a
// hanging beginAuth — it returns a clean 503 up front.
const ENV = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'];

describe('GitHub auth routes', () => {
  let saved;
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
    process.env.GITHUB_CLIENT_ID = 'cid';
    process.env.GITHUB_CLIENT_SECRET = 'secret';
    process.env.GITHUB_APP_ID = '12345';
    process.env.GITHUB_APP_PRIVATE_KEY = RSA_PEM; // real PEM shape (LIN-2081) — getAppConfig validates it even on the slug-only install-URL path
    process.env.GITHUB_APP_SLUG = 'my-app';
  });
  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  // LIN-1329: every route the router mounts now threads accountStore/
  // accountWorkspaceStore into `establishAccount` — real MangoDB-backed
  // stores (fresh per test) rather than a hand-rolled fake, same precedent
  // as tests/unit/account-store.test.js.
  let dbClient;
  let dbDir;
  let acctCounter = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'github-auth-route-'));
    dbClient = new MangoClient(dbDir);
    await dbClient.connect();
  });
  after(async () => {
    if (dbClient?.close) await dbClient.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  function freshAccountStores() {
    const db = dbClient.db(`acct_${acctCounter++}`);
    return {
      accountStore: new AccountStore({ collection: db.collection('accounts') }),
      accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
      connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
    };
  }

  // LIN-3124 PR3 checkpoint E: a NEW GitHub binding is connection-backed — the
  // LIN-711 shape (installationId + real ms expiry) lives on the Connection row,
  // one per installation, with the workspace as a referent; the binding itself
  // carries only `{provider, scope, connectionId}`.
  async function assertConnectionBackedLin711(connectionStore, session, binding, { urlKey, provider = 'github', scope, installationId, token, tokenExpiresAt }) {
    const connectionId = `${session.accountId}::${provider}::${installationId}`;
    assert.deepEqual(binding, { provider, scope, connectionId });
    const row = await connectionStore.readConnectionById(connectionId);
    assert.deepEqual(row.credentials, { installationId, token, tokenExpiresAt });
    assert.deepEqual(row.referents, [{ urlKey, provider, scope }]);
    assert.equal(row.origin, 'connection');
  }

  // D11: CONNECTION_BACKED_WRITES=off governs creation — the pre-cutover legacy
  // shape, byte-identical.
  async function withWritesOff(fn) {
    const prev = process.env.CONNECTION_BACKED_WRITES;
    process.env.CONNECTION_BACKED_WRITES = 'off';
    try { return await fn(); } finally {
      if (prev === undefined) delete process.env.CONNECTION_BACKED_WRITES;
      else process.env.CONNECTION_BACKED_WRITES = prev;
    }
  }

  // LIN-3424: the GitHub start used to sweep sessions behind an OPTIONAL guard
  // (`sessionStore?.cleanup`), so a leftover call passes every test that omits
  // the store. Hand it a recording store and require zero calls.
  test('POST /auth/github never sweeps sessions (LIN-3424)', async () => {
    const sessionStore = { calls: [], cleanup: async () => { sessionStore.calls.push('cleanup'); } };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), sessionStore, ...freshAccountStores() });
    const res = makeRes();
    await getHandler(router, 'post', '/auth/github')({ query: {}, session: makeSession() }, res);
    assert.ok(res.redirectedTo, 'the start route got past the config gate and redirected');
    assert.deepStrictEqual(sessionStore.calls, []);
  });

  test('POST /auth/github 503s when GitHub App env is not configured', async () => {
    delete process.env.GITHUB_APP_ID;
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    await handler({ query: {}, session: makeSession() }, res);
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /GitHub sign-in is not set up/);
    assert.doesNotMatch(res.body, /GITHUB_[A-Z_]+/, 'no env-var name on the page (LIN-3980)');
  });

  // LIN-2081 review finding 4 — the front gate now uses the WIDER predicate
  // (getGitHubConfigProblems), so a shape-invalid-but-present key 503s here at
  // the very first gate, never letting the request start down a flow that
  // cannot complete.
  test('POST /auth/github 503s when GITHUB_APP_PRIVATE_KEY is set but not a valid PEM (LIN-2081 finding 4)', async () => {
    process.env.GITHUB_APP_PRIVATE_KEY = 'not-a-pem';
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    await handler({ query: {}, session: makeSession() }, res);
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /GitHub sign-in is not set up/);
    assert.doesNotMatch(res.body, /GITHUB_[A-Z_]+/, 'no env-var name on the page (LIN-3980)');
    assert.doesNotMatch(res.body, /GITHUB_APP_PRIVATE_KEY/, 'the PEM fact goes to the server log (LIN-3980)');
  });

  // LIN-761 — partial config (App vars present, OAuth CLIENT_ID absent) used to
  // sail past the App-only guard and throw in beginAuth INSIDE session.save,
  // hanging until the platform H12 killed the request at 30s. The complete gate
  // (getMissingGitHubConfig over the full set) now returns a clean 503 up front.
  test('POST /auth/github 503s (never hangs) on a partial config: App vars set, GITHUB_CLIENT_ID absent (LIN-761)', async () => {
    delete process.env.GITHUB_CLIENT_ID;
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    const session = makeSession();
    await handler({ query: {}, session }, res);
    // Clean up-front 503 with the missing var named — NOT a redirect, NOT a hang.
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /GitHub sign-in is not set up/);
    assert.doesNotMatch(res.body, /GITHUB_[A-Z_]+/, 'no env-var name on the page (LIN-3980)');
    assert.doesNotMatch(res.body, /GITHUB_CLIENT_ID/, 'the unset name goes to the server log (LIN-3980)');
    assert.equal(res.redirectedTo, null);
    // The gate short-circuits before any session mutation.
    assert.equal(session.oauthState, undefined);
  });

  // LIN-761 root cause A — defense-in-depth: even with a complete config, a throw
  // from beginAuth must be caught BEFORE session.save, never escape the async
  // callback. A provider whose beginAuth throws yields a clean 503, not a hang.
  test('POST /auth/github is throw-safe out of session.save when beginAuth throws (LIN-761)', async () => {
    let saveCalled = false;
    const throwingProvider = {
      ...fakeProvider(),
      beginAuth: () => { throw new Error('boom from beginAuth'); },
    };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: throwingProvider, ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    const session = makeSession();
    const origSave = session.save;
    session.save = function (cb) { saveCalled = true; return origSave.call(this, cb); };
    await handler({ query: {}, session }, res);
    // A response is always written (503), and the redirect never fires.
    assert.equal(res.statusCode, 503);
    assert.equal(res.redirectedTo, null);
    // The throw was handled before persistence — session.save was never reached.
    assert.equal(saveCalled, false);
  });

  test('POST /auth/github mints state, stores intent server-side, and redirects', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    const session = makeSession();
    await handler({ query: { mode: 'add-source' }, session }, res);
    assert.ok(session.oauthState, 'state nonce stored in session');
    assert.deepEqual(intentShape(session.oauthIntent), { mode: 'add-source', provider: 'github' });
    assert.ok(Number.isFinite(session.oauthIntent.at), 'begin stamps a finite recency `at`');
    assert.ok(res.redirectedTo.includes(`state=${session.oauthState}`));
    // state is opaque — mode is NOT encoded into it (LIN-562)
    assert.ok(!res.redirectedTo.includes('add-source'));
  });

  test('GET callback rejects a mismatched state (CSRF guard)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { installation_id: '42', state: 'attacker' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Session Expired/);
  });

  test('GET callback 400s when installation_id is missing (setup_action=request)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { setup_action: 'request', state: 'real' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Installation Incomplete/);
    assert.match(res.body, /admin to approve/);
  });

  test('POST /auth/github (add-source) carries a validated viewed-workspace urlKey in the intent', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    const session = makeSession();
    await handler({ query: { mode: 'add-source', workspace: 'acme' }, session }, res);
    assert.deepEqual(intentShape(session.oauthIntent), { mode: 'add-source', provider: 'github', workspaceUrlKey: 'acme' });
    // urlKey rides in the session intent, never in the opaque OAuth state.
    assert.ok(!res.redirectedTo.includes('acme'));
  });

  test('POST /auth/github (add-source) ignores a malformed workspace query param', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    const session = makeSession();
    await handler({ query: { mode: 'add-source', workspace: 'not a valid key!' }, session }, res);
    assert.deepEqual(intentShape(session.oauthIntent), { mode: 'add-source', provider: 'github' });
  });

  test('GET callback mints from installation_id and renders the repo picker, holding the token in session', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    await handler({ query: { installation_id: '99', setup_action: 'install', code: 'oauth-code', state: 'real' }, session }, res);
    // Installation token + installation-account identity held in pending; installationId
    // (re-mint key) and the raw expires_at both carried for the binding-shape surface (LIN-711).
    assert.deepEqual(session.githubPending, { token: 'ghs_inst', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' });
    assert.match(res.body, /octocat\/hello-world/);
    assert.match(res.body, /github-repo-form/);
  });

  // LIN-2820: the fresh-install path's rows (provider.listRepos) carry no
  // installationId of their own — the id only reaches the renderer if the
  // route wires it through from `pending.installationId` (already in scope
  // from the query's `installation_id`). Closes the gap the LIN-2820 research
  // flagged: this path was otherwise unproven end-to-end.
  test('GET callback (install path) threads installationId into the rendered picker (LIN-2820)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    await handler({ query: { installation_id: '99', setup_action: 'install', code: 'oauth-code', state: 'real' }, session }, res);
    assert.match(res.body, /https:\/\/github\.com\/settings\/installations\/99/);
  });

  // LIN-2820 review F2/gap 4: truncation must survive client -> provider ->
  // route -> renderer end to end. A truncated provider read was previously
  // unreachable in the rendered body on every production (default-cap) call
  // (F2) and, separately, nothing proved the route's `truncated: choices.truncated`
  // wiring (lib/github-install-flow.js) actually reaches the picker's note.
  test('GET callback (install path) surfaces the truncation note when the provider read was capped (LIN-2820)', async () => {
    const truncatedRepos = [{ slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false }];
    truncatedRepos.truncated = true;
    const provider = { ...fakeProvider(), listRepos: async () => truncatedRepos };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    await handler({ query: { installation_id: '99', setup_action: 'install', code: 'oauth-code', state: 'real' }, session }, res);
    assert.match(res.body, /repo-picker-truncated-note/);
  });

  // LIN-3404: the fresh-install branch must not mint from a bare `installation_id`
  // (GitHub's setup-URL id is not proof of ownership). It mints only for an id on
  // the signed-in user's own /user/installations list.
  describe('GET callback fresh-install membership check (LIN-3404)', () => {
    function mintSpy(overrides = {}) {
      const calls = [];
      const base = fakeProvider();
      const provider = {
        ...base,
        completeInstallation: async (id) => { calls.push(id); return base.completeInstallation(id); },
        ...overrides,
      };
      return { provider, calls };
    }
    async function callback(provider, query, sessionInit = {}) {
      const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
      const handler = getHandler(router, 'get', '/auth/github/callback');
      const res = makeRes();
      const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' }, ...sessionInit });
      await handler({ query: { state: 'real', ...query }, session }, res);
      return { res, session };
    }

    test('WITNESS: an installation_id not on the user\'s list is refused with a 400 and never minted', async () => {
      const { provider, calls } = mintSpy();
      const { res, session } = await callback(provider, { installation_id: '555', setup_action: 'install', code: 'oauth-code' });
      assert.equal(res.statusCode, 400);
      assert.match(res.body, /cannot access that installation/);
      assert.deepEqual(calls, [], 'completeInstallation must never be called');
      assert.equal(session.githubPending, undefined);
      assert.equal(session.githubHumanId, undefined, 'a refused callback does not stash an identity');
    });

    test('arm 1: code + a listed installation_id mints, renders the picker and stashes the viewer id', async () => {
      const { provider, calls } = mintSpy();
      const { res, session } = await callback(provider, { installation_id: '99', setup_action: 'install', code: 'oauth-code' });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(calls, ['99']);
      assert.equal(session.githubPending.installationId, '99');
      assert.equal(session.githubHumanId, 'human-42');
    });

    test('arm 2: installation_id with no code is a plain 400 page (no redirect, no mint) that restarts the flow', async () => {
      const { provider, calls } = mintSpy();
      const { res } = await callback(provider, { installation_id: '99', setup_action: 'install' });
      assert.equal(res.statusCode, 400);
      assert.equal(res.redirectedTo, null);
      assert.deepEqual(calls, []);
      assert.match(res.body, /Authentication Required/);
      assert.ok(res.body.includes('action="/auth/github"'));
    });

    test('an array-valued installation_id or code never matches or mints', async () => {
      const { provider, calls } = mintSpy();
      const a = await callback(provider, { installation_id: ['99', '555'], code: 'oauth-code' });
      const b = await callback(provider, { installation_id: '99', code: ['x', 'y'] });
      assert.equal(a.res.statusCode, 400);
      assert.equal(b.res.statusCode, 400);
      assert.deepEqual(calls, []);
    });

    test('a viewer whose id differs from the session githubHumanId is refused, no mint', async () => {
      const { provider, calls } = mintSpy();
      const { res, session } = await callback(provider, { installation_id: '99', code: 'oauth-code' }, { githubHumanId: 'someone-else' });
      assert.equal(res.statusCode, 400);
      assert.match(res.body, /does not match/);
      assert.deepEqual(calls, []);
      assert.equal(session.githubHumanId, 'someone-else');
    });

    test('a matching session githubHumanId does not block the mint', async () => {
      const { provider, calls } = mintSpy();
      const { res } = await callback(provider, { installation_id: '99', code: 'oauth-code' }, { githubHumanId: 'human-42' });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(calls, ['99']);
    });

    test('fails closed when the membership lookup throws', async () => {
      const { provider, calls } = mintSpy({ listUserInstallations: async () => { throw new Error('boom'); } });
      const { res } = await callback(provider, { installation_id: '99', code: 'oauth-code' });
      assert.equal(res.statusCode, 400);
      assert.match(res.body, /Could not verify your access/);
      assert.deepEqual(calls, []);
    });

    // LIN-3626: /user/installations is walked with a bound; a miss on a read that hit
    // the bound still refuses (no mint) but is told apart from a genuine "not yours".
    test('LIN-3626: an id absent from a TRUNCATED list is refused with the distinct copy and log reason, never minted', async () => {
      const truncatedList = Object.assign([{ id: '99', account: { login: 'octocat' } }], { truncated: true });
      const { provider, calls } = mintSpy({ listUserInstallations: async () => truncatedList });
      const logged = [];
      const orig = console.log;
      console.log = (...a) => { logged.push(JSON.stringify(a)); };
      let res;
      try {
        ({ res } = await callback(provider, { installation_id: '555', setup_action: 'install', code: 'oauth-code' }));
      } finally {
        console.log = orig;
      }
      assert.equal(res.statusCode, 400);
      assert.equal(res.redirectedTo, null);
      assert.match(res.body, /more installations than we can check/);
      assert.doesNotMatch(res.body, /cannot access that installation/);
      assert.ok(logged.some((l) => l.includes('installation-not-found-within-bound')));
      assert.deepEqual(calls, []);
    });

    test('LIN-3626: an id present in a truncated list still mints', async () => {
      const truncatedList = Object.assign([{ id: '99', account: { login: 'octocat' } }], { truncated: true });
      const { provider, calls } = mintSpy({ listUserInstallations: async () => truncatedList });
      const { res } = await callback(provider, { installation_id: '99', code: 'oauth-code' });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(calls, ['99']);
    });

    test('LIN-3626: an id absent from a COMPLETE list keeps the original copy', async () => {
      const { provider, calls } = mintSpy();
      const { res } = await callback(provider, { installation_id: '555', code: 'oauth-code' });
      assert.equal(res.statusCode, 400);
      assert.match(res.body, /cannot access that installation/);
      assert.doesNotMatch(res.body, /more installations than we can check/);
      assert.deepEqual(calls, []);
    });

    test('a failed code exchange is refused before any membership lookup or mint', async () => {
      let listed = false;
      const { provider, calls } = mintSpy({ listUserInstallations: async () => { listed = true; return []; } });
      const { res } = await callback(provider, { installation_id: '99', code: 'bad' });
      assert.equal(res.statusCode, 400);
      assert.equal(listed, false);
      assert.deepEqual(calls, []);
    });

    test('rejected callbacks log flags only, never the raw query values', async () => {
      const logged = [];
      const orig = console.log;
      console.log = (...a) => { logged.push(JSON.stringify(a)); };
      try {
        const { provider } = mintSpy();
        await callback(provider, { installation_id: '555', code: 'secret-code-value' });
        await callback(provider, { installation_id: '555' });
      } finally {
        console.log = orig;
      }
      assert.ok(logged.length >= 2);
      for (const line of logged) {
        assert.doesNotMatch(line, /secret-code-value|555/);
      }
    });
  });

  test('GET callback (add-source) carries the viewed-workspace urlKey from intent into pending', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'add-source', provider: 'github', workspaceUrlKey: 'acme' } });
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, res);
    assert.deepEqual(session.githubPending, { token: 'ghs_inst', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z', workspaceUrlKey: 'acme' });
  });

  // LIN-2802 close-out F1: the callback carry from `intent.fresh` to
  // `pending.fresh` (lib/github-install-flow.js:429, the install branch) was
  // the feature's only load-bearing wire with zero test coverage — deleting it
  // left the entire suite green. Mirrors the workspaceUrlKey carry test above,
  // driving the callback directly with a signed-in-fresh intent rather than
  // injecting `fresh` onto a link-handler fixture.
  test('GET callback carries `intent.fresh` into pending as `pending.fresh` (LIN-2802)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', fresh: true } });
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, res);
    assert.strictEqual(session.githubPending.fresh, true);
  });

  test('GET callback surfaces a clean 400 when the installation-token mint fails', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { installation_id: 'bad', code: 'oauth-code', state: 'real' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Authentication Failed/);
    // Reached the mint catch, not the LIN-3404 membership refusal (which also
    // renders "Authentication Failed"): 'bad' is on the fake's list.
    assert.doesNotMatch(res.body, /cannot access that installation/);
    assert.match(res.body, /Could not complete authentication with GitHub/);
  });

  // ---------------------------------------------------------------------------
  // Already-installed re-bind path (LIN-728): no fresh installation_id, an OAuth
  // `code` instead. The callback enumerates the user's installations/repos and
  // reuses the SAME picker + linkProvider seam; the link step mints an
  // installation token (never persisting the discovery user token).
  // ---------------------------------------------------------------------------

  test('GET callback (re-bind) exchanges the code, enumerates repos, and stashes a rebind pending WITHOUT the user token (LIN-728)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    // Already-installed App round-trips a `code`, no installation_id.
    await handler({ query: { code: 'oauth-code', state: 'real' }, session }, res);
    // Same repo picker, rendered from the enumerated repos.
    assert.match(res.body, /octocat\/hello-world/);
    assert.match(res.body, /github-repo-form/);
    // Pending carries ONLY a repo->installationId map (server-side resolution at link).
    assert.deepEqual(session.githubPending, { rebind: true, mode: 'new', repoInstallations: { 'octocat/hello-world': '77' } });
    // The discovery user token is never stored on the session.
    assert.equal(session.githubPending.token, undefined);
    assert.ok(!JSON.stringify(session.githubPending).includes('gho_user'));
  });

  test('GET callback (re-bind) carries the viewed-workspace urlKey from intent into the rebind pending (LIN-541 + LIN-728)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'add-source', provider: 'github', workspaceUrlKey: 'acme' } });
    await handler({ query: { code: 'oauth-code', state: 'real' }, session }, res);
    assert.deepEqual(session.githubPending, { rebind: true, mode: 'add-source', repoInstallations: { 'octocat/hello-world': '77' }, workspaceUrlKey: 'acme' });
  });

  // LIN-2802 close-out F1: the same undischarged callback carry, re-bind
  // branch (lib/github-install-flow.js:370). Mirrors the workspaceUrlKey
  // carry test above for this branch.
  test('GET callback (re-bind) carries `intent.fresh` into the rebind pending as `pending.fresh` (LIN-2802)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', fresh: true } });
    await handler({ query: { code: 'oauth-code', state: 'real' }, session }, res);
    assert.strictEqual(session.githubPending.fresh, true);
  });

  test('GET callback (re-bind) keeps the CSRF state guard (mismatched state rejected before code exchange)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { code: 'oauth-code', state: 'attacker' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Session Expired/);
  });

  test('GET callback (re-bind) surfaces a clean 400 when the code exchange fails', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { code: 'bad', state: 'real' }, session: makeSession({ oauthState: 'real', oauthIntent: { mode: 'new' } }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Authentication Failed/);
  });

  test('GET callback (re-bind) with NO installations falls through to the install URL (LIN-735)', async () => {
    // A first-time connect: the user authorized via OAuth but has never installed
    // the App, so enumeration is empty. Rather than the old dead-end empty picker,
    // send them to installations/new (reusing the CSRF nonce) to install + pick.
    const provider = { ...fakeProvider(), listReboundableRepos: async () => [] };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    await handler({ query: { code: 'oauth-code', state: 'real' }, session }, res);
    assert.equal(res.redirectedTo, 'https://github.com/apps/my-app/installations/new?state=real');
    assert.equal(session.githubPending, undefined, 'no rebind pending stashed when there is nothing to pick');
  });

  test('GET callback (re-bind) responds with a clean 503 instead of hanging when beginInstall throws on a malformed key (LIN-2081 review finding 3)', async () => {
    // Same no-installations branch as the test above, but beginInstall() now
    // throws (as the REAL buildInstallUrl() does when GITHUB_APP_PRIVATE_KEY is
    // shape-invalid, since it calls getAppConfig() unconditionally for `slug`).
    // Before finding 3's fix, this call site was UNGUARDED inside an async
    // Express handler — Express 4 does not route an async throw to error
    // middleware, so the request would hang with NO response at all (the exact
    // LIN-761 root-cause-A failure this file documents beginAuth against
    // elsewhere) rather than surface this clean 503.
    const provider = {
      ...fakeProvider(),
      listReboundableRepos: async () => [],
      beginInstall: () => { throw new Error("GitHub App auth: GITHUB_APP_PRIVATE_KEY ends with stray characters after the END line: '%'") },
    };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    await handler({ query: { code: 'oauth-code', state: 'real' }, session }, res);
    assert.equal(res.statusCode, 503, 'must respond, not hang');
    assert.match(res.body, /GitHub sign-in is not set up/);
    assert.doesNotMatch(res.body, /GITHUB_[A-Z_]+/, 'no env-var name on the page (LIN-3980)');
    assert.doesNotMatch(res.body, /GITHUB_APP_PRIVATE_KEY/, 'the PEM fact goes to the server log (LIN-3980)');
    assert.equal(res.redirectedTo, null, 'must not redirect to a broken install URL');
  });

  test('POST link (re-bind, new) mints the installation token for the chosen repo and writes the LIN-711 binding (LIN-728)', async () => {
    const stores = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { rebind: true, mode: 'new', repoInstallations: { 'octocat/hello-world': '77' } },
      workspaces: [],
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(session.workspaces.length, 1);
    const ws = session.workspaces[0];
    // Identity comes from completeInstallation (installation account), like the install path.
    assert.equal(ws.id, 'github:42');
    const expectedExpiry = Date.parse('2026-06-25T20:00:00Z');
    // The persisted credential is an INSTALLATION token in the LIN-711 shape — for the
    // repo's resolved installation (77), never the discovery user token.
    assert.equal(ws.bindings.length, 1);
    await assertConnectionBackedLin711(stores.connectionStore, session, ws.bindings[0], {
      urlKey: 'gh-42', scope: 'octocat/hello-world', installationId: '77', token: 'ghs_inst', tokenExpiresAt: expectedExpiry,
    });
    assert.ok(!JSON.stringify(session.workspaces).includes('gho_user'), 'discovery user token is never persisted');
    assert.equal(session.githubPending, undefined, 'pending cleared');
    assert.equal(res.redirectedTo, '/workspace/gh-42/');
  });

  test('POST link (re-bind, add-source) mints + binds onto the active workspace without clobbering its primary (LIN-717 + LIN-728)', async () => {
    const stores = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const linearWs = { id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok' };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { rebind: true, mode: 'add-source', repoInstallations: { 'octocat/hello-world': '77' } },
      workspaces: [linearWs],
      activeWorkspaceId: 'org-1',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    const binding = linearWs.bindings.find(b => b.provider === 'github');
    await assertConnectionBackedLin711(stores.connectionStore, session, binding, {
      urlKey: 'acme', scope: 'octocat/hello-world', installationId: '77', token: 'ghs_inst', tokenExpiresAt: Date.parse('2026-06-25T20:00:00Z'),
    });
    assert.equal(linearWs.activeBinding, undefined, 'a non-active add-source sets no D2 marker');
    // A non-active re-add must NOT clobber the active scalar mirror (LIN-717).
    assert.equal(linearWs.provider, 'linear');
    assert.equal(linearWs.accessToken, 'lin_tok');
    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=github');
  });

  test('POST link (re-bind) rejects a repo that is not in the enumerated installation map (LIN-728)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { rebind: true, mode: 'new', repoInstallations: { 'octocat/hello-world': '77' } },
      workspaces: [],
    });
    // A well-formed slug that the user never had enumerated — must not mint anything.
    await handler({ body: { repo: 'octocat/not-enumerated' }, session }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Invalid Repository/);
    assert.equal(session.workspaces.length, 0);
  });

  test('POST link (new) find-or-creates the GitHub account container and writes the binding', async () => {
    const stores = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(session.workspaces.length, 1);
    const ws = session.workspaces[0];
    assert.equal(ws.id, 'github:42');
    assert.equal(ws.urlKey, 'gh-42');
    assert.equal(ws.provider, 'github');
    // GitHub App binding shape (LIN-711): installationId persisted (re-mint key) and
    // a REAL ms expiry from expires_at, not the old never-expires MAX.
    const expectedExpiry = Date.parse('2026-06-25T20:00:00Z');
    assert.equal(ws.bindings.length, 1);
    await assertConnectionBackedLin711(stores.connectionStore, session, ws.bindings[0], {
      urlKey: 'gh-42', scope: 'octocat/hello-world', installationId: '99', token: 'gho_token', tokenExpiresAt: expectedExpiry,
    });
    // The active binding is connection-backed: the D2 marker names it and the
    // scalar mirror (and its expiry stamp) is stripped, never a MAX stamp.
    assert.deepEqual(ws.activeBinding, { provider: 'github', scope: 'octocat/hello-world' });
    assert.equal(ws.tokenExpiresAt, undefined);
    assert.equal(ws.accessToken, undefined);
    assert.equal(session.activeWorkspaceId, 'github:42');
    assert.equal(session.githubPending, undefined, 'pending cleared');
    assert.equal(res.redirectedTo, '/workspace/gh-42/');
  });

  test('POST link (new) with CONNECTION_BACKED_WRITES=off writes the legacy LIN-711 binding, byte-identical (D11)', async () => {
    await withWritesOff(async () => {
      const stores = freshAccountStores();
      const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
      const handler = getHandler(router, 'post', '/auth/github/link');
      const res = makeRes();
      const session = makeSession({
        githubHumanId: 'human-42',
        githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
        workspaces: [],
      });
      await handler({ body: { repo: 'octocat/hello-world' }, session }, res);
      const ws = session.workspaces[0];
      const expectedExpiry = Date.parse('2026-06-25T20:00:00Z');
      assert.deepEqual(ws.bindings, [{ provider: 'github', scope: 'octocat/hello-world', credentials: { installationId: '99', token: 'gho_token', tokenExpiresAt: expectedExpiry } }]);
      assert.equal(ws.tokenExpiresAt, expectedExpiry, 'workspace stamp is the real expiry, not MAX');
      assert.equal(ws.activeBinding, undefined);
      const [row] = await openedConnectionRows(stores.connectionStore.collection, {});
      assert.equal(row.referents, undefined, 'the LIN-3127 dual-write row, never connection-managed');
      assert.equal(res.redirectedTo, '/workspace/gh-42/');
    });
  });

  // LIN-1349: at MAX_WORKSPACES, the upsertWorkspace limit check must run BEFORE
  // establishAccount, so a refused new-container sign-in never gets a durable
  // account↔workspace binding written for it.
  test('POST link (new), at the workspace limit, is rejected 400 and writes NO account↔workspace binding (LIN-1349)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const existingWorkspaces = Array.from({ length: 10 }, (_, i) => ({ id: `ws-${i}`, name: `Workspace ${i}`, urlKey: `ws-${i}` }));
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: existingWorkspaces,
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Workspace Limit Reached/);
    // The crux: establishAccount never ran, so no binding exists for the refused workspace.
    assert.deepEqual(await accountWorkspaceStore.listAccountsForWorkspace('github:42'), []);
    assert.equal(session.accountId, undefined);
  });

  test('POST link (new) REFUSES a second repo on the existing account container with the plain message (LIN-3334 R1)', async () => {
    const stores = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const existing = {
      id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github',
      bindings: [{ provider: 'github', scope: 'octocat/hello-world', credentials: { token: 'gho_token' } }],
    };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [existing],
    });
    await handler({ body: { repo: 'octocat/another-repo' }, session }, res);

    // LIN-3334 (R1): the returning-user login arm refuses with the plain
    // message BEFORE establishAccount / linkProvider — no generic 500.
    assert.equal(res.statusCode, 409);
    assert.match(res.body, /One source per kind/);
    assert.match(res.body, /already has a GitHub Issues source \(octocat\/hello-world\)/);
    assert.match(res.body, /one ticket source of each kind/);
    assert.equal(session.workspaces.length, 1, 'no duplicate workspace created');
    assert.deepEqual(session.workspaces[0].bindings.map(b => b.scope), ['octocat/hello-world'], 'no second source written');
    // No durable account/binding edge was written for the refused add.
    assert.deepEqual(await stores.accountWorkspaceStore.listAccountsForWorkspace('github:42'), []);
  });

  test('POST link (add-source) REFUSES a second repo on the viewed workspace with the plain message (LIN-3334 R1)', async () => {
    const stores = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const viewed = {
      id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok',
      bindings: [
        { provider: 'linear', scope: 'org-1', credentials: { token: 'lin_tok' } },
        { provider: 'github', scope: 'octocat/hello-world', credentials: { token: 'gho_token' } },
      ],
    };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z', workspaceUrlKey: 'acme' },
      workspaces: [viewed],
      activeWorkspaceId: 'org-1',
    });
    await handler({ body: { repo: 'octocat/another-repo' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /already has a GitHub Issues source \(octocat\/hello-world\)/);
    assert.deepEqual(viewed.bindings.map(b => b.scope), ['org-1', 'octocat/hello-world'], 'no second source written');
    assert.deepEqual(await stores.accountWorkspaceStore.listAccountsForWorkspace('org-1'), []);
  });

  // LIN-2300: the existing-container branch (re-adding a repo to an
  // already-connected GitHub container) never regenerates the session — a
  // stale, unresolvable session.accountId here would otherwise 409 every
  // subsequent attempt for as long as the session lives.
  test('POST link (new, existing container) clears a stale, unresolvable session.accountId on an unknown-account 409 (LIN-2300)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const existing = {
      id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github',
      bindings: [{ provider: 'github', scope: 'octocat/hello-world', credentials: { token: 'gho_token' } }],
    };
    const session = makeSession({
      accountId: 'acct-DELETED',
      identityAuthenticatedAt: Date.now(),
      oauthState: 'state-abc',
      oauthIntent: { mode: 'new' },
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [existing],
    });
    // LIN-3334: re-link the SAME scope so the one-source-per-kind refusal does
    // not pre-empt this branch's establishAccount path (the subject here).
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /Account Conflict/);
    assert.equal(session.accountId, undefined, 'stale accountId cleared');
    assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared');
    assert.equal(session.oauthState, 'state-abc', 'OAuth state left alone (LIN-4691: a later request must not drop a newer round trip\'s nonce)');
    assert.ok(session.oauthIntent, 'OAuth intent left alone (LIN-4691)');
    assert.equal(existing.bindings.length, 1, 'no new binding written');
  });

  // LIN-2300 close-out F1: the existing-container branch's `!established.conflict`
  // guard was unwitnessed — removing it made the clear unconditional and no test
  // failed. Mirrors the add-source mergeable-conflict test below, for this branch.
  test('POST link (new, existing container) returns 409 Account Conflict when the GitHub identity already belongs to a DIFFERENT account, and preserves session.accountId (LIN-2300)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-42', {});
    const myAccount = await accountStore.createAccount();

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const existing = {
      id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github',
      bindings: [{ provider: 'github', scope: 'octocat/hello-world', credentials: { token: 'gho_token' } }],
    };
    const session = makeSession({
      accountId: myAccount._id,
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [existing],
    });
    // LIN-3334: re-link the SAME scope, so this exercises the establishAccount
    // conflict arm rather than the one-source-per-kind refusal.
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    // LIN-4704: the join, not the dead end; this session is not freshly proven, so it is the join's re-auth step.
    assert.doesNotMatch(res.body, /Account Conflict/);
    assert.match(res.body, /Sign in again to confirm/);
    assert.equal(session.pendingMerge, undefined, 'no offer while the live account is stale');
    assert.equal(existing.bindings.length, 1, 'no new binding written');
    // LIN-2300: a MERGEABLE conflict must NOT clear session.accountId — it is
    // needed by the merge-confirm flow this 409 leads to (LIN-2304, LIN-4704).
    assert.equal(session.accountId, myAccount._id, 'session.accountId preserved on a mergeable conflict');
  });

  // LIN-4704: the returning account-container arm offers the join to a freshly signed-in live account, and writes
  // nothing first: the offer carries a copy of the container with the binding linked, the live one is untouched.
  test('POST link (new, existing container) offers the join to a FRESH live account and writes nothing before confirm (LIN-4704)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-42', {});
    const myAccount = await accountStore.createAccount();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const existing = { id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github', bindings: [{ provider: 'github', scope: 'octocat/hello-world', credentials: { token: 'gho_token' } }] };
    const before = JSON.stringify(existing);
    const session = makeSession({
      accountId: myAccount._id,
      identityAuthenticatedAt: Date.now(),
      githubHumanId: 'human-42',
      githubPending: { token: 'ghs_inst', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [existing],
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /data-testid="merge-confirm-page"/, 'the join, not the dead end');
    assert.match(res.body, /This GitHub account/);
    const pending = session.pendingMerge;
    assert.equal(pending.canonicalAccountId, myAccount._id);
    assert.equal(pending.mergedAccountId, otherAccount._id);
    assert.equal(pending.provider, 'github');
    assert.equal(pending.mode, 'new');
    assert.equal(pending.returnUrlKey, 'gh-42');
    assert.equal(pending.refreshToken, null, 'GitHub-family carry no refresh token');
    assert.equal(pending.workspace.bindings.find(b => b.provider === 'github' && b.scope === 'octocat/hello-world').credentials.token, 'ghs_inst', 'the offer carries the arriving binding');
    assert.equal(JSON.stringify(existing), before, 'the live container is untouched before confirm');
    assert.strictEqual((await accountStore.getAccount(otherAccount._id)).mergedInto, undefined, 'no merge before confirm');
    assert.strictEqual((await accountStore.getAccount(myAccount._id)).identities.length, 0, 'no identity linked before confirm');
  });

  // LIN-2300 close-out — same-session self-heal: an unknown-account 409 on
  // attempt 1 must not doom every later attempt on the same session. Attempt 2,
  // after the stale id is cleared, mints and lands on a fresh account.
  test('POST link (new, existing container) self-heals: after an unknown-account 409 clears the session, a second attempt on the SAME session succeeds (LIN-2300)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const existing = {
      id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github',
      bindings: [{ provider: 'github', scope: 'octocat/hello-world', credentials: { token: 'gho_token' } }],
    };
    const session = makeSession({
      accountId: 'acct-DELETED',
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [existing],
    });

    const attempt1 = makeRes();
    // LIN-3334: re-link the SAME scope so attempt 1 reaches establishAccount (the
    // unknown-account 409 subject) rather than the one-source-per-kind refusal.
    await handler({ body: { repo: 'octocat/hello-world' }, session }, attempt1);
    assert.equal(attempt1.statusCode, 409, 'attempt 1: the stale accountId fails as before');
    assert.equal(session.accountId, undefined, 'attempt 1: stale accountId cleared, opening the door to a retry');

    // Same session object, second attempt — the account is re-established fresh.
    session.githubPending = { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' };
    const attempt2 = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session }, attempt2);

    assert.equal(attempt2.redirectedTo, '/workspace/gh-42/', 'attempt 2: succeeds and redirects');
    assert.ok(session.accountId, 'attempt 2: a fresh accountId is established on the same session');
    const account = await accountStore.getAccount(session.accountId);
    assert.ok(account, 'attempt 2: the newly established account is real and durable');
    assert.equal(existing.bindings.length, 1, 'attempt 2: the same source re-links idempotently, no duplicate');
  });

  // LIN-2267 (class fix of LIN-2233's L2.1, applied to the GitHub sibling):
  // mode:'new' DOES regenerate the session (unlike add-source above), and
  // until this fix that regenerate unconditionally wiped session.accountId —
  // so a session already holding a live account (from an earlier sign-in,
  // GitHub or otherwise) that then front-doors with a BRAND-NEW GitHub
  // identity always took the mint branch instead of linking onto the live
  // account, forking a second account. Mirrors
  // tests/unit/account-identity.test.js's "L6 test 1 — fork-prevention".
  test('POST link (new) carries session.accountId across the fixation-preventing regenerate — a brand-new GitHub identity links onto the LIVE account instead of forking a second one (LIN-2267)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');

    // First front-door login mints account A.
    const session = makeSession({
      githubHumanId: 'human-A',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, makeRes());
    const accountIdAfterA = session.accountId;
    assert.ok(accountIdAfterA, 'account A minted and carried into the session');

    // Second front-door login, SAME session, a BRAND-NEW GitHub identity
    // (different human, different installation account) — the live
    // accountId must survive session.regenerate() and this identity must
    // link onto it, not mint a second account.
    session.githubHumanId = 'human-B'
    session.githubPending = { token: 'gho_token2', mode: 'new', login: 'octofriend', userId: '99', installationId: '88', tokenExpiresAt: '2026-06-25T20:00:00Z' }
    const res = makeRes();
    await handler({ body: { repo: 'octofriend/other-repo' }, session }, res);

    assert.equal(res.redirectedTo, '/workspace/gh-99/');
    assert.strictEqual(session.accountId, accountIdAfterA, 'session.accountId unchanged across the second front-door login — no fork');
    assert.equal(session.workspaces.length, 2, 'both workspace containers present (existingWorkspaces carried across regenerate too)');
    const account = await accountStore.getAccount(accountIdAfterA);
    assert.strictEqual(account.identities.length, 2, 'both GitHub identities attached to the ONE account');
    assert.ok(account.identities.some(i => i.scope === 'human-A'));
    assert.ok(account.identities.some(i => i.scope === 'human-B'));
  });

  // LIN-2267 amendment (review F1 + F2): the accountId-carry above makes an
  // `unknown-account` conflict reachable on THIS branch for the first time —
  // before the carry, regenerate() always wiped session.accountId, so
  // establishAccount's stale-id branch could never fire here (it self-healed
  // via the mint branch instead). Now that it IS reachable, this branch must
  // apply the same post-conflict hygiene routes/auth.js's
  // respondToAccountConflict already applies (LIN-2266): clear the stale
  // accountId/freshness stamp/OAuth state, and restore session.workspaces to
  // its pre-login snapshot.
  test('POST link (new) clears the stale accountId and restores session.workspaces on an unknown-account 409, so the retry is not a permanent lockout (LIN-2267 F1/F2)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const linearWs = { id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok' };
    const session = makeSession({
      // A stale/unresolvable accountId — the deleted-account or
      // restored/repointed-store case establishAccount's unknown-account
      // branch guards against.
      accountId: 'acct-DELETED',
      identityAuthenticatedAt: Date.now(),
      oauthState: 'state-abc',
      oauthIntent: { mode: 'new' },
      githubHumanId: 'human-new',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octonew', userId: '777', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [linearWs],
    });
    await handler({ body: { repo: 'octonew/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /Account Conflict/);
    // F1: the stale accountId (and its freshness stamp) must not survive into
    // the retry, or every subsequent front-door login re-derives the SAME
    // stale id and 409s forever (the LIN-2266 lockout, reintroduced here).
    assert.equal(session.accountId, undefined, 'stale accountId cleared');
    assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared');
    // LIN-4691: gone because the fixation-preventing regenerate wiped the session, not because the helper clears it.
    assert.equal(session.oauthState, undefined, 'OAuth state wiped by the regenerate');
    assert.equal(session.oauthIntent, undefined, 'OAuth intent wiped by the regenerate');
    // F2: the arriving (unconfirmed) workspace and its live installation
    // token must not remain in session.workspaces.
    assert.deepEqual(session.workspaces, [linearWs], 'session.workspaces restored to its pre-login snapshot');
    assert.ok(!JSON.stringify(session.workspaces).includes('gho_token'), 'the arriving credential does not leak into the session');
  });

  // === LIN-2304: mode:'new' regenerate branch reaches the shared merge offer ===
  //
  // Prerequisite: the F1 clearing block on this branch must be conditional on
  // `!established.conflict`, or the arriving conflict account id is destroyed
  // before it can become `canonicalAccountId` — the merge offer could never be
  // built. These tests exercise the FIRST mergeable-conflict coverage this
  // branch has ever had (LIN-2267 review ledger item 1).

  test('POST link (new) reaches the shared merge offer — not the old dead-end 409 — when the GitHub identity already belongs to a DIFFERENT account, preserving session.accountId as the canonical id (LIN-2304)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const canonicalAccount = await accountStore.createAccount();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-other', {});

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const session = makeSession({
      // A LIVE session for a DIFFERENT, already-canonical account, freshly
      // authenticated in THIS session — the amendment A1 proof standard for
      // the canonical side.
      accountId: canonicalAccount._id,
      identityAuthenticatedAt: Date.now(),
      githubHumanId: 'human-other',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    const res = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /Merge these accounts\?/, 'the shared merge offer, not the old dead-end "Account Conflict" page');
    assert.match(res.body, /This GitHub account/, 'identityLabel is parameterized to GitHub, never left as Linear\'s literal');
    assert.ok(session.pendingMerge, 'a pending merge offer is stored — but nothing written yet');
    assert.strictEqual(session.pendingMerge.canonicalAccountId, canonicalAccount._id, 'canonicalAccountId is session.accountId — never undefined');
    assert.strictEqual(session.pendingMerge.mergedAccountId, otherAccount._id);
    assert.strictEqual(session.accountId, canonicalAccount._id, 'session.accountId (the canonical id) is preserved, not cleared');
    assert.strictEqual((await accountStore.getAccount(canonicalAccount._id)).mergedInto, undefined, 'nothing written yet — offer only');
    assert.strictEqual((await accountStore.getAccount(otherAccount._id)).mergedInto, undefined);
  });

  test('POST link (new) refuses a one-click merge and offers re-auth instead when the canonical session is LIVE but STALE (LIN-2304)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const canonicalAccount = await accountStore.createAccount();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-other', {});

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const session = makeSession({
      accountId: canonicalAccount._id,
      // Well outside the 10-minute fresh-auth window.
      identityAuthenticatedAt: Date.now() - 60 * 60 * 1000,
      githubHumanId: 'human-other',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    const res = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /Sign in again to confirm/);
    assert.strictEqual(session.pendingMerge, undefined, 'no pending merge is offered when the canonical side is not fresh');
    assert.strictEqual((await accountStore.getAccount(canonicalAccount._id)).mergedInto, undefined);
    assert.strictEqual((await accountStore.getAccount(otherAccount._id)).mergedInto, undefined);
  });

  // === LIN-1892 S3-4: the re-auth an email-only live account is offered ===

  test('S3-4: an email-only stale canonical account on the GitHub conflict arm is offered the working email re-proof', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const canonicalAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(canonicalAccount._id, 'email', 'p@x.io');
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-other', {});

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const session = makeSession({
      accountId: canonicalAccount._id,
      identityAuthenticatedAt: Date.now() - 60 * 60 * 1000,
      githubHumanId: 'human-other',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    const res = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /href="\/auth\/email\/reproof"/, 'the working email re-proof, never the arriving provider');
    assert.doesNotMatch(res.body, /href="\/auth\/email"/);
    assert.strictEqual(session.pendingMerge, undefined, 'LIN-2233 A1: no offer while P is stale');
  });

  test('S3-4 characterization: a provider canonical account on the GitHub conflict arm keeps the arriving provider re-auth URL', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const canonicalAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(canonicalAccount._id, 'github', 'human-self', {});
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-other', {});

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const session = makeSession({
      accountId: canonicalAccount._id,
      identityAuthenticatedAt: Date.now() - 60 * 60 * 1000,
      githubHumanId: 'human-other',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    const res = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /action="\/auth\/github"/, 'a provider P keeps the arm\'s existing re-auth URL');
    assert.doesNotMatch(res.body, /href="\/auth\/email\/reproof"/);
  });

  test('GitHub confirm-to-completion: merges, binds the workspace, applies the uniform completion step, and writes NO owner credential (LIN-2304 finding 1)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const canonicalAccount = await accountStore.createAccount();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-other', {});

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const session = makeSession({
      accountId: canonicalAccount._id,
      identityAuthenticatedAt: Date.now(),
      githubHumanId: 'human-other',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, makeRes());
    assert.ok(session.pendingMerge, 'sanity: the offer was built');

    const credentialCalls = [];
    const ownerCredentialStore = { put: async (...args) => { credentialCalls.push(args); } };
    const prefsCalls = [];
    const userPreferencesStore = { getUserPreferences: async (accountId) => { prefsCalls.push(accountId); return {}; } };
    const mergeRouter = createAccountMergeRoutes({ accountStore, accountWorkspaceStore, ownerCredentialStore, userPreferencesStore });
    const confirmHandler = getHandler(mergeRouter, 'post', '/auth/merge/confirm');

    const res = makeRes();
    await confirmHandler({ session }, res);

    assert.strictEqual(res.redirectedTo, '/workspace/gh-42/');
    assert.strictEqual(session.pendingMerge, undefined);
    assert.strictEqual((await accountStore.getAccount(otherAccount._id)).mergedInto, canonicalAccount._id, 'mergeAccounts actually ran');
    assert.strictEqual(session.activeWorkspaceId, 'github:42', 'uniform completion: activeWorkspaceId set');
    assert.deepStrictEqual(prefsCalls, [canonicalAccount._id], 'uniform completion: preferences rehydrated for the canonical account');
    // The finding-1 fix: GitHub writes no owner credential today (its normal
    // sign-in path never calls persistOwnerCredential), and the confirm path
    // must not introduce one — the offer carried no refreshToken, so
    // pending.refreshToken is null and the gated call is skipped entirely.
    assert.deepStrictEqual(credentialCalls, [], 'GitHub confirm introduces NO owner-credential write');
  });

  // === LIN-2304: LIN-2265's cycle guard stays load-bearing from a widened surface ===

  test('cycle-guard witness: a pre-corrupted canonical account refuses the merge at the write path when confirmed from the WIDENED GitHub surface — no new mergedInto pointer written (LIN-2304 / LIN-2265)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();

    // Seed corruption the fixed write path can no longer produce (mirrors
    // tests/unit/account-identity.test.js's seedCycle): two accounts each
    // pointing mergedInto at the other. establishAccount's own
    // resolveCanonicalAccountId call degrades (catches, keeps the
    // uncanonicalized id) rather than throwing — the naive two-login repro
    // would self-heal and never even raise a conflict, so this is the only
    // construction that actually reaches the guard from a widened surface.
    const a = await accountStore.createAccount();
    const b = await accountStore.createAccount();
    await accountStore.collection.updateOne({ _id: a._id }, { $set: { mergedInto: b._id } });
    await accountStore.collection.updateOne({ _id: b._id }, { $set: { mergedInto: a._id } });

    const thirdAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(thirdAccount._id, 'github', 'human-third', {});

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const session = makeSession({
      // A live session for the CORRUPTED account (degrades to itself, never
      // canonicalizes, never throws — see lib/account-session.js).
      accountId: a._id,
      identityAuthenticatedAt: Date.now(),
      githubHumanId: 'human-third',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    const offerRes = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session }, offerRes);
    assert.equal(offerRes.statusCode, 409);
    assert.ok(session.pendingMerge, 'the widened surface DOES offer a merge — the guard lives at the write path, not the offer');
    assert.strictEqual(session.pendingMerge.canonicalAccountId, a._id);
    assert.strictEqual(session.pendingMerge.mergedAccountId, thirdAccount._id);

    const mergeRouter = createAccountMergeRoutes({ accountStore, accountWorkspaceStore });
    const confirmHandler = getHandler(mergeRouter, 'post', '/auth/merge/confirm');
    const confirmRes = makeRes();
    await confirmHandler({ session }, confirmRes);

    assert.equal(confirmRes.statusCode, 500);
    assert.match(confirmRes.body, /Merge Failed/, 'refused at the write path — LIN-2265\'s guard, exercised for the first time from a non-Linear surface');
    assert.strictEqual((await accountStore.getAccount(thirdAccount._id)).mergedInto, undefined, 'no new mergedInto pointer written onto the third account');
    assert.strictEqual((await accountStore.getAccount(a._id)).mergedInto, b._id, 'the seeded corruption is untouched — never silently repaired here');
    assert.strictEqual((await accountStore.getAccount(b._id)).mergedInto, a._id, 'no cycle widened or altered');
  });

  test('POST link (add-source) links onto the active workspace without creating a new one', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const linearWs = { id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok' };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [linearWs],
      activeWorkspaceId: 'org-1',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(session.workspaces.length, 1, 'no new workspace');
    assert.equal(linearWs.provider, 'linear', 'active provider unchanged by a non-active binding');
    assert.ok(linearWs.bindings.some(b => b.provider === 'github' && b.scope === 'octocat/hello-world'));
    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=github');
  });

  // LIN-1329: add-source is the one GitHub mode that does NOT regenerate the
  // session, so a pre-existing session.accountId survives into establishAccount
  // — the realistic path to the strict conflict signal (an identity already
  // owned by a DIFFERENT account than the one currently signed in).
  test('POST link (add-source) returns 409 Account Conflict when the GitHub identity already belongs to a DIFFERENT account, and writes nothing', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-42', {});
    const myAccount = await accountStore.createAccount();

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const linearWs = { id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok' };
    const session = makeSession({
      accountId: myAccount._id,
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [linearWs],
      activeWorkspaceId: 'org-1',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    // LIN-4704: the join, not the dead end; this session is not freshly proven, so it is the join's re-auth step.
    assert.doesNotMatch(res.body, /Account Conflict/);
    assert.match(res.body, /Sign in again to confirm/);
    assert.equal(session.pendingMerge, undefined, 'no offer while the live account is stale');
    // No binding written, no pending cleared — the sign-in did not complete.
    assert.equal(linearWs.bindings, undefined);
    assert.ok(session.githubPending, 'pending NOT cleared on conflict');
    // Neither account was mutated.
    assert.strictEqual((await accountStore.getAccount(otherAccount._id)).identities.length, 1);
    assert.strictEqual((await accountStore.getAccount(myAccount._id)).identities.length, 0);
    // LIN-2300: a MERGEABLE conflict must NOT clear session.accountId — it is
    // needed by the merge-confirm flow this 409 leads to (LIN-2304, LIN-4704).
    assert.equal(session.accountId, myAccount._id, 'session.accountId preserved on a mergeable conflict');
  });

  // LIN-2300 (sibling of LIN-2266/LIN-2267): unlike the conflict case above,
  // an `unknown-account` 409 here has no merge candidate to preserve state
  // for, and this branch never regenerates the session — so a stale
  // accountId left uncleared would 409 every subsequent add-source attempt
  // for as long as the session lives.
  test('POST link (add-source) clears a stale, unresolvable session.accountId on an unknown-account 409 (LIN-2300)', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const linearWs = { id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok' };
    const session = makeSession({
      accountId: 'acct-DELETED',
      identityAuthenticatedAt: Date.now(),
      oauthState: 'state-abc',
      oauthIntent: { mode: 'add-source' },
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [linearWs],
      activeWorkspaceId: 'org-1',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /Account Conflict/);
    assert.equal(session.accountId, undefined, 'stale accountId cleared');
    assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared');
    assert.equal(session.oauthState, 'state-abc', 'OAuth state left alone (LIN-4691: a later request must not drop a newer round trip\'s nonce)');
    assert.ok(session.oauthIntent, 'OAuth intent left alone (LIN-4691)');
    assert.equal(linearWs.bindings, undefined, 'no binding written');
  });

  test('POST link (add-source) binds onto the VIEWED workspace, not the active one (LIN-541)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    // User is viewing workspace A (acme) but B (globex) is the active one.
    const viewedWs = { id: 'org-a', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_a' };
    const activeWs = { id: 'org-b', name: 'Globex', urlKey: 'globex', provider: 'linear', accessToken: 'lin_b' };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z', workspaceUrlKey: 'acme' },
      workspaces: [viewedWs, activeWs],
      activeWorkspaceId: 'org-b',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    // The binding lands on the VIEWED workspace (acme), NOT the active one (globex).
    assert.ok(viewedWs.bindings?.some(b => b.provider === 'github' && b.scope === 'octocat/hello-world'), 'viewed workspace gets the binding');
    assert.ok(!activeWs.bindings, 'active workspace is untouched');
    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=github');
  });

  test('POST link (add-source) falls back to the active workspace when no target urlKey was carried', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const activeWs = { id: 'org-b', name: 'Globex', urlKey: 'globex', provider: 'linear', accessToken: 'lin_b' };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [activeWs],
      activeWorkspaceId: 'org-b',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.ok(activeWs.bindings?.some(b => b.provider === 'github' && b.scope === 'octocat/hello-world'));
    assert.equal(res.redirectedTo, '/workspace/globex/settings/sources?provider_ok=github');
  });

  test('POST link (add-source) falls back to active when the carried urlKey no longer resolves', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const activeWs = { id: 'org-b', name: 'Globex', urlKey: 'globex', provider: 'linear', accessToken: 'lin_b' };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z', workspaceUrlKey: 'gone' },
      workspaces: [activeWs],
      activeWorkspaceId: 'org-b',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.ok(activeWs.bindings?.some(b => b.provider === 'github' && b.scope === 'octocat/hello-world'));
    assert.equal(res.redirectedTo, '/workspace/globex/settings/sources?provider_ok=github');
  });

  test('POST link rejects when there is no pending GitHub session', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session: makeSession() }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Session Expired/);
  });

  test('POST link (add-source) writes the LIN-711 binding shape: installationId + real ms expiry', async () => {
    const stores = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const linearWs = { id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok' };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'ghs_inst', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [linearWs],
      activeWorkspaceId: 'org-1',
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    const binding = linearWs.bindings.find(b => b.provider === 'github');
    await assertConnectionBackedLin711(stores.connectionStore, session, binding, {
      urlKey: 'acme', scope: 'octocat/hello-world', installationId: '99', token: 'ghs_inst', tokenExpiresAt: Date.parse('2026-06-25T20:00:00Z'),
    });
    // A non-active binding must NOT clobber the Linear primary's scalar mirror.
    assert.equal(linearWs.provider, 'linear');
    assert.equal(linearWs.accessToken, 'lin_tok');
  });

  test('POST link surfaces a clean error when the installation expiry is missing/unparseable (LIN-711)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    // No tokenExpiresAt carried — must NOT silently fall back to a never-expires stamp.
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99' },
      workspaces: [],
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);
    assert.equal(res.statusCode, 500);
    assert.match(res.body, /Something Went Wrong/);
    // No workspace/binding was written from a bad expiry.
    assert.equal(session.workspaces.length, 0);
  });

  test('POST link rejects a malformed repo slug', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({ githubHumanId: 'human-42', githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42' }, workspaces: [] });
    await handler({ body: { repo: 'not-a-repo' }, session }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Invalid Repository/);
  });

  // ---------------------------------------------------------------------------
  // LIN-746: the caught GitHub error detail (already built at the client/app-auth
  // boundary) is THREADED into the error page's diagnostic block, instead of being
  // console.error'd server-side and flattened to a generic "Please try again.".
  // The generic friendly headline is preserved; the diagnostic ADDS the cause.
  // ---------------------------------------------------------------------------

  test('GET callback surfaces GitHub’s real error detail + HTTP status in the page diagnostic (LIN-746)', async () => {
    const err = new Error('GitHub API POST /app/installations/99/access_tokens failed: Resource not accessible by integration');
    err.status = 403;
    const provider = { ...fakeProvider(), completeInstallation: async () => { throw err; } };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Authentication Failed/, 'generic friendly headline preserved');
    assert.match(res.body, /error-details/, 'diagnostic block rendered');
    assert.match(res.body, /Resource not accessible by integration/, 'GitHub’s real cause is surfaced');
    assert.match(res.body, /GITHUB_403/, 'the HTTP status is surfaced');
  });

  test('GET callback (re-bind) surfaces the OAuth error detail in the diagnostic (LIN-746)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    // fakeProvider.completeAuth('bad') throws AuthExchangeError('bad_verification_code').
    await handler({ query: { code: 'bad', state: 'real' }, session: makeSession({ oauthState: 'real', oauthIntent: { mode: 'new' } }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Authentication Failed/);
    assert.match(res.body, /bad_verification_code/, 'AuthExchangeError.detail surfaced to the user');
  });

  // LIN-1350: a throw inside the post-regenerate callback (e.g. the prefs
  // store down) used to resolve the wrapper promise via `finally` with no
  // response ever sent, surfacing only as an unhandledRejection. The new
  // `catch` arm must render this route's own 500 page (with the GitHub
  // diagnostic threaded in) instead of hanging.
  test('POST link: a throw inside the post-regenerate callback (prefs store down) responds 500, not a hang (LIN-1350)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(),
      provider: fakeProvider(),
      userPreferencesStore: { getUserPreferences: async () => { throw new Error('prefs store down') } },
      ...freshAccountStores(),
    });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.body && /Could not link your GitHub repository/.test(res.body));
    assert.strictEqual(res.redirectedTo, null);
  });

  // ---------------------------------------------------------------------------
  // LIN-2397 stage A — characterization tests for gaps enumerated by the
  // research comment (§3): none of these change production behavior; each one
  // pins a branch the extraction in stage B must preserve byte-for-byte.
  // ---------------------------------------------------------------------------

  test('GET callback 400s Session Expired when state is missing entirely (not just mismatched) [LIN-2397 gap: missing state]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { installation_id: '42' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Session Expired/);
  });

  test('GET callback 400s Installation Cancelled with the cancellation copy when error=access_denied [LIN-2397 gap]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    // LIN-4691: the provider's error is shown only after a live state passes the check.
    await handler({ query: { error: 'access_denied', state: 'real' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Installation Cancelled/);
    assert.match(res.body, /You cancelled the GitHub App installation request\./);
    assert.match(res.body, /action="\/auth\/github"/);
  });

  test('GET callback 400s Installation Cancelled with the raw error value interpolated for a non-access_denied error [LIN-2397 gap]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    // LIN-4691: the provider's error is shown only after a live state passes the check.
    await handler({ query: { error: 'server_error', state: 'real' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Installation Cancelled/);
    assert.match(res.body, /GitHub App installation failed: server_error/);
  });

  test('GET callback (install path) 500s Connection Error when listRepos fails [LIN-2397 gap]', async () => {
    const provider = { ...fakeProvider(), listRepos: async () => { throw new Error('boom') } };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session: makeSession({ oauthState: 'real' }) }, res);
    assert.equal(res.statusCode, 500);
    assert.match(res.body, /Connection Error/);
    assert.match(res.body, /Could not fetch your repositories from GitHub/);
  });

  test('GET callback (re-bind) 400s "Could not verify your GitHub account" when fetchViewer fails [LIN-2397 gap]', async () => {
    const provider = { ...fakeProvider(), fetchViewer: async () => { throw new Error('viewer lookup failed') } };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    await handler({ query: { code: 'oauth-code', state: 'real' }, session: makeSession({ oauthState: 'real', oauthIntent: { mode: 'new' } }) }, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body, /Authentication Failed/);
    assert.match(res.body, /Could not verify your GitHub account/);
  });

  test('GET callback (install path) 500s Something Went Wrong from the outer catch on an unexpected post-mint failure [LIN-2397 gap]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real' });
    session.save = () => { throw new Error('session store unavailable') };
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, res);
    assert.equal(res.statusCode, 500);
    assert.match(res.body, /Something Went Wrong/);
    assert.match(res.body, /An unexpected error occurred during GitHub authentication/);
  });

  test('POST /auth/github defaults mode to "new" in the session intent when ?mode is absent [LIN-2397 gap]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    const session = makeSession();
    await handler({ query: {}, session }, res);
    assert.deepEqual(intentShape(session.oauthIntent), { mode: 'new', provider: 'github' });
  });

  test('POST /auth/github defaults mode to "new" in the session intent when ?mode is garbage [LIN-2397 gap]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'post', '/auth/github');
    const res = makeRes();
    const session = makeSession();
    await handler({ query: { mode: 'nonsense' }, session }, res);
    assert.deepEqual(intentShape(session.oauthIntent), { mode: 'new', provider: 'github' });
  });

  test('GET callback defaults pending.mode to "new" when oauthIntent.mode is absent [LIN-2397 gap]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { provider: 'github' } });
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, res);
    assert.equal(session.githubPending.mode, 'new');
  });

  test('GET callback defaults pending.mode to "new" when oauthIntent.mode is garbage [LIN-2397 gap]', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const res = makeRes();
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'nonsense', provider: 'github' } });
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, res);
    assert.equal(session.githubPending.mode, 'new');
  });

  // LIN-2397 stage A, review finding (ledger item 1): `respondToAccountConflict`'s
  // `reauthUrl` is surface-specific ('/auth/github' here; a sibling board router,
  // removed by LIN-4696, had its own) but was pinned by NOTHING — cross-wiring it left all 9058
  // unit tests green, the byte-parity golden harness included, because that harness
  // excludes the account-conflict branches and the two existing merge-offer tests
  // assert only `/This GitHub account/`, copy that is IDENTICAL on both surfaces.
  // `lib/account-conflict.js:42` already names the trap ("never derived from
  // `provider.entryCta.href`, which can be `null`") — precisely the
  // derivation a descriptor-shaped stage-B extraction invites. This closes the one
  // reachable site where "a cross-wired refactor goes red" was still false.
  test('POST link (new) reauth-required page links back to THIS surface\'s own reauthUrl, never the sibling router\'s [LIN-2397 gap: reauthUrl]', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const canonicalAccount = await accountStore.createAccount();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-other', {});

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const session = makeSession({
      accountId: canonicalAccount._id,
      // Stale — well outside the 10-minute fresh-auth window — which is what
      // routes this mergeable conflict to renderMergeReauthRequiredPage.
      identityAuthenticatedAt: Date.now() - 60 * 60 * 1000,
      githubHumanId: 'human-other',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    const res = makeRes();
    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body, /Sign in again to confirm/, 'the reauth-required arm was reached');
    // The exact anchor the surface emits. The closing quote matters: without it
    // this pattern would also match a longer sibling path such as '/auth/github-x'.
    assert.match(res.body, /<form method="post" action="\/auth\/github" class="post-only-form"><button type="submit" class="post-only-button login-button">Sign in again<\/button><\/form>/,
      'the Issues surface sends the user back to its OWN base path');
    assert.doesNotMatch(res.body, /action="\/auth\/github-[a-z]/,
      'never a sibling surface\'s base path');
  });

  // === LIN-2499: the CSRF nonce's post-success lifetime ===
  // docs/reviews/security-review-2026-06-25.md:64 recorded that oauthState is
  // validated but never cleared, leaving the nonce replayable for the life of
  // the session. Nothing asserted its lifetime in any of the four routers, so
  // these are characterization tests first and a regression guard second. The
  // clear lives in lib/github-install-flow.js (since LIN-2397 stage B), at the
  // callback's TERMINAL exits only.

  test('GET callback (install path) consumes oauthState/oauthIntent once the picker renders (LIN-2499)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    const res = makeRes();

    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, res);

    assert.match(res.body, /github-repo-form/, 'the picker still renders');
    assert.equal(session.oauthState, undefined);
    assert.equal(session.oauthIntent, undefined);
    // The intent's payload survives where the link step actually reads it.
    assert.equal(session.githubPending.mode, 'new');
  });

  test('GET callback (re-bind path) consumes oauthState/oauthIntent once the picker renders (LIN-2499)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'add-source', provider: 'github', workspaceUrlKey: 'acme' } });
    const res = makeRes();

    await handler({ query: { code: 'oauth-code', state: 'real' }, session }, res);

    assert.match(res.body, /github-repo-form/, 'the picker still renders');
    assert.equal(session.oauthState, undefined);
    assert.equal(session.oauthIntent, undefined);
    assert.equal(session.githubPending.workspaceUrlKey, 'acme', 'the add-source target still rides in pending');
  });

  test('a replayed callback with the already-consumed nonce gets the 400 Session Expired page, not a second picker (LIN-2499)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });

    const first = makeRes();
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, first);
    assert.match(first.body, /github-repo-form/);

    // Same session, same nonce, replayed — the guard now has nothing to match.
    const replay = makeRes();
    await handler({ query: { installation_id: '99', code: 'oauth-code', state: 'real' }, session }, replay);

    assert.equal(replay.statusCode, 400);
    assert.match(replay.body, /Session Expired/);
    assert.doesNotMatch(replay.body, /github-repo-form/, 'the flow did not re-run');
  });

  // The boundary that makes the clear safe: a first-time connect has no
  // installations yet, so the callback redirects to beginInstall REUSING this
  // same nonce (LIN-735) and comes back through this handler a second time.
  // Clearing on that arm would 400 every first-time connect.
  test('GET callback KEEPS the nonce on the no-installations beginInstall hop (LIN-2499 boundary)', async () => {
    const provider = { ...fakeProvider(), listReboundableRepos: async () => [] };
    const router = createGitHubAuthRoutes({ ...withResolver(), provider, ...freshAccountStores() });
    const handler = getHandler(router, 'get', '/auth/github/callback');
    const session = makeSession({ oauthState: 'real', oauthIntent: { mode: 'new', provider: 'github' } });
    const res = makeRes();

    await handler({ query: { code: 'oauth-code', state: 'real' }, session }, res);

    assert.match(res.redirectedTo, /installations\/new\?state=real/, 'the install hop carries the same nonce');
    assert.equal(session.oauthState, 'real', 'the nonce survives for the return trip');
    assert.deepEqual(intentShape(session.oauthIntent), { mode: 'new', provider: 'github' });
  });

  // -------------------------------------------------------------------------
  // LIN-3127 — the write-only Connection dual-write and its no-read-switch proof.
  // -------------------------------------------------------------------------

  // Acceptance witness, adapted for LIN-3334: a workspace may hold only one
  // GitHub source, so the second beat is a same-source RE-LINK, not a second
  // repo. One install still maps to exactly one Connection record, and the
  // re-link refreshes that record's credentials.
  test('LIN-3127 witness: one install + a same-source re-link writes exactly one Connection record; reads are store-independent', async () => {
    const { accountStore, accountWorkspaceStore, connectionStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore, connectionStore });
    const handler = getHandler(router, 'post', '/auth/github/link');

    // Step 1 — fresh account, new-container login, repo A on installation 99.
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_a', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });
    const res1 = makeRes();
    await handler({ body: { repo: 'octocat/repo-a' }, session }, res1);
    assert.equal(res1.redirectedTo, '/workspace/gh-42/');
    const accountId = session.accountId;
    assert.ok(accountId, 'the fresh account was established');

    const ws = session.workspaces.find(w => w.urlKey === 'gh-42');

    const afterStep1 = await openedConnectionRows(connectionStore.collection, { accountId, provider: 'github', unitId: '99' });
    assert.equal(afterStep1.length, 1, 'new-container seam #6 wrote after step 1');
    assert.equal(afterStep1[0].credentials.token, 'gho_a', 'step-1 record carries the step-1 token');

    // Step 2 — re-link the SAME repo A on the SAME installation (99) with a fresh token.
    session.githubHumanId = 'human-42';
    session.githubPending = { token: 'gho_b', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T21:00:00Z', workspaceUrlKey: 'gh-42' };
    session.activeWorkspaceId = 'github:42';
    const res2 = makeRes();
    await handler({ body: { repo: 'octocat/repo-a' }, session }, res2);
    assert.equal(res2.redirectedTo, '/workspace/gh-42/settings/sources?provider_ok=github');

    // Exactly ONE durable Connection record for (account, github, installationId),
    // carrying the MOST RECENTLY written binding's credentials — a rebind mints a
    // fresh token, so the record reflects whichever bound last (N8).
    const all = await openedConnectionRows(connectionStore.collection, { accountId, provider: 'github', unitId: '99' });
    assert.equal(all.length, 1, 'exactly one Connection record for the installation');
    assert.equal(all[0]._id, `${accountId}::github::99`);
    const expectedExpiry = Date.parse('2026-06-25T21:00:00Z');
    assert.deepEqual(all[0].credentials, { installationId: '99', token: 'gho_b', tokenExpiresAt: expectedExpiry },
      'the record equals the most recently written binding credentials');
    // Same-unit sibling safety: repo B's write did not delete or duplicate the
    // single record (no delete path ships in this ticket).
    assert.equal(typeof connectionStore.delete, 'undefined');

    // No read switch: with the Connection store's reads stubbed to throw,
    // getWorkspaceCallScope/resolveIssueBinding are byte-identical. State is held
    // fixed across the stub, so this isolates the Connection store — the binding
    // mirror that moves the token between steps is upstream and pre-existing.
    const scopeLive = getWorkspaceCallScope(ws);
    const bindingLive = resolveIssueBinding(ws, 'github');
    connectionStore.get = async () => { throw new Error('read path touched the Connection store'); };
    connectionStore.collection.findOne = async () => { throw new Error('read path touched the connections collection'); };
    assert.deepEqual(getWorkspaceCallScope(ws), scopeLive, 'getWorkspaceCallScope unchanged');
    assert.deepEqual(resolveIssueBinding(ws, 'github'), bindingLive, 'resolveIssueBinding unchanged');
    assert.equal(getWorkspaceCallScope(ws).token, 'gho_b', 'resolution is from the binding, not the store');
  });

  // Existing-container arm: a same-source re-link on an already-connected
  // container upserts the same single record (covers the third GitHub write
  // seam). A second repo is refused (LIN-3334), so the re-link is same-scope.
  test('LIN-3127: a same-source re-link on an existing container upserts the same single Connection record', async () => {
    const { accountStore, accountWorkspaceStore, connectionStore } = freshAccountStores();
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore, connectionStore });
    const handler = getHandler(router, 'post', '/auth/github/link');

    const existing = {
      id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github',
      bindings: [{ provider: 'github', scope: 'octocat/repo-a', credentials: { installationId: '99', token: 'gho_a' } }],
    };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_b', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T21:00:00Z' },
      workspaces: [existing],
    });
    const res = makeRes();
    await handler({ body: { repo: 'octocat/repo-a' }, session }, res);
    assert.equal(res.redirectedTo, '/workspace/gh-42/');

    const all = await openedConnectionRows(connectionStore.collection, { accountId: session.accountId, provider: 'github', unitId: '99' });
    assert.equal(all.length, 1, 'still exactly one Connection record for the installation');
    assert.deepEqual(all[0].credentials, { installationId: '99', token: 'gho_b', tokenExpiresAt: Date.parse('2026-06-25T21:00:00Z') });
  });

  // === LIN-3127 refusal paths: no Connection residue =========================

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

  test('LIN-3127 refusal: GitHub add-source 409 writes NO Connection record', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-42', {});
    const myAccount = await accountStore.createAccount();
    const connectionStore = recordingConnectionStore();

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore, connectionStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({
      accountId: myAccount._id,
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [{ id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear' }],
      activeWorkspaceId: 'org-1',
    });

    await handler({ body: { repo: 'octocat/repo-a' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.strictEqual(connectionStore.calls.length, 0, 'no Connection residue on a refused add-source');
  });

  test('LIN-3127 refusal: GitHub existing-container 409 writes NO Connection record', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-42', {});
    const myAccount = await accountStore.createAccount();
    const connectionStore = recordingConnectionStore();

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore, connectionStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const existing = { id: 'github:42', name: 'octocat', urlKey: 'gh-42', provider: 'github', bindings: [{ provider: 'github', scope: 'octocat/repo-a', credentials: { token: 'gho_a' } }] };
    const session = makeSession({
      accountId: myAccount._id,
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_b', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T21:00:00Z' },
      workspaces: [existing],
    });

    await handler({ body: { repo: 'octocat/repo-b' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.strictEqual(connectionStore.calls.length, 0, 'no Connection residue on a refused existing-container bind');
  });

  test('LIN-3127 refusal: GitHub new-container conflict (merge offer) writes NO Connection record', async () => {
    const { accountStore, accountWorkspaceStore } = freshAccountStores();
    const canonicalAccount = await accountStore.createAccount();
    const otherAccount = await accountStore.createAccount();
    await accountStore.linkIdentity(otherAccount._id, 'github', 'human-other', {});
    const connectionStore = recordingConnectionStore();

    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), accountStore, accountWorkspaceStore, connectionStore });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({
      accountId: canonicalAccount._id,
      identityAuthenticatedAt: Date.now(),
      githubHumanId: 'human-other',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });

    await handler({ body: { repo: 'octocat/repo-a' }, session }, res);

    assert.equal(res.statusCode, 409);
    assert.ok(session.pendingMerge, 'a merge offer is stored');
    assert.strictEqual(connectionStore.calls.length, 0, 'no Connection residue while a merge is only OFFERED');
  });

  test('LIN-3127 best-effort: a throwing Connection store put does not fail the GitHub link (redirect still happens)', async () => {
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...freshAccountStores(), connectionStore: { put: async () => { throw new Error('connection store down'); } } });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'new', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z' },
      workspaces: [],
    });

    await handler({ body: { repo: 'octocat/repo-a' }, session }, res);

    assert.equal(res.redirectedTo, '/workspace/gh-42/', 'the link completes despite the Connection write failing');
    assert.ok(session.workspaces[0].bindings.some(b => b.scope === 'octocat/repo-a'), 'the binding still lands');
  });

  // LIN-3125 Phase 2 (review 235d8dc7, L1/L2): the route-level pin for the
  // restored credentials-mode fallback. Residual (a): the real converter's
  // `link` returns false and the re-read `readConnectionOutcome` returns null,
  // so `convertToConnectionBacked` yields {connectionBacked:false,
  // error:'retryable'}. The pre-refactor inline condition fell back on
  // `!connectionBacked` alone and still wrote the legacy row; the narrowed
  // Phase 2 helper skipped it. This drives site A (add-source) through the real
  // route so both the 503 retry page and the put-born row are pinned.
  test('LIN-3125 residual (a): a new add-source link still takes the legacy fallback write and 503s (pre-refactor behaviour)', async () => {
    const stores = freshAccountStores();
    // Force the residual (a) branch on the real converter without touching the
    // route: `link` cannot commit and the ambiguous re-read finds no row.
    stores.connectionStore.link = async () => false;
    stores.connectionStore.readConnectionOutcome = async () => null;
    const router = createGitHubAuthRoutes({ ...withResolver(), provider: fakeProvider(), ...stores });
    const handler = getHandler(router, 'post', '/auth/github/link');
    const res = makeRes();
    const linearWs = { id: 'org-1', name: 'Acme', urlKey: 'acme', provider: 'linear', accessToken: 'lin_tok' };
    const session = makeSession({
      githubHumanId: 'human-42',
      githubPending: { token: 'gho_token', mode: 'add-source', login: 'octocat', userId: '42', installationId: '99', tokenExpiresAt: '2026-06-25T20:00:00Z', workspaceUrlKey: 'acme' },
      workspaces: [linearWs],
      activeWorkspaceId: 'org-1',
    });

    await handler({ body: { repo: 'octocat/hello-world' }, session }, res);

    assert.equal(res.statusCode, 503);
    assert.match(res.body, /Connection Not Saved/, 'the retryable result renders the 503 retry page');

    const rows = await openedConnectionRows(stores.connectionStore.collection, { accountId: session.accountId, provider: 'github', unitId: '99' });
    assert.equal(rows.length, 1, 'the legacy fallback wrote exactly one Connection row');
    assert.equal(rows[0]._id, `${session.accountId}::github::99`);
    assert.equal(rows[0].referents, undefined, 'a put-born legacy row, never connection-managed');
  });
});

describe('githubErrorDiagnostic (LIN-746)', () => {
  test('maps an HTTP 403 to an auth, non-retryable diagnostic carrying GitHub’s message', () => {
    const err = new Error('GitHub API GET /installation/repositories failed: Resource not accessible by integration');
    err.status = 403;
    const d = githubErrorDiagnostic(err, '2026-06-27T00:00:00.000Z');
    assert.equal(d.category, 'auth');
    assert.equal(d.retryable, false);
    assert.equal(d.code, 'GITHUB_403');
    assert.match(d.detail, /Resource not accessible by integration/);
    assert.equal(d.time, '2026-06-27T00:00:00.000Z');
  });

  test('maps 429 and 5xx to a retryable upstream diagnostic', () => {
    const rate = new Error('rate limited'); rate.status = 429;
    const rd = githubErrorDiagnostic(rate);
    assert.equal(rd.category, 'upstream');
    assert.equal(rd.retryable, true);
    assert.equal(rd.code, 'GITHUB_429');

    const boom = new Error('bad gateway'); boom.status = 502;
    const bd = githubErrorDiagnostic(boom);
    assert.equal(bd.category, 'upstream');
    assert.equal(bd.retryable, true);
    assert.equal(bd.code, 'GITHUB_502');
  });

  test('prefers AuthExchangeError.detail + .code when no HTTP status is present', () => {
    const err = new AuthExchangeError('bad_verification_code', 'github');
    const d = githubErrorDiagnostic(err);
    assert.equal(d.detail, 'bad_verification_code');
    assert.equal(d.code, 'AUTH_EXCHANGE_FAILED');
  });

  test('classifies a dropped socket (no status) as a retryable upstream failure', () => {
    const err = new Error('fetch failed'); err.code = 'ECONNRESET';
    const d = githubErrorDiagnostic(err);
    assert.equal(d.category, 'upstream');
    assert.equal(d.retryable, true);
    // No HTTP status, so the Code row falls back to the transport errno — itself
    // a useful anchor (ECONNRESET) rather than a generic marker.
    assert.equal(d.code, 'ECONNRESET');
  });

  test('falls back to a safe placeholder detail when the error carries nothing', () => {
    const d = githubErrorDiagnostic({});
    assert.match(d.detail, /without a detail message/);
    assert.equal(d.category, 'internal');
    assert.equal(d.code, 'GITHUB_ERROR');
  });
});
