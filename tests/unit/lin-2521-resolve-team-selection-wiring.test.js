// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2521: resolveTeamSelection(req, workspace) lifts team persist/restore
 * out of the dashboard route alone into a shared helper, called from all five
 * team-filterable routes AND threaded (never re-read) through the post-401
 * refresh/retry chain (handleUnauthorizedError -> handleTokenRefreshAndRetry
 * -> renderDashboardAfterRefresh).
 *
 * server.js is not import-safe in a unit test (it connects to Mongo and calls
 * app.listen() at module load) — the same constraint documented in
 * tests/unit/lin-1503-github-family-401-remint.test.js and
 * tests/unit/workspace-token-refresh.test.js's Block E. This is a source-text
 * pin, not a behavioral test, following that established precedent: it proves
 * the WIRING (resolveTeamSelection is the sole `req.query.team` read site;
 * every route feeds it its own resolved teamId; the retry chain threads that
 * same value through to the re-render) that AC4's "401-refresh path on
 * /swim?team=X re-renders with selectedTeamId/teams preserved" depends on.
 * The actual cross-route PERSISTENCE behavior (AC1/AC3) is proven
 * behaviorally over real HTTP in tests/e2e/error-handling.spec.js's "Team
 * persistence across all five routes (LIN-2521)" describe block — that suite
 * is mutation-checked (fails against the pre-fix server.js, passes against
 * the fix). The genuine 401-triggering behavioral scenario is not currently
 * reachable in e2e without new test-only credential-expiry infrastructure,
 * which is out of this ticket's scope — flagged here rather than silently
 * assumed covered.
 *
 * Run with: node --test tests/unit/lin-2521-resolve-team-selection-wiring.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { renderDashboardAfterRefresh as renderRefreshedDashboard } from '../../lib/dashboard-refresh.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(__dirname, '../../server.js'), 'utf8');
// Comments legitimately name the very things a "must appear exactly once"
// check counts (e.g. resolveTeamSelection's own JSDoc explains it is the sole
// req.query.team read site) — strip comments before counting CODE occurrences,
// mirroring tests/unit/lin-2370-browser-copy-prompt-provider-identity.test.js.
const SERVER_CODE_ONLY = SERVER_SRC
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

function sliceFunction(name, signatureLine) {
  const startIdx = SERVER_SRC.indexOf(signatureLine);
  assert.notEqual(startIdx, -1, `expected to find ${name} in server.js`);
  // Every function this file slices is followed by a blank line then the next
  // top-level `/**` doc comment or `app.` route registration — find whichever
  // comes first after the start.
  const afterStart = startIdx + signatureLine.length;
  const nextDoc = SERVER_SRC.indexOf('\n/**', afterStart);
  const nextApp = SERVER_SRC.indexOf('\napp.', afterStart);
  const candidates = [nextDoc, nextApp].filter(i => i !== -1);
  assert.ok(candidates.length > 0, `expected to find the end of ${name}`);
  const endIdx = Math.min(...candidates);
  return SERVER_SRC.slice(startIdx, endIdx);
}

describe('LIN-2521 — resolveTeamSelection is the sole req.query.team read site', () => {
  test('req.query.team is read exactly once in the whole file, inside resolveTeamSelection', () => {
    const matches = [...SERVER_CODE_ONLY.matchAll(/req\.query\.team\b/g)];
    assert.equal(matches.length, 1, `expected exactly one req.query.team read, found ${matches.length}`);

    const resolveIdx = SERVER_CODE_ONLY.indexOf('async function resolveTeamSelection(req, workspace) {');
    assert.notEqual(resolveIdx, -1, 'expected resolveTeamSelection to be defined');
    const resolveEndIdx = SERVER_CODE_ONLY.indexOf('\n}', resolveIdx);
    assert.ok(matches[0].index > resolveIdx && matches[0].index < resolveEndIdx,
      'the sole req.query.team read must be inside resolveTeamSelection');
  });

  test('isPersistableTeamRef is referenced exactly once in server.js — the cap is carried, not duplicated per route', () => {
    const matches = [...SERVER_CODE_ONLY.matchAll(/\bisPersistableTeamRef\(/g)];
    assert.equal(matches.length, 1, `expected exactly one isPersistableTeamRef( call, found ${matches.length} — a route parsing raw ?team= itself would bypass the shared cap`);
  });

  // LIN-4024: the Home rows route is the sixth team-filterable route. Its rows must match the page's own, so it
  // takes the team and assignee the page takes.
  // LIN-4119: the backlog page is the seventh. It shows the same project sections, so it filters the same way.
  test('resolveTeamSelection is called from exactly the seven team-filterable routes', () => {
    const callSites = [...SERVER_SRC.matchAll(/const \{ teamId \} = await resolveTeamSelection\(req, workspace\);/g)];
    assert.equal(callSites.length, 7, `expected 7 call sites (dashboard, swipe, swim, ship, roadmap, home-rows, backlog), found ${callSites.length}`);

    const routeMarkers = [
      "app.get('/workspace/:urlKey/', workspaceFromUrl, async (req, res) => {",
      "app.get('/workspace/:urlKey/swipe/:identifier?', workspaceFromUrl, async (req, res) => {",
      "app.get('/workspace/:urlKey/swim', workspaceFromUrl, async (req, res) => {",
      "app.get('/workspace/:urlKey/ship', workspaceFromUrl, async (req, res) => {",
      "app.get('/workspace/:urlKey/roadmap', workspaceFromUrl, async (req, res) => {",
      "app.get('/workspace/:urlKey/api/home-rows', workspaceFromUrl, async (req, res) => {",
      "app.get('/workspace/:urlKey/backlog', workspaceFromUrl, async (req, res) => {",
    ];
    for (const marker of routeMarkers) {
      const routeIdx = SERVER_SRC.indexOf(marker);
      assert.notEqual(routeIdx, -1, `expected to find route registration: ${marker}`);
      const nextRouteIdx = SERVER_SRC.indexOf('\napp.get(', routeIdx + marker.length);
      const body = SERVER_SRC.slice(routeIdx, nextRouteIdx === -1 ? routeIdx + 4000 : nextRouteIdx);
      assert.match(body, /const \{ teamId \} = await resolveTeamSelection\(req, workspace\);/,
        `expected ${marker} to call resolveTeamSelection`);
    }
  });

  test('each of the six routes forwards its OWN resolved teamId into handleUnauthorizedError (never a shared/global one)', () => {
    const calls = [...SERVER_SRC.matchAll(/return handleUnauthorizedError\(workspace, req\.session, teamId, assigneeState, openRouterSource, res, error\);/g)];
    assert.equal(calls.length, 6, `expected 6 handleUnauthorizedError call sites carrying the route-local teamId (LIN-4119 adds backlog), found ${calls.length}`);
  });
});

describe('LIN-2521 — the refresh-retry chain threads teamId through, never re-reads req.query.team', () => {
  test('handleTokenRefreshAndRetry accepts teamId and forwards it unchanged to renderDashboardAfterRefresh', () => {
    const body = sliceFunction('handleTokenRefreshAndRetry',
      'async function handleTokenRefreshAndRetry(workspace, session, teamId, assigneeState, openRouterSource, res, { provider, exchange } = {}) {');
    assert.doesNotMatch(body, /req\.query/, 'must never read req.query directly — it has no req in scope');
    assert.match(body, /return renderDashboardAfterRefresh\(workspace, session, teamId, assigneeState, openRouterSource, res\);/,
      'must forward the SAME teamId parameter it received, not re-derive one');
  });

  test('renderDashboardAfterRefresh threads teamId into fetchAndPrepareProjects and the resulting selectedTeamId/teams into renderPage', async () => {
    // Behavioural (LIN-4016): the render tail is lib/dashboard-refresh.js, run here with its reads faked.
    const workspace = { id: 'ws-1', urlKey: 'acme' };
    const session = { workspaces: [workspace] };
    const teams = [{ id: 't1', name: 'One' }, { id: 't2', name: 'Two' }];
    const fetched = [];
    const rendered = [];
    await renderRefreshedDashboard({
      customPromptsStore: { list: async () => [] },
      getDeployInfo: () => ({}),
      getFeatureFlags: () => ({}),
      getProviderForWorkspace: () => ({ supports: () => false }),
      fetchAndPrepareProjects: async (...args) => {
        fetched.push(args);
        return { trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme', teams, selectedTeamId: 't2', showSource: false, truncated: false, availableAssignees: [], appliedAssigneeName: null, degradedSources: [] };
      },
      resolveRunControls: async () => ({ runControls: false, runSetup: false }),
      homeRowStates: async () => null,
      orderIssuesForSwipe: () => [],
      renderPage: (trees, inProgressTrees, recentActivityTrees, organizationName, options) => { rendered.push(options); return '<html/>'; },
    }, { workspace, session, teamId: 't2', assigneeState: { selectedAssignee: 'all', resolvedAssigneeName: null }, openRouterSource: null, res: { send: (html) => html } });
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0][1], 't2', 'the received teamId is passed into fetchAndPrepareProjects, not re-derived');
    assert.equal(rendered[0].selectedTeamId, 't2', 'the selected team comes from the same resolved fetch');
    assert.deepEqual(rendered[0].teams, teams, 'the team list reaches renderPage from the same resolved fetch, so the 401-refresh re-render preserves it');
  });

  test('handleUnauthorizedError accepts teamId and forwards it unchanged to both renderDashboardAfterRefresh and handleTokenRefreshAndRetry, never re-reading req.query', () => {
    const body = sliceFunction('handleUnauthorizedError',
      'async function handleUnauthorizedError(workspace, session, teamId, assigneeState, openRouterSource, res, error = null) {');
    assert.doesNotMatch(body, /req\.query/, 'must never read req.query directly — it has no req in scope');
    assert.match(body, /return await renderDashboardAfterRefresh\(workspace, session, teamId, assigneeState, openRouterSource, res\);/);
    assert.match(body, /return await handleTokenRefreshAndRetry\(workspace, session, teamId, assigneeState, openRouterSource, res, \{ provider, exchange \}\);/);
  });
});

describe('LIN-2526 — resolveAssigneeSelection is threaded the same way teamId is', () => {
  test('resolveAssigneeSelection is called from all seven team-filterable routes', () => {
    // The dashboard route reuses its own `provider` local (needed separately
    // for canFilterByMe) rather than re-deriving it inline, so it matches a
    // slightly different call shape than the other four routes.
    const genericCallSites = [...SERVER_SRC.matchAll(/const assigneeState = await resolveAssigneeSelection\(req, getProviderForWorkspace\(workspace\), getWorkspaceCallScope\(workspace\)\);/g)];
    // LIN-4643: those three also hand in the remembered choice (resolveAssigneeChoice) as a fourth argument.
    const dashboardCallSites = [...SERVER_SRC.matchAll(/const assigneeState = await resolveAssigneeSelection\(req, provider, getWorkspaceCallScope\(workspace\), assigneeChoice\);/g)];
    const total = genericCallSites.length + dashboardCallSites.length;
    assert.equal(total, 7, `expected 7 resolveAssigneeSelection call sites (dashboard, swipe, swim, ship, roadmap, home-rows, backlog), found ${total}`);
    // The dashboard, the Home rows route and the backlog page all reuse their provider local (each needs it for the page's own filter).
    assert.equal(dashboardCallSites.length, 3, 'expected the dashboard, the home-rows route and the backlog page to use the provider-reuse shape');
  });

  test('the dashboard route threads resolvedAssigneeName into fetchAndPrepareProjects and selectedAssignee/availableAssignees into renderPage', () => {
    const startIdx = SERVER_SRC.indexOf("app.get('/workspace/:urlKey/', workspaceFromUrl, async (req, res) => {");
    assert.notEqual(startIdx, -1);
    const endIdx = SERVER_SRC.indexOf('\n// ====', startIdx);
    const body = SERVER_SRC.slice(startIdx, endIdx === -1 ? startIdx + 4000 : endIdx);
    assert.match(body, /assigneeName: assigneeState\.resolvedAssigneeName/);
    // LIN-2550: the label is gated on the filter the render APPLIED, so
    // `assigneeState.selectedAssignee` now reaches renderPage only through
    // that gate. Pinning the gated expression (rather than loosening the
    // assertion to a bare field name) is what keeps a regression that drops
    // the gate — and re-asserts an unapplied filter — failing here.
    assert.match(body, /selectedAssignee: appliedAssigneeName \? assigneeState\.selectedAssignee : 'all'/);
    assert.match(body, /availableAssignees/);
  });
});

test('LIN-2521 AC2 — isPersistableTeamRef import is unchanged (still from lib/workspace.js, not re-implemented)', () => {
  assert.match(SERVER_SRC, /import \{[^}]*\bisPersistableTeamRef\b[^}]*\} from '\.\/lib\/workspace\.js'/s);
});
