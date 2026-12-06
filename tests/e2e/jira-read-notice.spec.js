// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { seedJiraWorkspace, defaultJiraSeed } from '../fixtures/jira-harness.js';

// LIN-4658: on a Jira site past Harbour's 2,000 in-progress cap, every page that draws tasks renders and says, in one
// notice (lib/components/read-notice.js), which lists were cut and whether your own tasks are all there. Before it the
// in-progress pass threw JiraInProgressCapExceededError and every one of these pages answered 500.
//
// The seed is the default Jira seed plus 2,001 in-progress tasks, all newer than the default seed's, so the fake's
// in-progress pass (lib/providers/jira/fake-client.js, cut at the provider's cap the way the real client is) is cut.
// Each test seeds its own fake (`own: true`): the default Jira fake is process-wide, and spec files run in parallel, so
// another file's reseed could swap it mid-test (web-routes Lesson, LIN-4637), and this seed must never reach theirs.

const PAST_CAP = 2001;

function pastCapSeed() {
  const project = defaultJiraSeed.projects[0];
  const base = Date.parse('2026-06-01T00:00:00.000Z');
  const filler = [];
  for (let i = 1; i <= PAST_CAP; i++) {
    filler.push({
      id: String(900000 + i), key: `${project.key}-${1000 + i}`,
      fields: {
        summary: `Running task ${i}`, description: null,
        status: { id: '102', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        project, created: '2026-05-01T00:00:00.000Z', updated: new Date(base + i * 60_000).toISOString(),
        duedate: null, resolutiondate: null, labels: [], assignee: null, parent: null,
      },
    });
  }
  return { ...defaultJiraSeed, issues: [...defaultJiraSeed.issues, ...filler] };
}

async function jiraRequests(page, urlKey) {
  const res = await page.request.get(`/test/jira-requests?urlKey=${encodeURIComponent(urlKey)}`);
  expect(res.ok()).toBe(true);
  return (await res.json()).count;
}

/** The notice names `in-progress` as cut, says the person's own open tasks are all there, and is not the old sentence. */
async function expectInProgressCutNotice(page) {
  const notice = page.getByTestId('read-notice');
  await expect(notice).toHaveCount(1);
  await expect(notice).toHaveAttribute('data-capped', /\bin-progress\b/);
  await expect(notice).toHaveAttribute('data-failed', '');
  await expect(notice.getByTestId('read-notice-cut').first()).toContainText('the 2,000 most recently updated in-progress tasks');
  await expect(notice.getByTestId('read-notice-mine')).toHaveText('⚠ Your own open tasks are all here.');
  await expect(notice.getByTestId('read-notice-failed')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('results cap');
}

test.describe('Jira past the 2,000 in-progress cap: every page renders with one notice (LIN-4658)', () => {
  let urlKey;
  let dashboard;
  test.beforeEach(async ({ page }) => {
    ({ urlKey, dashboard } = await seedJiraWorkspace(page, pastCapSeed(), { features: { ship: true, roadmap: true, shipJourney: true }, own: true }));
  });

  for (const [name, path] of [
    ['Home', ''],
    ['Backlog', 'backlog'],
    ['Search', `search?q=${encodeURIComponent('Running task')}`],
    ['Swipe', 'swipe'],
    ['Swim', 'swim'],
    ['Ship', 'ship'],
    ['Roadmap', 'roadmap'],
    ['Ship Journey', 'ship-journey'],
  ]) {
    test(`${name} renders 200 and names the cut in-progress list`, async ({ page }) => {
      const res = await page.goto(`${dashboard}${path}`);
      expect(res.status(), `${name} must render past the cap, not fail`).toBe(200);
      await expectInProgressCutNotice(page);
    });
  }

  test('a page served from the held copy keeps its notice', async ({ page }) => {
    await page.goto(dashboard);
    await page.waitForLoadState('networkidle');
    await expectInProgressCutNotice(page);
    const settled = await jiraRequests(page, urlKey);
    expect(settled, 'the counter saw the first load').toBeGreaterThan(0);

    // Home and Backlog read through the page copy (LIN-4648): the second load is served from it, with no Jira request.
    await page.goto(`${dashboard}backlog`);
    await page.goto(dashboard);
    await page.waitForLoadState('networkidle');
    expect(await jiraRequests(page, urlKey), 'served from the held copy').toBe(settled);
    await expectInProgressCutNotice(page);
  });

  test('/api/proxy/stack answers 200 with the lists added and its other fields unchanged', async ({ page }) => {
    const mint = await page.request.get(`/test/create-proxy-token?urlKey=${urlKey}&scope=read&label=lin-4658`);
    expect(mint.ok()).toBeTruthy();
    const { token } = await mint.json();
    const res = await page.request.get('/api/proxy/stack?limit=3', { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status()).toBe(200);
    const body = await res.json();
    // LIN-4680: the stack's titles and headlines are tracker text, so it carries the framing field too.
    expect(Object.keys(body).sort()).toEqual(['cappedTiers', 'failedTiers', 'tasks', 'total', 'truncated', 'untrustedText', 'view']);
    expect(body.truncated).toBe(true);
    expect(body.cappedTiers).toContain('in-progress');
    expect(body.failedTiers).toEqual([]);
    expect(body.tasks).toHaveLength(3);
    expect(body.view).toBe('full');
  });
});
