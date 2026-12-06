// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { seedShapedWorkspace, localSeedId } from '../fixtures/local-harness.js';
import { SELECTORS } from '../helpers.js';
import { placeFor, litPlaceFor, railFor } from '../../lib/places.js';
import { FEATURE_DEFAULTS, FEATURES, EXPERIMENTAL_VIEWS } from '../../lib/feature-defaults.js';
import { AREAS } from '../../lib/settings-areas.js';

/**
 * LIN-4562 (LIN-4342 piece 1): the walk. The rules every page in the frame keeps (docs/reviews/navigation-2026-11-07/
 * README.md, "What every page should do"), checked in a browser on every page already on the frame, for the owner with
 * a runner and a new user without one (LIN-4735: the same rail for both, Set up included), at 1280 and 390:
 *   one h1, and the tab title starts with it; the h1's left edge and size are the same on every page; exactly one rail
 *   item is marked, and it is the one lib/places.js says; the footer's text is identical everywhere; no sideways scroll
 *   at 390; the rail's items are what the registry admits for this person; the first Tab stop is the skip link and it
 *   lands in <main>; every rail item is reachable by keyboard with a visible outline; the drawer opens, Escape closes it
 *   and returns focus to ☰; nothing in the rail or band is smaller than on desktop; <main> starts directly under the band
 *   (at the top on desktop), however short the page (LIN-4631).
 *
 * The page list is generated from the registry (lib/places.js) and limited to the pages already on the frame. Later
 * pieces only widen FRAMED; piece 6 (LIN-4567) adds PUBLIC_PATHS, walked signed out and signed in (the last describe). The workspace is the shaped seed (tests/fixtures/
 * local-harness.js shapedLocalSeed) at 300 tasks: the walk checks the frame, which does not depend on the count, and a
 * 3,000-task render beside the timing-sensitive specs flakes them (tests/perf/lin-4024-home-shape.spec.js says why).
 * The 3,000-task search budget is tests/perf/lin-4562-search-shape.spec.js.
 */

/**
 * The pages on the frame, by place key. `path` replaces the registry path (a drilled-in page's route has a parameter);
 * `query` is appended; `name` is the page's name when it is not the registry label (a task page's name is its title).
 * LIN-4563 (piece 2) adds Home, Backlog and the task family: a task, its edit page, a new task, and a task not found.
 * LIN-4564 (piece 3) adds Watch and Views: Runs, a run page (`seeded: 'run'`, the anchor the walk dispatches) and a run
 * not found, Live, Swipe, Swim, Roadmap and every flagged view. A page behind a flag (`flag`) is walked only for a viewer
 * who has it on: with it off its route leads to Settings and the rail does not list it (the items check says so).
 * LIN-4565 (piece 4) adds Tools: Dispatch, KPIs, Escalation and Effort (drilled in under KPIs), Prompts, Custom prompts
 * (under Prompts) and Operator audit (under Settings). Every viewer walks them: their pages answer by URL for anyone in
 * the workspace, and for a new user, whose rail draws no Tools group, each lights Settings (lib/places.js reachedFrom).
 * LIN-4566 (piece 5) adds Settings, its index and every area, and the Claude Code runner page (under Settings).
 * LIN-4568 (piece 7) adds the Project backlog (drilled in under Backlog), the old bar's last page: with it the walk covers
 * every place and drilled-in page in lib/places.js (the places census holds the registry to the app's routes).
 */
const FRAMED = [
  { key: 'connect' },
  { key: 'search', query: '?q=Finished+item+42' },
  { key: 'home' },
  { key: 'backlog' },
  { key: 'task', path: '/task/SHAPE-261', name: 'Open task 261' },
  { key: 'task-edit', path: '/task/SHAPE-261/edit', name: 'Edit SHAPE-261' },
  { key: 'task-new' },
  { key: 'task', path: '/task/NOPE-404', name: 'Task not found', notFound: true },
  { key: 'runs' },
  { key: 'run', seeded: 'run', name: 'Walk run' },
  { key: 'run', path: '/observation/run/nope-404', name: 'Run not found', notFound: true },
  { key: 'live', flag: FEATURES.LIVE_CONSOLE },
  { key: 'swipe' },
  { key: 'swim' },
  { key: 'roadmap', flag: FEATURES.ROADMAP },
  ...EXPERIMENTAL_VIEWS.map(({ flag, path }) => ({ key: path, flag })),
  { key: 'dispatch' },
  { key: 'kpis' },
  { key: 'escalation' },
  { key: 'effort' },
  { key: 'prompts' },
  { key: 'custom-prompts' },
  { key: 'audit' },
  // LIN-4566 (piece 5): Settings, the index and every area (one place: its h1 is "Settings" on each, lib/settings-areas.js
  // the list), and the Claude Code runner page, drilled in under Settings.
  { key: 'settings' },
  ...AREAS.map(area => ({ key: 'settings', path: `/settings/${area.id}` })),
  { key: 'runner' },
  // LIN-4568 (piece 7): the Project backlog, drilled in under Backlog.
  { key: 'project' },
  // LIN-4708: Notes, in the desk after Backlog. Owner only (`runControls`): anyone else gets a 403 and no page, so only a viewer
  // with run controls walks it.
  { key: 'notes', owner: true },
];

/** Every flag a place in the rail waits on, on. */
const EVERY_VIEW_FLAG = Object.fromEntries([FEATURES.ROADMAP, ...EXPERIMENTAL_VIEWS.map(v => v.flag)].map(flag => [flag, true]));

const VIEWERS = [
  // The seeded session account is the workspace owner; a runner key gives it run controls (lib/run-controls.js).
  // LIN-4735: the rail reads `owner` alone, so the owner with a runner and the new user without one see the same rail;
  // Live is on by default for the owner, key or not.
  { name: 'owner', runnerKey: true, flags: { ...FEATURE_DEFAULTS, owner: true, runControls: true, liveConsole: true } },
  { name: 'new user', runnerKey: false, flags: { ...FEATURE_DEFAULTS, owner: true, runControls: false, runSetup: true, liveConsole: true } },
  // LIN-4564: flags on. Each flagged view adds its place in its own slot (lib/places.js), and its page keeps the rules.
  { name: 'owner, every view flag on', runnerKey: true, features: EVERY_VIEW_FLAG, flags: { ...FEATURE_DEFAULTS, ...EVERY_VIEW_FLAG, owner: true, runControls: true, liveConsole: true } },
];

const WIDTHS = [1280, 390];

const urlOf = (urlKey, { key, path, query = '' }, seeded = {}) => `/workspace/${urlKey}${path || seeded[key] || placeFor(key).path}${query}`;

/** The pages this viewer walks: a page behind a flag only when the viewer has it on; an owner-only page (LIN-4708) only for the owner. */
const framedFor = (viewer) => FRAMED.filter(entry => (!entry.flag || viewer.flags[entry.flag] === true) && (!entry.owner || viewer.flags.owner === true));

/** A run to walk: an autopilot anchor dispatched in this workspace (its page is /observation/run/<id>). */
async function seedWalkRun(page, urlKey) {
  const resp = await page.request.post(`/workspace/${urlKey}/api/dispatch`, {
    data: { prompt: 'orchestrate', promptName: 'autopilot', kind: 'autopilot', issueIdentifier: 'SHAPE-261', issueTitle: 'Walk run', target: 'cli' },
  });
  const body = await resp.json().catch(() => ({}));
  // The dispatch route refuses a second autopilot for the same task within minutes (DUPLICATE_DISPATCH) and names the
  // first; each test re-seeds, so the walk runs the anchor it already has.
  const id = resp.status() === 201 ? body.item?.id : (resp.status() === 409 && body.code === 'DUPLICATE_DISPATCH' ? body.id : null);
  if (!id) throw new Error(`seedWalkRun: ${resp.status()} ${JSON.stringify(body)}`);
  return `/observation/run/${encodeURIComponent(id)}`;
}

/** Reads what the rules need off the page in one pass. */
async function readFrame(page) {
  return page.evaluate(() => {
    const h1s = [...document.querySelectorAll('h1')];
    const h1 = h1s[0];
    const rect = h1 ? h1.getBoundingClientRect() : null;
    const marked = [...document.querySelectorAll('[data-testid="frame-rail"] .frame-rail__item[aria-current]')];
    const main = document.querySelector('[data-testid="frame-main"]');
    const band = document.querySelector('[data-testid="frame-band"]');
    return {
      // Page coordinates, so a page that scrolled a field into view on load reads the same: the band is the first thing on
      // the page (0 tall where it is not drawn), and <main> starts where it ends.
      mainTop: main ? Math.round(main.getBoundingClientRect().top + window.scrollY) : null,
      bandHeight: band ? Math.round(band.getBoundingClientRect().height) : null,
      h1Count: h1s.length,
      h1Text: h1 ? h1.textContent.trim() : null,
      h1Left: rect ? Math.round(rect.left) : null,
      h1Size: h1 ? getComputedStyle(h1).fontSize : null,
      title: document.title,
      marked: marked.map(el => el.dataset.place),
      items: [...document.querySelectorAll('[data-testid="frame-rail"] .frame-rail__item')].map(el => el.dataset.place),
      footer: document.querySelector('[data-testid="frame-footer"]')?.textContent.replace(/\s+/g, ' ').trim(),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
}

/** The data-place (or test id) of the focused element, and whether its outline shows. */
async function focused(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const style = el ? getComputedStyle(el) : null;
    return {
      id: el?.id || null,
      testid: el?.getAttribute('data-testid') || null,
      place: el?.dataset?.place || null,
      outline: style ? style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 : false,
    };
  });
}

/** Tab until every rail item has been focused once (or give up), checking each shows a focus outline. */
async function tabThroughRail(page, expected) {
  const seen = new Map();
  for (let i = 0; i < 80 && seen.size < expected.length; i += 1) {
    await page.keyboard.press('Tab');
    const f = await focused(page);
    if (f.place && f.testid?.startsWith('rail-place-')) seen.set(f.place, f.outline);
  }
  return seen;
}

for (const viewer of VIEWERS) {
  test.describe(`the frame rules, ${viewer.name}`, () => {
    let urlKey;
    let seeded;
    const expectedItems = railFor(viewer.flags).flatMap(g => g.places.map(p => p.key));

    test.beforeEach(async ({ page, localWorkerUrlKey }) => {
      ({ urlKey } = await seedShapedWorkspace(page, { urlKey: localWorkerUrlKey, tasks: 300, projects: 30, questions: 3, runnerKey: viewer.runnerKey, features: viewer.features }));
      seeded = { run: await seedWalkRun(page, urlKey) };
    });

    for (const width of WIDTHS) {
      test(`at ${width}px: every framed page keeps the rules`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const footers = new Set();
        const edges = new Set();
        const sizes = new Set();
        for (const entry of framedFor(viewer)) {
          const response = await page.goto(urlOf(urlKey, entry, seeded));
          expect(response.status(), `${entry.key}: the page renders`).toBe(entry.notFound ? 404 : 200);
          await page.waitForLoadState('networkidle');
          const f = await readFrame(page);
          const name = entry.name || placeFor(entry.key).label;

          expect(f.h1Count, `${entry.key}: one h1`).toBe(1);
          expect(f.h1Text).toBe(name);
          expect(f.title.startsWith(f.h1Text), `${entry.key}: the tab "${f.title}" starts with the h1`).toBe(true);
          expect(f.marked, `${entry.key}: one marked item`).toEqual([litPlaceFor(entry.key, { flags: viewer.flags }).key]);
          expect(f.items, `${entry.key}: the rail is what lib/places.js admits for ${viewer.name}`).toEqual(expectedItems);
          expect(f.scrollWidth, `${entry.key}: no sideways scroll`).toBeLessThanOrEqual(f.innerWidth);
          // LIN-4631: the page starts directly under the band, however short it is. On a phone, a short page's spare height
          // went half to the band's row, and the page sat in the middle of the screen (~250px down at 390x900).
          expect(Math.abs(f.mainTop - f.bandHeight), `${entry.key}: <main> starts at ${f.mainTop}px, under the ${f.bandHeight}px band`).toBeLessThanOrEqual(1);
          footers.add(f.footer);
          edges.add(f.h1Left);
          sizes.add(f.h1Size);

          // A page whose job is typing (task edit, new task: LIN-1565's autofocus; Task chat, whose script focuses its field on
          // load) opens with the keyboard already in a field in <main>, past the rail, which is what the skip link is for;
          // the walk checks that instead.
          const autofocused = await page.evaluate(() => {
            const el = document.activeElement;
            const field = !!el && (el.hasAttribute('autofocus') || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
            return field && el !== document.getElementById('main') && !!document.getElementById('main')?.contains(el);
          });
          if (autofocused) continue;
          // The first Tab stop is the skip link, and it lands in <main>.
          await page.keyboard.press('Tab');
          expect((await focused(page)).testid, `${entry.key}: the first Tab stop is the skip link`).toBe('frame-skip');
          await expect(page.locator(SELECTORS.nav.skip)).toBeVisible();
          await page.keyboard.press('Enter');
          await expect.poll(async () => (await focused(page)).id).toBe('main');
        }
        expect(footers.size, 'the footer is the same on every page').toBe(1);
        expect(edges.size, `one left edge: ${[...edges]}`).toBe(1);
        expect(sizes.size, `one heading size: ${[...sizes]}`).toBe(1);
      });
    }

    test('at 1280px: every rail item is reachable by keyboard with a visible outline, and the band is not drawn', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(urlOf(urlKey, FRAMED[0]));
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.nav.band)).toBeHidden();
      await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();
      const seen = await tabThroughRail(page, expectedItems);
      expect([...seen.keys()].sort()).toEqual([...expectedItems].sort());
      for (const [place, outline] of seen) expect(outline, `${place} shows its focus`).toBe(true);
    });

    test('at 390px: the rail is a drawer; it takes focus, Escape returns it to ☰; nothing is smaller than on desktop', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(urlOf(urlKey, FRAMED[0]));
      const desktopSize = await page.locator(SELECTORS.nav.railItems).first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(urlOf(urlKey, FRAMED[0]));
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.nav.band)).toBeVisible();
      await expect(page.locator(SELECTORS.nav.bandName)).toHaveText(placeFor(FRAMED[0].key).label);
      await expect(page.locator(SELECTORS.nav.rail)).toBeHidden();

      // Skip link, then ☰: open it from the keyboard.
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      expect((await focused(page)).testid).toBe('frame-band-menu');
      await page.keyboard.press('Enter');
      await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();
      await expect(page.locator(SELECTORS.nav.bandMenu)).toHaveAttribute('aria-expanded', 'true');
      expect(await page.evaluate(() => document.getElementById('frame-rail').contains(document.activeElement)), 'focus moved into the drawer').toBe(true);

      const phoneSizes = await page.locator(`${SELECTORS.nav.railItems}, ${SELECTORS.nav.bandName}`).evaluateAll(els => els.map(el => parseFloat(getComputedStyle(el).fontSize)));
      for (const size of phoneSizes) expect(size, 'not smaller than on desktop').toBeGreaterThanOrEqual(desktopSize);

      const seen = await tabThroughRail(page, expectedItems);
      expect([...seen.keys()].sort()).toEqual([...expectedItems].sort());
      for (const [place, outline] of seen) expect(outline, `${place} shows its focus`).toBe(true);

      await page.keyboard.press('Escape');
      await expect(page.locator(SELECTORS.nav.rail)).toBeHidden();
      await expect(page.locator(SELECTORS.nav.bandMenu)).toHaveAttribute('aria-expanded', 'false');
      expect((await focused(page)).testid).toBe('frame-band-menu');

      // The scrim closes it too.
      await page.locator(SELECTORS.nav.bandMenu).click();
      await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();
      await page.locator(SELECTORS.nav.scrim).click({ position: { x: 370, y: 400 } });
      await expect(page.locator(SELECTORS.nav.rail)).toBeHidden();
    });

    // LIN-4563: a task page lights the place the person came from, and its one way back goes there (default Home). From Backlog
    // the test follows a link Backlog itself renders (a project's "+ Add task"); a task link has no home on Home's rows until a row
    // opens, so Home's case follows the task page href.
    test('a page opened from Backlog lights Backlog and leads back there; opened from Home it lights Home', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      for (const from of ['backlog', 'home']) {
        await page.goto(urlOf(urlKey, { key: from }));
        let landed;
        if (from === 'backlog') {
          // A real link the Backlog page draws: the first project's Add task link, to the new-task page.
          await page.locator('a[href*="/task/new?projectId="]').first().click();
          landed = new RegExp(`/workspace/${urlKey}/task/new\\?projectId=`);
        } else {
          await page.evaluate((href) => {
            const a = document.createElement('a');
            a.href = href;
            a.dataset.testid = 'walk-task-link';
            document.querySelector('#main').append(a);
          }, `/workspace/${urlKey}/task/SHAPE-261`);
          await page.locator('[data-testid="walk-task-link"]').evaluate(a => a.click());
          landed = new RegExp(`/workspace/${urlKey}/task/SHAPE-261$`);
        }
        await expect(page).toHaveURL(landed);
        await expect(page.locator(SELECTORS.nav.railMarked)).toHaveAttribute('data-place', from);
        await expect(page.locator(SELECTORS.nav.back)).toHaveText(from === 'backlog' ? '\u2190 Backlog' : '\u2190 Home');
        await page.locator(SELECTORS.nav.back).click();
        await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}${placeFor(from).path}$`));
      }
    });

    test('search finds a done task and a task in another project, and each links to its task page', async ({ page }) => {
      await page.goto(`/workspace/${urlKey}/`);
      await page.setViewportSize({ width: 1280, height: 900 });
      // From any page: the rail's search field.
      await page.goto(urlOf(urlKey, FRAMED[0]));
      await page.locator(SELECTORS.nav.railSearch).fill('Finished item 42');
      await page.locator(SELECTORS.nav.railSearch).press('Enter');
      await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/search\\?q=Finished\\+item\\+42$`));
      const done = page.locator(SELECTORS.search.resultFor('SHAPE-42'));
      await expect(done).toHaveAttribute('data-done', 'true');
      // The task page link, with the row's provenance (lib/task-page-href.js) when it has one.
      await expect(done.locator('[data-testid="search-result-link"]')).toHaveAttribute('href', new RegExp(`^/workspace/${urlKey}/task/SHAPE-42(\\?source=local)?$`));

      await page.goto(`/workspace/${urlKey}/search?q=${encodeURIComponent('Open task 261')}`);
      await expect(page.locator(SELECTORS.search.result)).toHaveCount(1);
      await expect(page.locator(SELECTORS.search.resultFor('SHAPE-261'))).toContainText('Project 21');
    });

    test('what is waiting: shown to the owner on Home\'s item and in the band, leading to the questions on Home', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(urlOf(urlKey, FRAMED[0]));
      if (!viewer.flags.owner) {
        await expect(page.locator(SELECTORS.nav.railQuestions)).toHaveCount(0);
        await expect(page.locator(SELECTORS.nav.bandQuestions)).toHaveCount(0);
        return;
      }
      const rail = page.locator(SELECTORS.nav.railQuestions);
      await expect(rail).toHaveText('3 questions');
      await expect(rail).toHaveAttribute('href', `/workspace/${urlKey}/#waiting-on-you`);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator(SELECTORS.nav.bandQuestions)).toHaveText('3 questions');
      await page.locator(SELECTORS.nav.bandQuestions).click();
      await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/#waiting-on-you$`));
      await expect(page.locator('#waiting-on-you')).toBeVisible();
    });

    // LIN-4735 Done when (2): on desktop and on phone, the owner (a fresh workspace's too) finds where to set things up,
    // in the one rail: on a phone that rail is the ☰ drawer.
    test('the Set up group: in the rail at 1280, in the ☰ drawer at 390, and Taking work leads to Settings › Taking work', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(urlOf(urlKey, FRAMED[0]));
      await expect(page.locator(SELECTORS.nav.railSetupLink('taking-work'))).toBeVisible();
      await expect(page.locator(SELECTORS.nav.railSetupLink('agent-access'))).toBeVisible();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(urlOf(urlKey, FRAMED[0]));
      await expect(page.locator(SELECTORS.nav.railSetupLink('taking-work'))).toBeHidden();
      await page.locator(SELECTORS.nav.bandMenu).click();
      await expect(page.locator(SELECTORS.nav.railSetupLink('taking-work'))).toBeVisible();
      await expect(page.locator(SELECTORS.nav.railSetupLink('agent-access'))).toBeVisible();
      await page.locator(SELECTORS.nav.railSetupLink('taking-work')).click();
      await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/settings/taking-work$`));
      await expect(page.locator('[data-testid="settings-dispatcher-new"]')).toBeVisible();
    });
  });
}

/**
 * LIN-4567 (LIN-4342 piece 6): the public and signed-out pages, in the public frame (no rail). Each is walked signed out
 * and signed in, at 1280 and 390: one h1, its name; the tab title `<Page> · Harbour`; the h1's left edge and size the same
 * on every public page; the footer's text identical to the signed-in pages'; no sideways scroll at 390; the first Tab stop
 * is the skip link and it lands in <main>; and the band: signed out, the wordmark and the way back lead to `/` and Sign in
 * is offered; signed in, they lead to the viewer's Home and "Open your workspace" does. A page with a way back of its own
 * (a Library search or document, back to the Library) names it in `back`.
 *
 * `name` null: the page's name is its content's (a Library document is named by its own heading), so the walk checks the
 * h1 is there and names the tab. `signedOutOnly`: signed in, the route sends the person to their workspace instead (the
 * previews, LIN-4564) or answers for the session (email sign-in says "You're signed in"). The landing (`/`) is the named
 * exception and is not walked with them: its hero's wordmark is its h1 and it draws no band (LIN-1508). LIN-4568 gave it the
 * footer every page shares, so the signed-out describe checks that footer, and the rest of what still applies, on `/`. The guest task page needs
 * a share link minted for a task its owner can read, so it has its own test below (seeded the way
 * tests/e2e/task-share.spec.js seeds it); a malformed token's 404 is walked here, the shared error page.
 */
const PUBLIC_PATHS = [
  { path: '/library', name: 'Library' },
  { path: '/library?q=review+loops', name: 'Library search', back: '/library' },
  { path: '/library/review-loops', name: null, back: '/library' },
  { path: '/templates', name: 'Templates' },
  { path: '/privacy', name: 'Privacy Policy' },
  { path: '/terms', name: 'Terms of Service' },
  { path: '/getting-started', name: 'Harbour: onboarding for coding agents' },
  { path: '/kpis', name: 'Harbour in numbers' },
  { path: '/styleguide', name: 'Style Guide' },
  { path: '/t/not-a-token', name: 'Not Found', status: 404 },
  { path: '/auth/github?mode=new', name: 'GitHub sign-in is not set up', status: 503 },
  { path: '/auth/email', name: 'Sign in with email', signedOutOnly: true },
  { path: '/swipe', name: 'Swipe', back: '/', signedOutOnly: true, previewSignIn: true },
  { path: '/swim', name: 'Swim', back: '/', signedOutOnly: true, previewSignIn: true },
];

/** Reads the public frame's rules off the page in one pass. */
async function readPublicFrame(page) {
  return page.evaluate(() => {
    const h1s = [...document.querySelectorAll('h1')];
    const rect = h1s[0]?.getBoundingClientRect();
    const band = document.querySelector('[data-testid="frame-public-band"]');
    return {
      h1Count: h1s.length,
      h1Text: h1s[0]?.textContent.trim() || null,
      h1Left: rect ? Math.round(rect.left) : null,
      h1Size: h1s[0] ? getComputedStyle(h1s[0]).fontSize : null,
      title: document.title,
      rail: !!document.querySelector('[data-testid="frame-rail"]'),
      band: !!band,
      bandHeight: band ? Math.round(band.getBoundingClientRect().height) : null,
      brandHref: band?.querySelector('[data-testid="rail-brand"]')?.getAttribute('href') ?? null,
      backHref: band?.querySelector('[data-testid="frame-back"]')?.getAttribute('href') ?? null,
      signIn: !!band?.querySelector('[data-testid="frame-sign-in"]'),
      previewSignIn: !!band?.querySelector('[data-testid="nav-login-linear"]'),
      openWorkspace: band?.querySelector('[data-testid="frame-open-workspace"]')?.getAttribute('href') ?? null,
      footer: document.querySelector('[data-testid="frame-footer"]')?.textContent.replace(/\s+/g, ' ').trim(),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
}

for (const signedIn of [false, true]) {
  test.describe(`the public frame rules, signed ${signedIn ? 'in' : 'out'}`, () => {
    let home = null;
    let signedInFooter;

    test.beforeEach(async ({ page, localWorkerUrlKey }) => {
      // The signed-in pages' footer, the one every public page must match: read off a framed workspace page.
      const { urlKey } = await seedShapedWorkspace(page, { urlKey: localWorkerUrlKey, tasks: 30, projects: 3, questions: 0 });
      await page.goto(`/workspace/${urlKey}/settings`);
      signedInFooter = (await page.locator(SELECTORS.nav.footer).textContent()).replace(/\s+/g, ' ').trim();
      if (signedIn) home = `/workspace/${urlKey}/`;
      else await page.context().clearCookies();
    });

    for (const width of WIDTHS) {
      test(`at ${width}px: every public page keeps the rules`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const edges = new Set();
        const sizes = new Set();
        // The band's height follows its content, not the page's: the Swipe/Swim previews show the longer "Sign in with Linear"
        // control, which wraps at 390px, so they are measured as their own group. Every band stays near one row's height: a short
        // page whose band stretched with the spare viewport (~320px) is the defect this catches (LIN-4567).
        const bandHeights = { standard: new Set(), preview: new Set() };
        for (const entry of PUBLIC_PATHS.filter(e => !(signedIn && e.signedOutOnly))) {
          const response = await page.goto(entry.path);
          expect(response.status(), `${entry.path}: the page renders`).toBe(entry.status || 200);
          await page.waitForLoadState('networkidle');
          const f = await readPublicFrame(page);

          expect(f.band && !f.rail, `${entry.path}: the public band, no rail`).toBe(true);
          expect(f.h1Count, `${entry.path}: one h1`).toBe(1);
          if (entry.name) expect(f.h1Text, `${entry.path}: the h1 is the page's name, not "Harbour"`).toBe(entry.name);
          expect(f.h1Text).not.toBe('Harbour');
          // The tab starts `<Page> · Harbour` (Swipe's preview adds the card on show after it, LIN-4564).
          expect(f.title.startsWith(`${f.h1Text} · Harbour`), `${entry.path}: the tab "${f.title}" names the page`).toBe(true);
          expect(f.footer, `${entry.path}: the footer is the signed-in pages' footer`).toBe(signedInFooter);
          expect(f.scrollWidth, `${entry.path}: no sideways scroll`).toBeLessThanOrEqual(f.innerWidth);
          edges.add(f.h1Left);
          sizes.add(f.h1Size);
          bandHeights[entry.previewSignIn ? 'preview' : 'standard'].add(f.bandHeight);
          expect(f.bandHeight, `${entry.path}: the band is not stretched by the page's spare height`).toBeLessThan(200);

          if (signedIn) {
            expect(f.brandHref, `${entry.path}: signed in, the wordmark leads to the viewer's Home`).toBe(home);
            expect(f.openWorkspace, `${entry.path}: signed in, "Open your workspace"`).toBe(home);
            expect(f.signIn).toBe(false);
            expect(f.backHref, `${entry.path}: signed in, the way back`).toBe(entry.back || home);
          } else {
            expect(f.brandHref, `${entry.path}: signed out, the wordmark leads to /`).toBe('/');
            expect(f.backHref, `${entry.path}: signed out, the way back`).toBe(entry.back || '/');
            expect(entry.previewSignIn ? f.previewSignIn : f.signIn, `${entry.path}: signed out, a way to sign in`).toBe(true);
            expect(f.openWorkspace).toBe(null);
          }

          // The first Tab stop is the skip link, and it lands in <main>.
          await page.keyboard.press('Tab');
          expect((await focused(page)).testid, `${entry.path}: the first Tab stop is the skip link`).toBe('frame-skip');
          await page.keyboard.press('Enter');
          await expect.poll(async () => (await focused(page)).id).toBe('main');
        }
        if (!signedIn) {
          // LIN-4568: the landing, the named exception (its hero, no band), draws the footer every page shares.
          await page.goto('/');
          const landing = await readPublicFrame(page);
          expect(landing.band || landing.rail, '/: the landing draws no band and no rail').toBe(false);
          expect(landing.footer, '/: the landing\'s footer is the signed-in pages\' footer').toBe(signedInFooter);
          expect(landing.scrollWidth, '/: no sideways scroll').toBeLessThanOrEqual(landing.innerWidth);
        }
        expect(edges.size, `one left edge: ${[...edges]}`).toBe(1);
        expect(sizes.size, `one heading size: ${[...sizes]}`).toBe(1);
        for (const [group, heights] of Object.entries(bandHeights)) {
          expect(heights.size, `one band height (${group}): ${[...heights]}`).toBeLessThanOrEqual(1);
        }
      });
    }
  });
}

// LIN-4567: the guest task page (LIN-3330; in the public frame since LIN-4563) keeps the same rules, read by its owner
// signed in and by a fresh signed-out context. Seeded as tests/e2e/task-share.spec.js seeds it: a fresh workspace whose
// first edge makes this session's account the owner, so the guest read has an owner credential.
test('the guest task page keeps the public frame rules, signed out and signed in', async ({ page, browser, localWorkerUrlKey }) => {
  const urlKey = localWorkerUrlKey;
  await page.goto(`/test/clear-task-shares?urlKey=${urlKey}`);
  const id = (raw) => localSeedId(urlKey, raw);
  const seeded = await page.request.post('/test/set-local-session', {
    data: {
      urlKey, append: true, runnerKey: true,
      projects: [{ id: id('walk-share-proj'), name: 'Walk project', content: 'A project', sortOrder: 1 }],
      issues: [{
        id: id('walk-share-task'), identifier: 'LOCAL-WALK1', title: 'A walked task', description: 'Seeded for the walk',
        projectId: id('walk-share-proj'), sortOrder: 1, state: { name: 'In Progress', type: 'started' },
        url: `/workspace/${urlKey}/issue/${id('walk-share-task')}`,
      }],
    },
  });
  expect(seeded.ok(), `local seed failed: ${seeded.status()}`).toBe(true);
  await page.goto(`/workspace/${urlKey}/settings`);
  const signedInFooter = (await page.locator(SELECTORS.nav.footer).textContent()).replace(/\s+/g, ' ').trim();
  const minted = await page.request.post(`/workspace/${urlKey}/api/task/LOCAL-WALK1/share`, { data: { source: 'local' } });
  expect(minted.status(), `mint failed: ${await minted.text()}`).toBe(201);
  const { path } = await minted.json();

  const guestCtx = await browser.newContext();
  try {
    for (const [who, tab, home] of [['signed in', page, `/workspace/${urlKey}/`], ['signed out', await guestCtx.newPage(), null]]) {
      for (const width of WIDTHS) {
        await tab.setViewportSize({ width, height: 900 });
        expect((await tab.goto(path)).status(), `${who}: the guest page renders`).toBe(200);
        const f = await readPublicFrame(tab);
        expect(f.band && !f.rail, `${who}: the public band, no rail`).toBe(true);
        expect(f.h1Count).toBe(1);
        expect(f.h1Text).toBe('A walked task');
        expect(f.title).toBe('A walked task · Harbour');
        expect(f.footer, `${who}: the footer is the signed-in pages' footer`).toBe(signedInFooter);
        expect(f.scrollWidth, `${who} at ${width}: no sideways scroll`).toBeLessThanOrEqual(f.innerWidth);
        expect(f.brandHref).toBe(home || '/');
        expect(f.backHref).toBe(home || '/');
        expect(home ? f.openWorkspace === home : f.signIn, `${who}: the band's action`).toBe(true);
      }
    }
  } finally {
    await guestCtx.close();
  }
});
