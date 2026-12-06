// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { assigneeFilterLocalSeed, localSeedId } from '../fixtures/local-harness.js';
import { seedGitHubWorkspace, githubDashboardUrl } from '../fixtures/github-harness.js';

// LIN-2529: end-to-end proof that the dashboard assignee selector actually
// works over real data — the point Session B's server (LIN-2525/2526) and
// navbar (LIN-2527) plumbing finally gets wired into a live render
// (renderPage -> renderNavBar) and client click handling (LIN-2528) reaches.
//
// Local provider (assigneeFilterLocalSeed, LIN-2529 F7): local.viewer()
// returns the synthetic { name: 'Local User' } constant regardless of what's
// seeded, and the local provider's assignee field is an unvalidated
// passthrough — so `me` only exercises anything if an issue is actually
// seeded assignee: { name: 'Local User' }, which this fixture does.

// LIN-4024: Home holds the Backlog and a started parent's unstarted children behind folds. The filter's rows are
// there when the folds open, so these specs open them the way a person does, then assert the same rows.
async function openFolds(page, parentIdentifier = 'FILT-3') {
  const backlog = page.locator('[data-testid="home-fold-backlog"]');
  if (await backlog.count()) {
    await backlog.first().click();
    await expect(page.locator('[data-testid="home-fold-backlog"]')).toHaveCount(0);
  }
  const parent = page.locator(`.running-section .line[data-identifier="${parentIdentifier}"]`);
  if (await parent.count()) {
    await parent.click();
    const more = page.locator('.running-section [data-home-fetch="more-of-parent"]').first();
    if (await more.count()) {
      await more.click();
      await expect(page.locator('.running-section [data-home-fetch="more-of-parent"]')).toHaveCount(0);
    }
  }
}

test.describe('LIN-2529 — assignee filter (local provider, real `me` match)', () => {
  test.beforeEach(async ({ page, seedLocal, localWorkerUrlKey }) => {
    await seedLocal(assigneeFilterLocalSeed(localWorkerUrlKey));
    await page.goto(`/workspace/${localWorkerUrlKey}/`);
    await page.waitForLoadState('networkidle');
  });

  test('the assignee selector renders, populated from the loaded issue set, `all` default, `me` present (local supports viewer)', async ({ page }) => {
    await expect(page.locator('#assignee-toggle')).toBeVisible();
    await expect(page.locator('#assignee-toggle')).toHaveText('all');

    await expect(page.locator('#assignee-options .nav-option[data-assignee="all"]')).toHaveClass(/selected/);
    await expect(page.locator('#assignee-options .nav-option[data-assignee="me"]')).toHaveCount(1);
    await expect(page.locator('#assignee-options .nav-option[data-assignee="Local User"]')).toHaveCount(1);
    await expect(page.locator('#assignee-options .nav-option[data-assignee="Other User"]')).toHaveCount(1);
  });

  test('choosing `me` from the panel navigates to ?assignee=me and stays on the dashboard', async ({ page, localWorkerUrlKey }) => {
    await page.locator('#assignee-toggle').click();
    await page.locator('#assignee-options .nav-option[data-assignee="me"]').click();

    await expect(page).toHaveURL(new RegExp(`/workspace/${localWorkerUrlKey}/\\?assignee=me$`));
    await expect(page.locator('#assignee-toggle')).toHaveText('me');
    await expect(page.locator('#assignee-options .nav-option[data-assignee="me"]')).toHaveClass(/selected/);
  });

  test('?assignee=me keeps a matched sub-issue\'s unmatched parent in place (ancestor context) and excludes unrelated assignees', async ({ page, localWorkerUrlKey }) => {
    await page.goto(`/workspace/${localWorkerUrlKey}/backlog?assignee=me`);
    await page.waitForLoadState('networkidle');
    await openFolds(page);

    // The unassigned parent is pulled in as ancestor context for its matched
    // child, in the PROJECT tree specifically (scoped past the separate Recent
    // Activity feed, which also surfaces newly-created issues by title and
    // would otherwise make these text locators ambiguous/strict-mode-fail).
    await expect(page.locator('.line[data-section="project"][data-identifier="FILT-1"]')).toBeVisible();
    // FILT-2 is nested under FILT-1 (depth 1) — attached but collapsed until
    // the parent is expanded, same convention as dashboard.spec.js's child-task
    // assertion.
    await expect(page.locator('.line[data-section="project"][data-identifier="FILT-2"]')).toBeAttached();

    // An unrelated assignee's issue, and an issue with no relation to any
    // match, are both excluded from the project tree.
    await expect(page.locator('.line[data-section="project"][data-identifier="FILT-5"]')).toHaveCount(0);
    await expect(page.locator('.line[data-section="project"][data-identifier="FILT-6"]')).toHaveCount(0);
  });

  test('?assignee=me — In Progress keeps a matched parent, and its unstarted subtask (the top task) shows under it', async ({ page, localWorkerUrlKey }) => {
    await page.goto(`/workspace/${localWorkerUrlKey}/?assignee=me`);
    await page.waitForLoadState('networkidle');

    // The matched in-progress parent reaches the In Progress section. Its unstarted subtask is the top task (LIN-4117),
    // so it is In Progress under the parent, hidden until the parent opens, rather than folded behind "show 1 more".
    await expect(page.locator('.running-items .line')).toHaveCount(2);
    await expect(page.locator('.running-items .line:has-text("Assigned in-progress parent")')).toBeVisible();

    await page.locator('.running-items .line:has-text("Assigned in-progress parent")').click();
    const childLine = page.locator('.running-items .line:has-text("Unassigned in-progress subtask")');
    await expect(childLine).toHaveCount(1);
    const childNode = page.locator(`.running-items .node[data-id="${localSeedId(localWorkerUrlKey, 'filter-ip-child')}"]`);
    await expect(childNode).not.toHaveClass(/hidden/);
  });

  test('?assignee=all shows every issue, unfiltered (both sentinels behave identically to absent)', async ({ page, localWorkerUrlKey }) => {
    await page.goto(`/workspace/${localWorkerUrlKey}/?assignee=all`);
    await page.waitForLoadState('networkidle');
    await openFolds(page);

    for (const identifier of ['FILT-1', 'FILT-2', 'FILT-3', 'FILT-5', 'FILT-6']) {
      await expect(page.locator(`.line[data-identifier="${identifier}"]`).first()).toBeAttached();
    }
  });
});

// LIN-2550 — an assignee filter that matches nothing degrades to the full
// board (deliberate: John's ruling is show the board, not an empty page), and
// the selector must degrade WITH it rather than keep asserting a filter the
// render never applied. Reachable by ordinary clicking: buildFilterUrl carries
// `?assignee=` across a team change, so picking a team the selected person has
// no issues in strands a name that matches nothing.
//
// The first test here is also LIN-2516's ledger item L3: degrade path 3 — an
// unmatched resolved name renders the FULL board rather than an empty one —
// was pinned by regex only (`lin-2526`), never locked behaviourally. All six
// FILT-* lines rendering under `?assignee=Nobody` is that behavioural lock.
test.describe('LIN-2550 — an unmatched assignee degrades the board AND the label', () => {
  test.beforeEach(async ({ page, seedLocal, localWorkerUrlKey }) => {
    await seedLocal(assigneeFilterLocalSeed(localWorkerUrlKey));
    await page.goto(`/workspace/${localWorkerUrlKey}/?assignee=Nobody`);
    await page.waitForLoadState('networkidle');
  });

  test('L3 (LIN-2516 ledger): ?assignee=Nobody renders the FULL board — every seeded FILT-* line', async ({ page }) => {
    await openFolds(page);
    for (const identifier of ['FILT-1', 'FILT-2', 'FILT-3', 'FILT-4', 'FILT-5', 'FILT-6']) {
      await expect(page.locator(`.line[data-identifier="${identifier}"]`).first()).toBeAttached();
    }
  });

  test('the selector reads `all`, not the unapplied name', async ({ page }) => {
    await expect(page.locator('#assignee-toggle')).toHaveText('all');
  });

  test('the `all` option is the one marked selected, and no phantom row is minted for the unmatched name', async ({ page }) => {
    await expect(page.locator('#assignee-options .nav-option[data-assignee="all"]')).toHaveClass(/selected/);
    await expect(page.locator('#assignee-options .nav-option.selected')).toHaveCount(1);
    await expect(page.locator('#assignee-options .nav-option[data-assignee="Nobody"]')).toHaveCount(0);
  });

  test('control: a name that DOES match still filters and still labels itself', async ({ page, localWorkerUrlKey }) => {
    await page.goto(`/workspace/${localWorkerUrlKey}/?assignee=Other%20User`);
    await page.waitForLoadState('networkidle');

    await expect(page.locator('#assignee-toggle')).toHaveText('Other User');
    await expect(page.locator('#assignee-options .nav-option[data-assignee="Other User"]')).toHaveClass(/selected/);
    // FILT-5 is Other User's; FILT-6 is unrelated and unassigned, so a genuinely
    // applied filter drops it — the observable difference from the degrade above.
    await openFolds(page);
    await expect(page.locator('.line[data-identifier="FILT-5"]').first()).toBeAttached();
    await expect(page.locator('.line[data-identifier="FILT-6"]')).toHaveCount(0);
  });
});

// LIN-4643 — the chosen assignee is remembered per person per workspace, like the team filter: a bare Home or Backlog
// URL (a new tab, the rail link, the next day) applies it until the person picks again. `all` clears it. The seed
// reset (/test/set-local-session) clears it, so each test starts unfiltered.
test.describe('LIN-4643 — the assignee choice is remembered', () => {
  test.beforeEach(async ({ page, seedLocal, localWorkerUrlKey }) => {
    await seedLocal(assigneeFilterLocalSeed(localWorkerUrlKey));
    await page.goto(`/workspace/${localWorkerUrlKey}/`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('#assignee-toggle')).toHaveText('all');
  });

  async function pick(page, assignee) {
    await page.locator('#assignee-toggle').click();
    await page.locator(`#assignee-options .nav-option[data-assignee="${assignee}"]`).click();
    await page.waitForLoadState('networkidle');
  }

  async function bare(page, path) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
  }

  test('a name picked on Home is applied again on a bare Home URL, rows and selector', async ({ page, localWorkerUrlKey }) => {
    await pick(page, 'Other User');
    await bare(page, `/workspace/${localWorkerUrlKey}/`);
    await expect(page.locator('#assignee-toggle')).toHaveText('Other User');
    await expect(page.locator('#assignee-options .nav-option[data-assignee="Other User"]')).toHaveClass(/selected/);
    // The Backlog fold is fetched from the bare URL (/api/home-rows): it filters as the page does.
    await openFolds(page);
    await expect(page.locator('.line[data-identifier="FILT-5"]').first()).toBeAttached();
    await expect(page.locator('.line[data-identifier="FILT-6"]')).toHaveCount(0);
  });

  test('a name picked on Backlog is applied on a bare Backlog URL', async ({ page, localWorkerUrlKey }) => {
    await bare(page, `/workspace/${localWorkerUrlKey}/backlog`);
    await openFolds(page);
    // Control: unfiltered, Backlog lists FILT-6 (an unassigned Backlog-state task).
    await expect(page.locator('.line[data-section="project"][data-identifier="FILT-6"]')).toBeAttached();
    await pick(page, 'Other User');
    await bare(page, `/workspace/${localWorkerUrlKey}/backlog`);
    await expect(page.locator('#assignee-toggle')).toHaveText('Other User');
    await openFolds(page);
    // Other User's one task (FILT-5, Todo) is Home's Up next, not a Backlog row; the filter shows as FILT-6 gone.
    await expect(page.locator('.line[data-section="project"][data-identifier="FILT-6"]')).toHaveCount(0);
  });

  test('`me` is remembered and applied on a bare load', async ({ page, localWorkerUrlKey }) => {
    await pick(page, 'me');
    await bare(page, `/workspace/${localWorkerUrlKey}/backlog`);
    await expect(page.locator('#assignee-toggle')).toHaveText('me');
    await openFolds(page);
    await expect(page.locator('.line[data-section="project"][data-identifier="FILT-5"]')).toHaveCount(0);
  });

  test('`all` clears it: a later bare load is unfiltered', async ({ page, localWorkerUrlKey }) => {
    await pick(page, 'Other User');
    await pick(page, 'all');
    await bare(page, `/workspace/${localWorkerUrlKey}/`);
    await expect(page.locator('#assignee-toggle')).toHaveText('all');
    await openFolds(page);
    for (const identifier of ['FILT-5', 'FILT-6']) {
      await expect(page.locator(`.line[data-identifier="${identifier}"]`).first()).toBeAttached();
    }
  });

  // The local provider has no teams, so the team half is the unit witness's (lin-4643-remembered-assignee-store): here,
  // a load that also persists a team does not lose the assignee written beside it.
  test('a load carrying ?team= and ?assignee= keeps the assignee', async ({ page, localWorkerUrlKey }) => {
    await bare(page, `/workspace/${localWorkerUrlKey}/?team=11111111-1111-4111-8111-111111111111&assignee=Other%20User`);
    await bare(page, `/workspace/${localWorkerUrlKey}/`);
    await expect(page.locator('#assignee-toggle')).toHaveText('Other User');
  });
});

// LIN-2529 AC2: a second spec on a provider that offers no Me, confirming the
// `me` row is absent — proving the absence is gated on canFilterByMe, not on
// an empty assignees list (GitHub issue #1 carries assignee: {login:'octocat'},
// which the provider maps to canonical assignee.name — so `availableAssignees`
// is genuinely non-empty here; only `me` is gated off). Since LIN-3092 GitHub
// supports viewer, but its viewer is the App's bot (viewerIsSignedInPerson:
// false), so canFilterByMeFor still offers no Me.
test.describe('LIN-2529 — `me` row absent on a provider whose viewer is not a person (GitHub)', () => {
  test('the assignee selector renders with real data but no `me` row', async ({ page }) => {
    await seedGitHubWorkspace(page);
    await page.goto(githubDashboardUrl());
    await page.waitForLoadState('networkidle');

    await expect(page.locator('#assignee-toggle')).toBeVisible();
    await expect(page.locator('#assignee-options .nav-option[data-assignee="octocat"]')).toHaveCount(1);
    await expect(page.locator('#assignee-options .nav-option[data-assignee="me"]')).toHaveCount(0);
  });
});
