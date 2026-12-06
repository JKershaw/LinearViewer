// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * E2E coverage for the lazy sections mounted on the main projects (tree) view —
 * LIN-522.
 *
 * The Dispatched Sessions section reuses the view-agnostic client module
 * (public/runs.js) already proven on the swipe surface. Here we verify the
 * tree-view integration: it is a nested toggle inside the per-issue Details
 * block, lazy-mounted on first expand (mirroring the Comments lazy-load), and
 * the existing Details/Comments content is unaffected. Brief and Recap were
 * sections here too until LIN-4537 retired them (public/brief.js and recap.js
 * are deleted); Context left Home in LIN-3833.
 *
 * Rides a seeded local-provider workspace (no `test-token` mock); the detail
 * block itself is fetched lazily from /api/detail on first expand.
 */
import { test, expect } from '../fixtures/test-base.js';
import { defaultLocalSeedWithUpNext } from '../fixtures/local-harness.js';

/**
 * Expand an issue line, then open its Details block (the nested Sessions toggle lives inside the Details
 * content). Returns the `.details` locator for the issue. LIN-4024: the default is the Up next project row (LOCAL-5);
 * a started parent (LOCAL-1) is In Progress, so a spec that needs it names it.
 */
async function openIssueDetails(page, identifier = 'LOCAL-5') {
  // A task created just now is also a Recent activity row (hidden until opened); the visible copy is the one to open.
  const issueLine = page.locator(`.line.expandable[data-identifier="${identifier}"]:not([data-section="recent-activity"])`).first();
  await expect(issueLine).toBeVisible();
  await issueLine.click();

  const issueId = await issueLine.getAttribute('data-id');
  const details = page.locator(`.details[data-details-for="${issueId}"][data-section]:not([data-section="recent-activity"])`).first();

  // Details block is lazy-loaded from /api/detail; the Details toggle appears
  // once the fetch lands, then we expand it to reveal the nested toggles.
  const detailsToggle = details.locator('.detail-toggle[data-toggle="description"]');
  await expect(detailsToggle).toBeVisible();
  await detailsToggle.click();

  return details;
}

test.describe('Tree view: Brief / Recap / Context leave Home (LIN-522, LIN-3833)', () => {
  test.beforeEach(async ({ page, seedLocal, localWorkerUrlKey }) => {
    await seedLocal(defaultLocalSeedWithUpNext(localWorkerUrlKey));
    await page.goto(`/workspace/${localWorkerUrlKey}/`);
    await page.evaluate(() => localStorage.clear());
  });

  // LIN-3833 (Q4): the state-first opened task on Home has no Brief, Recap, Scan or Context folds. Context stays on
  // Swipe, where the card keeps it; LIN-4537 retired Brief and Recap everywhere (the tree's lazy toggles included).
  for (const section of ['brief', 'recap', 'context']) {
    test(`${section} is not a fold of the opened task on the backlog page`, async ({ page, localWorkerUrlKey }) => {
      // LIN-4119: the opened task is a project row, which the backlog page holds.
      await page.goto(`/workspace/${localWorkerUrlKey}/backlog`);
      const details = await openIssueDetails(page);
      await expect(details.locator('.prompt-section')).toBeVisible();
      await expect(details.locator(`.detail-toggle[data-toggle="${section}"]`)).toHaveCount(0);
    });
  }

  test('does not disturb the existing Comments section', async ({ page, localWorkerUrlKey }) => {
    await page.goto(`/workspace/${localWorkerUrlKey}/backlog`);
    const details = await openIssueDetails(page);

    // Comments still toggles and loads alongside the lazy sections.
    const commentsToggle = details.locator('.detail-toggle[data-toggle="comments"]');
    const commentsContent = details.locator('.detail-content[data-content="comments"]');
    await expect(commentsToggle).toBeVisible();
    await commentsToggle.click();
    await expect(commentsContent).not.toHaveClass(/hidden/);
    await expect(commentsContent.locator('.comments-list')).toBeVisible();
  });
});

// ============================================================================
// Dispatched Sessions fold (LIN-522). LIN-3833: the Sessions fold stays on Home, for a viewer who can run.
// ============================================================================
async function clearSessions(page, urlKey) {
  await page.goto(`/test/clear-dispatch-queue?urlKey=${urlKey}`);
  await page.goto(`/test/clear-dispatch-history?urlKey=${urlKey}`);
  await page.goto(`/test/clear-dispatch-tokens?urlKey=${urlKey}`);
}

async function dispatchForIssue(page, urlKey, issueIdentifier, promptName = 'implementation') {
  const resp = await page.request.post(`/workspace/${urlKey}/api/dispatch`, {
    data: { prompt: `Work on ${issueIdentifier}`, promptName, issueIdentifier, target: 'cli' }
  });
  expect(resp.status(), `dispatch failed: ${await resp.text()}`).toBe(201);
  return (await resp.json()).item;
}

test.describe('Tree view: Dispatched Sessions (LIN-522)', () => {
  test.beforeEach(async ({ page, seedLocal, localWorkerUrlKey }) => {
    await seedLocal(defaultLocalSeedWithUpNext(localWorkerUrlKey));
    await page.goto(`/workspace/${localWorkerUrlKey}/`);
    await page.evaluate(() => localStorage.clear());
  });

  test('sessions toggle is absent when the dispatch flag is off', async ({ page, seedLocal, localWorkerUrlKey }) => {
    await seedLocal(defaultLocalSeedWithUpNext(localWorkerUrlKey), { runnerKey: false });
    await page.goto(`/workspace/${localWorkerUrlKey}/`);
    await page.evaluate(() => localStorage.clear());

    const details = await openIssueDetails(page, 'LOCAL-1');
    await expect(details.locator('.detail-toggle[data-toggle="sessions"]')).toHaveCount(0);
  });

  test('sessions toggle lazy-loads and lists dispatched sessions', async ({ page, seedLocal, localWorkerUrlKey }) => {
    await clearSessions(page, localWorkerUrlKey);
    await seedLocal(defaultLocalSeedWithUpNext(localWorkerUrlKey), { runnerKey: true });
    await page.goto(`/workspace/${localWorkerUrlKey}/`);
    await page.evaluate(() => localStorage.clear());

    // LOCAL-1 is the In Progress parent (see defaultLocalSeed); seed two sessions on it.
    await dispatchForIssue(page, localWorkerUrlKey, 'LOCAL-1', 'research');
    await dispatchForIssue(page, localWorkerUrlKey, 'LOCAL-1', 'implementation');

    const details = await openIssueDetails(page, 'LOCAL-1');
    const toggle = details.locator('.detail-toggle[data-toggle="sessions"]');
    const content = details.locator('.detail-content[data-content="sessions"]');
    await expect(toggle).toBeVisible();
    await expect(toggle).toContainText('Runs');

    await toggle.click();
    await expect(content).not.toHaveClass(/hidden/);
    await expect(content.locator('.session-entry')).toHaveCount(2);
  });

  test('sessions toggle shows the empty state for an undispatched issue', async ({ page, seedLocal, localWorkerUrlKey }) => {
    await clearSessions(page, localWorkerUrlKey);
    await seedLocal(defaultLocalSeedWithUpNext(localWorkerUrlKey), { runnerKey: true });
    await page.goto(`/workspace/${localWorkerUrlKey}/backlog`);
    await page.evaluate(() => localStorage.clear());

    const details = await openIssueDetails(page, 'LOCAL-5');
    const toggle = details.locator('.detail-toggle[data-toggle="sessions"]');
    const content = details.locator('.detail-content[data-content="sessions"]');

    await toggle.click();
    await expect(content.locator('.sessions-empty')).toContainText('No runs yet');
  });
});
