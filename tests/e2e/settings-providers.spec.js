// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js'
import { SELECTORS } from '../helpers.js'

// Provider-management section on the settings page (LIN-634). Rides the local
// provider harness (`seedLocal`) so the workspace has a REAL `local` binding to
// inspect/remove/refresh — navigation drives off the urlKey seedLocal returns
// (parallel-aware caller discipline, LIN-625).

// LIN-3890: a source row opens in place (its make-active, test and remove actions sit in its
// body), and so does the remove ask inside it. Open one only if it is still closed.
async function openInPlace(summaryOwner) {
  const open = await summaryOwner.evaluate((el) => el.open)
  if (!open) await summaryOwner.locator(':scope > summary').click()
}

test.describe('Settings — Providers section (LIN-634)', () => {
  let urlKey

  test.beforeEach(async ({ page, seedLocal }) => {
    ({ urlKey } = await seedLocal())
    await page.goto(`/workspace/${urlKey}/settings/sources`)
    await page.waitForLoadState('networkidle')
  })

  test('renders the Providers section with the workspace binding', async ({ page }) => {
    await expect(page.locator('[data-testid="settings-section-providers"]')).toBeVisible()
    const binding = page.locator('[data-testid="settings-provider-binding"][data-provider="local"]')
    await expect(binding).toBeVisible()
    // Local token is the partition key, not a masked secret.
    await expect(binding).toContainText('(partition key)')
    // Active marker present for the sole binding.
    await expect(binding.locator(SELECTORS.settings.providerActive)).toBeVisible()
  })

  // The E2E server runs with NO GitHub env configured, so the add affordance is
  // honestly disabled — not a live button that would 503/hang on click. This is the
  // end-to-end proof of LIN-761 root cause C (the settings promise must match what
  // /auth/github can deliver). The live-when-configured path is covered by the
  // render-settings unit tests (githubEnabled: true).
  // LIN-3890 outcome 1: Sources lists only the sources this server can add, so an unconfigured
  // GitHub source is absent (it was a blocked row before). Jira, which GitHub's flag does not
  // gate, stays listed.
  test('lists no GitHub add source when GitHub is unconfigured (LIN-761, LIN-3890)', async ({ page }) => {
    await expect(page.locator('[data-testid="settings-provider-add-github"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="settings-section-providers-add"]')).not.toContainText('not configured on this server')
    await expect(page.locator('[data-testid="settings-provider-add-jira"]')).toBeVisible()
  })

  // LIN-4705: Sources only adds a tracker to the workspace you are in. Linear's add makes a separate workspace, so it
  // has no row; the group points to Add a workspace for that.
  test('lists no Linear row, and points to Add a workspace for a new one (LIN-4705)', async ({ page }) => {
    await expect(page.locator('[data-testid="settings-provider-add-linear"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="settings-section-providers-add-title"]')).toHaveText(/^Add a tracker to /)
    const pointer = page.locator('[data-testid="settings-new-workspace-link"]')
    await expect(pointer).toHaveAttribute('href', '/account#add-workspace')
    await pointer.click()
    await page.waitForURL('**/account#add-workspace')
    await expect(page.locator('#add-workspace')).toBeVisible()
  })

  // LIN-1885 Phase 1: Jira's add flow needs no GITHUB_* config (it is its own
  // API-token Basic-auth flow, unrelated to the GitHub App), so it is live
  // regardless of the GitHub-unconfigured environment this suite runs under —
  // unlike the two GitHub rows above.
  test('offers a LIVE Jira add-source affordance (LIN-1885)', async ({ page }) => {
    const jiraAdd = page.locator('[data-testid="settings-provider-add-jira"]')
    await expect(jiraAdd).toBeVisible()
    await expect(jiraAdd).toContainText('Jira')
    await expect(jiraAdd).not.toHaveClass(/provider-add-blocked/)
    // LIN-1887 Step 9 (D5): Jira now has TWO auth shapes, so the row offers an
    // explicit choice rather than a single button. The ROW stays enabled either
    // way — Basic needs no server config, so gating the row on Jira OAuth config
    // would disable an add path validated in production on 2026-08-07.
    await expect(jiraAdd.locator('button')).toHaveCount(2)
  })

  // LIN-1887 Step 9 — the finding this step exists to close: without it, Steps
  // 3-8 land a complete OAuth flow reachable ONLY by typing /auth/jira/oauth
  // into the address bar. This is the assertion whose absence WAS the finding.
  //
  // It stops at Harbour's own redirect to the Atlassian consent URL and contacts
  // nothing: `isJiraOAuthConfigured` is a presence check, so the placeholder
  // JIRA_* vars in playwright.config.js are enough to prove reachability. What
  // happens after that redirect is Atlassian's, not this spec's (see the
  // "Runtime contract" in lib/providers/jira/oauth.js for what was seen live).
  test('the Jira OAuth option is reachable from Settings without a hand-typed URL (LIN-1887)', async ({ page }) => {
    const oauthBtn = page.locator('[data-testid="settings-provider-add-btn-jira-oauth"]')
    await expect(oauthBtn).toBeVisible()
    const oauthForm = oauthBtn.locator('xpath=ancestor::form')
    await expect(oauthForm.locator('input[name="authType"]')).toHaveValue('oauth')

    // Follow the redirect chain through the request API rather than navigating,
    // so the run never leaves localhost.
    const addRes = await page.request.post(`/workspace/${urlKey}/settings/providers/add`, {
      form: { provider: 'jira', authType: 'oauth' },
      maxRedirects: 0,
    })
    expect(addRes.status()).toBe(307) // LIN-4682: a 307, so the browser re-POSTs to the POST-only start
    // LIN-1890 E1: `mode=add-source` is now EXPLICIT. The route's default became
    // `new` (the landing "Continue with Jira" entry), so an add-source caller
    // that omitted it would mint a SECOND workspace instead of binding onto this
    // one. Asserting the literal URL here is what pins that.
    expect(addRes.headers()['location']).toBe(`/auth/jira/oauth?mode=add-source&workspace=${urlKey}`)

    const beginRes = await page.request.post(`/auth/jira/oauth?mode=add-source&workspace=${urlKey}`, { maxRedirects: 0 })
    expect(beginRes.status()).toBe(302)
    const consent = new URL(beginRes.headers()['location'])
    expect(consent.origin).toBe('https://auth.atlassian.com')
    expect(consent.searchParams.get('scope')).toBe('read:jira-work write:jira-work read:jira-user offline_access')
  })

  test('the Basic add path is unchanged by the OAuth option (LIN-1887 D5)', async ({ page }) => {
    // D5's whole reason for an explicit choice: the production-validated Basic
    // add must behave exactly as it did before this ticket.
    const basicRes = await page.request.post(`/workspace/${urlKey}/settings/providers/add`, {
      form: { provider: 'jira' },
      maxRedirects: 0,
    })
    expect(basicRes.status()).toBe(302)
    expect(basicRes.headers()['location']).toBe(`/auth/jira?workspace=${urlKey}`)
  })

  test('the Jira add form posts to the providers/add route, which redirects to the GET link form (LIN-1885)', async ({ page }) => {
    // The add button POSTs .../settings/providers/add with provider=jira;
    // server.js redirects that to GET /auth/jira?workspace=<urlKey> (the
    // API-token link form), never an OAuth ?mode=add-source URL — Jira has no
    // redirect round-trip to carry session `mode` intent across.
    await page.locator('[data-testid="settings-provider-add-btn-jira-basic"]').click()
    await page.waitForLoadState('networkidle')
    const url = new URL(page.url())
    expect(url.pathname).toBe('/auth/jira')
    expect(url.searchParams.get('workspace')).toBe(urlKey)
    await expect(page.locator('[data-testid="jira-link-form"]')).toBeVisible()
  })

  // -------------------------------------------------------------------------
  // LIN-3334 — one ticket source per kind: the settings add route refuses a
  // second source of a kind the workspace already holds, and the Linear arm is
  // exempt (a 2nd Linear org is its own workspace).
  // -------------------------------------------------------------------------
  test('refuses a second GitHub Issues source with the plain message (LIN-3334)', async ({ page, seedLocal }) => {
    ;({ urlKey } = await seedLocal(null, {
      extraBindings: [{ provider: 'github', scope: 'octo/repo', credentials: { token: 'gh-install-tok', installationId: '99', tokenExpiresAt: Number.MAX_SAFE_INTEGER } }],
    }))
    const res = await page.request.post(`/workspace/${urlKey}/settings/providers/add`, { form: { provider: 'github' }, maxRedirects: 0 })
    expect(res.status()).toBe(409)
    const body = await res.text()
    expect(body).toContain('already has a GitHub Issues source (octo/repo)')
    expect(body).toContain('one ticket source of each kind')
  })

  test('refuses a second Jira source with the plain message (LIN-3334)', async ({ page, seedLocal }) => {
    ;({ urlKey } = await seedLocal(null, {
      extraBindings: [{ provider: 'jira', scope: 'https://acme.atlassian.net', credentials: { token: 'api', email: 'a@b.c', tokenExpiresAt: Number.MAX_SAFE_INTEGER } }],
    }))
    const res = await page.request.post(`/workspace/${urlKey}/settings/providers/add`, { form: { provider: 'jira' }, maxRedirects: 0 })
    expect(res.status()).toBe(409)
    expect(await res.text()).toContain('already has a Jira source')
  })

  // LIN-4696: Harbour offers one way to connect GitHub. An add for a source kind Harbour does not register (the removed
  // board provider's, or any other) is refused with `unsupported-add` and starts no sign-in.
  test('an add for a source kind Harbour does not offer starts no sign-in (LIN-4696)', async ({ page, seedLocal }) => {
    ;({ urlKey } = await seedLocal())
    const res = await page.request.post(`/workspace/${urlKey}/settings/providers/add`, { form: { provider: 'retired-provider' }, maxRedirects: 0 })
    expect(res.status()).toBe(302)
    expect(res.headers().location).toContain('provider_error=unsupported-add')
    expect(res.headers().location).not.toContain('/auth/')
  })

  // LIN-4696: the removed board provider's sign-in, callback and pick routes are gone, not hidden. This is the one
  // deliberate mention of its path left in tests: it is what proves the routes no longer answer.
  test('the removed GitHub board sign-in routes answer 404 (LIN-4696)', async ({ page }) => {
    for (const path of ['/auth/github-projects', '/auth/github-projects/callback', '/auth/github-projects/link']) {
      const get = await page.request.get(path, { maxRedirects: 0 })
      expect(get.status(), `GET ${path}`).toBe(404)
      const post = await page.request.post(path, { maxRedirects: 0 })
      expect(post.status(), `POST ${path}`).toBe(404)
    }
  })

  test('the Linear add-source arm is exempt: a 2nd Linear org still redirects (LIN-3334)', async ({ page, seedLocal }) => {
    // The workspace already HOLDS a linear binding; the exemption is what keeps
    // "connect another Linear org" working (it creates its own workspace).
    ;({ urlKey } = await seedLocal(null, {
      extraBindings: [{ provider: 'linear', scope: 'org-x', credentials: { token: 'lin-tok', tokenExpiresAt: Number.MAX_SAFE_INTEGER } }],
    }))
    const res = await page.request.post(`/workspace/${urlKey}/settings/providers/add`, { form: { provider: 'linear' }, maxRedirects: 0 })
    expect(res.status()).toBe(307)
    expect(res.headers()['location']).toBe(`/auth/linear?mode=add-source&workspace=${urlKey}`)
  })

  test('refresh / test validates the binding and reports success', async ({ page }) => {
    const localBinding = page.locator('[data-testid="settings-provider-binding"][data-provider="local"]')
    await openInPlace(localBinding)
    await localBinding.locator('[data-testid="settings-provider-refresh"]').click()
    await page.waitForLoadState('networkidle')
    const notice = page.locator('[data-testid="settings-provider-notice"]')
    await expect(notice).toBeVisible()
    await expect(notice).toContainText('local credentials are valid')
  })

  test('switch re-points the active provider and persists across reload (LIN-717)', async ({ page, seedLocal }) => {
    // Seed a coexisting second binding (GitHub) alongside the active local one.
    ({ urlKey } = await seedLocal(null, {
      extraBindings: [
        { provider: 'github', scope: 'octo/repo', credentials: { token: 'gh-install-tok', installationId: '99', tokenExpiresAt: Number.MAX_SAFE_INTEGER } },
      ],
    }))
    await page.goto(`/workspace/${urlKey}/settings/sources`)
    await page.waitForLoadState('networkidle')

    const localBinding = page.locator('[data-testid="settings-provider-binding"][data-provider="local"]')
    const githubBinding = page.locator('[data-testid="settings-provider-binding"][data-provider="github"]')

    // Both bindings coexist; local is active (●), GitHub offers "make active".
    await expect(localBinding.locator(SELECTORS.settings.providerActive)).toBeVisible()
    await expect(githubBinding.locator(SELECTORS.settings.providerActive)).toHaveCount(0)
    await openInPlace(githubBinding)
    await expect(githubBinding.locator('[data-testid="settings-provider-activate"]')).toBeVisible()

    // Switch the active provider to GitHub.
    await githubBinding.locator('[data-testid="settings-provider-activate"]').click()
    await page.waitForLoadState('networkidle')

    await expect(page.locator('[data-testid="settings-provider-notice"]')).toContainText('Switched active provider to github')
    // Active marker now tracks GitHub; local exposes the switch instead.
    await expect(githubBinding.locator(SELECTORS.settings.providerActive)).toBeVisible()
    await expect(localBinding.locator(SELECTORS.settings.providerActive)).toHaveCount(0)
    await openInPlace(localBinding)
    await expect(localBinding.locator('[data-testid="settings-provider-activate"]')).toBeVisible()

    // Persisted: a fresh load keeps GitHub active.
    await page.goto(`/workspace/${urlKey}/settings/sources`)
    await page.waitForLoadState('networkidle')
    await expect(githubBinding.locator(SELECTORS.settings.providerActive)).toBeVisible()
    await expect(localBinding.locator(SELECTORS.settings.providerActive)).toHaveCount(0)
  })

  // LIN-2803 acceptance: the non-active second source is now CROSS-kind
  // (LIN-3334 forbids a second same-kind source), so this seeds GitHub beside
  // the active local binding. Local has no add row, so the one-shot post-bind
  // flash is set directly via the harness seam rather than a live add-source
  // POST — the wired live arms (GitHub/Jira/Linear) are proven by the
  // golden/literal-redirect suite staying byte-identical (the flash write never
  // perturbs the response) plus the render-settings unit coverage of
  // `notice.activate`'s exact shape.
  test('notice -> activate switches the active provider to the non-active binding (LIN-2803; cross-kind after LIN-3334)', async ({ page, seedLocal }) => {
    const seeded = {
      extraBindings: [
        { provider: 'github', scope: 'octo/repo', credentials: { token: 'gh-install-tok', installationId: '99', tokenExpiresAt: Number.MAX_SAFE_INTEGER } },
      ],
      providerAdded: { provider: 'github', scope: 'octo/repo' },
    }

    ;({ urlKey } = await seedLocal(null, seeded))

    // The flash alone does not produce a notice — it only ever ADDS an
    // `activate` affordance to an existing `provider_ok` notice (defends a
    // stale/cross-tab flash), exactly as a real add-source redirect would land.
    await page.goto(`/workspace/${urlKey}/settings/sources?provider_ok=github`)
    await page.waitForLoadState('networkidle')

    const notice = page.locator('[data-testid="settings-provider-notice"]')
    await expect(notice).toBeVisible()
    // LIN-4705: the just-added case says which act it was.
    await expect(notice).toContainText('Added GitHub Issues to ')
    const noticeActivate = notice.locator('[data-testid="settings-provider-notice-activate"]')
    await expect(noticeActivate).toBeVisible()

    // Reloading the SAME page a second time must not still offer it — the
    // flash is one-shot, read-and-cleared on the load above.
    await page.goto(`/workspace/${urlKey}/settings/sources?provider_ok=github`)
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid="settings-provider-notice-activate"]')).toHaveCount(0)

    // Re-establish the flash (cleared by the reload above) and actually
    // activate through it this time.
    await seedLocal(null, seeded)
    await page.goto(`/workspace/${urlKey}/settings/sources?provider_ok=github`)
    await page.waitForLoadState('networkidle')
    await page.locator('[data-testid="settings-provider-notice-activate"]').click()
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid="settings-provider-notice"]')).toContainText('Switched active provider to github')

    // The switched-to binding is now active; the local one still coexists.
    await expect(page.locator('[data-testid="settings-provider-binding"][data-provider="github"]').locator(SELECTORS.settings.providerActive)).toBeVisible()
    await expect(page.locator('[data-testid="settings-provider-binding"][data-provider="local"]').locator(SELECTORS.settings.providerActive)).toHaveCount(0)
  })

  test('remove unlinks the binding and persists across reload', async ({ page }) => {
    const localBinding = page.locator('[data-testid="settings-provider-binding"][data-provider="local"]')
    await openInPlace(localBinding)
    // LIN-3846: removing asks first, in place; the confirm button is inside the opened row.
    await openInPlace(localBinding.locator('[data-testid="settings-provider-remove"]'))
    await localBinding.locator('[data-testid="settings-provider-remove-confirm"]').click()
    await page.waitForLoadState('networkidle')

    // Notice confirms removal and the binding is gone.
    await expect(page.locator('[data-testid="settings-provider-notice"]')).toContainText('Removed local binding')
    await expect(page.locator('[data-testid="settings-provider-binding"][data-provider="local"]')).toHaveCount(0)

    // Persisted: a fresh load still shows no local binding.
    await page.goto(`/workspace/${urlKey}/settings/sources`)
    await page.waitForLoadState('networkidle')
    await expect(page.locator('[data-testid="settings-provider-binding"][data-provider="local"]')).toHaveCount(0)
  })
})

// LIN-4696: a session entry naming a provider Harbour no longer registers (a removed provider's leftover) leaves the
// session on the next real request, by server.js's refuseUnregisteredProviders mount, before any route or hydration.
// The unit tests pin the drop itself (lib/workspace.js); this is the witness that the mount runs it.
test.describe('A leftover entry of a removed provider (LIN-4696)', () => {
  test('is dropped by the real server and shown as a Reconnect line, never as a workspace', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    const leftover = 'retired-board-w0'
    expect((await page.request.get(`/test/add-retired-provider-entry?urlKey=${leftover}`)).ok()).toBe(true)

    await page.goto('/account')
    await page.waitForLoadState('networkidle')
    await expect(page.getByTestId(`account-home-reconnect-${leftover}`)).toBeVisible()
    await expect(page.getByTestId(`account-home-reconnect-go-${leftover}`)).toHaveCount(0)

    const bindings = await (await page.request.get('/test/session-bindings')).json()
    expect(bindings.workspaces.map(w => w.urlKey)).toEqual([urlKey])
    expect(JSON.stringify(bindings)).not.toContain('retired-provider')

    // The workspace is gone, not merely hidden: its own URL no longer resolves to a session workspace.
    const direct = await page.request.get(`/workspace/${leftover}/`, { maxRedirects: 0 })
    expect(direct.status()).not.toBe(200)
  })
})
