// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js'
import { seedWorkspaceOwnership } from '../fixtures/workspace-ownership.js'
import { SELECTORS, settings, revokeKeyInPlace, makeDispatcherKey } from '../helpers.js'

// Proof-of-pattern spec for LIN-215: brittle `:has-text()` / class / href
// selectors here are migrated to the stable `data-testid` selectors and page
// objects in `tests/helpers.js`. Seeding still rides the provider harness
// (`seedLocal`); navigation drives off the urlKey it returns, not a
// hard-coded literal (parallel-aware caller discipline for LIN-625).

// LIN-3846: Settings is a page per area; each test opens the area it is about.
test.describe('Settings Page', () => {
  let urlKey
  test.beforeEach(async ({ seedLocal }) => {
    ({ urlKey } = await seedLocal())
  })
  const openArea = async (page, area) => {
    await settings(page).gotoArea(urlKey, area)
    await page.waitForLoadState('networkidle')
  }

  test('renders the list of areas with a state for each, in two groups (LIN-3846)', async ({ page }) => {
    await page.goto(`/workspace/${urlKey}/settings`)
    // LIN-4566: Settings sits in the frame. Its one h1 is "Settings", and its list of areas sits beside the area in <main>.
    await expect(page.locator(SELECTORS.nav.heading)).toHaveText('Settings')
    const nav = page.getByTestId('settings-nav')
    await expect(nav).toBeVisible()
    await expect(page.locator(SELECTORS.nav.main).getByTestId('settings-nav')).toBeVisible()
    await expect(nav).toContainText('Workspace')
    await expect(nav).toContainText('You')
    for (const area of ['sources', 'models', 'running', 'agent-access', 'health', 'change-log', 'features', 'account']) {
      await expect(page.getByTestId(`settings-nav-${area}`)).toBeVisible()
      await expect(page.getByTestId(`settings-state-${area}`)).not.toBeEmpty()
    }
  })

  test('the rail reaches the other places, and marks Settings as where you are (LIN-4566)', async ({ page }) => {
    await openArea(page, 'account')
    // The cross-view links are the rail's places (LIN-4562; the old bar's switcher went with Settings' move onto the frame).
    await expect(page.locator(SELECTORS.nav.place('swipe'))).toBeVisible()
    await expect(page.locator(SELECTORS.nav.place('swim'))).toBeVisible()
    await expect(page.locator(SELECTORS.nav.railMarked)).toHaveCount(1)
    await expect(page.locator(SELECTORS.nav.railMarked)).toHaveAttribute('data-place', 'settings')
  })

  test('has Account section with logout', async ({ page }) => {
    await openArea(page, 'account')
    await expect(settings(page).section('account')).toBeVisible()
    const logoutLink = settings(page).logout()
    await expect(logoutLink).toBeVisible()
    await expect(logoutLink).toContainText('Sign out')
  })

  test('offers the email add affordance in the Account section (LIN-1892 S3-3)', async ({ page }) => {
    // The Playwright server runs the capture transport, so email sign-in is
    // available and a local (email-less) account is offered the link-mode add.
    await openArea(page, 'account')
    const add = page.getByTestId('settings-account-add-email')
    await expect(add).toBeVisible()
    await expect(add).toContainText('Add email')
    await expect(add).toHaveAttribute('href', /\/auth\/email\/register\?next=/)
  })

  test('shows the workspace button in the rail', async ({ page }) => {
    await openArea(page, 'account')
    await expect(page.locator(SELECTORS.nav.workspaceToggle)).toBeVisible()
    await expect(page.locator(SELECTORS.nav.workspaceName)).toHaveText('Local Workspace')
  })

  test('shows the AI usage KPI section (LIN-418)', async ({ page }) => {
    // No LLM calls in a fresh local workspace → empty state.
    await openArea(page, 'health')
    await expect(settings(page).section('ai-usage')).toContainText('none recorded yet')
  })

  test('toggling a feature flips its state', async ({ page }) => {
    // roadmap is off by default (LIN-3849: dispatch is no longer a switch). The
    // ● / ○ glyphs make the assertion robust against feature description text
    // that merely contains "on"/"off".
    await openArea(page, 'features')
    await expect(settings(page).toggle('roadmap')).toContainText('○ off')

    await settings(page).toggleFeature('roadmap')
    await page.waitForLoadState('networkidle')

    await expect(settings(page).toggle('roadmap')).toContainText('● on')
  })
})

// LIN-1892 S3-3 / G3 (round-3): the Settings email surface is threaded from the
// REAL route (`server.js` `accountEmails`) to the rendered page — not passed in
// by hand at store+renderer level. The Playwright server runs the capture
// transport, so a real email sign-in gives the account an email identity; the
// /test local harness then attaches a workspace to that SAME live account
// (`establishAccount` links the local identity onto the existing accountId).
// This is the test the `accountEmails: []` mutant must fail.
test.describe('Settings account email threading (LIN-1892 S3-3, G3)', () => {
  test('an account holding an email shows it in Settings and offers no add link', async ({ page, request, seedLocal }) => {
    const email = `settings-g3-${Date.now()}@example.test`;

    // Sign in by email on the capture transport → an email-only account P.
    await page.goto('/auth/email');
    await page.getByTestId('email-signin-address').fill(email);
    await page.getByTestId('email-signin-submit').click();
    await expect(page.getByTestId('email-check-inbox')).toBeVisible();
    const outbox = await request.get(`/test/email-outbox?to=${encodeURIComponent(email)}`);
    expect(outbox.status()).toBe(200);
    const message = await outbox.json();
    const link = message.text.match(/https?:\/\/[^\s]+\/auth\/email\/confirm\?t=[A-Za-z0-9_-]+/)[0];
    await page.goto(link);
    await page.getByTestId('email-confirm-submit').click();
    await expect(page).toHaveURL(/\/account$/);

    // Give the SAME account a workspace: the local harness links its local
    // identity onto the live accountId rather than replacing the account.
    const { urlKey } = await seedLocal();

    await page.goto(`/workspace/${urlKey}/settings/account`);
    await expect(page.getByTestId('settings-account-emails')).toContainText(email);
    await expect(page.getByTestId('settings-account-add-email')).toHaveCount(0);
  });
})

// LIN-4698: the Simple Dispatcher key is made, listed and revoked in Settings › Taking work, beside the Claude Code
// runner and apart from agent keys. The Dispatch page only points there.
test.describe('Simple Dispatcher key (Settings › Taking work)', () => {
  test.beforeEach(async ({ page, seedLocal, localWorkerUrlKey }) => {
    await page.goto(`/test/clear-dispatch-tokens?urlKey=${localWorkerUrlKey}`)
    await seedLocal(undefined, { runnerKey: true })
    // LIN-3137 J5: the mint is owner-only — seed the owner edge explicitly.
    await seedWorkspaceOwnership(page, localWorkerUrlKey)
  })

  const keyRows = (page) => page.locator(SELECTORS.settings.dispatcherKeys)
  const openArea = async (page, localWorkerUrlKey) => {
    await page.goto(`/workspace/${localWorkerUrlKey}/settings/taking-work`)
    await page.waitForLoadState('networkidle')
  }

  test('the Dispatch page points at Taking work and carries no key form', async ({ page, localWorkerUrlKey }) => {
    await page.goto(`/workspace/${localWorkerUrlKey}/dispatch`)
    await expect(page.locator(SELECTORS.dispatchSection('taking-work'))).toBeVisible()
    await expect(page.locator('#create-token-form')).toHaveCount(0)
    await expect(page.locator(SELECTORS.settings.keyRows)).toHaveCount(0)
    await page.getByTestId('dispatch-taking-work-link').click()
    await expect(page).toHaveURL(new RegExp(`/workspace/${localWorkerUrlKey}/settings/taking-work$`))
    await expect(keyRows(page)).toHaveCount(0)
  })

  test('the form names the key "Simple Dispatcher" and says where it goes', async ({ page, localWorkerUrlKey }) => {
    await openArea(page, localWorkerUrlKey)
    await page.getByTestId('settings-dispatcher-new').locator(':scope > summary').click()
    await expect(page.getByTestId('settings-dispatcher-label')).toHaveValue('Simple Dispatcher')
    await expect(page.getByTestId('settings-dispatcher-form')).toContainText('workspaces.json')
    await expect(page.getByTestId('settings-dispatcher-submit')).toBeVisible()
  })

  test('the key is shown once, with a copy button and its dated expiry', async ({ page, localWorkerUrlKey }) => {
    const token = await makeDispatcherKey(page, localWorkerUrlKey, 'my-test-token')
    expect(token).toMatch(/^hbd_/)
    await expect(page.getByTestId('settings-dispatcher-copy')).toHaveText('copy')
    // LIN-3618 kept: the one-time display shows the expiry from the 201 body ('never expires' also contains 'expires').
    await expect(page.getByTestId('settings-dispatcher-expiry')).toContainText('It expires')
    await expect(page.getByTestId('settings-dispatcher-expiry')).not.toContainText('never expires')
    await expect(page.getByTestId('settings-dispatcher-submit')).toBeHidden()
  })

  test('a made key is listed with its name, a 90-day expiry and "never used"; not under Agent access', async ({ page, localWorkerUrlKey }) => {
    await makeDispatcherKey(page, localWorkerUrlKey, 'listed-token')
    await openArea(page, localWorkerUrlKey)
    await expect(keyRows(page)).toHaveCount(1)
    await expect(page.getByTestId('settings-dispatcher-status')).toHaveText('Key made, not used yet')
    await keyRows(page).locator(':scope > summary').click()
    await expect(keyRows(page)).toContainText('listed-token')
    await expect(keyRows(page)).toContainText('Simple Dispatcher key')
    await expect(keyRows(page)).toContainText(/expires in \d+d/)
    await expect(keyRows(page)).toContainText('never used')
    await page.goto(`/workspace/${localWorkerUrlKey}/settings/agent-access`)
    await expect(page.getByTestId('settings-key-dispatch')).toHaveCount(0)
  })

  test('can revoke a key', async ({ page, localWorkerUrlKey }) => {
    await makeDispatcherKey(page, localWorkerUrlKey, 'to-revoke')
    await openArea(page, localWorkerUrlKey)
    await expect(keyRows(page)).toHaveCount(1)
    await revokeKeyInPlace(keyRows(page))
    await expect(keyRows(page)).toHaveCount(0)
    await expect(page.getByTestId('settings-dispatcher-status')).toHaveText('No key yet')
  })

  test('shows multiple keys', async ({ page, localWorkerUrlKey }) => {
    await makeDispatcherKey(page, localWorkerUrlKey, 'token-one')
    await makeDispatcherKey(page, localWorkerUrlKey, 'token-two')
    await openArea(page, localWorkerUrlKey)
    await expect(keyRows(page)).toHaveCount(2)
  })
})

test.describe('Token API Integration', () => {
  test.beforeEach(async ({ page, seedLocal, localWorkerUrlKey }) => {
    await page.goto(`/test/clear-dispatch-tokens?urlKey=${localWorkerUrlKey}`)
    await seedLocal(undefined, { runnerKey: true })
  })

  test('created token works with consumer API', async ({ page, request, localWorkerUrlKey }) => {
    await seedWorkspaceOwnership(page, localWorkerUrlKey)
    const tokenValue = await makeDispatcherKey(page, localWorkerUrlKey, 'api-test')

    // Use token with consumer API
    const response = await request.get('/api/dispatch/poll', {
      headers: { 'Authorization': `Bearer ${tokenValue}` }
    })
    expect(response.status()).toBe(200)
  })

  test('revoked token stops working', async ({ page, request, localWorkerUrlKey }) => {
    await seedWorkspaceOwnership(page, localWorkerUrlKey)
    const tokenValue = await makeDispatcherKey(page, localWorkerUrlKey)

    // The key is listed in Settings › Taking work (LIN-4698)
    await page.goto(`/workspace/${localWorkerUrlKey}/settings/taking-work`)
    await page.waitForLoadState('networkidle')
    const row = page.locator(SELECTORS.settings.dispatcherKeys)
    await expect(row).toBeVisible()

    // Verify it works
    let response = await request.get('/api/dispatch/poll', {
      headers: { 'Authorization': `Bearer ${tokenValue}` }
    })
    expect(response.status()).toBe(200)

    // Revoke via UI (the button is inside the opened row; the owner may revoke a Simple Dispatcher key)
    await revokeKeyInPlace(row)

    // Wait for revoke to complete
    await expect(row).toHaveCount(0)

    // Verify it no longer works
    response = await request.get('/api/dispatch/poll', {
      headers: { 'Authorization': `Bearer ${tokenValue}` }
    })
    expect(response.status()).toBe(401)
  })
})
