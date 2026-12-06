// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4656 — the proxy limiter's numbers, the boot seed's set, and what agents
 * are told.
 *
 * W2  `proxyCredentialRateLimit()` takes only a positive integer from
 *     PROXY_CREDENTIAL_RATE_LIMIT; anything else is 300, never 0.
 * W5  `ProxyTokenStore.listReusableTokenHashes` is exactly the tokens
 *     `validateToken` accepts that are not single-use, most recently used first.
 * W7  the instructions catalog and the kickoff prompts state the limits the code
 *     enforces, and no longer the old 60-per-token figure.
 *
 * The route-level witnesses (W1, W3, W4, the revoked-after-seed case, W6) are in
 * tests/unit/lin-4378-proxy-limiter-per-credential.test.js.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { hashHarbourToken } from '../../lib/harbour-token-format.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import {
  PROXY_IP_RATE_LIMIT, DEFAULT_PROXY_CREDENTIAL_RATE_LIMIT, proxyCredentialRateLimit,
  proxyRateLimitWords, proxyRateLimitShort
} from '../../lib/proxy-rate-limits.js';
import { buildInstructions } from '../../lib/proxy-instructions.js';
import { buildAutopilotKickoff, AUTOPILOT_VARIANTS } from '../../lib/prompts/autopilot-kickoff.js';
import { buildFlightCompanionKickoff } from '../../lib/prompts/flight-companion-kickoff.js';

function withEnv(value, fn) {
  const prior = process.env.PROXY_CREDENTIAL_RATE_LIMIT;
  if (value === undefined) delete process.env.PROXY_CREDENTIAL_RATE_LIMIT;
  else process.env.PROXY_CREDENTIAL_RATE_LIMIT = value;
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    return fn(warnings);
  } finally {
    console.warn = warn;
    if (prior === undefined) delete process.env.PROXY_CREDENTIAL_RATE_LIMIT;
    else process.env.PROXY_CREDENTIAL_RATE_LIMIT = prior;
  }
}

describe('W2: PROXY_CREDENTIAL_RATE_LIMIT', () => {
  test('the defaults are 60 per address and 300 per proven credential', () => {
    assert.equal(PROXY_IP_RATE_LIMIT, 60);
    assert.equal(DEFAULT_PROXY_CREDENTIAL_RATE_LIMIT, 300);
    withEnv(undefined, (warnings) => {
      assert.equal(proxyCredentialRateLimit(), 300);
      assert.deepEqual(warnings, [], 'unset is not a mistake');
    });
  });

  test('a positive integer is taken, read on every call', () => {
    withEnv('5', () => assert.equal(proxyCredentialRateLimit(), 5));
    withEnv(' 1200 ', () => assert.equal(proxyCredentialRateLimit(), 1200));
  });

  for (const bad of ['0', '-3', 'abc', '2.5', '', '1e3', '05', '99999999999999999999']) {
    test(`${JSON.stringify(bad)} gives 300 and a warning, never 0`, () => {
      withEnv(bad, (warnings) => {
        assert.equal(proxyCredentialRateLimit(), 300);
        assert.equal(warnings.length, 1, 'warns once for a bad value');
        assert.match(warnings[0], /PROXY_CREDENTIAL_RATE_LIMIT/);
        proxyCredentialRateLimit();
        assert.equal(warnings.length, 1, 'and not again for the same value');
      });
    });
  }
});

describe('W5: the boot seed is exactly the valid, reusable tokens', () => {
  test('matches validateToken minus single-use, most recently used first', async () => {
    const collection = createMockCollection();
    const store = new ProxyTokenStore({ collection });
    const live = await store.createToken('acme', { label: 'live', scope: 'read' });
    const noExpiry = await store.createToken('acme', { label: 'no-expiry', scope: 'read' });
    const otherWorkspace = await store.createToken('other', { label: 'other', scope: 'readWrite' });
    const bootstrap = await store.createToken('acme', { label: 'boot', scope: 'read', kind: 'bootstrap', createdBy: 'acct-1' });
    const expired = await store.createToken('acme', { label: 'expired', scope: 'read' });
    const singleFresh = await store.createToken('acme', { label: 'single-fresh', scope: 'read', singleUse: true });
    const singleSpent = await store.createToken('acme', { label: 'single-spent', scope: 'read', singleUse: true });
    await collection.updateOne({ _id: singleSpent.tokenId }, { $set: { consumed: true } });
    const revoked = await store.createToken('acme', { label: 'revoked', scope: 'read' });
    assert.equal(await store.revokeToken('acme', revoked.tokenId), true);
    // A legacy row: no `kind`, which validateToken treats as standard.
    const legacy = await store.createToken('acme', { label: 'legacy', scope: 'read' });
    await collection.updateOne({ _id: legacy.tokenId }, { $set: { kind: undefined } });

    // Row states are set after the last mint: every mint runs cleanup(), which
    // would delete the expired row (and, through the mock collection's
    // `{$lt, $ne: null}` match, a null expiresAt too) before the seed read it.
    await collection.updateOne({ _id: noExpiry.tokenId }, { $set: { expiresAt: null } });
    await collection.updateOne({ _id: expired.tokenId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    // A bootstrap row is single-use at mint; clear the flag so the kind check is
    // witnessed on its own, not hidden behind the single-use one.
    await collection.updateOne({ _id: bootstrap.tokenId }, { $set: { singleUse: false } });

    // Recency: live used most recently, then legacy; the rest by creation.
    await collection.updateOne({ _id: live.tokenId }, { $set: { lastUsedAt: new Date(Date.now() + 2000) } });
    await collection.updateOne({ _id: legacy.tokenId }, { $set: { lastUsedAt: new Date(Date.now() + 1000) } });

    const seeded = await store.listReusableTokenHashes();

    const all = [live, noExpiry, otherWorkspace, bootstrap, expired, singleFresh, singleSpent, revoked, legacy];
    const expected = new Set();
    for (const t of all) {
      const v = await store.validateToken(t.token, { touch: false });
      if (v && !v.singleUse) expected.add(hashHarbourToken(t.token));
    }
    assert.deepEqual(new Set(seeded), expected, 'the seed is the set validateToken accepts, minus single-use');
    assert.equal(seeded.length, expected.size, 'no duplicates');
    assert.deepEqual(new Set(seeded), new Set([live, noExpiry, otherWorkspace, legacy].map(t => hashHarbourToken(t.token))));
    assert.deepEqual(seeded.slice(0, 2), [hashHarbourToken(live.token), hashHarbourToken(legacy.token)], 'most recently used first');

    assert.equal((await store.listReusableTokenHashes({ limit: 1 })).length, 1, 'the limit bounds it');
  });

  test('a store failure throws, for the boot caller to log', async () => {
    const store = new ProxyTokenStore({ collection: { find: () => ({ toArray: async () => { throw new Error('down'); } }) } });
    await assert.rejects(store.listReusableTokenHashes(), /down/);
  });
});

describe('W7: what agents are told matches the limits enforced', () => {
  const STALE = [/60 ?requests\/minute per token/, /60\/min per token/, /60 req\/min/, /max 60 requests/, /60 requests per minute per token/, /general 60\/min/];
  function assertCurrent(name, text) {
    for (const stale of STALE) assert.ok(!stale.test(text), `${name} still carries ${stale}`);
  }

  test('the instructions catalog states both budgets from the code', () => {
    for (const scope of ['read', 'readWrite']) {
      const text = buildInstructions({ baseUrl: 'https://h.example', scope });
      assertCurrent(`instructions (${scope})`, text);
      assert.ok(text.includes(proxyRateLimitWords()), 'the rate-limit note');
      assert.ok(text.includes(`429 - Rate limited (${proxyRateLimitShort()})`), 'the 429 row');
      assert.ok(text.includes(`rate-limited (${proxyRateLimitShort()};`), 'the scope paragraph');
    }
  });

  test('the kickoff prompts state both budgets from the code', () => {
    for (const variant of AUTOPILOT_VARIANTS) {
      for (const standalone of [false, true]) {
        const text = buildAutopilotKickoff({ baseUrl: 'https://h.example', variant, standalone });
        assertCurrent(`autopilot kickoff (${variant}, standalone ${standalone})`, text);
        assert.ok(text.includes(proxyRateLimitWords()), `autopilot kickoff (${variant}, standalone ${standalone}) states the limit`);
      }
    }
    const fc = buildFlightCompanionKickoff({ baseUrl: 'https://h.example' });
    assertCurrent('flight companion kickoff', fc);
    assert.ok(fc.includes(proxyRateLimitWords()));
  });

  test('the words follow the env var', () => {
    withEnv('450', () => {
      assert.ok(proxyRateLimitWords().startsWith('450 requests/minute per token'));
      assert.ok(proxyRateLimitWords().includes(`${PROXY_IP_RATE_LIMIT} requests/minute per client address`));
      assert.ok(buildInstructions({ baseUrl: 'https://h.example', scope: 'read' }).includes('450 req/min per token'));
    });
  });
});
