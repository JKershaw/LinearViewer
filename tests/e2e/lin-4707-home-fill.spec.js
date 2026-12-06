// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4707 — Home shows straight away, and the slow data fills in after.
 *
 * A plain navigation to Home answers with the shell (lib/home-shell.js: no tracker call): the frame, the halt banner, Waiting
 * on you and the slot for what is coming. The browser then reads the full page once (`?load=full`, public/app.js initHomeFill)
 * and fills Running, Up next, the filters, the count line, the notices and the Backlog link from it, with no input.
 *
 * The tracker read is held shut at the page's own fill request (page.route), so "before" and "after" are both observed. On the
 * Jira fake the shell is shown to make no Jira request at all (the fake counts them, GET /test/jira-requests).
 *
 * The parity witness renders the full page and the filled shell over the same seed and compares <main> (the header, the count
 * line, the filter line and the body) and the tab title: a region the fill misses, or one added later, shows as a difference.
 */
import { test, expect, keepHomeShell } from '../fixtures/test-base.js';
import { localSeedId, assigneeFilterLocalSeed } from '../fixtures/local-harness.js';
import { seedJiraWorkspace } from '../fixtures/jira-harness.js';
import { askingRun, seedQuestion } from '../fixtures/question-records.js';

const OLD = '2020-01-01T00:00:00Z';
const MAIN = 'main[data-home-fill]';
const FILL = '[data-testid="home-fill"]';
const WAITING = '[data-testid="waiting-on-you"]';
const RUNNING = '[data-testid="running-section"]';
const UP_NEXT = '[data-testid="home-up-next-section"]';

test.setTimeout(120000);

let URL_KEY;

test.beforeEach(async ({ page, localWorkerUrlKey }) => {
  URL_KEY = localWorkerUrlKey;
  await page.request.get('/test/clear-comment-dedupe');
  await page.goto('/test/clear-local-store');
  await page.request.get(`/test/clear-dispatch-queue?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-dispatch-history?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-ticket-records?urlKey=${URL_KEY}`);
});

/** Two started tasks and two Todo tasks; with `owner`, a live runner key, so Waiting on you is drawn. */
async function seedDesk(page, { owner = false } = {}) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const resp = await page.request.post('/test/set-local-session', {
    data: {
      urlKey: URL_KEY,
      // A member has no live runner key (so no run controls and no Waiting section); cleared, as a key outlives a seed.
      runnerKey: owner,
      projects: [
        { id: id('proj-0'), name: 'Project 0', content: 'Seeded', sortOrder: 0 },
        { id: id('proj-1'), name: 'Project 1', content: 'Seeded', sortOrder: 1 },
      ],
      issues: [
        { id: id('a'), identifier: 'LOCAL-A', title: 'Alpha, started', projectId: id('proj-0'), sortOrder: 0, createdAt: OLD, state: { name: 'In Progress', type: 'started' } },
        { id: id('b'), identifier: 'LOCAL-B', title: 'Bravo, started', projectId: id('proj-1'), sortOrder: 1, createdAt: OLD, state: { name: 'In Progress', type: 'started' } },
        { id: id('s'), identifier: 'LOCAL-S', title: 'Solo, Todo', projectId: id('proj-0'), sortOrder: 2, createdAt: OLD, state: { name: 'Todo', type: 'unstarted' } },
        { id: id('t'), identifier: 'LOCAL-T', title: 'Tango, Todo', projectId: id('proj-1'), sortOrder: 3, createdAt: OLD, state: { name: 'Todo', type: 'unstarted' } },
      ],
    },
  });
  expect(resp.ok()).toBeTruthy();
}

async function seedQuestionOn(page, identifier) {
  const token = (await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`)).json()).token;
  const runId = await askingRun(page, URL_KEY, identifier, { token });
  return seedQuestion(page, URL_KEY, { ticket: identifier, runId, asks: `Which for ${identifier}?`, options: ['Ship it', 'Wait'], recommended: 'Wait' });
}

const isFillRequest = (urlKey) => (url) => url.pathname === `/workspace/${urlKey}/` && url.searchParams.get('load') === 'full';

/** Holds the page's fill request until `release()` is called. Returns the release and the URLs the fill asked for. */
async function holdFill(page, urlKey) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const asked = [];
  await page.route(isFillRequest(urlKey), async (route) => {
    asked.push(route.request().url());
    await gate;
    await route.continue();
  });
  return { release: () => release(), asked };
}

/** <main> and the tab title, normalised: the attributes the client sets on its own, the live region, and whitespace. */
async function homeSnapshot(page) {
  return page.evaluate(() => {
    const main = document.querySelector('main').cloneNode(true);
    main.querySelectorAll('[data-testid="home-desk-live"]').forEach((el) => el.remove());
    for (const el of [main, ...main.querySelectorAll('*')]) {
      for (const attr of ['data-home-fill', 'data-bound', 'data-loaded', 'data-mounted', 'tabindex']) el.removeAttribute(attr);
    }
    return { title: document.title, html: main.outerHTML.replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim() };
  });
}

test.describe('Home shows at once and fills in by itself (LIN-4707)', () => {
  test('with the tracker read held, the frame, Waiting on you and its count are on screen; released, the rest arrives with no input', async ({ page }) => {
    keepHomeShell(page);
    await seedDesk(page, { owner: true });
    await seedQuestionOn(page, 'LOCAL-A');
    const { release, asked } = await holdFill(page, URL_KEY);

    await page.goto(`/workspace/${URL_KEY}/`);
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'pending');
    await expect(page.locator(FILL)).toBeVisible();
    await expect(page.locator('[data-testid="home-fill-pending"]')).toBeVisible();
    await expect(page.locator(`${WAITING} [data-testid="question-record-card"]`)).toHaveCount(1);
    await expect(page.locator('[data-testid="in-progress-count"]')).toContainText('1 question');
    await expect(page.locator(RUNNING)).toHaveCount(0);
    await expect(page.locator(UP_NEXT)).toHaveCount(0);
    expect(asked, 'the fill asked for the full page').toHaveLength(1);

    release();
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    await expect(page.locator(FILL)).toHaveCount(0);
    await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-B"]`)).toBeVisible();
    await expect(page.locator(`${UP_NEXT} .line[data-identifier="LOCAL-S"]`)).toBeVisible();
    // The waiting task is Waiting on you, not Running (the server's placement, carried by the fill).
    await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-A"]`)).toHaveCount(0);
    // Running sits after Waiting on you, never above the page.
    const order = await page.evaluate(() => [...document.querySelector('main').children].map((el) => el.dataset.testid).filter(Boolean));
    expect(order.indexOf('running-section')).toBeGreaterThan(order.indexOf('waiting-on-you'));
  });

  test('parity, owner: the filled shell is the full page', async ({ page }) => {
    await seedDesk(page, { owner: true });
    await seedQuestionOn(page, 'LOCAL-A');
    await page.goto(`/workspace/${URL_KEY}/?load=full`);
    const full = await homeSnapshot(page);
    await page.goto(`/workspace/${URL_KEY}/`);
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    expect(await homeSnapshot(page)).toEqual(full);
  });

  test('parity, a member (no run controls, no Waiting section) with filters: the filled shell is the full page, and the selector works', async ({ page }) => {
    const resp = await page.request.post('/test/set-local-session', { data: { urlKey: URL_KEY, runnerKey: false, ...assigneeFilterLocalSeed(URL_KEY) } });
    expect(resp.ok()).toBeTruthy();
    // LIN-4735: Waiting on you is the owner's whatever their keys, so the member is made one by ownership, not by a key.
    const own = await page.request.get(`/test/set-workspace-ownership?urlKey=${encodeURIComponent(URL_KEY)}&state=foreign`);
    expect(own.ok()).toBe(true);
    await page.goto(`/workspace/${URL_KEY}/?load=full`);
    await expect(page.locator('#assignee-toggle')).toBeVisible();
    const full = await homeSnapshot(page);
    await page.goto(`/workspace/${URL_KEY}/`);
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    await expect(page.locator(WAITING)).toHaveCount(0);
    expect(await homeSnapshot(page)).toEqual(full);

    // The filter line arrived with the fill and is bound: its panel opens and an option navigates. A named assignee, not
    // `me`: Me reads the person's stored name first (LIN-4494), which another spec on the worker can have set.
    await page.locator('#assignee-toggle').click();
    await expect(page.locator('#assignee-options')).toBeVisible();
    await page.locator('#assignee-options .nav-option[data-assignee="Other User"]').click();
    await expect(page).toHaveURL(new RegExp(`/workspace/${URL_KEY}/\\?assignee=Other(%20|\\+)User$`));
    await expect(page.locator('#assignee-toggle')).toHaveText('Other User');

    // With an assignee applied the full page's Backlog link carries it (/backlog?assignee=...); the shell always draws the
    // link without one, so the Backlog-link region of the fill is what this compares. Run the same full-vs-filled <main>
    // comparison on the filtered page, and name the link's href so a missed region shows as its own failure.
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    await expect(page.locator('[data-testid="home-backlog-link"]')).toHaveAttribute('href', /\/backlog\?assignee=Other(%20|\+)User$/);
    const filled = await homeSnapshot(page);
    await page.goto(`/workspace/${URL_KEY}/?assignee=Other%20User&load=full`);
    await expect(page.locator('[data-testid="home-backlog-link"]')).toHaveAttribute('href', /\/backlog\?assignee=Other(%20|\+)User$/);
    expect(filled).toEqual(await homeSnapshot(page));
  });

  test('after the fill, a change of the Waiting set moves a task out of Running, through a read of the full page', async ({ page }) => {
    await seedDesk(page, { owner: true });
    await page.goto(`/workspace/${URL_KEY}/`);
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-B"]`)).toBeVisible();

    const reads = [];
    page.on('request', (r) => {
      const u = new URL(r.url());
      if (r.resourceType() === 'fetch' && u.pathname === `/workspace/${URL_KEY}/`) reads.push(u.search);
    });
    await seedQuestionOn(page, 'LOCAL-B');
    await page.evaluate(() => window.refreshWaitingOnYou());
    await expect(page.locator(`${WAITING} [data-testid="question-record-card"]`)).toHaveCount(1);
    await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-B"]`)).toHaveCount(0);
    await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-A"]`)).toBeVisible();
    expect(reads, 'the placement read the full page, never the shell').toEqual(['?load=full']);
  });

  test('a fill answered by a 5xx keeps the shell, says so, and Try again fills it', async ({ page }) => {
    keepHomeShell(page);
    await seedDesk(page, { owner: true });
    await seedQuestionOn(page, 'LOCAL-A');
    let fail = true;
    await page.route(isFillRequest(URL_KEY), (route) => (fail ? route.fulfill({ status: 502, body: 'upstream down' }) : route.continue()));

    await page.goto(`/workspace/${URL_KEY}/`);
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'failed');
    await expect(page.locator('[data-testid="home-fill-failed"]')).toBeVisible();
    await expect(page.locator('[data-testid="home-fill-pending"]')).toBeHidden();
    await expect(page.locator('[data-testid="home-fill-full"]')).toHaveAttribute('href', `/workspace/${URL_KEY}/?load=full`);
    // Waiting stays usable: its card is there with its controls.
    await expect(page.locator(`${WAITING} [data-testid="question-record-card"] button`).first()).toBeEnabled();

    fail = false;
    await page.locator('[data-testid="home-fill-retry"]').click();
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-B"]`)).toBeVisible();
  });

  test('a fill answered by a page that is not Home (a sign-in or relink page) sends the window to the full page, never wiping the shell into it', async ({ page }) => {
    keepHomeShell(page);
    await seedDesk(page);
    let served = false;
    await page.route(isFillRequest(URL_KEY), (route) => {
      if (route.request().resourceType() === 'fetch' && !served) {
        served = true;
        return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><main>Sign in again</main></body></html>' });
      }
      return route.continue();
    });
    await page.goto(`/workspace/${URL_KEY}/`);
    await expect(page).toHaveURL(new RegExp(`/workspace/${URL_KEY}/\\?load=full$`));
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    await expect(page.locator(`${RUNNING} .line[data-identifier="LOCAL-A"]`)).toBeVisible();
  });

  test('a redirected fill sends the window where the server sent it', async ({ page }) => {
    keepHomeShell(page);
    await seedDesk(page);
    await page.route(isFillRequest(URL_KEY), (route) => route.fulfill({ status: 302, headers: { Location: `/workspace/${URL_KEY}/backlog` } }));
    await page.goto(`/workspace/${URL_KEY}/`);
    await expect(page).toHaveURL(new RegExp(`/workspace/${URL_KEY}/backlog$`));
  });
});

test.describe('Home on Jira (LIN-4707)', () => {
  async function jiraRequests(page, urlKey) {
    const res = await page.request.get(`/test/jira-requests?urlKey=${encodeURIComponent(urlKey)}`);
    expect(res.ok()).toBe(true);
    return (await res.json()).count;
  }

  test('the shell makes no Jira request; the rows fill in from the full page', async ({ page }) => {
    keepHomeShell(page);
    const { urlKey, dashboard } = await seedJiraWorkspace(page, undefined, { own: true });
    const { release } = await holdFill(page, urlKey);
    const before = await jiraRequests(page, urlKey);

    await page.goto(dashboard);
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'pending');
    await expect(page.locator(FILL)).toContainText('Jira');
    expect(await jiraRequests(page, urlKey), 'the shell read nothing from Jira').toBe(before);

    release();
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    await expect(page.locator('.line:has-text("Jira task in progress")').first()).toBeVisible();
    // The fill itself may be served from Jira's held page copy (LIN-4648), so it is not counted here.
  });

  test('parity on Jira: the filled shell is the full page', async ({ page }) => {
    const { urlKey, dashboard } = await seedJiraWorkspace(page, undefined, { own: true });
    await page.goto(`${dashboard}?load=full`);
    const full = await homeSnapshot(page);
    await page.goto(dashboard);
    await expect(page.locator(MAIN)).toHaveAttribute('data-home-fill', 'done');
    expect(await homeSnapshot(page)).toEqual(full);
    expect(urlKey).toBeTruthy();
  });
});
