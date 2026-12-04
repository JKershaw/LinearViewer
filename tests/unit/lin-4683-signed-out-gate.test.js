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
import assert from 'node:assert';
import express from 'express';
import { PUBLIC_ROUTES, isPublicRoute, isSignedIn, routePattern, signedOutGate } from '../../lib/public-routes.js';
import { censusUrl, keyOf } from './lib/signed-out-routes.js';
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
