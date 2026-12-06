// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3311 — the run-evidence seams.
 *
 *   - `readRunEvidence` without `viewerIsOwner` builds a NON-owner model
 *     (`closeOut.owner === false`); both real callers pass the flag explicitly,
 *     and the `/api/run-evidence` route's own `() => true` default is unchanged.
 *   - The owner run page still calls the reader with exactly the arguments it
 *     did before the loader split (the split's request-free halves were removed
 *     by LIN-3325; the owner page path is pinned here).
 */
import { FINDINGS_NONE } from '../../lib/close-out-findings.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readRunEvidence } from '../../lib/run-evidence.js';
import { createWorkspaceApiRoutes } from '../../routes/workspace-api.js';
import { createDashboardRoutes as createDashboardRoutes__unplumbed } from '../../routes/dashboard.js';
import { InMemoryRunSummaryCacheStore } from '../../lib/run-summary-cache.js';
import { InMemorySessionSummaryCacheStore } from '../../lib/session-summary-cache.js';
import { setRunControlsResolver } from '../../lib/run-controls.js';

// LIN-3849: runnerReady is the derived runControls bit, not the old dispatch switch.
setRunControlsResolver(async () => ({ runControls: true, runSetup: false }));
import { InMemoryRunParagraphStore } from '../../lib/run-paragraph-store.js';
import { withFreshDigests } from '../fixtures/with-fresh-digests.js';
import { findRouteLayer } from './lib/route-layer.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { recordsStoreFor } from '../helpers/records-scenario.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
// LIN-4201: these tests read snapshot-only lineages, so they pass "no request records" explicitly (plumbing only).
const createDashboardRoutes = withDefaults(createDashboardRoutes__unplumbed, 0, { requestUsageLoader: NO_REQUEST_RECORDS });


before(() => { process.env.NODE_ENV = 'test'; });
// LIN-4518 step 3: the reader reads the ticket's records. These tests read no landing from them: an empty store (no task) is
// the records' answer for a ticket with none, and the comments these tests build the model from are the cited list.
const harness = createMangoTmpdir('lin-3329-run-evidence-seams-');
let EMPTY_RECORDS = null;
before(async () => { await harness.connect(); EMPTY_RECORDS = await recordsStoreFor(harness); });
after(() => harness.close());

const PR_A = 'https://github.com/acme/widget/pull/12';
const comment = (body, createdAt = '2026-07-01T00:00:00.000Z') => ({ body, createdAt, user: 'worker' });

function countingProvider({ repo = 'acme/widget', comments = [comment(`opened ${PR_A}`)] } = {}) {
  const counts = { fetchProjects: 0, comments: 0 };
  return {
    counts,
    async fetchIssueComments() { counts.comments += 1; return comments; },
    async fetchProjects() { counts.fetchProjects += 1; return { projects: [{ id: 'p1', name: 'P', content: `repo=${repo}` }], issues: [] }; }
  };
}

const unreadable = async () => ({ readable: false, state: 'unknown', reason: 'stub' });

describe('readRunEvidence: viewerIsOwner defaults to false', () => {
  test('flag omitted → closeOut.owner === false', async () => {
    const model = await readRunEvidence({ recordsStore: EMPTY_RECORDS, openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', provider: countingProvider(), callScope: 's', readPrStatus: unreadable });
    assert.equal(model.closeOut.owner, false);
  });

  test('explicit true and false are honoured', async () => {
    const owner = await readRunEvidence({ recordsStore: EMPTY_RECORDS, openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', provider: countingProvider(), callScope: 's', readPrStatus: unreadable, viewerIsOwner: true });
    const guest = await readRunEvidence({ recordsStore: EMPTY_RECORDS, openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', provider: countingProvider(), callScope: 's', readPrStatus: unreadable, viewerIsOwner: false });
    assert.equal(owner.closeOut.owner, true);
    assert.equal(guest.closeOut.owner, false);
  });

  test('the /api/run-evidence route still defaults its viewer to owner (() => true), unchanged', async () => {
    const provider = countingProvider();
    const router = createWorkspaceApiRoutes({
      recordsStore: EMPTY_RECORDS,
      workspaceFromUrl: (req, res, next) => next(),
      runEvidence: { resolveProvider: () => ({ provider, callScope: 's' }), readPrStatus: unreadable }
    });
    const layer = findRouteLayer(router, 'get', '/workspace/:urlKey/api/run-evidence/:issueIdentifier');
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const res = { statusCode: 200, jsonBody: null, status(c) { this.statusCode = c; return this; }, json(b) { this.jsonBody = b; return this; } };
    await handler({ session: {}, workspace: { urlKey: 'ws' }, params: { urlKey: 'ws', issueIdentifier: 'LIN-1' }, query: {} }, res, (err) => { if (err) throw err; });
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.closeOut.owner, true, 'the route passes viewerIsOwner(req) explicitly; its default is still owner');
  });
});

describe('run page owner path (routes/dashboard.js)', () => {
  const NOW_ISO = new Date().toISOString();
  const SID = 'sess-split';

  function workspaceData() {
    return {
      live: [],
      history: [
        { id: SID, kind: 'autopilot', issueIdentifier: 'LIN-10', issueTitle: 'Anchor title', promptName: 'autopilot', prompt: 'p', dispatchedAt: NOW_ISO, resolvedAt: NOW_ISO, status: 'taken' },
        { id: 'w-split', sessionId: SID, issueIdentifier: 'LIN-11', issueTitle: 'Worker', promptName: 'implementation', prompt: 'p', dispatchedAt: NOW_ISO, resolvedAt: NOW_ISO, status: 'taken', feedback: [{ message: '[evidence] opened PR', url: PR_A, timestamp: NOW_ISO }] }
      ],
      agentStatus: [
        { id: `as-${SID}`, dispatchId: SID, taskIdentifier: 'LIN-10', action: 'autopilot', status: 'completed', summary: 'done', timestamp: NOW_ISO },
        { id: 'as-w-split', dispatchId: 'w-split', taskIdentifier: 'LIN-11', action: 'implementation', status: 'completed', summary: 'done', timestamp: NOW_ISO }
      ]
    };
  }

  function makeRouter({ readRunEvidence: reader = null, runParagraphStore = new InMemoryRunParagraphStore(), installationTokenFor = null } = {}) {
    const data = { 'ws-a': workspaceData() };
    return createDashboardRoutes({
      workspaceFromUrl: (req, res, next) => next(),
      dispatchQueueStore: {
        async listItems(urlKey) { return withFreshDigests(data[urlKey]?.live || []); },
        async listHistory(urlKey) { return { items: withFreshDigests(data[urlKey]?.history || []) }; }
      },
      agentStatusStore: { async listStatus(urlKey) { return { items: data[urlKey]?.agentStatus || [] }; } },
      runSummaryCacheStore: new InMemoryRunSummaryCacheStore(),
      sessionSummaryCacheStore: new InMemorySessionSummaryCacheStore(),
      runParagraphStore,
      freeTierStore: { async tryUse() { return { allowed: true }; } },
      getWorkspaceAccessToken: async () => 'token',
      fetchIssueContext: async () => ({}),
      fetchWorkspaceIssues: async () => [],
      getOpenRouterSource: () => 'env',
      getDeployInfo: () => ({}),
      readRunEvidence: reader,
      installationTokenFor
    });
  }

  function capturingReader() {
    const calls = [];
    const reader = async (args) => { calls.push(args); return null; };
    return { calls, reader };
  }

  test('the owner page calls the reader with exactly the pre-split arguments', async () => {
    const { calls, reader } = capturingReader();
    const installationTokenFor = async () => null;
    const router = makeRouter({ readRunEvidence: reader, installationTokenFor });
    const layer = router.stack.find(l => l.route?.path === '/workspace/:urlKey/observation/run/:runId' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, send(b) { this.sentBody = b; return this; } };
    let nextErr = null;
    await handler({ session: { workspaces: [{ urlKey: 'ws-a', name: 'A' }] }, workspace: { urlKey: 'ws-a', id: 'ws-id-7' }, params: { runId: SID }, query: {} }, res, (err) => { nextErr = err; });
    assert.equal(nextErr, null);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    const args = calls[0];
    assert.deepEqual(Object.keys(args).sort(), ['asked', 'callScope', 'evidenceUrls', 'installationTokenFor', 'issueIdentifier', 'provider', 'recordsStore', 'runnerReady', 'stopAt', 'urlKey', 'variant', 'viewerIsOwner', 'workspaceId'],
      'the pre-split readSessionRunEvidence keys plus LIN-3285\'s workspaceId + installationTokenFor, and LIN-4495\'s recordsStore — no allowlist/readPrStatus on the owner page');
    // LIN-3285: the values, not just the keys: the owner is read from this id through this seam.
    assert.equal(args.workspaceId, 'ws-id-7', 'the session page hands the reader the workspace id');
    assert.equal(args.installationTokenFor, installationTokenFor, 'and the router\'s own seam');
    assert.equal(args.viewerIsOwner, true, 'the owner page still passes true explicitly');
    assert.equal(args.asked, 'Anchor title');
    assert.equal(args.issueIdentifier, 'LIN-10');
    assert.equal(args.urlKey, 'ws-a');
    assert.equal(args.runnerReady, true, 'runnerReady still comes from the request\'s derived runControls bit');
    assert.equal(args.stopAt, null);
    assert.equal(args.variant, 'unknown');
  });

  // LIN-3443 (review ledger item 2): the session/run page's `readRunExternal`
  // is the scope supplier for the close-out box. A GitHub-bound workspace must
  // hand the reader its own call scope AND its urlKey (the cache scope key),
  // or the authenticated PR read either stays anonymous or has no scope.
  test('a GitHub-bound workspace hands the reader its own token/repo scope and urlKey', async () => {
    const { calls, reader } = capturingReader();
    const router = makeRouter({ readRunEvidence: reader });
    const layer = router.stack.find(l => l.route?.path === '/workspace/:urlKey/observation/run/:runId' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, send(b) { this.sentBody = b; return this; } };
    const workspace = {
      urlKey: 'ws-a',
      provider: 'github',
      accessToken: 'ghs_workspace_tok',
      bindings: [{ provider: 'github', scope: 'JKershaw/Herd', credentials: { token: 'ghs_workspace_tok' } }]
    };
    let nextErr = null;
    await handler({ session: { workspaces: [{ urlKey: 'ws-a', name: 'A' }] }, workspace, params: { runId: SID }, query: {} }, res, (err) => { nextErr = err; });
    assert.equal(nextErr, null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].urlKey, 'ws-a', 'the scope key the authenticated PR cache is keyed by');
    assert.deepEqual(calls[0].callScope, { token: 'ghs_workspace_tok', repo: 'JKershaw/Herd' });
  });
});

// LIN-3329: the task page's one tracker read already carries the issue's
// comments, so it hands them in and the reader skips its own fetch. Omitted —
// as the run page omits it (pinned by the key list above) — the fetch runs.
describe('readRunEvidence: optional comments (LIN-3329)', () => {
  test('comments supplied → no fetchIssueComments; the model is built from them', async () => {
    const provider = countingProvider({ comments: [] });
    const model = await readRunEvidence({ recordsStore: EMPTY_RECORDS, openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', provider, callScope: 's', readPrStatus: unreadable, comments: [comment(`opened ${PR_A}`)] });
    assert.equal(provider.counts.comments, 0, 'the supplied comments were used');
    assert.equal(model.state.pr.url, PR_A);
    assert.equal(model.closeOut.owner, false, 'the viewerIsOwner default is untouched');
  });

  test('comments omitted → fetched exactly once, as before', async () => {
    const provider = countingProvider();
    const model = await readRunEvidence({ recordsStore: EMPTY_RECORDS, openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', provider, callScope: 's', readPrStatus: unreadable });
    assert.equal(provider.counts.comments, 1);
    assert.equal(model.state.pr.url, PR_A);
  });

  test('an empty supplied list is respected (no fetch, no PR)', async () => {
    const provider = countingProvider();
    const model = await readRunEvidence({ recordsStore: EMPTY_RECORDS, openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', provider, callScope: 's', readPrStatus: unreadable, comments: [] });
    assert.equal(provider.counts.comments, 0);
    assert.equal(model.closeOut.status, 'no-pr');
  });
});
