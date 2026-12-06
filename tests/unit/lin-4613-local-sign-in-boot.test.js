// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4613: the real server, booted with `HARBOUR_SIGN_IN=local` as `npx @jkershaw/harbour` boots it, from an empty
 * working folder.
 *
 * Piece A: started from a folder that is not the package, server.js serves its own landing and browser libraries and
 * writes nothing in that folder. Piece C: the cross-site witnesses of finding-3232e195 over the booted app (a
 * cookieless form POST, by `Sec-Fetch-Site`, by `Origin` alone and as `same-origin`, is never signed in and its write
 * does not happen; a cross-site or same-site GET gets no owner cookie; a GET like a typed URL, a same-origin GET and a
 * GET with no `Sec-Fetch-*` headers each sign in to the same owner workspace), the host check (421, no cookie), the
 * loopback bind, and the boot refusal in production. Requests go over `node:http` so the `Host` header is the one a
 * browser sends (`localhost:<port>`), to the address the server binds (`127.0.0.1`).
 *
 * The server runs with `NODE_ENV=test` (no live model catalogue call, as every booted server in this suite) and no
 * test routes; the bin's own environment (development, secrets, data folder) is pinned in lin-4613-harbour-bin.test.js
 * and run for real by the pack smoke (`npm run test:pack`).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4613-local-sign-in-boot.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { freePort, waitFor } from './helpers/server-boot.js';
import { archiveScriptHashes } from '../../lib/security-headers.js';
import { scriptBodyHash } from '../../lib/components/page.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = join(ROOT, 'server.js');

function send(port, method, path, { host = `localhost:${port}`, headers = {}, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolvePromise({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const setCookies = (res) => res.headers['set-cookie'] || [];
const sessionCookie = (res) => setCookies(res).map(c => c.split(';')[0]).find(c => c.startsWith('connect.sid=')) || null;
const themeCookie = (res) => setCookies(res).map(c => c.split(';')[0]).find(c => c.startsWith('theme=')) || null;

describe('server.js under HARBOUR_SIGN_IN=local, started from an empty folder (LIN-4613)', () => {
  let work;
  let cwd;
  let child;
  let output = '';
  let port;
  let ownerPath;

  before(async () => {
    work = mkdtempSync(join(tmpdir(), 'lin-4613-boot-'));
    cwd = join(work, 'cwd');
    mkdirSync(cwd);
    port = await freePort();
    child = spawn(process.execPath, [SERVER], {
      cwd,
      env: {
        PATH: process.env.PATH,
        // Keeps the hermetic suite's socket watcher (and any clock shift) on the child too.
        ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
        NODE_ENV: 'test',
        HARBOUR_SIGN_IN: 'local',
        HARBOUR_DATA_DIR: join(work, 'data'),
        DOTENV_CONFIG_PATH: join(work, 'no-such.env'),
        PORT: String(port),
        SESSION_SECRET: randomBytes(24).toString('hex'),
        CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        OPENROUTER_API_KEY: '', OPENROUTER_FREE_TIER_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    await waitFor(() => child.exitCode !== null || output.includes('Harbour running at'), 60000, () => `server.js did not start:\n${output}`);
    assert.equal(child.exitCode, null, `server.js exited:\n${output}`);
  });

  after(async () => {
    if (child && child.exitCode === null) {
      const gone = once(child, 'exit');
      child.kill('SIGTERM');
      await Promise.race([gone, new Promise(r => setTimeout(r, 10000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (work) rmSync(work, { recursive: true, force: true });
  });

  test('it prints the port it actually bound', () => {
    assert.match(output, new RegExp(`Harbour running at http://localhost:${port}\\b`));
  });

  test('piece A: the browser libraries and the landing are found from the package, not the working folder', async () => {
    for (const asset of ['/purify.min.js', '/marked.min.js', '/chart.umd.min.js', '/common.js']) {
      assert.equal((await send(port, 'GET', asset)).status, 200, asset);
    }
    // A cross-site GET is not signed in, so it gets the landing page: parsed from content/landing.md, not the
    // "Configuration Error" project a failed read used to turn into.
    const landing = await send(port, 'GET', '/', { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(landing.status, 200);
    assert.doesNotMatch(landing.body, /Configuration Error/);
    assert.match(landing.body, /data-testid="landing-cta-local"/, 'the one local door, a link to /');
  });

  test('(c) a GET like a typed URL signs in to the owner workspace; same-origin and no Sec-Fetch-* land on the same one', async () => {
    const typed = await send(port, 'GET', '/', { headers: { 'sec-fetch-site': 'none', accept: 'text/html' } });
    assert.equal(typed.status, 302);
    assert.match(typed.headers.location, /^\/workspace\/[^/]+\/$/);
    assert.ok(sessionCookie(typed), 'a session cookie');
    ownerPath = typed.headers.location;
    const page = await send(port, 'GET', ownerPath, { headers: { cookie: sessionCookie(typed) } });
    assert.equal(page.status, 200, 'the workspace opens with that cookie');
    for (const headers of [{ 'sec-fetch-site': 'same-origin' }, {}]) {
      const res = await send(port, 'GET', '/', { headers });
      assert.equal(res.status, 302, JSON.stringify(headers));
      assert.equal(res.headers.location, ownerPath, `${JSON.stringify(headers)}: the same account and workspace`);
      assert.ok(sessionCookie(res));
    }
  });

  test('(b) a cross-site or same-site GET with no cookie gets no owner session', async () => {
    for (const site of ['cross-site', 'same-site']) {
      const res = await send(port, 'GET', '/', { headers: { 'sec-fetch-site': site } });
      assert.equal(sessionCookie(res), null, `${site}: no session cookie`);
      assert.notEqual(res.status, 302, `${site}: not sent into the workspace`);
    }
  });

  test('(a) a cookieless form POST is never signed in and its write does not happen; the same write with the owner\'s cookie does', async () => {
    assert.ok(ownerPath, 'test (c) found the owner workspace');
    const write = `${ownerPath}settings/theme`;
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    for (const headers of [
      { ...form, 'sec-fetch-site': 'cross-site', origin: 'http://evil.example' },
      { ...form, origin: 'http://evil.example' },
      { ...form, 'sec-fetch-site': 'same-origin' },
    ]) {
      const res = await send(port, 'POST', write, { headers, body: 'theme=dark' });
      assert.equal(sessionCookie(res), null, `${JSON.stringify(headers)}: no session cookie`);
      assert.equal(themeCookie(res), null, `${JSON.stringify(headers)}: the theme write did not run`);
      assert.ok([401, 403].includes(res.status) || (res.status === 302 && res.headers.location === '/'), `${JSON.stringify(headers)}: refused, got ${res.status} ${res.headers.location || ''}`);
    }
    // The owner's next sign-in carries no dark theme: no write landed.
    const fresh = await send(port, 'GET', '/', { headers: { 'sec-fetch-site': 'none' } });
    assert.equal(themeCookie(fresh), null, 'no forged theme reached the owner account');

    // Control: the same write from the owner's own page (cookie, same-origin) lands, and the next sign-in sees it,
    // so the check above can see a write.
    const cookie = sessionCookie(fresh);
    const own = await send(port, 'POST', write, { headers: { ...form, cookie, 'sec-fetch-site': 'same-origin', origin: `http://localhost:${port}` }, body: 'theme=dark' });
    assert.equal(own.status, 302, `the owner's write is accepted, got ${own.status}`);
    const after = await send(port, 'GET', '/', { headers: { 'sec-fetch-site': 'none' } });
    assert.equal(themeCookie(after), 'theme=dark');
  });

  test('a request addressed to another host gets 421 and no cookie (no DNS rebinding to the owner)', async () => {
    for (const host of ['evil.example', `evil.example:${port}`, `localhost.evil.example:${port}`]) {
      const res = await send(port, 'GET', '/', { host, headers: { 'sec-fetch-site': 'none' } });
      assert.equal(res.status, 421, host);
      assert.deepEqual(setCookies(res), [], `${host}: no cookie`);
    }
    assert.equal((await send(port, 'GET', '/health', { host: 'evil.example' })).status, 421, 'above /health too');
    assert.equal((await send(port, 'GET', '/health', { host: `127.0.0.1:${port}` })).status, 200);
  });

  test('a state-changing request from another localhost port, even with the owner\'s cookie, is refused', async () => {
    const signedIn = await send(port, 'GET', '/', { headers: { 'sec-fetch-site': 'none' } });
    const res = await send(port, 'POST', `${ownerPath}settings/theme`, { headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: sessionCookie(signedIn), 'sec-fetch-site': 'same-site', origin: 'http://localhost:5173' }, body: 'theme=light' });
    assert.equal(res.status, 403);
  });

  test('it listens on 127.0.0.1 only: [::1] on the same port is refused', async () => {
    const result = await new Promise((r) => {
      const socket = connect({ host: '::1', port });
      socket.once('connect', () => { socket.destroy(); r('connected'); });
      socket.once('error', (err) => r(err.code));
    });
    // A hostless listen binds the dual-stack wildcard and accepts this. A machine with no IPv6 refuses either way
    // (EADDRNOTAVAIL/ENETUNREACH); server.js's listen call is pinned below in the text check too.
    assert.notEqual(result, 'connected');
    const src = readFileSync(SERVER, 'utf8');
    assert.ok(src.includes('app.listen(PORT, listenHost(process.env), () => {'), 'server.js passes the local listen host');
  });

  test('piece A: nothing was written into the working folder', () => {
    assert.deepEqual(readdirSync(cwd), []);
  });
});

describe('server.js refuses HARBOUR_SIGN_IN=local in production, before the database is touched (LIN-4613)', () => {
  for (const [name, extra] of [['NODE_ENV=production', {}], ['a Railway deployment', { RAILWAY_ENVIRONMENT_ID: 'env-1' }]]) {
    test(name, () => {
      const work = mkdtempSync(join(tmpdir(), 'lin-4613-refuse-'));
      const dataDir = join(work, 'data');
      try {
        const res = spawnSync(process.execPath, [SERVER], {
          cwd: work,
          env: {
            PATH: process.env.PATH, NODE_ENV: 'production', HARBOUR_SIGN_IN: 'local', HARBOUR_DATA_DIR: dataDir,
            DOTENV_CONFIG_PATH: join(work, 'no-such.env'), PORT: '0',
            SESSION_SECRET: 'a-real-random-secret-value', CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
            ...extra,
          },
          encoding: 'utf8',
          timeout: 60000,
        });
        assert.equal(res.status, 1, `exit 1, got ${res.status}\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stderr, /HARBOUR_SIGN_IN=local .*refused when NODE_ENV=production/);
        assert.doesNotMatch(res.stdout, /Harbour running at/);
        assert.equal(existsSync(dataDir), false, 'the data folder was never opened');
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    });
  }
});

describe('piece A: the static shape that lets the package ship without tests/ (LIN-4613)', () => {
  test('server.js has no static import of routes/test.js; it is imported inside the test-routes branch', () => {
    const src = readFileSync(SERVER, 'utf8');
    assert.doesNotMatch(src, /^import [^\n]*from '\.\/routes\/test\.js'/m);
    const branch = src.indexOf('if (testRoutesEnabled(process.env)) {\n');
    const dynamic = src.indexOf("await import('./routes/test.js')");
    assert.ok(branch > 0 && dynamic > branch && dynamic - branch < 400, 'the dynamic import sits at the top of the test-routes branch');
  });

  test('a package without docs/archive still loads the security headers: no archive, no extra hashes', () => {
    const work = mkdtempSync(join(tmpdir(), 'lin-4613-archive-'));
    try {
      assert.deepEqual(archiveScriptHashes(join(work, 'no-archive')), []);
      // Any other read error still fails the boot: a file where the folder should be.
      const notDir = join(work, 'file');
      spawnSync(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(notDir)}, 'x')`]);
      assert.throws(() => archiveScriptHashes(notDir), /ENOTDIR/);
      // An archive that is there is still hashed: one inline script, one hash; a src script and a JSON block need none.
      // (LIN-4762: the real archive is workshop-only; tests/unit/workshop/lin-4613-archive-hashes.test.js reads it.)
      const archive = join(work, 'archive');
      mkdirSync(archive);
      writeFileSync(join(archive, '1.html'), '<script>run()</script><script src="/x.js"></script><script type="application/json">{}</script>');
      assert.deepEqual(archiveScriptHashes(archive), [scriptBodyHash('run()')]);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
