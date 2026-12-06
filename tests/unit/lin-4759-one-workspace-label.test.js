// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (LIN-4736 piece B, plan-daaaf032 witnesses 1 and 3): one name for the workspace you are in, on every page,
 * and a way to your account from the rail whatever the session holds.
 *
 * Witness 1: for one session, the tab title, the rail's workspace button, the phone band and the public band (the
 * /account page and the error pages) all show the same label: the workspace's name, else its urlKey; never
 * "Workspace", never blank. Two cases the plan names: a workspace with no name (the urlKey is shown everywhere), and one
 * whose provider `organizationName` differs from the session entry's name (the entry's name is shown everywhere).
 *
 * Witness 3: a signed-in session with no email still has `[data-testid=rail-account]`; a PAT session (no account) has
 * none.
 *
 * Each page is rendered as a real request renders it: inside `frameViewerContext` (lib/components/frame.js, mounted
 * once in server.js after the session), with the session on the request. Home is drawn by its own renderer
 * (lib/render.js `renderPage`) with the arguments server.js's Home route passes it (the provider's
 * `organizationName`, `workspace`, `urlKey`, the session's `workspaces`); the public band by `renderPublicFrame` with no
 * viewer passed, as the account page and the ~170 error-page call sites do.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-one-workspace-label.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { renderPage } from '../../lib/render.js';
import { renderFrame, renderPublicFrame, frameViewerContext } from '../../lib/components/frame.js';

/** Serve `routes` (path → (req) => html) for one session, inside the frame's request seam; return a page getter. */
async function serveFor(session, routes) {
  const app = express();
  app.use((req, res, next) => { req.session = session; next(); });
  app.use(frameViewerContext);
  for (const [path, render] of Object.entries(routes)) {
    app.get(path, async (req, res) => {
      // An async hop before rendering, as a route that reads a store does.
      await new Promise(resolve => setTimeout(resolve, 1));
      res.send(render(req));
    });
  }
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: async (path) => (await fetch(`${base}${path}`)).text(),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/** The four places a page names the workspace (null where the page draws none). */
function labelsOf({ home, account }) {
  const pick = (html, re) => (html.match(re) || [null, null])[1];
  return {
    tab: pick(home, /<title>Home · ([^<]*)<\/title>/),
    railButton: pick(home, /class="frame-workspace__name">([^<]*)<\/span>/),
    phoneBand: pick(home, /data-testid="frame-band-workspace">([^<]*)<\/span>/),
    publicBand: pick(account, /data-testid="frame-who-workspace">([^<]*)<\/span>/),
  };
}

/** Home for `urlKey` as server.js's Home route renders it, and the account page's public frame, for one session. */
async function pagesFor(session, { urlKey, organizationName }) {
  const page = await serveFor(session, {
    '/home': (req) => {
      const workspace = req.session.workspaces.find(w => w.urlKey === urlKey);
      return renderPage([], [], [], organizationName, { urlKey, workspace, workspaces: req.session.workspaces });
    },
    '/account': () => renderPublicFrame({ title: 'Your account', deployInfo: {} }),
  });
  try {
    return { home: await page.get('/home'), account: await page.get('/account') };
  } finally {
    await page.close();
  }
}

describe('LIN-4759 witness 1: one session, one label in the tab, the rail, the phone band and the public band', () => {
  test('a workspace with no name is named by its urlKey everywhere (never "Workspace", never blank)', async () => {
    const session = {
      accountId: 'A',
      accountEmail: 'p@x.io',
      workspaces: [{ id: 'w-bare', urlKey: 'bare-ws', name: '', provider: 'linear' }],
      activeWorkspaceId: 'w-bare',
    };
    const labels = labelsOf(await pagesFor(session, { urlKey: 'bare-ws', organizationName: 'Provider Org Inc' }));
    assert.deepEqual(labels, { tab: 'bare-ws', railButton: 'bare-ws', phoneBand: 'bare-ws', publicBand: 'bare-ws' });
  });

  test('a workspace whose provider organizationName differs from its session entry\'s name is named by the entry everywhere', async () => {
    const session = {
      accountId: 'A',
      accountEmail: 'p@x.io',
      workspaces: [{ id: 'w-acme', urlKey: 'acme', name: 'Acme Co', provider: 'linear' }],
      activeWorkspaceId: 'w-acme',
    };
    const labels = labelsOf(await pagesFor(session, { urlKey: 'acme', organizationName: 'Acme Provider Inc' }));
    assert.deepEqual(labels, { tab: 'Acme Co', railButton: 'Acme Co', phoneBand: 'Acme Co', publicBand: 'Acme Co' });
  });

  test('a framed page that passes no name and no list still names the session\'s workspace (the frame reads the request)', async () => {
    const session = {
      accountId: 'A',
      workspaces: [{ id: 'w-acme', urlKey: 'acme', name: 'Acme Co', provider: 'linear' }],
      activeWorkspaceId: 'w-acme',
    };
    const page = await serveFor(session, { '/p': () => renderFrame({ place: 'dispatch', urlKey: 'acme' }) });
    try {
      const html = await page.get('/p');
      assert.match(html, /<title>Dispatch · Acme Co<\/title>/);
      assert.match(html, /class="frame-workspace__name">Acme Co<\/span>/);
      assert.match(html, /data-testid="frame-band-workspace">Acme Co<\/span>/);
    } finally {
      await page.close();
    }
  });
});

describe('LIN-4759 witness 3: the account is always reachable from the rail', () => {
  const railOf = async (session) => {
    const page = await serveFor(session, {
      '/p': (req) => renderFrame({ place: 'home', urlKey: 'acme', workspaces: req.session.workspaces }),
    });
    try { return await page.get('/p'); } finally { await page.close(); }
  };

  test('a signed-in account with no email on the session has a rail link to /account', async () => {
    const html = await railOf({ accountId: 'A', workspaces: [{ id: 'w-acme', urlKey: 'acme', name: 'Acme Co', provider: 'linear' }], activeWorkspaceId: 'w-acme' });
    assert.match(html, /<a [^>]*href="\/account"[^>]*data-testid="rail-account"|<a [^>]*data-testid="rail-account"[^>]*href="\/account"/);
  });

  test('with an email, the link is still there and its text is the email', async () => {
    const html = await railOf({ accountId: 'A', accountEmail: 'p@x.io', workspaces: [{ id: 'w-acme', urlKey: 'acme', name: 'Acme Co', provider: 'linear' }], activeWorkspaceId: 'w-acme' });
    assert.match(html, /data-testid="rail-account"/);
    assert.match(html, /data-testid="rail-account-email">p@x\.io</);
  });

  test('a PAT session (workspaces, no account) has no account link', async () => {
    const html = await railOf({ workspaces: [{ id: 'w-acme', urlKey: 'acme', name: 'Acme Co', provider: 'linear', isPAT: true }], activeWorkspaceId: 'w-acme' });
    assert.match(html, /data-testid="frame-rail"/, 'the rail is drawn');
    assert.doesNotMatch(html, /data-testid="rail-account"/);
  });
});
