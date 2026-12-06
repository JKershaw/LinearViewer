// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4679 (folding in LIN-4583): the real `server.js` refuses to boot on an
 * ambiguous deployment mode, and mounts the session-forging `/test/*` routes
 * only on the explicit flag.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/deployment-mode-boot.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { freePort, waitFor } from './helpers/server-boot.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('booting server.js under each deployment mode (LIN-4679)', () => {
  let dataDir;
  let baseEnv;
  let n = 0;
  const freshDataDir = () => join(dataDir, `db-${n++}`);

  before(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'lin-4679-boot-'));
    // A missing .env, so a developer's own NODE_ENV cannot change what each case sets.
    baseEnv = {
      PATH: process.env.PATH,
      DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env'),
      // Valid secrets throughout: only the mode can be what refuses.
      SESSION_SECRET: 'a-real-random-secret-value-for-lin-4679',
      CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      LINEAR_ACCESS_TOKEN: '',
      OPENROUTER_API_KEY: '',
      OPENROUTER_FREE_TIER_KEY: ''
    };
  });
  after(() => rmSync(dataDir, { recursive: true, force: true }));

  function refused(extra) {
    const dir = freshDataDir();
    const env = { ...baseEnv, HARBOUR_DATA_DIR: dir, PORT: '0', ...extra };
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
    const res = spawnSync(process.execPath, ['server.js'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
    return { res, dir };
  }

  for (const [label, NODE_ENV] of [['unset', undefined], ['blank', ''], ['Production', 'Production'], ['prod', 'prod']]) {
    test(`NODE_ENV ${label} with a valid secret and key exits 1 naming NODE_ENV, before the database is touched`, () => {
      const { res, dir } = refused({ NODE_ENV });
      assert.strictEqual(res.status, 1, `expected exit 1, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
      assert.match(res.stderr, /NODE_ENV/);
      assert.match(res.stderr, /production, development, test/);
      assert.doesNotMatch(res.stderr, /\n\s+at /, 'a one-line message, not a stack trace');
      assert.doesNotMatch(res.stdout, /Harbour running at/);
      assert.ok(!existsSync(dir), 'the data directory was never created: the database was not touched');
    });
  }

  for (const NODE_ENV of ['development', 'test']) {
    test(`a hosted process (RAILWAY_ENVIRONMENT_ID) in ${NODE_ENV} mode exits 1 naming the marker`, () => {
      const { res, dir } = refused({ NODE_ENV, RAILWAY_ENVIRONMENT_ID: 'env-123' });
      assert.strictEqual(res.status, 1, `expected exit 1, got ${res.status}\nstderr: ${res.stderr}`);
      assert.match(res.stderr, /RAILWAY_ENVIRONMENT_ID/);
      assert.match(res.stderr, /NODE_ENV=production/);
      assert.ok(!existsSync(dir), 'the database was not touched');
    });
  }

  async function boot(extra) {
    const port = await freePort();
    const env = { ...baseEnv, HARBOUR_DATA_DIR: freshDataDir(), PORT: String(port), ...extra };
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    await waitFor(() => out.includes('Harbour running at') || child.exitCode !== null, 60000, () => `no listen line\n${out}`);
    assert.strictEqual(child.exitCode, null, out);
    return {
      base: `http://127.0.0.1:${port}`,
      out: () => out,
      async stop() {
        if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
      }
    };
  }

  test('production with a hosting marker and valid secrets boots and serves /health', async () => {
    const server = await boot({ NODE_ENV: 'production', RAILWAY_ENVIRONMENT_ID: 'env-123' });
    try {
      assert.strictEqual((await fetch(`${server.base}/health`)).status, 200);
    } finally { await server.stop(); }
  });

  // The other direction: NODE_ENV=test alone no longer hands out sessions.
  const seed = (base) => fetch(`${base}/test/set-local-session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    redirect: 'manual'
  });

  // Not mounted means a signed-out request never reaches a route: no public row names /test/*, so the
  // signed-out gate (LIN-4683) refuses it with a redirect to / (302), where an unmounted path used to fall
  // through to a 404. The mounted case below answers 200, so 302 still tells the two apart.
  const assertNotMounted = (res) => {
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.get('location'), '/');
  };

  test('development boots; the test-route flag alone does not mount /test/*', async () => {
    const server = await boot({ NODE_ENV: 'development', HARBOUR_TEST_ROUTES: '1' });
    try {
      assert.strictEqual((await fetch(`${server.base}/health`)).status, 200);
      assertNotMounted(await seed(server.base));
    } finally { await server.stop(); }
  });

  test('NODE_ENV=test without HARBOUR_TEST_ROUTES=1 does not mount /test/set-local-session', async () => {
    const server = await boot({ NODE_ENV: 'test' });
    try {
      assertNotMounted(await seed(server.base));
    } finally { await server.stop(); }
  });

  test('NODE_ENV=test with HARBOUR_TEST_ROUTES=1 mounts it', async () => {
    const server = await boot({ NODE_ENV: 'test', HARBOUR_TEST_ROUTES: '1' });
    try {
      const res = await seed(server.base);
      assert.strictEqual(res.status, 200, await res.text());
    } finally { await server.stop(); }
  });
});
