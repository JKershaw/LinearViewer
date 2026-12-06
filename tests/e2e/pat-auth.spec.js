// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js'
import { SELECTORS } from '../helpers.js'

test.describe('PAT Authentication Mode', () => {
  // Bound per-test from the per-worker key so session + nav stay partition-aligned.
  let WORKSPACE_URL
  let SETTINGS_URL

  test.beforeEach(async ({ page, workerUrlKey }) => {
    WORKSPACE_URL = `/workspace/${workerUrlKey}/`
    SETTINGS_URL = `/workspace/${workerUrlKey}/settings/account`
    await page.goto(`/test/set-session?patMode=true&urlKey=${workerUrlKey}`)
  })

  test('PAT workspace: the rail\'s Add workspace opens the add page, which hides Linear but offers a blank workspace', async ({ page }) => {
    await page.goto(WORKSPACE_URL)
    await page.waitForLoadState('networkidle')

    // Open workspace dropdown (LIN-4563: Home's is the rail's workspace menu). LIN-4705: one add control.
    await page.locator(SELECTORS.nav.workspaceToggle).click()
    await expect(page.locator(SELECTORS.nav.workspaceMenu)).toBeVisible()
    await page.locator('[data-testid="rail-workspace-add"]').click()

    // /account answers a PAT session (LIN-4705; one with no account at all is pinned in tests/unit/account-home.test.js),
    // so the rail's link is never dead.
    await page.waitForURL('**/account#add-workspace')
    await expect(page.locator('#add-workspace')).toBeVisible()
    // The Linear choice should not be present: it would replace the token's own workspace. Jira's is not PAT-gated
    // (the shared Playwright webServer configures Jira for the whole run, LIN-2802).
    await expect(page.locator('[data-testid="account-home-add-linear"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="account-home-add-jira"]')).toBeVisible()
    // Local-workspace onboarding is auth-independent (LIN-377): it stays available even in PAT mode.
    await expect(page.locator('form[action="/workspace/new"]')).toHaveCount(1)
  })

  test('PAT workspace offers no remove control in Settings › Sources', async ({ page }) => {
    // LIN-4566: removing a workspace lives in Settings › Sources; a PAT session cannot remove its workspace
    await page.goto(SETTINGS_URL.replace(/account$/, 'sources'))
    await page.waitForLoadState('networkidle')

    await expect(page.locator('[data-testid="settings-workspace-remove"]')).toHaveCount(0)
  })

  test('settings page shows "refresh session" instead of "logout"', async ({ page }) => {
    await page.goto(SETTINGS_URL)
    await page.waitForLoadState('networkidle')

    const sessionLink = page.locator('form[action="/logout"] [data-testid="settings-logout"]')
    await expect(sessionLink).toBeVisible()
    await expect(sessionLink).toContainText('refresh session')
  })

  test('settings page shows PAT mode indicator', async ({ page }) => {
    await page.goto(SETTINGS_URL)
    await page.waitForLoadState('networkidle')

    await expect(page.locator('text=PAT mode')).toBeVisible()
  })

  test('dashboard renders normally in PAT mode', async ({ page }) => {
    await page.goto(`${WORKSPACE_URL}backlog`)
    await page.waitForLoadState('networkidle')

    // Should show projects from mock data
    await expect(page.locator('.project-header:has-text("Project Alpha")')).toBeVisible()
    await expect(page.locator('.project-header:has-text("Project Beta")')).toBeVisible()
  })
})
