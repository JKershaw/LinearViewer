// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4691 (piece 1 of LIN-4681) — one OAuth state for the Jira, Linear and GitHub sign-ins (lib/oauth-state.js):
 * checked FIRST (before any provider `?error=` text), consumed AT the check (pass or fail), expired 30 minutes after
 * begin, and a GitHub first-time connect re-arms the same nonce only after `beginInstall` returned.
 *
 * Each witness here failed at ad18f7016 (before the module) and passes after; the plan (plan-924ac126) lists them.
 * The routes are driven through their real handlers with only the provider/network faked.
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { createAuthRoutes } from '../../routes/auth.js';
import { createJiraAuthRoutes } from '../../routes/jira-auth.js';
import { createGitHubAuthRoutes } from '../../routes/github-auth.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { AuthExchangeError } from '../../lib/providers/interface.js';
import { PENDING_CARRIER_MAX_AGE_MS } from '../../lib/session-codec.js';
import {
  OAUTH_STATE_MAX_AGE_MS, beginOAuthState, takeOAuthState, rearmOAuthState, clearOAuthState,
  currentOAuthIntent, ownErrorText, seedOAuthState,
} from '../../lib/oauth-state.js';
import { withResolver } from './lin-3382-resolver-harness.js';

const MIN = 60 * 1000;
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const RSA_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });

const ENV = {
  LINEAR_CLIENT_ID: 'set', LINEAR_CLIENT_SECRET: 'set', LINEAR_REDIRECT_URI: 'set',
  JIRA_CLIENT_ID: 'client-id-1', JIRA_CLIENT_SECRET: 'secret-1', JIRA_REDIRECT_URI: 'https://harbour.example/auth/jira/oauth/callback',
  GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret', GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: RSA_PEM, GITHUB_APP_SLUG: 'my-app',
};
let savedEnv;
const realFetch = globalThis.fetch;
beforeEach(() => {
  savedEnv = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]));
  Object.assign(process.env, ENV);
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  globalThis.fetch = realFetch;
});

let dbClient;
let dbDir;
let counter = 0;
before(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'lin-4691-'));
  dbClient = new MangoClient(dbDir);
  await dbClient.connect();
});
after(async () => {
  if (dbClient?.close) await dbClient.close();
  if (dbDir) rmSync(dbDir, { recursive: true, force: true });
});
function stores() {
  const db = dbClient.db(`s_${counter++}`);
  return {
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
    ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
  };
}

function getHandler(router, method, path) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method} ${path} is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function makeRes() {
  return {
    statusCode: 200, body: null, redirectedTo: null,
    status(c) { this.statusCode = c; return this; },
    send(h) { this.body = h; return this; },
    redirect(u) { this.redirectedTo = u; return this; },
  };
}
function makeSession(initial = {}) {
  return {
    workspaces: [],
    ...initial,
    save(cb) { if (cb) cb(null); },
    regenerate(cb) { for (const k of Object.keys(this)) if (typeof this[k] !== 'function') delete this[k]; cb(null); },
  };
}
async function call(router, method, path, query, session) {
  const res = makeRes();
  await getHandler(router, method, path)({ query, body: {}, session }, res);
  return res;
}
const isExpired = (res) => res.statusCode === 400 && /Session Expired/.test(res.body);

// --- the three surfaces ---------------------------------------------------------------------------------------------

function linearProvider(overrides = {}) {
  return {
    name: 'linear',
    beginAuth: ({ state }) => `https://linear.app/oauth/authorize?state=${state}`,
    completeAuth: async (code) => {
      if (code === 'bad') throw new AuthExchangeError('bad', 'linear');
      return { access_token: 'lin_tok', refresh_token: 'lin_refresh', expires_in: 86400 };
    },
    fetchOrganization: async () => ({ id: 'org-1', name: 'Acme', urlKey: 'acme' }),
    fetchViewer: async () => ({ id: 'viewer-1' }),
    ...overrides,
  };
}
const linear = {
  name: 'Linear',
  router: (s = stores(), p = linearProvider()) => createAuthRoutes({ ...withResolver(), provider: p, ...s }),
  begin: '/auth/linear', callback: '/auth/callback',
};

const JIRA_SITE = [{ id: 'cid-1', url: 'https://acme.atlassian.net', name: 'Acme' }];
function stubJira({ exchangeFails = false } = {}) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('accessible-resources')) return { ok: true, status: 200, json: async () => JIRA_SITE };
    if (u.includes('/oauth/token')) {
      if (exchangeFails) return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }), text: async () => 'invalid_grant' };
      return { ok: true, status: 200, json: async () => ({ access_token: 'jira-access-1', refresh_token: 'jira-refresh', expires_in: 3600 }) };
    }
    throw new Error(`unstubbed fetch: ${u}`);
  };
}
const jiraProvider = (accountId = 'atlassian-acct-1') => ({
  name: 'jira', ui: { displayName: 'Jira' },
  validateCredential: async () => ({ accountId, emailAddress: 'a@b.c', displayName: 'A' }),
});
const jira = {
  name: 'Jira',
  router: (s = stores(), p = jiraProvider()) => createJiraAuthRoutes({ ...withResolver(), provider: p, ...s }),
  begin: '/auth/jira/oauth', callback: '/auth/jira/oauth/callback',
};

function githubProvider(overrides = {}) {
  return {
    name: 'github', ui: { displayName: 'GitHub Issues' },
    beginAuth: ({ state }) => `https://github.com/login/oauth/authorize?client_id=cid&state=${state}`,
    beginInstall: ({ state }) => `https://github.com/apps/my-app/installations/new?state=${state}`,
    completeInstallation: async (id) => {
      if (id === 'bad') throw new Error('installation-token request failed');
      return { token: 'ghs_inst', login: 'octocat', userId: '42', installationId: String(id), tokenExpiresAt: '2026-06-25T20:00:00Z' };
    },
    listRepos: async () => ([{ slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false }]),
    completeAuth: async (code) => {
      if (code === 'bad') throw new AuthExchangeError('bad_verification_code', 'github');
      return { access_token: 'gho_user' };
    },
    listReboundableRepos: async () => ([{ slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false, installationId: '77' }]),
    listUserInstallations: async () => ([{ id: '99', account: { login: 'octocat' } }, { id: 'bad', account: { login: 'octocat' } }]),
    fetchViewer: async () => ({ id: 'human-42', login: 'octocat', name: 'The Octocat' }),
    ...overrides,
  };
}
const github = {
  name: 'GitHub',
  router: (s = stores(), p = githubProvider()) => createGitHubAuthRoutes({ ...withResolver(), provider: p, ...s }),
  begin: '/auth/github', callback: '/auth/github/callback',
};

/** Begin for real through the surface's own begin route; returns the minted nonce. */
async function begin(surface, router, session, query = {}) {
  const res = await call(router, 'post', surface.begin, query, session);
  assert.ok(res.redirectedTo, `${surface.name} begin redirected (${res.statusCode})`);
  const state = new URL(res.redirectedTo).searchParams.get('state');
  assert.equal(state, session.oauthState);
  return state;
}
const goodQuery = (surface, state) => ({ code: 'good-code', state });
/** The success shape of each surface's callback. */
function succeeded(surface, res) {
  if (surface === github) return res.statusCode === 200 && /github-repo-form/.test(res.body);
  return res.statusCode === 302 || (res.statusCode === 200 && res.redirectedTo);
}

// --- the module ---------------------------------------------------------------------------------------------------

describe('lib/oauth-state.js', () => {
  test('30 minutes, the same value as the pending-pick carriers', () => {
    assert.equal(OAUTH_STATE_MAX_AGE_MS, 30 * MIN);
    assert.equal(OAUTH_STATE_MAX_AGE_MS, PENDING_CARRIER_MAX_AGE_MS);
  });

  test('begin stores nonce, stamp and intent; take passes once and consumes, pass or fail', () => {
    const s = {};
    const nonce = beginOAuthState(s, { mode: 'new', provider: 'jira' }, { now: 1000 });
    assert.deepEqual(s, { oauthState: nonce, oauthStateAt: 1000, oauthIntent: { mode: 'new', provider: 'jira' } });
    const taken = takeOAuthState(s, nonce, { now: 1000 + 29 * MIN, provider: 'jira' });
    assert.deepEqual(taken, { ok: true, intent: { mode: 'new', provider: 'jira' }, nonce, at: 1000 });
    assert.deepEqual(s, {}, 'nonce, stamp and intent consumed');
    assert.equal(takeOAuthState(s, nonce, { now: 1000 }).ok, false, 'single use');

    const wrong = {};
    beginOAuthState(wrong, { mode: 'new' });
    assert.equal(takeOAuthState(wrong, 'not-it').ok, false);
    assert.deepEqual(wrong, {}, 'a failed check consumes too');
  });

  test('expiry: at 30 minutes passes, past it fails; no stamp is expired; the stamp is never refreshed', () => {
    for (const [age, ok] of [[30 * MIN, true], [30 * MIN + 1, false], [31 * MIN, false]]) {
      const s = {};
      const n = beginOAuthState(s, {}, { now: 0 });
      assert.equal(takeOAuthState(s, n, { now: age }).ok, ok, `age ${age}`);
    }
    const unstamped = { oauthState: 'n', oauthIntent: { mode: 'new' } };
    assert.equal(takeOAuthState(unstamped, 'n').ok, false, 'missing stamp fails closed');
    assert.deepEqual(unstamped, {});

    const s = {};
    const n = beginOAuthState(s, {}, { now: 0 });
    const taken = takeOAuthState(s, n, { now: 20 * MIN, keepIntent: true });
    rearmOAuthState(s, taken);
    assert.equal(s.oauthStateAt, 0, 're-arm keeps the ORIGINAL stamp');
    assert.equal(takeOAuthState(s, n, { now: 31 * MIN }).ok, false, '31 minutes from begin, re-arm or not');
  });

  test('state must be a non-empty string; arrays, objects and a missing nonce fail', () => {
    for (const state of [undefined, '', ['n'], { a: 1 }, 'n ']) {
      const s = seedOAuthState({}, 'n');
      assert.equal(takeOAuthState(s, state).ok, false, JSON.stringify(state));
    }
    assert.equal(takeOAuthState({}, undefined).ok, false, 'no nonce, no state: never undefined === undefined');
  });

  test('keepIntent keeps only the intent; rearm refuses a failed take', () => {
    const s = seedOAuthState({}, 'n', { intent: { mode: 'add-source', workspaceUrlKey: 'acme' } });
    const failed = takeOAuthState(s, 'x', { keepIntent: true });
    assert.equal(s.oauthState, undefined);
    assert.equal(s.oauthStateAt, undefined);
    assert.deepEqual(currentOAuthIntent(s), { mode: 'add-source', workspaceUrlKey: 'acme' });
    assert.throws(() => rearmOAuthState(s, failed), /passing take/);
    clearOAuthState(s);
    assert.deepEqual(s, {});
  });

  test('an intent another provider began is not this callback\'s: returned as {}', () => {
    const s = seedOAuthState({}, 'n', { intent: { mode: 'add-source', provider: 'github', workspaceUrlKey: 'acme' } });
    assert.deepEqual(takeOAuthState(s, 'n', { provider: 'jira' }).intent, {});
    const legacy = seedOAuthState({}, 'n', { intent: { mode: 'add-source' } });
    assert.deepEqual(takeOAuthState(legacy, 'n', { provider: 'jira' }).intent, { mode: 'add-source' }, 'no provider named: kept');
  });

  test('ownErrorText reads own properties only', () => {
    const table = { access_denied: 'cancelled' };
    assert.equal(ownErrorText(table, 'access_denied', 'fb'), 'cancelled');
    for (const code of ['constructor', '__proto__', 'toString', 'hasOwnProperty', ['access_denied'], undefined]) {
      assert.equal(ownErrorText(table, code, 'fb'), 'fb', String(code));
    }
  });
});

// --- the three callbacks -------------------------------------------------------------------------------------------

for (const surface of [linear, jira, github]) {
  describe(`${surface.name} callback (LIN-4691)`, () => {
    beforeEach(() => stubJira());

    test('TTL: the right state 31 minutes after begin is refused and the nonce is gone; 29 minutes passes', async () => {
      const router = surface.router();
      const stale = makeSession();
      const s1 = await begin(surface, router, stale);
      stale.oauthStateAt -= 31 * MIN;
      const refused = await call(router, 'get', surface.callback, goodQuery(surface, s1), stale);
      assert.ok(isExpired(refused), `${refused.statusCode} ${refused.body?.slice(0, 80)}`);
      assert.equal(stale.oauthState, undefined);

      const fresh = makeSession();
      const s2 = await begin(surface, router, fresh);
      fresh.oauthStateAt -= 29 * MIN;
      const passed = await call(router, 'get', surface.callback, goodQuery(surface, s2), fresh);
      assert.ok(succeeded(surface, passed), `29 min passes: ${passed.statusCode} ${passed.body?.slice(0, 200)}`);
    });

    test('a session holding a nonce with no stamp is refused', async () => {
      const router = surface.router();
      const session = makeSession({ oauthState: 'legacy', oauthIntent: { mode: 'new', provider: surface === github ? 'github' : surface.name.toLowerCase() } });
      const res = await call(router, 'get', surface.callback, goodQuery(surface, 'legacy'), session);
      assert.ok(isExpired(res));
      assert.equal(session.oauthState, undefined);
    });

    test('single use: a second callback with the same state after a success is Session Expired', async () => {
      const router = surface.router();
      const session = makeSession();
      const state = await begin(surface, router, session);
      const first = await call(router, 'get', surface.callback, goodQuery(surface, state), session);
      assert.ok(succeeded(surface, first), `${first.statusCode}`);
      assert.ok(isExpired(await call(router, 'get', surface.callback, goodQuery(surface, state), session)));
    });

    test('single use: after a provider error, the same state is Session Expired', async () => {
      const router = surface.router();
      const session = makeSession();
      const state = await begin(surface, router, session);
      const denied = await call(router, 'get', surface.callback, { error: 'access_denied', state }, session);
      assert.equal(denied.statusCode, 400);
      assert.match(denied.body, /cancelled/, 'a live state with access_denied still says cancelled');
      assert.equal(session.oauthState, undefined);
      assert.ok(isExpired(await call(router, 'get', surface.callback, goodQuery(surface, state), session)));
    });

    test('single use: after a failed exchange, the same state is Session Expired', async () => {
      const router = surface.router();
      const session = makeSession();
      const state = await begin(surface, router, session);
      if (surface === jira) stubJira({ exchangeFails: true });
      const failed = await call(router, 'get', surface.callback, { code: 'bad', state }, session);
      assert.equal(failed.statusCode, 400);
      assert.match(failed.body, /Authentication Failed/);
      assert.equal(session.oauthState, undefined);
      if (surface === jira) stubJira();
      assert.ok(isExpired(await call(router, 'get', surface.callback, goodQuery(surface, state), session)));
    });

    test('provider text last: ?error= with a wrong state, or with no session state, never reaches the page', async () => {
      const router = surface.router();
      const wrong = makeSession();
      await begin(surface, router, wrong);
      const a = await call(router, 'get', surface.callback, { error: '<script>x-marker</script>', state: 'wrong' }, wrong);
      assert.ok(isExpired(a));
      assert.doesNotMatch(a.body, /x-marker/);
      assert.equal(wrong.oauthState, undefined, 'the failed check consumed the live nonce');

      const none = await call(router, 'get', surface.callback, { error: 'x-marker' }, makeSession());
      assert.ok(isExpired(none), `${none.statusCode}`);
      assert.doesNotMatch(none.body, /x-marker/);
    });
  });
}

describe('account-conflict 409 consumes the nonce (Linear, Jira)', () => {
  // A live session on account A adds a source whose identity account B already owns, not freshly authenticated: the
  // re-auth 409. Add-source, because a mode:new login regenerates the session and would wipe the nonce anyway.
  for (const surface of [linear, jira]) {
    test(`${surface.name}: after the conflict 409, the same state is Session Expired`, async () => {
      stubJira();
      const s = stores();
      const a = await s.accountStore.createAccount();
      const b = await s.accountStore.createAccount();
      if (surface === linear) await s.accountStore.linkIdentity(b._id, 'linear', 'viewer-1', {});
      else await s.accountStore.linkIdentity(b._id, 'jira', 'atlassian-acct-1', {});
      const router = surface.router(s);
      const session = makeSession({ accountId: a._id, workspaces: [{ id: 'ws-1', urlKey: 'home', provider: 'local', bindings: [] }], activeWorkspaceId: 'ws-1' });
      const state = await begin(surface, router, session, { mode: 'add-source', workspace: 'home' });
      const conflict = await call(router, 'get', surface.callback, goodQuery(surface, state), session);
      assert.equal(conflict.statusCode, 409, (conflict.body?.match(/<title>[^<]*|error-message">[^<]*/g) || []).join(" "));
      assert.equal(session.oauthState, undefined);
      assert.ok(isExpired(await call(router, 'get', surface.callback, goodQuery(surface, state), session)));
    });
  }
});

describe('GitHub: every late exit leaves no live nonce (keepIntent keeps "Try again" an add-source)', () => {
  const EXITS = [
    { name: 'completeAuth 400', query: { code: 'bad' }, provider: {}, status: 400 },
    { name: 'fetchViewer 400', query: { code: 'c' }, provider: { fetchViewer: async () => { throw new Error('viewer down'); } }, status: 400 },
    { name: 'listReboundable 500', query: { code: 'c' }, provider: { listReboundableRepos: async () => { throw new Error('list down'); } }, status: 500 },
    { name: 'beginInstall 503', query: { code: 'c' }, provider: { listReboundableRepos: async () => [], beginInstall: () => { throw new Error('bad key'); } }, status: 503 },
    { name: 'install branch: completeInstallation (mint) 400', query: { code: 'c', installation_id: 'bad', setup_action: 'install' }, provider: {}, status: 400 },
    { name: 'install branch: installation not accessible 400', query: { code: 'c', installation_id: '12345', setup_action: 'install' }, provider: {}, status: 400 },
  ];
  for (const exit of EXITS) {
    test(exit.name, async () => {
      const s = stores();
      const router = github.router(s, githubProvider(exit.provider));
      const session = makeSession({ workspaces: [{ id: 'ws-1', urlKey: 'acme', provider: 'linear', bindings: [] }] });
      const state = await begin(github, router, session, { mode: 'add-source', workspace: 'acme' });
      const res = await call(router, 'get', github.callback, { ...exit.query, state }, session);
      assert.equal(res.statusCode, exit.status, res.body?.slice(0, 200));
      assert.equal(session.oauthState, undefined, 'no live nonce after the exit');
      assert.equal(session.oauthStateAt, undefined);
      if (exit.status !== 503) {
        assert.match(res.body, /<form method="post" action="\/auth\/github\?mode=add-source&(amp;)?workspace=acme"/, '"Try again" keeps the add-source target');
      }
      // The same state again, with a provider that would succeed: refused.
      const replay = await call(github.router(s), 'get', github.callback, { code: 'c', state }, session);
      assert.ok(isExpired(replay));
      assert.match(replay.body, /<form method="post" action="\/auth\/github\?mode=add-source&(amp;)?workspace=acme"/, 'Session Expired "Try again" too');
    });
  }
});

describe('GitHub first-time connect: the same nonce, re-armed only after beginInstall', () => {
  const firstTime = () => githubProvider({ listReboundableRepos: async () => [] });

  test('no installations -> install URL with the same nonce; the return completes; replay refused', async () => {
    const s = stores();
    const router = github.router(s, firstTime());
    const session = makeSession();
    const state = await begin(github, router, session);
    const stampedAt = session.oauthStateAt;

    const hop = await call(router, 'get', github.callback, { code: 'c1', state }, session);
    assert.equal(hop.redirectedTo, `https://github.com/apps/my-app/installations/new?state=${state}`);
    assert.equal(session.oauthState, state, 're-armed with the same nonce');
    assert.equal(session.oauthStateAt, stampedAt, 'and the ORIGINAL begin stamp');

    const back = await call(router, 'get', github.callback, { code: 'c2', installation_id: '99', setup_action: 'install', state }, session);
    assert.equal(back.statusCode, 200, back.body?.slice(0, 200));
    assert.match(back.body, /github-repo-form/);
    assert.equal(session.oauthState, undefined);
    assert.ok(isExpired(await call(router, 'get', github.callback, { code: 'c3', installation_id: '99', setup_action: 'install', state }, session)));
  });

  for (const [minutes, passes] of [[29, true], [31, false]]) {
    test(`a return ${minutes} minutes from begin ${passes ? 'passes' : 'is refused'}`, async () => {
      const router = github.router(stores(), firstTime());
      const session = makeSession();
      const state = await begin(github, router, session);
      session.oauthStateAt -= 20 * MIN; // 20 minutes pass before the first callback ...
      await call(router, 'get', github.callback, { code: 'c1', state }, session);
      session.oauthStateAt -= (minutes - 20) * MIN; // ... and the rest after it: the age counts from begin, not the re-arm
      const back = await call(router, 'get', github.callback, { code: 'c2', installation_id: '99', setup_action: 'install', state }, session);
      if (passes) assert.match(back.body, /github-repo-form/);
      else assert.ok(isExpired(back));
    });
  }

  test('a beginInstall throw (503) leaves session.oauthState unset', async () => {
    const router = github.router(stores(), githubProvider({ listReboundableRepos: async () => [], beginInstall: () => { throw new Error('bad key'); } }));
    const session = makeSession();
    const state = await begin(github, router, session);
    const res = await call(router, 'get', github.callback, { code: 'c1', state }, session);
    assert.equal(res.statusCode, 503);
    assert.equal(session.oauthState, undefined);
  });
});

describe('Jira: the intent comes back with the state check', () => {
  test('a mode:new callback with a stale add-source intent another provider left ignores it', async () => {
    stubJira();
    const router = jira.router();
    const session = makeSession();
    const state = await begin(jira, router, session, { mode: 'new' });
    // A later round trip of another provider wrote its add-source intent into the same session.
    session.oauthIntent = { mode: 'add-source', provider: 'github', workspaceUrlKey: 'acme' };
    const res = await call(router, 'get', jira.callback, goodQuery(jira, state), session);
    assert.equal(res.statusCode, 200, (res.body?.match(/<title>[^<]*|error-message">[^<]*/g) || []).join(" "));
    assert.match(res.redirectedTo || '', /^\/workspace\/[^/]+\/$/, 'a mode:new login landed in its own workspace, not add-source settings');
    assert.doesNotMatch(res.redirectedTo, /settings/);
  });
});

describe('Linear: the OAuth error table is read own-property only', () => {
  for (const code of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    test(`?error=${code} renders the fallback text`, async () => {
      const router = linear.router();
      const session = makeSession();
      const state = await begin(linear, router, session);
      const res = await call(router, 'get', linear.callback, { error: code, state }, session);
      assert.equal(res.statusCode, 400);
      assert.match(res.body, new RegExp(`Authorization failed: ${code}`));
      assert.doesNotMatch(res.body, /native code|\[object Object\]|function /);
    });
  }
});
