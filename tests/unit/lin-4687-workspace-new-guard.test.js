// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4687 (for LIN-4677): `POST /workspace/new` takes a per-address limiter, a
 * stateless signed form nonce and a cross-site check, and a refused request
 * writes nothing: no account, edge, registry row, seed, session row or cookie.
 *
 * Over real express-session + MangoDB (tests/fixtures/workspace-new-harness.js),
 * speaking HTTP, so "no session row, no Set-Cookie" is the real cookie
 * behaviour, not a fake session's.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4687-workspace-new-guard.test.js
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import { startWorkspaceNewHarness, fromAddress, HARNESS_SESSION_SECRET } from '../fixtures/workspace-new-harness.js';
import {
  mintFormNonce,
  verifyFormNonce,
  WORKSPACE_NEW_NONCE_PURPOSE,
  FORM_NONCE_MAX_AGE_MS,
  FORM_NONCE_KEY_LABEL,
  installFormNonceSecret,
  formNonceSecret,
} from '../../lib/form-nonce.js';
import { WORKSPACE_CREATIONS_PER_HOUR } from '../../routes/workspace.js';
import { createHmac } from 'node:crypto';

const SECRET = HARNESS_SESSION_SECRET;
const NOTHING = { sessions: 0, accounts: 0, edges: 0, registry: 0, seeds: 0 };

function nonceAt(ms, { purpose = WORKSPACE_NEW_NONCE_PURPOSE, secret = SECRET } = {}) {
  return mintFormNonce(purpose, { secret, now: ms });
}

// Capture console.warn lines for one call.
async function capturingWarn(fn) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => lines.push(args.join(' '));
  try { return { result: await fn(), lines }; } finally { console.warn = original; }
}

let harness;
afterEach(async () => { await harness?.close(); harness = null; });

/** A harness whose limiter (on the shared store) never skips and whose nonce clock is `clock.ms`. */
async function start({ clock = { ms: Date.now() }, limiterOptions = { skip: () => false }, replicas = 1, makeStore } = {}) {
  harness = await startWorkspaceNewHarness({
    routeOptions: { nonceSecret: SECRET, now: () => clock.ms },
    limiterOptions,
    replicas,
    makeStore,
  });
  return { harness, clock };
}

async function create(h, { address = '203.0.113.7', nonce, headers = {}, name = 'Guarded' } = {}) {
  const browser = h.browser();
  const form = { name };
  if (nonce !== undefined) form.nonce = nonce;
  return browser.post('/workspace/new', form, { headers: fromAddress(address, headers) });
}

function assertCreated(res) {
  assert.strictEqual(res.status, 302, `expected a create, got ${res.status}: ${res.text.slice(0, 200)}`);
  assert.match(res.location, /^\/workspace\/guarded-[0-9a-f]{8}\/$/);
  assert.ok(res.setCookie.length === 1, 'the create signs the browser in');
}

function assertRefusedWithoutWriting(res, status) {
  assert.strictEqual(res.status, status, `expected ${status}, got ${res.status}: ${res.text.slice(0, 200)}`);
  assert.deepStrictEqual(res.setCookie, [], 'a refusal sets no cookie');
  assert.strictEqual(res.location, null, 'a refusal redirects nowhere');
}

describe('the form nonce (lib/form-nonce.js)', () => {
  const t0 = 1_764_000_000_000;

  test('a fresh nonce verifies for its purpose, with its age', () => {
    const nonce = nonceAt(t0);
    assert.deepStrictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonce, { secret: SECRET, now: t0 + 1500 }), { ok: true, issuedAt: t0, ageMs: 1500 });
  });

  test('two mints in one minute are the same nonce (renders stay byte-identical); a later minute, a later one', () => {
    assert.strictEqual(nonceAt(t0 + 10), nonceAt(t0 + 59_999));
    assert.notStrictEqual(nonceAt(t0), nonceAt(t0 + 60_000));
    assert.deepStrictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonceAt(t0 + 59_999), { secret: SECRET, now: t0 + 60_000 }), { ok: true, issuedAt: t0, ageMs: 60_000 });
  });

  test('two mints give two different nonces, both valid', () => {
    const a = nonceAt(t0);
    const b = nonceAt(t0 + 60_000);
    assert.notStrictEqual(a, b);
    for (const n of [a, b]) assert.strictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, n, { secret: SECRET, now: t0 + 60_010 }).ok, true);
  });

  test('lives at least a day: valid just inside its lifetime, expired just past it', () => {
    assert.ok(FORM_NONCE_MAX_AGE_MS >= 24 * 60 * 60 * 1000, 'a landing page left open overnight still works');
    const nonce = nonceAt(t0);
    assert.strictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonce, { secret: SECRET, now: t0 + FORM_NONCE_MAX_AGE_MS }).ok, true);
    assert.deepStrictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonce, { secret: SECRET, now: t0 + FORM_NONCE_MAX_AGE_MS + 1 }), { ok: false, reason: 'expired' });
  });

  test('refuses missing, malformed, wrong-MAC, future-dated, other-purpose and other-secret nonces', () => {
    const at = { secret: SECRET, now: t0 };
    const good = nonceAt(t0);
    const [time, mac] = good.split('.');
    const flipped = mac.slice(0, -1) + (mac.endsWith('A') ? 'B' : 'A');
    const cases = [
      [undefined, 'missing'],
      ['', 'missing'],
      [['a', 'b'], 'malformed'],
      ['garbled', 'malformed'],
      [`${time}.${mac}x`, 'malformed'],
      [`${time}.${flipped}`, 'mac'],
      [`${Number(time) - 1}.${mac}`, 'mac'],
      [nonceAt(t0 + 60 * 60 * 1000), 'future'],
      [nonceAt(t0, { purpose: 'other-form' }), 'mac'],
      [nonceAt(t0, { secret: 'another-secret' }), 'mac'],
    ];
    for (const [nonce, reason] of cases) {
      assert.deepStrictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonce, at), { ok: false, reason }, `nonce ${JSON.stringify(nonce)}`);
    }
  });

  test('verifies as nothing else: its MAC is not a session-cookie signature or a raw-secret HMAC', () => {
    const nonce = nonceAt(t0);
    const [time, mac] = nonce.split('.');
    // express-session signs the sid as HMAC-SHA256 under the raw secret (cookie-signature).
    const cookieSig = createHmac('sha256', SECRET).update(time).digest().subarray(0, 16).toString('base64url');
    const rawHmac = createHmac('sha256', SECRET).update(`${WORKSPACE_NEW_NONCE_PURPOSE}\n${time}`).digest().subarray(0, 16).toString('base64url');
    assert.notStrictEqual(mac, cookieSig);
    assert.deepStrictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, `${time}.${cookieSig}`, { secret: SECRET, now: t0 }), { ok: false, reason: 'mac' });
    assert.notStrictEqual(mac, rawHmac, 'the key is derived under its own label, not the raw secret');
    assert.ok(FORM_NONCE_KEY_LABEL.length > 0);
    assert.deepStrictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, `${time}.${rawHmac}`, { secret: SECRET, now: t0 }), { ok: false, reason: 'mac' }, 'right shape, refused on its MAC');
  });
});

describe('the installed secret (server.js installs the session secret at boot)', () => {
  test('mint and verify default to the installed secret; uninstalled, a random key of the process\'s own', () => {
    const processKey = formNonceSecret();
    assert.ok(processKey.length >= 32, 'a random process key, not a published default');
    assert.notStrictEqual(processKey, 'dev-secret-change-in-production');
    const previous = installFormNonceSecret('the-session-secret');
    try {
      assert.strictEqual(formNonceSecret(), 'the-session-secret');
      const nonce = mintFormNonce(WORKSPACE_NEW_NONCE_PURPOSE);
      assert.strictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonce, { secret: 'the-session-secret' }).ok, true, 'minted under the installed secret');
      assert.strictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonce, { secret: processKey }).ok, false);
    } finally {
      installFormNonceSecret(previous);
    }
    assert.strictEqual(formNonceSecret(), processKey, 'putting it back restores the process key');
  });

  test('refuses an empty secret', () => {
    assert.throws(() => installFormNonceSecret(''), /non-empty/);
    assert.throws(() => installFormNonceSecret(undefined), /non-empty/);
  });

  test('rendering a page never resolves the secret from the environment, so an ambiguous NODE_ENV cannot make it throw', () => {
    const saved = process.env.NODE_ENV;
    try {
      delete process.env.NODE_ENV;
      assert.match(mintFormNonce(WORKSPACE_NEW_NONCE_PURPOSE), /^\d+\.[A-Za-z0-9_-]{22}$/);
    } finally {
      process.env.NODE_ENV = saved;
    }
  });
});

describe('POST /workspace/new: the nonce is required, and a refusal writes nothing', () => {
  test('a valid nonce creates the workspace (the control)', async () => {
    const { harness: h, clock } = await start();
    const res = await create(h, { nonce: nonceAt(clock.ms - 5000) });
    assertCreated(res);
    const counts = await h.counts();
    assert.strictEqual(counts.accounts, 1);
    assert.strictEqual(counts.edges, 1);
    assert.strictEqual(counts.registry, 1);
    assert.ok(counts.seeds > 0, 'starter seed written');
    assert.strictEqual(counts.sessions, 1);
  });

  for (const [label, nonceOf] of [
    ['no nonce', () => undefined],
    ['a garbled nonce', () => 'not-a-nonce'],
    ['a right-shaped nonce with the wrong MAC', (ms) => `${ms}.${'A'.repeat(22)}`],
    ['an expired nonce', (ms) => nonceAt(ms - FORM_NONCE_MAX_AGE_MS - 1000)],
    ['a future-dated nonce', (ms) => nonceAt(ms + 60 * 60 * 1000)],
    ['another purpose\'s nonce', (ms) => nonceAt(ms, { purpose: 'email-send' })],
    ['a nonce under another secret', (ms) => nonceAt(ms, { secret: 'not-this-server' })],
  ]) {
    test(`${label}: 403, no cookie, nothing written`, async () => {
      const { harness: h, clock } = await start();
      const { result: res, lines } = await capturingWarn(() => create(h, { nonce: nonceOf(clock.ms) }));
      assertRefusedWithoutWriting(res, 403);
      assert.match(res.text, /data-testid="workspace-new-refused"/);
      assert.deepStrictEqual(await h.counts(), NOTHING);
      assert.ok(lines.some(l => /^\[workspace-new\] refused: nonce-/.test(l)), `logs the reason: ${lines}`);
      assert.ok(!lines.some(l => l.includes('203.0.113.7')), 'never the address');
    });
  }
});

describe('POST /workspace/new: a cross-site POST is refused and writes nothing', () => {
  for (const [label, headers] of [
    ['Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
    ['Sec-Fetch-Site: same-site (a sibling subdomain)', { 'Sec-Fetch-Site': 'same-site' }],
    ['Sec-Fetch-Site: none (no page of ours posts this form from an address bar)', { 'Sec-Fetch-Site': 'none' }],
    ['no Sec-Fetch-Site and a foreign Origin', { 'Sec-Fetch-Site': '', Origin: 'https://evil.example' }],
    ['no Sec-Fetch-Site and an opaque Origin', { 'Sec-Fetch-Site': '', Origin: 'null' }],
  ]) {
    test(`${label}, with a valid nonce: 403, no cookie, nothing written`, async () => {
      const { harness: h, clock } = await start();
      const { result: res, lines } = await capturingWarn(() => create(h, { nonce: nonceAt(clock.ms - 5000), headers }));
      assertRefusedWithoutWriting(res, 403);
      assert.match(res.text, /data-testid="workspace-new-refused"/);
      assert.deepStrictEqual(await h.counts(), NOTHING);
      assert.ok(lines.some(l => l === '[workspace-new] refused: cross-site'), `logs the reason: ${lines}`);
    });
  }

  for (const [label, headersOf] of [
    ['Sec-Fetch-Site: same-origin', () => ({ 'Sec-Fetch-Site': 'same-origin' })],
    ['no Sec-Fetch-Site and this server\'s own Origin', (h) => ({ 'Sec-Fetch-Site': '', Origin: h.baseUrl })],
    ['neither header (a non-browser client)', () => ({ 'Sec-Fetch-Site': '' })],
  ]) {
    test(`${label}: passes to the nonce and creates`, async () => {
      const { harness: h, clock } = await start();
      assertCreated(await create(h, { nonce: nonceAt(clock.ms - 5000), headers: headersOf(h) }));
    });
  }
});

describe('POST /workspace/new: five creations per address per hour, then 429 writing nothing', () => {
  test(`the budget is ${WORKSPACE_CREATIONS_PER_HOUR} an hour`, () => {
    assert.strictEqual(WORKSPACE_CREATIONS_PER_HOUR, 5);
  });

  test('six POSTs from one address with valid nonces: five workspaces and a 429; another address then succeeds', async () => {
    const { harness: h, clock } = await start();
    for (let i = 0; i < 5; i++) assertCreated(await create(h, { nonce: nonceAt(clock.ms - 5000) }));
    const before = await h.counts();
    assert.deepStrictEqual({ ...before, seeds: before.seeds > 0 }, { sessions: 5, accounts: 5, edges: 5, registry: 5, seeds: true });

    const { result: sixth, lines } = await capturingWarn(() => create(h, { nonce: nonceAt(clock.ms - 5000) }));
    assertRefusedWithoutWriting(sixth, 429);
    assert.doesNotMatch(sixth.text, /<script/i, 'a plain message');
    assert.match(sixth.text, /Too many workspaces created/);
    assert.deepStrictEqual(await h.counts(), before, 'the 429 wrote no account, edge, registry row, seed or session');
    assert.deepStrictEqual(lines, ['[workspace-new] refused: per-ip-limit'], 'the reason, never the address');

    assertCreated(await create(h, { address: '198.51.100.20', nonce: nonceAt(clock.ms - 5000) }));
  });

  test('IPv6: one /64 is one key; the next /64 has its own budget', async () => {
    const { harness: h, clock } = await start();
    for (let i = 1; i <= 5; i++) assertCreated(await create(h, { address: `2001:db8:0:7::${i}`, nonce: nonceAt(clock.ms - 5000) }));
    const { result } = await capturingWarn(() => create(h, { address: '2001:db8:0:7:ffff:ffff:ffff:ffff', nonce: nonceAt(clock.ms - 5000) }));
    assertRefusedWithoutWriting(result, 429);
    assertCreated(await create(h, { address: '2001:db8:0:8::1', nonce: nonceAt(clock.ms - 5000) }));
  });

  test('a bad-nonce or cross-site flood is refused before the limiter, so it spends none of the budget', async () => {
    const { harness: h, clock } = await start();
    await capturingWarn(async () => {
      for (let i = 0; i < 10; i++) await create(h, { nonce: 'garbled' });
      for (let i = 0; i < 10; i++) await create(h, { nonce: nonceAt(clock.ms - 5000), headers: { 'Sec-Fetch-Site': 'cross-site' } });
    });
    for (let i = 0; i < 5; i++) assertCreated(await create(h, { nonce: nonceAt(clock.ms - 5000) }));
  });

  test('the factory\'s default skip is the one test-relaxation predicate (lib/deployment-mode.js isTestMode)', async () => {
    const saved = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'test';
      const { harness: h, clock } = await start({ limiterOptions: {} });
      for (let i = 0; i < 6; i++) assertCreated(await create(h, { nonce: nonceAt(clock.ms - 5000) }));
      await harness.close(); harness = null;
      process.env.NODE_ENV = 'development';
      const { harness: h2, clock: c2 } = await start({ limiterOptions: {} });
      for (let i = 0; i < 5; i++) assertCreated(await create(h2, { nonce: nonceAt(c2.ms - 5000) }));
      const { result } = await capturingWarn(() => create(h2, { nonce: nonceAt(c2.ms - 5000) }));
      assert.strictEqual(result.status, 429);
    } finally {
      process.env.NODE_ENV = saved;
    }
  });
});
