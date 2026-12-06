// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4692 (LIN-4681 piece 2): the Jira OAuth add-source writes its rotating
 * refresh token to the durable store only once the site pick is ACCEPTED, and
 * `POST /auth/jira/link` (the API-token lane) has a per-address limiter.
 *
 * Before: the add-source callback wrote the refresh token durable-first, before
 * the pick, keyed `(session.accountId, urlKey)`. A refused (second source,
 * account conflict, failed identity probe, unknown site) or abandoned
 * add-source left an encrypted refresh token in the store with no binding to
 * read it, and nothing ever removed it. After: the token rides the sealed
 * pending pick (multi-site) or a function argument (single site), and
 * `completeJiraOAuthLink` writes it after the refusals, the identity probe and
 * `establishAccount`, keyed on the pre-canonical `stagingAccountId` that
 * `convertToConnectionBacked` copies from, before that conversion runs.
 *
 * Real MangoDB stores, the real route handlers; only the network is faked.
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { createJiraAuthRoutes, createJiraLinkLimiter, JIRA_LINK_LIMIT, JIRA_LINK_WINDOW_MS } from '../../routes/jira-auth.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { createConnectionRefresher } from '../../lib/connection-credential.js';
import { refreshOwnerCredential } from '../../lib/workspace-token-refresh.js';
import { TokenRefreshError } from '../../lib/token-refresh.js';
import { withResolver } from './lin-3382-resolver-harness.js';
import { openedOwnerRows } from './helpers/stored-credentials.js';
import { seedOAuthState } from '../../lib/oauth-state.js';
import { SharedRateLimitStore, RATE_LIMIT_HITS_COLLECTION } from '../../lib/rate-limit-store.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { PROXY_HOPS, viaRailway } from '../fixtures/railway-edge.js';

const ENV_KEYS = ['JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'JIRA_REDIRECT_URI', 'CONNECTION_BACKED_WRITES'];
const SITE_A = { id: 'cid-a', url: 'https://a.atlassian.net', name: 'A' };
const SITE_B = { id: 'cid-b', url: 'https://b.atlassian.net', name: 'B' };
const SITE_X = { id: 'cid-x', url: 'https://x.atlassian.net', name: 'X' };
const REFRESH = 'R1-rotating';

function getHandler(router, method, path) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path}`);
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

/** A rotating-grant model: a refresh token is accepted once, then spent. */
function grantServer(initial) {
  const live = new Set(initial);
  return async (rt) => {
    if (!live.has(rt)) throw new TokenRefreshError('invalid_grant', 'EXPIRED');
    live.delete(rt);
    const next = `${rt}+`;
    live.add(next);
    return { access_token: `at-${next}`, refresh_token: next, expires_in: 3600 };
  };
}

describe('LIN-4692 — the add-source refresh token is written only after the pick is accepted', () => {
  let dbDir;
  let client;
  let counter = 0;
  let savedEnv;
  const realFetch = globalThis.fetch;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin4692-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    globalThis.fetch = realFetch;
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
    process.env.JIRA_CLIENT_ID = 'cid';
    process.env.JIRA_CLIENT_SECRET = 'secret';
    process.env.JIRA_REDIRECT_URI = 'https://harbour.example/auth/jira/oauth/callback';
    delete process.env.CONNECTION_BACKED_WRITES;
  });
  afterEach(() => {
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    globalThis.fetch = realFetch;
  });

  /**
   * One owner, real stores. `log` records the order of the identity probe and
   * every owner-store write; `onPut` / `onCopy` run at the moment of the call.
   */
  async function world({ validate, hooks = {} } = {}) {
    const db = client.db(`lin4692_${counter++}`);
    const ownerStore = new OwnerCredentialStore({ collection: db.collection('owner-credentials') });
    const connectionStore = new ConnectionStore({ collection: db.collection('connections') });
    const accountStore = new AccountStore({ collection: db.collection('accounts') });
    const accountWorkspaceStore = new AccountWorkspaceStore({ collection: db.collection('account-workspaces') });
    const account = await accountStore.createAccount();
    const log = [];
    const spiedOwner = Object.create(ownerStore);
    for (const name of ['put', 'putByConnection', 'copyToConnection']) {
      const real = ownerStore[name].bind(ownerStore);
      spiedOwner[name] = async (...args) => {
        log.push(name);
        if (hooks[name]) await hooks[name](...args);
        return real(...args);
      };
    }
    const provider = {
      validateCredential: async (cred) => {
        log.push('validateCredential');
        if (validate) return validate(cred);
        return { accountId: 'atl-human', emailAddress: 'a@b.c', displayName: 'A' };
      },
    };
    const router = createJiraAuthRoutes({ ...withResolver(), provider, accountStore, accountWorkspaceStore, ownerCredentialStore: spiedOwner, connectionStore });
    const callbackHandler = getHandler(router, 'get', '/auth/jira/oauth/callback');
    const pickHandler = getHandler(router, 'post', '/auth/jira/oauth/link');

    function session(extraBindings = [], over = {}) {
      return {
        accountId: account._id,
        workspaces: [{
          id: 'ws-1', urlKey: 'acme', provider: 'linear', accessToken: 'lin', credentials: { token: 'lin' },
          bindings: [{ provider: 'linear', scope: 'org-1', credentials: { token: 'lin' } }, ...extraBindings],
        }],
        activeWorkspaceId: 'ws-1',
        save(cb) { cb(null); },
        ...over,
      };
    }

    const run = async (handler, req) => {
      const res = makeRes();
      await handler(req, res);
      return res;
    };

    async function callback(s, sites) {
      globalThis.fetch = async (url) => {
        if (String(url).includes('accessible-resources')) return { ok: true, status: 200, json: async () => sites };
        if (String(url).includes('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'at-1', refresh_token: REFRESH, expires_in: 3600 }) };
        throw new Error(`unstubbed fetch ${url}`);
      };
      seedOAuthState(s, 'nonce', { intent: { mode: 'add-source', provider: 'jira', workspaceUrlKey: 'acme' } });
      return run(callbackHandler, { query: { code: 'c', state: 'nonce' }, session: s });
    }
    const pick = (s, cloudId) => run(pickHandler, { body: { cloudId }, session: s });

    const ownerRows = () => openedOwnerRows(ownerStore.collection);
    return { db, ownerStore, connectionStore, accountStore, account, log, session, callback, pick, ownerRows };
  }

  test('a two-site add-source callback leaves the store empty and the token in the pending pick; the accepted pick writes it exactly once', async () => {
    const w = await world();
    const s = w.session();
    const first = await w.callback(s, [SITE_X, SITE_B]);
    assert.equal(first.statusCode, 200, 'the picker rendered');
    assert.deepEqual(await w.ownerRows(), [], 'nothing durable before the pick');
    assert.equal(s.jiraPending.refreshToken, REFRESH, 'the token waits in the pending pick');

    const res = await w.pick(s, SITE_B.id);
    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body);
    assert.equal(w.log.filter(n => n === 'put').length, 1, 'the staging write ran exactly once');
    assert.ok(w.log.indexOf('put') > w.log.indexOf('validateCredential'), 'and only after the identity probe accepted the pick');
    const rows = await w.ownerRows();
    assert.deepEqual(rows.map(r => [r._id, r.refreshToken]), [[`${w.account._id}::jira::${SITE_B.url}`, REFRESH]], 'one record: the connection-keyed copy (S finalized)');
    assert.equal(s.jiraPending, undefined, 'the pending pick, token included, is consumed');
    assert.ok(!JSON.stringify(s).includes(REFRESH), 'no refresh token left in the session');
  });

  test('an abandoned two-site add-source leaves nothing durable', async () => {
    const w = await world();
    const s = w.session();
    await w.callback(s, [SITE_X, SITE_B]);
    assert.deepEqual(await w.ownerRows(), []);
    assert.equal(await w.connectionStore.collection.countDocuments({}), 0);
  });

  describe('a refused add-source writes nothing durable', () => {
    test('an unknown cloudId at the pick', async () => {
      const w = await world();
      const s = w.session();
      await w.callback(s, [SITE_X, SITE_B]);
      const res = await w.pick(s, 'cid-not-granted');
      assert.equal(res.statusCode, 400);
      assert.deepEqual(await w.ownerRows(), []);
      assert.ok(!JSON.stringify(s).includes(REFRESH), 'and the carried token is dropped with the pick');
    });

    test('a second Jira source refused at the pick (bound in another tab between callback and pick)', async () => {
      const w = await world();
      const s = w.session();
      await w.callback(s, [SITE_X, SITE_B]);
      s.workspaces[0].bindings.push({ provider: 'jira', scope: SITE_A.url, credentials: { token: 'api', email: 'e', tokenExpiresAt: Number.MAX_SAFE_INTEGER } });
      const res = await w.pick(s, SITE_B.id);
      assert.equal(res.statusCode, 409);
      assert.match(res.body, /One source per kind/);
      assert.deepEqual(await w.ownerRows(), []);
      assert.ok(!JSON.stringify(s).includes(REFRESH));
    });

    for (const sites of [[SITE_B], [SITE_X, SITE_B]]) {
      const shape = sites.length === 1 ? 'single-site' : 'two-site';
      test(`an establishAccount conflict (${shape})`, async () => {
        const w = await world();
        const other = await w.accountStore.createAccount();
        await w.accountStore.linkIdentity(other._id, 'jira', 'atl-human', {});
        // LIN-4704: a freshly signed-in live account is offered the join; the refresh token waits in the offer
        // (`pendingMerge`, sealed by field name), and the durable store stays empty until confirm.
        const s = w.session([], { identityAuthenticatedAt: Date.now() });
        const first = await w.callback(s, sites);
        const res = sites.length === 1 ? first : await w.pick(s, SITE_B.id);
        assert.equal(res.statusCode, 409);
        assert.match(res.body, /data-testid="merge-confirm-page"/);
        assert.equal(s.pendingMerge.refreshToken, REFRESH);
        assert.deepEqual(await w.ownerRows(), [], 'no refresh token in the durable store');
        assert.ok(!w.log.includes('put'), 'the staging write never ran');
      });

      test(`a failed identity probe (${shape})`, async () => {
        const w = await world({ validate: async () => { throw new Error('401 from Atlassian'); } });
        const s = w.session();
        const first = await w.callback(s, sites);
        const res = sites.length === 1 ? first : await w.pick(s, SITE_B.id);
        assert.equal(res.statusCode, 400);
        assert.deepEqual(await w.ownerRows(), []);
      });
    }
  });

  test('a single-site grant never puts the refresh token in the session, not even while it is written', async () => {
    let seenAtPut = null;
    let s;
    const w = await world({ hooks: { put: async () => { seenAtPut = JSON.stringify(s); } } });
    s = w.session();
    const res = await w.callback(s, [SITE_B]);
    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body);
    assert.ok(seenAtPut, 'the staging write ran');
    assert.ok(!seenAtPut.includes(REFRESH), 'the session held no refresh token at the moment of the durable write');
    assert.ok(!JSON.stringify(s).includes(REFRESH), 'nor after');
    assert.equal(s.jiraPending, undefined);
  });

  describe('a canonicalized account: the staged record is keyed on the pre-canonical stagingAccountId', () => {
    /**
     * The session holds a MERGED account id; `establishAccount` canonicalizes
     * `session.accountId` before the conversion. The staged record must sit
     * under the pre-canonical id the conversion copies from (`staged`), or the
     * copy finds nothing and the site silently stays legacy, a failure that
     * would only show days later when its access token lapses.
     */
    async function mergedWorld(extra = {}) {
      let s;
      const at = { copy: null };
      const w = await world({
        hooks: {
          copyToConnection: async (accountId, urlKey, provider) => {
            at.copy = { accountId, urlKey, provider, sessionAccountId: s.accountId, staged: (await w.ownerRows()).find(r => r._id === `${accountId}::${urlKey}::jira`) || null };
          },
        },
        ...extra,
      });
      const merged = await w.accountStore.createAccount();
      assert.equal((await w.accountStore.mergeAccounts(w.account._id, merged._id)).ok, true, 'premise: the session account was merged into the canonical one');
      s = w.session([], { accountId: merged._id });
      return { w, s, merged, at };
    }

    for (const sites of [[SITE_B], [SITE_X, SITE_B]]) {
      const shape = sites.length === 1 ? 'single-site' : 'two-site';
      test(`connection-backed (${shape}): the staged record exists under the merged id when the conversion copies it, and the copy refreshes`, async () => {
        const { w, s, merged, at } = await mergedWorld();
        const first = await w.callback(s, sites);
        const res = sites.length === 1 ? first : await w.pick(s, SITE_B.id);
        assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body);
        assert.equal(s.accountId, w.account._id, 'establishAccount canonicalized the session');
        assert.ok(w.log.indexOf('put') > w.log.indexOf('validateCredential'), 'the staging write ran after the pick was accepted');
        assert.ok(at.copy, 'the conversion copied from a staged record');
        assert.equal(at.copy.accountId, merged._id, 'keyed on the pre-canonical stagingAccountId');
        assert.equal(at.copy.staged?.refreshToken, REFRESH, 'and that record held this grant at the moment of the copy');
        const connectionId = `${w.account._id}::jira::${SITE_B.url}`;
        const binding = s.workspaces[0].bindings.find(b => b.provider === 'jira');
        assert.deepEqual(binding, { provider: 'jira', scope: SITE_B.url, connectionId }, 'the site converted, not a silent legacy fallback');
        const refresh = createConnectionRefresher({ connectionStore: w.connectionStore, ownerCredentialStore: w.ownerStore, resolveExchange: () => grantServer([REFRESH]) });
        assert.equal((await refresh(connectionId, w.account._id)).refreshToken, `${REFRESH}+`, 'a refresh from it works');
      });
    }

    test('legacy fallback (CONNECTION_BACKED_WRITES=off): the legacy site refreshes from the staged record', async () => {
      process.env.CONNECTION_BACKED_WRITES = 'off';
      const { w, s, merged } = await mergedWorld();
      await w.callback(s, [SITE_X, SITE_B]);
      assert.deepEqual(await w.ownerRows(), [], 'nothing durable before the pick');
      const res = await w.pick(s, SITE_B.id);
      assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body);
      assert.equal(s.workspaces[0].bindings.find(b => b.provider === 'jira').credentials.authType, 'oauth', 'the site stays legacy');
      const out = await refreshOwnerCredential({ ownerAccountId: merged._id, urlKey: 'acme', provider: 'jira', refreshAccessToken: grantServer([REFRESH]), store: w.ownerStore });
      assert.equal(out.refreshToken, `${REFRESH}+`);
    });
  });
});

describe('LIN-4692 — per-address limiter on POST /auth/jira/link', () => {
  let server;
  let baseUrl;
  let currentApp = null;
  const realFetch = globalThis.fetch;
  // LIN-4687: the limiter counts in the shared store; each limiter gets a fresh database, so a fresh budget.
  const mango = createMangoTmpdir('lin-4692-link-limiter-');
  const sharedLinkLimiter = (options = {}) => createJiraLinkLimiter({
    ...options,
    store: new SharedRateLimitStore({ collection: mango.freshDb().collection(RATE_LIMIT_HITS_COLLECTION), secret: 'lin-4692-secret', prefix: 'jira-link' }),
  });

  before(async () => {
    await mango.connect();
    const root = express();
    root.use((req, res, next) => (currentApp ? currentApp(req, res, next) : next()));
    await new Promise(resolve => { server = root.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    await mango.close();
  });

  /** A signed-in session on workspace `acme`, so every POST reaches the probe. */
  function makeApp({ linkLimiter } = {}) {
    const session = {
      accountId: 'acct-1',
      workspaces: [{ id: 'ws-1', urlKey: 'acme', provider: 'linear', accessToken: 'lin', bindings: [{ provider: 'linear', scope: 'org-1', credentials: { token: 'lin' } }] }],
      activeWorkspaceId: 'ws-1',
      save(cb) { if (cb) cb(null); },
    };
    const probes = [];
    const provider = { validateCredential: async (cred) => { probes.push(cred); throw new Error('bad token'); } };
    const app = express();
    // As server.js sets it in production, so `req.ip` is the client each
    // request names behind Railway's edge hop. Set on THIS app: it is the one
    // handling the request (the root server only delegates to it).
    app.set('trust proxy', PROXY_HOPS);
    app.use(express.urlencoded({ extended: false }));
    app.use((req, _res, next) => { req.session = session; next(); });
    app.use(createJiraAuthRoutes({
      ...withResolver(),
      provider,
      accountStore: { async getAccount(id) { return id ? { _id: id } : null; }, async resolveCanonicalAccountId(id) { return id; } },
      accountWorkspaceStore: { async bindAccountToWorkspace() { return true; } },
      connectionStore: { async readConnectionsByAccountPrefix() { return []; }, async readConnectionById() { return null; } },
      ...(linkLimiter ? { linkLimiter } : {}),
    }));
    return { app, probes };
  }

  async function post(app, address, n = 1) {
    currentApp = app;
    const statuses = [];
    for (let i = 0; i < n; i++) {
      const res = await realFetch(`${baseUrl}/auth/jira/link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': viaRailway(address) },
        body: new URLSearchParams({ email: 'a@b.c', apiToken: `guess-${i}`, site: 'https://acme.atlassian.net', workspace: 'acme' }).toString(),
      });
      await res.text();
      statuses.push(res.status);
    }
    return statuses;
  }

  test('the budget is 10 requests per address per 15 minutes (pinned, not read back from the export)', () => {
    assert.equal(JIRA_LINK_LIMIT, 10);
    assert.equal(JIRA_LINK_WINDOW_MS, 15 * 60 * 1000);
  })

  test(`the ${JIRA_LINK_LIMIT + 1}th POST from one address in the window is 429 and never reaches validateCredential`, async () => {
    const { app, probes } = makeApp({ linkLimiter: sharedLinkLimiter({ skip: () => false }) });
    const first = await post(app, '203.0.113.7', JIRA_LINK_LIMIT);
    assert.deepEqual(first, Array(JIRA_LINK_LIMIT).fill(400), 'the first ten reach the probe (and fail it)');
    assert.equal(probes.length, JIRA_LINK_LIMIT);
    const [eleventh] = await post(app, '203.0.113.7');
    assert.equal(eleventh, 429);
    assert.equal(probes.length, JIRA_LINK_LIMIT, 'the 429 never reached provider.validateCredential');
  });

  test('a different address keeps its own budget', async () => {
    const { app, probes } = makeApp({ linkLimiter: sharedLinkLimiter({ skip: () => false }) });
    await post(app, '203.0.113.7', JIRA_LINK_LIMIT + 1);
    const [other] = await post(app, '198.51.100.9');
    assert.equal(other, 400, 'not 429: another address is not limited');
    assert.equal(probes.length, JIRA_LINK_LIMIT + 1);
  });

  test('with no limiter injected, outside test mode the link is refused (503) before the probe: never a per-process count (LIN-4687)', async () => {
    const saved = process.env.NODE_ENV;
    const errors = [];
    const originalError = console.error;
    process.env.NODE_ENV = 'development';
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const { app, probes } = makeApp();
      assert.deepEqual(await post(app, '203.0.113.7', 2), [503, 503]);
      assert.equal(probes.length, 0, 'the refusal never reached provider.validateCredential');
      assert.ok(errors.some(l => l.includes('[rate-limit] jira-link: no shared limiter injected')), errors.join('\n'));
    } finally {
      console.error = originalError;
      if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved;
    }
  });

  test('the factory refuses to build without a shared store', () => {
    assert.throws(() => createJiraLinkLimiter({ skip: () => false }), /needs a shared store/);
  });

  test('the default limiter is skipped in test mode (e2e links Jira from one address)', async () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const { app, probes } = makeApp();
      const statuses = await post(app, '203.0.113.7', JIRA_LINK_LIMIT + 1);
      assert.ok(!statuses.includes(429));
      assert.equal(probes.length, JIRA_LINK_LIMIT + 1);
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved;
    }
  });
});
