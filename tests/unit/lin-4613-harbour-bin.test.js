// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4613: the `harbour` command (bin/harbour.js), what `npx @jkershaw/harbour` runs. Its flags and the environment
 * it starts server.js under. The command itself is run for real, from an installed tarball, by the pack smoke
 * (`npm run test:pack`, scripts/pack-smoke.mjs); this file pins the pieces without starting a server.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4613-harbour-bin.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, UsageError, launchEnvironment, ensureSecrets, harbourHome, shouldOpenBrowser, portIsFree, DEFAULT_PORT } from '../../bin/harbour.js';
import { resolveCredentialKey } from '../../lib/credential-envelope.js';
import { REQUIRED_FILES, FORBIDDEN_PREFIXES } from '../../scripts/pack-smoke.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = join(ROOT, 'bin', 'harbour.js');

describe('parseArgs', () => {
  test('defaults, and each flag in both forms', () => {
    assert.deepEqual(parseArgs([]), { port: null, dataDir: null, open: true, help: false });
    assert.deepEqual(parseArgs(['--port', '0', '--data-dir', 'd', '--no-open']), { port: 0, dataDir: 'd', open: false, help: false });
    assert.deepEqual(parseArgs(['--port=4100', '--data-dir=/x']), { port: 4100, dataDir: '/x', open: true, help: false });
    assert.equal(parseArgs(['-h']).help, true);
  });

  test('anything else is a usage error, so subcommands can come later (LIN-4725)', () => {
    for (const argv of [['server'], ['dispatcher'], ['--port'], ['--port', 'abc'], ['--port', '70000'], ['--data-dir'], ['--no-open=1'], ['--verbose']]) {
      assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
    }
  });

  test('the command exits 2 with the usage on a bad argument, before touching anything', () => {
    const home = mkdtempSync(join(tmpdir(), 'lin-4613-usage-'));
    try {
      const res = spawnSync(process.execPath, [BIN, 'server'], { env: { PATH: process.env.PATH, HARBOUR_HOME: join(home, 'h') }, encoding: 'utf8', timeout: 30000 });
      assert.equal(res.status, 2);
      assert.match(res.stderr, /unknown argument "server"/);
      assert.match(res.stderr, /Usage: harbour/);
      assert.equal(existsSync(join(home, 'h')), false, 'no secrets written');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('launchEnvironment', () => {
  let home;
  before(() => { home = mkdtempSync(join(tmpdir(), 'lin-4613-home-')); });
  after(() => rmSync(home, { recursive: true, force: true }));
  const base = (extra = {}) => ({ PATH: '/bin', HARBOUR_HOME: join(home, `h-${Math.random().toString(16).slice(2)}`), ...extra });

  test('production, an ambiguous mode and a hosted deployment are refused', () => {
    assert.throws(() => launchEnvironment(base({ NODE_ENV: 'production' }), {}), /will not start in production mode/);
    assert.throws(() => launchEnvironment(base({ NODE_ENV: 'prod' }), {}), /NODE_ENV is "prod"/);
    assert.throws(() => launchEnvironment(base({ NODE_ENV: 'development', RAILWAY_ENVIRONMENT_ID: 'e' }), {}), /RAILWAY_ENVIRONMENT_ID/);
  });

  test('an inherited test or development mode, or none, becomes development', () => {
    for (const NODE_ENV of [undefined, '', 'test', 'development']) {
      assert.equal(launchEnvironment(base({ NODE_ENV }), {}).NODE_ENV, 'development', String(NODE_ENV));
    }
  });

  test('local sign-in on; MONGODB_URI and LINEAR_ACCESS_TOKEN removed; the caller\'s environment is not changed', () => {
    const env = base({ MONGODB_URI: 'mongodb://x', LINEAR_ACCESS_TOKEN: 'lin_api_x', KEEP: '1' });
    const out = launchEnvironment(env, {});
    assert.equal(out.HARBOUR_SIGN_IN, 'local');
    assert.equal('MONGODB_URI' in out, false);
    assert.equal('LINEAR_ACCESS_TOKEN' in out, false);
    assert.equal(out.KEEP, '1');
    assert.equal(env.MONGODB_URI, 'mongodb://x', 'a copy, not the caller\'s object');
  });

  test('the port: the flag, else PORT, else 3000', () => {
    assert.equal(launchEnvironment(base(), {}).PORT, String(DEFAULT_PORT));
    assert.equal(launchEnvironment(base({ PORT: '4200' }), {}).PORT, '4200');
    assert.equal(launchEnvironment(base({ PORT: '4200' }), { port: 0 }).PORT, '0');
  });

  test('the data folder: the flag (from the working folder), else HARBOUR_DATA_DIR, else <home>/data; the .env is <home>/.env', () => {
    const env = base();
    const h = harbourHome(env);
    const out = launchEnvironment(env, {}, { cwd: '/work' });
    assert.equal(out.HARBOUR_DATA_DIR, join(h, 'data'));
    assert.equal(out.DOTENV_CONFIG_PATH, join(h, '.env'), 'never the working folder\'s .env');
    assert.equal(out.DOTENV_CONFIG_QUIET, 'true');
    assert.equal(launchEnvironment(env, { dataDir: 'd' }, { cwd: '/work' }).HARBOUR_DATA_DIR, resolve('/work', 'd'));
    assert.equal(launchEnvironment({ ...env, HARBOUR_DATA_DIR: '/elsewhere' }, {}, { cwd: '/work' }).HARBOUR_DATA_DIR, '/elsewhere');
  });

  test('secrets: made once (mode 0600), the same values every later run, a key resolveCredentialKey accepts', () => {
    const env = base();
    const first = launchEnvironment(env, {});
    const file = join(harbourHome(env), 'secrets.json');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const second = launchEnvironment(env, {});
    assert.equal(second.SESSION_SECRET, first.SESSION_SECRET);
    assert.equal(second.CREDENTIAL_ENCRYPTION_KEY, first.CREDENTIAL_ENCRYPTION_KEY);
    assert.ok(first.SESSION_SECRET.length >= 32);
    assert.doesNotThrow(() => resolveCredentialKey({ NODE_ENV: 'production', CREDENTIAL_ENCRYPTION_KEY: first.CREDENTIAL_ENCRYPTION_KEY }), 'a valid 32-byte key, even by production\'s rule');
    const other = launchEnvironment(base(), {});
    assert.notEqual(other.CREDENTIAL_ENCRYPTION_KEY, first.CREDENTIAL_ENCRYPTION_KEY, 'random per machine, never a published default');
  });

  test('secrets the caller already set win, and with both set no file is written', () => {
    const env = base({ SESSION_SECRET: 's'.repeat(40), CREDENTIAL_ENCRYPTION_KEY: 'k' });
    const out = launchEnvironment(env, {});
    assert.equal(out.SESSION_SECRET, 's'.repeat(40));
    assert.equal(out.CREDENTIAL_ENCRYPTION_KEY, 'k');
    assert.equal(existsSync(join(harbourHome(env), 'secrets.json')), false);
  });

  test('an unreadable secrets file is refused, never overwritten (the key seals stored credentials)', () => {
    const env = base();
    ensureSecrets(harbourHome(env));
    const file = join(harbourHome(env), 'secrets.json');
    writeFileSync(file, '{not json');
    assert.throws(() => launchEnvironment(env, {}), /not readable as Harbour's secrets/);
    assert.equal(readFileSync(file, 'utf8'), '{not json');
  });
});

describe('opening the browser and the port check', () => {
  test('the browser opens only from a terminal, outside CI, without --no-open', () => {
    assert.equal(shouldOpenBrowser({ open: true }, {}, true), true);
    assert.equal(shouldOpenBrowser({ open: false }, {}, true), false);
    assert.equal(shouldOpenBrowser({ open: true }, { CI: 'true' }, true), false);
    assert.equal(shouldOpenBrowser({ open: true }, {}, false), false);
  });

  test('portIsFree says no for a port in use, yes once it is free; 0 is always free', async () => {
    const holder = createServer().listen(0, '127.0.0.1');
    await once(holder, 'listening');
    const { port } = holder.address();
    assert.equal(await portIsFree(port), false);
    await new Promise(r => holder.close(r));
    assert.equal(await portIsFree(port), true);
    assert.equal(await portIsFree(0), true);
  });

  test('portIsFree says no for a port held on [::1] only, since localhost may resolve there first (finding-6f1dc76a)', async (t) => {
    const holder = createServer();
    holder.once('error', () => {});
    // An explicit IPv6 loopback bind on purpose (an options object, so the LIN-2023 census of hostless listen(0) calls does not read it as one).
    holder.listen({ port: 0, host: '::1' });
    try { await once(holder, 'listening'); } catch { return t.skip('::1 cannot be bound here'); }
    const { port } = holder.address();
    try {
      assert.equal(await portIsFree(port), false);
    } finally {
      await new Promise(r => holder.close(r));
    }
    assert.equal(await portIsFree(port), true);
  });
});

describe('package.json publishes the command (LIN-4613)', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  test('name, version, bin and public access', () => {
    assert.equal(pkg.name, '@jkershaw/harbour');
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(pkg.bin, { harbour: 'bin/harbour.js' });
    assert.equal(pkg.publishConfig?.access, 'public');
    assert.equal(pkg.scripts['test:pack'], 'node scripts/pack-smoke.mjs');
    assert.match(readFileSync(BIN, 'utf8'), /^#!\/usr\/bin\/env node\n/);
    assert.ok(statSync(BIN).mode & 0o111, 'the bin is executable');
  });

  test('the tarball holds the runtime files and none of tests/, docs/reviews, docs/papers (npm pack --dry-run)', () => {
    const res = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, npm_config_loglevel: 'silent' } });
    assert.equal(res.status, 0, res.stderr);
    const files = JSON.parse(res.stdout)[0].files.map(f => f.path);
    for (const required of REQUIRED_FILES) assert.ok(files.includes(required), `ships ${required}`);
    const forbidden = files.filter(f => FORBIDDEN_PREFIXES.some(p => f === p || f.startsWith(p)));
    assert.deepEqual(forbidden, []);
  });

  // A doc a lib/ module reads lazily (a prompt builder on first request) degrades silently when missing, so neither
  // the boot nor the pack smoke's probes would see it left out. Every `'docs', '<name>.md'` path a lib/ module joins
  // is on REQUIRED_FILES, which the tarball check above holds the package to.
  test('every docs/*.md a lib/ module reads at run time is on the pack smoke\'s REQUIRED_FILES', () => {
    const walk = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.js') ? [join(dir, e.name)] : []);
    const reads = new Set();
    for (const file of walk('lib')) {
      for (const m of readFileSync(join(ROOT, file), 'utf8').matchAll(/'docs',\s*'([\w.-]+\.md)'/g)) reads.add(`docs/${m[1]}`);
    }
    assert.ok(reads.size >= 7, `the scan sees the known reads (found ${[...reads].join(', ')})`);
    for (const doc of reads) assert.ok(REQUIRED_FILES.includes(doc), `${doc} is read at run time: add it to REQUIRED_FILES and package.json files`);
  });
});
