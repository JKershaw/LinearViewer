// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (LIN-4736 piece B, plan-daaaf032 item 3; beat 4's own witnesses, beside witness 4 in
 * tests/unit/lin-4759-reconnect-in-menu.test.js): the workspace menu's Needs reconnecting list, the cases witness 4
 * does not reach.
 *
 * 1. A removal stays removed across devices. Two browsers of one account each see a lost workspace and an edge-held
 *    line; the person dismisses both on the laptop. The phone's next reconcile takes both off its menu: the edge-held
 *    line because the reconcile rewrites the session's lines from the account (a removed edge is no line), the lost one
 *    because the reconcile drops a lost entry whose workspace the account has since removed. Witness 4 covers the
 *    session that dismissed; this is the other one.
 * 2. A workspace both on the lost list and held by an edge is listed once, and counted once.
 * 3. The workspace named in the address is still listed when it needs reconnecting (a page can name one it cannot
 *    open): the menu leaves out only workspaces the session holds, never the one you are on.
 * 4. A workspace the session holds is not a line (it opens here), as on the account page, whatever its edge says.
 *
 * Through the real routes over real express-session and MangoDB stores (tests/fixtures/email-auth-harness.js with the
 * restore mounted as server.js mounts it, the real Dismiss of routes/email-auth.js). The framed page is the frame itself
 * (`renderFrame`) behind `frameViewerContext`, called the way the page routes call it, as in witness 4.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-reconnect-stays-dismissed.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEmailAuthHarness } from '../fixtures/email-auth-harness.js';
import { renderFrame, frameViewerContext } from '../../lib/components/frame.js';
import { LOST_WORKSPACES_FIELD } from '../../lib/workspace.js';

const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
const JSON_ACCEPT = { headers: { Accept: 'application/json' } };

function mountFramedPage(app) {
  app.get('/workspace/:urlKey/page', frameViewerContext, (req, res) => {
    res.send(renderFrame({ place: 'home', urlKey: req.params.urlKey, workspaces: req.session.workspaces }));
  });
  // A test seam: a workspace this session lost to a failed credential, as `removeWorkspace(session, id, 'lost')` records it.
  app.post('/__test/plant-lost', (req, res) => {
    const { workspaceId, urlKey, provider } = req.body;
    req.session[LOST_WORKSPACES_FIELD] = [...(req.session[LOST_WORKSPACES_FIELD] || []), { id: workspaceId, urlKey, provider, name: urlKey }];
    req.session.save(() => res.json({ ok: true }));
  });
}

/** The workspace menu of a framed page: from the toggle to the end of the menu. */
function menuOf(html) {
  const start = html.indexOf('data-testid="rail-workspace-toggle"');
  const end = html.indexOf('data-testid="rail-search"');
  assert.ok(start >= 0 && end > start, 'the page draws the workspace menu');
  return html.slice(start, end);
}

/** Every reconnect line's key in the menu, in order. */
function reconnectKeys(menu) {
  return [...menu.matchAll(/<a [^>]*data-testid="rail-reconnect-([^"]+)"[^>]*>/g)].map(m => m[1]).filter(k => k !== 'count');
}

const countOf = (menu) => menu.match(/data-testid="rail-reconnect-count"[^>]*>(\d+) to reconnect</)?.[1] ?? null;

describe('LIN-4759 beat 4: the menu\'s reconnect lines stay dismissed, list each workspace once, and match the account page', () => {
  let harness;
  let scopeSeq = 0;
  before(async () => { harness = await startEmailAuthHarness({ restore: true, mount: mountFramedPage }); });
  after(async () => { await harness?.close(); });

  async function signIn(browser, scope, workspaceId) {
    const res = await browser.post('/__test/sign-in', { provider: 'linear', scope, workspaceId, urlKey: workspaceId });
    assert.equal(res.status, 200, res.text.slice(0, 200));
    return JSON.parse((await browser.get('/__test/session', JSON_ACCEPT)).text).accountId;
  }

  async function page(browser, urlKey) {
    const res = await browser.get(`/workspace/${urlKey}/page`);
    assert.equal(res.status, 200, res.text.slice(0, 200));
    return menuOf(res.text);
  }

  test('dismissed on one device, both lines leave the other device\'s menu at its next reconcile', async () => {
    const s = harness.stores;
    const scope = `org-two-devices-${++scopeSeq}`;
    const laptop = harness.browser();
    const phone = harness.browser();
    const accountId = await signIn(laptop, scope, 'ws-home-2d');
    assert.equal(await signIn(phone, scope, 'ws-home-2d'), accountId, 'one account, two devices');
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-edge-2d');
    await s.workspaceStore.registerWorkspace({ id: 'ws-edge-2d', urlKey: 'edge-2d', provider: 'linear' });
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-lost-2d');
    await s.workspaceStore.registerWorkspace({ id: 'ws-lost-2d', urlKey: 'lost-2d', provider: 'linear' });
    for (const browser of [laptop, phone]) {
      await browser.post('/__test/plant-lost', { workspaceId: 'ws-lost-2d', urlKey: 'lost-2d', provider: 'linear' });
      await browser.post('/__test/reset-reconcile-stamp', {});
    }
    assert.deepEqual(reconnectKeys(await page(phone, 'ws-home-2d')).sort(), ['edge-2d', 'lost-2d'], 'the phone lists both to start with');
    assert.deepEqual(reconnectKeys(await page(laptop, 'ws-home-2d')).sort(), ['edge-2d', 'lost-2d'], 'and so does the laptop');

    for (const [workspaceId, urlKey] of [['ws-edge-2d', 'edge-2d'], ['ws-lost-2d', 'lost-2d']]) {
      const res = await laptop.post('/account/workspaces/dismiss', { workspaceId, urlKey }, SAME_ORIGIN);
      assert.equal(res.status, 302, `the laptop dismisses ${urlKey}`);
    }
    assert.deepEqual(reconnectKeys(await page(laptop, 'ws-home-2d')), [], 'gone from the laptop on its next page');

    await phone.post('/__test/reset-reconcile-stamp', {});
    const phoneMenu = await page(phone, 'ws-home-2d');
    assert.deepEqual(reconnectKeys(phoneMenu), [], 'gone from the phone once its next reconcile runs');
    assert.equal(countOf(phoneMenu), null, 'nothing left to count on the phone');
    assert.doesNotMatch((await phone.get('/account')).text, /data-testid="account-home-reconnect-/, 'the phone\'s account page agrees');

    await phone.post('/__test/reset-reconcile-stamp', {});
    assert.deepEqual(reconnectKeys(await page(phone, 'ws-home-2d')), [], 'and stays gone at the reconcile after');
  });

  test('a workspace on the lost list that an edge also holds is listed once and counted once', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    const accountId = await signIn(browser, `org-both-${++scopeSeq}`, 'ws-home-both');
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-both');
    await s.workspaceStore.registerWorkspace({ id: 'ws-both', urlKey: 'both-ws', provider: 'linear' });
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-both', urlKey: 'both-ws', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});

    const menu = await page(browser, 'ws-home-both');
    assert.deepEqual(reconnectKeys(menu), ['both-ws'], 'one line for the workspace');
    assert.equal(countOf(menu), '1', 'counted once');
    assert.equal(((await browser.get('/account')).text.match(/data-testid="account-home-reconnect-both-ws"/g) || []).length, 1, 'one line on the account page too');
  });

  test('the workspace named in the address is still listed when it needs reconnecting', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    const accountId = await signIn(browser, `org-here-${++scopeSeq}`, 'ws-home-here');
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-here');
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-here', urlKey: 'here-ws', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});

    const menu = await page(browser, 'here-ws');
    assert.match(menu, /<span class="frame-workspace__name">here-ws<\/span>/, 'the page is on here-ws');
    assert.deepEqual(reconnectKeys(menu), ['here-ws'], 'and the menu still lists it to reconnect');
    assert.equal(countOf(menu), '1');
  });

  test('a workspace the session holds is not a line, whatever its edge says, as on the account page', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    const accountId = await signIn(browser, `org-held-${++scopeSeq}`, 'ws-held');
    // ws-held is in the session (its own credential); its edge is live with nothing the account could open it with.
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-held');
    await s.workspaceStore.registerWorkspace({ id: 'ws-held', urlKey: 'ws-held', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});

    const menu = await page(browser, 'ws-held');
    assert.deepEqual(reconnectKeys(menu), []);
    assert.equal(countOf(menu), null);
    assert.doesNotMatch((await browser.get('/account')).text, /data-testid="account-home-reconnect-/, 'the account page lists none either');
  });

  test('a line already on the session goes from the menu the moment the session holds its workspace again', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    const scope = `org-readd-${++scopeSeq}`;
    const accountId = await signIn(browser, scope, 'ws-home-readd');
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-readd');
    await s.workspaceStore.registerWorkspace({ id: 'ws-readd', urlKey: 'readd-ws', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});
    assert.deepEqual(reconnectKeys(await page(browser, 'ws-home-readd')), ['readd-ws'], 'the reconcile wrote the line');

    // Reconnected (added again) within the minute: no reconcile runs before the next page.
    await browser.post('/__test/sign-in', { provider: 'linear', scope, workspaceId: 'ws-readd', urlKey: 'readd-ws' });
    const menu = await page(browser, 'ws-home-readd');
    assert.deepEqual(reconnectKeys(menu), [], 'a workspace the session holds is not one to reconnect');
    assert.equal(countOf(menu), null);
  });
});
