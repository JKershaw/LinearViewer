// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2550: the dashboard's assignee selector could display a filter name
 * while rendering the UNFILTERED board.
 *
 * `resolveAssigneeSelection` returns `selectedAssignee: <the literal name>`
 * for any `?assignee=` value without checking it exists in the loaded set, and
 * `fetchAndPrepareProjects` applies the filter only `if (matchedIds.size > 0)`
 * — so an unmatched name degrades to unfiltered (deliberately: John's ruling
 * is show the board, not an empty page) while the navbar kept asserting the
 * filter. Reachable by ordinary clicking, not URL editing: `buildFilterUrl`
 * preserves `?assignee=` across a team change, so picking a team the selected
 * person has no issues in strands a stale name in the URL.
 *
 * The fix threads `appliedAssigneeName` — the filter the render ACTUALLY
 * applied, null when it degraded — out of `fetchAndPrepareProjects`, and both
 * dashboard render paths label the selector off that instead of off the raw
 * request. This is the assignee half of the invariant LIN-2520's R4 tightened
 * for the team filter: the URL must not claim a scope the render didn't apply.
 *
 * server.js is not import-safe in a unit test (it connects to Mongo and calls
 * app.listen() at module load) — the same documented constraint behind
 * tests/unit/lin-2006-refresh-truncation.test.js, whose slicing harness this
 * file reuses deliberately: both dashboard render paths are pinned, because
 * the post-401 refresh tail carries assignee state forward (LIN-2526 F2) and
 * would otherwise re-introduce the lying label on its own.
 *
 * Run with: node --test tests/unit/lin-2550-assignee-label-tracks-applied-filter.test.js
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { liveConsoleOn } from '../../lib/run-controls.js';
import { buildHomeView } from '../../lib/home-view.js';
import { renderDashboardAfterRefresh } from '../../lib/dashboard-refresh.js';
import { readHaltForPoll, POLL_HALT_READ_TIMEOUT_MS } from '../../lib/poll-halt.js';
import { gatherHomePage, homeRowDataFor } from '../../lib/home-pipeline.js';
import { readCutOf } from '../../lib/components/read-notice.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(__dirname, '../../server.js'), 'utf8');

/**
 * The primary dashboard route handler — `app.get('/workspace/:urlKey/',
 * workspaceFromUrl, async (req, res) => {...})`. Bounded by the section-header
 * comment that follows it, and brace-balance checked, so a reformat fails
 * loudly here rather than as a SyntaxError inside vm.runInContext.
 */
function slicePrimaryDashboardRouteHandler() {
  const routePrefix = "app.get('/workspace/:urlKey/', workspaceFromUrl, ";
  const startMarker = `${routePrefix}async (req, res) => {`;
  const startIdx = SERVER_SRC.indexOf(startMarker);
  assert.notEqual(startIdx, -1, 'expected to find the primary dashboard route (GET /workspace/:urlKey/) in server.js');
  const handlerStart = startIdx + routePrefix.length;

  const endMarker = '\n})\n\n// =============================================================================\n// Workspace-Prefixed Dashboard Routes';
  const endIdx = SERVER_SRC.indexOf(endMarker, startIdx);
  assert.notEqual(endIdx, -1, 'expected the "Workspace-Prefixed Dashboard Routes" comment block bounding the primary dashboard route — if this fails the route was moved/reformatted and this harness needs re-anchoring');

  const handler = SERVER_SRC.slice(handlerStart, endIdx + 2);
  assert.equal(
    (handler.match(/{/g) || []).length,
    (handler.match(/}/g) || []).length,
    'the sliced primary dashboard route handler must be brace-balanced — if this fails the route was reformatted and this harness needs re-anchoring'
  );
  return handler;
}

/**
 * `fetchAndPrepareProjects`'s output, with the assignee-applied field under
 * test. Everything else is the shape the render tail destructures.
 */
function fetchResult(appliedAssigneeName) {
  return {
    trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
    teams: [], selectedTeamId: null, showSource: false, truncated: false,
    availableAssignees: ['Charlie'], appliedAssigneeName
  };
}

/**
 * LIN-4118: the primary route gathers through the shared pipeline (lib/home-pipeline.js) rather than inline. The sandbox
 * gets the real entry point and the deps factory server.js defines, built from the same stubs the route's own reads use,
 * so the assertions below still see the route's real output through the real pipeline.
 */
function injectPipelineSandbox(context) {
  context.gatherHomePage = gatherHomePage;
  context.homePipelineDeps = () => ({
    fetchPageProjects: context.fetchAndPrepareProjects,
    orderIssuesForSwipe: context.orderIssuesForSwipe,
    homeRowStates: context.homeRowStates,
    writeTaskFacts: context.writeTaskFacts,
  });
}

function baseContext(calls, appliedAssigneeName, assigneeState) {
  const ctx = {
    UUID_REGEX: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    getDeployInfo: () => ({}),
    getOpenRouterSource: () => null,
    // LIN-4115: the primary route reads the halt through readHaltForPoll beside its fetch. No halt store here, so null.
    readHaltForPoll, POLL_HALT_READ_TIMEOUT_MS, workspaceHaltStore: null,
    userPreferencesStore: { setSelectedTeam: async () => {}, getSelectedTeam: async () => null },
    customPromptsStore: { list: async () => [] },
    fetchAndPrepareProjects: async () => fetchResult(appliedAssigneeName),
    // LIN-2944 P1: both dashboard render paths derive Home's top task over the
    // fetched trees via the shared ordering helper. These fixtures assert the
    // assignee LABEL, so an empty order (no top task) is the faithful stub.
    orderIssuesForSwipe: () => [],
    renderPage: (trees, inProgressTrees, recentActivityTrees, organizationName, options) => {
      calls.renderPageCallCount++;
      calls.renderPageOptions = options;
      return '<html/>';
    },
    getFeatureFlags: () => ({}),
    // LIN-3833: the Home row states; these sandboxes render no In Progress rows.
    homeRowStates: async () => null,
    // LIN-4068: the primary route hands the fetched set to the holder's write gate; this sandbox holds nothing.
    writeTaskFacts: () => ({ written: false, refusal: 'sandbox' }),
    // LIN-4024: the trimmed Home view the post-401 render builds (server.js); the real one is injected.
    buildHomeView,
    // LIN-4120: the route builds Home's rowData through the shared helper (lib/home-pipeline.js), the real one here.
    homeRowDataFor,
    requestFeatureFlags: async () => ({}),
    resolveRunControls: async () => ({ runControls: false, runSetup: false }),
    // LIN-3977: the post-401 Home render applies the promotion rule (server.js), so the real one is injected.
    liveConsoleOn,
    // LIN-4658: the route passes the read's cut and failed lists through the real helper (lib/components/read-notice.js).
    readCutOf,
    isAuthError: () => false,
    handleUnauthorizedError: async () => {},
    renderUpstreamAwareErrorPage: () => '<error/>',
    resolveTeamSelection: async () => ({ teamId: null }),
    // LIN-4643: the choice the route hands the resolver; the stubbed resolver below decides the state either way.
    resolveAssigneeChoice: async () => undefined,
    resolveAssigneeSelection: async () => assigneeState,
    // LIN-4644: whether the Me row is offered comes from the one Me rule (server.js canFilterByMeFor); offered here.
    canFilterByMeFor: async () => true,
    // LIN-4104 D2: the primary route reads the filled run button once per load; a workspace with no dispatch fills Next step.
    readFilledRung: async () => 'next-step', taskModeStore: null, accountStore: null,
    getProviderForWorkspace: () => ({ supports: () => true }),
    getWorkspaceCallScope: () => ({}),
    console: { log() {}, error() {} }
  };
  injectPipelineSandbox(ctx);
  return ctx;
}

async function runPrimaryDashboardRoute({ appliedAssigneeName, assigneeState }) {
  const calls = { renderPageOptions: null, renderPageCallCount: 0 };
  const workspace = { id: 'ws-1', urlKey: 'acme' };
  const req = {
    workspace,
    // LIN-4707: the full page (`load=full`) is the one that reads the tracker and threads its results; a bare load is the shell.
    query: { load: 'full' },
    session: { accountId: null, workspaces: [workspace] },
    get(header) { return header === 'host' ? 'example.com' : undefined; }
  };
  const res = {
    statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; }
  };

  const context = vm.createContext(baseContext(calls, appliedAssigneeName, assigneeState));
  const handler = vm.runInContext(`(${slicePrimaryDashboardRouteHandler()})`, context);
  await handler(req, res);
  return calls;
}

async function runRenderDashboardAfterRefresh({ appliedAssigneeName, assigneeState }) {
  const calls = { renderPageOptions: null, renderPageCallCount: 0 };
  const workspace = { id: 'ws-1', urlKey: 'acme' };
  const session = { workspaces: [workspace] };
  const res = { body: null, send(payload) { this.body = payload; return this; } };

  const base = baseContext(calls, appliedAssigneeName, assigneeState);
  await renderDashboardAfterRefresh({
    customPromptsStore: base.customPromptsStore,
    getDeployInfo: base.getDeployInfo,
    getFeatureFlags: base.getFeatureFlags,
    fetchAndPrepareProjects: base.fetchAndPrepareProjects,
    resolveRunControls: base.resolveRunControls,
    homeRowStates: base.homeRowStates,
    orderIssuesForSwipe: base.orderIssuesForSwipe,
    renderPage: base.renderPage,
  }, { workspace, session, teamId: null, assigneeState, canFilterByMe: true, openRouterSource: null, res });
  return calls;
}

const RUNNERS = [
  ['the primary dashboard route (GET /workspace/:urlKey/)', runPrimaryDashboardRoute],
  ['renderDashboardAfterRefresh (the post-401 refresh render tail)', runRenderDashboardAfterRefresh]
];

describe('LIN-2550 — the assignee selector labels the filter the render APPLIED', () => {
  for (const [label, run] of RUNNERS) {
    test(`${label}: an unmatched literal name degrades to unfiltered, so the selector reads "all"`, async () => {
      // The headline repro: ?assignee=Bob carried across a team change by
      // buildFilterUrl into a team Bob has no issues in. The board renders
      // unfiltered (correct, deliberate) — the label must not claim "Bob".
      const calls = await run({
        appliedAssigneeName: null,
        assigneeState: { selectedAssignee: 'Bob', resolvedAssigneeName: 'Bob' }
      });
      assert.equal(calls.renderPageCallCount, 1);
      assert.equal(
        calls.renderPageOptions.selectedAssignee,
        'all',
        'an unapplied assignee filter must not be asserted by the nav label — that is the URL claiming a scope the render did not apply'
      );
    });

    test(`${label}: ?assignee=me for a viewer with nothing assigned also reads "all"`, async () => {
      // Same degrade, reached without any stale URL at all: `me` resolves to a
      // real display name, that name matches no loaded issue, the full board
      // renders. The `me` row must not come back marked .selected.
      const calls = await run({
        appliedAssigneeName: null,
        assigneeState: { selectedAssignee: 'me', resolvedAssigneeName: 'Local User' }
      });
      assert.equal(calls.renderPageOptions.selectedAssignee, 'all');
    });

    test(`${label}: a filter that DID apply keeps its own label`, async () => {
      const calls = await run({
        appliedAssigneeName: 'Charlie',
        assigneeState: { selectedAssignee: 'Charlie', resolvedAssigneeName: 'Charlie' }
      });
      assert.equal(
        calls.renderPageOptions.selectedAssignee,
        'Charlie',
        'the control case — a filter that narrowed the board must still be shown as selected'
      );
    });

    test(`${label}: an applied \`me\` filter still labels \`me\`, not the resolved display name`, async () => {
      const calls = await run({
        appliedAssigneeName: 'Local User',
        assigneeState: { selectedAssignee: 'me', resolvedAssigneeName: 'Local User' }
      });
      assert.equal(calls.renderPageOptions.selectedAssignee, 'me');
    });

    test(`${label}: no filter requested at all is unchanged`, async () => {
      const calls = await run({
        appliedAssigneeName: null,
        assigneeState: { selectedAssignee: 'all', resolvedAssigneeName: null }
      });
      assert.equal(calls.renderPageOptions.selectedAssignee, 'all');
    });
  }
});

describe('LIN-2550 — fetchAndPrepareProjects reports what it applied', () => {
  // A source-level pin rather than a behavioural one: fetchAndPrepareProjects
  // is a ~180-line function over the provider fan-out, and the behaviour that
  // matters (degrade -> null) is proven end-to-end by
  // tests/e2e/assignee-filter.spec.js against real seeded data. What this
  // guards is the wiring the route tests above have to assume: that the field
  // exists, is set INSIDE the matched branch, and is returned.
  const SRC = SERVER_SRC.slice(
    SERVER_SRC.indexOf('async function fetchAndPrepareProjects('),
    SERVER_SRC.indexOf('async function fetchAndPrepareProjects(') + 20000
  );

  test('appliedAssigneeName is declared null and only ever assigned INSIDE the matched branch', () => {
    assert.match(SRC, /let appliedAssigneeName = null;/, 'expected the applied-filter accumulator to default to null (the degraded reading)');

    // Brace-matched, not index-compared. A plain "the assignment appears after
    // the guard" check is defeatable by moving the statement one line down,
    // past the branch's closing brace — which silently reintroduces the exact
    // defect (every requested filter reported as applied). Slice the branch
    // body by walking its braces and require the assignment to be within it.
    const guardMarker = 'if (matchedIds.size > 0) {';
    const guardIdx = SRC.indexOf(guardMarker);
    assert.notEqual(guardIdx, -1, 'expected the matched-branch guard — if this fails the filter seam was reshaped and this harness needs re-anchoring');

    let depth = 0;
    let end = -1;
    for (let i = guardIdx + guardMarker.length - 1; i < SRC.length; i++) {
      if (SRC[i] === '{') depth++;
      else if (SRC[i] === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    assert.notEqual(end, -1, 'expected the matched branch to be brace-balanced');

    const branchBody = SRC.slice(guardIdx + guardMarker.length, end);
    assert.match(
      branchBody,
      /appliedAssigneeName = assigneeName;/,
      'appliedAssigneeName must be assigned INSIDE the matched branch — assigning it outside reports every requested filter as applied, which is the defect'
    );
    assert.equal(
      SRC.slice(0, guardIdx).includes('appliedAssigneeName = assigneeName'),
      false,
      'nothing may set appliedAssigneeName before the branch that actually applies the filter'
    );
  });

  test('appliedAssigneeName is returned to the caller', () => {
    assert.match(SRC, /return \{ trees,[^}]*appliedAssigneeName(, degradedSources)?(, stateIssues, stateMock)? \};/, 'expected appliedAssigneeName on fetchAndPrepareProjects\'s return — the route cannot correct a label it is never told about');
  });
});
