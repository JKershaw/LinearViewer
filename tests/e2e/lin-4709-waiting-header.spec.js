// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4709 (LIN-4706 piece 2 of 2): Home's Waiting on you holds only questions, and its header says its state, end to end through
 * the local harness (plan-488f8588's witnesses 1, 2, 4 and 5; 3 and 6 are tests/unit/lin-4709-waiting-questions-only.test.js).
 *
 * 1. With 0 questions the header is black and `aria-expanded="false"`. A question asked after load, brought by
 *    `window.refreshWaitingOnYou()`, turns it orange, "Waiting on you · 1", with the body open and the card visible. The same with
 *    the retired `waitingCollapsed: true` saved, and with the section collapsed by hand while a question waits.
 * 2. Answering the only question: the count is 0 and the header black, and the settled card stays readable; a reload minimises.
 * 4. With notes but no questions, Home is black and minimised, and the notes show on /notes.
 * 5. At 390px the header scrolls nothing sideways (scrollWidth <= clientWidth).
 */
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { askingRun, seedQuestion, seedOwnerFindings } from '../fixtures/question-records.js';

const OLD = '2020-01-01T00:00:00Z';
const W = SELECTORS.waitingOnYou;
const CARD = `${W.section} [data-testid="question-record-card"]`;
const OPEN_CARD = `${CARD}:not([data-settled="true"])`;

let URL_KEY;
let RUNNER_TOKEN = null;

test.setTimeout(180000);

test.beforeEach(async ({ page, localWorkerUrlKey }) => {
  URL_KEY = localWorkerUrlKey;
  RUNNER_TOKEN = null;
  await page.request.get('/test/clear-comment-dedupe');
  await page.goto('/test/clear-local-store');
  await page.request.get(`/test/clear-dispatch-queue?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-dispatch-history?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-ticket-records?urlKey=${URL_KEY}`);
});

async function seedTree(page) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const issues = [
    { id: id('a'), identifier: 'LOCAL-A', title: 'First task, Todo', projectId: id('proj'), sortOrder: 0, createdAt: OLD, state: { name: 'Todo', type: 'unstarted' } },
    { id: id('b'), identifier: 'LOCAL-B', title: 'Second task, Done', projectId: id('proj'), sortOrder: 1, createdAt: OLD, state: { name: 'Done', type: 'completed' } },
  ];
  const resp = await page.request.post('/test/set-local-session', {
    data: { urlKey: URL_KEY, runnerKey: true, projects: [{ id: id('proj'), name: 'Project', content: 'Seeded for LIN-4709', sortOrder: 0 }], issues },
  });
  expect(resp.ok()).toBeTruthy();
}

/** A run on `identifier` parked on `[blocked]`, and the open question it asked the person. Returns the question id. */
async function seedWaiting(page, identifier) {
  if (!RUNNER_TOKEN) RUNNER_TOKEN = (await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`)).json()).token;
  const runId = await askingRun(page, URL_KEY, identifier, { token: RUNNER_TOKEN });
  return seedQuestion(page, URL_KEY, { ticket: identifier, runId, asks: `Which way for ${identifier}?`, options: ['Left', 'Right'], recommended: 'Left' });
}

const seedNotes = (page) => seedOwnerFindings(page, URL_KEY, { findings: 3, tasks: [{ ticket: 'LOCAL-B', title: 'Second task, Done' }] });

/** The header's colour, and the theme's own --text and needs-you (--amber-dim) colours, resolved the same way. */
async function tones(page) {
  return page.evaluate(() => {
    const resolve = (value) => {
      const probe = document.createElement('span');
      probe.style.color = value;
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    return {
      header: getComputedStyle(document.querySelector('[data-testid="waiting-header"]')).color,
      text: resolve('var(--text)'),
      orange: resolve('var(--amber-dim)'),
    };
  });
}

async function expectClear(page) {
  await expect(page.locator(W.section)).toBeVisible();
  await expect(page.locator(W.section)).toHaveAttribute('data-state', 'clear');
  await expect(page.locator(W.header)).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator(W.body)).toBeHidden();
  await expect(page.locator(W.header)).toHaveText(/^\s*▶\s*Waiting on you\s*$/, { useInnerText: true });
  const t = await tones(page);
  expect(t.header, 'black: the theme\'s --text').toBe(t.text);
  expect(t.header).not.toBe(t.orange);
}

async function expectWaiting(page, n) {
  await expect(page.locator(W.section)).toHaveAttribute('data-state', 'waiting');
  await expect(page.locator(W.header)).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator(W.body)).toBeVisible();
  await expect(page.locator(W.header)).toHaveText(new RegExp(`^\\s*▼\\s*Waiting on you · ${n}\\s*$`), { useInnerText: true });
  await expect(page.locator(OPEN_CARD)).toHaveCount(n);
  await expect(page.locator(OPEN_CARD).first()).toBeVisible();
  const t = await tones(page);
  expect(t.header, 'orange: the needs-you tone').toBe(t.orange);
}

const refresh = (page) => page.evaluate(() => window.refreshWaitingOnYou());

test('W1: at 0 the header is black and minimised; a question that arrives opens it, orange with a count', async ({ page }) => {
  await seedTree(page);
  await page.goto(`/workspace/${URL_KEY}/`);
  await expectClear(page);
  await seedWaiting(page, 'LOCAL-A');
  await refresh(page);
  await expectWaiting(page, 1);
});

test('W1b: the retired saved waitingCollapsed is ignored: a question waiting at load is open, and one arriving at 0 opens it', async ({ page }) => {
  await seedTree(page);
  await page.addInitScript(() => {
    localStorage.setItem('linear-projects-state', JSON.stringify({ expanded: [], hideCompleted: [], collapsedProjects: [], waitingCollapsed: true }));
  });
  await page.goto(`/workspace/${URL_KEY}/`);
  await expectClear(page);
  await seedWaiting(page, 'LOCAL-A');
  await refresh(page);
  await expectWaiting(page, 1);
  await page.reload();
  await expectWaiting(page, 1);
});

test('W1c: collapsed by hand while a question waits, a refresh keeps it collapsed and a new question opens it', async ({ page }) => {
  await seedTree(page);
  await seedWaiting(page, 'LOCAL-A');
  await page.goto(`/workspace/${URL_KEY}/`);
  await expectWaiting(page, 1);
  await page.locator(W.header).click();
  await expect(page.locator(W.body)).toBeHidden();
  await expect(page.locator(W.header)).toHaveAttribute('aria-expanded', 'false');
  await refresh(page);
  await expect(page.locator(W.body), 'the same question does not spring it open').toBeHidden();
  await expect(page.locator(W.section), 'still orange').toHaveAttribute('data-state', 'waiting');
  await seedWaiting(page, 'LOCAL-B');
  await refresh(page);
  await expectWaiting(page, 2);
  // The header is a real control: the keyboard toggles it too.
  await page.locator(W.header).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator(W.body)).toBeHidden();
  await page.keyboard.press(' ');
  await expect(page.locator(W.body)).toBeVisible();
});

test('W2: answering the only question turns the header black with the settled card still readable; a reload minimises', async ({ page }) => {
  await seedTree(page);
  await seedWaiting(page, 'LOCAL-A');
  await page.goto(`/workspace/${URL_KEY}/`);
  await expectWaiting(page, 1);
  const card = page.locator(CARD).first();
  await card.locator('[data-option-id="Right"]').click();
  await card.locator('[data-testid="question-record-card-answer"]').click();
  await expect(card).toHaveAttribute('data-settled', 'true');
  await expect(page.locator(W.section)).toHaveAttribute('data-state', 'clear');
  await expect(page.locator(W.header)).toHaveText(/^\s*▼\s*Waiting on you\s*$/, { useInnerText: true });
  await expect(page.locator(W.body), 'the body stays open while the settled card is in it').toBeVisible();
  await expect(card.locator('[data-testid="question-record-card-feedback"]')).not.toBeEmpty();
  await expect(card).toBeVisible();
  const t = await tones(page);
  expect(t.header).toBe(t.text);
  // A tick keeps the settled card (the keep-a-card rule), and the body open.
  await refresh(page);
  await expect(card).toBeVisible();
  await page.reload();
  await expectClear(page);
});

test('W4: with notes but no questions, Home is black and minimised, and the notes are on /notes', async ({ page }) => {
  await seedTree(page);
  const ids = await seedNotes(page);
  await page.goto(`/workspace/${URL_KEY}/`);
  await expectClear(page);
  await expect(page.locator('[data-testid="waiting-note"]')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText('Notes for you');
  await page.goto(`/workspace/${URL_KEY}/notes`);
  await expect(page.locator('[data-testid="note"]')).toHaveCount(ids.length);
});

test('W5: at 390px the header scrolls nothing sideways, at 0 and with a count', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedTree(page);
  await page.goto(`/workspace/${URL_KEY}/`);
  const overflows = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="waiting-on-you"], [data-testid="waiting-on-you"] *')]
    .filter((el) => el.tagName !== 'PRE' && el.getClientRects().length && el.scrollWidth > el.clientWidth)
    .map((el) => `${el.tagName}.${el.className} ${el.scrollWidth}>${el.clientWidth}`));
  expect(await overflows()).toEqual([]);
  await seedWaiting(page, 'LOCAL-A');
  await refresh(page);
  await expectWaiting(page, 1);
  expect(await overflows()).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});
