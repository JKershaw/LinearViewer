// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3125 Phase 3 — the offline e2e twin (adapted for LIN-3334's one-source-
 * per-kind rule).
 *
 * A signed-in user with ONE held (connection-backed) GitHub connection:
 *   - a same-kind add onto the workspace that already holds a GitHub source is
 *     REFUSED with the plain message (LIN-3334) — no second source, no picker;
 *   - a fresh workspace, made from Add a workspace (the rail's one add, then the
 *     account page's GitHub choice, LIN-4705), goes through the held picker and
 *     binds another repo of the SAME connection, entirely offline.
 * The browser never navigates to github.com and the server-side auth/install
 * counters stay at zero.
 *
 * Runs against the dedicated, GitHub-configured test server on port 3002 (see
 * playwright.config.js): the default 3001 server deliberately runs with no
 * GitHub App, and several specs assert the add affordances are honestly blocked
 * there. Offline: the provider is wired to the in-memory fake via `clientFactory`
 * (routes/test.js). `page.route('**github.com/**')` sees BROWSER traffic only,
 * so the SERVER-side zero-network claim is proven by `/test/github-fake-counters`.
 */
import { test, expect } from '../fixtures/test-base.js';
import { GITHUB_WORKSPACE_URL_KEY, GITHUB_REPO } from '../fixtures/github-harness.js';

test.use({ baseURL: 'http://localhost:3002' });

const REPO_B = 'octocat/repo-b';
const REPO_C = 'octocat/repo-c';

async function seedHeldSession(page) {
  const resp = await page.request.post('/test/set-github-session', {
    data: {
      connectionBacked: true,
      repos: [
        { full_name: GITHUB_REPO, private: false },
        { full_name: REPO_B, private: true },
        { full_name: REPO_C, private: false },
      ],
    },
  });
  expect(resp.ok()).toBeTruthy();
  return (await resp.json()).urlKey;
}

async function bindingsOf(page) {
  const resp = await page.request.get('/test/session-bindings');
  expect(resp.ok()).toBeTruthy();
  return (await resp.json()).workspaces;
}

async function counters(page) {
  const resp = await page.request.get('/test/github-fake-counters');
  expect(resp.ok()).toBeTruthy();
  return resp.json();
}

test.describe('Held connection picker (LIN-3125 Phase 3)', () => {
  test('a same-kind add is refused; a fresh workspace add goes through the held picker with no GitHub navigation', async ({ page }) => {
    const githubHits = [];
    await page.route('**github.com/**', route => { githubHits.push(route.request().url()); return route.abort(); });

    const urlKey = await seedHeldSession(page);
    expect(urlKey).toBe(GITHUB_WORKSPACE_URL_KEY);
    expect((await counters(page)).listUserInstallations).toBe(0);

    const settingsUrl = `/workspace/${urlKey}/settings/sources`;

    // ---- 1. a second GitHub source on the SAME workspace is refused (LIN-3334) ----
    await page.goto(settingsUrl);
    // Name the add button itself (the row held a second "as a new workspace" button until LIN-4705).
    const addButton = page.locator('[data-testid="settings-provider-add-github"] [data-testid="settings-provider-add-btn"]');
    await expect(addButton).toBeVisible();
    await addButton.click();
    await page.waitForLoadState('networkidle');
    await expect(page.locator('body')).toContainText('already has a GitHub Issues source');
    await expect(page.locator('body')).toContainText('one ticket source of each kind');

    let ws = await bindingsOf(page);
    expect(ws.length).toBe(1);
    expect(ws[0].bindings.map(b => b.scope)).toEqual([GITHUB_REPO], 'no second source written');

    // ---- 2. fresh workspace via the REAL emitter: the rail's Add workspace, then the GitHub choice (LIN-4705) ----
    await page.goto(settingsUrl);
    await page.locator('[data-testid="rail-workspace-toggle"]').click();
    await page.locator('[data-testid="rail-workspace-add"]').click();
    await page.waitForURL('**/account#add-workspace');
    await page.locator('[data-testid="account-home-add-github"]').click();
    await page.waitForURL('**/connect/github/held');
    await page.locator(`input[name="repo"][value="${REPO_C}"]`).check();
    await page.locator('[data-testid="github-repo-submit"]').click();
    // LIN-3382: the new workspace's key is the resolver's `gh-<name>-<6 hex of
    // sha256(provider:scope)>`, no longer the bare repo name.
    await page.waitForURL(/\/workspace\/gh-repo-c-[0-9a-f]{6}\/$/);
    // LIN-4119: the new workspace's project is a project section, which the backlog page holds.
    await page.goto(`${page.url()}backlog`);
    await expect(page.locator('.project-header:has-text("octocat/repo-c")')).toBeVisible();

    // ---- 3. one connection, all bindings share it, no credentials ----
    ws = await bindingsOf(page);
    expect(ws.length).toBe(2, 'the first workspace plus the fresh one');
    const all = ws.flatMap(w => w.bindings);
    expect(new Set(all.map(b => b.connectionId)).size).toBe(1);
    expect(all.every(b => b.hasCredentials === false)).toBe(true);
    expect([...all.map(b => b.scope)].sort()).toEqual([GITHUB_REPO, REPO_C].sort());

    // ---- 4. browser never reached github.com; SERVER did no auth/install round trip ----
    expect(githubHits).toEqual([]);
    expect(await counters(page)).toEqual({ listUserInstallations: 0, beginAuth: 0, beginInstall: 0, completeAuth: 0, completeInstallation: 0 });
  });
});

/**
 * LIN-4705 (witness 7): the Done-when, run. A signed-in person can make a new workspace, and can add GitHub issues to a
 * workspace they already have, without being told how, and afterwards can tell which of the two they did.
 *
 *   1. The rail's workspace menu offers Switch and ONE "Add workspace" (no row per tracker).
 *   2. Add workspace opens the account page's Add a workspace section, where each choice says what it makes, and a line
 *      says adding a tracker to a workspace you have is Settings › Sources.
 *   3. Making a blank workspace there lands in it, and the rail names it: that is the "I made a new workspace" signal.
 *   4. In that workspace's Settings › Sources, "Add a tracker to <name>" adds GitHub through the held picker, and the
 *      notice reads "Added GitHub Issues to <name>.", with no new workspace in the list: the "I added a tracker" signal.
 *
 * It lives in this file, after the LIN-3125 case, because both seed the one GitHub fake on the 3002 server (a global
 * `provider.configure`) and the same GitHub identity, so the same account; Playwright runs files in parallel, and the
 * account restore (LIN-4701) would carry one test's new workspace into the other's session. In one file they run in
 * order. The add goes through the real add route, the held picker and the post-bind flash, with no GitHub navigation.
 */
const WALK_NAME = 'Walkthrough Notes';

test.describe('Add a workspace, or add a tracker to one (LIN-4705)', () => {
  test('one Add workspace in the rail; make a new workspace; add GitHub to it; each says which it was', async ({ page }) => {
    await page.route('**github.com/**', route => route.abort());
    const urlKey = await seedHeldSession(page);

    // ---- 1. the rail: Switch, and one Add workspace ----
    await page.goto(`/workspace/${urlKey}/`);
    await page.locator('[data-testid="rail-workspace-toggle"]').click();
    const menu = page.locator('[data-testid="rail-workspace-menu"]');
    await expect(menu).toBeVisible();
    // One switch row per workspace the session holds (the account restore may carry the earlier case's in, LIN-4701).
    await expect(menu.locator('[aria-label="Switch workspace"] li')).toHaveCount((await bindingsOf(page)).length);
    await expect(menu.locator('[aria-label="Add a workspace"] li')).toHaveCount(1);
    await expect(menu.locator('[data-testid^="rail-workspace-add-"]')).toHaveCount(0);
    await menu.locator('[data-testid="rail-workspace-add"]').click();

    // ---- 2. the Add a workspace page: each choice says what it makes ----
    await page.waitForURL('**/account#add-workspace');
    const add = page.locator('#add-workspace');
    await expect(add).toBeVisible();
    await expect(add).toContainText('Each of these makes a new workspace.');
    await expect(page.locator('[data-testid="account-home-add-github"]')).toContainText('A new workspace for the issues of a repository you choose.');
    await expect(page.locator('[data-testid="add-workspace-tracker-line"]')).toContainText('To add a tracker to a workspace you already have');

    // ---- 3. make a blank workspace: land in it, the rail names it ----
    const before = (await bindingsOf(page)).length;
    await page.locator('form[action="/workspace/new"] input[name="name"]').fill(WALK_NAME);
    await page.locator('form[action="/workspace/new"] button[type="submit"]').click();
    await page.waitForURL(/\/workspace\/walkthrough-notes-[0-9a-f]{8}\/$/);
    const newKey = new URL(page.url()).pathname.split('/')[2];
    await expect(page.locator('.frame-workspace__name')).toHaveText(WALK_NAME);
    expect((await bindingsOf(page)).length).toBe(before + 1);

    // ---- 4. add GitHub to that workspace from Settings › Sources ----
    await page.goto(`/workspace/${newKey}/settings/sources`);
    await expect(page.locator('[data-testid="settings-section-providers-add-title"]')).toHaveText(`Add a tracker to ${WALK_NAME}`);
    await expect(page.locator('[data-testid="settings-provider-add-linear"]')).toHaveCount(0);
    await page.locator('[data-testid="settings-provider-add-github"] [data-testid="settings-provider-add-btn"]').click();
    await page.waitForURL('**/connect/github/held');
    await page.locator(`input[name="repo"][value="${REPO_B}"]`).check();
    await page.locator('[data-testid="github-repo-submit"]').click();

    await page.waitForURL(new RegExp(`/workspace/${newKey}/settings/sources\\?provider_ok=github$`));
    await expect(page.locator('[data-testid="settings-provider-notice"]')).toContainText(`Added GitHub Issues to ${WALK_NAME}.`);
    const after = await bindingsOf(page);
    expect(after.length).toBe(before + 1, 'adding a tracker made no new workspace');
    const target = after.find(w => w.urlKey === newKey);
    expect(target.bindings.map(b => b.provider).sort()).toEqual(['github', 'local']);
  });
});
