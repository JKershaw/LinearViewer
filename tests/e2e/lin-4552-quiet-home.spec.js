// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4552 (LIN-4546 piece 4/7): a quiet Home, end to end through the local harness, in a workspace shaped like a real one (a long
 * question, findings addressed to the owner: tests/fixtures/question-records.js).
 *
 * 1. "Waiting on you" is said once; the count line and the badge say "1 question". LIN-4709: the owner's notes are not on Home
 *    (they are on the Notes page, tests/e2e/lin-4708-notes-page.spec.js), however many wait.
 * 2. A refresh after a new note is filed, while the person types in a question card, keeps the card (same node, words, focus) and
 *    brings no note onto Home (LIN-4709; it was LIN-4552's "the note appears once", finding-d4767b81).
 * LIN-4552's third witness, clearing a note on Home, went with Home's notes: the Notes page's spec clears them.
 */
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { seedLongQuestion, seedOwnerFindings } from '../fixtures/question-records.js';
import { SELECTORS } from '../helpers.js';

const OLD = '2020-01-01T00:00:00Z';
const TASKS = [
  { key: 'a', identifier: 'LOCAL-21', title: 'A quiet Home: said once, badge agrees' },
  { key: 'b', identifier: 'LOCAL-22', title: 'Notes for you below the questions' },
];
const Q = SELECTORS.questionCard;
const W = SELECTORS.waitingOnYou;

test.setTimeout(120000);

async function seed(page, seedLocal, urlKey, findings) {
  await page.request.get('/test/clear-comment-dedupe');
  await page.request.get(`/test/clear-dispatch-queue?urlKey=${urlKey}`);
  await page.request.get(`/test/clear-dispatch-history?urlKey=${urlKey}`);
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${urlKey}`);
  await page.request.get(`/test/clear-ticket-records?urlKey=${urlKey}`);
  const id = (raw) => localSeedId(urlKey, raw);
  await seedLocal({
    projects: [{ id: id('proj'), name: 'UI finish', content: 'Seeded for LIN-4552', sortOrder: 0 }],
    issues: TASKS.map((t, i) => ({
      id: id(t.key), identifier: t.identifier, title: t.title, projectId: id('proj'), sortOrder: i, createdAt: OLD,
      state: { name: 'Todo', type: 'unstarted' },
    })),
  }, { runnerKey: true });
  const ids = await seedOwnerFindings(page, urlKey, { findings, tasks: TASKS.map((t) => ({ ticket: t.identifier, title: t.title })) });
  const question = await seedLongQuestion(page, urlKey, { ticket: 'LOCAL-21', title: TASKS[0].title, variant: 0 });
  return { ids, question };
}

const refresh = (page) => page.evaluate(() => window.refreshWaitingOnYou());

test('said once, one number, and no notes on Home however many wait', async ({ page, seedLocal, localWorkerUrlKey: urlKey }) => {
  await seed(page, seedLocal, urlKey, 8);
  await page.goto(`/workspace/${urlKey}/`);
  await expect(page.locator(W.header)).toHaveText(/Waiting on you/);
  // Home's own words: what the cards quote is their writers' text, not Home's. LIN-4709: the empty line ("Nothing is waiting on
  // you") is drawn for the browser to show at 0 and is hidden while a question waits, so it is not said here.
  const homeWords = await page.evaluate(() => {
    const copy = document.querySelector('main').cloneNode(true);
    copy.querySelectorAll('[data-testid="question-record-card-question"], [data-testid="question-record-card-ask"], [data-testid="waiting-empty"].hidden').forEach((el) => el.remove());
    return `${document.querySelector('nav')?.innerText || ''} ${copy.textContent}`;
  });
  expect(homeWords.match(/waiting on you/gi)?.length, '"Waiting on you" is said once on Home').toBe(1);
  await expect(page.locator(SELECTORS.homeCount.questions)).toHaveText('1 question');
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${urlKey}`);
  await page.evaluate((k) => window.updateRulingsBadge(k), urlKey);
  await expect(page.locator(SELECTORS.questionsBadge)).toHaveText('1 question');

  // LIN-4709: eight notes wait for the owner, and Home shows none of them.
  await expect(page.locator('[data-testid="waiting-note"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="waiting-notes"]'), 'no "Notes for you" group (a seeded task\'s title says those words)').toHaveCount(0);
  expect(homeWords).not.toMatch(/task-[0-9a-f]{8}|finding-[0-9a-f]{8}|person:|\d{4}-\d{2}-\d{2}T\d{2}:/);
});

test('a new note filed while the person types in a card: the card is kept and no note comes onto Home', async ({ page, seedLocal, localWorkerUrlKey: urlKey }) => {
  const { question } = await seed(page, seedLocal, urlKey, 2);
  await page.goto(`/workspace/${urlKey}/`);
  const card = page.locator(`${W.section} ${Q.byId(question)}`);
  await card.locator(Q.input).click();
  await card.locator(Q.input).pressSequentially('I would rather');
  await card.evaluate((el) => { el.dataset.e2eKept = 'yes'; });

  await seedOwnerFindings(page, urlKey, { findings: 1, tasks: [{ ticket: 'LOCAL-22', title: TASKS[1].title }] });
  await refresh(page);
  await refresh(page);

  await expect(page.locator('[data-testid="waiting-note"]')).toHaveCount(0);
  await expect(page.locator(W.headerCount)).toHaveText('1');
  await expect(card).toHaveAttribute('data-e2e-kept', 'yes');
  await expect(card.locator(Q.input)).toHaveValue('I would rather');
  expect(await card.locator(Q.input).evaluate((el) => el === document.activeElement), 'focus stays in the card').toBe(true);
});
