// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';
import { localDashboardUrl } from '../fixtures/local-harness.js';

// Mixed-harness boundary split (LIN-428, parent S3/LIN-389).
//   - Input Validation + Session State migrate onto a GENUINE `provider: 'local'`
//     session (seedLocalWorkspace) — provider-agnostic validation and the
//     session lifecycle are fully modelled by the local harness.
//   - Team Filtering + OAuth Error Handling stay PINNED on the Linear
//     `test-token` path: team filtering needs the full team data the local
//     provider declares OFF, and OAuth callbacks are the auth bootstrap the
//     local harness deliberately does not model.

test.describe('Input Validation', () => {
  test.beforeEach(async ({ seedLocal }) => {
    await seedLocal();
  });

  test('invalid workspace urlKey on remove returns 400', async ({ page }) => {
    // urlKey too long (over 50 chars) is invalid
    const response = await page.request.post('/workspace/' + 'a'.repeat(51) + '/remove');
    expect(response.status()).toBe(400);
    expect(await response.text()).toContain('Invalid workspace ID');
  });

  test('invalid team filter is ignored', async ({ page, localWorkerUrlKey }) => {
    // Invalid team ID should be ignored (not cause error)
    await page.goto(`${localDashboardUrl(localWorkerUrlKey)}backlog?team=invalid-team-id`);

    // Page should still load normally
    await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();
    await expect(page.locator('.project')).toHaveCount(2); // Both local-seed projects
  });
});

test.describe('Session State', () => {
  test('cleared session shows landing page', async ({ page, seedLocal }) => {
    // First authenticate (seed a local-backed session)
    const { dashboard } = await seedLocal();
    await page.goto(dashboard);
    await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();

    // Clear session
    await page.goto('/test/clear-session');
    await page.goto('/');

    // Should show landing page
    await expect(page.locator('body')).toHaveClass(/is-landing/);
  });

  test('session persists across page reloads', async ({ page, seedLocal }) => {
    const { dashboard } = await seedLocal();
    await page.goto(dashboard);
    await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();

    // Reload the page
    await page.reload();

    // Session should still be valid
    await expect(page.locator(SELECTORS.nav.rail)).toBeVisible();
    await expect(page.locator(SELECTORS.nav.workspaceName)).toHaveText('Local Workspace');
  });
});

test.describe('Team Filtering', () => {
  // PINNED: needs full team data the local provider declares OFF. Driven off the
  // per-worker key (LIN-628) so session + nav address this worker's partition.
  let WORKSPACE_URL;

  test.beforeEach(async ({ page, workerUrlKey }) => {
    WORKSPACE_URL = `/workspace/${workerUrlKey}/`;
    await page.goto(`/test/set-session?urlKey=${workerUrlKey}`);
  });

  test('team selector shows all teams', async ({ page }) => {
    await page.goto(WORKSPACE_URL);

    const teamToggle = page.locator('#team-toggle');
    await expect(teamToggle).toBeVisible();
    await teamToggle.click();

    const teamOptions = page.locator('#team-options');
    await expect(teamOptions).toBeVisible();

    // Should show "all" + 2 teams from mock data (Engineering, Design)
    const options = teamOptions.locator('.nav-option');
    await expect(options).toHaveCount(3);
    await expect(teamOptions).toContainText('all');
    await expect(teamOptions).toContainText('Engineering');
    await expect(teamOptions).toContainText('Design');
  });

  test('selecting "all" removes team filter', async ({ page }) => {
    // Start with Engineering team filter (UUID format)
    await page.goto(`${WORKSPACE_URL}?team=eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee`);

    await page.locator('#team-toggle').click();
    await page.locator('#team-options .nav-option[data-team="all"]').click();

    // The filter is cleared (toggle shows "all"). Selecting "all" now carries an
    // explicit ?team=all so the server records the choice rather than treating a
    // bare URL as "restore the prior selection" (LIN-727).
    await expect(page).toHaveURL(/team=all/);
    await expect(page.locator('#team-toggle')).toHaveText('all');
  });

  test('team filter shows only issues from selected team', async ({ page }) => {
    // Filter to Engineering team - should show Project Alpha issues only
    await page.goto(`${WORKSPACE_URL}?team=eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee`);

    // Team toggle should show Engineering
    await expect(page.locator('#team-toggle')).toHaveText('Engineering');

    // Project Alpha has Engineering issues, Project Beta has Design issues
    // With Engineering filter, Beta project should have no visible issues
    const betaProject = page.locator('.project[data-id="proj-beta"]');

    // Alpha should have issues visible. LIN-4117: its one Engineering task is the top task, so it is In Progress on
    // Home rather than in the project section.
    await expect(page.locator('.running-items .line[data-identifier="TEST-13"]')).toBeVisible();

    // Beta should exist but have no issues (empty project). Its project section is the backlog page's, under the same filter.
    await page.goto(`${WORKSPACE_URL}backlog?team=eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee`);
    await page.waitForLoadState('networkidle');
    await expect(betaProject).toBeVisible();
    await expect(betaProject.locator('.node')).toHaveCount(0);
  });

  // LIN-2025 close-out (implementation review, "What CI Did Not Prove" #2):
  // the page routes' GRACEFUL arm — a well-formed team id that is not in a
  // NON-EMPTY team list — had no CI coverage. `error-handling.spec.js:25`
  // covers the teamless-provider passthrough (Local) and the tests above cover
  // a matching id; this covers the third arm, which is the one John's ruling
  // deliberately left graceful for pages: render the full board, not an empty
  // one, and let the toggle report the filter as dropped.
  test('an unmatched team filter drops to unscoped: full board renders, toggle reads all', async ({ page }) => {
    const UNMATCHED_TEAM_UUID = '99999999-9999-9999-9999-999999999999';
    await page.goto(`${WORKSPACE_URL}?team=${UNMATCHED_TEAM_UUID}`);

    // Dropped to unscoped, and the UI says so rather than showing a stale name.
    await expect(page.locator('#team-toggle')).toHaveText('all');

    // Both teams' work is present — Alpha is Engineering, Beta is Design — so
    // this is genuinely the whole board, not one team's slice or an empty one.
    // LIN-4024: each team's In Progress task is on the page (the Beta Todo task is folded under its parent).
    await expect(page.locator('.line[data-identifier="TEST-1"]').first()).toBeAttached();
    await expect(page.locator('.line[data-identifier="TEST-4"]').first()).toBeAttached();
  });
});

// LIN-2521: resolveTeamSelection lifted the dashboard's persist/restore logic
// out to all five team-filterable routes + the refresh-retry path. Before this
// ticket, ONLY the dashboard remembered a team selection across visits — swim,
// ship, swipe and roadmap each parsed `?team=` for the current request only
// and forgot it the instant the param was dropped. This proves the NEW
// cross-route behavior: set a team on one route (with no `?team=`, so a stale
// remembered value can't fake a pass), read it back on another.
//
// Raw HTTP via `page.request` (not full page navigation/DOM) — deliberate:
// swim/ship/swipe/roadmap don't render the team selector yet (that's LIN-2523,
// later in this lane), so there is no `#team-toggle` to assert against. The
// underlying provider-read scoping already works server-side (LIN-2516 Scope
// §1) and is visible in the raw HTML as which `TEST-N` issue identifiers
// appear — Engineering-team issues (TEST-1/2/6/11/13/14/15/30/31) vs
// Design-team issues (TEST-4/5), from the shared Linear test-token fixture
// (lib/sample-data/mock-data.js) every one of these five routes reads from in
// test mode. ship/roadmap need their feature flags on to avoid the settings
// redirect; roadmap's own isTestMode arm always returns the full
// `testMockData` regardless of resolvedTeamId (server.js, unchanged by this
// ticket — a pre-existing quirk of that route's test-mode branch, not
// something this ticket's persistence lift touches), so roadmap is exercised
// here as a WRITE-path participant only (its resolveTeamSelection call still
// persists to the same store) rather than asserted on its own rendered output.
test.describe('Team persistence across all five routes (LIN-2521)', () => {
  const ENGINEERING = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  const DESIGN = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

  test.beforeEach(async ({ page, workerUrlKey }) => {
    const features = encodeURIComponent(JSON.stringify({ roadmap: true, ship: true }));
    await page.goto(`/test/set-session?urlKey=${workerUrlKey}&features=${features}`);
  });

  async function identifiersOn(page, path) {
    const res = await page.request.get(path);
    expect(res.ok()).toBe(true);
    const body = await res.text();
    return new Set([...body.matchAll(/TEST-\d+/g)].map(m => m[0]));
  }

  test('a team set on swim (no persistence before this ticket) is honoured on the dashboard, with no ?team= param', async ({ page, workerUrlKey }) => {
    const base = `/workspace/${workerUrlKey}`;
    await identifiersOn(page, `${base}/swim?team=${DESIGN}`);

    // LIN-4707: Home's rows are on its full page (`load=full`); a bare load is the shell.
    const restored = await identifiersOn(page, `${base}/?load=full`);
    assertDesignOnly(restored, { onHome: true });
  });

  test('a team set on the dashboard is honoured on swim, ship, and swipe, with no ?team= param', async ({ page, workerUrlKey }) => {
    const base = `/workspace/${workerUrlKey}`;
    // LIN-4707: set through Home's shell, which remembers the team before any tracker read.
    await identifiersOn(page, `${base}/?team=${DESIGN}`);

    assertDesignOnly(await identifiersOn(page, `${base}/swim`));
    assertDesignOnly(await identifiersOn(page, `${base}/ship`));
    assertDesignOnly(await identifiersOn(page, `${base}/swipe`));
  });

  test('a team set on ship is honoured on swipe; a team set on swipe is honoured back on the dashboard', async ({ page, workerUrlKey }) => {
    const base = `/workspace/${workerUrlKey}`;
    await identifiersOn(page, `${base}/ship?team=${ENGINEERING}`);
    assertEngineeringOnly(await identifiersOn(page, `${base}/swipe`));

    await identifiersOn(page, `${base}/swipe?team=${DESIGN}`);
    assertDesignOnly(await identifiersOn(page, `${base}/?load=full`), { onHome: true });
  });

  test('roadmap participates in the same persisted selection as a WRITE (its own isTestMode render is unaffected, a pre-existing/orthogonal quirk) — swim still restores what roadmap set', async ({ page, workerUrlKey }) => {
    const base = `/workspace/${workerUrlKey}`;
    await identifiersOn(page, `${base}/roadmap?team=${ENGINEERING}`);

    assertEngineeringOnly(await identifiersOn(page, `${base}/swim`));
  });

  test('an explicit ?team=all on any route clears the remembered team for every route (LIN-727)', async ({ page, workerUrlKey }) => {
    const base = `/workspace/${workerUrlKey}`;
    await identifiersOn(page, `${base}/swim?team=${DESIGN}`);
    assertDesignOnly(await identifiersOn(page, `${base}/ship`));

    await identifiersOn(page, `${base}/swim?team=all`);

    const unscoped = await identifiersOn(page, `${base}/ship`);
    // Unscoped means BOTH teams' issues are present — the clear genuinely
    // dropped the filter rather than merely failing to restore Design.
    expect(unscoped.has('TEST-1')).toBe(true);  // Engineering
    expect(unscoped.has('TEST-4')).toBe(true);  // Design
  });

  // onHome: Home folds a Todo task under its In Progress parent, so TEST-5 (the Beta Todo task, a child of the Beta
  // In Progress task) is not in Home's HTML until its fold opens (LIN-4024). The other routes list it.
  function assertDesignOnly(identifiers, { onHome = false } = {}) {
    expect(identifiers.has('TEST-4')).toBe(true);
    if (!onHome) expect(identifiers.has('TEST-5')).toBe(true);
    expect(identifiers.has('TEST-1')).toBe(false); // an Engineering-only issue must be absent
  }

  function assertEngineeringOnly(identifiers) {
    expect(identifiers.has('TEST-1')).toBe(true);
    expect(identifiers.has('TEST-4')).toBe(false); // a Design-only issue must be absent
  }
});

test.describe('OAuth Error Handling', () => {
  // PINNED: OAuth callbacks are the auth bootstrap the local harness does not model.
  test('OAuth callback with error shows friendly message', async ({ page }) => {
    // Simulate user denying access. LIN-4691: the provider's error is shown only after the
    // callback's state check passes, so begin a real round trip first (same browser context).
    const begin = await page.request.post('/auth/linear', { maxRedirects: 0 });
    expect(begin.status()).toBe(302);
    const state = new URL(begin.headers()['location']).searchParams.get('state');
    expect(state).toBeTruthy();
    const callbackUrl = `/auth/callback?error=access_denied&state=${encodeURIComponent(state)}`;
    await page.goto(callbackUrl);

    // Should show error page with message
    // LIN-4567: the page sits in the public frame; its subject is the page's one h1.
    await expect(page.locator('.error-container')).toBeVisible();
    await expect(page.locator(SELECTORS.nav.heading)).toContainText('Authorization Cancelled');
    await expect(page.locator('.error-message')).toContainText('cancelled');

    // LIN-4691: the check consumed the nonce, and the real express-session store persisted that
    // (resave:false), so replaying the same URL in a later request is refused.
    await page.goto(callbackUrl);
    await expect(page.locator(SELECTORS.nav.heading)).toContainText('Session Expired');
    await expect(page.locator('.error-message')).not.toContainText('cancelled');
  });

  test('OAuth callback with an error but no live state shows Session Expired, not the provider text (LIN-4691)', async ({ page }) => {
    await page.goto('/auth/callback?error=provider-text-marker');

    await expect(page.locator(SELECTORS.nav.heading)).toContainText('Session Expired');
    await expect(page.locator('.error-container')).not.toContainText('provider-text-marker');
  });

  test('OAuth callback with invalid state shows error', async ({ page }) => {
    // Try callback without valid state (session state won't match)
    await page.goto('/auth/callback?code=test&state=invalid-state');

    await expect(page.locator('.error-container')).toBeVisible();
    await expect(page.locator(SELECTORS.nav.heading)).toContainText('Session Expired');
  });
});
