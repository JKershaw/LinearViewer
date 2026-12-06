// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4650 — Search filters the page you're on. On Home, typing in the rail's search field narrows the rows already drawn
 * (Running, "In the last day", Up next), in place: no navigation, no reload, no change of URL. Clearing it brings every row
 * back; Enter (and the line's link) still reaches the full search page for the same words. A phone gets the same through
 * the band's field. The filter is public/home-filter.js.
 *
 * Witnesses (each fails before the change, when no filter exists):
 *  1. live change does not undo it: a placement swap (`window.refreshWaitingOnYou()` after a question appears) and an opened
 *     "show N more" fold bring rows in, and only matching ones show, with the line's count right;
 *  2. it hides nothing that matters: with a query that matches no desk row, a Waiting card, an opened task and the Jira read
 *     notice stay, and the line still offers the full search;
 *  3. the entry paths: Enter goes to `/search?q=`, the link's `q` is encoded, clearing restores every row, and at 390px the
 *     band's field filters and agrees with the rail's, with nothing overflowing.
 */
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { askingRun, seedQuestion } from '../fixtures/question-records.js';
import { seedJiraWorkspace, defaultJiraSeed } from '../fixtures/jira-harness.js';
import { SELECTORS } from '../helpers.js';

const OLD = '2020-01-01T00:00:00Z';
const RAIL = SELECTORS.nav.railSearch;
const LINE = '[data-testid="home-filter-line"]';
const LINK = '[data-testid="home-filter-search-link"]';
const RUNNING = '[data-testid="running-section"]';
const UP_NEXT = '[data-testid="home-up-next-section"]';
const WAITING = '[data-testid="waiting-on-you"]';
const FOLD = '[data-testid="home-fold-recent"]';
const DONE_COUNT = 14;

let URL_KEY;

test.setTimeout(180000);

test.beforeEach(async ({ page, localWorkerUrlKey }) => {
  URL_KEY = localWorkerUrlKey;
  await page.goto('/test/clear-local-store');
  await page.request.get(`/test/clear-dispatch-queue?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-dispatch-history?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-ticket-records?urlKey=${URL_KEY}`);
});

/**
 * Two started tasks (Running), two Todo tasks (Up next) and DONE_COUNT tasks done in the last day ("In the last day", ten
 * drawn and the rest behind "show N more"). Kiwi is in Alpha, one Todo and the odd done tasks; the rest say plum.
 */
async function seedDesk(page) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const now = new Date().toISOString();
  const issues = [
    { id: id('a'), identifier: 'LOCAL-A', title: 'Alpha kiwi, started', projectId: id('proj-0'), sortOrder: 0, createdAt: OLD, state: { name: 'In Progress', type: 'started' } },
    { id: id('b'), identifier: 'LOCAL-B', title: 'Bravo plum, started', projectId: id('proj-1'), sortOrder: 1, createdAt: OLD, state: { name: 'In Progress', type: 'started' } },
    { id: id('s'), identifier: 'LOCAL-S', title: 'Solo kiwi, Todo', projectId: id('proj-0'), sortOrder: 2, createdAt: OLD, state: { name: 'Todo', type: 'unstarted' } },
    { id: id('t'), identifier: 'LOCAL-T', title: 'Tango plum, Todo', projectId: id('proj-1'), sortOrder: 3, createdAt: OLD, state: { name: 'Todo', type: 'unstarted' } },
  ];
  for (let i = 1; i <= DONE_COUNT; i++) {
    issues.push({
      id: id(`d${i}`), identifier: `LOCAL-D${i}`, title: `Done ${i % 2 ? 'kiwi' : 'plum'} ${i}`, projectId: id('proj-1'), sortOrder: 10 + i,
      createdAt: OLD, updatedAt: now, completedAt: new Date(Date.now() - i * 60_000).toISOString(), state: { name: 'Done', type: 'completed' },
    });
  }
  const resp = await page.request.post('/test/set-local-session', {
    data: {
      urlKey: URL_KEY,
      runnerKey: true,
      projects: [
        { id: id('proj-0'), name: 'Project 0', content: 'Seeded', sortOrder: 0 },
        { id: id('proj-1'), name: 'Project 1', content: 'Seeded', sortOrder: 1 },
      ],
      issues,
    },
  });
  expect(resp.ok()).toBeTruthy();
}

/** The identifiers of the top-level desk rows a reader can see (Running, the recent rows and Up next). */
const visibleRows = (page) => page.locator(`${RUNNING} .tree > .node > .line, ${UP_NEXT} .tree > .node > .line`)
  .evaluateAll(lines => lines.filter(l => l.offsetParent !== null).map(l => l.dataset.identifier));
const drawnRows = (page) => page.locator(`${RUNNING} .tree > .node, ${UP_NEXT} .tree > .node`).count();

async function questionOn(page, identifier) {
  const token = (await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`)).json()).token;
  const runId = await askingRun(page, URL_KEY, identifier, { token });
  return seedQuestion(page, URL_KEY, { ticket: identifier, runId, asks: `Which for ${identifier}?`, options: ['Ship it now', 'Wait'], recommended: 'Wait' });
}

test('typing narrows the rows in place, a swap and a fold keep the filter, and clearing brings every row back', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await seedDesk(page);
  await page.goto(`/workspace/${URL_KEY}/`);
  const url = page.url();
  const all = await visibleRows(page);
  expect(all).toEqual(expect.arrayContaining(['LOCAL-A', 'LOCAL-B', 'LOCAL-S', 'LOCAL-T']));
  await expect(page.locator(LINE)).toBeHidden();

  // A document navigation would reset this marker: it must survive typing.
  await page.evaluate(() => { window.__noReload = true; });
  await page.locator(RAIL).pressSequentially('KIWI');
  await expect.poll(() => visibleRows(page)).toEqual(['LOCAL-A', 'LOCAL-D1', 'LOCAL-D3', 'LOCAL-D5', 'LOCAL-D7', 'LOCAL-D9', 'LOCAL-S']);
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => window.__noReload)).toBe(true);
  await expect(page.locator(LINE)).toHaveText(`Showing 7 of ${await drawnRows(page)} rows for “KIWI”. Search the whole workspace for “KIWI” ›`);
  await expect(page.locator(LINK)).toHaveAttribute('href', `/workspace/${URL_KEY}/search?q=KIWI`);

  // 1a. A fold adds rows: only the matching ones show.
  await page.locator(FOLD).click();
  await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-D14"]`)).toHaveCount(1);
  await expect.poll(() => visibleRows(page)).toEqual(['LOCAL-A', 'LOCAL-D1', 'LOCAL-D3', 'LOCAL-D5', 'LOCAL-D7', 'LOCAL-D9', 'LOCAL-D11', 'LOCAL-D13', 'LOCAL-S']);
  await expect(page.locator(LINE)).toContainText(`Showing 9 of ${4 + DONE_COUNT} rows`);

  // 1b. A placement swap: a question on LOCAL-A moves it to Waiting, and the swapped sections are filtered too.
  await page.reload();
  await page.locator(RAIL).fill('kiwi');
  await expect.poll(() => visibleRows(page)).toEqual(['LOCAL-A', 'LOCAL-D1', 'LOCAL-D3', 'LOCAL-D5', 'LOCAL-D7', 'LOCAL-D9', 'LOCAL-S']);
  await questionOn(page, 'LOCAL-A');
  await page.evaluate(() => window.refreshWaitingOnYou());
  await expect(page.locator(`${WAITING} .waiting-question`)).toHaveCount(1);
  await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-A"]`)).toHaveCount(0);
  await expect.poll(() => visibleRows(page)).toEqual(['LOCAL-D1', 'LOCAL-D3', 'LOCAL-D5', 'LOCAL-D7', 'LOCAL-D9', 'LOCAL-S']);
  await expect(page.locator(LINE)).toContainText(`Showing 6 of ${await drawnRows(page)} rows`);

  // Clearing the field brings every row back, and the line goes.
  await page.locator(RAIL).fill('');
  await expect.poll(async () => (await visibleRows(page)).length).toBe(await drawnRows(page));
  await expect(page.locator(LINE)).toBeHidden();
  await expect(page.locator('[data-filtered-out]')).toHaveCount(0);
});

test('a query that matches nothing on the desk keeps Waiting and an opened task, and still offers the full search', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await seedDesk(page);
  await questionOn(page, 'LOCAL-B');
  await page.goto(`/workspace/${URL_KEY}/`);
  await expect(page.locator(`${WAITING} .waiting-question`)).toHaveCount(1);
  await page.locator(`${UP_NEXT} .line[data-identifier="LOCAL-T"]`).click();
  await expect(page.locator(`${UP_NEXT} .details:not(.hidden)`)).toHaveCount(1);

  await page.locator(RAIL).fill('nothing & “like” this');
  // The opened task stays; everything else on the desk goes; Waiting is untouched.
  await expect.poll(() => visibleRows(page)).toEqual(['LOCAL-T']);
  await expect(page.locator(RUNNING)).toBeHidden();
  await expect(page.locator(`${WAITING} .waiting-question`)).toBeVisible();
  await expect(page.locator(LINE)).toContainText('Showing 1 of');
  await expect(page.locator(LINK)).toHaveAttribute('href', `/workspace/${URL_KEY}/search?q=nothing%20%26%20%E2%80%9Clike%E2%80%9D%20this`);

  // Closing the opened task re-applies the filter at once, with no keystroke: it goes, and the line says nothing matches.
  await page.locator(`${UP_NEXT} .line[data-identifier="LOCAL-T"]`).click();
  await expect.poll(() => visibleRows(page)).toEqual([]);
  await expect(page.locator(LINE)).toContainText('No row on Home matches');

  // Typing again leaves it so, and the line says nothing on Home matches.
  await page.locator(RAIL).fill('nothing like this');
  await expect.poll(() => visibleRows(page)).toEqual([]);
  await expect(page.locator(UP_NEXT)).toBeHidden();
  await expect(page.locator(LINE)).toHaveText('No row on Home matches “nothing like this”. Search the whole workspace for “nothing like this” ›');
  await expect(page.locator(`${WAITING} .waiting-question`)).toBeVisible();
});

test('Enter still goes to the search page, and the line\'s link goes there for the same words', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await seedDesk(page);
  await page.goto(`/workspace/${URL_KEY}/`);
  await page.locator(RAIL).fill('plum');
  await page.locator(LINK).click();
  await expect(page).toHaveURL(new RegExp(`/workspace/${URL_KEY}/search\\?q=plum$`));
  await expect(page.locator(SELECTORS.search.input)).toHaveValue('plum');

  await page.goto(`/workspace/${URL_KEY}/`);
  await page.locator(RAIL).fill('kiwi');
  await page.locator(RAIL).press('Enter');
  await expect(page).toHaveURL(new RegExp(`/workspace/${URL_KEY}/search\\?q=kiwi$`));
});

test('on a phone, the band\'s Search opens a field that filters in place and agrees with the rail\'s', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedDesk(page);
  await page.goto(`/workspace/${URL_KEY}/`);
  const url = page.url();
  await page.locator(SELECTORS.nav.bandSearch).click();
  const field = page.locator('[data-testid="frame-band-search-input"]');
  await expect(field).toBeVisible();
  await expect(field).toBeFocused();
  expect(page.url()).toBe(url);

  await field.pressSequentially('kiwi');
  await expect.poll(() => visibleRows(page)).toEqual(['LOCAL-A', 'LOCAL-D1', 'LOCAL-D3', 'LOCAL-D5', 'LOCAL-D7', 'LOCAL-D9', 'LOCAL-S']);
  await expect(page.locator(RAIL)).toHaveValue('kiwi');
  await expect(page.locator(LINE)).toBeVisible();

  // Nothing in the band or the line overflows at 390px (scrollWidth against clientWidth, docs/areas/front-end-browser.md).
  const overflowing = await page.evaluate(() => [...document.querySelectorAll('[data-testid="frame-band"], [data-testid="frame-band"] *, [data-testid="home-filter-line"], [data-testid="home-filter-line"] *')]
    .filter(el => el.offsetParent !== null && el.scrollWidth > el.clientWidth + 1)
    .map(el => el.dataset.testid || el.className));
  expect(overflowing).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await field.fill('');
  await expect.poll(async () => (await visibleRows(page)).length).toBe(await drawnRows(page));
  await expect(page.locator(RAIL)).toHaveValue('');
});

test('on a Jira Home whose read was cut, filtering keeps the read notice in view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const project = defaultJiraSeed.projects[0];
  const filler = [];
  for (let i = 1; i <= 2001; i++) {
    filler.push({
      id: String(910000 + i), key: `${project.key}-${3000 + i}`,
      fields: {
        summary: `Running task ${i}`, description: null,
        status: { id: '102', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        project, created: '2026-05-01T00:00:00.000Z', updated: new Date(Date.parse('2026-06-01T00:00:00.000Z') + i * 60_000).toISOString(),
        duedate: null, resolutiondate: null, labels: [], assignee: null, parent: null,
      },
    });
  }
  const { urlKey } = await seedJiraWorkspace(page, { ...defaultJiraSeed, issues: [...defaultJiraSeed.issues, ...filler] }, { own: true });
  await page.goto(`/workspace/${urlKey}/`);
  await expect(page.getByTestId('read-notice')).toBeVisible();
  await page.locator(RAIL).fill('no task is called this');
  await expect(page.locator(LINE)).toContainText('No row on Home matches “no task is called this”.');
  await expect(page.getByTestId('read-notice')).toBeVisible();
  await expect(page.locator(LINK)).toHaveAttribute('href', `/workspace/${urlKey}/search?q=no%20task%20is%20called%20this`);
});
