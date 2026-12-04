/**
 * LIN-4682: signing out and starting a sign-in change the session on POST only.
 *
 * The session cookie is `sameSite: 'lax'`, so a top-level GET from another site carries it. `GET /logout` signed a
 * person out, and each sign-in start (`/auth/linear`, `/auth/github`, `/auth/github-projects`, `/auth/jira/oauth`)
 * overwrote `oauthState` and `oauthIntent`, so a plain cross-site link could sign someone out or break a sign-in in
 * progress. Now the work is on POST (a cross-site POST carries no Lax cookie) and the GET writes nothing.
 *
 * What this file proves:
 *   1. GET on each of the five paths, with a session holding a user and a sign-in in progress, leaves the stored
 *      session byte-identical, redirects nowhere, and answers one form that POSTs to the same path and query.
 *   2. Pressing that form's button does what the old GET did, mode and workspace included (a dropped query would
 *      turn an add-source into a second workspace).
 *   3. No page the app renders draws a link to one of the five (the fast path stays one click).
 *   4. No source file emits a raw link, `location.href =` or a non-307 redirect to one of the five.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4682-post-only-paths.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import { createAuthRoutes } from '../../routes/auth.js';
import { createJiraAuthRoutes } from '../../routes/jira-auth.js';
import { createGitHubAuthRoutes } from '../../routes/github-auth.js';
import { createGitHubProjectsAuthRoutes } from '../../routes/github-projects-auth.js';
import { POST_ONLY_PATHS, isPostOnlyUrl, renderActionControl } from '../../lib/components/post-only.js';
import { continueActionFor, servePostOnly } from '../../lib/post-only-routes.js';
import { renderLandingHero } from '../../lib/components/landing-hero.js';
import { renderPreviewSignIn } from '../../lib/components/navbar.js';
import { renderPublicFrame, frameViewer } from '../../lib/components/frame.js';
import { renderErrorPage, renderLoginPage, renderMergeReauthRequiredPage, renderUpstreamAwareErrorPage } from '../../lib/render-pages.js';
import { renderAccountHomePage } from '../../lib/render-account-home.js';
import { renderEmailSignedInPage } from '../../lib/render-email-auth.js';
import { accountBody } from '../../lib/render-settings-you.js';
import { withResolver } from './lin-3382-resolver-harness.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

const ENV = {
  GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret', GITHUB_REDIRECT_URI: 'http://127.0.0.1/auth/github/callback',
  GITHUB_APP_ID: '1', GITHUB_APP_SLUG: 'app',
  GITHUB_APP_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }),
  JIRA_CLIENT_ID: 'jid', JIRA_CLIENT_SECRET: 'jsecret', JIRA_REDIRECT_URI: 'http://127.0.0.1/auth/jira/oauth/callback',
};

/** A session with a signed-in user and a sign-in in progress: what a cross-site link must not touch. */
const SEEDED = {
  accountId: 'acct-1',
  workspaces: [{ id: 'w-acme', urlKey: 'acme', name: 'Acme', provider: 'local' }],
  activeWorkspaceId: 'w-acme',
  oauthState: 'state-in-progress',
  oauthIntent: { mode: 'add-source', provider: 'jira', workspaceUrlKey: 'acme' },
};

const fakeProvider = (name, host) => ({
  name,
  ui: { displayName: name },
  beginAuth: ({ state }) => `https://${host}/authorize?state=${state}`,
});

describe('the five session-changing paths, over HTTP (LIN-4682)', () => {
  let server;
  let base;
  let store;
  const saved = {};

  before(async () => {
    for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
    store = new session.MemoryStore();
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(session({ store, secret: 'lin-4682', resave: false, saveUninitialized: false, cookie: { sameSite: 'lax' } }));
    app.post('/test/seed', (req, res) => { Object.assign(req.session, structuredClone(SEEDED)); req.session.save(() => res.send('ok')); });
    app.get('/test/session', (req, res) => res.json(req.session));
    const deps = { ...withResolver(), connectionBackedWritesEnabled: () => false };
    app.use(createAuthRoutes({ ...deps, provider: fakeProvider('linear', 'linear.example'), env: { NODE_ENV: 'test' } }));
    app.use(createGitHubAuthRoutes({ ...deps, provider: fakeProvider('github', 'github.example') }));
    app.use(createGitHubProjectsAuthRoutes({ ...deps, provider: fakeProvider('github-projects', 'github.example') }));
    app.use(createJiraAuthRoutes({ ...deps, provider: {} }));
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    await new Promise(resolve => server.close(resolve));
  });

  /** A browser: a fresh signed-in session with a sign-in in progress. */
  async function signedIn() {
    const res = await fetch(`${base}/test/seed`, { method: 'POST' });
    const cookie = res.headers.getSetCookie().find(c => c.startsWith('connect.sid=')).split(';')[0];
    const sid = decodeURIComponent(cookie.slice('connect.sid='.length)).replace(/^s:/, '').split('.')[0];
    return { cookie, stored: () => store.sessions[sid] };
  }

  const CASES = [
    { path: '/logout', query: '' },
    { path: '/auth/linear', query: '?mode=add-source&workspace=acme' },
    { path: '/auth/github', query: '?mode=add-source&workspace=acme&heldConnection=1' },
    { path: '/auth/github-projects', query: '?mode=add-source&workspace=acme' },
    { path: '/auth/jira/oauth', query: '?mode=add-source&workspace=acme' },
  ];

  test('the cases are the whole list', () => {
    assert.deepStrictEqual(CASES.map(c => c.path).sort(), [...POST_ONLY_PATHS].sort());
  });

  for (const { path, query } of CASES) {
    test(`GET ${path}${query} writes nothing and answers one form that posts back`, async () => {
      const browser = await signedIn();
      const before = browser.stored();
      assert.ok(before && JSON.parse(before).oauthState === 'state-in-progress', 'seeded');
      const res = await fetch(`${base}${path}${query}`, { headers: { cookie: browser.cookie }, redirect: 'manual' });
      const body = await res.text();
      assert.strictEqual(res.status, 200, 'a page, not a redirect');
      assert.strictEqual(res.headers.get('location'), null);
      assert.strictEqual(browser.stored(), before, 'the stored session is byte-identical');
      const forms = [...body.matchAll(/<form method="post" action="([^"]*)"/g)].map(m => m[1].replaceAll('&amp;', '&'));
      assert.deepStrictEqual(forms.filter(isPostOnlyUrl), [`${path}${query}`], 'one form, to the same path and query');
      assert.ok(!/<a [^>]*href="(\/logout|\/auth\/(linear|github|github-projects|jira\/oauth))["?]/.test(body), 'and no link back to a start');
    });
  }

  test('GET with no session sets no cookie and writes no session', async () => {
    const count = Object.keys(store.sessions).length;
    for (const { path, query } of CASES) {
      const res = await fetch(`${base}${path}${query}`, { redirect: 'manual' });
      await res.arrayBuffer();
      assert.strictEqual(res.status, 200, path);
      assert.deepStrictEqual(res.headers.getSetCookie(), [], `${path} sets no cookie`);
    }
    assert.strictEqual(Object.keys(store.sessions).length, count);
  });

  /** Press the Continue page's button: POST to its form's action with the same browser. */
  async function pressContinue(browser, path, query) {
    const page = await (await fetch(`${base}${path}${query}`, { headers: { cookie: browser.cookie } })).text();
    const action = /<form method="post" action="([^"]*)"/.exec(page)[1].replaceAll('&amp;', '&');
    return fetch(`${base}${action}`, { method: 'POST', headers: { cookie: browser.cookie }, redirect: 'manual' });
  }

  for (const [path, provider, host] of [
    ['/auth/linear', 'linear', 'linear.example'],
    ['/auth/github-projects', 'github-projects', 'github.example'],
    ['/auth/jira/oauth', 'jira', 'auth.atlassian.com'],
  ]) {
    test(`the Continue button on ${path} starts the sign-in with the same mode and workspace`, async () => {
      const browser = await signedIn();
      const res = await pressContinue(browser, path, '?mode=add-source&workspace=acme');
      assert.strictEqual(res.status, 302);
      const location = new URL(res.headers.get('location'));
      assert.strictEqual(location.host, host, 'off to the provider');
      const after = JSON.parse(browser.stored());
      assert.strictEqual(location.searchParams.get('state'), after.oauthState, 'a fresh state, held in the session');
      assert.notStrictEqual(after.oauthState, 'state-in-progress');
      const { at, ...intent } = after.oauthIntent;
      assert.deepStrictEqual(intent, { mode: 'add-source', provider, workspaceUrlKey: 'acme' }, 'the intent the old GET wrote');
    });
  }

  test('the Continue button on /auth/github with no query starts a plain sign-in (mode new)', async () => {
    const browser = await signedIn();
    const res = await pressContinue(browser, '/auth/github', '');
    assert.strictEqual(res.status, 302);
    assert.strictEqual(new URL(res.headers.get('location')).host, 'github.example');
    assert.strictEqual(JSON.parse(browser.stored()).oauthIntent.mode, 'new');
  });

  test('the Sign out button signs out', async () => {
    const browser = await signedIn();
    const res = await pressContinue(browser, '/logout', '');
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.get('location'), '/');
    assert.strictEqual(browser.stored(), undefined, 'the session is gone');
  });

  // A cross-site POST carries no Lax cookie, but that alone is not safe: a start with no cookie mints a NEW session
  // and answers Set-Cookie, and a browser stores a Lax cookie from a cross-site top-level navigation's response
  // (RFC 6265bis 5.7), so the victim's connect.sid would be replaced: signed out, and a sign-in in progress broken
  // (finding-1284b529). So the POST runs only for a same-origin request; a cross-site one gets the Continue page.
  const CROSS_SITE_SIGNALS = [
    ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }],
    ['Sec-Fetch-Site: same-site (a sibling subdomain)', { 'sec-fetch-site': 'same-site', origin: 'https://other.127.0.0.1' }],
    ['Origin of another site, no Sec-Fetch-Site (an older browser)', { origin: 'https://evil.example' }],
    ['Origin: null (an opaque origin: a sandboxed frame, a data: page)', { origin: 'null' }],
  ];

  for (const [label, headers] of CROSS_SITE_SIGNALS) {
    test(`a cross-site POST with no cookie (${label}) sets no cookie, writes no session and goes nowhere`, async () => {
      const count = Object.keys(store.sessions).length;
      for (const { path, query } of CASES) {
        const res = await fetch(`${base}${path}${query}`, { method: 'POST', headers, redirect: 'manual' });
        const body = await res.text();
        assert.strictEqual(res.status, 403, `${path}: refused`);
        assert.deepStrictEqual(res.headers.getSetCookie(), [], `${path}: no Set-Cookie, so the victim's cookie stands`);
        assert.strictEqual(res.headers.get('location'), null, `${path}: not off to a provider`);
        assert.strictEqual(res.headers.get('cache-control'), 'no-store', `${path}: not cached`);
        const forms = [...body.matchAll(/<form method="post" action="([^"]*)"/g)].map(m => m[1].replaceAll('&amp;', '&'));
        assert.deepStrictEqual(forms.filter(isPostOnlyUrl), [`${path}${query}`], `${path}: the Continue page, so a person still has the button`);
      }
      assert.strictEqual(Object.keys(store.sessions).length, count, 'no session was stored');
    });
  }

  test('a cross-site POST that does carry the cookie (a browser that sends Lax cookies on POST) changes nothing', async () => {
    for (const { path, query } of CASES) {
      const browser = await signedIn();
      const before = browser.stored();
      const res = await fetch(`${base}${path}${query}`, {
        method: 'POST', redirect: 'manual',
        headers: { cookie: browser.cookie, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      });
      await res.arrayBuffer();
      assert.strictEqual(res.status, 403, path);
      assert.deepStrictEqual(res.headers.getSetCookie(), [], path);
      assert.strictEqual(browser.stored(), before, `${path}: still signed in, the sign-in in progress intact`);
    }
  });

  test('a same-origin POST with the headers a browser sends still starts the sign-in and still signs out', async () => {
    const headers = { 'sec-fetch-site': 'same-origin', origin: base };
    for (const path of ['/auth/linear', '/auth/github', '/auth/github-projects', '/auth/jira/oauth']) {
      const res = await fetch(`${base}${path}?mode=new`, { method: 'POST', headers, redirect: 'manual' });
      await res.arrayBuffer();
      assert.strictEqual(res.status, 302, path);
      assert.notStrictEqual(new URL(res.headers.get('location'), base).host, new URL(base).host, `${path}: off to the provider`);
    }
    const browser = await signedIn();
    const res = await fetch(`${base}/logout`, { method: 'POST', headers: { ...headers, cookie: browser.cookie }, redirect: 'manual' });
    assert.strictEqual(res.status, 302);
    assert.strictEqual(browser.stored(), undefined, 'signed out');
  });

  test('Origin alone (no Sec-Fetch-Site) is enough when it names this server', async () => {
    const res = await fetch(`${base}/auth/jira/oauth?mode=new`, { method: 'POST', headers: { origin: base }, redirect: 'manual' });
    await res.arrayBuffer();
    assert.strictEqual(res.status, 302);
    assert.strictEqual(new URL(res.headers.get('location')).host, 'auth.atlassian.com');
  });
});

describe('isPostOnlyUrl, renderActionControl and the Continue action (LIN-4682)', () => {
  test('names the five paths, with or without a query, and nothing else', () => {
    for (const p of POST_ONLY_PATHS) {
      assert.ok(isPostOnlyUrl(p), p);
      assert.ok(isPostOnlyUrl(`${p}?mode=new`), `${p}?…`);
    }
    for (const p of ['/auth/linear/x', '/auth/callback', '/auth/jira', '/auth/jira/oauth/callback', '/auth/email', '/', '/logoutx', '', null, undefined, 42]) {
      assert.ok(!isPostOnlyUrl(p), String(p));
    }
  });

  test('a form for a post-only path, the query kept and escaped; a link for anything else', () => {
    assert.strictEqual(
      renderActionControl({ href: '/auth/jira/oauth?mode=add-source&workspace=a"b', label: 'Go <now>', className: 'login-button', attrs: 'data-testid="x"' }),
      '<form method="post" action="/auth/jira/oauth?mode=add-source&amp;workspace=a&quot;b" class="post-only-form"><button type="submit" class="post-only-button login-button" data-testid="x">Go &lt;now&gt;</button></form>'
    );
    assert.strictEqual(
      renderActionControl({ href: '/auth/email', label: 'Email', className: 'login-button' }),
      '<a href="/auth/email" class="login-button">Email</a>'
    );
  });

  test('the Continue form posts to the route\'s own path with the request\'s query, never the request\'s path', () => {
    assert.strictEqual(continueActionFor('/logout', { originalUrl: '/logout' }), '/logout');
    assert.strictEqual(continueActionFor('/auth/linear', { originalUrl: '/auth/linear?mode=add-source&workspace=a' }), '/auth/linear?mode=add-source&workspace=a');
    assert.strictEqual(continueActionFor('/logout', { originalUrl: '//evil.example/logout?x=1' }), '/logout?x=1');
  });
});

describe('no rendered page links to a session-changing path (LIN-4682)', () => {
  const LINK = /<a\b[^>]*\bhref="(\/logout|\/auth\/(?:linear|github|github-projects|jira\/oauth))(?:["?])/;
  const saved = {};
  before(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
  after(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  const signedInViewer = () => frameViewer({ workspaces: [{ id: 'w1', urlKey: 'acme' }] });
  const pages = {
    'landing hero': () => renderLandingHero({ githubEnabled: true, jiraEnabled: true, emailEnabled: true }),
    'preview sign-in': () => renderPreviewSignIn(),
    'public frame, signed in': () => renderPublicFrame({ title: 'X', viewer: signedInViewer() }),
    'login page': () => renderLoginPage({ githubEnabled: true, jiraEnabled: true }),
    'error page to a start': () => renderErrorPage('T', 'M', { action: 'Try again', actionUrl: '/auth/jira/oauth?mode=new' }),
    'error page to sign out': () => renderUpstreamAwareErrorPage(Object.assign(new Error('x'), { status: 401 })),
    'merge re-proof': () => renderMergeReauthRequiredPage({ identityLabel: 'Linear', reauthUrl: '/auth/linear' }),
    'account home': () => renderAccountHomePage({ emails: ['a@x'] }),
    'email signed in': () => renderEmailSignedInPage(),
    'settings account': () => accountBody({ urlKey: 'acme', workspaces: [{ urlKey: 'acme' }] }),
  };

  for (const [name, render] of Object.entries(pages)) {
    test(name, () => {
      const html = render();
      assert.ok(!LINK.test(html), `${name} draws a link to ${(LINK.exec(html) || [])[1]}`);
      assert.match(html, /<form (?=[^>]*method="post")(?=[^>]*action="(?:\/logout|\/auth\/))/i, `${name} draws its control as a POST form`);
    });
  }
});

describe('no source emits a link, a location change or a 302 to a session-changing path (LIN-4682)', () => {
  const PATH = '(?:\\/logout|\\/auth\\/linear|\\/auth\\/github-projects|\\/auth\\/github|\\/auth\\/jira\\/oauth)(?=[\'"`?$])';
  const EMIT = [
    new RegExp(`href\\s*=\\s*\\\\?["'\`]${PATH}`),
    new RegExp(`location\\.(?:href\\s*=|assign\\(|replace\\()\\s*["'\`]${PATH}`),
    new RegExp(`\\.redirect\\((?!\\s*307\\b)[^;]*?["'\`]${PATH}`),
  ];
  /** file: why it may (none today; a new entry says why its emitter cannot be a form or a 307). */
  const ALLOWED = Object.freeze({});

  const walk = (dir) => readdirSync(dir, { withFileTypes: true })
    .flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);

  test('lib/, routes/, public/ and server.js', () => {
    const files = [...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'routes')), ...walk(join(ROOT, 'public')), join(ROOT, 'server.js')]
      .filter(f => f.endsWith('.js'));
    assert.ok(files.length > 300, `read the tree (${files.length} files)`);
    const hits = [];
    for (const file of files) {
      const rel = relative(ROOT, file);
      if (Object.hasOwn(ALLOWED, rel)) continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (EMIT.some(re => re.test(line))) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
      });
    }
    assert.deepStrictEqual(hits, [], 'draw it with renderActionControl (or actionRow / renderErrorPage), redirect with 307 from a POST, or sign out with signOutAndLeave');
  });

  test('the patterns catch what they are for', () => {
    for (const line of [
      '<a href="/logout" class="x">',
      "    window.location.href = '/logout';",
      'return res.redirect(`/auth/linear?mode=add-source&workspace=${k}`)',
      "res.redirect(withHeldMarker(`/auth/github?mode=add-source`, p))",
      '<a class="x" href="/auth/jira/oauth?mode=new">',
    ]) assert.ok(EMIT.some(re => re.test(line)), line);
    for (const line of [
      "return res.redirect(307, '/auth/linear')",
      "renderActionControl({ href: '/logout', label: 'Sign out' })",
      '<a href="/auth/email">',
      "res.redirect('/auth/jira/oauth/callback')",
    ]) assert.ok(!EMIT.some(re => re.test(line)), line);
  });
});

describe('a door this server has not configured (LIN-4682)', () => {
  test('its GET answers the same "not set up" 503 the POST would, and writes nothing', async () => {
    const saved = Object.fromEntries(Object.keys(ENV).map(k => [k, process.env[k]]));
    for (const k of Object.keys(ENV)) delete process.env[k];
    const store = new session.MemoryStore();
    const app = express();
    app.use(session({ store, secret: 'lin-4682', resave: false, saveUninitialized: false }));
    const deps = { ...withResolver(), connectionBackedWritesEnabled: () => false };
    app.use(createAuthRoutes({ ...deps, provider: fakeProvider('linear', 'linear.example'), env: { NODE_ENV: 'production' } }));
    app.use(createGitHubAuthRoutes({ ...deps, provider: fakeProvider('github', 'github.example') }));
    app.use(createJiraAuthRoutes({ ...deps, provider: {} }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const [path, name] of [['/auth/linear', 'Linear'], ['/auth/github?mode=new', 'GitHub'], ['/auth/jira/oauth?mode=new', 'Jira']]) {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: 'manual' });
        const body = await res.text();
        assert.strictEqual(res.status, 503, path);
        assert.match(body, new RegExp(`${name} sign-in is not set up`), path);
        assert.ok(!/<form method="post"/.test(body), `${path} offers no button into the 503`);
        assert.deepStrictEqual(res.headers.getSetCookie(), [], `${path} writes no session`);
      }
      assert.strictEqual(Object.keys(store.sessions).length, 0);
    } finally {
      console.warn = warn;
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('the paths are listed once (LIN-4682 leftovers)', () => {
  test('servePostOnly refuses a path POST_ONLY_PATHS does not list, so no page draws its control as a link', () => {
    const router = express.Router();
    const words = { title: 't', subtitle: 's', button: 'b', testid: 'x' };
    assert.throws(() => servePostOnly(router, '/auth/unlisted', () => {}, words), /not in POST_ONLY_PATHS/);
    for (const path of POST_ONLY_PATHS) assert.doesNotThrow(() => servePostOnly(express.Router(), path, () => {}, words), path);
  });
});
