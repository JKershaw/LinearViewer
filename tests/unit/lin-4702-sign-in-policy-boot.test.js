// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4702 (D5, D8 of plan-38a81de8): the email-only sign-in policy through the real `server.js`, and its doors.
 *
 *   - the predicate and the boot refusal (lib/sign-in-policy.js), as functions and as a booted process: with
 *     `HARBOUR_SIGN_IN=email` and email sign-in unavailable, with PAT mode on, or with an unknown value, the server
 *     exits 1 before the database is touched;
 *   - booted with the policy on, signed out: the landing page, the `/swipe` band and the agent guide offer email
 *     alone (no Linear, no "+ local workspace"), every start row redirects to `/auth/email`, and no account is made;
 *   - booted with the policy unset: today's doors, and the Linear start answers as before;
 *   - the three door renderings are one list: `signInDoors` (lib/components/landing-hero.js) decides, and the
 *     hero and the band draw it, with and without the policy.
 *
 * The census of `establishAccount(` callers and signed-out rows is tests/unit/lin-4702-email-only-census.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4702-sign-in-policy-boot.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MangoClient } from '@jkershaw/mangodb';
import { freePort, waitFor } from './helpers/server-boot.js';
import { emailOnlySignIn, signInClosedFor, signInPolicyBootRefusal, isEmailFirstRefusal, EMAIL_FIRST_REASON } from '../../lib/sign-in-policy.js';
import { signInDoors, renderLandingHero } from '../../lib/components/landing-hero.js';
import { renderPreviewSignIn } from '../../lib/components/navbar.js';
import { renderLandingPage } from '../../lib/render-landing.js';
import { PUBLIC_ROUTES } from '../../lib/public-routes.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('the policy predicate and the boot refusal (lib/sign-in-policy.js)', () => {
  test('on only for an explicit HARBOUR_SIGN_IN=email', () => {
    assert.equal(emailOnlySignIn({ HARBOUR_SIGN_IN: 'email' }), true);
    for (const value of [undefined, '', 'Email', 'EMAIL', ' email', 'email ', 'true', 'linear']) {
      assert.equal(emailOnlySignIn({ HARBOUR_SIGN_IN: value }), false, String(value));
    }
    assert.equal(emailOnlySignIn({}), false);
  });

  test('signInClosedFor: the policy on and no account in the session (the seam and the gate both ask it)', () => {
    const on = { HARBOUR_SIGN_IN: 'email' };
    assert.equal(signInClosedFor(undefined, on), true);
    assert.equal(signInClosedFor({}, on), true);
    assert.equal(signInClosedFor({ workspaces: [{ id: 'legacy' }] }, on), true, 'a legacy session with workspaces and no account is closed');
    assert.equal(signInClosedFor({ accountId: 'a1' }, on), false);
    assert.equal(signInClosedFor({}, {}), false, 'unset: never closed');
  });

  test('the refusal reason is recognised only on a failed result', () => {
    assert.equal(isEmailFirstRefusal({ ok: false, reason: EMAIL_FIRST_REASON }), true);
    assert.equal(isEmailFirstRefusal({ ok: false, reason: 'unknown-account' }), false);
    assert.equal(isEmailFirstRefusal({ ok: false, conflict: { accountId: 'a' } }), false);
    assert.equal(isEmailFirstRefusal({ ok: true, accountId: 'a' }), false);
    assert.equal(isEmailFirstRefusal(null), false);
  });

  test('unset or empty boots whatever else is configured', () => {
    for (const env of [{}, { HARBOUR_SIGN_IN: '' }]) {
      assert.equal(signInPolicyBootRefusal(env, { emailAvailable: false, patOn: true }), null);
    }
  });

  test('email with email available and no PAT boots', () => {
    assert.equal(signInPolicyBootRefusal({ HARBOUR_SIGN_IN: 'email' }, { emailAvailable: true, patOn: false }), null);
  });

  test('email with email unavailable, email with PAT, and an unknown value each refuse, naming the variable', () => {
    assert.match(signInPolicyBootRefusal({ HARBOUR_SIGN_IN: 'email' }, { emailAvailable: false, patOn: false }), /HARBOUR_SIGN_IN=email .*email sign-in is not available/);
    assert.match(signInPolicyBootRefusal({ HARBOUR_SIGN_IN: 'email' }, { emailAvailable: true, patOn: true }), /HARBOUR_SIGN_IN=email cannot run with PAT mode/);
    assert.match(signInPolicyBootRefusal({ HARBOUR_SIGN_IN: 'Email' }, { emailAvailable: true, patOn: false }), /HARBOUR_SIGN_IN has an unrecognised value/);
    assert.doesNotMatch(signInPolicyBootRefusal({ HARBOUR_SIGN_IN: 'S3CRET-typo' }, { emailAvailable: true, patOn: false }), /S3CRET/, 'the value is not echoed');
  });
});

describe('the doors are one list (D8)', () => {
  test('signInDoors under the policy is email alone, primary; without it, today\'s list', () => {
    assert.deepEqual(signInDoors({ githubEnabled: true, jiraEnabled: true, emailEnabled: true, emailOnly: true }),
      [{ id: 'email', label: 'Continue with email', href: '/auth/email', primary: true }]);
    assert.deepEqual(signInDoors({ githubEnabled: true, jiraEnabled: true, emailEnabled: true, emailOnly: false }).map(d => d.id),
      ['linear', 'github', 'jira', 'email']);
    assert.deepEqual(signInDoors({ emailEnabled: false, emailOnly: true }), [], 'never a provider door, even with email off (boot refuses that)');
  });

  test('signInDoors reads the policy by default', () => {
    const saved = process.env.HARBOUR_SIGN_IN;
    try {
      process.env.HARBOUR_SIGN_IN = 'email';
      assert.deepEqual(signInDoors({ githubEnabled: true, emailEnabled: true }).map(d => d.id), ['email']);
      delete process.env.HARBOUR_SIGN_IN;
      assert.deepEqual(signInDoors({ githubEnabled: true, emailEnabled: true }).map(d => d.id), ['linear', 'github', 'email']);
    } finally { if (saved === undefined) delete process.env.HARBOUR_SIGN_IN; else process.env.HARBOUR_SIGN_IN = saved; }
  });

  test('the landing hero draws the list: email alone under the policy, today\'s bytes without it', () => {
    const on = renderLandingHero({ githubEnabled: true, jiraEnabled: true, emailEnabled: true, emailOnly: true });
    assert.match(on, /data-testid="landing-cta-email"/);
    assert.doesNotMatch(on, /landing-cta-(linear|github|jira)/);
    assert.match(on, /btn--primary[^"]*landing-cta landing-cta-email|landing-cta landing-cta-email[^"]*/);
    const saved = process.env.HARBOUR_SIGN_IN;
    delete process.env.HARBOUR_SIGN_IN;
    try {
      assert.equal(renderLandingHero({ githubEnabled: true, emailEnabled: true }), renderLandingHero({ githubEnabled: true, emailEnabled: true, emailOnly: false }));
    } finally { if (saved !== undefined) process.env.HARBOUR_SIGN_IN = saved; }
  });

  test('the previews\' band (/swipe, /swim, /ship) draws the same list, and no local workspace under the policy', () => {
    const on = renderPreviewSignIn({ emailOnly: true });
    assert.doesNotMatch(on, /nav-login-(linear|github|jira)/);
    assert.doesNotMatch(on, /preview-add-local|\/workspace\/new/);
    const off = renderPreviewSignIn({ emailOnly: false });
    assert.match(off, /data-testid="preview-add-local"/);
    assert.match(off, /data-testid="nav-login-linear"[^>]*>Sign in →|Sign in →/);
  });

  test('the landing page\'s first step says to sign in with email under the policy', () => {
    const on = renderLandingPage({ emailEnabled: true, emailOnly: true });
    assert.match(on, /Sign in above with your email, then add the tracker your team already uses\./);
    assert.doesNotMatch(on, /landing-cta-linear/);
    const off = renderLandingPage({ emailEnabled: true, emailOnly: false });
    assert.match(off, /Sign in above with the tracker your team already uses\./);
  });
});

describe('booting server.js with HARBOUR_SIGN_IN (LIN-4702)', () => {
  let dataDir;
  let baseEnv;
  let n = 0;
  const freshDataDir = () => join(dataDir, `db-${n++}`);

  before(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'lin-4702-boot-'));
    baseEnv = {
      PATH: process.env.PATH,
      DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env'),
      NODE_ENV: 'test',
      SESSION_SECRET: 'a-real-random-secret-value-for-lin-4702',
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
    const res = spawnSync(process.execPath, ['server.js'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
    return { res, dir };
  }

  for (const [label, extra, pattern] of [
    ['email unavailable', { HARBOUR_SIGN_IN: 'email' }, /HARBOUR_SIGN_IN=email .*email sign-in is not available/],
    ['PAT mode on', { HARBOUR_SIGN_IN: 'email', EMAIL_TRANSPORT: 'capture', LINEAR_ACCESS_TOKEN: 'lin_api_dev' }, /cannot run with PAT mode/],
    ['an unknown value', { HARBOUR_SIGN_IN: 'emails', EMAIL_TRANSPORT: 'capture' }, /unrecognised value/],
  ]) {
    test(`with ${label} it exits 1 naming HARBOUR_SIGN_IN, before the database is touched`, () => {
      const { res, dir } = refused(extra);
      assert.equal(res.status, 1, `expected exit 1, got ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
      assert.match(res.stderr, pattern);
      assert.doesNotMatch(res.stderr, /\n\s+at /, 'a one-line message, not a stack trace');
      assert.doesNotMatch(res.stdout, /Harbour running at/);
      assert.ok(!existsSync(dir), 'the data directory was never created');
    });
  }

  async function boot(extra) {
    const port = await freePort();
    const dir = freshDataDir();
    const env = { ...baseEnv, HARBOUR_DATA_DIR: dir, PORT: String(port), ...extra };
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    await waitFor(() => out.includes('Harbour running at') || child.exitCode !== null, 60000, () => `no listen line\n${out}`);
    assert.equal(child.exitCode, null, out);
    return {
      base: `http://127.0.0.1:${port}`,
      dir,
      async stop() {
        if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
      }
    };
  }

  const get = (base, path) => fetch(`${base}${path}`, { redirect: 'manual' });
  const concrete = p => p.replace(':provider', 'github');

  test('policy on, signed out: email is the only door everywhere, every start goes to /auth/email, no account is made', async () => {
    const server = await boot({ HARBOUR_SIGN_IN: 'email', EMAIL_TRANSPORT: 'capture' });
    try {
      const landing = await (await get(server.base, '/')).text();
      assert.match(landing, /data-testid="landing-cta-email"/);
      assert.doesNotMatch(landing, /landing-cta-(linear|github|jira)/);
      assert.match(landing, /Sign in above with your email/);

      const swipe = await (await get(server.base, '/swipe')).text();
      assert.match(swipe, /data-testid="nav-login-email"/);
      assert.doesNotMatch(swipe, /nav-login-(linear|github|jira)|preview-add-local/);

      const guide = await (await get(server.base, '/getting-started.md')).text();
      assert.match(guide, /\[Continue with email\]\(http:\/\/127\.0\.0\.1:\d+\/auth\/email\)/);
      assert.doesNotMatch(guide, /Log in with Linear|\/auth\/linear/);

      for (const row of PUBLIC_ROUTES.filter(r => r.emailOnly === 'redirect')) {
        const res = await fetch(`${server.base}${concrete(row.path)}`, {
          method: row.method, redirect: 'manual',
          headers: row.method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : undefined,
          body: row.method === 'POST' ? 'name=x' : undefined,
        });
        assert.equal(res.status, 303, `${row.method} ${row.path}`);
        assert.equal(res.headers.get('location'), '/auth/email', `${row.method} ${row.path}`);
        assert.equal(res.headers.get('set-cookie'), null, `${row.method} ${row.path} wrote no session`);
      }
      assert.equal((await get(server.base, '/auth/email')).status, 200, 'the email door answers');
    } finally { await server.stop(); }

    const client = new MangoClient(server.dir);
    await client.connect();
    try {
      assert.equal((await client.db('linear-viewer').collection('accounts').find({}).toArray()).length, 0, 'no account row');
    } finally { await client.close?.(); }
  });

  test('policy unset: today\'s doors, and the Linear start answers as before', async () => {
    const server = await boot({ EMAIL_TRANSPORT: 'capture' });
    try {
      const landing = await (await get(server.base, '/')).text();
      assert.match(landing, /data-testid="landing-cta-linear"/);
      assert.match(landing, /data-testid="landing-cta-email"/);
      assert.match(landing, /Sign in above with the tracker your team already uses\./);
      const swipe = await (await get(server.base, '/swipe')).text();
      assert.match(swipe, /data-testid="nav-login-linear"/);
      assert.match(swipe, /data-testid="preview-add-local"/);
      const start = await get(server.base, '/auth/linear');
      assert.equal(start.status, 200, 'the Continue page, not a redirect to email');
    } finally { await server.stop(); }
  });
});
