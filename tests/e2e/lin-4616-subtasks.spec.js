// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { expectNoClippedOverflow } from '../helpers.js';

// LIN-4616: a parent's subtasks in plain view, with a done-of-total line, on the task page and Home's opened task.
//
// A local-provider workspace: a started parent with a done, a started, a to-do and a cancelled subtask. The task page reads
// them from its tracker read; Home's opened task reads them from `/state` (the held set Home's own load writes). Both draw
// the one server renderer, so both say "1 of 3 subtasks done" and list the three live subtasks. The cancelled one is in
// neither: Home's held set never holds a cancelled issue (LIN-769), so naming it on the task page alone would make the two
// pages disagree (this spec's first run caught exactly that).

let URL_KEY;
const PARENT = 'LOCAL-P';
const LINE = '1 of 3 subtasks done';

test.beforeEach(async ({ page, localWorkerUrlKey }) => {
  URL_KEY = localWorkerUrlKey;
  await page.goto('/test/clear-local-store');
  await page.goto(`/test/clear-dispatch-queue?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-dispatch-history?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-agent-status?urlKey=${URL_KEY}`);
});

async function seed(page) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const issue = (raw, identifier, title, state, extra = {}) => ({
    id: id(raw), identifier, title, description: `Seeded ${title}`, projectId: id('st-proj'), sortOrder: 1, state, ...extra,
  });
  const child = (raw, identifier, title, state) => issue(raw, identifier, title, state, { parentId: id('st-parent') });
  const resp = await page.request.post('/test/set-local-session', {
    data: {
      urlKey: URL_KEY,
      runnerKey: true,
      projects: [{ id: id('st-proj'), name: 'Subtasks project', content: 'A project', sortOrder: 1 }],
      issues: [
        issue('st-parent', PARENT, 'A parent with subtasks', { name: 'In Progress', type: 'started' }),
        child('st-c1', 'LOCAL-C1', 'The first subtask, finished', { name: 'Done', type: 'completed' }),
        child('st-c2', 'LOCAL-C2', 'The second subtask, under way', { name: 'In Progress', type: 'started' }),
        // A long unbroken title: the 390px witness checks it wraps rather than pushing the row sideways.
        child('st-c3', 'LOCAL-C3', 'The third subtask with a deliberately long title, Supercalifragilisticexpialidocious-and-then-some', { name: 'Todo', type: 'unstarted' }),
        child('st-c4', 'LOCAL-C4', 'A cancelled subtask', { name: 'Canceled', type: 'canceled' }),
      ],
    },
  });
  expect(resp.ok(), `local seed failed: ${resp.status()} ${await resp.text()}`).toBeTruthy();
}

const section = (page) => page.locator('[data-testid="task-page-subtasks-section"]');

test.describe('LIN-4616: the task page shows a parent\'s subtasks in plain view', () => {
  test('1280px: the section sits between the run area and the stages, open, with the line and one row per live subtask', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await seed(page);
    await page.goto(`/workspace/${URL_KEY}/task/${PARENT}`);

    await expect(section(page)).toBeVisible();
    await expect(section(page).locator('[data-testid="task-subtasks-progress"]')).toHaveText(LINE);
    await expect(section(page).locator('[data-testid="task-page-subtasks-link"]')).toHaveText(['LOCAL-C1', 'LOCAL-C2', 'LOCAL-C3']);
    await expect(page.locator('[data-testid="task-page-details"] [data-testid="task-page-subtasks"]')).toHaveCount(0);

    // The grid places it (an unplaced section renders at the top on desktop): under the run area, above the stages.
    const run = await page.locator('[data-testid="task-page-run"], [data-testid="task-page-next"]').first().boundingBox();
    const subtasks = await section(page).boundingBox();
    const stages = await page.locator('.sess-page.task-page > .task-stages').boundingBox();
    expect(run && subtasks && stages, 'run area, subtasks and stages are all laid out').toBeTruthy();
    expect(subtasks.y, 'the subtasks sit below the run area').toBeGreaterThanOrEqual(run.y + run.height - 1);
    expect(stages.y, 'the stages sit below the subtasks').toBeGreaterThanOrEqual(subtasks.y + subtasks.height - 1);
    const records = page.locator('.sess-page.task-page > .task-records');
    if (await records.count()) {
      const box = await records.boundingBox();
      expect(box.y, 'Records sit below the subtasks').toBeGreaterThanOrEqual(subtasks.y + subtasks.height - 1);
    }
  });

  test('390px: nothing in the section overflows its box, and a row opens that subtask\'s own page', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seed(page);
    await page.goto(`/workspace/${URL_KEY}/task/${PARENT}`);
    await expect(section(page).locator('[data-testid="task-subtasks-progress"]')).toHaveText(LINE);
    // scrollWidth against clientWidth for every element in the section (an ancestor's clip would hide an edge-only miss).
    await expectNoClippedOverflow(page, { boxes: '[data-testid="task-page-subtasks-section"], [data-testid="task-page-subtasks-section"] *' });

    await section(page).locator('[data-testid="task-page-subtasks-link"]', { hasText: 'LOCAL-C2' }).click();
    await expect(page).toHaveURL(new RegExp(`/workspace/${URL_KEY}/task/LOCAL-C2(\\?|$)`));
    await expect(page.locator('[data-testid="task-page-ident"]')).toHaveText('LOCAL-C2');
  });

  test('a task with no subtasks has no section', async ({ page }) => {
    await seed(page);
    await page.goto(`/workspace/${URL_KEY}/task/LOCAL-C2`);
    await expect(page.locator('[data-testid="task-page-answer"]')).toBeVisible();
    await expect(section(page)).toHaveCount(0);
  });
});

test.describe('LIN-4616: Home\'s opened task shows the parent\'s subtasks', () => {
  test('opening the parent shows the line and the rows; a row lands on that subtask\'s page', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seed(page);
    await page.goto(`/workspace/${URL_KEY}/`);
    const row = page.locator(`[data-testid="issue-line"][data-identifier="${PARENT}"]`).first();
    await expect(row).toBeVisible();
    await row.click();
    const state = page.locator('[data-testid="opened-task-state"]').first();
    await expect(state.locator('[data-testid="task-subtasks-progress"]')).toHaveText(LINE);
    await expect(state.locator('[data-testid="task-page-subtasks-link"]')).toHaveText(['LOCAL-C1', 'LOCAL-C2', 'LOCAL-C3']);
    await expectNoClippedOverflow(page, { boxes: '[data-testid="opened-task-state"] [data-testid="task-subtasks"] *' });

    await state.locator('[data-testid="task-page-subtasks-link"]', { hasText: 'LOCAL-C3' }).click();
    await expect(page).toHaveURL(new RegExp(`/workspace/${URL_KEY}/task/LOCAL-C3(\\?|$)`));
  });
});
