// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1892 S2 items 6, 11, 13: the account home (`GET /account`), the account
 * page for every signed-in session since LIN-4701, and the N1 redirect that
 * sends a session with no workspaces there from `/` and the unauthenticated previews.
 *
 * `/account` runs through the real-express-session harness
 * (tests/fixtures/email-auth-harness.js). The `/`/preview handlers live inline
 * in server.js, which no unit test boots; their decision is the shared
 * `accountHomeRedirect` helper (unit-tested here), and a source pin checks each
 * route calls it after its own workspace redirect and before rendering. The
 * real routes are driven end to end by the W2 Playwright spec.
 *
 * Run with: node --test tests/unit/account-home.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startEmailAuthHarness, tokenFromOutbox } from '../fixtures/email-auth-harness.js';
import { accountHomeRedirect } from '../../routes/email-auth.js';
import { renderAccountHomePage } from '../../lib/render-account-home.js';
import { addWorkspaceChoices } from '../../lib/components/add-workspace.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

async function signInByEmail(harness, email) {
  const browser = harness.browser();
  await browser.requestLink(email);
  const t = tokenFromOutbox(harness.transport, email);
  const { nonce } = await browser.openConfirm(t);
  const res = await browser.confirm(t, nonce);
  assert.strictEqual(res.location, '/account');
  return browser;
}

describe('GET /account', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness(); });
  after(async () => { await harness?.close(); });

  test('signed out → redirect to / (the landing page)', async () => {
    const res = await harness.browser().get('/account');
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.location, '/');
  });

  // LIN-4701: the C6 line ("Workspaces don't follow you to a new device yet") is gone with the restore that makes them follow.
  test('an email-only account: its email, its (empty) workspaces, the add CTAs, the local form and logout; no C6 line', async () => {
    const browser = await signInByEmail(harness, 'home@x.io');
    const res = await browser.get('/account');

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['cache-control'], 'no-store');
    assert.match(res.text, /data-testid="account-home"/);
    assert.match(res.text, /data-testid="account-home-email">Signed in as home@x\.io</);
    assert.match(res.text, /data-testid="account-home-add-linear"[^>]*>Linear workspace</);
    assert.match(res.text, /action="\/auth\/linear"/);
    assert.match(res.text, /<form action="\/workspace\/new" method="POST" class="plain-form">/);
    assert.match(res.text, /<input name="name" type="text" class="token-label-input" aria-label="Workspace name" value="" placeholder="Local Workspace" maxlength="50">/);
    assert.match(res.text, /action="\/logout"[^]*?data-testid="account-home-logout"/);
    assert.match(res.text, /data-testid="account-home-workspaces-none"/);
    assert.doesNotMatch(res.text, /account-home-c6|don&#039;t follow you/);
  });

  // LIN-3956: Account home is a Plain page with rows and a form; it links settings.css (its rows need it) and the phone
  // root is .plain-page itself. LIN-4567: it sits in the public frame, so "Your account" is its one h1 and its tab title,
  // and its sections are h2 under it (they were h3 under a Plain-title h2 under a "Harbour" h1).
  test('the Plain layout: settings.css linked, no .settings-shell wrapper, one h1 and h2 sections', async () => {
    const browser = await signInByEmail(harness, 'plain-layout@x.io');
    const res = await browser.get('/account');

    assert.match(res.text, /<link rel="stylesheet" href="\/style\.css">\s*<link rel="stylesheet" href="\/settings\.css">/);
    assert.doesNotMatch(res.text, /settings-shell/);
    assert.match(res.text, /<div class="plain-page plain-column" data-testid="account-home">/);
    assert.equal((res.text.match(/<h1\b/g) || []).length, 1);
    assert.match(res.text, /<h1>Your account<\/h1>/);
    assert.match(res.text, /<title>Your account · Harbour<\/title>/);
    assert.doesNotMatch(res.text, /<h3/);
    assert.match(res.text, /<h2 class="section-header">Your workspaces<\/h2>/);
    assert.match(res.text, /<h2 class="section-header">Add a workspace<\/h2>/);
    assert.match(res.text, /<h2 class="section-header">Or start a blank workspace<\/h2>/);
    assert.match(res.text, /<section class="section" id="add-workspace" data-testid="account-home-sources">/, 'the rail\'s Add workspace lands here (LIN-4705)');
    assert.match(res.text, /<h2 class="section-header">Session<\/h2>/);
    assert.match(res.text, /data-testid="account-home-add-linear"/);
  });

  // LIN-4701 (D8): /account is the account page for every signed-in session. It used to send a session with workspaces
  // to `/`; now it shows them, with where you are. `/` still sends a session with none here, and this never redirects
  // back, so there is no loop.
  test('a session that holds a workspace gets the account page: its workspaces and where you are', async () => {
    const browser = harness.browser();
    await browser.post('/__test/sign-in', { provider: 'linear', scope: 'viewer-ws', workspaceId: 'ws-1', urlKey: 'acme' });
    const res = await browser.get('/account');
    assert.strictEqual(res.status, 200);
    assert.match(res.text, /data-testid="account-home-workspace-acme"[^>]*>acme/);
    assert.match(res.text, /data-testid="account-home-where">You are in acme\.</);
  });

  // LIN-4705 (witness 4): every "Add workspace" control links here, so a session that holds workspaces but has no
  // account (a PAT session, dev only) gets the page, built from its own list: no email line, no sign-out row. The
  // signed-out redirect above is the other half: a session with neither still goes to `/`.
  test('a session with workspaces and no account: 200, its workspaces and the add choices, no email line, no sign-out', async () => {
    const browser = harness.browser();
    await browser.post('/__test/plant-workspaces', { workspaceId: 'pat-ws', urlKey: 'pat-acme', isPAT: true });
    assert.strictEqual((await browser.session()).accountId, undefined, 'the session has no account');
    const res = await browser.get('/account');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['cache-control'], 'no-store');
    assert.match(res.text, /data-testid="account-home-workspace-pat-acme"/);
    assert.match(res.text, /id="add-workspace"/);
    assert.match(res.text, /action="\/workspace\/new"/, 'a blank workspace can be made');
    assert.doesNotMatch(res.text, /account-home-add-linear/, 'PAT mode hides Linear, as the rail did');
    assert.doesNotMatch(res.text, /data-testid="account-home-email"/);
    assert.doesNotMatch(res.text, /data-testid="account-home-logout"/);
  });

  test('a session with an empty workspace list and no account is still signed out: → /', async () => {
    const browser = harness.browser();
    await browser.post('/__test/prompt-opt-in', {});
    const res = await browser.get('/account');
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.location, '/');
  });

  test('available even when email sign-in is off (it belongs to the account, not the email door)', async () => {
    const off = await startEmailAuthHarness({ transport: null });
    try {
      const browser = off.browser();
      await browser.post('/__test/sign-in', { provider: 'email', scope: 'legacy@x.io' });
      const res = await browser.get('/account');
      assert.strictEqual(res.status, 200);
      assert.match(res.text, /data-testid="account-home"/);
    } finally {
      await off.close();
    }
  });
});

describe('GET /account F15: email identities across the mergedInto chain', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness(); });
  after(async () => { await harness?.close(); });

  // F15 decision (LIN-1892): the account home lists email identities across the
  // whole mergedInto chain. A merge is an alias — identities stay on the merged
  // account — so a stale session on an account since merged away must still see
  // the address it signed in with; a live canonical session sees the same set.

  test('a live canonical session lists its own and every merged-in account\'s email', async () => {
    const suffix = Date.now();
    const pEmail = `f15-p-${suffix}@x.io`;
    const xEmail = `f15-x-${suffix}@x.io`;
    const P = (await harness.stores.accountStore.createAccount())._id;
    await harness.stores.accountStore.linkIdentity(P, 'email', pEmail);
    const X = (await harness.stores.accountStore.createAccount())._id;
    await harness.stores.accountStore.linkIdentity(X, 'email', xEmail);
    const merged = await harness.stores.accountStore.mergeAccounts(P, X, { accountWorkspaceStore: harness.stores.accountWorkspaceStore });
    assert.ok(merged.ok);

    const browser = harness.browser();
    await browser.post('/__test/sign-in', { provider: 'email', scope: pEmail });
    const res = await browser.get('/account');

    assert.strictEqual(res.status, 200);
    assert.match(res.text, new RegExp(`Signed in as [^<]*${pEmail}`));
    assert.match(res.text, new RegExp(xEmail), 'the merged-in account\'s email is listed too');
  });

  test('a stale session on an account merged into the canonical still lists the address it signs in with', async () => {
    const suffix = Date.now();
    const pEmail = `f15b-p-${suffix}@x.io`;
    const xEmail = `f15b-x-${suffix}@x.io`;

    // X signs in first, holding the session that will go stale.
    const X = (await harness.stores.accountStore.createAccount())._id;
    await harness.stores.accountStore.linkIdentity(X, 'email', xEmail);
    const browser = harness.browser();
    await browser.post('/__test/sign-in', { provider: 'email', scope: xEmail });
    assert.strictEqual((await browser.session()).accountId, X);

    // P absorbs X; the phone session still holds X.
    const P = (await harness.stores.accountStore.createAccount())._id;
    await harness.stores.accountStore.linkIdentity(P, 'email', pEmail);
    const merged = await harness.stores.accountStore.mergeAccounts(P, X, { accountWorkspaceStore: harness.stores.accountWorkspaceStore });
    assert.ok(merged.ok);
    assert.strictEqual((await browser.session()).accountId, X, 'the session is stale on X');

    const res = await browser.get('/account');
    assert.strictEqual(res.status, 200);
    assert.match(res.text, new RegExp(xEmail), 'the stale session still sees the address it signed in with');
    assert.match(res.text, new RegExp(pEmail), 'and the canonical account\'s address');
  });
});

describe('source CTAs follow the registry and each provider\'s own isConfigured()', () => {
  const ENV = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG', 'JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'JIRA_REDIRECT_URI'];
  let saved;
  before(() => { saved = Object.fromEntries(ENV.map(k => [k, process.env[k]])); });
  after(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  test('unconfigured: Linear only (never a dead link)', () => {
    for (const k of ENV) delete process.env[k];
    assert.deepStrictEqual(addWorkspaceChoices().map(c => c.name), ['linear']);
    assert.doesNotMatch(renderAccountHomePage(), /account-home-add-(github|jira)/);
  });

  test('configured: GitHub and Jira join, with their entryCta hrefs', () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    Object.assign(process.env, {
      GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret', GITHUB_APP_ID: '1', GITHUB_APP_SLUG: 'app',
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }),
      JIRA_CLIENT_ID: 'jid', JIRA_CLIENT_SECRET: 'jsecret', JIRA_REDIRECT_URI: 'https://harbour.example/auth/jira/callback',
    });
    const ctas = addWorkspaceChoices();
    assert.deepStrictEqual(ctas.map(c => c.name), ['linear', 'github', 'jira']);
    assert.strictEqual(ctas.find(c => c.name === 'github').href, '/auth/github');
    assert.strictEqual(ctas.find(c => c.name === 'jira').href, '/auth/jira/oauth?mode=new');
    const html = renderAccountHomePage({ emails: ['a@x.io'] });
    assert.match(html, /data-testid="account-home-add-github"/);
    assert.match(html, /action="\/auth\/jira\/oauth\?mode=new"/);
  });
});

describe('accountHomeRedirect (N1: zero workspaces + accountId is not signed out)', () => {
  function run(session) {
    const res = { redirectedTo: null, redirect(url) { this.redirectedTo = url; } };
    const redirected = accountHomeRedirect({ session }, res);
    return { redirected, to: res.redirectedTo };
  }

  test('an account with zero workspaces → /account', () => {
    assert.deepStrictEqual(run({ accountId: 'A', workspaces: [] }), { redirected: true, to: '/account' });
    assert.deepStrictEqual(run({ accountId: 'A' }), { redirected: true, to: '/account' });
  });

  test('every pre-LIN-1892 session shape is untouched: signed out, or holding workspaces', () => {
    for (const session of [{}, { workspaces: [] }, { workspaces: [{ id: 'w' }] }, { accountId: 'A', workspaces: [{ id: 'w' }] }, { accountId: '' }, undefined]) {
      assert.deepStrictEqual(run(session), { redirected: false, to: null }, JSON.stringify(session));
    }
  });
});

describe('server.js wires accountHomeRedirect into /, /swipe, /swim and /ship', () => {
  const source = readFileSync(join(ROOT, 'server.js'), 'utf8');

  function routeBody(header) {
    const start = source.indexOf(header);
    assert.ok(start >= 0, `${header} exists`);
    const end = source.indexOf('\napp.', start + header.length);
    return source.slice(start, end);
  }

  for (const [header, render] of [
    ["app.get('/', (req, res) => {", 'renderLandingPage('],
    ["app.get('/swipe/:identifier?', (req, res) => {", 'renderSwipePage('],
    ["app.get('/swim', (req, res) => {", 'renderSwimPage('],
    ["app.get('/ship', (req, res) => {", 'renderShipPage('],
  ]) {
    test(`${header.split(',')[0]}: workspace redirect first, then the account home, then the unauthenticated render`, () => {
      const body = routeBody(header);
      const workspaceBranch = body.indexOf('if (workspace) {');
      const accountBranch = body.indexOf('if (accountHomeRedirect(req, res)) return');
      const renderCall = body.indexOf(render);
      assert.ok(workspaceBranch >= 0 && accountBranch > workspaceBranch && renderCall > accountBranch,
        `order: workspace (${workspaceBranch}) < account home (${accountBranch}) < ${render} (${renderCall})`);
      assert.strictEqual(body.split('accountHomeRedirect(').length - 1, 1, 'called exactly once');
    });
  }
});
