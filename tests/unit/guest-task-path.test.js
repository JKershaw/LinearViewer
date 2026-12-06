// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3330 / LIN-3346 — lib/guest-task-path.js, the ONE predicate for the two
 * auth-middleware exemptions (the token-refresh `app.use` in server.js and
 * `lib/pat-session.js`), `isAuthExemptPath`.
 *
 * A behaviour table with negatives, not a source-literal guard (LIN-3243 review L3).
 *
 * Run with: node --test tests/unit/guest-task-path.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isGuestTaskPath, isPublicLibraryPath, isAuthExemptPath, skipsAutomaticSignIn } from '../../lib/guest-task-path.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOKEN = 'A'.repeat(43);

describe('isGuestTaskPath', () => {
  const yes = ['/t/x', `/t/${TOKEN}`, `/t/${TOKEN}/state`, '/t/', '/t//x'];
  const no = ['/t', '/test/x', '/terms', '/templates', '/s/x', '/task/LIN-1', '/', '', null, undefined, 42];

  for (const path of yes) {
    test(`exempts ${JSON.stringify(path)}`, () => assert.equal(isGuestTaskPath(path), true));
  }
  for (const path of no) {
    test(`does NOT exempt ${JSON.stringify(path)}`, () => assert.equal(isGuestTaskPath(path), false));
  }
});

// LIN-3346: the ONE shared exemption for PAT auto-login and token refresh.
// Every public page that must skip session mint/refresh is a yes row, in any
// case and with one trailing slash (Express routes both). Each no row is a
// path that must keep minting or refreshing exactly as it does today.
describe('isAuthExemptPath (shared PAT + refresh exemption, LIN-3346)', () => {
  const yes = [
    // Prefix exemptions, with their slash.
    '/auth/', '/auth/login', '/auth/callback', '/AUTH/callback',
    '/runner-kit/broker.mjs', '/Runner-Kit/broker.mjs',
    '/t/', '/t/x', `/t/${TOKEN}`, `/t/${TOKEN}/state`, '/T/x', '/T/x/STATE',
    // Exact public pages, in any case and with one trailing slash.
    '/logout', '/privacy', '/terms', '/styleguide', '/kpis', '/templates',
    '/KPIS', '/kpis/', '/Privacy/', '/TEMPLATES', '/templates/',
    // Archive: digits only, with one optional trailing slash.
    '/archive/1', '/archive/01', '/archive/1/', '/Archive/1/',
    // Library, sitemap and robots (isPublicLibraryPath, via the stripped path).
    '/library', '/library/', '/library/ladder', '/Library/x', '/LIBRARY',
    '/sitemap.xml', '/sitemap.xml/', '/Sitemap.xml', '/robots.txt', '/robots.txt/',
  ];
  const no = [
    // Landing and session-aware routes: they redirect a signed-in visitor, so
    // they must keep refreshing and keep PAT auto-login (local-dev entry).
    '/', '/swipe', '/swipe/x', '/swim', '/ship',
    // Lookalikes and near-misses of the exempt prefixes.
    '/t', '/test/x', '/auth', '/kpisx', '/archive', '/archive/x', '/archive/1x',
    '/libraryfoo', '/librarian', '/api/library', '/library.md', '/s/x',
    // App paths keep refreshing.
    '/workspace/a/', '/workspace/a/api/task/LIN-1/state',
    // Bearer APIs are a different class and stay out.
    '/api/proxy/x', '/api/dispatch/poll',
    // Express does not decode or collapse these, so they must not match.
    '//t/x', '/%74/x', '/t%2Fx',
    // Non-strings and empties are never exempt.
    '', null, undefined, 42,
  ];

  for (const path of yes) {
    test(`exempts ${JSON.stringify(path)}`, () => assert.equal(isAuthExemptPath(path), true));
  }
  for (const path of no) {
    test(`does NOT exempt ${JSON.stringify(path)}`, () => assert.equal(isAuthExemptPath(path), false));
  }
});

// LIN-3344: the Library exemption needs its own behaviour table with
// negatives, so a lookalike clause (`startsWith('/library')`) cannot sweep in
// `/libraryfoo` and `/Librarian` un-noticed.
describe('isPublicLibraryPath (Library auth exemption)', () => {
  const yes = ['/library', '/library/', '/library/ladder', '/library/doc/ladder', '/library/a/b', '/Library/x', '/LIBRARY', '/sitemap.xml', '/robots.txt', '/Sitemap.xml'];
  const no = ['/libraryfoo', '/librarian', '/api/library', '/library.md', '/t/x', '/templates', '/terms', '/', '', null, undefined, 42];

  for (const path of yes) {
    test(`exempts ${JSON.stringify(path)}`, () => assert.equal(isPublicLibraryPath(path), true));
  }
  for (const path of no) {
    test(`does NOT exempt ${JSON.stringify(path)}`, () => assert.equal(isPublicLibraryPath(path), false));
  }
});

describe('the two exemptions use the shared predicate (drift guard)', () => {
  test('server.js calls isAuthExemptPath(req.path); the two automatic sign-ins call skipsAutomaticSignIn(req.path)', () => {
    const server = readFileSync(join(__dirname, '../../server.js'), 'utf8');
    const pat = readFileSync(join(__dirname, '../../lib/pat-session.js'), 'utf8');
    assert.match(server, /import \{ isAuthExemptPath \} from '\.\/lib\/guest-task-path\.js'/, 'server.js imports the shared predicate');
    assert.match(server, /isAuthExemptPath\(req\.path\)/, 'server.js token-refresh exemption calls the shared predicate');
    const local = readFileSync(join(__dirname, '../../lib/local-sign-in.js'), 'utf8');
    for (const [name, src] of [['pat-session', pat], ['local-sign-in', local]]) {
      assert.match(src, /import \{ skipsAutomaticSignIn \} from '\.\/guest-task-path\.js'/, `${name} imports the shared skip`);
      assert.match(src, /skipsAutomaticSignIn\(req\.path\)/, `${name} calls the shared skip`);
    }
  });

  test('skipsAutomaticSignIn is isAuthExemptPath plus /test/, spelled once (LIN-4613)', () => {
    const lib = readFileSync(join(__dirname, '../../lib/guest-task-path.js'), 'utf8');
    assert.match(lib, /return isAuthExemptPath\(path\) \|\| \(typeof path === 'string' && path\.startsWith\('\/test\/'\)\)/);
    assert.equal(skipsAutomaticSignIn('/test/x'), true);
    assert.equal(skipsAutomaticSignIn('/logout'), true);
    assert.equal(skipsAutomaticSignIn('/t/abc'), true);
    assert.equal(isAuthExemptPath('/test/x'), false, 'the token refresh on /test/ is unchanged');
    assert.equal(skipsAutomaticSignIn('/'), false);
    assert.equal(skipsAutomaticSignIn('/terms'), true);
    assert.equal(skipsAutomaticSignIn(null), false);
  });

  test('the old refresh-only predicate is gone from both consumers', () => {
    const server = readFileSync(join(__dirname, '../../server.js'), 'utf8');
    const pat = readFileSync(join(__dirname, '../../lib/pat-session.js'), 'utf8');
    assert.doesNotMatch(server, /isTokenRefreshExempt/, 'server.js does not reference isTokenRefreshExempt');
    assert.doesNotMatch(pat, /isTokenRefreshExempt/, 'pat-session.js does not reference isTokenRefreshExempt');
  });

  test('each consumer\'s skip condition is exactly the shared call (no private list in any syntax)', () => {
    const server = readFileSync(join(__dirname, '../../server.js'), 'utf8');
    const pat = readFileSync(join(__dirname, '../../lib/pat-session.js'), 'utf8');
    const m = server.match(/app\.use\(\(req, res, next\) => \{\s*if \((.*)\) \{\s*return next\(\);\s*\}\s*ensureValidToken\(req, res, next\);/);
    assert.ok(m, 'server.js token-refresh app.use found');
    assert.equal(m[1], 'isAuthExemptPath(req.path)', 'refresh skip is exactly the shared predicate');
    const conds = [...pat.matchAll(/if \((.*req\.path.*)\) \{/g)].map(x => x[1]);
    assert.deepEqual(conds, ['skipsAutomaticSignIn(req.path)'], 'PAT skip is exactly the shared automatic-sign-in skip');
  });

  test('neither automatic sign-in keeps a private public-path list: no req.path equality or startsWith', () => {
    for (const file of ['lib/pat-session.js', 'lib/local-sign-in.js']) {
      const src = readFileSync(join(__dirname, '../..', file), 'utf8');
      assert.doesNotMatch(src, /req\.path\s*===/, `${file}: no equality literal on req.path`);
      assert.doesNotMatch(src, /req\.path\.startsWith\(/, `${file}: the /test/ clause lives in skipsAutomaticSignIn, not here`);
    }
  });
});
