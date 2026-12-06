// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/pat-session.js — the PAT (Personal Access Token) auto-login
 * middleware, one of the five sign-in paths LIN-1329 wires through
 * `establishAccount`. Extracted from server.js into its own factory precisely
 * so it can be exercised here without a running server.
 *
 * Run with: node --test tests/unit/pat-session.test.js
 */
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { createEnsurePATSession } from '../../lib/pat-session.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { registerProvider } from '../../lib/providers/registry.js';
import { ProviderInterface } from '../../lib/providers/interface.js';
import { createResolverWorld } from './lin-3382-resolver-harness.js';

// A minimal fake Linear provider — the middleware is under test, not the
// network. Registered under 'linear' so getProvider('linear') resolves it.
class FakeLinearProvider extends ProviderInterface {
  constructor() {
    super();
    this.name = 'linear';
  }
  async fetchOrganization() {
    return { id: 'org-1', name: 'Acme', urlKey: 'acme' };
  }
  async fetchViewer() {
    return this.viewer ?? { id: 'viewer-1' };
  }
}

function makeSession(initial = {}) {
  return { ...initial, save(cb) { if (cb) cb(); } };
}

function makeReqRes({ path = '/', session = makeSession(), method = 'GET', headers = {} } = {}) {
  const req = { path, session, method, headers };
  const res = {};
  return { req, res };
}

describe('createEnsurePATSession', () => {
  let dbClient;
  let dbDir;
  let counter = 0;
  let savedPat;
  let fakeLinear;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'pat-session-'));
    dbClient = new MangoClient(dbDir);
    await dbClient.connect();
    fakeLinear = new FakeLinearProvider();
    registerProvider(fakeLinear);
  });

  after(async () => {
    if (dbClient?.close) await dbClient.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    savedPat = process.env.LINEAR_ACCESS_TOKEN;
    process.env.LINEAR_ACCESS_TOKEN = 'lin_api_test';
  });

  afterEach(() => {
    if (fakeLinear) fakeLinear.viewer = undefined;
    if (savedPat === undefined) delete process.env.LINEAR_ACCESS_TOKEN;
    else process.env.LINEAR_ACCESS_TOKEN = savedPat;
  });

  function freshStores() {
    const db = dbClient.db(`acct_${counter++}`);
    return {
      accountStore: new AccountStore({ collection: db.collection('accounts') }),
      accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
      // LIN-3382: the PAT path takes its key from the one resolver (no default).
      resolveWorkspaceUrlKey: createResolverWorld().resolve,
    };
  }

  test('no-op when LINEAR_ACCESS_TOKEN is unset', async () => {
    delete process.env.LINEAR_ACCESS_TOKEN;
    const middleware = createEnsurePATSession(freshStores());
    const { req, res } = makeReqRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.session.workspaces, undefined);
  });

  test('no-op when the session already has workspaces', async () => {
    const middleware = createEnsurePATSession(freshStores());
    const { req, res } = makeReqRes({ session: makeSession({ workspaces: [{ id: 'x' }] }) });
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.session.workspaces.length, 1, 'existing workspace untouched');
  });

  test('creates a PAT workspace and establishes a durable account (LIN-1332: no session.linearUserId)', async () => {
    const middleware = createEnsurePATSession(freshStores());
    const { req, res } = makeReqRes();
    let nextCalled = false;
    await middleware(req, res, () => { nextCalled = true; });

    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.session.workspaces.length, 1);
    const ws = req.session.workspaces[0];
    assert.strictEqual(ws.isPAT, true);
    assert.strictEqual(ws.id, 'org-1');
    assert.strictEqual(req.session.activeWorkspaceId, 'org-1');
    assert.strictEqual(req.session.linearUserId, undefined);
    // LIN-1329: the account seam ran for real.
    assert.ok(req.session.accountId, 'session.accountId set by establishAccount');
  });

  // LIN-4613 (finding-788b3334): the automatic sign-in mints only on a request another site cannot cause, the same
  // allow-list the local sign-in uses (mayStartAutomaticSession, lib/local-sign-in.js).
  describe('cross-site requests never start a PAT session (LIN-4613)', () => {
    const refused = [
      ['a cookieless POST with Sec-Fetch-Site cross-site', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } }],
      ['a cookieless POST with Origin http://evil.example', { method: 'POST', headers: { origin: 'http://evil.example' } }],
      ['a cookieless POST with no fetch metadata', { method: 'POST' }],
      ['a GET with Sec-Fetch-Site cross-site', { method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }],
      ['a GET with Sec-Fetch-Site same-site', { method: 'GET', headers: { 'sec-fetch-site': 'same-site' } }],
    ];
    for (const [name, opts] of refused) {
      test(`${name}: next(), no session minted, no account, no provider call`, async () => {
        let providerCalls = 0;
        const original = fakeLinear.fetchOrganization;
        fakeLinear.fetchOrganization = async (...a) => { providerCalls++; return original.apply(fakeLinear, a); };
        try {
          const middleware = createEnsurePATSession(freshStores());
          const { req, res } = makeReqRes(opts);
          let nextCalled = false;
          await middleware(req, res, () => { nextCalled = true; });
          assert.strictEqual(nextCalled, true);
          assert.strictEqual(providerCalls, 0);
          assert.strictEqual(req.session.workspaces, undefined);
          assert.strictEqual(req.session.accountId, undefined);
        } finally {
          fakeLinear.fetchOrganization = original;
        }
      });
    }

    for (const [name, headers] of [['no Sec-Fetch-Site', {}], ['Sec-Fetch-Site none', { 'sec-fetch-site': 'none' }], ['Sec-Fetch-Site same-origin', { 'sec-fetch-site': 'same-origin' }]]) {
      test(`a GET with ${name} still signs in`, async () => {
        const middleware = createEnsurePATSession(freshStores());
        const { req, res } = makeReqRes({ method: 'GET', headers });
        await middleware(req, res, () => {});
        assert.strictEqual(req.session.workspaces.length, 1);
        assert.ok(req.session.accountId);
      });
    }
  });

  // LIN-4493 (decision 4, John's link-account ruling): a record's `to` can name a
  // person by the name the workspace shows, so every tracker sign-in stores the
  // viewer's display name on the identity. The PAT path is one of them.
  test('LIN-4493: the PAT sign-in stores the viewer name on the linear identity', async () => {
    fakeLinear.viewer = { id: 'viewer-9', name: 'Pat Viewer' };
    const stores = freshStores();
    const { req, res } = makeReqRes();
    await createEnsurePATSession(stores)(req, res, () => {});

    assert.ok(req.session.accountId, 'the account was established');
    const account = await stores.accountStore.getAccount(req.session.accountId);
    const identity = account.identities.find(i => i.provider === 'linear' && i.scope === 'viewer-9');
    assert.ok(identity, 'the linear identity was stored under the viewer id');
    assert.strictEqual(identity.name, 'Pat Viewer');
  });

  describe('LIN-3382: the workspace key comes from the one resolver', () => {
    const run = async stores => {
      const { req, res } = makeReqRes();
      let nextCalled = false;
      await createEnsurePATSession(stores)(req, res, () => { nextCalled = true; });
      return { req, nextCalled };
    };
    const nothingWritten = async (stores, req) => {
      assert.strictEqual(req.session.workspaces, undefined, 'no workspace in the session');
      assert.strictEqual(req.session.activeWorkspaceId, undefined);
      assert.strictEqual(req.session.accountId, undefined);
      assert.strictEqual(await stores.accountStore.collection.countDocuments({}), 0, 'no account written');
      assert.strictEqual(await stores.accountWorkspaceStore.collection.countDocuments({}), 0);
    };

    test('the key is the resolver\'s, asked as the Linear arm with W = org.id', async () => {
      const calls = [];
      const stores = { ...freshStores(), resolveWorkspaceUrlKey: async request => { calls.push(request); return { urlKey: 'resolved-key', source: 'derived' }; } };
      const { req, nextCalled } = await run(stores);
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(req.session.workspaces[0].urlKey, 'resolved-key');
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].arm, 'linear');
      assert.strictEqual(calls[0].workspaceId, 'org-1');
      assert.deepStrictEqual(calls[0].ids, { orgKey: 'acme' });
      assert.deepStrictEqual(calls[0].identity, { provider: 'linear', scope: 'viewer-1' });
    });

    test('a key another account holds is refused: signed-out next(), nothing written', async () => {
      const world = createResolverWorld({ dispatchTokens: [{ urlKey: 'acme', createdBy: 'acct-other' }] });
      const stores = { ...freshStores(), resolveWorkspaceUrlKey: world.resolve };
      const { req, nextCalled } = await run(stores);
      assert.strictEqual(nextCalled, true);
      await nothingWritten(stores, req);
    });

    test('a throwing resolver fails closed the same way', async () => {
      const world = createResolverWorld();
      world.failStores = true;
      const stores = { ...freshStores(), resolveWorkspaceUrlKey: world.resolve };
      const { req, nextCalled } = await run(stores);
      assert.strictEqual(nextCalled, true);
      await nothingWritten(stores, req);
    });

    test('no injected resolver fails closed (there is no default)', async () => {
      const stores = freshStores();
      delete stores.resolveWorkspaceUrlKey;
      const { req, nextCalled } = await run(stores);
      assert.strictEqual(nextCalled, true);
      await nothingWritten(stores, req);
    });
  });

  test('a second PAT session for the SAME viewer.id reuses the SAME account (returning user)', async () => {
    const stores = freshStores();
    const first = makeReqRes();
    await createEnsurePATSession(stores)(first.req, first.res, () => {});
    const second = makeReqRes();
    await createEnsurePATSession(stores)(second.req, second.res, () => {});

    assert.strictEqual(second.req.session.accountId, first.req.session.accountId);
  });

  test('provider failure degrades gracefully: next() still called, no session mutation', async () => {
    class ThrowingProvider extends ProviderInterface {
      constructor() { super(); this.name = 'linear'; }
      async fetchOrganization() { throw new Error('network down'); }
      async fetchViewer() { throw new Error('network down'); }
    }
    registerProvider(new ThrowingProvider());
    try {
      const middleware = createEnsurePATSession(freshStores());
      const { req, res } = makeReqRes();
      let nextCalled = false;
      await middleware(req, res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(req.session.workspaces, undefined);
    } finally {
      registerProvider(new FakeLinearProvider());
    }
  });

  test('LIN-1524 close-out Finding #3 (posture pin): PAT workspace carries no refreshToken, and the factory takes no ownerCredentialStore dependency', async () => {
    // Structural half: the factory's own deps signature has no store param —
    // confirmed by freshStores() below not including one and the middleware
    // still working correctly. Behavioural half: the produced credential has
    // no refreshToken field at all, since a PAT is static/non-expiring and
    // has nothing rotating to persist durably.
    const middleware = createEnsurePATSession(freshStores());
    const { req, res } = makeReqRes();
    await middleware(req, res, () => {});

    const ws = req.session.workspaces[0];
    assert.strictEqual(ws.refreshToken, undefined, 'PAT workspace must not carry a refreshToken');
    assert.strictEqual(ws.tokenExpiresAt, Number.MAX_SAFE_INTEGER, 'PAT never expires');
    const binding = ws.bindings.find(b => b.provider === 'linear' && b.scope === 'org-1');
    assert.strictEqual(binding.credentials.refreshToken, undefined, 'no refreshToken in the binding either — nothing durable to store');
  });

  test('skips auth/test/logout/legal routes even with no session workspaces', async () => {
    const middleware = createEnsurePATSession(freshStores());
    for (const path of ['/auth/linear', '/logout', '/test/set-session', '/privacy', '/terms', '/styleguide']) {
      const { req, res } = makeReqRes({ path });
      let nextCalled = false;
      await middleware(req, res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true, `next() called for ${path}`);
      assert.strictEqual(req.session.workspaces, undefined, `no PAT session created for ${path}`);
    }
  });

  // LIN-3330: a public guest task page under /t/ carries no session, so PAT
  // auto-login must skip it with ZERO provider reads — the predicate is
  // trailing-slash so /test/, /terms and /templates stay unaffected.
  test('skips guest /t/ paths with zero provider reads (LIN-3330)', async () => {
    class CountingPATProvider extends ProviderInterface {
      constructor() { super(); this.name = 'linear'; this.calls = 0; }
      async fetchOrganization() { this.calls++; return { id: 'org-1', name: 'Acme', urlKey: 'acme' }; }
      async fetchViewer() { this.calls++; return { id: 'viewer-1' }; }
    }
    const counting = new CountingPATProvider();
    registerProvider(counting);
    try {
      const middleware = createEnsurePATSession(freshStores());
      const token = 'A'.repeat(43);
      for (const path of ['/t/abc', `/t/${token}`, '/t/', `/t/${token}/state`]) {
        const { req, res } = makeReqRes({ path });
        let nextCalled = false;
        await middleware(req, res, () => { nextCalled = true; });
        assert.strictEqual(nextCalled, true, `next() called for ${path}`);
        assert.strictEqual(req.session.workspaces, undefined, `no PAT session for ${path}`);
      }
      assert.strictEqual(counting.calls, 0, 'PAT never read the provider for a guest path');
      // Negative cases, asserted PER PATH: the trailing slash must not sweep
      // the bare /t in. (LIN-3346: /templates is now exempt, so it is no
      // longer a negative here; /terms and /test/x are skipped as before.)
      const before = counting.calls;
      const { req, res } = makeReqRes({ path: '/t' });
      await middleware(req, res, () => {});
      assert.ok(counting.calls > before, '/t still runs PAT auto-login');
    } finally {
      registerProvider(new FakeLinearProvider());
    }
  });

  // LIN-3344: the Library is a public, session-less surface. PAT auto-login
  // must skip it with ZERO provider reads — proven per path, because a defeated
  // shared counter (`calls > 0` after all negatives) would let an inline
  // `startsWith('/library')` clause sweeping in `/libraryfoo` pass unnoticed.
  test('skips public library paths with zero provider reads (LIN-3344)', async () => {
    class CountingLibraryProvider extends ProviderInterface {
      constructor() { super(); this.name = 'linear'; this.calls = 0; }
      async fetchOrganization() { this.calls++; return { id: 'org-1', name: 'Acme', urlKey: 'acme' }; }
      async fetchViewer() { this.calls++; return { id: 'viewer-1' }; }
    }
    const counting = new CountingLibraryProvider();
    registerProvider(counting);
    try {
      const middleware = createEnsurePATSession(freshStores());
      for (const path of ['/library', '/library/ladder', '/Library/x', '/sitemap.xml']) {
        const { req, res } = makeReqRes({ path });
        let nextCalled = false;
        await middleware(req, res, () => { nextCalled = true; });
        assert.strictEqual(nextCalled, true, `next() called for ${path}`);
        assert.strictEqual(req.session.workspaces, undefined, `no PAT session for ${path}`);
      }
      assert.strictEqual(counting.calls, 0, 'PAT never read the provider for a library path');

      // Negatives, asserted PER PATH: a lookalike must still run auto-login.
      for (const path of ['/libraryfoo', '/librarian']) {
        const before = counting.calls;
        const { req, res } = makeReqRes({ path });
        await middleware(req, res, () => {});
        assert.ok(counting.calls > before, `${path} still runs PAT auto-login`);
      }
    } finally {
      registerProvider(new FakeLinearProvider());
    }
  });

  // LIN-3346: PAT auto-login and token refresh share ONE exemption
  // (isAuthExemptPath). Before this, PAT's own list lacked /kpis, /templates,
  // /archive/:n and every non-lowercase spelling, so a signed-out crawler hit
  // on those minted an operator PAT session (two Linear reads, an account write
  // and a persisted session row). Each path is asserted PER PATH: a shared
  // counter would hide one path that still reads.
  test('skips the public pages /kpis, /templates, /archive/:n and /T/x with zero provider reads (LIN-3346)', async () => {
    class CountingPublicProvider extends ProviderInterface {
      constructor() { super(); this.name = 'linear'; this.calls = 0; }
      async fetchOrganization() { this.calls++; return { id: 'org-1', name: 'Acme', urlKey: 'acme' }; }
      async fetchViewer() { this.calls++; return { id: 'viewer-1' }; }
    }
    const counting = new CountingPublicProvider();
    registerProvider(counting);
    try {
      const middleware = createEnsurePATSession(freshStores());
      for (const path of ['/kpis', '/templates', '/archive/1', '/T/x', '/KPIS/', '/Archive/1/', '/test/x']) {
        const before = counting.calls;
        const { req, res } = makeReqRes({ path });
        let nextCalled = false;
        await middleware(req, res, () => { nextCalled = true; });
        assert.strictEqual(nextCalled, true, `next() called for ${path}`);
        assert.strictEqual(req.session.workspaces, undefined, `no PAT session for ${path}`);
        assert.strictEqual(counting.calls, before, `zero provider reads for ${path}`);
      }
      // Negatives, asserted PER PATH: these must still run PAT auto-login.
      for (const path of ['/', '/swipe', '/archive']) {
        const before = counting.calls;
        const { req, res } = makeReqRes({ path });
        await middleware(req, res, () => {});
        assert.ok(counting.calls > before, `${path} still runs PAT auto-login`);
      }
    } finally {
      registerProvider(new FakeLinearProvider());
    }
  });

  // LIN-1892 (N1): an email-only signed-in session (accountId, zero
  // workspaces) is not a signed-out visitor. Keep the guard if S2 is reverted.
  describe('N1: a signed-in account with zero workspaces is never auto-logged-in (LIN-1892)', () => {
    class CountingLinearProvider extends ProviderInterface {
      constructor() { super(); this.name = 'linear'; this.calls = 0; }
      async fetchOrganization() { this.calls++; return { id: 'org-1', name: 'Acme', urlKey: 'acme' }; }
      async fetchViewer() { this.calls++; return { id: 'viewer-1' }; }
    }
    let counting;
    beforeEach(() => { counting = new CountingLinearProvider(); registerProvider(counting); });
    afterEach(() => { registerProvider(new FakeLinearProvider()); });

    for (const path of ['/', '/account']) {
      for (const initial of [{ accountId: 'A', workspaces: [] }, { accountId: 'A' }]) {
        test(`${path} with ${JSON.stringify(initial)}: next(), no provider call, no workspace, no account write`, async () => {
          const stores = freshStores();
          const session = makeSession(initial);
          const { req, res } = makeReqRes({ path, session });
          let nextCalled = false;
          await createEnsurePATSession(stores)(req, res, () => { nextCalled = true; });

          assert.strictEqual(nextCalled, true);
          assert.strictEqual(counting.calls, 0, 'fetchOrganization/fetchViewer never called');
          assert.deepStrictEqual(req.session.workspaces, initial.workspaces, 'workspaces untouched');
          assert.strictEqual(req.session.accountId, 'A');
          assert.strictEqual(await stores.accountStore.collection.countDocuments({}), 0, 'the account store is unchanged');
          assert.strictEqual(await stores.accountWorkspaceStore.collection.countDocuments({}), 0);
        });
      }
    }

    test('sessions WITHOUT an accountId behave exactly as before: the PAT workspace and account are created', async () => {
      for (const initial of [{}, { workspaces: [] }, { accountId: undefined, workspaces: [] }, { accountId: '' }]) {
        const stores = freshStores();
        const { req, res } = makeReqRes({ session: makeSession(initial) });
        let nextCalled = false;
        await createEnsurePATSession(stores)(req, res, () => { nextCalled = true; });

        assert.strictEqual(nextCalled, true);
        assert.strictEqual(counting.calls > 0, true, `${JSON.stringify(initial)}: PAT auto-login ran`);
        assert.strictEqual(req.session.workspaces.length, 1);
        assert.strictEqual(req.session.workspaces[0].id, 'org-1');
        assert.strictEqual(req.session.activeWorkspaceId, 'org-1');
        assert.ok(req.session.accountId, 'the account seam ran');
        assert.deepStrictEqual(
          Object.keys(req.session).filter(k => typeof req.session[k] !== 'function').sort(),
          ['accountId', 'activeWorkspaceId', 'identityAuthenticatedAt', 'workspaces'],
          'the same session fields as before LIN-1892'
        );
      }
    });
  });
});
