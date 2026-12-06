// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4683: default-deny for signed-out requests.
 *
 * lib/public-routes.js holds the one public list (also the signed-out route census's table) and
 * the gate server.js mounts. These tests pin the matcher (it must match exactly what Express routes,
 * no more) and the gate's decision on a synthetic app. The live proof, the real server booted with
 * every route probed, is tests/unit/lin-4640-signed-out-route-census.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4683-signed-out-gate.test.js
 */
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert';
import express from 'express';
import { PUBLIC_ROUTES, isPublicRoute, isSignedIn, refuseSignedOut, routePattern, signedOutGate } from '../../lib/public-routes.js';
import { censusUrl, keyOf } from './lib/signed-out-routes.js';
import { listen } from './lib/entrance-route-sweep.js';
import { isAuthExemptPath } from '../../lib/guest-task-path.js';

describe('the public list matcher (LIN-4683)', () => {
  test('every row matches its own sampled URL, by its method', () => {
    for (const row of PUBLIC_ROUTES) {
      const url = censusUrl(row.path, { n: '7', token: 'abc', file: 'kit.sh', provider: 'jira', slug: 'doc', identifier: 'LOCAL-1' }).split('?')[0];
      const method = row.method === 'ALL' ? 'DELETE' : row.method;
      assert.ok(isPublicRoute(method, url), `${keyOf(row)} matches ${method} ${url}`);
    }
  });

  test('case and one trailing slash match, as Express routes them; HEAD is answered by a GET row', () => {
    for (const [method, path] of [['GET', '/PRIVACY'], ['GET', '/privacy/'], ['GET', '/T/abc'], ['GET', '/t/abc/'], ['HEAD', '/privacy'],
      ['GET', '/swipe'], ['GET', '/swipe/LOCAL-1'], ['GET', '/archive/12'], ['GET', '/library/figures/a/b.png'], ['get', '/terms'],
      ['GET', '/api/proxy/me'], ['POST', '/api/proxy/records'], ['PATCH', '/API/PROXY/x'], ['GET', '/api/dispatch/poll'], ['POST', '/api/dispatch/take/1']]) {
      assert.ok(isPublicRoute(method, path), `${method} ${path}`);
    }
  });

  test('lookalikes, other methods and paths Express would not route to a row do not match', () => {
    for (const [method, path] of [
      ['GET', '/privacy.bak'], ['GET', '/privacy//'], ['GET', '/t'], ['GET', '/t/'], ['GET', '//t/x'], ['GET', '/%74/x'], ['GET', '/t/a/b'],
      ['GET', '/archive/x'], ['GET', '/library.md'], ['GET', '/getting-started.md.bak'], ['GET', '/api/getting-started'],
      ['GET', '/api/proxyx'], ['GET', '/api/proxy'], ['GET', '/api/dispatchx/poll'], ['GET', '/workspace/x/api/proxy/me'],
      ['POST', '/privacy'], ['DELETE', '/t/abc'], ['GET', '/workspace/new'], ['POST', '/auth/jira'], ['GET', '/settings'],
      ['GET', '/workspace/alpha/'], ['GET', '/__rootmw'], [undefined, '/privacy'], ['GET', undefined]
    ]) {
      assert.ok(!isPublicRoute(method, path), `${method} ${path} must not match`);
    }
  });

  test('every path isAuthExemptPath exempts is named (the exemption is a subset of the list)', () => {
    for (const path of ['/logout', '/privacy', '/terms', '/styleguide', '/kpis', '/templates', '/getting-started', '/getting-started.md', '/archive/3', '/library', '/library/x', '/sitemap.xml', '/robots.txt', '/t/abc']) {
      assert.ok(isAuthExemptPath(path), `${path} is exempt`);
      assert.ok(isPublicRoute('GET', path), `${path} is named`);
    }
  });

  test('routePattern is Express\'s own: the same regexp a route of that path compiles to', () => {
    const app = express.Router();
    app.get('/library/:slug.md', () => {});
    assert.strictEqual(String(routePattern('/library/:slug.md')), String(app.stack[0].regexp));
  });
});

/**
 * A synthetic app shaped like server.js: a session layer, then the gate, then a root layer that
 * answers by testing req.path itself (the LIN-4640 reviewer's mutation, which the census could not
 * see), a route nobody named, and named routes. The session comes from a test header.
 */
function gatedApp(gate = signedOutGate) {
  const app = express();
  app.use((req, _res, next) => { req.session = JSON.parse(req.headers['x-test-session'] || '{}'); next(); });
  app.use(gate);
  app.use((req, res, next) => (req.path === '/__rootmw' ? res.send('leak') : next()));
  app.get('/unnamed', (_req, res) => res.send('open'));
  app.post('/unnamed', (_req, res) => res.send('open'));
  app.get('/workspace/:urlKey/api/unnamed', (_req, res) => res.json({ open: true }));
  app.get('/privacy', (_req, res) => res.send('privacy'));
  app.get('/api/proxy/me', (_req, res) => res.status(401).json({ code: 'PROXY_TOKEN_INVALID' }));
  return app;
}

async function answers(app, session) {
  const server = await listen(app);
  try {
    const out = {};
    for (const [method, url] of [['GET', '/__rootmw'], ['GET', '/unnamed'], ['POST', '/unnamed'], ['GET', '/workspace/alpha/api/unnamed'], ['GET', '/privacy'], ['HEAD', '/privacy'], ['GET', '/api/proxy/me']]) {
      const headers = session ? { 'x-test-session': JSON.stringify(session) } : {};
      const res = await fetch(server.base + url, { method, headers, redirect: 'manual' });
      const text = await res.text();
      out[`${method} ${url}`] = res.status >= 300 && res.status < 400 ? `${res.status} ${res.headers.get('location')}` : `${res.status} ${text}`;
    }
    return out;
  } finally {
    await server.close();
  }
}

describe('the signed-out gate (LIN-4683)', () => {
  test('signed out: a root layer and a route nobody named are refused; named routes answer', async () => {
    assert.deepStrictEqual(await answers(gatedApp()), {
      'GET /__rootmw': '302 /',
      'GET /unnamed': '302 /',
      'POST /unnamed': '302 /',
      'GET /workspace/alpha/api/unnamed': '401 {"error":"Not authenticated"}',
      'GET /privacy': '200 privacy',
      'HEAD /privacy': '200 ',
      'GET /api/proxy/me': '401 {"code":"PROXY_TOKEN_INVALID"}'
    });
  });

  test('signed in, by a workspace or by an email-only account, nothing is touched', async () => {
    const open = {
      'GET /__rootmw': '200 leak',
      'GET /unnamed': '200 open',
      'POST /unnamed': '200 open',
      'GET /workspace/alpha/api/unnamed': '200 {"open":true}',
      'GET /privacy': '200 privacy',
      'HEAD /privacy': '200 ',
      'GET /api/proxy/me': '401 {"code":"PROXY_TOKEN_INVALID"}'
    };
    assert.deepStrictEqual(await answers(gatedApp(), { workspaces: [{ id: 'w', urlKey: 'alpha' }] }), open);
    assert.deepStrictEqual(await answers(gatedApp(), { accountId: 'acct-1' }), open);
  });

  test('one refusal: the gate and workspaceFromUrl both answer through refuseSignedOut', () => {
    const answer = path => {
      const out = {};
      const res = { redirect: to => { out.redirect = to; }, status: code => { out.status = code; return res; }, json: body => { out.body = body; } };
      refuseSignedOut({ path }, res);
      return out;
    };
    assert.deepStrictEqual(answer('/workspace/a/api/x'), { status: 401, body: { error: 'Not authenticated' } });
    assert.deepStrictEqual(answer('/workspace/a/'), { redirect: '/' });
    const server = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
    const fn = server.slice(server.indexOf('function workspaceFromUrl('));
    assert.match(fn.slice(0, fn.indexOf('\n}\n')), /return refuseSignedOut\(req, res\)/);
  });

  test('isSignedIn: a workspace or an account; an empty or missing session is signed out', () => {
    assert.strictEqual(isSignedIn({ workspaces: [{ id: 'w' }] }), true);
    assert.strictEqual(isSignedIn({ accountId: 'a' }), true);
    for (const session of [undefined, null, {}, { workspaces: [] }, { workspaces: 'x' }, { accountId: '' }, { cookie: {} }]) {
      assert.strictEqual(isSignedIn(session), false, JSON.stringify(session));
    }
  });
});
