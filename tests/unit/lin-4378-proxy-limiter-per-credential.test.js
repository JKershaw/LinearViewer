// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4378 — witness for proxyLimiter keying on a proven credential.
 *
 * On 8 November one session crawling the proxy used up the 60-a-minute budget
 * for its whole runner host, because `proxyLimiter` (routes/proxy.js) counted
 * per IP address and every session on a host shares one. The fix keys the same
 * limiter on `credential:<sha256(bearer)>` once that bearer has authenticated,
 * and on the client IP otherwise. The limiter still runs BEFORE auth, so a
 * bearer that has never authenticated (a junk one, a bootstrap) is counted
 * against the IP, and a revoked one goes back there on its first 401.
 *
 * These tests drive the real `createProxyRoutes` chain over a real
 * `ProxyTokenStore` (same construction as
 * tests/unit/lin-2944-p3-default-copy-token-limit.test.js). The limiter skips
 * under NODE_ENV=test, so the describe block flips it to 'development'. Its
 * store and the proven-credential record are module scope, so each case uses
 * its own client address via `trust proxy` + Railway's two-entry `X-Forwarded-For`
 * (tests/fixtures/railway-edge.js).
 *
 * H1  two tokens on one address get their own budgets   (red before the fix)
 * H2  rotating junk bearers still hit the IP guard before auth, and a proven
 *     token from that exhausted address still passes      (red before the fix)
 * H3  a revoked token gets a 401, then counts against the IP again
 *
 * LIN-4656 raised the proven credential's budget to 300 a minute
 * (PROXY_CREDENTIAL_RATE_LIMIT) and seeds the proven set from the token store at
 * boot, so a valid token is not stuck in its address's bucket after a restart.
 * The numbers are written out here (60, 300), not imported, so a change to
 * either is a visible change to this witness.
 *
 * H1/W1  a proven token is refused on request 302, RateLimit-Limit 300
 * W2     PROXY_CREDENTIAL_RATE_LIMIT sets the credential budget
 * H2/H3  (W3) unproven callers stay on the address's 60
 * W4     restart: an unseen valid token is refused from an exhausted address
 *        until the store seed; then it has its own 300
 * W5     a seeded token revoked afterwards falls back to the address on its 401
 * W6     the boot seed is bounded, never throws, and drops a late result
 * W8     near the cap the seed keeps the most recently used tokens
 */
process.env.NODE_ENV = 'test';

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { createProxyRoutes, seedProvenCredentials, seedProvenCredentialsAtBoot } from '../../routes/proxy.js';
import { hashHarbourToken } from '../../lib/harbour-token-format.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { PROXY_HOPS, viaRailway } from '../fixtures/railway-edge.js';

const realNodeEnv = process.env.NODE_ENV;
const LIMIT = 60; // the address budget (PROXY_IP_RATE_LIMIT)
const CREDENTIAL_LIMIT = 300; // the proven credential's default budget (LIN-4656)
const PATH = '/api/proxy/agent/status';

const proxyTokenStore = new ProxyTokenStore({ collection: createMockCollection() });

function buildApp() {
  const app = express();
  // server.js sets the same; it is what lets each case pick its own address.
  app.set('trust proxy', PROXY_HOPS);
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore,
    proxyEventStore: { recordEvent: async () => {} },
    agentStatusStore: { listStatus: async () => ({ entries: [], total: 0 }) },
    dispatchQueueStore: {},
    workspaceFromUrl: (req, _res, next) => {
      req.workspace = { urlKey: 'acme', id: 'ws-1', provider: 'local' };
      next();
    },
    getWorkspaceAccessToken: () => null,
    resolveWorkspaceAccess: () => null,
    getWorkspaceOpenRouterKey: async () => null,
    workspacePreferencesStore: {}, freeTierStore: {}
  }));
  return app;
}

async function withServer(fn) {
  const server = buildApp().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const call = async (address, bearer) => {
    const res = await fetch(`http://127.0.0.1:${port}${PATH}`, {
      headers: { 'X-Forwarded-For': viaRailway(address), Authorization: `Bearer ${bearer}` }
    });
    await res.arrayBuffer();
    return { status: res.status, retryAfter: res.headers.get('retry-after'), limit: res.headers.get('ratelimit-limit') };
  };
  try {
    return await fn(call);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const mint = async (label) => proxyTokenStore.createToken('acme', { label, scope: 'read' });
const junk = () => `lhp_${randomBytes(24).toString('hex')}`;

describe('LIN-4378 — proxyLimiter counts per proven credential, per IP otherwise', () => {
  process.env.NODE_ENV = 'development';
  // Hundreds of 401s each log a `[credential-rejected]` line; keep the output readable.
  const realWarn = console.warn;
  console.warn = (...args) => { if (!String(args[0]).startsWith('[credential-rejected]')) realWarn(...args); };
  after(() => {
    console.warn = realWarn;
    if (realNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = realNodeEnv;
  });

  test('H1/W1: two tokens on one address each get their own budget of 300', async () => {
    const a = await mint('session-a');
    const b = await mint('session-b');
    await withServer(async (call) => {
      const address = '10.78.0.1';
      const statuses = [];
      let refused = null;
      for (let i = 0; i < CREDENTIAL_LIMIT + 5 && !refused; i++) {
        const r = await call(address, a.token);
        statuses.push(r.status);
        if (r.status === 429) refused = r;
      }
      assert.ok(refused, `token A was never limited (statuses ${statuses.join(',')})`);
      assert.ok(Number(refused.retryAfter) > 0 && Number(refused.retryAfter) <= 60,
        `a limiter 429 carries a Retry-After of at most the window (got ${refused.retryAfter})`);
      assert.equal(refused.limit, String(CREDENTIAL_LIMIT), 'the 429 carries the credential budget as RateLimit-Limit');

      const other = await call(address, b.token);
      assert.equal(other.status, 200, `token B on the same address must not be limited by A (got ${other.status})`);
      const again = await call(address, b.token);
      assert.equal(again.status, 200, 'B keeps answering from its own budget');

      // A's first request is counted against the address (it was not yet proven);
      // its next 300 against its own credential. The 302nd is refused.
      assert.equal(statuses.length, CREDENTIAL_LIMIT + 2, `A's first 429 came at request #${statuses.length}`);
    });
  });

  test('H2: rotating junk bearers are refused before auth; a proven token still passes', async () => {
    const proven = await mint('session-proven');
    await withServer(async (call) => {
      assert.equal((await call('10.78.0.20', proven.token)).status, 200, 'the token proves itself from another address');

      const address = '10.78.0.2';
      const statuses = [];
      for (let i = 0; i < LIMIT + 1; i++) statuses.push((await call(address, junk())).status);
      assert.deepEqual(statuses.slice(0, LIMIT), Array(LIMIT).fill(401), 'the first 60 junk bearers reach auth and are rejected');
      assert.equal(statuses[LIMIT], 429, 'the 61st junk bearer is refused by the limiter, before auth: a fresh bearer buys no fresh budget');
      const capped = await call(address, junk());
      assert.equal(capped.status, 429);
      assert.equal(capped.limit, String(LIMIT), 'a junk bearer is on the address budget of 60, never the credential one');

      const ok = await call(address, proven.token);
      assert.equal(ok.status, 200, `a proven token is not limited by its address's junk traffic (got ${ok.status})`);
    });
  });

  test('H3: a revoked token gets a 401, then counts against the address again', async () => {
    const revoked = await mint('session-revoked');
    await withServer(async (call) => {
      assert.equal((await call('10.78.0.30', revoked.token)).status, 200, 'the token proves itself from another address');
      assert.equal(await proxyTokenStore.revokeToken('acme', revoked.tokenId), true);

      const address = '10.78.0.3';
      const first = await call(address, revoked.token);
      assert.equal(first.status, 401, 'the revoked token is rejected by auth');

      const statuses = [];
      for (let i = 0; i < LIMIT; i++) statuses.push((await call(address, revoked.token)).status);
      assert.deepEqual(statuses, Array(LIMIT).fill(401), 'after its 401 the revoked token draws on the address budget (60 more)');
      assert.equal((await call(address, junk())).status, 429, 'the address is now exhausted, so a junk bearer is refused');
      const last = await call(address, revoked.token);
      assert.equal(last.status, 429, 'and so is the revoked token');
      assert.equal(last.limit, String(LIMIT), 'on the address budget of 60');
    });
  });

  test('W3: a never-seen well-formed token counts against the address at 60', async () => {
    const unseen = await mint('session-unseen');
    await withServer(async (call) => {
      const address = '10.78.0.5';
      const first = await call(address, unseen.token);
      assert.equal(first.status, 200);
      assert.equal(first.limit, String(LIMIT), 'its first request is on the address budget');
    });
  });

  test('W2: PROXY_CREDENTIAL_RATE_LIMIT sets the credential budget', async () => {
    const t = await mint('session-env');
    const prior = process.env.PROXY_CREDENTIAL_RATE_LIMIT;
    process.env.PROXY_CREDENTIAL_RATE_LIMIT = '5';
    try {
      await withServer(async (call) => {
        const address = '10.78.0.6';
        const statuses = [];
        let refused = null;
        for (let i = 0; i < 20 && !refused; i++) {
          const r = await call(address, t.token);
          statuses.push(r.status);
          if (r.status === 429) refused = r;
        }
        assert.ok(refused, `never limited (statuses ${statuses.join(',')})`);
        assert.equal(statuses.length, 7, '1 against the address, then 5 on the credential; the 7th is refused');
        assert.equal(refused.limit, '5');
      });
    } finally {
      if (prior === undefined) delete process.env.PROXY_CREDENTIAL_RATE_LIMIT;
      else process.env.PROXY_CREDENTIAL_RATE_LIMIT = prior;
    }
  });

  test('W4: after a restart a valid token is refused from a busy address until the store seed; then it has its own budget', async () => {
    // Minted but never sent through this process: the state of every token after a restart.
    const survivor = await mint('session-survivor');
    await withServer(async (call) => {
      const address = '10.78.0.7';
      for (let i = 0; i < LIMIT; i++) await call(address, junk());
      const before = await call(address, survivor.token);
      assert.equal(before.status, 429, 'unseeded, the valid token shares the exhausted address bucket and never reaches auth');

      const result = await seedProvenCredentialsAtBoot({ proxyTokenStore, log: () => {} });
      assert.ok(result.seeded >= 1, `the seed read the store (${JSON.stringify(result)})`);

      const after = await call(address, survivor.token);
      assert.equal(after.status, 200, `seeded, it is served from its own budget (got ${after.status})`);
      assert.equal(after.limit, String(CREDENTIAL_LIMIT), 'on the credential budget');
    });
  });

  test('W5: a seeded token revoked afterwards gets a 401 and falls back to the address', async () => {
    const t = await mint('session-seeded-then-revoked');
    await withServer(async (call) => {
      seedProvenCredentials([hashHarbourToken(t.token)]);
      assert.equal(await proxyTokenStore.revokeToken('acme', t.tokenId), true);

      const address = '10.78.0.8';
      for (let i = 0; i < LIMIT - 1; i++) await call(address, junk());
      const first = await call(address, t.token);
      assert.equal(first.status, 401, 'the revoked token reaches auth on its seeded budget once, and is rejected');
      assert.equal(first.limit, String(CREDENTIAL_LIMIT));
      // The address has 59 junk hits; the revoked token's next request is the 60th.
      assert.equal((await call(address, t.token)).status, 401, 'after its 401 it draws on the address (hit 60)');
      const refused = await call(address, t.token);
      assert.equal(refused.status, 429, 'and is refused with the address once it is exhausted');
      assert.equal(refused.limit, String(LIMIT));
    });
  });

  test('W6: the boot seed is bounded, never throws, and drops a result that arrives late', async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      const failed = await seedProvenCredentialsAtBoot({
        proxyTokenStore: { listReusableTokenHashes: async () => { throw new Error('store down'); } }, log: () => {}
      });
      assert.equal(failed.seeded, 0);
      assert.match(failed.error, /store down/);

      const sync = await seedProvenCredentialsAtBoot({
        proxyTokenStore: { listReusableTokenHashes: () => { throw new Error('sync throw'); } }, log: () => {}
      });
      assert.match(sync.error, /sync throw/, 'a synchronous throw is caught too');

      const late = await mint('session-late-seed');
      const started = Date.now();
      const hung = await seedProvenCredentialsAtBoot({
        proxyTokenStore: { listReusableTokenHashes: () => new Promise(resolve => setTimeout(() => resolve([hashHarbourToken(late.token)]), 150)) },
        timeoutMs: 30, log: () => {}
      });
      assert.match(hung.error, /timed out/);
      assert.ok(Date.now() - started < 140, 'boot waits only the bound, not for the store');
      await new Promise(resolve => setTimeout(resolve, 200)); // let the late result arrive

      await withServer(async (call) => {
        const address = '10.78.0.9';
        for (let i = 0; i < LIMIT; i++) await call(address, junk());
        assert.equal((await call(address, late.token)).status, 429, 'a result that arrived after the timeout seeded nothing');
      });
    } finally {
      console.warn = warn;
    }
  });

  // Last: it fills the module-scope proven set to its cap.
  test('W8: near the cap the seed keeps the most recently used, drops the least', async () => {
    const recent = await mint('session-recent');
    const stale = await mint('session-stale');
    const fillers = Array.from({ length: 9999 }, (_, i) => `filler-${i}`);
    // Most recently used first, as the store answers: recent, 9999 fillers, stale (10001 in all).
    seedProvenCredentials([hashHarbourToken(recent.token), ...fillers, hashHarbourToken(stale.token)]);
    await withServer(async (call) => {
      const address = '10.78.0.10';
      for (let i = 0; i < LIMIT; i++) await call(address, junk());
      assert.equal((await call(address, recent.token)).status, 200, 'the most recently used token kept its place');
      assert.equal((await call(address, stale.token)).status, 429, 'the least recently used one was dropped at the cap');
    });
  });
});
