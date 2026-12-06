// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (LIN-4736 piece B, plan-daaaf032 witness 2): opening a workspace makes it the current one, so pages outside
 * a workspace (the account page, the error pages) name the workspace you are in, not one you left.
 *
 * GET `/workspace/b/` with `a` active, then GET `/account`: the page names b. A later `/api/…/` request for `a` (a
 * stale tab's poll) leaves it on b, even when it sends an HTML Accept: only an HTML page navigation moves it.
 *
 * Through the real routes over real express-session and MangoDB stores (tests/fixtures/email-auth-harness.js with the
 * restore mounted as server.js mounts it, and the real `GET /account` of routes/email-auth.js). The workspace middleware
 * is server.js's own `workspaceFromUrl`, sliced from the file and run in a vm (docs/areas/wiring.md: unit tests read
 * server.js as text) with the real modules it may call: lib/workspace.js, lib/workspace-lookup.js, lib/session-codec.js,
 * lib/public-routes.js and lib/errors.js, each module's exports injected under their own names.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-opening-makes-current.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { startEmailAuthHarness } from '../fixtures/email-auth-harness.js';
import * as workspaceModule from '../../lib/workspace.js';
import * as workspaceLookup from '../../lib/workspace-lookup.js';
import * as sessionCodec from '../../lib/session-codec.js';
import * as publicRoutes from '../../lib/public-routes.js';
import * as errors from '../../lib/errors.js';

const SERVER_SRC = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');

/** server.js's `workspaceFromUrl`, from its declaration to the first top-level closing brace. */
function sliceWorkspaceFromUrl() {
  const start = SERVER_SRC.indexOf('function workspaceFromUrl(');
  assert.ok(start >= 0, 'server.js declares workspaceFromUrl');
  return SERVER_SRC.slice(start, SERVER_SRC.indexOf('\n}\n', start) + 2);
}

function loadWorkspaceFromUrl() {
  const context = vm.createContext({
    ...workspaceModule,
    ...workspaceLookup,
    ...sessionCodec,
    ...publicRoutes,
    ...errors,
    renderWorkspaceNotFoundPage: (urlKey) => `not found: ${urlKey}`,
    renderErrorPage: (title) => `error: ${title}`,
    console,
  });
  return vm.runInContext(`${sliceWorkspaceFromUrl()}\nworkspaceFromUrl`, context);
}

/** Mount server.js's workspace middleware in front of a workspace page and a workspace API route. */
function mountWorkspacePages(app) {
  const workspaceFromUrl = loadWorkspaceFromUrl();
  app.get('/workspace/:urlKey/', workspaceFromUrl, (req, res) => res.send(`<div data-testid="workspace-page">${req.workspace.urlKey}</div>`));
  app.get('/workspace/:urlKey/api/state', workspaceFromUrl, (req, res) => res.json({ urlKey: req.workspace.urlKey }));
  // A test seam: make a workspace the active one, as a sign-in into it does (routes/auth.js).
  app.post('/__test/make-active', (req, res) => {
    req.session.activeWorkspaceId = req.body.workspaceId;
    req.session.save(() => res.json({ ok: true }));
  });
}

/** The session as JSON, read without an HTML Accept so the read itself never reconciles. */
async function sessionOf(browser) {
  return JSON.parse((await browser.get('/__test/session', { headers: { Accept: 'application/json' } })).text);
}

describe('LIN-4759 witness 2: opening a workspace makes it the one pages outside a workspace name', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ restore: true, mount: mountWorkspacePages }); });
  after(async () => { await harness?.close(); });

  /** A signed-in browser holding workspaces a and b (both with a live edge), with a active. */
  async function signedInWithAandB() {
    const browser = harness.browser();
    const signIn = await browser.post('/__test/sign-in', { provider: 'linear', scope: 'org-a', workspaceId: 'ws-a', urlKey: 'ws-a' });
    assert.equal(signIn.status, 200, signIn.text.slice(0, 200));
    const { accountId } = await sessionOf(browser);
    await harness.stores.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-b');
    // The harness's sign-in appends the workspace it names to the session's list: b joins a.
    await browser.post('/__test/sign-in', { provider: 'linear', scope: 'org-a', workspaceId: 'ws-b', urlKey: 'ws-b' });
    await browser.post('/__test/make-active', { workspaceId: 'ws-a' });
    const session = await sessionOf(browser);
    assert.deepEqual(session.workspaces.map(w => w.urlKey), ['ws-a', 'ws-b']);
    assert.equal(session.activeWorkspaceId, 'ws-a', 'a is active to start with');
    return browser;
  }

  test('GET /workspace/b/ with a active, then GET /account: the account page names b', async () => {
    const browser = await signedInWithAandB();
    const page = await browser.get('/workspace/ws-b/');
    assert.equal(page.status, 200);
    assert.match(page.text, /data-testid="workspace-page">ws-b</);

    assert.equal((await sessionOf(browser)).activeWorkspaceId, 'ws-b', 'opening b made it current');
    const account = await browser.get('/account');
    assert.equal(account.status, 200);
    assert.match(account.text, /data-testid="account-home-where">You are in ws-b\.<\/p>/);
  });

  test('a later /api/ request for a (a stale tab\'s poll, even with an HTML Accept) leaves it on b', async () => {
    const browser = await signedInWithAandB();
    await browser.get('/workspace/ws-b/');
    assert.equal((await sessionOf(browser)).activeWorkspaceId, 'ws-b', 'opening b made it current');

    const poll = await browser.get('/workspace/ws-a/api/state', { headers: { Accept: 'text/html,application/json,*/*' } });
    assert.equal(poll.status, 200);
    assert.deepEqual(JSON.parse(poll.text), { urlKey: 'ws-a' });

    assert.equal((await sessionOf(browser)).activeWorkspaceId, 'ws-b', 'the poll did not flip it back');
    assert.match((await browser.get('/account')).text, /You are in ws-b\./);
  });

  test('a non-HTML GET of a workspace page (a fetch for JSON) does not move it either', async () => {
    const browser = await signedInWithAandB();
    await browser.get('/workspace/ws-b/');
    await browser.get('/workspace/ws-a/', { headers: { Accept: 'application/json' } });
    assert.equal((await sessionOf(browser)).activeWorkspaceId, 'ws-b');
  });
});
