// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4687 (for LIN-4677), finding-b883452c: the per-address budgets on the
 * signed-out doors count in one shared store, so they hold across replicas.
 *
 * On harbour.cat ten `POST /workspace/new` creates in a row from one address
 * all answered 302. That was blamed on replicas each keeping their own count;
 * the real cause was the trust proxy hop count (lib/client-address.js,
 * tests/unit/lin-4687-trust-proxy-hops.test.js), but a shared count still
 * survives restarts and holds if production scales out. Here two apps over one MangoDB database
 * (`tests/fixtures/workspace-new-harness.js` with `replicas: 2`) stand in for
 * two replicas, each with its own limiter and store instance, as `server.js`
 * builds them.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4687-shared-limiter-store.test.js
 */
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import rateLimit, { MemoryStore } from 'express-rate-limit';
import { startWorkspaceNewHarness, fromAddress, HARNESS_SESSION_SECRET } from '../fixtures/workspace-new-harness.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { PROXY_HOPS, viaRailway } from '../fixtures/railway-edge.js';
import { mintFormNonce, WORKSPACE_NEW_NONCE_PURPOSE } from '../../lib/form-nonce.js';
import { createWorkspaceCreationLimiter, createWorkspaceRoutes, WORKSPACE_CREATIONS_PER_HOUR } from '../../routes/workspace.js';
import { createEmailSendLimiter } from '../../routes/email-auth.js';
import { createJiraLinkLimiter, JIRA_LINK_LIMIT } from '../../routes/jira-auth.js';
import { URLKEY_RETRY_TITLE } from '../../lib/workspace-urlkey.js';
import { createHourlyCleanupRun } from '../../lib/hourly-cleanup.js';
import {
  SharedRateLimitStore,
  RATE_LIMIT_HITS_COLLECTION,
  sweepRateLimitHits,
  requireSharedStore,
} from '../../lib/rate-limit-store.js';

const SECRET = HARNESS_SESSION_SECRET;
const NOTHING_MORE = (before) => before;
const HOUR = 60 * 60 * 1000;

let harness;
afterEach(async () => { await harness?.close(); harness = null; });

async function start({ replicas = 2, makeStore } = {}) {
  const clock = { ms: Date.now() };
  harness = await startWorkspaceNewHarness({
    routeOptions: { nonceSecret: SECRET, now: () => clock.ms },
    limiterOptions: { skip: () => false },
    replicas,
    makeStore,
  });
  return { h: harness, clock };
}

function create(h, { replica = 0, address = '203.0.113.7', clock, name = 'Shared' } = {}) {
  const nonce = mintFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, { secret: SECRET, now: clock.ms - 5000 });
  return h.browser(replica).post('/workspace/new', { name, nonce }, { headers: fromAddress(address) });
}

async function quietly(fn) {
  const warn = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args.join(' '));
  try { return { result: await fn(), lines }; } finally { console.warn = warn; }
}

describe('POST /workspace/new: two replicas share one budget (finding-b883452c)', () => {
  test('three creates through each replica from one address: five workspaces and a 429 that writes nothing', async () => {
    const { h, clock } = await start();
    const statuses = [];
    const { lines } = await quietly(async () => {
      for (const replica of [0, 1, 0, 1, 0]) statuses.push((await create(h, { replica, clock })).status);
    });
    assert.deepEqual(statuses, [302, 302, 302, 302, 302]);
    assert.ok(!lines.some(l => l.includes('203.0.113.7')), 'never the address');

    const before = await h.counts();
    const { result: sixth, lines: refusal } = await quietly(() => create(h, { replica: 1, clock }));
    assert.equal(sixth.status, 429, 'the sixth, on the other replica, is refused');
    assert.deepEqual(sixth.setCookie, []);
    assert.equal(sixth.headers['ratelimit-remaining'], '0');
    assert.deepEqual(await h.counts(), NOTHING_MORE(before), 'no account, edge, registry row, seed or session');
    assert.deepEqual(refusal, ['[workspace-new] refused: per-ip-limit']);
    assert.equal(before.accounts, WORKSPACE_CREATIONS_PER_HOUR);
  });

  test('RateLimit-Remaining counts down steadily across replicas (it went 2, 3, 4 on production)', async () => {
    const { h, clock } = await start();
    const remaining = [];
    for (const replica of [0, 1, 0, 1, 0]) remaining.push((await create(h, { replica, clock })).headers['ratelimit-remaining']);
    assert.deepEqual(remaining, ['4', '3', '2', '1', '0']);
  });

  test('simultaneous POSTs through both replicas admit at most five, never more', async () => {
    const { h, clock } = await start();
    const { result } = await quietly(() => Promise.all(
      Array.from({ length: 12 }, (_, i) => create(h, { replica: i % 2, clock, name: `Race ${i}` }))
    ));
    const admitted = result.filter(r => r.status === 302).length;
    assert.ok(admitted <= WORKSPACE_CREATIONS_PER_HOUR, `admitted ${admitted}`);
    assert.ok(result.every(r => r.status === 302 || r.status === 429), result.map(r => r.status).join(','));
    assert.equal((await h.counts()).accounts, admitted, 'every refusal wrote nothing');
    assert.ok(await h.rateLimitHits.countDocuments({}) <= WORKSPACE_CREATIONS_PER_HOUR, 'a refused racer gave its row back');
  });

  test('another address, and the next /64, each keep their own budget; the stored rows hold no address', async () => {
    const { h, clock } = await start();
    for (let i = 0; i < 5; i++) assert.equal((await create(h, { replica: i % 2, clock })).status, 302);
    assert.equal((await quietly(() => create(h, { clock }))).result.status, 429);
    assert.equal((await create(h, { replica: 1, address: '198.51.100.20', clock })).status, 302);
    for (let i = 1; i <= 5; i++) assert.equal((await create(h, { replica: i % 2, address: `2001:db8:0:7::${i}`, clock })).status, 302);
    assert.equal((await quietly(() => create(h, { address: '2001:db8:0:7:ffff::1', clock }))).result.status, 429, 'one /64 is one key');
    assert.equal((await create(h, { address: '2001:db8:0:8::1', clock })).status, 302);

    const rows = await h.rateLimitHits.find({}).toArray();
    assert.equal(rows.length, 12);
    const dump = JSON.stringify(rows);
    for (const raw of ['203.0.113.7', '198.51.100.20', '2001:db8', '2001:db8:0:7::']) {
      assert.ok(!dump.includes(raw), `no raw address in the collection: ${raw}`);
    }
    assert.deepEqual(new Set(rows.map(r => r.prefix)), new Set(['workspace-new']));
  });

  test('a store that cannot be reached fails closed: 503 retry page, nothing written, no cookie', async () => {
    class DownStore extends SharedRateLimitStore {
      async increment() { throw new Error('mongo down'); }
    }
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const { h, clock } = await start({
        replicas: 1,
        makeStore: ({ collection }) => new DownStore({ collection, secret: SECRET, prefix: 'workspace-new' }),
      });
      const res = await create(h, { clock });
      assert.equal(res.status, 503);
      assert.match(res.text, new RegExp(URLKEY_RETRY_TITLE));
      assert.deepEqual(res.setCookie, []);
      assert.deepEqual(await h.counts(), { sessions: 0, accounts: 0, edges: 0, registry: 0, seeds: 0 });
      assert.ok(errors.some(l => l.startsWith('[rate-limit] workspace-new: store failed; failing closed')), errors.join('\n'));
      assert.ok(!errors.some(l => l.includes('203.0.113.7')), 'never the address');
    } finally {
      console.error = originalError;
    }
  });
});

describe('no per-process count can be wired', () => {
  test('createWorkspaceRoutes refuses to build without a limiter', () => {
    assert.throws(() => createWorkspaceRoutes({}), /needs a creationLimiter/);
  });

  test('each factory refuses a missing store and the library\'s MemoryStore', () => {
    for (const factory of [createWorkspaceCreationLimiter, createEmailSendLimiter, createJiraLinkLimiter]) {
      assert.throws(() => factory({ skip: () => false }), /needs a shared store/, factory.name);
      assert.throws(() => factory({ skip: () => false, store: new MemoryStore() }), /needs a shared store/, factory.name);
    }
    assert.throws(() => requireSharedStore({ increment() {}, localKeys: true }, 'x'), /needs a shared store/);
  });
});

describe('SharedRateLimitStore', () => {
  const mango = createMangoTmpdir('lin-4687-rate-limit-store-');
  before(() => mango.connect());
  after(() => mango.close());

  /** Two stores over one fresh collection (two replicas), initialised as rateLimit() would. */
  function pair({ limit = 5, windowMs = HOUR, clock = { ms: 1_764_000_000_000 }, prefix = 'p' } = {}) {
    const collection = mango.freshDb().collection(RATE_LIMIT_HITS_COLLECTION);
    const make = () => {
      const store = new SharedRateLimitStore({ collection, secret: 's', prefix, now: () => clock.ms });
      store.init({ limit, windowMs });
      return store;
    };
    return { collection, a: make(), b: make(), clock };
  }

  test('a rolling window, not clock-hour buckets: five at minute 59 and a sixth at minute 61 is refused', async () => {
    const start = Date.UTC(2026, 11, 5, 10, 59, 0);
    const { a, b, clock } = pair({ clock: { ms: start } });
    for (let i = 0; i < 5; i++) {
      clock.ms = start + i * 1000;
      assert.equal((await (i % 2 ? b : a).increment('k')).totalHits, i + 1);
    }
    clock.ms = Date.UTC(2026, 11, 5, 11, 1, 0);
    assert.equal((await a.increment('k')).totalHits, 6, 'over the limit across the hour boundary');
    clock.ms = start + HOUR - 1;
    assert.equal((await b.increment('k')).totalHits, 6, 'still inside the hour of the first');
    clock.ms = start + HOUR;
    assert.equal((await b.increment('k')).totalHits, 5, 'once the first has aged out, one more is allowed');
  });

  test('a refusal at the limit writes nothing, and resetTime is the oldest hit plus the window', async () => {
    const { a, collection, clock } = pair();
    const t0 = clock.ms;
    for (let i = 0; i < 5; i++) { await a.increment('k'); clock.ms += 1000; }
    const refused = await a.increment('k');
    assert.equal(refused.totalHits, 6);
    assert.equal(refused.resetTime.getTime(), t0 + HOUR);
    assert.equal(await collection.countDocuments({}), 5);
  });

  test('concurrent increments through two instances admit at most the limit', async () => {
    const { a, b, collection } = pair();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? b : a).increment('k')));
    const admitted = results.filter(r => r.totalHits <= 5).length;
    assert.ok(admitted <= 5, `admitted ${admitted}`);
    assert.ok(admitted >= 1, 'not a deadlock: someone got in');
    assert.equal(await collection.countDocuments({}), admitted);
  });

  test('prefixes and keys are separate budgets; resetKey and decrement touch only their own', async () => {
    const collection = mango.freshDb().collection(RATE_LIMIT_HITS_COLLECTION);
    const mk = (prefix) => { const s = new SharedRateLimitStore({ collection, secret: 's', prefix }); s.init({ limit: 2, windowMs: HOUR }); return s; };
    const x = mk('x');
    const y = mk('y');
    await x.increment('k'); await x.increment('k');
    assert.equal((await x.increment('k')).totalHits, 3);
    assert.equal((await y.increment('k')).totalHits, 1, 'another prefix is another budget');
    assert.equal((await x.increment('other')).totalHits, 1, 'another key is another budget');
    await x.decrement('k');
    assert.equal((await x.get('k')).totalHits, 1);
    await x.resetKey('k');
    assert.equal((await x.get('k')).totalHits, 0);
    assert.equal((await y.get('k')).totalHits, 1);
    assert.equal((await x.get('other')).totalHits, 1);
  });

  test('the key hash is keyed by the secret: another secret, another hash', () => {
    const collection = mango.freshDb().collection(RATE_LIMIT_HITS_COLLECTION);
    const one = new SharedRateLimitStore({ collection, secret: 'one', prefix: 'p' });
    const two = new SharedRateLimitStore({ collection, secret: 'two', prefix: 'p' });
    assert.notEqual(one.keyHashOf('203.0.113.7'), two.keyHashOf('203.0.113.7'));
    assert.equal(one.keyHashOf('203.0.113.7'), new SharedRateLimitStore({ collection, secret: 'one', prefix: 'p' }).keyHashOf('203.0.113.7'), 'every replica hashes alike');
  });

  test('refuses a function limit (it cannot be known to the store)', () => {
    const store = new SharedRateLimitStore({ collection: mango.freshDb().collection(RATE_LIMIT_HITS_COLLECTION), secret: 's', prefix: 'p' });
    assert.throws(() => rateLimit({ limit: () => 5, store }), /fixed positive integer limit/);
  });

  test('the hourly sweep removes rows past expiresAt and keeps the rest, every prefix at once', async () => {
    const { a, collection, clock } = pair();
    await a.increment('old');
    clock.ms += HOUR + 1;
    await a.increment('new');
    assert.equal(await sweepRateLimitHits({ collection, now: clock.ms }), 1);
    assert.equal(await collection.countDocuments({}), 1);

    const logs = [];
    const noop = { cleanup: async () => 0 };
    const run = createHourlyCleanupRun({
      dispatchQueueStore: noop, freeTierStore: noop, proxyTokenStore: noop, observationSessionsStore: noop,
      harbourFeedbackTokenStore: noop, observerStateStore: noop, observerShadowLogStore: noop, sessionStore: noop,
      consumerHeartbeatStore: noop,
      sweepRateLimitHits: () => sweepRateLimitHits({ collection, now: clock.ms + 2 * HOUR }),
      logger: { log: (m) => logs.push(m), error: (...e) => logs.push(e.join(' ')) },
    });
    await run();
    assert.equal(await collection.countDocuments({}), 0);
    assert.ok(logs.includes('Rate-limit hits cleanup: removed 1 expired hits'), logs.join('\n'));
  });
});

describe('the email-send and Jira-link limiters share their budget across replicas too', () => {
  const mango = createMangoTmpdir('lin-4687-door-limiters-');
  before(() => mango.connect());
  after(() => mango.close());

  /** Two apps (replicas), each with its own limiter from `factory` over one collection. */
  async function replicas(factory, prefix) {
    const collection = mango.freshDb().collection(RATE_LIMIT_HITS_COLLECTION);
    const servers = [];
    for (let i = 0; i < 2; i++) {
      const app = express();
      app.set('trust proxy', PROXY_HOPS);
      app.post('/door', factory({ skip: () => false, store: new SharedRateLimitStore({ collection, secret: SECRET, prefix }) }), (req, res) => res.send('ok'));
      servers.push(await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); }));
    }
    const post = async (i) => (await fetch(`http://127.0.0.1:${servers[i].address().port}/door`, { method: 'POST', headers: { 'X-Forwarded-For': viaRailway('203.0.113.9') } })).status;
    const close = async () => { for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); } };
    return { post, close };
  }

  for (const [label, factory, prefix, limit] of [
    ['email send', createEmailSendLimiter, 'email-send', 10],
    ['Jira link', createJiraLinkLimiter, 'jira-link', JIRA_LINK_LIMIT],
  ]) {
    test(`${label}: ${limit} split across two replicas, then the next on either is 429`, async () => {
      const r = await replicas(factory, prefix);
      try {
        const statuses = [];
        for (let i = 0; i < limit; i++) statuses.push(await r.post(i % 2));
        assert.deepEqual(statuses, Array(limit).fill(200));
        const { result } = await quietly(async () => [await r.post(0), await r.post(1)]);
        assert.deepEqual(result, [429, 429]);
      } finally { await r.close(); }
    });
  }
});
