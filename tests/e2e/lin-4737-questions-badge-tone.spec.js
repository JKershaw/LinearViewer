// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4737: the sidebar's questions badge reads as the same signal as Waiting on you (plan-4f214831's witnesses W1 and W2).
 *
 * With one open question (and one running task, so the count line has a second part to compare against), in light and dark:
 *
 * W1. Waiting on you's header, the rail's "1 question" badge at 1280px, the phone band's badge at 390px, and Home's count
 *     line's "1 question" part all compute the same text colour, the theme's --amber-dim, and the same weight (600).
 *     Before the change the badge was grey (frame.css's `.frame-count { color: var(--muted) }` won on sheet order over
 *     both `.rulings-badge` and `.frame-count--needs-you`) and the count line part was red (--red-dim).
 * W2. On the count line, the running part shares the hue but not the weight: questions 600, running 400.
 */
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { askingRun, runningRun, seedQuestion } from '../fixtures/question-records.js';

const OLD = '2020-01-01T00:00:00Z';

let URL_KEY;

test.setTimeout(120000);

test.beforeEach(async ({ page, localWorkerUrlKey }) => {
  URL_KEY = localWorkerUrlKey;
  await page.request.get('/test/clear-comment-dedupe');
  await page.goto('/test/clear-local-store');
  await page.request.get(`/test/clear-dispatch-queue?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-dispatch-history?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-ticket-records?urlKey=${URL_KEY}`);
});

async function seed(page) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const started = { name: 'In Progress', type: 'started' };
  const issues = [
    { id: id('q'), identifier: 'LOCAL-Q', title: 'A task that asked a question', projectId: id('proj'), sortOrder: 0, createdAt: OLD, state: started },
    { id: id('r'), identifier: 'LOCAL-R', title: 'A task that is running', projectId: id('proj'), sortOrder: 1, createdAt: OLD, state: started },
  ];
  const resp = await page.request.post('/test/set-local-session', {
    data: { urlKey: URL_KEY, runnerKey: true, projects: [{ id: id('proj'), name: 'Project', content: 'Seeded for LIN-4737', sortOrder: 0 }], issues },
  });
  expect(resp.ok(), `local seed failed: ${resp.status()} ${await resp.text()}`).toBeTruthy();
  const token = (await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`)).json()).token;
  const runId = await askingRun(page, URL_KEY, 'LOCAL-Q', { token });
  await seedQuestion(page, URL_KEY, { ticket: 'LOCAL-Q', runId, asks: 'Which way for LOCAL-Q?', options: ['Left', 'Right'], recommended: 'Left' });
  await runningRun(page, URL_KEY, 'LOCAL-R', { token });
}

/** An element's computed colour and weight, and the theme's --amber-dim resolved the same way. */
const toneOf = (page, selector) => page.locator(selector).evaluate((el) => {
  const cs = getComputedStyle(el);
  return { color: cs.color, weight: cs.fontWeight };
});
const amberDim = (page) => page.evaluate(() => {
  const probe = document.createElement('span');
  probe.style.color = 'var(--amber-dim)';
  document.body.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
});

const COUNT = '[data-testid="in-progress-count"]';
const COUNT_QUESTIONS = `${COUNT} [data-tone="needs-you"]`;
const COUNT_RUNNING = `${COUNT} [data-tone="running"]`;

for (const theme of ['light', 'dark']) {
  test(`W1/W2 (${theme}): the rail and band badges, the count line's questions part and Waiting on you read as one signal`, async ({ page, baseURL }) => {
    await seed(page);
    await page.context().clearCookies({ name: 'theme' });
    if (theme === 'dark') await page.context().addCookies([{ name: 'theme', value: 'dark', url: baseURL }]);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/workspace/${URL_KEY}/`);
    if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/theme-dark/);

    const rail = page.locator(SELECTORS.nav.railQuestions);
    await expect(rail).toBeVisible();
    await expect(rail).toHaveText('1 question');
    await expect(page.locator(SELECTORS.waitingOnYou.header)).toHaveText(/Waiting on you · 1/, { useInnerText: true });
    await expect(page.locator(COUNT_QUESTIONS)).toHaveText('1 question');
    await expect(page.locator(COUNT_RUNNING)).toHaveText('1 running');

    const orange = await amberDim(page);
    const header = await toneOf(page, '[data-testid="waiting-header"]');
    const railTone = await toneOf(page, SELECTORS.nav.railQuestions);
    const countQuestions = await toneOf(page, COUNT_QUESTIONS);
    const countRunning = await toneOf(page, COUNT_RUNNING);
    await page.screenshot({ path: `test-results/lin-4737-home-${theme}-1280.png` });

    // A phone loads the page at its own width (a resize leaves the rail's drawer mid-slide in the screenshot).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/workspace/${URL_KEY}/`);
    const band = page.locator(SELECTORS.nav.bandQuestions);
    await expect(band).toBeVisible();
    await expect(band).toHaveText('1 question');
    const bandTone = await toneOf(page, SELECTORS.nav.bandQuestions);
    await page.screenshot({ path: `test-results/lin-4737-home-${theme}-390.png` });

    // W1: one colour, one weight, everywhere the signal is drawn.
    expect(header.color, 'Waiting on you is the needs-you orange (LIN-4709)').toBe(orange);
    expect(railTone, 'the rail badge at 1280 reads as Waiting on you').toEqual(header);
    expect(bandTone, 'the band badge at 390 reads as Waiting on you').toEqual(header);
    expect(countQuestions, 'the count line\'s questions part reads as Waiting on you').toEqual(header);
    expect(header.weight).toBe('600');

    // W2: running shares the warm hue on the count line; weight tells it apart from the questions part.
    expect(countRunning.color).toBe(orange);
    expect(countRunning.weight).toBe('400');
  });
}
