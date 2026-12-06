// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';

test.describe('Landing Swim Page (/swim)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/swim');
    await page.waitForLoadState('networkidle');
  });

  test('renders swim page for unauthenticated users', async ({ page }) => {
    await expect(page.locator('.swim-settings-toggle')).toBeVisible();
    await expect(page.locator('#swim-lanes')).toBeVisible();
    // Flow is the default layout — the landing preview renders the flow grid
    await expect(page.locator('.swim-flow')).toBeVisible();
    await expect(page.locator('.swim-box').first()).toBeVisible();
  });

  test('shows landing nav with Sign in link', async ({ page }) => {
    // LIN-1890 N4: `nav .login` is shared by every landing sign-in CTA (Linear,
    // GitHub, and now Jira), so it is ambiguous under Playwright strict mode as
    // soon as a second one renders. Name the Linear CTA by its own testid.
    await expect(page.locator('[data-testid="nav-login-linear"]')).toBeVisible();
    await expect(page.locator('[data-testid="nav-login-linear"]').locator('xpath=ancestor::form[1]')).toHaveAttribute('action', '/auth/linear');
    // LIN-1890 close-out, ledger item 3 — see the identical note in
    // landing-swipe.spec.js: E4's approved nav assertion, landed in the polarity
    // this (Jira-CONFIGURED) server actually has.
    await expect(page.locator('[data-testid="nav-login-jira"]')).toBeVisible();
    await expect(page.locator('[data-testid="nav-login-jira"]').locator('xpath=ancestor::form[1]')).toHaveAttribute('action', '/auth/jira/oauth?mode=new');
    // LIN-1892 (G2): the email CTA, gated on isEmailSignInAvailable(), which the
    // Playwright server's EMAIL_TRANSPORT=capture turns on.
    await expect(page.locator('[data-testid="nav-login-email"]')).toBeVisible();
    await expect(page.locator('[data-testid="nav-login-email"]')).toHaveAttribute('href', '/auth/email');
    // LIN-4564: the preview sits in the public frame; its band's way back leads to Harbour's front page.
    await expect(page.locator(SELECTORS.nav.back)).toHaveAttribute('href', '/');
  });

  test('does not show workspace selector in nav', async ({ page }) => {
    await expect(page.locator('.nav-item[data-selector="workspace"]')).not.toBeVisible();
  });

  test('displays boxes with LV identifiers from landing data', async ({ page }) => {
    const box = page.locator('.swim-box').first();
    await expect(box).toBeVisible();
    const id = await box.locator('.swim-box-id').textContent();
    expect(id).toMatch(/^LV-\d+$/);
  });

  test('settings panel toggles open and closed', async ({ page }) => {
    const body = page.locator('.swim-settings-body');
    const toggle = page.locator('.swim-settings-toggle');

    await expect(body).toHaveClass(/hidden/);
    await toggle.click();
    await expect(body).not.toHaveClass(/hidden/);
    await toggle.click();
    await expect(body).toHaveClass(/hidden/);
  });

  test('grouping select has expected options', async ({ page }) => {
    await page.locator('.swim-settings-toggle').click();
    const options = await page.locator('#swim-grouping option').allTextContents();
    expect(options).toContain('Dependency chains');
    expect(options).toContain('By project');
    expect(options).toContain('By assignee');
    expect(options).toContain('By status');
  });

  test('says under its title that it shows sample tasks (LIN-3995)', async ({ page }) => {
    await expect(page.locator(`${SELECTORS.nav.main} .page-header__subtitle`)).toHaveText('Sample tasks, not a workspace. Sign in to see yours.');
    // LIN-4564: the preview sits in the public frame; its band's way back leads to Harbour's front page.
    await expect(page.locator(SELECTORS.nav.back)).toHaveText('← Harbour');
    await expect(page.locator(SELECTORS.nav.back)).toHaveAttribute('href', '/');
  });

  // LIN-4564: the preview sits in the public frame, whose footer is the same on every page (the previews row is gone;
  // the landing page links both previews from its swim section, LIN-4568).
  test('the footer is the frame\'s, the same on every page', async ({ page }) => {
    await expect(page.locator(SELECTORS.nav.footer)).toBeVisible();
    await expect(page.locator('[data-testid="frame-footer-library"]')).toBeVisible();
    await expect(page).toHaveTitle('Swim · Harbour');
  });

  test('popover appears when clicking a swim box', async ({ page }) => {
    await page.locator('.swim-box').first().click();
    await expect(page.locator('#swim-popover')).not.toHaveClass(/hidden/);
    await expect(page.locator('#swim-popover-id')).toBeVisible();
    await expect(page.locator('#swim-popover-title')).toBeVisible();
  });

  test('popover closes when close button is clicked', async ({ page }) => {
    await page.locator('.swim-box').first().click();
    await expect(page.locator('#swim-popover')).not.toHaveClass(/hidden/);
    await page.locator('#swim-popover-close').click();
    await expect(page.locator('#swim-popover')).toHaveClass(/hidden/);
  });

  test('authenticated users are redirected to workspace swim', async ({ page, seedLocal }) => {
    await seedLocal();
    await page.goto('/swim');
    await expect(page).toHaveURL(/\/workspace\/.+\/swim/);
  });
});
