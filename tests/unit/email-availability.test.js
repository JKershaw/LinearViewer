// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/email-availability.js (LIN-1892 S2 item 1, G2/G3).
 *
 * Email sign-in is on ONLY by an explicit operator choice — `NODE_ENV` alone
 * never turns it on. Every matrix row passes its own env object, with
 * `NODE_ENV` set (or absent) explicitly, so nothing here depends on the
 * runner's own environment.
 *
 * Run with: node --test tests/unit/email-availability.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  resolveEmailTransportKind,
  isEmailSignInAvailable,
  resolvePromptStepMode,
  resolveEmailTransportRefusal,
  resolveEmailLinkOrigin,
  resolveEmailLinkOriginWarning,
} from '../../lib/email-availability.js';
import { createEmailTransport } from '../../lib/email-transport.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = join(__dirname, '../../lib/email-availability.js');

const KEY = 're_test_secret_key_value';
const FROM = 'Harbour <sign-in@example.test>';
const ORIGIN = 'https://harbour.example';

// `NODE_ENV` / email variables → kind, step mode, refused-combination warning.
// The two S2-3 rows (verdict 0def5b66, G3-a) are marked.
const MATRIX = [
  { name: 'unset / none', env: {}, kind: null, step: 'off', warns: false },
  { name: 'development / none', env: { NODE_ENV: 'development' }, kind: null, step: 'off', warns: false },
  { name: 'test / none', env: { NODE_ENV: 'test' }, kind: null, step: 'off', warns: false },
  { name: 'production / none', env: { NODE_ENV: 'production' }, kind: null, step: 'off', warns: false },
  // LIN-4679: a dev/test transport needs a declared mode; an undeclared one is refused, not taken as development.
  { name: 'unset / EMAIL_TRANSPORT=console', env: { EMAIL_TRANSPORT: 'console' }, throws: true },
  { name: 'unset / EMAIL_TRANSPORT=console, EMAIL_PROMPT_STEP=on', env: { EMAIL_TRANSPORT: 'console', EMAIL_PROMPT_STEP: 'on' }, throws: true },
  { name: 'development / EMAIL_TRANSPORT=console, EMAIL_PROMPT_STEP=on', env: { NODE_ENV: 'development', EMAIL_TRANSPORT: 'console', EMAIL_PROMPT_STEP: 'on' }, kind: 'console', step: 'on', warns: false },
  { name: 'development / EMAIL_TRANSPORT=console', env: { NODE_ENV: 'development', EMAIL_TRANSPORT: 'console' }, kind: 'console', step: 'off', warns: false },
  { name: 'production / EMAIL_TRANSPORT=console', env: { NODE_ENV: 'production', EMAIL_TRANSPORT: 'console' }, kind: null, step: 'off', warns: true },
  // Not marked "+ warning" in the plan's matrix, but the rule is one rule: an
  // explicit EMAIL_TRANSPORT the resolver can't honour is named at startup.
  { name: 'development / EMAIL_TRANSPORT=capture', env: { NODE_ENV: 'development', EMAIL_TRANSPORT: 'capture' }, kind: null, step: 'off', warns: true },
  { name: 'unset / EMAIL_TRANSPORT=capture', env: { EMAIL_TRANSPORT: 'capture' }, throws: true },
  { name: 'Production (misspelt) / EMAIL_TRANSPORT=console', env: { NODE_ENV: 'Production', EMAIL_TRANSPORT: 'console' }, throws: true },
  { name: 'test / EMAIL_TRANSPORT=capture', env: { NODE_ENV: 'test', EMAIL_TRANSPORT: 'capture' }, kind: 'capture', step: 'opt-in', warns: false },
  // S2-3 (G3-a): a developer's .env passes these through beside Playwright's
  // command-line EMAIL_TRANSPORT=capture (server.js loads .env under test).
  { name: 'S2-3: test / EMAIL_TRANSPORT=capture + EMAIL_PROMPT_STEP=on', env: { NODE_ENV: 'test', EMAIL_TRANSPORT: 'capture', EMAIL_PROMPT_STEP: 'on' }, kind: 'capture', step: 'opt-in', warns: false },
  { name: 'S2-3: test / EMAIL_TRANSPORT=capture + RESEND_API_KEY + EMAIL_FROM', env: { NODE_ENV: 'test', EMAIL_TRANSPORT: 'capture', RESEND_API_KEY: KEY, EMAIL_FROM: FROM }, kind: 'capture', step: 'opt-in', warns: false },
  { name: 'production / key only', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY }, kind: null, step: 'off', warns: false },
  { name: 'production / from only', env: { NODE_ENV: 'production', EMAIL_FROM: FROM }, kind: null, step: 'off', warns: false },
  // EMAIL_LINK_ORIGIN is required for resend (S2 beat 3 decision: Host-header
  // link poisoning). Without a valid one the door stays off, with a warning.
  { name: 'production / key + from + origin', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_LINK_ORIGIN: ORIGIN }, kind: 'resend', step: 'on', warns: false },
  { name: 'production / key + from, no origin', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM }, kind: null, step: 'off', warns: true },
  { name: 'production / key + from + an invalid origin', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_LINK_ORIGIN: 'harbour.example' }, kind: null, step: 'off', warns: true },
  { name: 'production / key + from + origin + EMAIL_TRANSPORT=resend', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_LINK_ORIGIN: ORIGIN, EMAIL_TRANSPORT: 'resend' }, kind: 'resend', step: 'on', warns: false },
  { name: 'production / key + from + EMAIL_TRANSPORT=resend, no origin', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_TRANSPORT: 'resend' }, kind: null, step: 'off', warns: true },
  { name: 'unset / key + from + origin (self-hosted with a real key)', env: { RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_LINK_ORIGIN: ORIGIN }, kind: 'resend', step: 'on', warns: false },
  { name: 'unset / key + from, no origin (self-hosted)', env: { RESEND_API_KEY: KEY, EMAIL_FROM: FROM }, kind: null, step: 'off', warns: true },
  // LIN-3692: PUBLIC_ORIGIN is the variable, EMAIL_LINK_ORIGIN its alias.
  { name: 'production / key + from + PUBLIC_ORIGIN alone', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, PUBLIC_ORIGIN: ORIGIN }, kind: 'resend', step: 'on', warns: false },
  { name: 'production / key + from + both origins', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, PUBLIC_ORIGIN: ORIGIN, EMAIL_LINK_ORIGIN: 'https://alias.example' }, kind: 'resend', step: 'on', warns: false },
  { name: 'production / key + from + an invalid PUBLIC_ORIGIN (valid alias is not consulted)', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, PUBLIC_ORIGIN: 'harbour.example', EMAIL_LINK_ORIGIN: ORIGIN }, kind: null, step: 'off', warns: true },
  { name: 'unset / origin only', env: { EMAIL_LINK_ORIGIN: ORIGIN }, kind: null, step: 'off', warns: false },
  { name: 'development / EMAIL_TRANSPORT=console + origin', env: { NODE_ENV: 'development', EMAIL_TRANSPORT: 'console', EMAIL_LINK_ORIGIN: ORIGIN }, kind: 'console', step: 'off', warns: false },
  { name: 'production / key + from + EMAIL_TRANSPORT=console', env: { NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_TRANSPORT: 'console' }, kind: null, step: 'off', warns: true },
  { name: 'production / EMAIL_TRANSPORT=resend without key + from', env: { NODE_ENV: 'production', EMAIL_TRANSPORT: 'resend' }, kind: null, step: 'off', warns: true },
  { name: 'unset / EMAIL_PROMPT_STEP=on only', env: { EMAIL_PROMPT_STEP: 'on' }, kind: null, step: 'off', warns: false },
  { name: 'unset / empty-string variables count as unset', env: { EMAIL_TRANSPORT: '', RESEND_API_KEY: '', EMAIL_FROM: '' }, kind: null, step: 'off', warns: false },
  ...[undefined, 'development', 'test', 'production'].map(nodeEnv => ({
    name: `${nodeEnv ?? 'unset'} / EMAIL_TRANSPORT=bogus`,
    env: nodeEnv ? { NODE_ENV: nodeEnv, EMAIL_TRANSPORT: 'bogus' } : { EMAIL_TRANSPORT: 'bogus' },
    kind: null,
    step: 'off',
    warns: true,
  })),
];

describe('email-availability env matrix', () => {
  for (const row of MATRIX) {
    test(row.name, () => {
      const env = Object.freeze({ ...row.env });
      if (row.throws) {
        // LIN-4679: fails closed on an ambiguous mode, at every reader.
        for (const fn of [resolveEmailTransportKind, isEmailSignInAvailable, resolvePromptStepMode, resolveEmailTransportRefusal]) {
          assert.throws(() => fn(env), /NODE_ENV/, fn.name);
        }
        assert.throws(() => createEmailTransport({ env }), /NODE_ENV/, 'createEmailTransport');
        return;
      }
      assert.strictEqual(resolveEmailTransportKind(env), row.kind, 'kind');
      assert.strictEqual(isEmailSignInAvailable(env), row.kind !== null, 'predicate');
      assert.strictEqual(resolvePromptStepMode(env), row.step, 'step mode');

      // The predicate and the transport factory can't disagree (G2: one
      // source of truth behind the transport, the 503s and both CTAs).
      const transport = createEmailTransport({ env, fetchImpl: async () => { throw new Error('no fetch in this test'); } });
      assert.strictEqual(transport !== null, isEmailSignInAvailable(env), 'transport ⇔ predicate');
      if (transport) assert.strictEqual(transport.kind, row.kind);

      const reason = resolveEmailTransportRefusal(env);
      if (row.warns) {
        assert.strictEqual(typeof reason, 'string', 'refused combination has a reason');
        assert.match(reason, /EMAIL_TRANSPORT|EMAIL_LINK_ORIGIN/, 'the reason names the variable');
      } else {
        assert.strictEqual(reason, null, 'no warning');
      }
      // Every refused row names what to set: the transport, or the origin Resend needs.
      if (row.warns && (row.env.RESEND_API_KEY && row.env.EMAIL_FROM && [undefined, 'resend'].includes(row.env.EMAIL_TRANSPORT))) {
        assert.match(reason, /EMAIL_LINK_ORIGIN/);
      }
    });
  }
});

describe('email-availability', () => {
  test('defaults to process.env when called with no argument', () => {
    // Only shape is asserted: the runner's env is not something this test pins.
    assert.ok([null, 'resend', 'console', 'capture'].includes(resolveEmailTransportKind()));
    assert.strictEqual(typeof isEmailSignInAvailable(), 'boolean');
    assert.ok(['on', 'off', 'opt-in'].includes(resolvePromptStepMode()));
  });

  test('NODE_ENV alone never turns email on, whatever its value', () => {
    for (const nodeEnv of [undefined, '', 'development', 'test', 'production', 'staging']) {
      const env = nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv };
      assert.strictEqual(isEmailSignInAvailable(env), false, `NODE_ENV=${nodeEnv}`);
    }
  });

  test('refusal reasons carry no secret and do not echo an unknown value', () => {
    const reasons = [
      resolveEmailTransportRefusal({ NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_TRANSPORT: 'console' }),
      resolveEmailTransportRefusal({ NODE_ENV: 'production', EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: KEY }),
      resolveEmailTransportRefusal({ EMAIL_TRANSPORT: 'hunter2-not-a-transport' }),
    ];
    for (const reason of reasons) {
      assert.strictEqual(typeof reason, 'string');
      assert.ok(!reason.includes(KEY), 'no API key in the reason');
      assert.ok(!reason.includes('hunter2'), 'an unknown value is not echoed');
    }
  });

  test('the source imports only the zero-import deployment-mode leaf (it can never close an import cycle, N6; LIN-4679)', () => {
    const source = readFileSync(SOURCE_PATH, 'utf8');
    const imports = source.match(/^\s*import\b.*$/gm) || [];
    assert.deepStrictEqual(imports.map(l => l.trim()), ["import { isProduction, isTestMode } from './deployment-mode.js';"]);
    assert.doesNotMatch(source, /\bimport\s*\(/);
    assert.doesNotMatch(source, /\brequire\s*\(/);
  });
});

describe('email link origin (Host-header poisoning guard)', () => {
  test('EMAIL_LINK_ORIGIN resolves to a bare http(s) origin, or null', () => {
    assert.strictEqual(resolveEmailLinkOrigin({}), null);
    assert.strictEqual(resolveEmailLinkOrigin({ EMAIL_LINK_ORIGIN: '' }), null);
    assert.strictEqual(resolveEmailLinkOrigin({ EMAIL_LINK_ORIGIN: 'https://harbour.example' }), 'https://harbour.example');
    assert.strictEqual(resolveEmailLinkOrigin({ EMAIL_LINK_ORIGIN: 'https://harbour.example/some/path?q=1' }), 'https://harbour.example', 'path and query dropped');
    assert.strictEqual(resolveEmailLinkOrigin({ EMAIL_LINK_ORIGIN: 'http://localhost:3000' }), 'http://localhost:3000');
    assert.strictEqual(resolveEmailLinkOrigin({ EMAIL_LINK_ORIGIN: 'javascript:alert(1)' }), null);
    assert.strictEqual(resolveEmailLinkOrigin({ EMAIL_LINK_ORIGIN: 'not a url' }), null);
  });

  test('PUBLIC_ORIGIN is read first; the alias applies only when it is unset or empty (LIN-3692)', () => {
    assert.strictEqual(resolveEmailLinkOrigin({ PUBLIC_ORIGIN: 'https://a.example/x?y=1' }), 'https://a.example');
    assert.strictEqual(resolveEmailLinkOrigin({ PUBLIC_ORIGIN: 'https://a.example', EMAIL_LINK_ORIGIN: 'https://b.example' }), 'https://a.example');
    assert.strictEqual(resolveEmailLinkOrigin({ PUBLIC_ORIGIN: '', EMAIL_LINK_ORIGIN: 'https://b.example' }), 'https://b.example');
    assert.strictEqual(resolveEmailLinkOrigin({ EMAIL_LINK_ORIGIN: 'https://b.example' }), 'https://b.example');
    assert.strictEqual(resolveEmailLinkOrigin({ PUBLIC_ORIGIN: 'nope', EMAIL_LINK_ORIGIN: 'https://b.example' }), null, 'invalid PUBLIC_ORIGIN: null, alias not consulted');
  });

  test('the refusal and warning name both variables and keep the pinned substrings (LIN-3692)', () => {
    const refusal = resolveEmailTransportRefusal({ NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, PUBLIC_ORIGIN: 'nope' });
    assert.match(refusal, /PUBLIC_ORIGIN/);
    assert.match(refusal, /EMAIL_LINK_ORIGIN/);
    assert.match(refusal, /not an http\(s\) URL/);
    const warning = resolveEmailLinkOriginWarning({ NODE_ENV: 'development', EMAIL_TRANSPORT: 'console', PUBLIC_ORIGIN: 'nope' });
    assert.match(warning, /PUBLIC_ORIGIN/);
    assert.match(warning, /EMAIL_LINK_ORIGIN/);
    assert.match(warning, /not an http\(s\) URL/);
  });

  test('the link-origin warning: only an unusable origin under a dev/test transport (Resend refuses instead)', () => {
    assert.strictEqual(resolveEmailLinkOriginWarning({ NODE_ENV: 'development', EMAIL_TRANSPORT: 'console' }), null, 'unset is fine for dev: links only reach the log');
    assert.match(resolveEmailLinkOriginWarning({ NODE_ENV: 'development', EMAIL_TRANSPORT: 'console', EMAIL_LINK_ORIGIN: 'nope' }), /not an http\(s\) URL/);
    assert.match(resolveEmailLinkOriginWarning({ NODE_ENV: 'test', EMAIL_TRANSPORT: 'capture', EMAIL_LINK_ORIGIN: 'nope' }), /not an http\(s\) URL/);
    assert.strictEqual(resolveEmailLinkOriginWarning({ NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_LINK_ORIGIN: 'nope' }), null, 'Resend: the refusal reason covers it (no double warning)');
    assert.match(resolveEmailTransportRefusal({ NODE_ENV: 'production', RESEND_API_KEY: KEY, EMAIL_FROM: FROM, EMAIL_LINK_ORIGIN: 'nope' }), /EMAIL_LINK_ORIGIN/);
    assert.strictEqual(resolveEmailLinkOriginWarning({ EMAIL_LINK_ORIGIN: 'nope' }), null, 'email off: nothing to warn about');
    assert.strictEqual(resolveEmailLinkOriginWarning({}), null);
  });

  test('the origin alone never turns email on', () => {
    assert.strictEqual(isEmailSignInAvailable({ EMAIL_LINK_ORIGIN: ORIGIN }), false);
  });

});
