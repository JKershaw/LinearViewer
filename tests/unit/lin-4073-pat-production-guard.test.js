// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4073 — production refuses to boot with LINEAR_ACCESS_TOKEN set.
 *
 * PAT auto-login (`createEnsurePATSession`, lib/pat-session.js) signs every
 * signed-out visitor on a non-exempt path in as the owner of
 * LINEAR_ACCESS_TOKEN. It is a local-dev entry. Under NODE_ENV=production
 * `assertNoPATInProduction` throws and server.js exits 1 before the DB
 * connects or the server listens, the same shape as the LIN-619
 * SESSION_SECRET guard (tests/unit/lin-619-session-secret.test.js).
 *
 * The cases the ticket asks for:
 *   1. production + a non-empty token: refused (function throws; boot exits 1);
 *   2. production + no token (unset or empty): boot unchanged;
 *   3. NODE_ENV unset/development/test + a token: PAT mode still runs.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4073-pat-production-guard.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, waitFor } from './helpers/server-boot.js';
import { assertNoPATInProduction, patToken } from '../../lib/pat-session.js';
import { randomBytes } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const REFUSAL = /LINEAR_ACCESS_TOKEN must not be set when NODE_ENV=production/;
const TOKEN = 'lin_api_not_a_real_token';

describe('assertNoPATInProduction (LIN-4073)', () => {
  test('production with a token throws, naming LINEAR_ACCESS_TOKEN', () => {
    assert.throws(() => assertNoPATInProduction({ NODE_ENV: 'production', LINEAR_ACCESS_TOKEN: TOKEN }), REFUSAL);
  });

  test('production with a whitespace-only token throws too: the middleware treats any non-empty value as PAT mode', () => {
    assert.throws(() => assertNoPATInProduction({ NODE_ENV: 'production', LINEAR_ACCESS_TOKEN: '  ' }), REFUSAL);
  });

  test('the refusal message never echoes the token', () => {
    assert.throws(
      () => assertNoPATInProduction({ NODE_ENV: 'production', LINEAR_ACCESS_TOKEN: TOKEN }),
      err => !err.message.includes(TOKEN)
    );
  });

  test('production with no token, or an empty one, passes', () => {
    assert.doesNotThrow(() => assertNoPATInProduction({ NODE_ENV: 'production' }));
    assert.doesNotThrow(() => assertNoPATInProduction({ NODE_ENV: 'production', LINEAR_ACCESS_TOKEN: '' }));
  });

  for (const NODE_ENV of ['development', 'test']) {
    test(`NODE_ENV=${NODE_ENV} with a token passes (local dev and the test harness keep PAT mode)`, () => {
      assert.doesNotThrow(() => assertNoPATInProduction({ NODE_ENV, LINEAR_ACCESS_TOKEN: TOKEN }));
    });
  }

  // LIN-4679: a misspelt or unset mode no longer reads as "not production" and passes; it is refused.
  for (const NODE_ENV of [undefined, 'Production', 'prod']) {
    test(`NODE_ENV=${NODE_ENV} is refused as ambiguous, not passed as "not production" (LIN-4679)`, () => {
      assert.throws(() => assertNoPATInProduction({ NODE_ENV, LINEAR_ACCESS_TOKEN: TOKEN }), /NODE_ENV/);
    });
  }
});

describe('patToken: the one "PAT mode is on" test (LIN-4073)', () => {
  test('any non-empty value is the token; unset or empty is null', () => {
    assert.strictEqual(patToken({ LINEAR_ACCESS_TOKEN: TOKEN }), TOKEN);
    assert.strictEqual(patToken({ LINEAR_ACCESS_TOKEN: '  ' }), '  ');
    assert.strictEqual(patToken({ LINEAR_ACCESS_TOKEN: '' }), null);
    assert.strictEqual(patToken({}), null);
  });

  test('server.js reads PAT mode only through patToken, so the guard and its readers cannot disagree', () => {
    const src = readFileSync(join(ROOT, 'server.js'), 'utf8');
    assert.doesNotMatch(src, /process\.env\.LINEAR_ACCESS_TOKEN/);
  });
});

describe('server.js runs the PAT guard before anything connects or listens (LIN-4073)', () => {
  test('the guard runs before the DB connect and app.listen', () => {
    const src = readFileSync(join(ROOT, 'server.js'), 'utf8');
    const guardIdx = src.indexOf('assertNoPATInProduction(process.env)');
    const connectIdx = src.indexOf('await dbClient.connect()');
    const listenIdx = src.indexOf('app.listen(PORT');
    assert.ok(guardIdx >= 0, 'server.js calls assertNoPATInProduction(process.env)');
    assert.ok(guardIdx < connectIdx, 'guard must run before the DB connects');
    assert.ok(connectIdx < listenIdx, 'DB connect precedes listen (sanity)');
  });
});

describe('booting server.js (LIN-4073)', () => {
  let dataDir;
  let baseEnv;

  before(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'lin-4073-'));
    // dotenv/config in server.js reads .env from the cwd. Point it at a file
    // that does not exist, so a developer's real .env (which may well hold a
    // LINEAR_ACCESS_TOKEN) cannot change what each case sets.
    baseEnv = {
      PATH: process.env.PATH,
      HARBOUR_DATA_DIR: dataDir,
      DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env')
    };
  });

  after(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  test('production with LINEAR_ACCESS_TOKEN exits 1 with a one-line message naming it', () => {
    const res = spawnSync(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...baseEnv, NODE_ENV: 'production', SESSION_SECRET: 'a-real-random-secret-value', LINEAR_ACCESS_TOKEN: TOKEN, PORT: '0' },
      encoding: 'utf8',
      timeout: 60000
    });
    assert.strictEqual(res.status, 1, `expected exit 1, got ${res.status} (signal ${res.signal})\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.match(res.stderr, REFUSAL);
    assert.doesNotMatch(res.stderr, /\n\s+at /, 'a one-line message, not a stack trace');
    assert.doesNotMatch(res.stdout + res.stderr, new RegExp(TOKEN), 'the token is never logged');
    assert.doesNotMatch(res.stdout, /Harbour running at/, 'never listens');
  });

  test('production with no LINEAR_ACCESS_TOKEN boots and serves /health, with no PAT mode', async () => {
    // LIN-4661: production also refuses to boot without a credential key, and the
    // first boot seals the key check under it, so this boot gets its own database
    // (the next case boots with the development key).
    const { stdout, stderr, status } = await bootAndProbe({
      ...baseEnv, HARBOUR_DATA_DIR: join(dataDir, 'production'), NODE_ENV: 'production', SESSION_SECRET: 'a-real-random-secret-value', LINEAR_ACCESS_TOKEN: '',
      CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64')
    });
    assert.strictEqual(status, 200);
    assert.doesNotMatch(stdout, /PAT mode/);
    assert.doesNotMatch(stderr, /LINEAR_ACCESS_TOKEN/);
  });

  test('NODE_ENV=test with LINEAR_ACCESS_TOKEN still boots in PAT mode', async () => {
    const { stdout, status } = await bootAndProbe({ ...baseEnv, NODE_ENV: 'test', LINEAR_ACCESS_TOKEN: TOKEN });
    assert.strictEqual(status, 200);
    assert.match(stdout, /PAT mode: LINEAR_ACCESS_TOKEN is set/);
  });
});

// Boots server.js on a free loopback port, waits for its listen line, GETs
// /health and stops it. Returns the /health status and the captured output.
async function bootAndProbe(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    await waitFor(
      () => stdout.includes('Harbour running at') || child.exitCode !== null,
      60000,
      () => `no listen line\nstdout: ${stdout}\nstderr: ${stderr}`
    );
    assert.strictEqual(child.exitCode, null, `server exited ${child.exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`);
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    return { status: res.status, stdout, stderr };
  } finally {
    // A child that already crashed has emitted 'exit'; waiting again would hang.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
}
