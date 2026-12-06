// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4661 (LIN-1522 piece 3), witnesses W4 and the key half of W5.
 *
 * W4: production refuses to boot on a missing, blank, short or published
 * placeholder credential key, before it touches the database, with a one-line
 * message naming CREDENTIAL_ENCRYPTION_KEY and never the value.
 *
 * W5 (key half): a boot against a database written with another key refuses to
 * start (the canary); an envelope opens only under its own key, at its own
 * place (collection, `_id`, field), so a ciphertext copied to another row, field
 * or collection does not open.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MangoClient } from '@jkershaw/mangodb';
import {
  CREDENTIAL_KEY_ENV, DEV_CREDENTIAL_KEY, TEST_CREDENTIAL_KEY,
  resolveCredentialKey, installCredentialKey, warnIfDefaultCredentialKey, sealCredential, openCredential, isCredentialEnvelope, sealIfPresent
} from '../../lib/credential-envelope.js';
import { ensureCredentialKeyCanary, CREDENTIAL_KEY_CHECK_COLLECTION } from '../../lib/credential-key-canary.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { freePort, waitFor } from './helpers/server-boot.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REFUSAL = new RegExp(CREDENTIAL_KEY_ENV);
const randomKey = () => randomBytes(32).toString('base64');
const keyFrom = (b64) => resolveCredentialKey({ NODE_ENV: 'test', [CREDENTIAL_KEY_ENV]: b64 });

/** Runs `fn` with another key installed, then puts the previous one back. */
async function withKey(b64, fn) {
  const previous = installCredentialKey(keyFrom(b64));
  try { return await fn(); } finally { if (previous) installCredentialKey(previous); }
}

const HERE = { collection: 'owner-credentials', id: 'acct::acme::linear', field: 'refreshToken' };

describe('resolveCredentialKey (W4)', () => {
  const production = (value) => ({ NODE_ENV: 'production', ...(value === undefined ? {} : { [CREDENTIAL_KEY_ENV]: value }) });

  const refused = {
    missing: undefined,
    blank: '',
    whitespace: '   ',
    'short (16 bytes)': randomBytes(16).toString('base64'),
    'long (48 bytes)': randomBytes(48).toString('base64'),
    'hex, not base64': randomBytes(32).toString('hex'),
    'not canonical base64 (no padding)': randomKey().replace(/=+$/, ''),
    'the published development key': DEV_CREDENTIAL_KEY,
    'the published test key': TEST_CREDENTIAL_KEY,
    'the example in .env.example': 'generate-with-openssl-rand-base64-32',
    'an all-zero key': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  };
  for (const [name, value] of Object.entries(refused)) {
    test(`production refuses a ${name} key, naming the variable and never the value`, () => {
      assert.throws(() => resolveCredentialKey(production(value)), (err) => {
        assert.match(err.message, REFUSAL);
        if (value && value.trim()) assert.ok(!err.message.includes(value.trim()), 'the key value is never in the message');
        return true;
      });
    });
  }

  test('production accepts 32 random bytes, base64, and reports a key id', () => {
    const resolved = resolveCredentialKey(production(randomKey()));
    assert.equal(resolved.key.length, 32);
    assert.equal(resolved.usedDefault, false);
    assert.match(resolved.keyId, /^[A-Za-z0-9_-]{8}$/);
  });

  test('outside production an unset or blank key falls back to the development key', () => {
    for (const env of [{ NODE_ENV: 'test' }, { NODE_ENV: 'development', [CREDENTIAL_KEY_ENV]: '  ' }]) {
      const resolved = resolveCredentialKey(env);
      assert.equal(resolved.usedDefault, true);
      assert.equal(resolved.key.toString('base64'), DEV_CREDENTIAL_KEY);
    }
  });

  // LIN-4679: an unset or misspelt mode used to land here too, sealing company tokens under the published key.
  test('an unset or misspelt NODE_ENV is refused, never given the development key (LIN-4679)', () => {
    for (const env of [{}, { NODE_ENV: '' }, { NODE_ENV: 'Production' }, { NODE_ENV: 'prod', [CREDENTIAL_KEY_ENV]: randomKey() }]) {
      assert.throws(() => resolveCredentialKey(env), /NODE_ENV/, JSON.stringify(env.NODE_ENV));
    }
  });

  test('outside production a key that is set but not 32 bytes is still refused (a typo, not a default)', () => {
    assert.throws(() => resolveCredentialKey({ NODE_ENV: 'test', [CREDENTIAL_KEY_ENV]: 'too-short' }), REFUSAL);
  });

  test('the unit-test runner hands every test the test key, so this suite runs real encryption under it', () => {
    assert.equal(process.env[CREDENTIAL_KEY_ENV], TEST_CREDENTIAL_KEY);
  });
});

describe('the envelope: opens only under its own key, at its own place (W5)', () => {
  test('seal then open round-trips, and the stored form is a fresh envelope every time', () => {
    const a = sealCredential('secret-1', HERE);
    const b = sealCredential('secret-1', HERE);
    assert.ok(isCredentialEnvelope(a));
    assert.notEqual(a, b, 'randomised: one secret never has one stored form');
    assert.ok(!a.includes('secret-1'));
    assert.equal(openCredential(a, HERE), 'secret-1');
    assert.equal(openCredential(sealCredential('', HERE), HERE), '', 'an empty secret is still a secret');
  });

  test('a ciphertext copied to another row, another field or another collection does not open', () => {
    const sealed = sealCredential('secret-1', HERE);
    assert.equal(openCredential(sealed, { ...HERE, id: 'other::acme::linear' }), null, 'another row');
    assert.equal(openCredential(sealed, { ...HERE, field: 'token' }), null, 'another field');
    assert.equal(openCredential(sealed, { ...HERE, collection: 'connections', field: 'credentials.token' }), null, 'another collection');
  });

  test('an envelope sealed under another key does not open, and never comes back as-is', async () => {
    const other = await withKey(randomKey(), () => sealCredential('secret-1', HERE));
    assert.ok(isCredentialEnvelope(other));
    assert.equal(openCredential(other, HERE), null);
  });

  test('a tampered envelope, plaintext, and non-strings open to null; none throws', () => {
    const sealed = sealCredential('secret-1', HERE);
    const parts = sealed.split(':');
    parts[4] = parts[4].startsWith('A') ? `B${parts[4].slice(1)}` : `A${parts[4].slice(1)}`;
    assert.equal(openCredential(parts.join(':'), HERE), null, 'ciphertext tampered');
    for (const value of ['secret-1', '', null, undefined, 42, {}, 'cred:v1:short']) {
      assert.equal(openCredential(value, HERE), null, JSON.stringify(value));
    }
  });

  test('sealing refuses an envelope (it would store a value that opens to an envelope) and a place with a missing part', () => {
    assert.throws(() => sealCredential(sealCredential('x', HERE), HERE), /already an envelope/);
    assert.throws(() => sealCredential('x', { collection: 'c', id: '', field: 'f' }), /needs a id/);
    assert.equal(sealIfPresent(null, HERE), null);
    assert.equal(sealIfPresent(undefined, HERE), undefined);
  });
});

describe('the key canary (W5)', () => {
  const harness = createMangoTmpdir('lin-4661-canary-');
  before(() => harness.connect());
  after(() => harness.close());

  test('the first boot writes the check value; the same key opens it on every later boot', async () => {
    const db = harness.freshDb();
    assert.deepEqual(await ensureCredentialKeyCanary(db), { created: true });
    const stored = await db.collection(CREDENTIAL_KEY_CHECK_COLLECTION).findOne({ _id: 'canary' });
    assert.ok(isCredentialEnvelope(stored.value), 'the check value is itself an envelope');
    assert.deepEqual(await ensureCredentialKeyCanary(db), { created: false });
  });

  test('a database written with another key refuses, naming the cause and the way out, never a key', async () => {
    const db = harness.freshDb();
    const written = randomKey();
    await withKey(written, () => ensureCredentialKeyCanary(db));
    await assert.rejects(ensureCredentialKeyCanary(db), (err) => {
      assert.match(err.message, /does not open the database's key check/);
      assert.match(err.message, /different key/);
      assert.match(err.message, /purge-plaintext-credentials/);
      assert.ok(!err.message.includes(written) && !err.message.includes(TEST_CREDENTIAL_KEY));
      return true;
    });
    assert.ok(await db.collection(CREDENTIAL_KEY_CHECK_COLLECTION).findOne({ _id: 'canary' }), 'a refusal never rewrites the check value');
  });

  test('two instances booting together against an empty database agree on one check value', async () => {
    const db = harness.freshDb();
    // Neither refuses: the loser of the insert opens the winner's value under the same key.
    await Promise.all([ensureCredentialKeyCanary(db), ensureCredentialKeyCanary(db)]);
    assert.equal(await db.collection(CREDENTIAL_KEY_CHECK_COLLECTION).countDocuments({}), 1);
    assert.deepEqual(await ensureCredentialKeyCanary(db), { created: false });
  });
});

// ---------------------------------------------------------------------------
// The real server.js: W4's boot refusals and W5's wrong-key refusal.
// ---------------------------------------------------------------------------

describe('booting server.js (W4, W5)', () => {
  let dataDir;
  let baseEnv;
  let n = 0;
  const freshDataDir = () => join(dataDir, `db-${n++}`);

  before(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'lin-4661-boot-'));
    // A missing .env, so a developer's own values cannot change what each case sets.
    baseEnv = { PATH: process.env.PATH, DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env') };
  });
  after(() => rmSync(dataDir, { recursive: true, force: true }));

  const productionEnv = (key) => ({
    ...baseEnv, HARBOUR_DATA_DIR: freshDataDir(), NODE_ENV: 'production', SESSION_SECRET: 'a-real-random-secret-value', LINEAR_ACCESS_TOKEN: '',
    ...(key === undefined ? {} : { [CREDENTIAL_KEY_ENV]: key }),
  });

  const W4 = {
    missing: undefined,
    blank: '',
    short: randomBytes(16).toString('base64'),
    'the published development key': DEV_CREDENTIAL_KEY,
  };
  for (const [name, key] of Object.entries(W4)) {
    test(`production with a ${name} key exits 1 with a one-line message naming the variable, and never listens`, () => {
      const res = spawnSync(process.execPath, ['server.js'], { cwd: ROOT, env: { ...productionEnv(key), PORT: '0' }, encoding: 'utf8', timeout: 60000 });
      assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
      assert.match(res.stderr, REFUSAL);
      assert.doesNotMatch(res.stderr, /\n\s+at /, 'a one-line message, not a stack trace');
      if (key) assert.ok(!(res.stdout + res.stderr).includes(key), 'the key is never logged');
      assert.doesNotMatch(res.stdout, /Harbour running at/);
    });
  }

  test('a boot against a database written with another key exits 1 naming the cause; the right key boots', async () => {
    const dir = freshDataDir();
    const writtenWith = randomKey();
    // The database as an earlier boot under `writtenWith` left it.
    const client = new MangoClient(dir);
    await client.connect();
    await withKey(writtenWith, () => ensureCredentialKeyCanary(client.db('linear-viewer')));
    await client.close();

    const env = { ...productionEnv(randomKey()), HARBOUR_DATA_DIR: dir };
    const res = spawnSync(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, PORT: '0' }, encoding: 'utf8', timeout: 60000 });
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.match(res.stderr, /written with a different key/);
    assert.doesNotMatch(res.stdout, /Harbour running at/);

    // The key it was written with boots.
    const port = await freePort();
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, [CREDENTIAL_KEY_ENV]: writtenWith, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    try {
      await waitFor(() => out.includes('Harbour running at') || child.exitCode !== null, 60000, () => `no listen line\n${out}`);
      assert.equal(child.exitCode, null, out);
      assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
    }
  });
});

describe('the development-key warning has one owner (LIN-4661, finding-0d341943)', () => {
  function captureWarnings(env, fn) {
    const calls = [];
    const original = { warn: console.warn, nodeEnv: process.env.NODE_ENV };
    console.warn = (...args) => calls.push(args.join(' '));
    if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env;
    try { fn(); } finally {
      console.warn = original.warn;
      if (original.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = original.nodeEnv;
    }
    return calls;
  }

  test('warnIfDefaultCredentialKey is silent for a configured key and under NODE_ENV=test', () => {
    assert.deepEqual(captureWarnings('development', () => warnIfDefaultCredentialKey({ usedDefault: false })), []);
    assert.deepEqual(captureWarnings('test', () => warnIfDefaultCredentialKey({ usedDefault: true })), []);
  });

  test('it warns once per process for the development key, naming the variable', () => {
    const calls = captureWarnings('development', () => {
      warnIfDefaultCredentialKey({ usedDefault: true });
      warnIfDefaultCredentialKey({ usedDefault: true });
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0], new RegExp(`${CREDENTIAL_KEY_ENV} not set, using the development key`));
  });

  test('the message text is written once, in lib/credential-envelope.js', async () => {
    const { readFileSync } = await import('node:fs');
    const hits = ['server.js', 'lib/credential-envelope.js', 'lib/credential-key-canary.js']
      .filter((file) => readFileSync(join(ROOT, file), 'utf8').includes('using the development key'));
    assert.deepEqual(hits, ['lib/credential-envelope.js']);
  });
});
