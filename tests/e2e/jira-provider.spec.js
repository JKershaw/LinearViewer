// SPDX-License-Identifier: AGPL-3.0-or-later
import { request as playwrightRequest } from '@playwright/test';
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';
import {
  seedJiraWorkspace,
  defaultJiraSeed,
  JIRA_WORKSPACE_URL_KEY,
  jiraDashboardUrl,
} from '../fixtures/jira-harness.js';

// LIN-4563: the rail's workspace menu, its list of connected workspaces (the add rows are a separate list).
const SWITCH_ROWS = `${SELECTORS.nav.workspaceMenu} ul[aria-label="Switch workspace"] li`;

// LIN-1885 (Phase 1 of LIN-275): end-to-end proof of the Jira Cloud provider —
// a genuinely hostile third-party schema, sibling to GitHub Issues.
//
// Like the GitHub specs, this rides NO `test-token` mock short-circuit.
// seedJiraWorkspace() configures the registered `jira` singleton with an
// in-memory fake REST client and establishes a `provider: 'jira'` workspace
// whose binding is scoped to a Jira site. The dashboard therefore renders the
// site's issues mapped into the canonical model via the real
// getProviderForWorkspace + getWorkspaceCallScope read seam — proving the
// status→canonical state mapping (jiraStatusToType) with no network and no live Jira
// credential (the link-form/auth flow is a separate concern, covered by
// tests/unit/jira-auth.test.js).

const URL_KEY = JIRA_WORKSPACE_URL_KEY;
const DASHBOARD = jiraDashboardUrl(URL_KEY);

test.describe('Jira provider (no test-token mock)', () => {
  test.beforeEach(async ({ page }) => {
    await seedJiraWorkspace(page);
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');
  });

  test('dashboard renders the project container + its issues from the fake backend', async ({ page }) => {
    // The project header, its To Do issue and the done count are the backlog page's.
    await page.goto(`${DASHBOARD}backlog`);
    await expect(page.locator('.project-header:has-text("Engineering")')).toBeVisible();
    await expect(page.locator('.line:has-text("Jira task to do")').first()).toBeAttached();
    await expect(page.locator('.line:has-text("Jira task shipped")')).toHaveCount(0);
    await expect(page.locator('[data-testid="home-done-count"]').first()).toContainText('1 done');
    // The In Progress task is the top task (LIN-4117), so it is Home's: In Progress, with its subtask under it, and it opens with it.
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.line:has-text("Jira task in progress")').first()).toBeAttached();
    await page.locator('.running-section .line:has-text("Jira task in progress")').first().click();
    await expect(page.locator('.running-section .line:has-text("Subtask of the in-progress task")').first()).toBeVisible();
  });

  // LIN-4642 (review finding-3c8b567a): the user-facing claim, driven through the real Home and /backlog routes on the
  // Jira harness: a task in Jira's 'Backlog' status (ENG-7, category `new`) reads as backlog, so it is not in Up next and
  // sits in the Engineering project's Backlog fold, while the 'To Do' task (ENG-1) stays ready in Up next.
  test('a Backlog-status task is in the project\'s Backlog fold and not in Up next; a To Do task is in Up next (LIN-4642)', async ({ page }) => {
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');
    await expect(page.locator(SELECTORS.homeDesk.upNext)).toBeVisible();
    const upNext = await page.locator(SELECTORS.homeDesk.upNextRows).evaluateAll((rows) => rows.map((r) => r.dataset.identifier));
    expect(upNext, `Up next ${upNext}`).not.toContain('ENG-7');
    expect(upNext, `Up next ${upNext}`).toContain('ENG-1');

    await page.goto(`${DASHBOARD}backlog`);
    await page.waitForLoadState('networkidle');
    const controls = page.locator(SELECTORS.projectControls('Engineering'));
    const fold = controls.locator('[data-testid="home-fold-backlog"]');
    await expect(fold).toBeVisible();
    await expect(fold).toContainText('backlog');
    const project = page.locator(SELECTORS.project('Engineering'));
    const row = project.locator('[data-testid="issue-line"][data-identifier="ENG-7"]');
    await expect(row).toHaveCount(0);
    await fold.click();
    await expect(row).toHaveCount(1);
  });

  // LIN-2011 review finding F1: the epic (ENG-0) used to surface BOTH as the
  // canonical project header AND as an ungrouped issue row in "No Project"
  // (its own canonical `project` is null — an epic has no epic parent).
  // ENG-0's summary is deliberately "Engineering", matching the project
  // header text, so a double-render would show up as a second "Engineering"
  // row rather than just an extra unrelated line.
  test('the epic does not double-render as an ungrouped "No Project" issue (F1)', async ({ page }) => {
    await page.goto(`${DASHBOARD}backlog`);
    await expect(page.locator('.project-header:has-text("Engineering")')).toHaveCount(1);
    const noProjectGroup = page.locator('.project[data-id="__no_project__"]');
    await expect(noProjectGroup.locator('.line:has-text("Engineering")')).toHaveCount(0);
    // The "No Project" group still exists and holds the genuinely project-less
    // open issues (ENG-5/6 carry neither a native nor legacy epic link) — the
    // fix removes the epic from `issues`, it doesn't remove the group itself.
    // LIN-4024: a done issue (ENG-3) is counted, not listed, so this checks an open one.
    await expect(noProjectGroup.locator('.line:has-text("Issue with a table in its description")').first()).toBeAttached();
  });

  test('detail link is provider-aware: "View in Jira" (not Linear) — the ui.displayName trap, rendered', async ({ page }) => {
    await page.goto(`${DASHBOARD}backlog`);
    // render.js interpolates provider.ui.displayName into the detail link. The
    // detail block is lazy — expand an issue to load it first.
    await page.locator('.line.expandable').first().click();
    await expect(page.locator('.detail-link', { hasText: 'View in Jira' }).first()).toBeAttached();
    await expect(page.locator('.detail-link', { hasText: 'Open in Linear' })).toHaveCount(0);
  });

  test('the project "View in Jira" link is a browsable /browse/ URL, never the raw REST resource URL (LIN-1885 beat 2 review finding #4)', async ({ page }) => {
    await page.goto(`${DASHBOARD}backlog`);
    const projectLink = page.locator('.project-meta .detail-link', { hasText: 'View in Jira' }).first();
    await expect(projectLink).toBeAttached();
    const href = await projectLink.getAttribute('href');
    // LIN-2011: the canonical project is the epic ENG-0, not the Jira project
    // ENG — its "View in Jira" link is the epic's own browsable issue page.
    expect(href).toBe('https://acme.atlassian.net/browse/ENG-0');
    expect(href).not.toContain('/rest/api/');
  });

  // LIN-2011 re-review finding F4: the "+ Add task" deep link used to pass the
  // canonical project's id straight through as Jira's `pid=` query param, which
  // opened the create dialog against an unrelated project (the id was an epic's).
  // LIN-4451 implements Jira's createIssue, so "+ Add task" is now the in-app
  // form (/task/new?projectId=<epic id>), never Jira's external dialog. The
  // guard holds: no link to Jira's create dialog, and no `pid=` anywhere.
  test('the "+ Add task" link never passes the epic id as Jira\'s pid (F4)', async ({ page }) => {
    await page.goto(`${DASHBOARD}backlog`);
    const addTaskLink = page.locator('.add-task-link [data-testid="create-task-trigger"]').first();
    await expect(addTaskLink).toBeAttached();
    const href = await addTaskLink.getAttribute('href');
    expect(href).toMatch(/\/task\/new\?projectId=/);
    expect(href).not.toContain('pid=');
    expect(href).not.toContain('CreateIssue');
  });

  test('an issue description renders the ADF→Markdown conversion, not raw ADF JSON', async ({ page }) => {
    await page.goto(`${DASHBOARD}backlog`);
    await page.locator('.line:has-text("Jira task to do")').first().click();
    // Description/comments are nested inside the collapsed "Details" section
    // (LIN-158) — expand it before looking for either. A short description
    // (< 3 lines / 300 chars) renders as a plain .detail-line, not the
    // truncating .issue-description wrapper — either way it must be the
    // converted Markdown text, never the raw ADF document.
    await page.locator('[data-toggle="description"]').first().click();
    await expect(page.locator('.detail-content[data-content="description"]', { hasText: 'A todo Jira issue.' }).first()).toBeAttached();
    await expect(page.locator('body')).not.toContainText('"type":"doc"');
  });

  test('a comment on the in-progress issue renders via the fake client (fetchIssueComments)', async ({ page }) => {
    await page.locator('.line:has-text("Jira task in progress")').first().click();
    await page.locator('[data-toggle="description"]').first().click();
    await page.locator('[data-toggle="comments"]').first().click();
    await expect(page.locator('.comment-body', { hasText: 'Investigating.' }).first()).toBeAttached();
  });
});

// ---------------------------------------------------------------------------
// LIN-2018 — the Jira canonical project→team remap: a Jira project now
// surfaces as a canonical team (fetchTeams), so the dashboard's team selector
// goes from permanently empty to populated for a Jira-backed workspace.
// `#team-toggle`'s presence is the genuine end-to-end signal (renderTeamNavItem
// emits nothing when `teams` is empty) that fetchTeams -> nav -> `?team=`
// survived every layer, not just that fetchTeams itself returns something in
// isolation. The additive guarantee from LIN-2007's sequencing warning — a
// Jira project stays a canonical PROJECT too, until LIN-2011 lands — is
// asserted alongside it (mirrors the existing project-mapping test above).
// ---------------------------------------------------------------------------
test.describe('Jira provider — team selector (LIN-2018)', () => {
  test('the team selector renders once fetchTeams is non-empty, and the project mapping stays additive', async ({ page }) => {
    await seedJiraWorkspace(page);
    await page.goto(`${DASHBOARD}backlog`);
    await page.waitForLoadState('networkidle');

    await expect(page.locator('#team-toggle')).toBeAttached();
    await expect(page.locator('#team-toggle')).toHaveText('all');
    // Additive mapping: the project container is still there, unaffected.
    await expect(page.locator('.project-header:has-text("Engineering")')).toBeVisible();
  });

  test('selecting the team (?team=<project key>) scopes the dashboard to that project\'s own issues', async ({ page }) => {
    await seedJiraWorkspace(page);
    await page.goto(`${DASHBOARD}backlog?team=ENG`);
    await page.waitForLoadState('networkidle');

    await expect(page.locator('#team-toggle')).toHaveText('Engineering');
    await expect(page.locator('.line:has-text("Jira task to do")').first()).toBeAttached();
  });

  test('an unmatched team ref drops to unscoped (graceful, never a 500/blank page)', async ({ page }) => {
    await seedJiraWorkspace(page);
    await page.goto(`${DASHBOARD}backlog?team=NOPE`);
    await page.waitForLoadState('networkidle');

    await expect(page.locator('#team-toggle')).toHaveText('all');
    await expect(page.locator('.project-header:has-text("Engineering")')).toBeVisible();
  });
});

// An empty / unresolved project still renders its container (empty state),
// consistent with how Linear/Local/GitHub render an empty project.
//
// LIN-2011: the canonical project level is now derived from EPICS, not Jira
// project objects — a Jira project with literally zero issues has zero
// epics too, so it renders NO canonical project at all (an intentional
// consequence of the epic-derivation redesign: there is no project-shaped
// entity left to point a header at). The equivalent empty-state coverage is
// now an epic with zero CHILD issues, which still renders its own container.
test.describe('Jira provider — empty project', () => {
  test('an epic with zero child issues still renders its container', async ({ page }) => {
    await seedJiraWorkspace(page, {
      projects: [{ id: '20001', key: 'EMPTY', name: 'Empty Project' }],
      issues: [{
        id: '30500', key: 'EMPTY-1',
        fields: {
          summary: 'Empty Epic', description: null,
          issuetype: { id: '10000', name: 'Epic', hierarchyLevel: 1 },
          status: { statusCategory: { key: 'new' } },
          project: { id: '20001', key: 'EMPTY', name: 'Empty Project' },
          created: '2026-01-01T00:00:00.000Z', duedate: null, resolutiondate: null,
          labels: [], assignee: null, parent: null,
        },
      }],
    });
    await page.goto(`${jiraDashboardUrl(JIRA_WORKSPACE_URL_KEY)}backlog`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.project-header:has-text("Empty Epic")')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// LIN-1890 E6c — the Jira-ONLY user outcome, on an OAUTH binding.
//
// The signal that tracks a user outcome rather than proxying for one: a session
// holding ZERO Linear and ZERO GitHub bindings reaches the dashboard AND gets a
// working prompt. A CTA that renders and a callback that 200s can both be green
// while this is broken, which is why neither is asserted here.
//
// The binding is seeded OAuth-shaped (`authType: 'oauth'`), and the fixture's
// client seam now ASSERTS that shape (routes/test.js) — so if the OAuth
// projection in getWorkspaceCallScope regressed to the Basic one, every test
// below fails loudly at the seam instead of silently passing on a fake that
// ignored its credential.
//
// The prompt leg is the half that had no coverage at all and is reachable at
// HEAD. It is a real user path: a Jira-only human whose dashboard renders but
// whose prompts 500 has not been given a working workspace.
//
// NOT proven here, narrowed at close-out (review F1 corrected plan R1): the
// entry route IS driven as HTTP elsewhere — this server is Jira-OAuth-configured
// (playwright.config.js), so `landing.spec.js` asserts `/auth/jira/oauth?mode=new`
// → 302 to Atlassian and `settings-providers.spec.js` asserts the add-source
// leg. The CALLBACK is driven as real HTTP further down (LIN-2001), against
// the in-process fake of Atlassian, not Atlassian itself.
// ---------------------------------------------------------------------------
test.describe('LIN-1890 — a Jira-only session on an OAuth binding', () => {
  test.beforeEach(async ({ page }) => {
    await seedJiraWorkspace(page, undefined, { authType: 'oauth' });
    await page.goto(jiraDashboardUrl(JIRA_WORKSPACE_URL_KEY));
    await page.waitForLoadState('networkidle');
  });

  test('the session holds NO Linear or GitHub workspace — the premise, asserted not assumed', async ({ page }) => {
    // A co-resident Linear binding would make every assertion below pass for
    // the wrong reason, so the zero-Linear premise is checked rather than
    // trusted. LIN-4563: the rail's workspace menu lists every connected workspace in its "Switch workspace" list (the
    // add rows are a list of their own), so that list's rows are the right thing to count.
    await expect(page.locator(SWITCH_ROWS)).toHaveCount(1);
    await expect(page.locator(SELECTORS.nav.workspaceName)).toContainText('Jira Workspace');
  });

  test('the dashboard renders issues through the OAuth call scope', async ({ page }) => {
    await page.goto(`${jiraDashboardUrl(JIRA_WORKSPACE_URL_KEY)}backlog`);
    await expect(page.locator('.project-header:has-text("Engineering")')).toBeVisible();
    // The In Progress task is the top task (LIN-4117), so it is In Progress on Home.
    await page.goto(jiraDashboardUrl(JIRA_WORKSPACE_URL_KEY));
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.line:has-text("Jira task in progress")').first()).toBeAttached();
  });

  test('the PROMPT leg works — the half with no prior coverage', async ({ page }) => {
    await page.goto(`${jiraDashboardUrl(JIRA_WORKSPACE_URL_KEY)}backlog`);
    // LIN-3833: the copy-first view writes the step's prompt. A Todo task names Plan, which needs no AI
    // (an In Progress task's write is the AI step, which this Jira-only session does not configure).
    const row = page.locator('.line:has-text("Jira task to do")').first();
    await row.click();
    // The opened task is the shared PromptSection component; its control is part of the task.
    const component = page.locator('.prompt-section').first();
    await expect(component).toBeVisible();
    await component.locator('[data-testid="opened-task-write"]').click();
    await expect(component).toHaveAttribute('data-phase', 'fresh');
    await expect(component.locator('[data-prompt-body]')).toContainText('Jira task to do');
  });

  test('the detail surface stays provider-aware for a Jira-only session', async ({ page }) => {
    await page.goto(`${jiraDashboardUrl(JIRA_WORKSPACE_URL_KEY)}backlog`);
    await page.locator('.line.expandable').first().click();
    await expect(page.locator('.detail-link', { hasText: 'View in Jira' }).first()).toBeAttached();
    await expect(page.locator('.detail-link', { hasText: 'Open in Linear' })).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// LIN-1942 — the Jira browser WRITE lane. Phase 2 (LIN-1886) shipped
// `updateIssue`, status transitions, and the D1-D4 refusal gates, but every
// prior E2E spec here (and detail-nonactive-binding.spec.js) only exercised
// READS. Three cases against the in-tree fake, all in THIS file rather than a
// new seeding file: `provider.configure` (routes/test.js) is a process-level
// side effect that outlives one seed call, and Playwright runs parallel BY
// FILE (playwright.config.js) — splitting these into a second file would risk
// a mid-flight reseed racing a concurrently-running read spec here.
//
// Case A proves a BENIGN, Jira-editor-shaped description (ENG-1 now carries a
// `localId` attrs key, LIN-2019 exception 3) actually SAVES — the obligation
// LIN-2019's close-out routed here, not just that a hazard refuses. Case B
// drives a genuine status transition through ENG-1's seeded `_transitions`
// sidecar. Case C is the D1 refusal this ticket exists for: an honest
// in-browser error, no navigation, no persisted change.
// ---------------------------------------------------------------------------
test.describe('Jira provider — browser write lane (LIN-1942)', () => {
  test.beforeEach(async ({ page }) => {
    await seedJiraWorkspace(page);
    // LIN-4119: the write lane edits project rows, which the backlog page holds.
    await page.goto(`${DASHBOARD}backlog`);
    await page.waitForLoadState('networkidle');
  });

  test('a benign field write persists and reads back through the UI after a fresh dashboard render', async ({ page }) => {
    await page.locator('.line:has-text("Jira task to do")').first().click();
    await page.locator('[data-toggle="description"]').first().click();
    await page.locator('[data-testid="issue-edit-link"]').first().click();

    const form = page.locator('[data-testid="task-edit-form"]');
    await expect(form).toBeVisible();
    // public/task-edit.js always resends `description` on submit (the full-body
    // replace) — ENG-1's stored description carries a `localId` attrs key, so
    // this write proves that resend does not trip the D1 gate on a benign issue.
    const NEW_TITLE = 'Jira task to do — edited (LIN-1942)';
    await form.locator('[data-testid="task-edit-title"]').fill(NEW_TITLE);
    await form.locator('[data-testid="task-edit-submit"]').click();

    await page.waitForURL(DASHBOARD);

    // Read back through a FRESH render, not just the post-save DOM.
    await page.goto(`${DASHBOARD}backlog`);
    await page.waitForLoadState('networkidle');
    // The renamed title is a superstring of the old one ("Jira task to do —
    // edited …"), so the positive assertion below is the meaningful proof of
    // persistence — a stale/unwritten title would not contain the ` — edited`
    // suffix at all.
    await expect(page.locator('.line', { hasText: NEW_TITLE }).first()).toBeAttached();
  });

  test('a status transition moves the issue, rendered by outcome (status pill + section), not a synthetic id', async ({ page }) => {
    await page.locator('.line:has-text("Jira task to do")').first().click();
    await page.locator('[data-toggle="description"]').first().click();
    await page.locator('[data-testid="issue-edit-link"]').first().click();

    const form = page.locator('[data-testid="task-edit-form"]');
    await expect(form).toBeVisible();
    // Jira's own state ids ('in-progress') are not UUIDs, so the option VALUE
    // sent is the state NAME (stateOptionValue, lib/render-task-edit.js) —
    // select by the visible label, matching what a human actually picks.
    await form.locator('[data-testid="task-edit-stateId"]').selectOption('In Progress');
    await form.locator('[data-testid="task-edit-submit"]').click();
    await page.waitForURL(DASHBOARD);

    // Fresh render: the row now carries the "in-progress" status pill and
    // lives under the dashboard's In Progress section — the rendered outcome,
    // never the fake's internal transition id. In Progress is Home's.
    await page.goto(DASHBOARD);
    await page.waitForLoadState('networkidle');
    const row = page.locator('.running-items .line:has-text("Jira task to do")').first();
    await expect(row).toBeAttached();
    await expect(row.locator('[data-status="in-progress"]')).toBeAttached();
  });

  test('a D1 refusal renders honestly: the real error text, no navigation, no persisted change', async ({ page }) => {
    // ENG-6's description carries an unmodeled underline MARK — the D1 gate
    // (adfHasUnrenderableContent) refuses any write while it stands, since the
    // check runs against the CURRENT stored ADF, not the incoming patch.
    await page.locator('.line:has-text("Issue with an underline mark in its description")').first().click();
    await page.locator('[data-toggle="description"]').first().click();
    await page.locator('[data-testid="issue-edit-link"]').first().click();

    const form = page.locator('[data-testid="task-edit-form"]');
    await expect(form).toBeVisible();
    const editUrl = page.url();
    const REJECTED_TITLE = 'Should never persist (LIN-1942 D1)';
    await form.locator('[data-testid="task-edit-title"]').fill(REJECTED_TITLE);
    await form.locator('[data-testid="task-edit-submit"]').click();

    // Honest rendering: [data-task-edit-status] carries the real 422 message
    // (the toast auto-dismisses, so it is not a reliable assertion target).
    await expect(form.locator('[data-task-edit-status]')).toContainText(
      "Cannot overwrite this issue's description",
    );
    // No navigation: still on the same edit page.
    await expect(page).toHaveURL(editUrl);
    // The form is re-armed for a retry, not left stuck mid-submit.
    await expect(form.locator('[data-testid="task-edit-submit"]')).toBeEnabled();

    // No persisted change — including the title, per N1 ordering (every
    // refusable check runs before the first write): a fresh dashboard render
    // still shows the original title, never the rejected one.
    await page.goto(`${DASHBOARD}backlog`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.line', { hasText: REJECTED_TITLE })).toHaveCount(0);
    await expect(page.locator('.line:has-text("Issue with an underline mark in its description")').first()).toBeAttached();
  });
});

// ---------------------------------------------------------------------------
// LIN-2001 — the Jira OAuth callback driven as real HTTP.
//
// Every other Jira OAuth spec in this repo (settings-providers.spec.js,
// landing.spec.js) stops at the begin leg's 302 to Atlassian's consent
// screen: the harness never contacts Atlassian. The callback
// (`GET /auth/jira/oauth/callback`) and the `mode:'new'` session-bootstrap it
// drives were previously proven only by unit tests that fake `fetch`
// (tests/unit/lin-1890-jira-entry-layer.test.js); nothing exercised the
// sequence over a real cookie round-trip, which is exactly where
// `session.regenerate()` bugs live. `JIRA_OAUTH_TEST_BASE`
// (playwright.config.js) points the two direct-fetch call sites in
// `lib/providers/jira/oauth.js` at the in-process fake Atlassian routes
// (routes/test.js), so this spec drives begin → callback → dashboard for a
// zero-Linear `mode=new` session without contacting Atlassian and with no
// other fake HTTP endpoint.
//
// Explicit non-goal: this does not re-prove the unit-tested error branches
// (`regenerate()` throwing → 500, refresh-token dropped on an error exit,
// the multi-site picker, add-source mode) — those stay owned by
// tests/unit/lin-1890-jira-entry-layer.test.js. This spec proves the one
// thing that suite structurally cannot: that the sequence survives a real
// cookie round-trip over real HTTP.
test.describe('LIN-2001 — Jira OAuth callback driven as real HTTP', () => {
  test('begin -> callback -> dashboard lands a zero-Linear mode=new session on a real HTTP round-trip', async ({ page }) => {
    // Pin the `clientFactory` seam deterministically before touching the OAuth
    // flow at all. `provider.configure({ clientFactory })` (routes/test.js) is
    // a PROCESS-LEVEL side effect, not a per-session one — without seeding it
    // first, the identity lookup in `completeJiraOAuthLink` falls back to a
    // real `createJiraClient` and attempts genuine outbound HTTPS to
    // Atlassian. LIN-4637: the sign-in cloud has its own fake
    // (/test/seed-jira-sign-in), which sets no session and which a reseed from
    // another spec file never replaces, so the callback and the dashboard read
    // below both resolve to this seed.
    const seeded = await page.request.post('/test/seed-jira-sign-in');
    expect(seeded.ok(), await seeded.text()).toBe(true);

    // Begin: the same call landing.spec.js/settings-providers.spec.js already
    // make, on THIS test's own `page.request` context so it shares cookies
    // with the callback below and the later `page.goto`.
    const beginRes = await page.request.post('/auth/jira/oauth?mode=new', { maxRedirects: 0 });
    expect(beginRes.status()).toBe(302);
    const consent = new URL(beginRes.headers()['location']);
    expect(consent.origin).toBe('https://auth.atlassian.com');
    const state = consent.searchParams.get('state');
    expect(state).toBeTruthy();

    // Callback: same context as begin, so `state !== req.session.oauthState`
    // (routes/jira-auth.js) resolves against the SAME session. `code` is
    // arbitrary — the fake token endpoint accepts any body.
    const callbackRes = await page.request.get(`/auth/jira/oauth/callback?code=fake-code&state=${encodeURIComponent(state)}`, { maxRedirects: 0 });
    expect(callbackRes.status()).toBe(302);
    // The `mode:'new'` single-site bootstrap lands IN the workspace, no query
    // string (`completeJiraNewLogin`'s `finish()`, routes/jira-auth.js) — this
    // is the add-source arm's `?provider_ok=jira`, not this one.
    // LIN-3382: the key is the one rule's pure function of the stable ids,
    // `jira-<cloudId>-<6 hex of sha256(W)>` (here cloud `test-oauth-cloud-id`),
    // whatever durable state earlier specs left in this server's stores; there is
    // no legacy tenant key (`acme`) any more. The exact shape is pinned in
    // tests/unit/workspace-urlkey.test.js.
    const landed = callbackRes.headers()['location'];
    expect(landed).toMatch(/^\/workspace\/jira-test-oauth-cloud-id-[0-9a-f]{6}\/$/);
    // The per-key reset for the workspace the callback put in the session (finding-7515d097): another sign-in spec lands
    // on the same urlKey and account, and its held page copy must not answer this seed's reads.
    const reset = await page.request.post('/test/reset-session-keys');
    expect(reset.ok(), await reset.text()).toBe(true);

    // Dashboard: the post-redirect read resolves through the SAME seeded
    // `clientFactory` fake (JiraProvider._clientFor's OAuth arm), proving the
    // seeding call in step 1 covers both the identity probe and this read —
    // no third fake HTTP endpoint required.
    // LIN-4119: the project header is a project section, which the backlog page holds (the landing above is Home's URL).
    await page.goto(`${landed}backlog`);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('.project-header:has-text("Engineering")')).toBeVisible();

    // Session shape via a page-rendered signal, not `req.session` directly —
    // the zero-Linear/zero-GitHub premise (mirrors LIN-1890's own check
    // above): exactly one connected workspace, named from the fake site.
    await expect(page.locator(SWITCH_ROWS)).toHaveCount(1);
    await expect(page.locator(SELECTORS.nav.workspaceName)).toContainText('Acme');
  });
});

// ---------------------------------------------------------------------------
// LIN-4637 — the daily Jira path, walked once end to end.
//
// Every describe above proves one piece (reads, the write lane, the OAuth callback, the prompt leg). This one walks
// the path a person takes at work on a company Jira, in order, so a break between two pieces fails here at the step
// that broke: sign in with Jira; Home's Up next; pick an assignee and find it still applied on a later visit; search;
// open the task; the ✦ next step (the recommend stream stubbed in the browser, so nothing reaches OpenRouter); Copy;
// then the agent, holding only what Copy gave it, reads the task and marks it done through Harbour's API.
//
// The Jira fake is a process-level singleton (`provider.configure` in routes/test.js) and Playwright runs files in
// parallel, so another file's default reseed mid-walk used to wipe this seed's tasks (finding-915f5fe5; measured: the
// walk failed at search when run beside the other Jira-seeding files). The walk signs in through the real callback,
// whose cloud (`test-oauth-cloud-id`) no other spec's credential uses, so it seeds that cloud's own fake
// (/test/seed-jira-sign-in), which no other seed replaces. It stays in this file beside LIN-2001, the one other spec
// that seeds that fake, so the two never run at once.
//
// The seed is defaultJiraSeed plus what the walk needs, by spread (the shared seed's statuses and counts are pinned by
// other specs and by tests/unit/proxy-jira-write-routes.test.js): a second epic, unstarted tasks under each epic
// assigned to two people, so the filter visibly changes Up next, and an In Progress task with a word nothing else
// carries. It keeps both done-category statuses ("Done" and "Won't Do"), as a real company Jira has.
//
// The opened task is In Progress on purpose. A viewer with no runner gets the copy-first view (public/prompt-section.js
// renderCopyIdle), whose one action writes the step's prompt: a To Do task's step is the Plan template (no AI), and a
// started task's is the selector's next step (`__ai__`, lib/task-board-view.js COPY_NEXT). So the AI next step the
// path asks for is the started task's "Write the prompt".
// ---------------------------------------------------------------------------
const PAYMENTS_EPIC = { id: '10510', key: 'ENG-10', fields: { issuetype: { id: '10000', name: 'Epic', hierarchyLevel: 1 }, summary: 'Payments' } };
const ENGINEERING_EPIC = { id: '10500', key: 'ENG-0', fields: { issuetype: { id: '10000', name: 'Epic', hierarchyLevel: 1 }, summary: 'Engineering' } };
const ENG_PROJECT = { id: '10001', key: 'ENG', name: 'Engineering' };
const TODO = { id: '101', name: 'To Do', statusCategory: { key: 'new' } };
const IN_PROGRESS = { id: '102', name: 'In Progress', statusCategory: { key: 'indeterminate' } };
const ADA = { accountId: 'acc-ada', displayName: 'Ada Lovelace' };
const GRACE = { accountId: 'acc-grace', displayName: 'Grace Hopper' };

function walkIssue(id, key, summary, status, assignee, epic, extra = {}) {
  return {
    id, key,
    fields: {
      summary,
      description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `${summary}.` }] }] },
      status, project: ENG_PROJECT,
      created: `2026-02-${String(Number(id) % 28 || 1).padStart(2, '0')}T00:00:00.000Z`, duedate: null, resolutiondate: null,
      labels: [], assignee, parent: epic,
      ...extra,
    },
  };
}

const WALK_TASK = 'ENG-14';
const WALK_WORD = 'zeppelin';
const dailyPathSeed = {
  ...defaultJiraSeed,
  issues: [
    ...defaultJiraSeed.issues,
    { id: PAYMENTS_EPIC.id, key: PAYMENTS_EPIC.key, fields: {
      summary: 'Payments', description: null, issuetype: PAYMENTS_EPIC.fields.issuetype, status: TODO, project: ENG_PROJECT,
      created: '2025-12-02T00:00:00.000Z', duedate: null, resolutiondate: null, labels: [], assignee: null, parent: null,
    } },
    walkIssue('20011', 'ENG-11', 'Draft the onboarding checklist', TODO, ADA, ENGINEERING_EPIC),
    walkIssue('20012', 'ENG-12', 'Reconcile the ledger totals', TODO, GRACE, PAYMENTS_EPIC),
    walkIssue('20013', 'ENG-13', 'Retire the legacy invoice job', TODO, ADA, PAYMENTS_EPIC),
    walkIssue('20014', WALK_TASK, `Fix the ${WALK_WORD} checkout timeout`, IN_PROGRESS, GRACE, PAYMENTS_EPIC, {
      // Both done-category moves a company workflow offers; the agent must pick "Done", not "Won't Do".
      _transitions: [
        { id: '41', name: 'Done', to: { id: '103', name: 'Done', statusCategory: { key: 'done' } } },
        { id: '42', name: "Won't Do", to: { id: '104', name: "Won't Do", statusCategory: { key: 'done' } } },
      ],
    }),
  ],
};

const WALK_REASONING = 'The checkout timeout is the task in flight; plan the fix before changing code.';
const WALK_PROMPT = `## Next step for ${WALK_TASK}\n\nFind where the ${WALK_WORD} checkout call times out and write the plan.`;
const WALK_SSE = [
  { phase: 'reasoning' },
  { section: 'reasoning', content: WALK_REASONING },
  { phase: 'prompt' },
  { section: 'prompt', content: WALK_PROMPT },
  '[DONE]',
].map((f) => (typeof f === 'string' ? `data: ${f}\n\n` : `data: ${JSON.stringify(f)}\n\n`)).join('');

const upNextIds = (page) => page.locator(SELECTORS.homeDesk.upNextRows).evaluateAll((rows) => rows.map((r) => r.dataset.identifier));
const runningIds = (page) => page.locator(`${SELECTORS.homeDesk.runningItems} [data-testid="issue-line"]`).evaluateAll((rows) => rows.map((r) => r.dataset.identifier));

test.describe('LIN-4637 — the daily Jira path, end to end', () => {
  test('sign in, Home, a remembered assignee, search, open, ✦ next step, Copy, and the agent marks it done', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const recommendRequests = [];
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname;
      if (path.includes('/api/recommend/') && !path.endsWith('/api/recommend/status')) recommendRequests.push(req.url());
    });

    let urlKey;
    await test.step('sign in with Jira (the real begin and callback)', async () => {
      // The sign-in cloud's own fake (no session is set), so no other file's reseed can swap it mid-walk.
      const seeded = await page.request.post('/test/seed-jira-sign-in', { data: { seed: dailyPathSeed } });
      expect(seeded.ok(), await seeded.text()).toBe(true);

      const begin = await page.request.post('/auth/jira/oauth?mode=new', { maxRedirects: 0 });
      expect(begin.status()).toBe(302);
      const state = new URL(begin.headers()['location']).searchParams.get('state');
      const callback = await page.request.get(`/auth/jira/oauth/callback?code=fake-code&state=${encodeURIComponent(state)}`, { maxRedirects: 0 });
      expect(callback.status()).toBe(302);
      const landed = callback.headers()['location'];
      urlKey = landed.match(/^\/workspace\/(jira-[^/]+)\/$/)?.[1];
      expect(urlKey, `callback landed at ${landed}`).toBeTruthy();
      // The per-key reset for the workspace just signed in to (finding-7515d097). The LIN-2001 test above signs in on the
      // same cloud, urlKey and account with the default seed, and LIN-4648 holds a page copy per (urlKey, account, team),
      // so without this Home serves that seed's tasks, not this walk's.
      const reset = await page.request.post('/test/reset-session-keys');
      expect(reset.ok(), await reset.text()).toBe(true);
      expect((await reset.json()).urlKeys).toEqual([urlKey]);

      // Clear any assignee an earlier run or retry stored for this account: the sign-in path runs no seed reset.
      await page.goto(`/workspace/${urlKey}/?assignee=all`);
      await expect(page.locator(SELECTORS.nav.workspaceName)).toContainText('Acme');
    });

    const home = () => `/workspace/${urlKey}/`;

    await test.step('Home: Running holds the work in flight, Up next a task from each epic', async () => {
      await page.goto(home());
      await page.waitForLoadState('networkidle');
      await expect(page.locator('#assignee-toggle')).toHaveText('all');
      expect(await runningIds(page)).toEqual(expect.arrayContaining(['ENG-2', WALK_TASK]));
      const upNext = await upNextIds(page);
      expect(upNext.some((id) => ['ENG-1', 'ENG-11'].includes(id)), `Up next ${upNext}`).toBe(true);
      expect(upNext.some((id) => ['ENG-12', 'ENG-13'].includes(id)), `Up next ${upNext}`).toBe(true);
    });

    await test.step('pick an assignee; a later visit with no query still has it applied', async () => {
      await page.locator('#assignee-toggle').click();
      await page.locator(`#assignee-options .nav-option[data-assignee="${GRACE.displayName}"]`).click();
      await expect(page.locator('#assignee-toggle')).toHaveText(GRACE.displayName);

      // A later visit: a new tab on the plain Home URL, so nothing carries over but what the server remembered.
      const later = await context.newPage();
      await later.goto(home());
      await later.waitForLoadState('networkidle');
      await expect(later).toHaveURL(new RegExp(`/workspace/${urlKey}/$`));
      await expect(later.locator('#assignee-toggle')).toHaveText(GRACE.displayName);
      expect(await upNextIds(later)).toEqual(['ENG-12']);
      expect(await runningIds(later)).toEqual([WALK_TASK]);
      await later.close();
    });

    await test.step('search from the rail finds the task', async () => {
      await page.goto(home());
      await page.locator(SELECTORS.nav.railSearch).fill(WALK_WORD);
      await page.locator(SELECTORS.nav.railSearch).press('Enter');
      await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/search\\?q=${WALK_WORD}`));
      const rows = page.locator(SELECTORS.search.result);
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toHaveAttribute('data-identifier', WALK_TASK);
      await expect(rows.first()).toHaveAttribute('data-done', 'false');
    });

    let component;
    await test.step('open the task', async () => {
      // The ✦ action needs AI configured. The callback regenerated the session, so the key is set after it.
      expect((await page.request.post('/test/set-openrouter-key')).ok()).toBe(true);
      await page.locator(SELECTORS.search.resultFor(WALK_TASK)).locator('[data-testid="search-result-link"]').click();
      await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/task/${WALK_TASK}`));
      await expect(page.locator(SELECTORS.nav.heading)).toHaveText(`Fix the ${WALK_WORD} checkout timeout`);
      component = page.locator('.prompt-section').first();
      await expect(component).toBeVisible();
    });

    await test.step('✦ next step writes the AI prompt (stream stubbed), and only on the click', async () => {
      await page.route('**/api/recommend/*/stream*', (route) =>
        route.fulfill({ status: 200, contentType: 'text/event-stream', body: WALK_SSE }));
      const write = component.locator('[data-testid="opened-task-write"]');
      await expect(write).toHaveAttribute('data-prompt', '__ai__');
      await expect(write).toBeEnabled();
      expect(recommendRequests).toEqual([]);
      await write.click();
      await expect(component).toHaveAttribute('data-phase', 'fresh', { timeout: 15000 });
      await expect(component.locator('[data-prompt-body]')).toContainText(`Find where the ${WALK_WORD} checkout call times out`);
      await expect(component).toContainText(WALK_REASONING);
      expect(recommendRequests.length).toBe(1);
    });

    let clip;
    await test.step('Copy puts the prompt and the agent access block on the clipboard', async () => {
      // The person never turned agent access off, so it is on here, as on Home (unset means ON).
      await expect(component.locator('[data-testid="opened-task-progress-key"]')).toBeChecked();
      await component.locator('[data-testid="opened-task-copy"]').click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('Workspace API access');
      clip = await page.evaluate(() => navigator.clipboard.readText());
      expect(clip).toContain(`Find where the ${WALK_WORD} checkout call times out`);
      expect(clip).toContain('/api/proxy/instructions');
    });

    await test.step('the agent, with only what Copy gave it, reads the task and marks it done', async () => {
      // The bootstrap and the server it names, pinned from the copied text (the opened task's own wording).
      const [, bootstrap, base] = clip.match(/-H "Authorization: Bearer (\S+)" (\S+)\/api\/proxy\/token\n/) || [];
      expect(bootstrap, 'the copy carries a bootstrap token').toBeTruthy();
      // A fresh request context with no cookies: the agent is not the browser.
      const agent = await playwrightRequest.newContext({ baseURL: base });
      try {
        const exchanged = await agent.post('/api/proxy/token', { headers: { Authorization: `Bearer ${bootstrap}` } });
        expect(exchanged.status(), await exchanged.text()).toBe(200);
        const { token, scope } = await exchanged.json();
        expect(scope).toBe('readWrite');
        const auth = { Authorization: `Bearer ${token}` };

        const read = await agent.get(`/api/proxy/issues/${WALK_TASK}`, { headers: auth });
        expect(read.status(), await read.text()).toBe(200);
        const issue = await read.json();
        expect(issue.identifier).toBe(WALK_TASK);
        expect(issue.title).toBe(`Fix the ${WALK_WORD} checkout timeout`);
        expect(issue.state?.type).toBe('started');

        // The done status by id: a company Jira has two done-category statuses, and the agent picks "Done".
        // (By name or alias, "Done" resolves too since LIN-4642 reads "Won't Do" as canceled; the id stays the exact ref.)
        const teams = await (await agent.get('/api/proxy/teams', { headers: auth })).json();
        const team = teams.teams.find((t) => t.key === 'ENG');
        expect(team, JSON.stringify(teams)).toBeTruthy();
        const { states } = await (await agent.get(`/api/proxy/states/${team.id}`, { headers: auth })).json();
        const done = states.find((st) => st.name === 'Done');
        expect(done?.type).toBe('completed');

        const patched = await agent.patch(`/api/proxy/issues/${WALK_TASK}`, { headers: auth, data: { stateId: done.id } });
        expect(patched.status(), await patched.text()).toBe(200);

        const reread = await (await agent.get(`/api/proxy/issues/${WALK_TASK}`, { headers: auth })).json();
        expect(reread.state?.name).toBe('Done');
        expect(reread.state?.type).toBe('completed');
      } finally {
        await agent.dispose();
      }

      // And the person sees it: the search page marks the task done.
      await page.goto(`/workspace/${urlKey}/search?q=${WALK_WORD}`);
      await expect(page.locator(SELECTORS.search.resultFor(WALK_TASK))).toHaveAttribute('data-done', 'true');
    });
  });

  // finding-7515d097: a second sign-in on the same cloud lands on the same urlKey and account, and LIN-4648 holds Home's
  // page copy per (urlKey, account, team) for minutes. The reset after the callback is what makes the second seed's data
  // reach Home; without it Home serves the first seed's copy. This pins that order-free, in one test.
  test('a second sign-in with a different seed sees the new seed on Home, not the first one\'s held copy', async ({ page }) => {
    const signIn = async (seed) => {
      const seeded = await page.request.post('/test/seed-jira-sign-in', { data: { seed } });
      expect(seeded.ok(), await seeded.text()).toBe(true);
      const begin = await page.request.post('/auth/jira/oauth?mode=new', { maxRedirects: 0 });
      const state = new URL(begin.headers()['location']).searchParams.get('state');
      const callback = await page.request.get(`/auth/jira/oauth/callback?code=fake-code&state=${encodeURIComponent(state)}`, { maxRedirects: 0 });
      expect(callback.status()).toBe(302);
      const reset = await page.request.post('/test/reset-session-keys');
      expect(reset.ok(), await reset.text()).toBe(true);
      return callback.headers()['location'];
    };

    const first = await signIn(defaultJiraSeed);
    await page.goto(`${first}?assignee=all`);
    await page.waitForLoadState('networkidle');
    expect(await runningIds(page)).not.toContain(WALK_TASK);

    const second = await signIn(dailyPathSeed);
    expect(second).toBe(first);
    await page.goto(`${second}?assignee=all`);
    await page.waitForLoadState('networkidle');
    expect(await runningIds(page)).toContain(WALK_TASK);
  });
});

// ---------------------------------------------------------------------------
// LIN-4644 — "Me" on Jira, through the real sign-in.
//
// Jira tells Harbour who signed in: the callback stores `/myself`'s displayName on the account (LIN-4493), and that
// stored name is Me (server.js canFilterByMeFor / resolveAssigneeSelection). The sign-in fake's `/myself` is Tester
// (lib/providers/jira/fake-client.js), so the seed gives Tester one unstarted and one started task beside Ada's and
// Grace's. Before LIN-4644 the Me row did not render on Jira at all (the gate was `supports('viewer')`, false for Jira).
// It stays in this file with the other sign-in-fake specs, so none of them runs at once.
// ---------------------------------------------------------------------------
const TESTER = { accountId: 'fake-account', displayName: 'Tester' };
const meSeed = {
  ...dailyPathSeed,
  issues: [
    ...dailyPathSeed.issues,
    walkIssue('20015', 'ENG-15', 'Write the Me release note', TODO, TESTER, ENGINEERING_EPIC),
    walkIssue('20016', 'ENG-16', 'Pair on the Me filter review', IN_PROGRESS, TESTER, PAYMENTS_EPIC),
  ],
};

test.describe('LIN-4644 — "Me" on Jira', () => {
  test('a person signed in with Jira gets a Me row that shows only their tasks, and is remembered', async ({ page, context }) => {
    const seeded = await page.request.post('/test/seed-jira-sign-in', { data: { seed: meSeed } });
    expect(seeded.ok(), await seeded.text()).toBe(true);
    const begin = await page.request.post('/auth/jira/oauth?mode=new', { maxRedirects: 0 });
    const state = new URL(begin.headers()['location']).searchParams.get('state');
    const callback = await page.request.get(`/auth/jira/oauth/callback?code=fake-code&state=${encodeURIComponent(state)}`, { maxRedirects: 0 });
    expect(callback.status()).toBe(302);
    const home = callback.headers()['location'];
    // The per-key reset after the callback (finding-7515d097), as the walk above does.
    const reset = await page.request.post('/test/reset-session-keys');
    expect(reset.ok(), await reset.text()).toBe(true);

    // Start from no remembered choice: the sign-in path runs no seed reset.
    await page.goto(`${home}?assignee=all`);
    await page.waitForLoadState('networkidle');
    expect(await runningIds(page)).toEqual(expect.arrayContaining(['ENG-16', WALK_TASK]));

    const meOption = page.locator('#assignee-options .nav-option[data-assignee="me"]');
    await expect(meOption).toHaveCount(1);
    await page.locator('#assignee-toggle').click();
    await meOption.click();
    await expect(page.locator('#assignee-toggle')).toHaveText('me');
    await page.waitForLoadState('networkidle');
    expect(await upNextIds(page)).toEqual(['ENG-15']);
    expect(await runningIds(page)).toEqual(['ENG-16']);

    // Remembered: a new tab on the bare Home URL still has Me applied.
    const later = await context.newPage();
    await later.goto(home);
    await later.waitForLoadState('networkidle');
    await expect(later).toHaveURL(new RegExp(`${home}$`));
    await expect(later.locator('#assignee-toggle')).toHaveText('me');
    expect(await upNextIds(later)).toEqual(['ENG-15']);
    expect(await runningIds(later)).toEqual(['ENG-16']);

    // /backlog offers the same Me, applies the remembered choice, and lists only Tester's tasks (its project sections hold
    // the unstarted work; the started ENG-16 is Home's Running).
    await later.goto(`${home}backlog`);
    await later.waitForLoadState('networkidle');
    await expect(later.locator('#assignee-options .nav-option[data-assignee="me"]')).toHaveCount(1);
    await expect(later.locator('#assignee-toggle')).toHaveText('me');
    const backlogIds = await later.locator('[data-testid="issue-line"]').evaluateAll((rows) => rows.map((r) => r.dataset.identifier));
    expect(backlogIds).toContain('ENG-15');
    expect(backlogIds.filter((id) => !['ENG-15', 'ENG-16'].includes(id)), `backlog rows ${backlogIds}`).toEqual([]);
    await later.close();

    // Leave no remembered Me behind for the other sign-in specs on this account.
    await page.goto(`${home}?assignee=all`);
  });
});
