// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { seedLongQuestion } from '../fixtures/question-records.js';

// LIN-4261: what a reader keeps on Home's opened task across 10s state polls while its run waits on a question and the card
// holds no typed text and no focus. Found at b1b6d37be: an open fold and the page scroll survive (the fold holds the card,
// public/question-records.js holdsCard; the card has no scroll container), but a text selection anywhere in the state block is
// dropped on every poll, even inside a card the keep rule holds, because paintState rewrites the whole slot (`slot.outerHTML`)
// on every poll, unchanged or not, and a detached node takes the selection with it (the DOM's range removal steps). The run
// block, which the poll also rewrites (paintRun), dropped its selection the same way. Fixed: a poll writes a slot only when its
// markup changed (public/prompt-section.js, `written`).

const OLD = '2020-01-01T00:00:00Z';
const SLOT = '[data-question-slot]';
const CARD = `${SLOT} [data-testid="question-record-card"]`;
test.setTimeout(120000);

async function clear(page, urlKey) {
  await page.request.get('/test/clear-comment-dedupe');
  await page.goto('/test/clear-local-store');
  await page.request.get(`/test/clear-dispatch-queue?urlKey=${urlKey}`);
  await page.request.get(`/test/clear-dispatch-history?urlKey=${urlKey}`);
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${urlKey}`);
  await page.request.get(`/test/clear-ticket-records?urlKey=${urlKey}`);
}

/** One 10s state poll, landed and painted. */
async function poll(page) {
  const read = page.waitForResponse((r) => /\/api\/task\/LOCAL-S\/state/.test(r.url()));
  await page.clock.runFor(10000);
  await read;
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
}

/** Select every word of the first element `selector` matches, as a drag over it would; focus stays where it was. */
const selectIn = (page, selector) => page.evaluate((sel) => {
  const range = document.createRange();
  range.selectNodeContents(document.querySelector(sel));
  const s = window.getSelection();
  s.removeAllRanges();
  s.addRange(range);
  return s.toString();
}, selector);
const selection = (page) => page.evaluate(() => window.getSelection().toString());

/** Home with LOCAL-S opened, its run parked on a question with a full-ask fold, and the card painted by one poll. */
async function openWaitingTask(page, urlKey) {
  await clear(page, urlKey);
  const title = 'Solo task, started';
  const started = await page.request.post('/test/set-local-session', {
    data: { urlKey, runnerKey: true, openRouterConnected: false, projects: [{ id: localSeedId(urlKey, 'proj'), name: 'P', content: 'Seeded', sortOrder: 0 }],
      issues: [{ id: localSeedId(urlKey, 'solo'), identifier: 'LOCAL-S', title, description: 'Seeded task', projectId: localSeedId(urlKey, 'proj'), sortOrder: 1, createdAt: OLD, state: { name: 'In Progress', type: 'started' } }] },
  });
  expect(started.ok()).toBeTruthy();
  const token = (await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${urlKey}`)).json()).token;
  const res = await page.request.post(`/workspace/${urlKey}/api/dispatch`, {
    data: { prompt: 'implementation prompt', promptName: 'implementation', kind: 'implementation', issueIdentifier: 'LOCAL-S', issueTitle: title, target: 'cli' },
  });
  const itemId = (await res.json()).item.id;
  expect((await page.request.post(`/api/dispatch/take/${itemId}`, { headers: { Authorization: `Bearer ${token}` } })).status()).toBe(200);

  await page.clock.install();
  await page.goto(`/workspace/${urlKey}/`);
  const row = page.locator('[data-top-task="1"]').first();
  await expect(row).toBeVisible();
  if (!(await page.locator('.opened-task').first().isVisible())) await row.click();
  await expect(page.locator('.opened-task').first()).toBeVisible();
  await page.request.post(`/api/dispatch/feedback/${itemId}`, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, data: { message: '[blocked] which way?' } });
  await seedLongQuestion(page, urlKey, { ticket: 'LOCAL-S', runId: itemId });
  await poll(page);
  await expect(page.locator(CARD)).toBeVisible();
  await expect(page.locator(`${CARD} [data-testid="question-record-card-ask"]`)).toHaveCount(1);
}

test('an open fold, unfocused, stays open across two polls, and the card has nothing of its own to scroll', async ({ page, localWorkerUrlKey: urlKey }) => {
  await openWaitingTask(page, urlKey);
  const fold = page.locator(`${CARD} [data-testid="question-record-card-ask"]`);
  await fold.locator('> summary').click();
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await poll(page);
  await poll(page);
  await expect(fold).toHaveJSProperty('open', true);
  const scrollers = await page.evaluate((sel) => {
    const card = document.querySelector(sel);
    // The answer textarea scrolls only its own typed words, and typed words already hold the card.
    return [card, ...card.querySelectorAll('*')].filter((el) => el.tagName !== 'TEXTAREA' && /(auto|scroll)/.test(getComputedStyle(el).overflowY)).map((el) => el.className);
  }, CARD);
  expect(scrollers, 'the card has no scroll container, so no thread scroll can be lost').toEqual([]);
});

test('a selection in an idle card survives two polls', async ({ page, localWorkerUrlKey: urlKey }) => {
  await openWaitingTask(page, urlKey);
  const picked = await selectIn(page, `${CARD} [data-testid="question-record-card-question"]`);
  expect(picked.length).toBeGreaterThan(20);
  await poll(page);
  await poll(page);
  expect(await selection(page)).toBe(picked);
});

test('a selection in the full ask of a card the open fold holds survives two polls', async ({ page, localWorkerUrlKey: urlKey }) => {
  await openWaitingTask(page, urlKey);
  await page.locator(`${CARD} [data-testid="question-record-card-ask"] > summary`).click();
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  const picked = await selectIn(page, `${CARD} [data-testid="question-record-card-ask-body"] p`);
  await poll(page);
  await poll(page);
  expect(await selection(page)).toBe(picked);
});

test('a selection on the state line survives two polls', async ({ page, localWorkerUrlKey: urlKey }) => {
  await openWaitingTask(page, urlKey);
  const picked = await selectIn(page, '[data-state-slot] [data-testid="home-task-status"]');
  expect(picked).toContain('needs you');
  await poll(page);
  await poll(page);
  expect(await selection(page)).toBe(picked);
});

test('a selection in the run block survives two polls (the poll writes that block too)', async ({ page, localWorkerUrlKey: urlKey }) => {
  await openWaitingTask(page, urlKey);
  const picked = await selectIn(page, '[data-run-slot]');
  expect(picked).toContain('Another step');
  await poll(page);
  await poll(page);
  expect(await selection(page)).toBe(picked);
});

test('the Go slot is not rewritten by a byte-identical poll', async ({ page, localWorkerUrlKey: urlKey }) => {
  // The poll carries headerHtml on every tick (routes/task-page.js), so paintGo runs every 10s; its `unchangedSkips` check is
  // what leaves the slot alone. The run-block witness cannot see it: that selection sits outside the Go slot.
  await openWaitingTask(page, urlKey);
  await page.evaluate(() => { window.__go = document.querySelector('[data-go-slot]'); });
  expect(await page.evaluate(() => window.__go !== null)).toBe(true);
  await poll(page);
  await poll(page);
  expect(await page.evaluate(() => window.__go.isConnected && document.querySelector('[data-go-slot]') === window.__go)).toBe(true);
});
