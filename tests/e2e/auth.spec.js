// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';

test.describe('Authentication Flow', () => {
  test.beforeEach(async ({ page }) => {
    // Clear any existing session
    await page.goto('/test/clear-session');
  });

  test('unauthenticated users see landing page', async ({ page }) => {
    await page.goto('/');

    // Should see landing page (has is-landing class on body)
    await expect(page.locator('body')).toHaveClass(/is-landing/);

    // The Harbour brand hero fronts the page with the Linear sign-in CTA
    // (LIN-726 moved sign-in out of the content tree into the hero).
    await expect(page.locator('[data-testid="landing-hero"]')).toBeVisible();
    await expect(page.locator('[data-testid="landing-cta-linear"]')).toBeVisible();
  });

  test('unauthenticated home offers hero sign-in but no authed chrome', async ({ page }) => {
    await page.goto('/');

    // LIN-1508: the homepage no longer renders the shared landing top bar — the
    // hero carries the sign-in CTA directly (the bar was pure duplication and is
    // kept only for the hero-less swipe/swim/ship previews). So sign-in is
    // reachable via the hero, and none of the authenticated-only chrome
    // (workspace/team selectors, reset, logout) — nor the top bar — is present.
    await expect(page.locator('[data-testid="landing-cta-linear"]')).toBeVisible();
    await expect(page.locator(SELECTORS.nav.rail)).toHaveCount(0);
    await expect(page.locator(SELECTORS.nav.publicBand)).toHaveCount(0);
    await expect(page.locator('[data-selector="workspace"]')).toHaveCount(0);
    await expect(page.locator('[data-selector="team"]')).toHaveCount(0);
    await expect(page.locator('.reset-view')).toHaveCount(0);
    await expect(page.locator('a.logout')).toHaveCount(0);
  });

  test('login link exists and points to auth endpoint', async ({ page }) => {
    await page.goto('/');

    // The Linear CTA in the hero is a plain, directly-visible button (LIN-726; a POST form since LIN-4682) —
    // no expand step, always reachable for keyboard/screen-reader users.
    const loginLink = page.locator('[data-testid="landing-cta-linear"]');
    await expect(loginLink).toBeVisible();
    // LIN-4682: the start is POST only, so the CTA is the one button of a form posting to it.
    await expect(page.locator('form[action="/auth/linear"] [data-testid="landing-cta-linear"]')).toHaveCount(1);
    await expect(loginLink).toContainText('Log in with Linear');

    // Reachable by keyboard (a real button, in the tab order).
    await loginLink.focus();
    await expect(loginLink).toBeFocused();
  });

  test('authenticated users see dashboard with navigation', async ({ page, workerUrlKey }) => {
    // Set up authenticated session
    await page.goto(`/test/set-session?urlKey=${workerUrlKey}`);
    await page.goto(`/workspace/${workerUrlKey}/`);

    // Should see dashboard (no is-landing class)
    await expect(page.locator('body')).not.toHaveClass(/is-landing/);

    // Should see the rail, Home marked (LIN-4563: Home sits in the frame)
    await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();
    await expect(page.locator(SELECTORS.nav.railMarked)).toHaveAttribute('data-place', 'home');
  });

  test('authenticated users see workspace selector', async ({ page, workerUrlKey }) => {
    await page.goto(`/test/set-session?urlKey=${workerUrlKey}`);
    await page.goto(`/workspace/${workerUrlKey}/`);

    // Should see workspace selector (LIN-4563: the rail's workspace button)
    await expect(page.locator(SELECTORS.nav.workspaceToggle)).toBeVisible();
    await expect(page.locator(SELECTORS.nav.workspaceName)).toHaveText('Test Workspace');
  });
});

test.describe('Logout Flow', () => {
  test.beforeEach(async ({ page, workerUrlKey }) => {
    // Set up authenticated session
    await page.goto(`/test/set-session?urlKey=${workerUrlKey}`);
  });

  test('Sign out destroys session and shows landing page', async ({ page, workerUrlKey }) => {
    await page.goto(`/workspace/${workerUrlKey}/settings/account`);

    // Verify we're authenticated (LIN-4566: Settings sits in the frame, whose rail is drawn only for a signed-in person)
    await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();

    // Click logout on settings page and wait for navigation
    await Promise.all([
      page.waitForURL('/'),
      page.click('[data-testid="settings-logout"]')
    ]);

    // Should be redirected to landing page
    await expect(page.locator('body')).toHaveClass(/is-landing/);
  });

  test('after logout, navigating to home shows landing page', async ({ page, workerUrlKey }) => {
    await page.goto(`/workspace/${workerUrlKey}/settings/account`);

    // Click logout on settings page and wait for redirect
    await Promise.all([
      page.waitForURL('/'),
      page.click('[data-testid="settings-logout"]')
    ]);

    // Navigate again to verify session is truly destroyed
    await page.goto('/');
    await expect(page.locator('body')).toHaveClass(/is-landing/);
  });
});
