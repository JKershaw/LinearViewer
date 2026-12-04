/**
 * LIN-4682: a forged Host header never reaches a public page in production.
 *
 * `/sitemap.xml` built its URLs from the Host header unless `PUBLIC_ORIGIN` was set, and answered
 * `Cache-Control: public, max-age=3600`; the Library's canonical tags and the landing and getting-started agent
 * prompts did the same through `publicOrigin(req, { safeHost: true })`, whose check filters characters, not hosts.
 * A shared cache that ignores Host could keep a page naming another site for an hour.
 *
 * This boots the real server.js in production with no PUBLIC_ORIGIN and sends `Host: evil.example` to every public
 * GET row of the signed-out census table (tests/unit/lib/signed-out-routes.js), so it finds any host-built URL,
 * not only the ones read for this ticket. It also pins the sitemap's refusal (503, no-store) and the robots.txt
 * line it drops, and that a configured PUBLIC_ORIGIN changes nothing.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4682-forged-host.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort, waitFor } from './helpers/server-boot.js';
import { PUBLIC_ROUTES, censusUrl } from './lib/signed-out-routes.js';
import { publicOrigin, isProduction, configuredPublicOrigin, CANONICAL_PUBLIC_ORIGIN } from '../../lib/public-origin.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EVIL = 'evil.example';

/** Boots server.js in production; `extra` adds env. Returns { port, stop }. */
async function boot(extra = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'lin-4682-'));
  const port = await freePort();
  const env = {
    PATH: process.env.PATH,
    HARBOUR_DATA_DIR: join(dataDir, 'data'),
    DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env'),
    NODE_ENV: 'production',
    PORT: String(port),
    SESSION_SECRET: randomBytes(24).toString('hex'),
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    OPENROUTER_API_KEY: '', OPENROUTER_FREE_TIER_KEY: '',
    ...extra,
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let exited = false;
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  child.once('exit', () => { exited = true; });
  await waitFor(() => exited || /Harbour running at/.test(output), 60000, () => `server.js did not start in 60s:\n${output}`);
  assert.ok(!exited, `server.js exited before listening:\n${output}`);
  return {
    port,
    async stop() {
      if (child.exitCode === null) {
        const gone = new Promise(resolve => child.once('exit', resolve));
        child.kill('SIGTERM');
        await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 5000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** A GET with a chosen Host header (fetch will not send one), as the production proxy would pass it on. */
function get(port, path, host) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path, method: 'GET',
      headers: { host, accept: 'text/html,*/*', 'x-forwarded-proto': 'https' },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('publicOrigin in public-page mode (LIN-4682)', () => {
  const req = (host) => ({ protocol: 'https', get: (n) => (n.toLowerCase() === 'host' ? host : undefined) });

  test('production with no configured origin ignores Host and answers the canonical origin', () => {
    const env = { NODE_ENV: 'production' };
    assert.strictEqual(publicOrigin(req(EVIL), { env, safeHost: true }), CANONICAL_PUBLIC_ORIGIN);
    assert.strictEqual(publicOrigin(req('harbour.cat'), { env, safeHost: true }), CANONICAL_PUBLIC_ORIGIN);
  });

  test('a configured origin wins in production; outside production the validated Host is kept as before', () => {
    assert.strictEqual(publicOrigin(req(EVIL), { env: { NODE_ENV: 'production', PUBLIC_ORIGIN: 'https://h.example' }, safeHost: true }), 'https://h.example');
    assert.strictEqual(publicOrigin(req('localhost:3000'), { env: { NODE_ENV: 'development' }, safeHost: true }), 'https://localhost:3000');
    assert.strictEqual(publicOrigin(req(EVIL), { env: { NODE_ENV: 'test' }, safeHost: true }), `https://${EVIL}`);
  });

  test('the non-public mode is unchanged: Host-derived (callers that must refuse use requestOriginOrNull)', () => {
    assert.strictEqual(publicOrigin(req('h.example'), { env: { NODE_ENV: 'production' } }), 'https://h.example');
  });

  test('isProduction and configuredPublicOrigin read only their env', () => {
    assert.strictEqual(isProduction({ NODE_ENV: 'production' }), true);
    for (const NODE_ENV of [undefined, 'development', 'test', 'Production']) assert.strictEqual(isProduction({ NODE_ENV }), false, String(NODE_ENV));
    assert.strictEqual(configuredPublicOrigin({}), null);
    assert.strictEqual(configuredPublicOrigin({ PUBLIC_ORIGIN: 'harbour.cat' }), null, 'an invalid value is none');
    assert.strictEqual(configuredPublicOrigin({ PUBLIC_ORIGIN: 'https://h.example/x' }), 'https://h.example');
  });
});

describe('production with no PUBLIC_ORIGIN, Host forged (LIN-4682)', () => {
  let server;
  before(async () => { server = await boot(); });
  after(async () => { if (server) await server.stop(); });

  test('no public page carries the forged host, in its body or its headers', async () => {
    const rows = PUBLIC_ROUTES.filter(r => r.method === 'GET' && !r.refuses);
    const values = { identifier: 'DEMO-1', n: '1', token: randomBytes(24).toString('base64url'), file: 'none', provider: 'jira', slug: 'none' };
    const leaks = [];
    let pages = 0;
    for (const r of rows) {
      const url = censusUrl(r.path, values);
      const res = await get(server.port, url, EVIL);
      if (res.status === 200) pages += 1;
      const where = [res.body.includes(EVIL) && 'body', JSON.stringify(res.headers).includes(EVIL) && 'headers'].filter(Boolean);
      if (where.length) leaks.push(`GET ${url} (${res.status}): ${where.join(' and ')}`);
    }
    assert.ok(pages >= 15, `read the public pages (${pages} answered 200)`);
    assert.deepStrictEqual(leaks, []);
  });

  test('/sitemap.xml refuses with 503 and no-store, rather than name a guessed site', async () => {
    const res = await get(server.port, '/sitemap.xml', EVIL);
    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.headers['cache-control'], 'no-store');
    assert.ok(!res.body.includes('<urlset'));
  });

  test('/robots.txt drops its Sitemap line and still answers 200 (a robots 5xx reads as "disallow all")', async () => {
    const res = await get(server.port, '/robots.txt', EVIL);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body, 'User-agent: *\nAllow: /\n');
  });

  test('the Library and landing name the canonical origin', async () => {
    const library = await get(server.port, '/library', EVIL);
    assert.match(library.body, /<link rel="canonical" href="https:\/\/harbour\.cat\/library">/);
  });
});

describe('production with PUBLIC_ORIGIN set: nothing changes (LIN-4682)', () => {
  let server;
  const origin = 'https://configured.example';
  before(async () => { server = await boot({ PUBLIC_ORIGIN: origin }); });
  after(async () => { if (server) await server.stop(); });

  test('/sitemap.xml lists the configured origin with the hour of caching', async () => {
    const res = await get(server.port, '/sitemap.xml', EVIL);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['cache-control'], 'public, max-age=3600');
    assert.match(res.body, new RegExp(`<loc>${origin.replace(/\./g, '\\.')}/library</loc>`));
    assert.ok(!res.body.includes(EVIL));
  });

  test('/robots.txt points at the configured sitemap', async () => {
    const res = await get(server.port, '/robots.txt', EVIL);
    assert.strictEqual(res.body, `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`);
  });
});
