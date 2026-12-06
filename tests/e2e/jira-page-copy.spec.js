// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { seedJiraWorkspace } from '../fixtures/jira-harness.js';

// LIN-4648: on Jira, Home, Backlog, Search and "see more" load from a held copy of the tracker read (the account's own,
// lib/task-facts-holder.js), so a load inside the 5-minute window makes no Jira request; a change made through Harbour
// is on the next page. Jira requests are counted at the seeded fake (GET /test/jira-requests, routes/test.js). The fake
// cannot show latency: a before-and-after time on a real Jira is the person's check.
//
// LIN-4658: each test seeds its own fake (`own: true`) and counts that fake's requests alone. On the shared default fake,
// another Jira spec file running beside this one reseeded or read it and moved the count (this spec failed 3 of 3 runs
// beside jira-provider.spec.js at four workers, on main before LIN-4658).

async function jiraRequests(page, urlKey) {
  const res = await page.request.get(`/test/jira-requests?urlKey=${encodeURIComponent(urlKey)}`);
  expect(res.ok()).toBe(true);
  return (await res.json()).count;
}

test.describe('Jira pages from the held copy (LIN-4648)', () => {
  test('Home, Backlog, Search and see-more load again with no Jira request', async ({ page }) => {
    const { urlKey, dashboard: DASHBOARD } = await seedJiraWorkspace(page, undefined, { own: true });
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.line:has-text("Jira task in progress")').first()).toBeAttached();
    const settled = await jiraRequests(page, urlKey);
    expect(settled, 'the counter saw the first load').toBeGreaterThan(0);

    await page.goto(`${DASHBOARD}backlog`);
    await expect(page.locator('.line:has-text("Jira task to do")').first()).toBeAttached();
    await page.goto(`${DASHBOARD}search?q=${encodeURIComponent('Jira task')}`);
    await expect(page.locator('body')).toContainText('Jira task to do');
    const rows = await page.request.get(`${DASHBOARD}api/home-rows?kind=recent`);
    expect(rows.ok()).toBe(true);
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');

    expect(await jiraRequests(page, urlKey), 'no page above read Jira again').toBe(settled);
  });

  test('a change made through Harbour is on the next page, never the pre-change copy', async ({ page }) => {
    const { urlKey: URL_KEY, dashboard: DASHBOARD } = await seedJiraWorkspace(page, undefined, { own: true });
    // A team view's copy: the write dirties it but refreshes only the writer's unscoped copy, so this next load must
    // not be served the copy it held before the write.
    const teamBacklog = `${DASHBOARD}backlog?team=ENG`;
    await page.goto(teamBacklog);
    await expect(page.locator('.line:has-text("Jira task to do")').first()).toBeAttached();
    await page.goto(teamBacklog);
    await expect(page.locator('.line:has-text("Jira task to do")').first()).toBeAttached();

    const res = await page.request.patch(`/workspace/${URL_KEY}/api/issues/ENG-1`, { data: { title: 'Renamed through Harbour' } });
    expect(res.ok()).toBe(true);

    await page.goto(teamBacklog);
    await expect(page.locator('.line:has-text("Renamed through Harbour")').first()).toBeAttached();
    await expect(page.locator('.line:has-text("Jira task to do")')).toHaveCount(0);
    await page.goto(`${DASHBOARD}backlog?team=all`);
    await expect(page.locator('.line:has-text("Renamed through Harbour")').first()).toBeAttached();
  });
});
