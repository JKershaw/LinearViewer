// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4708 (LIN-4706 piece 1 of 2): the Notes page, end to end through the local harness.
 *
 * 1. The owner opens Notes from the rail: every open note addressed to them, newest first, each with its task (identifier, title
 *    and the tracker's own state word), the check in full and who filed it. LIN-4709: Home shows none of them.
 * 2. Clear, Decline (a reason required) and Make a task each take their line out, and a reload agrees.
 * 3. At 390px a note with a very long check scrolls nothing sideways (scrollWidth <= clientWidth on every element in the list).
 * 4. A member's rail has no Notes, and the page answers 403.
 */
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { seedOwnerFindings } from '../fixtures/question-records.js';
import { SELECTORS } from '../helpers.js';

const OLD = '2020-01-01T00:00:00Z';
const TASKS = [
  { key: 'a', identifier: 'LOCAL-31', title: 'Notes get a page of their own', state: { name: 'Done', type: 'completed' } },
  { key: 'b', identifier: 'LOCAL-32', title: 'The footer reads Source', state: { name: 'In Progress', type: 'started' } },
];
const LONG_HOW = `After deploy, open Home at 390px and confirm the footer reads Source; then check ${'averylongidentifierwithnobreakpoints'.repeat(10)} end.`;

test.setTimeout(120000);

async function seed(page, seedLocal, urlKey, { findings = 4, runnerKey = true } = {}) {
  await page.request.get(`/test/clear-ticket-records?urlKey=${urlKey}`);
  await page.request.get(`/test/clear-sessions-feed-cache?urlKey=${urlKey}`);
  const id = (raw) => localSeedId(urlKey, raw);
  await seedLocal({
    projects: [{ id: id('proj'), name: 'Notes', content: 'Seeded for LIN-4708', sortOrder: 0 }],
    issues: TASKS.map((t, i) => ({ id: id(t.key), identifier: t.identifier, title: t.title, projectId: id('proj'), sortOrder: i, createdAt: OLD, state: t.state })),
  }, { runnerKey });
  return seedOwnerFindings(page, urlKey, { findings, how: LONG_HOW, tasks: TASKS.map((t) => ({ ticket: t.identifier, title: t.title })) });
}

const notesUrl = (urlKey) => `/workspace/${urlKey}/notes`;
const lineOf = (page, id) => page.locator(`[data-testid="note"][data-record-id="${id}"]`);

test('the owner opens Notes from the rail and sees every note with its check, task state and who filed it; Home shows none', async ({ page, seedLocal, localWorkerUrlKey: urlKey }) => {
  const ids = await seed(page, seedLocal, urlKey, { findings: 4 });
  await page.goto(`/workspace/${urlKey}/`);
  // LIN-4709: notes left Home; with no question waiting, Waiting on you is black and minimised.
  await expect(page.locator('[data-testid="waiting-note"]'), 'Home shows no notes (LIN-4709)').toHaveCount(0);
  await expect(page.locator(SELECTORS.waitingOnYou.section)).toHaveAttribute('data-state', 'clear');
  await page.locator(SELECTORS.nav.place('notes')).click();
  await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/notes$`));
  await expect(page.locator('h1')).toHaveText('Notes');
  await expect(page.locator('[data-testid="notes-count"]')).toHaveText('4');
  const lines = page.locator('[data-testid="note"]');
  await expect(lines).toHaveCount(4);
  expect(await lines.evaluateAll((els) => els.map((el) => el.dataset.recordId))).toEqual([...ids].reverse());
  const first = lines.first();
  await expect(first.locator('[data-testid="note-check"]')).toContainText('After deploy, open Home at 390px');
  await expect(first.locator('[data-testid="note-context"]')).not.toBeEmpty();
  await expect(first.locator('[data-testid="note-meta"]')).toHaveText(/^filed by (review|implementation), /);
  await expect(first.locator('[data-testid="note-task"]')).toHaveAttribute('href', new RegExp(`/workspace/${urlKey}/task/LOCAL-3[12]`));
  // The local tracker's own state names, from the held set or the lookup: never a word Harbour made up.
  const states = await page.locator('[data-testid="note-state"]').allTextContents();
  expect(states.length).toBe(4);
  for (const s of states) expect(['Done', 'In Progress']).toContain(s);
  const text = await page.locator('main').innerText();
  expect(text).not.toMatch(/task-[0-9a-f]{8}|finding-[0-9a-f]{8}|person:|\d{4}-\d{2}-\d{2}T\d{2}:/);
});

test('clear, decline (a reason required) and make a task each take their line out, and a reload agrees', async ({ page, seedLocal, localWorkerUrlKey: urlKey }) => {
  const ids = await seed(page, seedLocal, urlKey, { findings: 4 });
  await page.goto(notesUrl(urlKey));
  await expect(page.locator('[data-testid="note"]')).toHaveCount(4);

  await lineOf(page, ids[0]).locator('[data-testid="note-clear"]').click();
  await expect(lineOf(page, ids[0])).toHaveCount(0);

  // Decline with no reason: the browser's required field stops it, and nothing leaves.
  await lineOf(page, ids[1]).locator('[data-testid="note-decline"]').click();
  await expect(lineOf(page, ids[1])).toHaveCount(1);
  expect(await lineOf(page, ids[1]).locator('[data-testid="note-decline-reason"]').evaluate((el) => el.validity.valueMissing)).toBe(true);
  await lineOf(page, ids[1]).locator('[data-testid="note-decline-reason"]').fill('Checked on staging already.');
  await lineOf(page, ids[1]).locator('[data-testid="note-decline"]').click();
  await expect(lineOf(page, ids[1])).toHaveCount(0);

  await lineOf(page, ids[2]).locator('[data-testid="note-make-task"]').click();
  await expect(lineOf(page, ids[2])).toHaveCount(0);

  await expect(page.locator('[data-testid="notes-count"]')).toHaveText('1');
  await page.reload();
  expect(await page.locator('[data-testid="note"]').evaluateAll((els) => els.map((el) => el.dataset.recordId))).toEqual([ids[3]]);
  // Each ended as its control says.
  const records = await (await page.request.get(`/test/records-of?urlKey=${urlKey}&kind=finding`)).json();
  const stateOf = (id) => (records.records || records).find((r) => r.id === id)?.state;
  expect([stateOf(ids[0]), stateOf(ids[1]), stateOf(ids[2]), stateOf(ids[3])]).toEqual(['done', 'declined', 'handed-on', 'open']);
});

test('at 390px a note with a very long check scrolls nothing sideways', async ({ page, seedLocal, localWorkerUrlKey: urlKey }) => {
  await seed(page, seedLocal, urlKey, { findings: 2 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(notesUrl(urlKey));
  await expect(page.locator('[data-testid="note"]')).toHaveCount(2);
  const overflowing = await page.evaluate(() => [...document.querySelectorAll('[data-testid="notes-page"], [data-testid="notes-page"] *')]
    .filter((el) => !el.closest('pre') && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline')
    .map((el) => `${el.tagName.toLowerCase()}.${el.className} ${el.scrollWidth}>${el.clientWidth}`));
  expect(overflowing).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

// LIN-4735: Notes is the owner's, key or not; a member has neither the item nor the page.
test('the owner with no runner has Notes in the rail and its page', async ({ page, seedLocal, localWorkerUrlKey: urlKey }) => {
  await seed(page, seedLocal, urlKey, { findings: 1, runnerKey: false });
  await page.goto(`/workspace/${urlKey}/`);
  await page.locator(SELECTORS.nav.place('notes')).click();
  await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/notes$`));
  await expect(page.locator('[data-testid="note"]')).toHaveCount(1);
});

test('a member (not the owner) has no Notes in the rail and no Notes page', async ({ page, seedLocal, localWorkerUrlKey: urlKey }) => {
  await seed(page, seedLocal, urlKey, { findings: 1, runnerKey: false });
  const own = await page.request.get(`/test/set-workspace-ownership?urlKey=${encodeURIComponent(urlKey)}&state=foreign`);
  expect(own.ok()).toBe(true);
  await page.goto(`/workspace/${urlKey}/`);
  await expect(page.locator(SELECTORS.nav.place('notes'))).toHaveCount(0);
  const res = await page.request.get(notesUrl(urlKey));
  expect(res.status()).toBe(403);
});
