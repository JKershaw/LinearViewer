// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4679 (folding in LIN-4583): the one deployment signal, and every
 * production-only check that reads it, fail closed on an ambiguous NODE_ENV.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/deployment-mode.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  resolveDeploymentMode,
  isProduction,
  isTestMode,
  testRoutesEnabled,
  DEPLOYMENT_MODES,
  HOSTING_MARKERS
} from '../../lib/deployment-mode.js';
import { resolveSessionSecret, createSessionOptions } from '../../lib/session-options.js';
import { resolveCredentialKey } from '../../lib/credential-envelope.js';
import { assertNoPATInProduction } from '../../lib/pat-session.js';
import { hstsHeader } from '../../lib/response-headers.js';
import { setThemeCookie } from '../../lib/user-preferences.js';
import { createConsoleTransport } from '../../lib/email-transport.js';
import { resolveEmailTransportKind } from '../../lib/email-availability.js';

const AMBIGUOUS = [
  ['unset', {}],
  ['blank', { NODE_ENV: '' }],
  ['Production (case)', { NODE_ENV: 'Production' }],
  ['prod', { NODE_ENV: 'prod' }],
  ['staging', { NODE_ENV: 'staging' }],
  ['leading space', { NODE_ENV: ' production' }],
  ['trailing newline', { NODE_ENV: 'production\n' }]
];

describe('resolveDeploymentMode', () => {
  for (const [label, env] of AMBIGUOUS) {
    test(`refuses NODE_ENV ${label}, naming the variable and the accepted values`, () => {
      assert.throws(() => resolveDeploymentMode(env), (err) => {
        assert.match(err.message, /NODE_ENV/);
        assert.match(err.message, /production, development, test/);
        return true;
      });
    });
  }

  for (const mode of DEPLOYMENT_MODES) {
    test(`accepts NODE_ENV=${mode}`, () => {
      assert.strictEqual(resolveDeploymentMode({ NODE_ENV: mode }), mode);
    });
  }

  for (const marker of HOSTING_MARKERS) {
    for (const mode of ['development', 'test']) {
      test(`a hosted process (${marker}) in ${mode} mode is refused`, () => {
        assert.throws(() => resolveDeploymentMode({ NODE_ENV: mode, [marker]: 'abc' }), (err) => {
          assert.match(err.message, new RegExp(marker));
          assert.match(err.message, /NODE_ENV=production/);
          return true;
        });
      });
    }
    test(`a hosted process (${marker}) in production mode is accepted`, () => {
      assert.strictEqual(resolveDeploymentMode({ NODE_ENV: 'production', [marker]: 'abc' }), 'production');
    });
  }

  test('a blank hosting marker is not a marker', () => {
    assert.strictEqual(resolveDeploymentMode({ NODE_ENV: 'development', RAILWAY_ENVIRONMENT_ID: '' }), 'development');
  });

  test('Railway CLI credentials in a developer shell are not hosting markers (plan-review note)', () => {
    const env = { NODE_ENV: 'development', RAILWAY_TOKEN: 't', RAILWAY_API_TOKEN: 't', RAILWAY_GIT_COMMIT_SHA: 'abc' };
    assert.strictEqual(resolveDeploymentMode(env), 'development');
  });

  test('the predicates answer from the mode and throw when it is ambiguous', () => {
    assert.strictEqual(isProduction({ NODE_ENV: 'production' }), true);
    assert.strictEqual(isProduction({ NODE_ENV: 'development' }), false);
    assert.strictEqual(isTestMode({ NODE_ENV: 'test' }), true);
    assert.strictEqual(isTestMode({ NODE_ENV: 'development' }), false);
    for (const fn of [isProduction, isTestMode, testRoutesEnabled]) {
      assert.throws(() => fn({}), /NODE_ENV/);
    }
  });

  test('test routes need test mode AND HARBOUR_TEST_ROUTES=1', () => {
    assert.strictEqual(testRoutesEnabled({ NODE_ENV: 'test' }), false);
    assert.strictEqual(testRoutesEnabled({ NODE_ENV: 'test', HARBOUR_TEST_ROUTES: '1' }), true);
    assert.strictEqual(testRoutesEnabled({ NODE_ENV: 'test', HARBOUR_TEST_ROUTES: 'true' }), false);
    assert.strictEqual(testRoutesEnabled({ NODE_ENV: 'development', HARBOUR_TEST_ROUTES: '1' }), false);
    assert.strictEqual(testRoutesEnabled({ NODE_ENV: 'production', HARBOUR_TEST_ROUTES: '1' }), false);
  });
});

// The headline: before LIN-4679 each of these answered "not production" for an
// ambiguous env, so the credential key fell back to the published development
// key and the session secret to the published default.
describe('every production-only check refuses an ambiguous mode instead of switching off', () => {
  const VALID_KEY = Buffer.alloc(32, 7).toString('base64');

  for (const [label, env] of AMBIGUOUS) {
    test(`NODE_ENV ${label}`, () => {
      assert.throws(() => resolveCredentialKey(env), /NODE_ENV/, 'credential key');
      assert.throws(() => resolveCredentialKey({ ...env, CREDENTIAL_ENCRYPTION_KEY: VALID_KEY }), /NODE_ENV/, 'credential key, set');
      assert.throws(() => resolveSessionSecret(env), /NODE_ENV/, 'session secret');
      assert.throws(() => createSessionOptions({ store: null, secret: 's', env }), /NODE_ENV/, 'secure session cookie');
      assert.throws(() => assertNoPATInProduction({ ...env, LINEAR_ACCESS_TOKEN: 'lin_api_x' }), /NODE_ENV/, 'PAT refusal');
      assert.throws(() => createConsoleTransport({ env }), /NODE_ENV/, 'console transport');
      assert.throws(() => resolveEmailTransportKind({ ...env, EMAIL_TRANSPORT: 'console' }), /NODE_ENV/, 'console availability');
      assert.throws(() => resolveEmailTransportKind({ ...env, EMAIL_TRANSPORT: 'capture' }), /NODE_ENV/, 'capture availability');
      const hsts = hstsHeader({ env });
      assert.throws(() => hsts({ headers: { 'x-forwarded-proto': 'https' } }, { setHeader() {} }, () => {}), /NODE_ENV/, 'HSTS');
    });
  }

  test('the Resend path does not need a declared mode (it never used one)', () => {
    const env = { RESEND_API_KEY: 'k', EMAIL_FROM: 'a@b.c', PUBLIC_ORIGIN: 'https://example.test' };
    assert.strictEqual(resolveEmailTransportKind(env), 'resend');
    assert.strictEqual(resolveEmailTransportKind({}), null);
  });

  test('production still refuses and development still falls back, as before', () => {
    assert.throws(() => resolveCredentialKey({ NODE_ENV: 'production' }), /CREDENTIAL_ENCRYPTION_KEY is required/);
    assert.throws(() => resolveSessionSecret({ NODE_ENV: 'production' }), /SESSION_SECRET is required/);
    assert.strictEqual(resolveCredentialKey({ NODE_ENV: 'development' }).usedDefault, true);
    assert.strictEqual(resolveSessionSecret({ NODE_ENV: 'development' }).usedDefault, true);
    assert.strictEqual(createSessionOptions({ store: null, secret: 's', env: { NODE_ENV: 'production' } }).cookie.secure, true);
    assert.strictEqual(createSessionOptions({ store: null, secret: 's', env: { NODE_ENV: 'development' } }).cookie.secure, false);
  });

  test('the theme cookie is secure in production and throws on an ambiguous process env', () => {
    const saved = process.env.NODE_ENV;
    const calls = [];
    const res = { cookie: (name, value, opts) => calls.push(opts) };
    try {
      process.env.NODE_ENV = 'production';
      setThemeCookie(res, 'dark');
      assert.strictEqual(calls.at(-1).secure, true);
      process.env.NODE_ENV = 'development';
      setThemeCookie(res, 'dark');
      assert.strictEqual(calls.at(-1).secure, false);
      process.env.NODE_ENV = 'Production';
      assert.throws(() => setThemeCookie(res, 'dark'), /NODE_ENV/);
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved;
    }
  });
});
