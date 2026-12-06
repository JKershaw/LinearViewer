// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4622 (P3 of LIN-4617): the run page's URL names the run. `/workspace/:urlKey/observation/run/:runId` serves the
 * page; the old `/workspace/:urlKey/observation/session/:sessionId` answers a permanent redirect to it, the query string
 * kept, so every link and bookmark made before still lands. Over real HTTP (the house harness: `app.listen(0,
 * '127.0.0.1')` + `fetch` with `redirect: 'manual'`), so the route registration and the URL encoding are what is tested.
 *
 * A `#fragment` never reaches the server; the browser carries it across a redirect itself (RFC 9110 §10.2.2), so there
 * is nothing server-side to keep.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4622-run-route.test.js
 */
process.env.NODE_ENV = 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDashboardRoutes as createDashboardRoutes__unplumbed } from '../../routes/dashboard.js';
import { InMemoryRunSummaryCacheStore } from '../../lib/run-summary-cache.js';
import { InMemorySessionSummaryCacheStore } from '../../lib/session-summary-cache.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
import { seededStore } from '../fixtures/dispatch-list-store.js';
import { runPageHref } from '../../lib/task-page-href.js';

const createDashboardRoutes = withDefaults(createDashboardRoutes__unplumbed, 0, { requestUsageLoader: NO_REQUEST_RECORDS });

const URL_KEY = 'acme';
const RUN_ID = 'run/with spaces&amp';
const at = (min) => new Date(Date.now() - min * 60_000);

const SUPERVISOR = {
  id: RUN_ID, status: 'taken', kind: 'autopilot', promptName: 'autopilot', issueIdentifier: 'LIN-7', issueTitle: 'A task',
  target: 'cli', stepId: RUN_ID, runId: RUN_ID, dispatchedAt: at(10), resolvedAt: at(9),
  feedback: [{ message: '[done] finished', timestamp: at(5) }]
};

/** A worker of the run that asked a person (`[blocked]`) `minAgo` minutes ago and has done nothing since. */
const blockedWorker = (minAgo) => ({
  id: 'worker-1', status: 'taken', kind: 'implementation', promptName: 'implementation', issueIdentifier: 'LIN-7', issueTitle: 'Blocked worker',
  target: 'cli', stepId: 'worker-1', reportsTo: RUN_ID, runId: RUN_ID, dispatchedAt: at(minAgo + 2), resolvedAt: at(minAgo + 1),
  feedback: [{ message: '[blocked] which auth flow?', timestamp: at(minAgo) }]
});

async function serve(fn, history = [SUPERVISOR]) {
  const dispatchQueueStore = await seededStore({ urlKey: URL_KEY, history });
  const app = express();
  app.use(createDashboardRoutes({
    workspaceFromUrl: (req, res, next) => {
      if (req.params.urlKey !== URL_KEY) return res.status(404).send('no such workspace');
      req.session = { features: {}, workspaces: [{ urlKey: URL_KEY, name: 'Acme' }] };
      req.workspace = { urlKey: URL_KEY };
      next();
    },
    dispatchQueueStore,
    agentStatusStore: { listStatus: async () => ({ items: [] }) },
    observationSessionsStore: null,
    runSummaryCacheStore: new InMemoryRunSummaryCacheStore(),
    sessionSummaryCacheStore: new InMemorySessionSummaryCacheStore(),
    freeTierStore: { async tryUse() { return { allowed: true }; } },
    getWorkspaceAccessToken: async () => 'token',
    fetchIssueContext: async () => ({}),
    fetchWorkspaceIssues: async () => [],
    getOpenRouterSource: () => 'env',
    getDeployInfo: () => ({})
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('the run page is served at /observation/run/:runId', async () => {
  await serve(async (base) => {
    const res = await fetch(`${base}${runPageHref(URL_KEY, RUN_ID)}`, { redirect: 'manual' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /data-testid="session-page"/);
    assert.match(html, /data-testid="session-step-summary">Kick-off · done · /, 'the run page, reading the step-state rule');
  });
});

// finding-a66e0b9c: a temporary redirect (302) until the renames' contract step (R4 in plan-c7b596d2) retires the old
// names, then a permanent one. A browser caches a 301, so after a revert of this change it would keep sending old links to
// /observation/run/, which the reverted build does not serve; a 302 is never cached, so a revert is clean.
test('the old /observation/session/:sessionId answers 302 (not a cached 301) to the run page, the id encoded once', async () => {
  await serve(async (base) => {
    const res = await fetch(`${base}/workspace/${URL_KEY}/observation/session/${encodeURIComponent(RUN_ID)}`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), runPageHref(URL_KEY, RUN_ID));
    assert.equal(res.headers.get('location'), `/workspace/acme/observation/run/${encodeURIComponent(RUN_ID)}`);
  });
});

test('the redirect keeps the query string', async () => {
  await serve(async (base) => {
    const res = await fetch(`${base}/workspace/${URL_KEY}/observation/session/abc?from=feed&x=a%20b`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/workspace/acme/observation/run/abc?from=feed&x=a%20b');
  });
});

test('following the redirect lands on the run page', async () => {
  await serve(async (base) => {
    const res = await fetch(`${base}/workspace/${URL_KEY}/observation/session/${encodeURIComponent(RUN_ID)}`);
    assert.equal(res.status, 200);
    assert.equal(new URL(res.url).pathname, `/workspace/acme/observation/run/${encodeURIComponent(RUN_ID)}`);
    assert.match(await res.text(), /data-testid="session-page"/);
  });
});

test('an unknown run is still a 404 at the new URL, and the old URL redirects to that 404', async () => {
  await serve(async (base) => {
    assert.equal((await fetch(`${base}/workspace/${URL_KEY}/observation/run/nope`, { redirect: 'manual' })).status, 404);
    const old = await fetch(`${base}/workspace/${URL_KEY}/observation/session/nope`, { redirect: 'manual' });
    assert.equal(old.status, 302);
    assert.equal(old.headers.get('location'), '/workspace/acme/observation/run/nope');
  });
});

test('another workspace\'s old URL never redirects: the workspace check runs first', async () => {
  await serve(async (base) => {
    const res = await fetch(`${base}/workspace/other/observation/session/abc`, { redirect: 'manual' });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('location'), null);
  });
});

// LIN-1005 ("a finished session is never waiting") read through the step-state rule: whether the run has finished is the
// run rule's (lib/step-state.js deriveRunState). A worker that asked a person and went quiet for longer than 15 minutes
// under an ended supervisor reads stopped, so the run is done and nothing asks; one that asked a minute ago keeps the
// run working, and its question shows.
test('a lingering [blocked] worker under a finished run: no question, the run reads done (LIN-1005, by the rule)', async () => {
  await serve(async (base) => {
    const html = await (await fetch(`${base}${runPageHref(URL_KEY, RUN_ID)}`)).text();
    assert.equal((html.match(/data-testid="session-question-card"/g) || []).length, 0);
    assert.match(html, /data-testid="session-step-summary">Build · stopped · /);
  }, [SUPERVISOR, blockedWorker(40)]);
});

test('a [blocked] worker that asked a minute ago keeps the run working, and its question shows', async () => {
  await serve(async (base) => {
    const html = await (await fetch(`${base}${runPageHref(URL_KEY, RUN_ID)}`)).text();
    assert.equal((html.match(/data-testid="session-question-card"/g) || []).length, 1);
    assert.match(html, /data-testid="session-step-summary">Build · needs you · /);
  }, [SUPERVISOR, blockedWorker(1)]);
});
