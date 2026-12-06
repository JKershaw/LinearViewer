// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { seedGitHubWorkspace, GITHUB_WORKSPACE_URL_KEY, GITHUB_REPO, githubDashboardUrl } from '../fixtures/github-harness.js';

// LIN-178: end-to-end proof of the GitHub Issues provider — the abstraction's
// first FOREIGN backend.
//
// Like the Local-provider spec, this rides NO `test-token` mock short-circuit.
// seedGitHubWorkspace() configures the registered `github` singleton with an
// in-memory fake GitHub backend (GitHub-REST-shaped data) and establishes a
// `provider: 'github'` workspace whose token is the repo slug. The dashboard
// therefore renders GitHub issues mapped into the canonical model via the real
// getProviderForWorkspace + getWorkspaceToken read seam — proving the canonical
// state model + provider contract survive GitHub's hostile schema (no subtasks,
// no estimates, repos-not-teams, binary open/closed state) with no network and
// no GitHub auth (OAuth/login is LIN-541).

const URL_KEY = GITHUB_WORKSPACE_URL_KEY;
const DASHBOARD = githubDashboardUrl(URL_KEY);

test.describe('GitHub provider (no test-token mock)', () => {
  test.beforeEach(async ({ page }) => {
    await seedGitHubWorkspace(page);
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');
  });

  test('dashboard renders the GitHub milestone (→ project) + issues from the fake backend', async ({ page }) => {
    // Milestone "Sprint 1" maps to a canonical project header, and the closed issue is counted on it (LIN-4024): backlog page.
    await page.goto(`${DASHBOARD}backlog`);
    await expect(page.locator('.project-header:has-text("Sprint 1")')).toBeVisible();
    await expect(page.locator('.line:has-text("GitHub shipped task")')).toHaveCount(0);
    await expect(page.locator('[data-testid="home-done-count"]').first()).toContainText('1 done');
    // The open issue is the top task (LIN-4117), so it is In Progress on Home, not in the project section.
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.line:has-text("GitHub open task")').first()).toBeAttached();
  });

  test('detail link is provider-aware: "View in GitHub Issues" (not Linear)', async ({ page }) => {
    // LIN-4119: the project's own "View in" link is on the backlog page (the open task is In Progress on Home, which
    // has no project section to carry it). render.js interpolates provider.ui.displayName ('GitHub Issues', LIN-702).
    await page.goto(`${DASHBOARD}backlog`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.detail-link', { hasText: 'View in GitHub Issues' }).first()).toBeAttached();
    await expect(page.locator('.detail-link', { hasText: 'Open in Linear' })).toHaveCount(0);
  });

  test('write round-trip: an issue created through provider.createIssue renders back', async ({ page }) => {
    // Create via the registered GitHub provider — NOT the proxy. This is the
    // write path the provider declares (capability write:true).
    const resp = await page.request.get('/test/github-create-issue?title=Created via GitHub provider');
    expect(resp.ok()).toBeTruthy();
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.issue.title).toBe('Created via GitHub provider');

    // Reload the dashboard — the read seam surfaces the freshly written issue.
    await page.goto(`${DASHBOARD}backlog`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.line:has-text("Created via GitHub provider")').first()).toBeAttached();
  });
});

// LIN-718: an installed repo with zero issues/milestones must still render its
// container (empty state), consistent with how Linear/Local render an empty
// project. The provider emits a per-repo container so a milestones-only model no
// longer yields nothing for an empty repo.
test.describe('GitHub provider — empty repo (LIN-718)', () => {
  test('a repo with zero issues/milestones still renders its container', async ({ page }) => {
    await seedGitHubWorkspace(page, { milestones: [], issues: [], labels: [] });
    await page.goto(`${githubDashboardUrl(GITHUB_WORKSPACE_URL_KEY)}backlog`);
    await page.waitForLoadState('networkidle');

    // The repo binding itself renders as a container header (named by slug)...
    await expect(page.locator(`.project-header:has-text("${GITHUB_REPO}")`)).toBeVisible();
    // ...with no issue rows inside it (empty state).
    await expect(page.locator('.line')).toHaveCount(0);
  });
});
