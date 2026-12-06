// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4640: the signed-out route census.
 *
 * Access in Harbour is decided handler by handler, so no list existed of the routes a signed-out
 * visitor can reach. This test is that list, kept honest: it boots the real `server.js` as a child
 * process in production mode, reads every route the live app registered
 * (tests/unit/helpers/route-census-hook.mjs), sends each one a request with no session, and compares
 * the answers with the public list (lib/public-routes.js) through the comparison in
 * tests/unit/lib/signed-out-routes.js. It fails when:
 *   1. a route has no row and does not refuse (an undecided new route);
 *   2. a row names a route that is gone (a stale decision);
 *   3. a route with no row answers instead of refusing (2xx, 400, 5xx, a redirect elsewhere, or a
 *      session cookie): a 400 counts, since it can mean a handler reads the body before access;
 *   4. a second account's cookie on the first account's workspace key answers anything other than
 *      what a key nobody holds answers;
 *   5. a path `isAuthExemptPath` exempts from sign-in has no row;
 *   6. a page the hourly public-page scanner scans has no public row;
 *   7. a public row that answers a signed-out visitor with an HTML page is neither scanned nor marked
 *      `unscanned` with its reason (LIN-4682, the other side of 6).
 * Plus: a new path-scoped middleware, a file in `public/` that is not code or an asset, and any
 * socket the booted server opens off the machine. And, since LIN-4683: a route under a `credential`
 * prefix row that answers a request with no credential; a path no row names that is not refused by
 * the signed-out gate; the bearer APIs no longer reaching their own check; a layer before the gate
 * that is not audited in PRE_GATE_LAYERS.
 *
 * The list is also the allow-list of the signed-out gate (`signedOutGate`, lib/public-routes.js,
 * LIN-4683), which refuses any signed-out request it does not name: default-deny is the cause fix,
 * and this census proves the list and the gate's position stay what they say.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4640-signed-out-route-census.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { freePort, waitFor } from './helpers/server-boot.js';
import { walkStack } from './helpers/route-census-hook.mjs';
import {
  STATIC_EXTENSIONS, STATIC_FILES, STATIC_PROBE, PRE_GATE_LAYERS, GATE_LAYER,
  keyOf, censusUrl, refusalOf, compareCensus, crossAccountLeaks, exemptWithoutRow, scannedWithoutRow, htmlPagesUnscanned
} from './lib/signed-out-routes.js';
import { PUBLIC_ROUTES } from '../../lib/public-routes.js';
import { isAuthExemptPath } from '../../lib/guest-task-path.js';
import { discoverPublicPages } from '../../lib/scan-public-pages.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = join(ROOT, 'tests/unit/helpers/route-census-hook.mjs');
/** Research's count at 93705cc0b: 325 method and path pairs. A walk that finds far fewer has skipped a layer. */
const ROUTE_FLOOR = 316;

// ---------------------------------------------------------------------------
// Self-tests: the walk and the comparison, on synthetic input.
// ---------------------------------------------------------------------------

/** A synthetic app whose layers record their mount path the way the hook's patched `use` does. */
function syntheticApp(build) {
  const mounts = new WeakMap();
  const record = (router) => {
    const use = router.use.bind(router);
    router.use = (...args) => {
      const before = router.stack.length;
      const out = use(...args);
      const first = args[0];
      for (let i = before; i < router.stack.length; i++) mounts.set(router.stack[i], typeof first === 'function' ? '/' : first);
      return out;
    };
    return router;
  };
  const app = express();
  app.lazyrouter();
  // Express's own root middleware (query, expressInit), added before any `use` could be recorded.
  for (const layer of app._router.stack) mounts.set(layer, '/');
  record(app._router);
  build(app, () => record(express.Router()));
  return { stack: app._router.stack, mounts };
}

describe('route census hook: the walk (LIN-4640)', () => {
  test('lists a path-mounted nested router, a table-registered route and a scoped middleware, by literal path', () => {
    const { stack, mounts } = syntheticApp((app, Router) => {
      const inner = Router();
      inner.get('/leaf/:id', () => {});
      const outer = Router();
      outer.use('/inner', inner);
      outer.post('/', () => {});
      app.use('/outer', outer);
      for (const path of ['/from-table-a', '/from-table-b']) app.get(path, () => {});
      app.use('/gated', function gate(_req, _res, next) { next(); });
      app.use(function everywhere(_req, _res, next) { next(); });
      const anyVerb = Router();
      anyVerb.all('/any', () => {}); // a router's `all` is one route with `_all`; `app.all` registers every verb
      app.use(anyVerb);
    });
    const { routes, mounts: scoped } = walkStack(stack, mounts);
    assert.deepStrictEqual(routes.map(keyOf).sort(), [
      'ALL /any', 'GET /from-table-a', 'GET /from-table-b', 'GET /outer/inner/leaf/:id', 'POST /outer'
    ]);
    assert.deepStrictEqual(scoped, [{ path: '/gated', name: 'gate' }], 'root middleware is not listed; path-scoped middleware is');
  });

  test('throws on a router mounted at a regex, and on a regex route path, rather than skipping it', () => {
    const regexMount = syntheticApp((app, Router) => {
      const r = Router();
      r.get('/x', () => {});
      app.use(/^\/re/, r);
    });
    assert.throws(() => walkStack(regexMount.stack, regexMount.mounts), /unclassifiable layer/);
    const regexRoute = syntheticApp((app) => { app.get(/^\/re$/, () => {}); });
    assert.throws(() => walkStack(regexRoute.stack, regexRoute.mounts), /unclassifiable route path/);
  });

  test('throws on a layer whose mount path was never recorded', () => {
    const { stack } = syntheticApp((app, Router) => {
      const r = Router();
      r.get('/x', () => {});
      app.use('/m', r);
    });
    assert.throws(() => walkStack(stack, new WeakMap()), /no literal mount path/);
  });
});

describe('census comparison (LIN-4640)', () => {
  const table = [{ method: 'GET', path: '/open', kind: 'page', reason: 'r' }];
  const refused = { status: 404 };

  test('an undecided route that answers fails; one that refuses passes', () => {
    const answers = new Map([['GET /open', { status: 200 }], ['GET /new', { status: 200 }], ['GET /closed', refused]]);
    const live = [{ method: 'GET', path: '/open' }, { method: 'GET', path: '/new' }, { method: 'GET', path: '/closed' }];
    const out = compareCensus({ live, answers, table, mounts: [] });
    assert.deepStrictEqual(out.answering, ['GET /new: no row, and a signed-out request got 200']);
    assert.deepStrictEqual(out.undecided, []);
    assert.deepStrictEqual(out.stale, []);
  });

  test('a row marked refuses is still checked: answering fails it, refusing passes it', () => {
    const rows = [{ method: 'POST', path: '/auth/x', kind: 'sign-in', reason: 'r', refuses: true }];
    const live = [{ method: 'POST', path: '/auth/x' }];
    assert.deepStrictEqual(compareCensus({ live, answers: new Map([['POST /auth/x', { status: 200 }]]), table: rows, mounts: [] }).answering,
      ['POST /auth/x: its row says it refuses, and a signed-out request got 200']);
    assert.deepStrictEqual(compareCensus({ live, answers: new Map([['POST /auth/x', { status: 401 }]]), table: rows, mounts: [] }).answering, []);
    assert.deepStrictEqual(compareCensus({ live: [], answers: new Map(), table: rows, mounts: [] }).stale, ['POST /auth/x: a row whose route is gone']);
  });

  test('a route never probed is undecided', () => {
    const out = compareCensus({ live: [{ method: 'GET', path: '/unprobed' }], answers: new Map(), table: [], mounts: [] });
    assert.deepStrictEqual(out.undecided, ['GET /unprobed: no row and never probed']);
  });

  test('a row whose route is gone fails', () => {
    const out = compareCensus({ live: [], answers: new Map(), table, mounts: [] });
    assert.deepStrictEqual(out.stale, ['GET /open: a row whose route is gone']);
  });

  test('a 400, a 5xx, a redirect elsewhere and a session cookie each count as answering', () => {
    for (const [answer, why] of [
      [{ status: 400 }, '400'],
      [{ status: 500 }, '500'],
      [{ status: 302, location: '/workspace/x/' }, '302 to /workspace/x/'],
      [{ status: 404, setsSession: true }, 'sets a session cookie (status 404)']
    ]) {
      const out = compareCensus({ live: [{ method: 'POST', path: '/w' }], answers: new Map([['POST /w', answer]]), table: [], mounts: [] });
      assert.deepStrictEqual(out.answering, [`POST /w: no row, and a signed-out request got ${why}`]);
    }
  });

  test('401, 403, 404 and a redirect to / or to sign-in refuse', () => {
    for (const answer of [{ status: 401 }, { status: 403 }, { status: 404 }, { status: 302, location: '/' }, { status: 302, location: '/?next=x' }, { status: 303, location: '/auth/email' }]) {
      assert.strictEqual(refusalOf(answer).refuses, true, JSON.stringify(answer));
    }
  });

  test('a new path-scoped middleware fails, and a listed one that is gone fails', () => {
    const out = compareCensus({ live: [], liveMounts: [{ path: '/new', name: 'gate' }], answers: new Map(), table: [], mounts: [{ path: '/old', name: 'gate' }] });
    assert.deepStrictEqual(out.newMounts, ['gate at /new']);
    assert.deepStrictEqual(out.staleMounts, ['gate at /old']);
  });

  test('cross-account: another account\'s key answering differently from a missing key is a leak', () => {
    const cross = new Map([['GET /workspace/:urlKey/a', { status: 200 }], ['GET /workspace/:urlKey/b', { status: 404 }]]);
    const missing = new Map([['GET /workspace/:urlKey/a', { status: 404 }], ['GET /workspace/:urlKey/b', { status: 404 }]]);
    assert.deepStrictEqual(crossAccountLeaks(cross, missing), ['GET /workspace/:urlKey/a: another account\'s key answered 200, a missing key 404']);
  });

  test('an exempt path with no row fails (check 5)', () => {
    const live = [{ method: 'GET', path: '/privacy' }, { method: 'GET', path: '/settings' }];
    assert.deepStrictEqual(exemptWithoutRow(live, isAuthExemptPath, []), ['GET /privacy: exempt from sign-in by isAuthExemptPath but has no row']);
  });

  test('a credential row: a route under it that refuses passes, one that answers fails, and a row with no route under it is stale (LIN-4683)', () => {
    const rows = [{ method: 'ALL', path: '/api/bearer/*', kind: 'credential', reason: 'r' }];
    const live = [{ method: 'GET', path: '/api/bearer/a' }, { method: 'POST', path: '/api/bearer/:id/b' }];
    const answers = new Map([['GET /api/bearer/a', { status: 401 }], ['POST /api/bearer/:id/b', { status: 200 }]]);
    const out = compareCensus({ live, answers, table: rows, mounts: [] });
    assert.deepStrictEqual(out.answering, ['POST /api/bearer/:id/b: under the credential row /api/bearer/*, so it must refuse a request with no credential, and a signed-out request got 200']);
    assert.deepStrictEqual(out.stale, []);
    assert.deepStrictEqual(compareCensus({ live: [{ method: 'GET', path: '/api/bearerx' }], answers: new Map([['GET /api/bearerx', { status: 401 }]]), table: rows, mounts: [] }).stale,
      ['ALL /api/bearer/*: a credential row no live route sits under']);
  });

  test('a scanned public page with no public GET row fails (check 6)', () => {
    assert.deepStrictEqual(scannedWithoutRow(['/open', '/secret'], table), ['/secret: scanned as public but no public GET row covers it']);
  });

  test('every row has a reason, a known kind, and is unique', () => {
    const kinds = new Set(['page', 'asset', 'sign-in', 'account', 'token', 'probe', 'credential']);
    const seen = new Set();
    for (const row of PUBLIC_ROUTES) {
      assert.ok(row.reason && row.reason.length > 5, `${keyOf(row)} has a reason`);
      assert.ok(kinds.has(row.kind), `${keyOf(row)} has a known kind`);
      assert.ok(!seen.has(keyOf(row)), `${keyOf(row)} is listed once`);
      seen.add(keyOf(row));
    }
  });
});

// ---------------------------------------------------------------------------
// The live census: the real server, booted in production mode.
// ---------------------------------------------------------------------------

/** Static files: every file under public/ is code or an asset, or is listed with a reason. */
describe('static public/ is code and assets only (LIN-4640)', () => {
  test('every file under public/ has an asset extension or a row', () => {
    const listed = new Set(STATIC_FILES.map(f => f.path));
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
    const files = walk(join(ROOT, 'public')).map(f => relative(ROOT, f));
    const odd = files.filter(f => !STATIC_EXTENSIONS.includes(extname(f)) && !listed.has(f));
    assert.deepStrictEqual(odd, [], 'a file express.static serves to anyone that is not code or an asset: list it in STATIC_FILES with a reason, or move it out of public/');
    for (const f of listed) assert.ok(files.includes(f), `${f} is listed in STATIC_FILES but is gone`);
  });
});

describe('the signed-out route census, live (LIN-4640)', () => {
  let child;
  let dataDir;
  let base;
  let census;
  let escapesPath;
  let output = '';
  let address = 0;

  /** One request, from its own forwarded address so the per-address limiters stay out of the way. */
  async function send(method, url, { cookie, body, form, authorization } = {}) {
    address += 1;
    const headers = {
      accept: 'text/html,application/json',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': `10.${(address >> 16) & 255}.${(address >> 8) & 255}.${address & 255}`
    };
    if (cookie) headers.cookie = cookie;
    if (authorization) headers.authorization = authorization;
    const init = { method, headers, redirect: 'manual' };
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      init.body = new URLSearchParams(form).toString();
    } else if (method !== 'GET' && method !== 'HEAD') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }
    const res = await fetch(base + url, init);
    const text = await res.text();
    const setCookie = res.headers.getSetCookie();
    return {
      status: res.status,
      location: res.headers.get('location') || '',
      setsSession: setCookie.some(c => c.startsWith('connect.sid=')),
      session: (setCookie.find(c => c.startsWith('connect.sid=')) || '').split(';')[0],
      json: () => JSON.parse(text)
    };
  }

  /** Runs `fn` over `items`, `width` at a time, in order. */
  async function inBatches(items, width, fn) {
    const out = [];
    for (let i = 0; i < items.length; i += width) out.push(...await Promise.all(items.slice(i, i + width).map(fn)));
    return out;
  }

  /**
   * An account with one local workspace, made the way a visitor makes one: open a page carrying the create form
   * (a signed-out preview), then post its form with the nonce that page rendered (LIN-4687).
   */
  async function newAccount(name) {
    const page = await fetch(`${base}/swim`, { headers: { accept: 'text/html', 'x-forwarded-proto': 'https', 'x-forwarded-for': '10.255.255.1' } });
    const nonce = (/<form\b[^>]*\baction="\/workspace\/new"[^>]*>[\s\S]*?<input type="hidden" name="nonce" value="([^"]*)">/.exec(await page.text()) || [])[1];
    assert.ok(nonce, `the signed-out preview renders the create form with a nonce (got ${page.status})`);
    const res = await send('POST', '/workspace/new', { form: { name, nonce } });
    const urlKey = decodeURIComponent((/^\/workspace\/([^/]+)\/$/.exec(res.location) || [])[1] || '');
    assert.ok(urlKey && res.session, `POST /workspace/new signs in (got ${res.status} to ${res.location})`);
    // The one-time email prompt (routes/email-auth.js) redirects the first workspace-root page of a
    // session, whatever its key. Spend it here, so it cannot read as a difference between two keys.
    const first = await send('GET', `/workspace/${encodeURIComponent(urlKey)}/`, { cookie: res.session });
    assert.ok(first.status === 200 || first.location.startsWith('/auth/email/register'), `the first workspace page: ${first.status} to ${first.location}`);
    return { urlKey, cookie: res.session };
  }

  /** An account reads its own workspace: so a 404 on another key is a refusal, not a broken cookie. */
  async function assertReadsOwn(who, when) {
    for (const path of ['/', '/settings']) {
      const own = await send('GET', `/workspace/${encodeURIComponent(who.urlKey)}${path}`, { cookie: who.cookie });
      assert.strictEqual(own.status, 200, `${when}: an account reads its own workspace${path}, got ${own.status} to ${own.location}`);
    }
  }

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'lin-4640-'));
    const routesPath = join(dataDir, 'routes.json');
    escapesPath = join(dataDir, 'escapes.jsonl');
    const port = await freePort();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const origin = 'https://census.invalid';
    const env = {
      PATH: process.env.PATH,
      // Keeps the hermetic suite's own socket watcher (and any clock shift) on the child too.
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${JSON.stringify(HOOK)}`].filter(Boolean).join(' '),
      ROUTE_CENSUS_OUT: routesPath,
      ROUTE_CENSUS_ESCAPES: escapesPath,
      ROUTE_CENSUS_OFFLINE: '1',
      HARBOUR_DATA_DIR: join(dataDir, 'data'),
      // dotenv/config reads .env from the cwd: point it at nothing, so a developer's .env cannot change the census.
      DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env'),
      NODE_ENV: 'production',
      PORT: String(port),
      SESSION_SECRET: randomBytes(24).toString('hex'),
      CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      PUBLIC_ORIGIN: origin,
      // Sign-in settings filled, so the sign-in routes answer as they do in production, not 503.
      LINEAR_CLIENT_ID: 'census-linear-client', LINEAR_CLIENT_SECRET: 'census-linear-secret', LINEAR_REDIRECT_URI: `${origin}/auth/callback`,
      JIRA_CLIENT_ID: 'census-jira-client', JIRA_CLIENT_SECRET: 'census-jira-secret', JIRA_REDIRECT_URI: `${origin}/auth/jira/oauth/callback`,
      GITHUB_CLIENT_ID: 'census-github-client', GITHUB_CLIENT_SECRET: 'census-github-secret', GITHUB_APP_ID: '1',
      GITHUB_APP_SLUG: 'census-app', GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }),
      RESEND_API_KEY: 'census-resend-key', EMAIL_FROM: 'census@census.invalid',
      OPENROUTER_API_KEY: '', OPENROUTER_FREE_TIER_KEY: ''
    };
    child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    let exited = false;
    child.once('exit', () => { exited = true; });
    await waitFor(() => exited || /Harbour running at/.test(output), 60000, () => `server.js did not start in 60s:\n${output}`);
    assert.ok(!exited, `server.js exited before listening:\n${output}`);
    census = JSON.parse(readFileSync(routesPath, 'utf8'));
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (child && child.exitCode === null) {
      const gone = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 5000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  let owner;
  let other;
  let signedOut;
  const values = () => ({ urlKey: owner.urlKey, identifier: 'LOCAL-1', issueId: 'LOCAL-1', issueIdentifier: 'LOCAL-1', n: '1', provider: 'jira', token: randomBytes(24).toString('base64url'), file: 'census-none' });

  test('the walk read the whole live app', () => {
    assert.ok(!census.error, census.error);
    assert.ok(census.routes.length >= ROUTE_FLOOR, `expected at least ${ROUTE_FLOOR} routes, the walk found ${census.routes.length}: it has skipped a layer`);
  });

  test('two accounts, each signed in to its own workspace', async () => {
    owner = await newAccount('Census owner');
    other = await newAccount('Census other');
    assert.notStrictEqual(owner.urlKey, other.urlKey);
    for (const who of [owner, other]) await assertReadsOwn(who, 'before the sweeps');
  });

  test('every route refuses a signed-out visitor unless its row says why it is open (checks 1 to 3)', async () => {
    assert.ok(owner, 'needs the accounts');
    const probes = census.routes.filter(r => !(r.method === 'POST' && r.path === '/workspace/new'));
    const answers = await inBatches(probes, 8, async (r) => [keyOf(r), await send(r.method === 'ALL' ? 'GET' : r.method, censusUrl(r.path, values()))]);
    signedOut = new Map(answers);
    signedOut.set('POST /workspace/new', { status: 302, location: '/workspace/', setsSession: true });
    // CENSUS_REPORT=<file> writes every signed-out answer out, for a person reviewing the table.
    if (process.env.CENSUS_REPORT) writeFileSync(process.env.CENSUS_REPORT, JSON.stringify(Object.fromEntries(signedOut), null, 1));
    const out = compareCensus({ live: census.routes, liveMounts: census.mounts, answers: signedOut });
    assert.deepStrictEqual(out.undecided, [], 'routes with no decision');
    assert.deepStrictEqual(out.answering, [], 'routes with no row that answer a signed-out request: add a row with the reason it is public, or make it refuse');
    assert.deepStrictEqual(out.stale, [], 'rows whose route is gone: remove the row');
    assert.deepStrictEqual(out.newMounts, [], 'a new path-scoped middleware: list it in KNOWN_MOUNTS with what it does');
    assert.deepStrictEqual(out.staleMounts, [], 'a KNOWN_MOUNTS entry that is gone');
  });

  test('another account\'s cookie on a workspace key answers what a missing key answers (check 4)', async () => {
    assert.ok(owner && other, 'needs the accounts');
    const workspace = census.routes.filter(r => r.path.includes(':urlKey'));
    assert.ok(workspace.length > 100, `expected the workspace routes, found ${workspace.length}`);
    // `/remove` last: if it ever acted it would sign the second account out, and that must not mask the rest.
    const ordered = [...workspace.filter(r => !r.path.endsWith('/remove')), ...workspace.filter(r => r.path.endsWith('/remove'))];
    const missingKey = `census-none-${randomBytes(4).toString('hex')}`;
    const run = (urlKey) => inBatches(ordered, 8, async (r) => [keyOf(r), await send(r.method === 'ALL' ? 'GET' : r.method, censusUrl(r.path, { ...values(), urlKey }), { cookie: other.cookie })]);
    const missing = new Map(await run(missingKey));
    const cross = new Map(await run(owner.urlKey));
    assert.deepStrictEqual([...missing].filter(([, a]) => !refusalOf(a).refuses).map(([k, a]) => `${k}: a key nobody holds got ${refusalOf(a).why}`), [], 'a workspace route that answers a key the session does not hold');
    assert.deepStrictEqual(crossAccountLeaks(cross, missing), [], 'a workspace route that answers another account differently from a key nobody holds');
    for (const who of [owner, other]) await assertReadsOwn(who, 'after the cross-account sweep');
  });

  test('every path isAuthExemptPath exempts is a row (check 5)', () => {
    assert.deepStrictEqual(exemptWithoutRow(census.routes, isAuthExemptPath, PUBLIC_ROUTES, { urlKey: 'census' }), []);
  });

  test('every page the hourly public-page scanner scans is a public GET row (check 6)', async () => {
    const pages = await discoverPublicPages(base, { maxArchive: 0 });
    assert.ok(pages.length >= 3, 'the scanner\'s own page list');
    assert.deepStrictEqual(scannedWithoutRow(pages), []);
  });

  test('every public HTML page is scanned hourly or says why not (check 7, LIN-4682)', async () => {
    assert.ok(owner, 'needs the accounts');
    // The scanner probes the archive too; the production server redirects plain http, so say the hop was https.
    const viaHttps = (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, 'x-forwarded-proto': 'https' } });
    // LIN-4762: no separate "the scanner reached the archive" check. The archive is workshop-only, so a public tree serves
    // none and the probe stops at its first 404. Where it is served, GET /archive/:n answers 200 HTML below (the census
    // asks for /archive/1), so htmlPagesUnscanned fails unless the scanner reached it: the same guarantee, in both trees.
    const pages = await discoverPublicPages(base, { fetchImpl: viaHttps });
    const rows = PUBLIC_ROUTES.filter(r => r.method === 'GET' && !r.refuses);
    const html = [];
    for (const r of rows) {
      const res = await fetch(base + censusUrl(r.path, values()), {
        headers: { accept: 'text/html', 'x-forwarded-proto': 'https' }, redirect: 'manual'
      });
      await res.arrayBuffer();
      if (res.status === 200 && /^text\/html/.test(res.headers.get('content-type') || '')) html.push(keyOf(r));
    }
    assert.ok(html.includes('GET /getting-started') && html.includes('GET /swim') && html.includes('GET /ship'), `the census reads the pages row 23 named: ${html.join(', ')}`);
    assert.deepStrictEqual(htmlPagesUnscanned(html, pages), []);
  });

  test('a signed-out request to a path no row names is refused by the gate, not left to a 404 (LIN-4683)', async () => {
    assert.ok(owner, 'needs the accounts');
    // No route serves these, so without the gate each falls through to a 404: the gate's own answer
    // (a redirect to / for a page, the JSON 401 for an API path) is what proves it ran.
    for (const [method, url] of [['GET', '/__census-unnamed'], ['POST', '/__census-unnamed'], ['GET', `/workspace/${encodeURIComponent(owner.urlKey)}/__census-unnamed`], ['GET', '/auth/__census-unnamed']]) {
      const res = await send(method, url);
      assert.deepStrictEqual([res.status, res.location, res.setsSession], [302, '/', false], `${method} ${url}`);
    }
    const api = await send('GET', '/api/__census-unnamed');
    assert.strictEqual(api.status, 401);
    assert.deepStrictEqual(api.json(), { error: 'Not authenticated' });
    // Signed in, the same path is not the gate's: it falls through to the app's 404.
    assert.strictEqual((await send('GET', '/__census-unnamed', { cookie: owner.cookie })).status, 404);
  });

  test('the bearer APIs still reach their own credential check with no session (LIN-4683)', async () => {
    const junk = `Bearer ${randomBytes(24).toString('base64url')}`;
    for (const authorization of [junk, undefined]) {
      const proxy = await send('GET', '/api/proxy/me', { authorization });
      assert.strictEqual(proxy.status, 401);
      assert.strictEqual(proxy.json().code, 'PROXY_TOKEN_INVALID', `the proxy's own check answered (${authorization ? 'junk' : 'no'} bearer)`);
      const dispatch = await send('GET', '/api/dispatch/poll', { authorization });
      assert.strictEqual(dispatch.status, 401);
      assert.strictEqual(dispatch.json().code, 'DISPATCH_TOKEN_INVALID', `the dispatch check answered (${authorization ? 'junk' : 'no'} bearer)`);
    }
  });

  test('the signed-out gate is mounted once, and only the audited layers run before it (LIN-4683)', () => {
    const at = census.layers.indexOf(GATE_LAYER);
    assert.ok(at >= 0, `${GATE_LAYER} is not mounted: a signed-out request reaches every handler`);
    assert.strictEqual(census.layers.lastIndexOf(GATE_LAYER), at, 'the gate is mounted once');
    assert.deepStrictEqual(census.layers.slice(0, at), PRE_GATE_LAYERS.map(l => l.label),
      'a layer before the signed-out gate can answer a signed-out request the public list does not name: mount it after the gate, or audit it in PRE_GATE_LAYERS with its reason');
  });

  test('static public/ is served to a signed-out visitor, as the static rule assumes', async () => {
    const res = await send('GET', STATIC_PROBE);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.setsSession, false);
  });

  test('the booted server opened no socket off the machine', () => {
    const hits = existsSync(escapesPath) ? readFileSync(escapesPath, 'utf8').trim() : '';
    assert.strictEqual(hits, '', `non-loopback connections from the census server:\n${hits}`);
  });
});
