// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4687 (for LIN-4677): a page carrying the local-workspace form's nonce writes nothing when a signed-out visitor
 * views it, and no shared cache can keep it.
 *
 * 1. Real express-session with the server's own options (lib/session-options.js) over a real MongoSessionStore
 *    (tests/fixtures/workspace-new-harness.js): a signed-out GET of the login page, workspace-not-found and the three
 *    previews renders a nonce and still makes no session row and sets no cookie (`saveUninitialized:false` holds: the
 *    nonce never touches the session). The nonce read off each page then creates a workspace, so the page and the
 *    route agree on the secret.
 * 2. The real server.js: the pages that carry the nonce (previews, the rail, workspace-not-found) answer
 *    `Cache-Control: private, no-store`, and the round trip page → POST works there too.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4687-page-view-no-session.test.js
 */
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWorkspaceNewHarness, fromAddress } from '../fixtures/workspace-new-harness.js';
import { freePort, waitFor } from './helpers/server-boot.js';
import { verifyFormNonce, WORKSPACE_NEW_NONCE_PURPOSE } from '../../lib/form-nonce.js';
import { renderLoginPage, renderWorkspaceNotFoundPage } from '../../lib/render-pages.js';
import { renderSwimPage } from '../../lib/render-swim.js';
import { renderSwipePage } from '../../lib/render-swipe.js';
import { renderShipPage } from '../../lib/render-ship.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const EMPTY = { projectTrees: [], inProgressTrees: [], recentActivityTrees: [] };

function nonceOf(html) {
  const form = /<form\b[^>]*\baction="\/workspace\/new"[^>]*>([\s\S]*?)<\/form>/.exec(html);
  assert.ok(form, 'the page carries the create form');
  const nonce = /<input type="hidden" name="nonce" value="([^"]*)">/.exec(form[1]);
  assert.ok(nonce, 'the form carries a nonce');
  return nonce[1];
}

describe('a signed-out view of a page carrying the nonce writes no session row', () => {
  let harness;
  afterEach(async () => { await harness?.close(); harness = null; });

  // The pages a signed-out visitor can be shown, rendered by their real renderers behind the real session layer.
  const PAGES = {
    '/login': () => renderLoginPage(),
    '/not-found': () => renderWorkspaceNotFoundPage('missing-key', []),
    '/swim': () => renderSwimPage(EMPTY, { isLanding: true }),
    '/swipe': () => renderSwipePage(EMPTY, { isLanding: true }),
    '/ship': () => renderShipPage(EMPTY, { isLanding: true }),
  };

  test('each GET renders a nonce, makes no session row and sets no cookie; its nonce then creates', async () => {
    harness = await startWorkspaceNewHarness({
      // No nonceSecret: the route resolves the session secret exactly as the renderers do.
      limiterOptions: { skip: () => false },
      mount: (app) => {
        for (const [path, render] of Object.entries(PAGES)) app.get(path, (req, res) => res.send(render()));
      },
    });
    let address = 0;
    for (const path of Object.keys(PAGES)) {
      const browser = harness.browser();
      const page = await browser.get(path);
      assert.strictEqual(page.status, 200, path);
      assert.deepStrictEqual(page.setCookie, [], `${path}: a signed-out view sets no cookie`);
      assert.strictEqual(await harness.collections.sessions.countDocuments({}), address, `${path}: a signed-out view makes no session row (only the earlier creates' rows)`);
      const nonce = nonceOf(page.text);

      address += 1;
      const created = await browser.post('/workspace/new', { name: 'From page', nonce }, { headers: fromAddress(`203.0.113.${address}`) });
      assert.strictEqual(created.status, 302, `${path}: its nonce creates (got ${created.status})`);
      assert.strictEqual(await harness.collections.sessions.countDocuments({}), address, 'only the create saved a session');
    }
  });
});

describe('the real server: pages carrying the nonce are never shared-cacheable, and the round trip works', () => {
  const SECRET = 'lin-4687-page-view-secret';
  let child, base, dataDir, output = '';

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'lin-4687-server-'));
    const port = await freePort();
    child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      // NODE_OPTIONS and CLOCK_SHIFT_DAYS pass through, so the server mints on the clock this test verifies on (CI's
      // clock-shifted arm loads tests/fixtures/clock-shift.js through NODE_OPTIONS; without it the server's nonce
      // reads as 400 days old here).
      env: {
        PATH: process.env.PATH, HARBOUR_DATA_DIR: dataDir, DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env'), NODE_ENV: 'test', PORT: String(port), SESSION_SECRET: SECRET,
        ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
        ...(process.env.CLOCK_SHIFT_DAYS ? { CLOCK_SHIFT_DAYS: process.env.CLOCK_SHIFT_DAYS } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    let exited = false;
    child.once('exit', () => { exited = true; });
    await waitFor(() => exited || /Harbour running at/.test(output), 60000, () => `server.js did not start in 60s:\n${output}`);
    assert.ok(!exited, `server.js exited before listening:\n${output}`);
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await gone;
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function get(path, cookie) {
    const res = await fetch(base + path, { redirect: 'manual', headers: { accept: 'text/html', ...(cookie ? { cookie } : {}) } });
    return { status: res.status, cacheControl: res.headers.get('cache-control'), setCookie: res.headers.getSetCookie(), location: res.headers.get('location'), text: await res.text() };
  }

  function assertPrivateNoStore(page, where) {
    assert.match(page.cacheControl || '', /\bno-store\b/, `${where}: Cache-Control ${page.cacheControl}`);
    assert.match(page.cacheControl || '', /\bprivate\b/, `${where}: Cache-Control ${page.cacheControl}`);
    assert.doesNotMatch(page.cacheControl || '', /\bpublic\b|s-maxage/, `${where}: never shared-cacheable`);
  }

  test('signed-out previews: private, no-store, no cookie, a valid nonce; the nonce creates; the rail, not-found and account pages are never shared-cacheable', async () => {
    for (const path of ['/swim', '/swipe', '/ship']) {
      const page = await get(path);
      assert.strictEqual(page.status, 200, `${path}: ${page.status}`);
      assertPrivateNoStore(page, path);
      assert.deepStrictEqual(page.setCookie, [], `${path}: a signed-out view sets no cookie`);
      assert.strictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonceOf(page.text), { secret: SECRET }).ok, true, `${path}: nonce under the server's secret`);
    }

    const preview = await get('/swim');
    const created = await fetch(`${base}/workspace/new`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' },
      body: new URLSearchParams({ name: 'Round trip', nonce: nonceOf(preview.text) }).toString(),
    });
    assert.strictEqual(created.status, 302, `the preview's nonce creates (got ${created.status})`);
    const cookie = (created.headers.getSetCookie().find((c) => c.startsWith('connect.sid=')) || '').split(';')[0];
    const urlKey = decodeURIComponent(/^\/workspace\/([^/]+)\/$/.exec(created.headers.get('location'))[1]);

    // Without the nonce the same POST is refused (the route's check is live on the real server).
    const bare = await fetch(`${base}/workspace/new`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=Bare' });
    assert.strictEqual(bare.status, 403);

    // Signed in: a workspace page is private, no-store. Since LIN-4705 its rail links to Add a workspace (the account
    // page) instead of drawing the form, and workspace-not-found for a viewer with workspaces links there too; the
    // account page carries the form and its nonce.
    let home = await get(`/workspace/${encodeURIComponent(urlKey)}/`, cookie);
    if (home.status === 302 && home.location?.startsWith('/auth/email/register')) home = await get(`/workspace/${encodeURIComponent(urlKey)}/`, cookie);
    assert.strictEqual(home.status, 200, `the workspace page: ${home.status} ${home.location}`);
    assertPrivateNoStore(home, 'a workspace page (rail)');
    assert.match(home.text, /href="\/account#add-workspace"/, 'the rail links to Add a workspace');

    const account = await get('/account', cookie);
    assert.strictEqual(account.status, 200, `the account page: ${account.status} ${account.location}`);
    assert.match(account.cacheControl || '', /\bno-store\b/, `the account page: Cache-Control ${account.cacheControl}`);
    assert.doesNotMatch(account.cacheControl || '', /\bpublic\b|s-maxage/, 'the account page: never shared-cacheable');
    assert.strictEqual(verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonceOf(account.text), { secret: SECRET }).ok, true, 'the account page nonce');

    const missing = await get('/workspace/nobody-holds-this-1234/', cookie);
    assert.strictEqual(missing.status, 404);
    assertPrivateNoStore(missing, 'workspace-not-found');
    assert.match(missing.text, /href="\/account#add-workspace"/, 'workspace-not-found links to Add a workspace');
  });
});
