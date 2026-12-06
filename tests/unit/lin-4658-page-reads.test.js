// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4658 (piece 2 of LIN-4647, plan-c2cefa3c): the page read takes Jira's cut read and carries what was cut.
 *
 *  - `fetchAndPrepareProjects` (server.js, sliced into a vm the way tests/unit/lin-3774-* does) passes `allowCut: true`,
 *    so a Jira site past 2,000 in-progress tasks prepares instead of throwing; it merges `cappedTiers` and `failedTiers`
 *    across bindings, naming the provider when there is more than one, and returns them beside `truncated`.
 *  - The raw read carries both lists, so a page served from the held copy (lib/task-facts-holder.js) keeps its notice,
 *    while the task-facts entry still refuses the cut read.
 *  - `/api/proxy/stack` answers 200 on a cut read with `truncated`, `cappedTiers` and `failedTiers` added and `tasks`,
 *    `total` and `view` unchanged.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4658-page-reads.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { JiraProvider } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { createTaskFactsHolder, createTaskFactsRefresh, createPageCopyReader } from '../../lib/task-facts-holder.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { renderReadNotice } from '../../lib/components/read-notice.js';
import { UNTRUSTED_TEXT } from '../../lib/records/words.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(__dirname, '../../server.js'), 'utf8');
const SITE = 'https://acme.atlassian.net';
const SCOPE = { email: 'a@b.com', apiToken: 't', site: SITE };
const ENG = { id: '10001', key: 'ENG', name: 'Engineering' };

/** A Jira provider over a fake with `inProgress` running tasks and `toDo` to-do tasks in ENG. */
function jiraProvider({ inProgress = 2001, toDo = 3, failToDo = false } = {}) {
  const issues = [];
  const at = (i) => new Date(Date.parse('2026-06-01T00:00:00.000Z') + i * 60_000).toISOString();
  const issue = (id, key, category, i) => ({
    id: String(id), key,
    fields: {
      summary: `Task ${key}`, description: null, status: { id: '1', name: category, statusCategory: { key: category } },
      issuetype: { id: '10', name: 'Task', hierarchyLevel: 0 }, project: ENG,
      created: '2026-05-01T00:00:00.000Z', updated: at(i), duedate: null, resolutiondate: null, labels: [], assignee: null, parent: null,
    },
  });
  for (let i = 1; i <= inProgress; i++) issues.push(issue(900000 + i, `ENG-${i}`, 'indeterminate', i));
  for (let i = 1; i <= toDo; i++) issues.push(issue(800000 + i, `ENG-T${i}`, 'new', i));
  const fake = createFakeJiraClient({ projects: [ENG], issues });
  const client = failToDo
    ? { ...fake, searchAllIssues: async (jql, opts) => { if (jql.includes('statusCategory = "To Do"')) throw new Error('to-do pass down'); return fake.searchAllIssues(jql, opts); } }
    : fake;
  return new JiraProvider({ client, clientFactory: () => client, site: SITE });
}

function sliceFetchAndPrepareProjects() {
  const startIdx = SERVER_SRC.indexOf('async function fetchAndPrepareProjects(');
  assert.notEqual(startIdx, -1);
  const src = SERVER_SRC.slice(startIdx, SERVER_SRC.indexOf('\n}\n', startIdx) + 2);
  assert.equal((src.match(/{/g) || []).length, (src.match(/}/g) || []).length, 'brace-balanced slice');
  return src;
}

/** Bind the names the slice takes from ./lib/ to the real modules, except the ones a test fakes. */
async function bindImports(src, faked) {
  const bound = {};
  for (const m of SERVER_SRC.matchAll(/^import\s*\{([^}]*)\}\s*from\s*'(\.\/lib\/[^']+)'/gm)) {
    for (const spec of m[1].split(',')) {
      const [imported, local] = spec.trim().split(/\s+as\s+/);
      const name = (local || imported || '').trim();
      if (!name || faked.has(name) || !new RegExp(`\\b${name}\\b`).test(src)) continue;
      const mod = await import(new URL(m[2].replace('./', '../../'), import.meta.url));
      bound[name] = mod[imported.trim()];
    }
  }
  return bound;
}

/** server.js's `fetchAndPrepareProjects`, run over `providers` (by binding provider name), for a workspace of `bindings`. */
async function preparedRead(bindings, providers, opts = {}) {
  const src = sliceFetchAndPrepareProjects();
  const calls = [];
  const counted = Object.fromEntries(Object.entries(providers).map(([name, p]) => [name, {
    pageCopy: p.pageCopy,
    fetchTeams: (...args) => p.fetchTeams(...args),
    fetchProjects: (...args) => { calls.push({ provider: name, opts: args[2] }); return p.fetchProjects(...args); },
  }]));
  const context = vm.createContext({
    ...(await bindImports(src, new Set(['getProvider', 'isWorkspaceFeatureEnabled', 'getBindingCallScope', 'getBindingCredentials']))),
    process, console: { ...console, error: () => {}, warn: () => {} },
    getProvider: (name) => counted[name],
    getBindingCredentials: (binding) => binding.credentials,
    getBindingCallScope: (binding) => (binding.provider === 'jira' ? SCOPE : { token: 'x' }),
    isWorkspaceFeatureEnabled: async () => false,
    workspacePreferencesStore: {},
    secondaryRemint: { ensureFresh: async () => {}, isSecondaryBinding: () => false },
  });
  const fn = vm.runInContext(`(${src})`, context);
  const workspace = { id: 'w1', urlKey: 'acme', provider: bindings[0].provider, bindings };
  const value = await fn(workspace, null, null, null, { accountId: 'a1', ...opts });
  return { value: JSON.parse(JSON.stringify({ ...value, raw: undefined, stateIssues: undefined, trees: undefined })), raw: value.raw, calls };
}

const jiraBinding = { provider: 'jira', scope: SITE, credentials: { token: 't', email: 'a@b.com' } };
const otherBinding = { provider: 'other', scope: 'o', credentials: { token: 'o-token' } };

describe('the page read takes the cut read and carries what was cut (decision 3)', () => {
  test('a Jira site past 2,000 in-progress tasks prepares, with in-progress in cappedTiers, and the call passed allowCut', async () => {
    const { value, calls } = await preparedRead([jiraBinding], { jira: jiraProvider() });
    assert.deepEqual(calls.map((c) => c.opts?.allowCut), [true]);
    assert.equal(value.truncated, true);
    assert.deepEqual(value.cappedTiers, ['in-progress']);
    assert.deepEqual(value.failedTiers, []);
  });

  test('a failed to-do pass is in failedTiers, not cappedTiers', async () => {
    const { value } = await preparedRead([jiraBinding], { jira: jiraProvider({ inProgress: 2, failToDo: true }) });
    assert.deepEqual(value.cappedTiers, []);
    assert.deepEqual(value.failedTiers, ['to-do']);
  });

  test('a whole read carries empty lists', async () => {
    const { value } = await preparedRead([jiraBinding], { jira: jiraProvider({ inProgress: 2 }) });
    assert.equal(value.truncated, false);
    assert.deepEqual(value.cappedTiers, []);
    assert.deepEqual(value.failedTiers, []);
  });

  test('with more than one source each list name carries its provider; a source with no reason keeps failedTiers null', async () => {
    const other = {
      pageCopy: false,
      fetchTeams: async () => [],
      fetchProjects: async () => ({ organizationName: 'o', projects: [], issues: [], truncated: false }),
    };
    const both = await preparedRead([jiraBinding, otherBinding], { jira: jiraProvider(), other });
    assert.deepEqual(both.value.cappedTiers, ['jira:in-progress']);
    assert.deepEqual(both.value.failedTiers, []);
    assert.match(renderReadNotice(both.value), /Jira: Cut short: this page shows only the 2,000 most recently updated in-progress tasks/);

    const cutWithoutReason = { ...other, fetchProjects: async () => ({ organizationName: 'o', projects: [], issues: [], truncated: true }) };
    const unexplained = await preparedRead([jiraBinding, otherBinding], { jira: jiraProvider({ inProgress: 2 }), other: cutWithoutReason });
    assert.equal(unexplained.value.failedTiers, null);
    assert.match(renderReadNotice(unexplained.value), /read-notice-unexplained/);
  });
});

describe('a page served from the held copy keeps its notice (decision 3, LIN-4648 finding-5b9dddbf)', () => {
  test('the raw read holds cappedTiers; the copy serves it; the task-facts entry still refuses the cut read', async () => {
    const provider = jiraProvider();
    const holder = createTaskFactsHolder();
    const fetchRawProjects = async (workspace, teamId, mock, opts) => (await preparedRead([jiraBinding], { jira: provider }, opts)).raw;
    const refresh = createTaskFactsRefresh({ holder, fetchAndPrepareProjects: async () => { throw new Error('not used'); } });
    const readPageCopy = createPageCopyReader({ holder, refresh, fetchRawProjects });
    const workspace = { id: 'w1', urlKey: 'acme' };

    const first = await readPageCopy({ workspace, accountId: 'a1' });
    assert.equal(first.source, 'live');
    assert.deepEqual([...first.raw.cappedTiers], ['in-progress']);
    const second = await readPageCopy({ workspace, accountId: 'a1' });
    assert.equal(second.source, 'copy', 'a capped read is held');
    assert.deepEqual([...second.raw.cappedTiers], ['in-progress'], 'the held copy keeps the list the notice names');

    const prepared = await preparedRead([jiraBinding], { jira: provider });
    assert.equal(holder.write('acme', { ...prepared.value, stateIssues: [] }).refusal, 'truncated', 'task facts never hold a cut read');
  });
});

describe('/api/proxy/stack on a cut read (witness: stack)', () => {
  function buildApp(provider) {
    const app = express();
    app.use(express.json());
    app.use(createProxyRoutes({
      proxyTokenStore: { validateToken: async () => ({ tokenId: 't1', urlKey: 'acme', label: 'test', scope: 'read', createdBy: 'u1' }) },
      proxyEventStore: { recordEvent: async () => {} },
      resolveWorkspaceAccess: async () => ({ token: SCOPE, reason: 'ok' }),
      getWorkspaceAccessToken: async () => SCOPE,
      getWorkspaceOpenRouterKey: async () => null,
      agentStatusStore: {}, dispatchQueueStore: {}, workspaceFromUrl: (req, res, next) => next(),
      workspacePreferencesStore: {}, freeTierStore: { tryUse: async () => ({ allowed: true }) },
      provider,
    }));
    return app;
  }
  async function getStack(app) {
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (...args) => realSetTimeout(...args).unref?.();
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/proxy/stack?limit=3`, { headers: { Authorization: 'Bearer x' } });
      return { status: res.status, body: await res.json() };
    } finally {
      global.setTimeout = realSetTimeout;
      await new Promise((resolve) => server.close(resolve));
    }
  }

  test('answers 200 with truncated, cappedTiers and failedTiers added; tasks, total and view keep their shape', async () => {
    const { status, body } = await getStack(buildApp(jiraProvider()));
    assert.equal(status, 200, JSON.stringify(body));
    // LIN-4680: the stack's titles and headlines are tracker text, so it carries the framing field too.
    assert.deepEqual(Object.keys(body).sort(), ['cappedTiers', 'failedTiers', 'tasks', 'total', 'truncated', 'untrustedText', 'view']);
    assert.equal(body.truncated, true);
    assert.deepEqual(body.cappedTiers, ['in-progress']);
    assert.deepEqual(body.failedTiers, []);
    assert.equal(body.tasks.length, 3);
    assert.equal(body.total, 2003, '2,000 newest in-progress plus the 3 to-do tasks');
    assert.equal(body.view, 'full');
  });

  test('a whole read answers the lists empty', async () => {
    const { status, body } = await getStack(buildApp(jiraProvider({ inProgress: 2 })));
    assert.equal(status, 200);
    assert.equal(body.truncated, false);
    assert.deepEqual(body.cappedTiers, []);
    assert.deepEqual(body.failedTiers, []);
  });
});
