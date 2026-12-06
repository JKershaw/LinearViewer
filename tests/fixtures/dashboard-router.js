// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The dashboard route fixture (LIN-4308): the helpers that drive `createDashboardRoutes` through its handlers. Only
 * helpers used by more than one suite live here; a helper one suite uses stays in that suite. (The rulings badge suite
 * reads question records now, LIN-4541, and the old decision-row helper went with the ruling predicate.)
 *
 * No `test()` and no `describe()` here: importing this module runs nothing. `NOW_ISO` is computed once, when the module
 * first loads, so every importer sees the same value.
 */
import assert from 'node:assert';
import { createDashboardRoutes as createDashboardRoutes__unplumbed } from '../../routes/dashboard.js';
import { InMemoryRunSummaryCacheStore } from '../../lib/run-summary-cache.js';
import { InMemorySessionSummaryCacheStore } from '../../lib/session-summary-cache.js';
import { InMemoryRunParagraphStore } from '../../lib/run-paragraph-store.js';
import { withFreshDigests } from './with-fresh-digests.js';
import { deriveTerminalStatus } from '../../lib/dispatch-terminal.js';
import { NO_REQUEST_RECORDS, withDefaults } from './request-usage-loader.js';
import { seededStore } from './dispatch-list-store.js';

export const NOW_ISO = new Date().toISOString();

// LIN-4201: these tests read snapshot-only lineages, so they pass "no request records" explicitly (plumbing only).
export const createDashboardRoutes = withDefaults(createDashboardRoutes__unplumbed, 0, { requestUsageLoader: NO_REQUEST_RECORDS });

/**
 * LIN-4622: the runner's own end, for a fixture that ends a run with an agent status. These suites mark a run finished
 * with an agent-status `completed` (`agentStatusDone`); in life the runner posts `[done]` on the row when its session
 * ends, and that `[done]` is what the step-state rule reads (it never reads agent status, lib/step-state.js). So a history
 * row whose `completed` status names it, and that carries no end of its own, gets the runner's `[done]` here. A row's own
 * end is never changed, and nothing else is translated (an agent-status `blocked` stays what it is: not a rule input).
 */
function withRunnerEnds(history, statuses) {
  const completed = new Map((statuses || []).filter(s => s && s.status === 'completed' && s.dispatchId).map(s => [s.dispatchId, s]));
  return history.map((item) => {
    const status = item && completed.get(item.id);
    if (!status || deriveTerminalStatus(item.feedback)) return item;
    return { ...item, feedback: [...(item.feedback || []), { message: `[done] ${status.summary || 'done'}`, timestamp: status.timestamp || item.resolvedAt }] };
  });
}

/**
 * LIN-4622 (finding-48f55c6e): the step views a production read gets. Every production read on the run, task, Home and
 * Runs pages passes `steps`, so the store answers `listHistory` with `withLineage` and each row carries its step's view
 * (lib/dispatch-store.js `_readHistory` -> `stepViewsOf`). The fake answers the same way through a REAL store
 * (`seededStore`) over the same rows, built per read so a suite that changes its rows between reads is read afresh. The
 * fake keeps its own row set (it applies no `since` or task filter, as before); only the view fields come from the real
 * store, the ones `_readHistory`'s page adds: `outcome`, `stepState`, `stepWords`, `runState`, `stepLastActivityAt`,
 * `stepCompletedAt`. So a suite on this fake reads the production step view, never the per-row fallback
 * (lib/step-state.js `stepStateOfLoop` / `stepStatesOfLoops`), which serves only a loop read without `steps`.
 */
const STEP_VIEW_FIELDS = ['outcome', 'stepState', 'stepWords', 'runState', 'stepLastActivityAt', 'stepCompletedAt'];

async function realStoreOf(urlKey, items) {
  return seededStore({ history: items.filter(item => item && item.id != null), urlKey });
}

async function withStepViews(urlKey, items) {
  if (!items.length) return items;
  const real = await realStoreOf(urlKey, items);
  const { items: viewed } = await real.listHistoryWithBodies(urlKey, { withLineage: true, limit: items.length });
  const byId = new Map(viewed.map(v => [v.id, v]));
  return items.map((item) => {
    const view = item && byId.get(item.id);
    return view ? { ...item, ...Object.fromEntries(STEP_VIEW_FIELDS.map(k => [k, view[k]])) } : item;
  });
}

export function makeStores(perWorkspace) {
  const historyOf = (urlKey) => withFreshDigests(withRunnerEnds(perWorkspace[urlKey]?.history || [], perWorkspace[urlKey]?.agentStatus));
  return {
    dispatchQueueStore: {
      // `withFreshDigests` here too: a handful of fixtures below simulate a
      // still-live item that ALREADY carries feedback (an edge case, since
      // production live items never do — feedback only ever lands on an
      // archived/history row) to exercise a derived field before archival.
      async listItems(urlKey) { return withFreshDigests(perWorkspace[urlKey]?.live || []); },
      async listHistory(urlKey, opts = {}) {
        const items = historyOf(urlKey);
        return { items: opts && opts.withLineage ? await withStepViews(urlKey, items) : items };
      },
      // The one-row view `getRunsForIssues` reads for an extra row (lib/pipeline-loops.js `_stepViewOfExtra`).
      async stepViewOfId(urlKey, id) {
        const real = await realStoreOf(urlKey, historyOf(urlKey));
        return real.stepViewOfId(urlKey, id);
      }
    },
    agentStatusStore: {
      async listStatus(urlKey) { return { items: perWorkspace[urlKey]?.agentStatus || [] }; }
    }
  };
}

// LIN-3840: one finder, structure only. It descends nested routers
// (`layer.handle.stack`) so the test does not care whether createDashboardRoutes
// registers a route directly or through a router it mounts, returns the single
// matching route layer, and fails on zero or more than one match. It loosens no
// guard: every assertion made on the layer or its handler is unchanged.
export function findRouteLayer(router, method, path) {
  const matches = [];
  const walk = (stack) => {
    for (const layer of stack) {
      if (layer.route) {
        if (layer.route.path === path && layer.route.methods[method]) matches.push(layer);
      } else if (Array.isArray(layer.handle?.stack)) {
        walk(layer.handle.stack);
      }
    }
  };
  walk(router.stack);
  assert.ok(matches.length > 0, `${method.toUpperCase()} ${path} route is registered`);
  assert.equal(matches.length, 1, `${method.toUpperCase()} ${path} is registered ${matches.length} times, expected exactly once`);
  return matches[0];
}

export function getHandler(router, method, path) {
  const layer = findRouteLayer(router, method, path);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

export function makeReqRes({ session = {}, workspace = null, params = {}, query = {} } = {}) {
  session.features = session.features || {};
  const req = { session, workspace, params, query, body: {}, protocol: 'http', get: () => 'localhost' };
  const res = {
    statusCode: 200,
    jsonBody: null,
    redirectedTo: null,
    status(code) { this.statusCode = code; return this; },
    json(b) { this.jsonBody = b; return this; },
    redirect(url) { this.redirectedTo = url; return this; },
    send(b) { this.sentBody = b; return this; },
    end(b) { this.endedWith = b; return this; }
  };
  return { req, res };
}

export function makeRouter(perWorkspace, { runSummaryCacheStore, sessionSummaryCacheStore, runParagraphStore, issues, observationSessionsStore, prState, freeTierStore, recordsStore } = {}) {
  const { dispatchQueueStore, agentStatusStore } = makeStores(perWorkspace);
  return createDashboardRoutes({
    workspaceFromUrl: (req, res, next) => next(),
    dispatchQueueStore,
    agentStatusStore,
    observationSessionsStore: observationSessionsStore || null,
    runSummaryCacheStore: runSummaryCacheStore || new InMemoryRunSummaryCacheStore(),
    sessionSummaryCacheStore: sessionSummaryCacheStore || new InMemorySessionSummaryCacheStore(),
    runParagraphStore: runParagraphStore || new InMemoryRunParagraphStore(),
    prState: prState || null,
    recordsStore: recordsStore || null,
    freeTierStore: freeTierStore || { async tryUse() { return { allowed: true }; } },
    getWorkspaceAccessToken: async () => 'token',
    // Default touched-task state is NOT done, so the LIN-1258 bounded feed
    // hydration leaves an eligible (terminal+error) session at 'error' — the
    // pre-hydration feed behaviour these shared tests assert. Tests that want a
    // task hydrated to Done (drill-in, or the done-with-warning upgrade) inject
    // their own `fetchIssueContext` returning a `completed` state.
    fetchIssueContext: async () => ({ issue: { state: { name: 'In Progress', type: 'started' }, labels: { nodes: [] } } }),
    fetchWorkspaceIssues: async () => issues || [],
    getOpenRouterSource: () => 'env',
    getDeployInfo: () => ({})
  });
}

// LIN-4533: a fake records store holding one task's change records, one per PR URL in the live `prUrls` array (so a test
// can push a PR after a first read). It answers the reads lib/records/landing.js makes; `throws` makes every read fail.
export function recordsStoreOfChanges(prUrls = [], { throws = false, ticket = null, taskId = 'task-1' } = {}) {
  const versions = () => prUrls.map((url, i) => ({
    id: `change-${i + 1}`, v: 1, op: 'add', kind: 'change', state: 'open', in: taskId,
    at: `2026-11-20T10:${String(i).padStart(2, '0')}:00.000Z`, fields: { ref: url, head: 'abc1234' }, links: {}
  }));
  const guard = () => { if (throws) throw new Error('records read failed'); };
  return {
    taskForTicket: async (_urlKey, t) => { guard(); return ticket === null || t === ticket ? taskId : null; },
    find: async (_urlKey, { kind, inRef }) => { guard(); return versions().filter((v) => v.kind === kind && v.in === inRef); },
    versionsOf: async (_urlKey, ids) => { guard(); return versions().filter((v) => ids.includes(v.id)); }
  };
}
