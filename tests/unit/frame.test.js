// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4562 (LIN-4342 piece 1): the frame's markup contract (lib/components/frame.js). The walk
 * (tests/e2e/frame-rules.spec.js) checks the same rules in a browser; these pin them per render, fast:
 *  - the skip link is first in <body> and points at <main id="main">;
 *  - one h1, the page's name, and the tab title `<Page> · <Workspace>` (public: `<Page> · Harbour`);
 *  - exactly one rail item carries aria-current: the page itself, else the place it was reached from, which is also
 *    the "← <parent>" way back;
 *  - the footer is byte-identical across pages, viewers and the public frame;
 *  - the rail's items are what lib/places.js admits for the person;
 *  - the workspace menu switches and adds (one Add workspace link, LIN-4705), and never removes;
 *  - the counts carry the hooks public/common.js updates (every copy), and only with run controls;
 *  - the search field and ☰ are named; the filter slot draws the bar's selectors.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/frame.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { renderFrame, renderPublicFrame, renderFrameFooter, frameViewer, frameViewerContext, currentFrameViewer } from '../../lib/components/frame.js';
import { renderErrorPage, renderSourceErrorPage, renderUpstreamAwareErrorPage } from '../../lib/render-pages.js';
import { renderFilterLine } from '../../lib/components/navbar.js';
import { railFor } from '../../lib/places.js';
import { isSignedIn } from '../../lib/public-routes.js';
import { renderProxyPage } from '../../lib/render-proxy.js';
import { renderSearchPage } from '../../lib/render-search.js';
import { SIGN_OUT_NOTE } from '../../lib/components/sign-out.js';
import { escapeHtml } from '../../lib/utils/html.js';

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const WS = [{ urlKey: 'acme', name: 'Acme' }, { urlKey: 'beta', name: 'Beta' }];
const OWNER = { owner: true, runControls: true, liveConsole: true, feedbackWidget: true };
const NEW_USER = { owner: true, runControls: false, runSetup: true };
const MEMBER = { owner: false, runControls: false, runSetup: false };
const DEPLOY = { version: 'v9', commit: 'abcdef1234567', createdAt: '2026-11-20T10:00:00Z' };

const page = (o = {}) => renderFrame({ place: 'connect', urlKey: 'acme', workspaces: WS, featureFlags: OWNER, deployInfo: DEPLOY, content: '<p>body</p>', ...o });
const all = (html, re) => [...html.matchAll(re)];
const railItems = (html) => all(html, /<a [^>]*class="frame-rail__item[^"]*"[^>]*>/g).map(m => m[0]);
const marked = (html) => railItems(html).filter(tag => tag.includes('aria-current'));
const footerOf = (html) => html.match(/<footer class="frame-footer"[\s\S]*?<\/footer>/)[0];
const bodyOf = (html) => html.slice(html.indexOf('<body'), html.indexOf('</body>'));

describe('the frame for a signed-in page', () => {
  test('the skip link is the first thing in <body> and lands in <main id="main">', () => {
    const body = bodyOf(page());
    const first = body.slice(body.indexOf('>') + 1).trim();
    assert.match(first, /^<a class="frame-skip" href="#main"/);
    assert.equal(all(body, /<main id="main"/g).length, 1);
  });

  test('one h1, the page name, and the tab title starts with it', () => {
    const html = page();
    const h1s = all(html, /<h1>([^<]*)<\/h1>/g);
    assert.equal(h1s.length, 1);
    assert.equal(h1s[0][1], 'Connect an agent');
    assert.match(html, /<title>Connect an agent · Acme<\/title>/);
    assert.equal(all(html, /class="wordmark[^"]*"/g).length >= 1, true);
    assert.ok(!/<h1[^>]*>\s*<[^>]*wordmark/.test(html), 'the wordmark is never the h1');
  });

  test('a given title wins, and is escaped in the h1, the band and the tab', () => {
    const html = page({ place: 'task', title: 'Fix <b>it</b>' });
    assert.match(html, /<h1>Fix &lt;b&gt;it&lt;\/b&gt;<\/h1>/);
    assert.match(html, /<title>Fix &lt;b&gt;it&lt;\/b&gt; · Acme<\/title>/);
    assert.match(html, /data-testid="frame-band-name">Fix &lt;b&gt;it&lt;\/b&gt;</);
  });

  test('the owner on Connect an agent: it is the one marked item, as the page, and there is no way back', () => {
    const html = page();
    assert.deepEqual(marked(html).map(t => t.match(/data-place="([^"]+)"/)[1]), ['connect']);
    assert.match(marked(html)[0], /aria-current="page"/);
    assert.ok(!html.includes('data-testid="frame-back"'));
  });

  test('a new user (keyless owner) on Connect an agent: it is the one marked item, as for any owner (LIN-4735)', () => {
    const html = page({ featureFlags: NEW_USER });
    assert.deepEqual(marked(html).map(t => t.match(/data-place="([^"]+)"/)[1]), ['connect']);
    assert.ok(!html.includes('data-testid="frame-back"'));
  });

  test('a member on Connect an agent: Settings is marked (they came from Agent access) and is the way back', () => {
    const html = page({ featureFlags: MEMBER });
    assert.deepEqual(marked(html).map(t => t.match(/data-place="([^"]+)"/)[1]), ['settings']);
    assert.match(marked(html)[0], /aria-current="true"/);
    assert.match(html, /<a class="frame-back" href="\/workspace\/acme\/settings" data-testid="frame-back">← Settings<\/a>/);
  });

  test('a drilled-in page marks its parent once and links back to it', () => {
    for (const [place, from, parent, label] of [['run', undefined, 'runs', 'Runs'], ['task', 'backlog', 'backlog', 'Backlog'], ['task', undefined, 'home', 'Home'], ['search', undefined, 'home', 'Home'], ['escalation', undefined, 'kpis', 'KPIs']]) {
      const html = page({ place, from });
      assert.deepEqual(marked(html).map(t => t.match(/data-place="([^"]+)"/)[1]), [parent], `${place} marks ${parent}`);
      assert.match(html, new RegExp(`data-testid="frame-back">← ${label}</a>`), `${place} goes back to ${label}`);
    }
  });

  test('the rail lists what lib/places.js admits for the person, in order', () => {
    for (const flags of [OWNER, NEW_USER, MEMBER, { ...OWNER, roadmap: true, shipBiscuit: true }]) {
      const html = page({ featureFlags: flags });
      assert.deepEqual(railItems(html).map(t => t.match(/data-place="([^"]+)"/)[1]), railFor(flags).flatMap(g => g.places.map(p => p.key)));
    }
  });

  test('an unknown place, or a signed-in page with no workspace, throws rather than draw a frame with nothing lit', () => {
    assert.throws(() => page({ place: 'nowhere' }), /not in lib\/places\.js/);
    assert.throws(() => page({ urlKey: null }), /urlKey/);
  });
});

describe('the rail top and foot', () => {
  test('the workspace menu switches and adds, and never removes', () => {
    const html = page();
    const menu = html.match(/<div class="frame-menu"[\s\S]*?<\/div>\s*<\/div>/)[0];
    assert.match(menu, /href="\/workspace\/beta\/"/, 'switching from a gated place lands on Home');
    // LIN-4705: one "Add workspace" link to the account page's Add a workspace section, not a row per tracker.
    assert.match(menu, /<a href="\/account#add-workspace" class="frame-menu__row frame-menu__add" data-testid="rail-workspace-add">Add workspace<\/a>/);
    assert.equal(all(menu, /frame-menu__add/g).length, 1, 'one add control');
    assert.ok(!/remove/i.test(menu), 'removing a workspace lives in Settings');
    const fromSwim = page({ place: 'swim' }).match(/<div class="frame-menu"[\s\S]*?<\/div>\s*<\/div>/)[0];
    assert.match(fromSwim, /href="\/workspace\/beta\/swim"/, 'a place everyone reaches keeps its path on switch');
  });

  test('the search field and ☰ have names; search goes to the search page', () => {
    const html = page();
    assert.match(html, /<form class="frame-search" role="search" action="\/workspace\/acme\/search" method="get"/);
    assert.match(html, /<input type="search" name="q"[^>]*aria-label="Search tasks"/);
    assert.match(html, /<button type="button" class="frame-band__menu" aria-label="Open the menu" aria-controls="frame-rail" aria-expanded="false"/);
    assert.match(html, /<a class="frame-band__search" href="\/workspace\/acme\/search"/);
  });

  test('the AI status and the feedback trigger sit at the rail foot, the trigger on its own gate', () => {
    const html = page();
    const foot = html.match(/<div class="frame-rail__foot">[\s\S]*?<\/nav>/)[0];
    assert.match(foot, /data-testid="footer-ai-status"/);
    assert.match(foot, /data-testid="nav-feedback-trigger"[^>]*disabled/);
    assert.ok(!page({ featureFlags: { owner: true, runControls: true } }).includes('nav-feedback-trigger'), 'no trigger without the flag');
    assert.match(html, /id="feedback-widget-root"[^>]*data-enabled="true"/, 'the panel mount rides along, as with the old footer');
  });
});

describe('the counts', () => {
  test('for the owner: "N questions" beside Home and in the band, linking to the questions on Home; "N queued" on Dispatch', () => {
    const html = page();
    const questions = all(html, /<a class="frame-count frame-count--needs-you rulings-badge hidden" data-rulings-badge data-url-key="acme" data-testid="(rail|band)-questions" href="\/workspace\/acme\/#waiting-on-you"/g);
    assert.deepEqual(questions.map(m => m[1]).sort(), ['band', 'rail']);
    const dispatch = railItems(html).find(t => t.includes('data-place="dispatch"'));
    assert.ok(dispatch);
    assert.match(html, /data-place="dispatch"><span class="frame-rail__label">Dispatch<\/span> <span class="frame-count queue-count-badge hidden" data-queue-badge data-url-key="acme" data-testid="rail-queued"><span class="queue-count">0<\/span> queued<\/span><\/a>/);
  });

  test('LIN-4735: a keyless owner gets the same counts (they follow the item, not a key)', () => {
    const html = page({ featureFlags: NEW_USER });
    assert.equal(all(html, /data-rulings-badge/g).length, 2, 'rail and band');
    assert.equal(all(html, /data-queue-badge/g).length, 1);
  });

  test('for a member (not the owner), no count is drawn at all', () => {
    const html = page({ featureFlags: MEMBER });
    assert.ok(!html.includes('data-rulings-badge'));
    assert.ok(!html.includes('data-queue-badge'));
  });
});

describe('the footer is the same on every page', () => {
  test('Library, Templates, Privacy, Terms, Source, then the deploy stamp', () => {
    const footer = renderFrameFooter(DEPLOY);
    assert.deepEqual(all(footer, />([A-Za-z]+)<\/a>/g).slice(0, 5).map(m => m[1]), ['Library', 'Templates', 'Privacy', 'Terms', 'Source']);
    assert.match(footer, /data-testid="frame-footer-stamp">v9 · <span class="deploy-time"/);
    assert.ok(!renderFrameFooter({}).includes('frame-footer-stamp'), 'no stamp without a deploy');
  });

  test('byte-identical across places, viewers and the public frame', () => {
    const footers = new Set([
      footerOf(page()),
      footerOf(page({ place: 'search', featureFlags: NEW_USER })),
      footerOf(page({ place: 'run', workspaces: [WS[1]], urlKey: 'beta' })),
      footerOf(renderPublicFrame({ title: 'Library', deployInfo: DEPLOY })),
      footerOf(renderPublicFrame({ title: 'Library', deployInfo: DEPLOY, viewer: { signedIn: true, homeHref: '/workspace/acme/' } })),
    ]);
    assert.equal(footers.size, 1);
  });
});

describe('the public frame', () => {
  test('signed out: no rail, the wordmark to /, a way back, Sign in, and `<Page> · Harbour`', () => {
    const html = renderPublicFrame({ title: 'Library', content: '<p>docs</p>' });
    assert.ok(!html.includes('frame-rail'));
    assert.match(html, /<title>Library · Harbour<\/title>/);
    assert.match(html, /<a href="\/" class="wordmark wordmark-rail"/);
    assert.match(html, /data-testid="frame-back">← Harbour<\/a>/);
    assert.match(html, /data-testid="frame-sign-in">Sign in<\/a>/);
    assert.equal(all(html, /<h1>/g).length, 1);
    assert.match(bodyOf(html).slice(bodyOf(html).indexOf('>') + 1).trim(), /^<a class="frame-skip" href="#main"/);
  });

  test('signed in: the wordmark and "Open your workspace" lead to the viewer\'s Home', () => {
    const viewer = frameViewer({ workspaces: [{ id: 'w1', urlKey: 'acme', name: 'Acme' }, { id: 'w2', urlKey: 'beta' }], activeWorkspaceId: 'w2' });
    // LIN-4759: a workspace with no name is named by its urlKey on the public band too (never blank).
    assert.deepEqual(viewer, { signedIn: true, homeHref: '/workspace/beta/', workspaceName: 'beta' });
    const html = renderPublicFrame({ title: 'Library', viewer });
    assert.match(html, /<a href="\/workspace\/beta\/" class="wordmark wordmark-rail"/);
    assert.match(html, /<a class="frame-public__action" href="\/workspace\/beta\/" data-testid="frame-open-workspace">Open your workspace<\/a>/);
    assert.ok(!html.includes('frame-sign-in'));
  });

  // LIN-4672: a signed-in person on ANY public page, an error page above all, can sign out. The band's other action goes
  // to the viewer's Home, which for a workspace whose credential is broken is the page that failed.
  test('LIN-4672: signed in (a workspace, or the account home only) the band carries Sign out to /logout; signed out it carries none', () => {
    const inWorkspace = renderPublicFrame({ title: 'Oops', viewer: frameViewer({ workspaces: [{ id: 'w1', urlKey: 'acme' }] }) });
    const accountOnly = renderPublicFrame({ title: 'Oops', viewer: frameViewer({ accountId: 'acct-1', workspaces: [] }) });
    const signedOut = renderPublicFrame({ title: 'Oops', viewer: frameViewer(null) });
    for (const html of [inWorkspace, accountOnly]) {
      // LIN-4682: signing out is a POST; the band draws a one-button form where the link was.
      // LIN-4690: its title says sign-out revokes no keys or copied prompts (lib/components/sign-out.js); sign-out itself is unchanged.
      assert.match(html, new RegExp(`<form method="post" action="/logout" class="post-only-form"><button type="submit" class="post-only-button frame-public__action frame-public__button" title="${escapeRe(escapeHtml(SIGN_OUT_NOTE))}" data-testid="frame-sign-out">Sign out</button></form>`));
      assert.equal(all(html, /data-testid="frame-sign-out"/g).length, 1, 'once');
      assert.ok(html.indexOf('data-testid="frame-sign-out"') > html.indexOf('data-testid="frame-public-band"'), 'it is in the band');
    }
    assert.ok(!signedOut.includes('frame-sign-out'), 'a signed-out visitor has nothing to sign out of');
    assert.match(signedOut, /data-testid="frame-sign-in">Sign in<\/a>/, 'the signed-out band is unchanged');
  });

  test('frameViewer: no workspaces is signed out', () => {
    assert.equal(frameViewer(undefined).signedIn, false);
    assert.equal(frameViewer({ workspaces: [] }).signedIn, false);
  });

  // LIN-4683: 'signed in' is isSignedIn's rule (lib/public-routes.js), the gate's own: a workspace with no urlKey counts,
  // but has no Home to go back to, so the frame still draws the public frame.
  test('frameViewer: signed in is the gate\'s rule; a workspace with no urlKey has no Home', () => {
    const viewer = frameViewer({ workspaces: [{ id: 'w' }] });
    assert.equal(viewer.signedIn, isSignedIn({ workspaces: [{ id: 'w' }] }));
    assert.equal(viewer.signedIn, true);
    assert.equal(viewer.homeHref, null);
    assert.match(renderPublicFrame({ title: 'Oops', viewer }), /href="\/" data-testid="frame-back">← Harbour<\/a>/);
  });

  // LIN-4567: an account with no workspace yet (an email-only sign-in) is signed in; its Home is the account home.
  test('frameViewer: an account with no workspace is signed in, and its way back and action lead to /account', () => {
    const viewer = frameViewer({ accountId: 'acct-1', workspaces: [] });
    assert.deepEqual(viewer, { signedIn: true, homeHref: '/account', workspaceName: null, account: true });
    const html = renderPublicFrame({ title: 'Privacy Policy', viewer });
    assert.match(html, /data-testid="frame-back">← Your account<\/a>/);
    assert.match(html, /href="\/account" data-testid="frame-open-workspace">Your account<\/a>/);
  });

  test('signed in, the way back is the viewer\'s Home (signed out, Harbour\'s front page); a page may name its own', () => {
    const viewer = frameViewer({ workspaces: [{ id: 'w1', urlKey: 'acme' }] });
    assert.match(renderPublicFrame({ title: 'Library', viewer }), /href="\/workspace\/acme\/" data-testid="frame-back">← Home<\/a>/);
    assert.match(renderPublicFrame({ title: 'Library', viewer: frameViewer(null) }), /href="\/" data-testid="frame-back">← Harbour<\/a>/);
    assert.match(renderPublicFrame({ title: 'Doc', viewer, back: { href: '/library', label: 'Library' } }), /href="\/library" data-testid="frame-back">← Library<\/a>/);
  });

  test('the footer carries this deploy\'s stamp by default, so a page whose caller passes none matches every other page', () => {
    const saved = process.env.DEPLOY_VERSION;
    process.env.DEPLOY_VERSION = 'v-default';
    try {
      assert.match(renderPublicFrame({ title: 'Oops' }), /data-testid="frame-footer-stamp"[\s\S]*v-default/);
      assert.doesNotMatch(renderPublicFrame({ title: 'Oops', deployInfo: {} }), /frame-footer-stamp/, 'a page pinned byte for byte passes {}');
    } finally {
      if (saved === undefined) delete process.env.DEPLOY_VERSION;
      else process.env.DEPLOY_VERSION = saved;
    }
  });
});

// LIN-4567 (LIN-4342 piece 6): the viewer reaches every public page through one seam. server.js mounts frameViewerContext
// after the session; renderPublicFrame reads the request's viewer when its caller passes none, so the ~170 shared error
// page call sites (renderErrorPage and kin) pass nothing. Outside a request the page is drawn for a signed-out viewer.
describe('the request\'s viewer (frameViewerContext)', () => {
  async function serve(session) {
    const app = express();
    app.use((req, res, next) => { req.session = session; next(); });
    app.use(frameViewerContext);
    // An async hop before rendering, as a route that reads a store does: the request's viewer survives it.
    app.get('/oops', async (req, res) => {
      await new Promise(resolve => setTimeout(resolve, 1));
      res.send(renderErrorPage('Oops', 'It broke.'));
    });
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await (await fetch(`http://127.0.0.1:${server.address().port}/oops`)).text();
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  test('a signed-in request\'s error page leads to the viewer\'s Home, with no viewer passed by the caller', async () => {
    const html = await serve({ workspaces: [{ id: 'w1', urlKey: 'acme', name: 'Acme' }], activeWorkspaceId: 'w1' });
    assert.match(html, /<a href="\/workspace\/acme\/" class="wordmark wordmark-rail"/);
    assert.match(html, /data-testid="frame-open-workspace">Open your workspace<\/a>/);
    assert.ok(!html.includes('frame-sign-in'));
  });

  // LIN-4672: every error renderer ends in this one frame, so each of them, in a signed-in request, has the way out.
  test('LIN-4672: renderErrorPage, renderSourceErrorPage and renderUpstreamAwareErrorPage each show Sign out in a signed-in request', async () => {
    const workspace = { id: 'w1', urlKey: 'acme', name: 'Acme', provider: 'linear' };
    const pages = {
      renderErrorPage: () => renderErrorPage('Oops', 'It broke.'),
      renderSourceErrorPage: () => renderSourceErrorPage(Object.assign(new Error('boom'), { status: 500 }), workspace),
      renderUpstreamAwareErrorPage: () => renderUpstreamAwareErrorPage(Object.assign(new Error('rejected'), { status: 401 })),
    };
    for (const signedIn of [true, false]) {
      const app = express();
      app.use((req, res, next) => { req.session = signedIn ? { workspaces: [workspace], activeWorkspaceId: 'w1' } : undefined; next(); });
      app.use(frameViewerContext);
      for (const [name, render] of Object.entries(pages)) app.get(`/${name}`, (req, res) => res.send(render()));
      const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      try {
        for (const name of Object.keys(pages)) {
          const html = await (await fetch(`http://127.0.0.1:${server.address().port}/${name}`)).text();
          if (signedIn) assert.match(html, /action="\/logout" class="post-only-form"><button [^>]*data-testid="frame-sign-out">Sign out<\/button>/, `${name} (signed in)`);
          else assert.ok(!html.includes('frame-sign-out'), `${name} (signed out)`);
        }
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    }
  });

  test('a signed-out request\'s error page offers Sign in', async () => {
    const html = await serve(undefined);
    assert.match(html, /data-testid="frame-sign-in">Sign in<\/a>/);
    assert.match(html, /href="\/" data-testid="frame-back">← Harbour<\/a>/);
  });

  test('outside a request there is no viewer: signed out', () => {
    assert.deepEqual(currentFrameViewer(), { signedIn: false, homeHref: null, workspaceName: null });
  });
});

describe('the filter slot', () => {
  const teams = [{ id: 't1', name: 'Core', key: 'COR' }];
  test('a filtered page draws the bar\'s own selectors (same ids) in the frame\'s filter line', () => {
    const line = renderFilterLine({ currentPage: 'projects', urlKey: 'acme', teams, assignees: ['Ann'], selectedAssignee: 'all' });
    assert.match(line, /^<div class="frame-filters" data-frame-filters data-testid="frame-filters">/);
    for (const id of ['team-toggle', 'team-options', 'assignee-toggle', 'assignee-options']) assert.ok(line.includes(`id="${id}"`), id);
    const html = page({ place: 'home', filters: line });
    assert.ok(html.indexOf('data-frame-filters') > html.indexOf('<h1>'), 'below the heading, inside <main>');
    assert.ok(html.indexOf('data-frame-filters') < html.indexOf('<p>body</p>'));
  });

  test('swim gets the team selector only; a page with no filter gets nothing', () => {
    const swim = renderFilterLine({ currentPage: 'swim', urlKey: 'acme', teams, assignees: ['Ann'] });
    assert.ok(swim.includes('team-toggle') && !swim.includes('assignee-toggle'));
    assert.equal(renderFilterLine({ currentPage: 'proxy', teams }), '');
  });
});

describe('the first pages on the frame', () => {
  test('Connect an agent keeps its body, sheets and scripts, in the frame', () => {
    const html = renderProxyPage({ urlKey: 'acme', workspaces: WS, featureFlags: OWNER });
    assert.match(html, /<title>Connect an agent · Acme<\/title>/);
    assert.ok(html.includes('id="proxy-generate-btn"'), 'the Agent Prompt stays');
    assert.ok(!html.includes('id="proxy-create-token-form"'), 'LIN-4699: a key is made by hand only in Settings › Agent access');
    for (const sheet of ['/style.css', '/common-actions.css', '/proxy.css', '/frame.css']) assert.ok(html.includes(`href="${sheet}"`), sheet);
    assert.ok(html.indexOf('href="/style.css"') < html.indexOf('href="/proxy.css"') && html.indexOf('href="/proxy.css"') < html.indexOf('href="/frame.css"'));
    assert.match(html, /<script src="\/common.js"><\/script>[\s\S]*<script type="module" src="\/app.js"><\/script>[\s\S]*<script src="\/proxy.js"><\/script>[\s\S]*<script type="module" src="\/frame.js"><\/script>/);
    assert.equal(all(html, /src="\/common.js"/g).length, 1);
  });

  test('Search names what it found and is in the frame', () => {
    const html = renderSearchPage({ q: 'Finished', urlKey: 'acme', workspaces: WS, featureFlags: OWNER, result: { matches: [], open: 0, done: 0, remaining: 0 } });
    assert.match(html, /<title>Search · Acme<\/title>/);
    assert.match(html, /<h1>Search<\/h1>/);
    assert.match(html, /Nothing matches “Finished”/);
    assert.match(html, /name="q"[^>]*value="Finished"/, 'the rail field echoes the search');
  });
});
