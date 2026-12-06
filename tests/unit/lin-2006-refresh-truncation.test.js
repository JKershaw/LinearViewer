// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-2006 plan-review correction 1: the primary dashboard route
// (server.js's GET /workspace/:urlKey/) threads fetchAndPrepareProjects's
// `truncated` flag into renderPage, but renderDashboardAfterRefresh — the
// render tail used after a successful post-401 credential refresh/re-mint
// (Jira OAuth, GitHub re-mint, Linear token refresh) — did not, so a Jira
// OAuth workspace that 401s mid-session and refreshes would silently drop the
// disclosure on that path even though the primary path shows it.
//
// renderDashboardAfterRefresh lives in lib/dashboard-refresh.js (LIN-4016), so
// this suite imports it and runs it with its I/O boundaries (fetchAndPrepareProjects,
// renderPage, customPromptsStore, getDeployInfo, getFeatureFlags, ...) injected. A
// regression that drops `truncated` from either the destructure or the renderPage
// call fails this test, not just a read.
//
// Close-out follow-up (implementation review's "What CI Did Not Prove" ledger,
// row 1): the primary route's OWN threading (server.js's `GET
// /workspace/:urlKey/`, the route this whole disclosure was built for) was
// never pinned — only read manually, once, at one SHA. Deleting `truncated`
// from its destructure or its `renderPage` options object left all 6581 unit
// tests and all 4 e2e shards green. The tests below close that gap the same
// way the refresh-path ones above do: slice the route handler's REAL source
// (an anonymous `app.get(..., async (req, res) => {...})` handler — no
// docstring end marker like the named functions above, so it is bounded by
// the "Workspace-Prefixed Dashboard Routes" section comment that follows it
// instead) and execute it in a vm context with only the I/O boundaries faked.

import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { nodeKey } from '../../lib/tree.js';
import { liveConsoleOn } from '../../lib/run-controls.js';
import { buildHomeView } from '../../lib/home-view.js';
import { renderDashboardAfterRefresh } from '../../lib/dashboard-refresh.js';
import { readHaltForPoll, POLL_HALT_READ_TIMEOUT_MS } from '../../lib/poll-halt.js';
import { gatherHomePage, homeRowDataFor } from '../../lib/home-pipeline.js';
import { readCutOf } from '../../lib/components/read-notice.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(__dirname, '../../server.js'), 'utf8');

async function runRenderDashboardAfterRefresh({ fetchResult, topTask = null }) {
  const calls = { renderPageOptions: null };

  const workspace = { id: 'ws-1', urlKey: 'acme' };
  const session = { workspaces: [workspace] };
  const res = {
    body: null,
    send(payload) { this.body = payload; return this; }
  };

  await renderDashboardAfterRefresh({
    customPromptsStore: { list: async () => [] },
    getDeployInfo: () => ({}),
    fetchAndPrepareProjects: async () => fetchResult,
    // LIN-2944 P1: the render tail derives Home's top task over the fetched trees
    // via the shared ordering helper. Defaults to no top task; a test can pass one.
    orderIssuesForSwipe: () => (topTask ? [topTask] : []),
    renderPage: (trees, inProgressTrees, recentActivityTrees, organizationName, options) => {
      calls.renderPageOptions = options;
      return '<html/>';
    },
    getFeatureFlags: () => ({}),
    // LIN-3833: the Home row states; these sandboxes render no In Progress rows.
    homeRowStates: async () => null,
    resolveRunControls: async () => ({ runControls: false, runSetup: false }),
    // LIN-4644: canFilterByMe now comes from the caller (server.js canFilterByMeFor), not a provider read here; this
    // suite only proves `truncated` survives the refresh render tail, so it passes none.
  }, { workspace, session, teamId: null, assigneeState: { selectedAssignee: 'all', resolvedAssigneeName: null }, openRouterSource: null, res });
  return calls;
}

test('renderDashboardAfterRefresh threads truncated:true into renderPage (LIN-2006 correction 1)', async () => {
  const calls = await runRenderDashboardAfterRefresh({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: true
    }
  });
  assert.equal(calls.renderPageOptions.truncated, true, 'a truncated Jira read must still disclose after an OAuth-refresh re-render, not only on the primary dashboard route');
});

test('renderDashboardAfterRefresh threads truncated:false into renderPage (LIN-2006 correction 1)', async () => {
  const calls = await runRenderDashboardAfterRefresh({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: false
    }
  });
  assert.equal(calls.renderPageOptions.truncated, false, 'an untruncated read must not spuriously show the notice on the refresh render tail');
});

/**
 * The primary dashboard route handler — `app.get('/workspace/:urlKey/',
 * workspaceFromUrl, async (req, res) => {...})` — sliced to just the arrow
 * function passed as the route's third argument. There is no docstring end
 * marker (it isn't a documented top-level function), so this is bounded by
 * the section-header comment that immediately follows it in server.js
 * ("Workspace-Prefixed Dashboard Routes"), and the slice is checked for brace
 * balance so a future reformat fails loudly here rather than producing a
 * SyntaxError deep in vm.runInContext.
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

  // endMarker starts with the newline that ends the handler's last body line,
  // followed by "})" — the "}" closes the arrow function (opened by
  // startMarker), the ")" closes the app.get(...) call. Slice through the "}"
  // but stop short of the ")", so the result is a complete, standalone arrow
  // function expression.
  const handler = SERVER_SRC.slice(handlerStart, endIdx + 2);
  assert.equal(
    (handler.match(/{/g) || []).length,
    (handler.match(/}/g) || []).length,
    'the sliced primary dashboard route handler must be brace-balanced — if this fails the route was reformatted and this harness needs re-anchoring'
  );
  return handler;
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

async function runPrimaryDashboardRoute({ fetchResult }) {
  const calls = { renderPageOptions: null, renderPageCallCount: 0, filledRungReads: 0 };

  const workspace = { id: 'ws-1', urlKey: 'acme' };
  const req = {
    workspace,
    // LIN-4707: the full page (`load=full`) is the one that reads the tracker and threads its results; a bare load is the shell.
    query: { load: 'full' },
    session: { accountId: null, workspaces: [workspace] },
    get(header) { return header === 'host' ? 'example.com' : undefined; }
  };
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; }
  };

  const context = vm.createContext({
    UUID_REGEX: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    getDeployInfo: () => ({}),
    getOpenRouterSource: () => null,
    // LIN-4115: the primary route reads the halt through readHaltForPoll beside its fetch. This sandbox has no
    // halt store, so the real helper answers null, which is the no-banner case.
    readHaltForPoll, POLL_HALT_READ_TIMEOUT_MS, workspaceHaltStore: null,
    userPreferencesStore: { setSelectedTeam: async () => {}, getSelectedTeam: async () => null },
    customPromptsStore: { list: async () => [] },
    fetchAndPrepareProjects: async () => fetchResult,
    // LIN-2944 P1: the route derives Home's top task over the fetched trees via
    // the shared ordering helper; this suite pins `truncated`, so stub an empty
    // order (no top task).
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
    // LIN-2521: the route now resolves its team filter via the shared
    // resolveTeamSelection(req, workspace) helper (a separate top-level
    // function, not part of this handler's own sliced source) rather than
    // the inline persist/restore logic this test previously didn't need to
    // stub. `req.query` is `{}` in every case here, so the real helper would
    // take its "no explicit ?team=" restore branch and return `{ teamId: null }`
    // for a bare userPreferencesStore.getSelectedTeam() miss — matching that.
    resolveTeamSelection: async () => ({ teamId: null }),
    // LIN-2526: the route now also resolves an assignee filter via
    // resolveAssigneeSelection(req, provider, scope) — stubbed to the
    // unfiltered default since this suite only proves `truncated` threading.
    getProviderForWorkspace: () => ({ supports: () => false }),
    getWorkspaceCallScope: () => ({}),
    // LIN-4643: the route asks resolveAssigneeChoice for the choice (the URL's, or the remembered one); nothing remembered.
    resolveAssigneeChoice: async () => undefined,
    resolveAssigneeSelection: async () => ({ selectedAssignee: 'all', resolvedAssigneeName: null }),
    // LIN-4644: the route asks the one Me rule whether to offer the row; this suite is about `truncated`, so no.
    canFilterByMeFor: async () => false,
    // LIN-4104 D2: the primary route reads the filled run button once per load; a workspace with no dispatch fills Next step.
    readFilledRung: async () => { calls.filledRungReads++; return 'next-step'; }, taskModeStore: null, accountStore: null,
    console: { log() {}, error() {} }
  });

  injectPipelineSandbox(context);
  const script = `(${slicePrimaryDashboardRouteHandler()})`;
  const handler = vm.runInContext(script, context);
  await handler(req, res);
  return calls;
}

test('the primary dashboard route (GET /workspace/:urlKey/) threads truncated:true into renderPage (LIN-2006 close-out ledger row 1)', async () => {
  const calls = await runPrimaryDashboardRoute({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: true
    }
  });
  assert.equal(calls.renderPageCallCount, 1);
  assert.equal(calls.renderPageOptions.truncated, true, 'a truncated Jira read must disclose on the primary dashboard route — deleting `truncated` from its destructure or renderPage options must fail this assertion');
});

test('the primary dashboard route (GET /workspace/:urlKey/) threads truncated:false into renderPage (LIN-2006 close-out ledger row 1)', async () => {
  const calls = await runPrimaryDashboardRoute({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: false
    }
  });
  assert.equal(calls.renderPageCallCount, 1);
  assert.equal(calls.renderPageOptions.truncated, false, 'an untruncated read must not spuriously show the notice on the primary dashboard route');
});

// LIN-4658: the primary route and the refresh tail pass the read's cut and failed lists, not only `truncated`, so the one
// notice can name which lists were cut and which did not load.
test('the primary dashboard route threads cappedTiers and failedTiers into renderPage (LIN-4658)', async () => {
  const calls = await runPrimaryDashboardRoute({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: true, cappedTiers: ['in-progress'], failedTiers: ['to-do']
    }
  });
  assert.equal(calls.renderPageOptions.truncated, true);
  assert.deepEqual([...calls.renderPageOptions.cappedTiers], ['in-progress']);
  assert.deepEqual([...calls.renderPageOptions.failedTiers], ['to-do']);
});

test('renderDashboardAfterRefresh threads cappedTiers and failedTiers into renderPage (LIN-4658)', async () => {
  const calls = await runRenderDashboardAfterRefresh({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: true, cappedTiers: ['in-progress'], failedTiers: []
    }
  });
  assert.deepEqual(calls.renderPageOptions.cappedTiers, ['in-progress']);
  assert.deepEqual(calls.renderPageOptions.failedTiers, []);
});

// LIN-2944 P1 N1 (M12): the refresh route threads Home's top task (id + why)
// into renderPage, exactly like the primary route. Deleting topTaskId/topTaskWhy
// from that call left every unit and e2e green (surviving mutant M12).
// LIN-4104 D2 (LIN-4118 witness): the primary route reads the filled run button exactly once per page load, in the route
// (not in the shared gather), so the count is one for a load and never more.
test('the primary dashboard route reads the filled run button once per page load (LIN-4104 D2)', async () => {
  const calls = await runPrimaryDashboardRoute({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: false
    }
  });
  assert.equal(calls.renderPageCallCount, 1);
  assert.equal(calls.filledRungReads, 1, 'one read per page load: a second read would double the dispatch-reach query');
});

test('renderDashboardAfterRefresh threads the top task id + why into renderPage (LIN-2944 P1 N1)', async () => {
  const topTask = { id: 'dupe-1', source: 'repoB', why: ['bug'] };
  const calls = await runRenderDashboardAfterRefresh({
    fetchResult: {
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'acme',
      teams: [], selectedTeamId: null, showSource: false, truncated: false
    },
    topTask
  });
  assert.equal(calls.renderPageOptions.topTaskId, nodeKey(topTask), 'the top task key reaches renderPage');
  assert.deepEqual(calls.renderPageOptions.topTaskWhy, ['bug'], 'the why reaches renderPage');
});
