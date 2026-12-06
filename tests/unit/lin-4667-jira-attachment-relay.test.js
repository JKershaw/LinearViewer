// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4667: a Jira `att:` handle reaches the relay's host check, not "unsupported".
 *
 * A Jira prompt lists the task's attachments as `att:<id>` handles, and the prompt
 * tells the agent to fetch them through `GET /api/proxy/attachments/<id>`. Before
 * this, JiraProvider had no `fetchAttachment`, so the relay answered 422
 * CAPABILITY_NOT_SUPPORTED. Now it resolves the id to the attachment's Jira content
 * URL, whose host is not an allowed upload host, so the relay answers 422
 * ATTACHMENT_HOST_NOT_ALLOWED, the path the prompt already explains. No guard is
 * loosened and nothing is fetched with the Jira credential (the byte fetch is
 * finding-79764ec8).
 *
 * Drives the REAL JiraProvider on the fake client through the REAL proxy routes,
 * with the LIN-4645 harness (tests/unit/lin-4645-jira-agent-reads.test.js).
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createProxyRoutes } from '../../routes/proxy.js';
import { jiraProvider } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { setProxyFetchImpl } from '../../lib/proxy-fetch.js';

const SITE = 'https://acme.atlassian.net';
const SCOPE = { email: 'ada@acme.com', apiToken: 'tok-123', site: SITE };
const PROJECT = { id: '10001', key: 'ENG', name: 'Engineering' };
const TODO = { id: '11', name: 'To Do', statusCategory: { key: 'new' } };

const saved = { client: jiraProvider.client, clientFactory: jiraProvider.clientFactory, site: jiraProvider.site };
let upstreamCalls;

beforeEach(() => {
  const fake = createFakeJiraClient({
    projects: [PROJECT],
    issues: [{
      id: '20001', key: 'ENG-1',
      fields: {
        summary: 'The task', description: null, status: TODO, project: PROJECT,
        issuetype: { id: '1', name: 'Task', hierarchyLevel: 0 }, labels: [], parent: null,
        attachment: [{
          id: '10001', filename: 'design.png', mimeType: 'image/png', size: 1234,
          self: `${SITE}/rest/api/3/attachment/10001`,
          content: `${SITE}/rest/api/3/attachment/content/10001`,
        }],
      },
    }],
  });
  jiraProvider.configure({ client: fake, clientFactory: () => fake, site: SITE });
  // Any upstream fetch the relay made would land here: the 422 path makes none.
  upstreamCalls = [];
  setProxyFetchImpl(async (url, opts) => { upstreamCalls.push({ url: String(url), headers: opts?.headers }); throw new Error('the relay must not fetch'); });
});

afterEach(() => {
  jiraProvider.client = saved.client;
  jiraProvider.clientFactory = saved.clientFactory;
  jiraProvider.site = saved.site;
  setProxyFetchImpl(null);
});

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore: {
      validateToken: async () => ({ tokenId: 't1', urlKey: 'acme-jira', label: 'test', scope: 'read', createdBy: 'u1' }),
    },
    proxyEventStore: { recordEvent: async () => {} },
    resolveWorkspaceAccess: async () => ({ token: SCOPE, reason: 'ok', provider: 'jira' }),
    getWorkspaceAccessToken: async () => SCOPE,
    agentStatusStore: {},
    dispatchQueueStore: {},
    workspaceFromUrl: (req, res, next) => next(),
    getWorkspaceOpenRouterKey: async () => null,
    workspacePreferencesStore: {},
    freeTierStore: { tryUse: async () => ({ allowed: true }) },
  }));
  return app;
}

async function getAttachment(handle) {
  const server = buildApp().listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/proxy/attachments/${encodeURIComponent(handle)}`, {
      headers: { Authorization: 'Bearer anything' },
    });
    const text = await res.text();
    let body = {};
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, text };
  } finally {
    await new Promise(r => server.close(r));
  }
}

describe('LIN-4667 GET /api/proxy/attachments/att:<id> on a Jira workspace', () => {
  test('answers 422 ATTACHMENT_HOST_NOT_ALLOWED, fetches nothing and leaks no Jira URL', async () => {
    const res = await getAttachment('att:10001');
    assert.equal(res.status, 422);
    assert.equal(res.body.code, 'ATTACHMENT_HOST_NOT_ALLOWED');
    assert.deepEqual(upstreamCalls, [], 'no upstream request, so no Jira credential leaves Harbour');
    assert.doesNotMatch(res.text, /atlassian\.net/);
  });

  test('an id Jira does not know answers 404', async () => {
    const res = await getAttachment('att:99999');
    assert.equal(res.status, 404);
  });
});
