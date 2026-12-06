// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (LIN-4736 piece B, plan-daaaf032 witness 4): a workspace that needs reconnecting shows up where you would
 * look for it, the workspace menu.
 *
 * A workspace on the session's lost list (a credential failed while its connection stayed, lib/workspace.js
 * `lostWorkspaces`) and an edge-held Reconnect line (a live account-workspace edge with nothing to open it with, which
 * `reconcile` reads, lib/account-workspace-restore.js) both show in the menu, each linking to the account page's
 * Reconnect section (`/account#reconnect`), and the menu's button counts them ("2 to reconnect"). After Dismiss
 * (`POST /account/workspaces/dismiss`), the line is gone on the next page, and stays gone when the next reconcile runs
 * (a removal stays removed).
 *
 * The lines have their own class, never `.frame-rail__item` (that class is a place: docs/areas/front-end-pages.md,
 * LIN-4697). No database read per page: the edge-held lines reach the frame on the session, which `reconcile` writes.
 *
 * Through the real routes over real express-session and MangoDB stores (tests/fixtures/email-auth-harness.js with the
 * restore mounted as server.js mounts it, the real `GET /account` and Dismiss of routes/email-auth.js). The framed page
 * is the frame itself (`renderFrame`) behind `frameViewerContext`, called the way the page routes call it.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-reconnect-in-menu.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEmailAuthHarness } from '../fixtures/email-auth-harness.js';
import { renderFrame, frameViewerContext } from '../../lib/components/frame.js';
import { LOST_WORKSPACES_FIELD } from '../../lib/workspace.js';

const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };

function mountFramedPage(app) {
  app.get('/workspace/:urlKey/page', frameViewerContext, (req, res) => {
    res.send(renderFrame({ place: 'home', urlKey: req.params.urlKey, workspaces: req.session.workspaces }));
  });
  // A test seam: a workspace this session lost to a failed credential, as `removeWorkspace(session, id, 'lost')` records it.
  app.post('/__test/plant-lost', (req, res) => {
    const { workspaceId, urlKey, provider, name } = req.body;
    req.session[LOST_WORKSPACES_FIELD] = [...(req.session[LOST_WORKSPACES_FIELD] || []), { id: workspaceId, urlKey, provider, name: name === undefined ? urlKey : name }];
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

/** The reconnect line for `urlKey`: its opening `<a>` tag, or null. */
function reconnectLine(menu, urlKey) {
  const match = menu.match(new RegExp(`<a [^>]*data-testid="rail-reconnect-${urlKey}"[^>]*>`));
  return match ? match[0] : null;
}

describe('LIN-4759 witness 4: workspaces that need reconnecting are listed and counted in the workspace menu', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ restore: true, mount: mountFramedPage }); });
  after(async () => { await harness?.close(); });

  /** A signed-in browser holding ws-live, with one lost workspace and one edge-held Reconnect line. */
  async function browserNeedingTwoReconnects() {
    const s = harness.stores;
    const browser = harness.browser();
    const signIn = await browser.post('/__test/sign-in', { provider: 'linear', scope: 'org-live', workspaceId: 'ws-live', urlKey: 'ws-live' });
    assert.equal(signIn.status, 200, signIn.text.slice(0, 200));
    const { accountId } = JSON.parse((await browser.get('/__test/session', { headers: { Accept: 'application/json' } })).text);
    // An edge and its registry row, and no Connection naming it: the account holds it, nothing opens it.
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-edge');
    await s.workspaceStore.registerWorkspace({ id: 'ws-edge', urlKey: 'edge-ws', provider: 'linear' });
    // Lost by this session to a failed credential (its edge stays live).
    await s.accountWorkspaceStore.bindAccountToWorkspace(accountId, 'ws-lost');
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-lost', urlKey: 'lost-ws', provider: 'linear' });
    await browser.post('/__test/reset-reconcile-stamp', {});
    return browser;
  }

  test('a lost workspace and an edge-held Reconnect line both show in the menu, link to Reconnect, and are counted', async () => {
    const browser = await browserNeedingTwoReconnects();
    const page = await browser.get('/workspace/ws-live/page');
    assert.equal(page.status, 200);
    const menu = menuOf(page.text);
    // The world is what it says: the account page (which reads the account) shows both as Reconnect lines.
    const accountPage = (await browser.get('/account')).text;
    assert.match(accountPage, /data-testid="account-home-reconnect-lost-ws"/);
    assert.match(accountPage, /data-testid="account-home-reconnect-edge-ws"/);

    for (const urlKey of ['lost-ws', 'edge-ws']) {
      const line = reconnectLine(menu, urlKey);
      assert.ok(line, `the menu lists ${urlKey} to reconnect`);
      assert.match(line, /href="\/account#reconnect"/, `${urlKey} links to the account page's Reconnect section`);
      assert.doesNotMatch(line, /frame-rail__item/, `${urlKey}'s line is not a place`);
    }
    assert.match(menu, /data-testid="rail-reconnect-count"[^>]*>2 to reconnect</, 'the menu button counts both');

    const account = await browser.get('/account');
    assert.match(account.text, /id="reconnect"/, 'the account page\'s Reconnect section has the anchor the lines link to');
  });

  test('after Dismiss, each line is gone on the next page, and stays gone after the next reconcile', async () => {
    const browser = await browserNeedingTwoReconnects();
    const first = menuOf((await browser.get('/workspace/ws-live/page')).text);
    assert.ok(reconnectLine(first, 'edge-ws') && reconnectLine(first, 'lost-ws'), 'both lines are shown to start with');

    const edge = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-edge', urlKey: 'edge-ws' }, SAME_ORIGIN);
    assert.equal(edge.status, 302);
    const afterEdge = menuOf((await browser.get('/workspace/ws-live/page')).text);
    assert.equal(reconnectLine(afterEdge, 'edge-ws'), null, 'the dismissed edge-held line is gone on the next page');
    assert.ok(reconnectLine(afterEdge, 'lost-ws'), 'the other line stays');
    assert.match(afterEdge, /data-testid="rail-reconnect-count"[^>]*>1 to reconnect</);

    const lost = await browser.post('/account/workspaces/dismiss', { workspaceId: 'ws-lost', urlKey: 'lost-ws' }, SAME_ORIGIN);
    assert.equal(lost.status, 302);
    const afterBoth = menuOf((await browser.get('/workspace/ws-live/page')).text);
    assert.equal(reconnectLine(afterBoth, 'lost-ws'), null, 'the dismissed lost line is gone on the next page');
    assert.doesNotMatch(afterBoth, /rail-reconnect-count/, 'nothing left to count');

    await browser.post('/__test/reset-reconcile-stamp', {});
    const later = menuOf((await browser.get('/workspace/ws-live/page')).text);
    assert.doesNotMatch(later, /data-testid="rail-reconnect-/, 'a dismissed line does not come back when the next reconcile runs');
  });

  test('a reconnect line whose workspace name is only spaces reads as its urlKey (LIN-4736: one label, workspaceLabel)', async () => {
    const browser = await browserNeedingTwoReconnects();
    await browser.post('/__test/plant-lost', { workspaceId: 'ws-blank', urlKey: 'acme', provider: 'linear', name: '  ' });
    const menu = menuOf((await browser.get('/workspace/ws-live/page')).text);
    const line = menu.match(/<a [^>]*data-testid="rail-reconnect-acme"[^>]*>(.*?)<\/a>/s);
    assert.ok(line, 'the menu lists acme to reconnect');
    assert.equal(line[1].replace(/<[^>]*>/g, '').replace('↻', '').trim(), 'acme');
  });
});
