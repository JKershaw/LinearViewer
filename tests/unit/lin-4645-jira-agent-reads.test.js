// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4645: the agent API works for Jira, so a copied prompt works as written.
 *
 * A copied prompt tells the local agent to read the task through Harbour. On
 * Jira, `GET /api/proxy/issues/:id` and `/relations/:id` answered 422
 * CAPABILITY_NOT_SUPPORTED because JiraProvider had no `issueDetail` or
 * `relations`. These tests drive the REAL JiraProvider (on the repo's fake
 * client, or a throwing stub where the fake would hide the real client's
 * behaviour, docs/areas/providers.md) through the REAL proxy routes.
 *
 * Witnesses, from the plan (plan-d3a3a824):
 *   1. link direction: which list each Jira link lands in, and its `type`;
 *      `relations()` and `issueDetail()` give identical lists
 *   2. a missing issue is `404 Issue not found`, with the real client's throw
 *   3. a cut subtask list is named in `truncated`; an uncut one has no key
 *   5. every endpoint the copied Jira prompt names answers, none with 422
 *      CAPABILITY_NOT_SUPPORTED, including marking the task done
 * Witness 4 (mark done: one done status transitions, two refuse with
 * candidates) lives in tests/unit/proxy-jira-write-routes.test.js (LIN-1886,
 * LIN-2032); the done PATCH here is the prompt's own path end to end.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createProxyRoutes } from '../../routes/proxy.js';
import { jiraProvider, jiraIssueLinks, JIRA_DETAIL_CHILD_CAP } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { buildProxyContextPreamble } from '../../lib/proxy-preamble.js';

const SITE = 'https://acme.atlassian.net';
const SCOPE = { email: 'ada@acme.com', apiToken: 'tok-123', site: SITE };

const saved = { client: jiraProvider.client, clientFactory: jiraProvider.clientFactory, site: jiraProvider.site };
let fake;

const PROJECT = { id: '10001', key: 'ENG', name: 'Engineering' };
const TODO = { id: '11', name: 'To Do', statusCategory: { key: 'new' } };
const DOING = { id: '12', name: 'In Progress', statusCategory: { key: 'indeterminate' } };
const DONE = { id: '13', name: 'Done', statusCategory: { key: 'done' } };
const TASK_TYPE = { id: '1', name: 'Task', hierarchyLevel: 0 };

// A linked issue as Jira embeds it in `issuelinks`: id, key, summary, status.
const stub = (id, key, summary, status) => ({ id, key, fields: { summary, status, issuetype: TASK_TYPE } });

// Atlassian's default link types, as `GET /rest/api/3/issue/{key}` carries them.
const BLOCKS = { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const DUPLICATE = { id: '10002', name: 'Duplicate', inward: 'is duplicated by', outward: 'duplicates' };
const RELATES = { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' };
const CLONERS = { id: '10001', name: 'Cloners', inward: 'is cloned by', outward: 'clones' };

// ENG-1's links: it blocks ENG-2, is blocked by ENG-3, duplicates ENG-4,
// relates to ENG-5, and is cloned by ENG-6 (a type with no canonical word).
const ENG1_LINKS = [
  { id: '501', type: BLOCKS, outwardIssue: stub('20002', 'ENG-2', 'Blocked by ENG-1', TODO) },
  { id: '502', type: BLOCKS, inwardIssue: stub('20003', 'ENG-3', 'Blocks ENG-1', DOING) },
  { id: '503', type: DUPLICATE, outwardIssue: stub('20004', 'ENG-4', 'The original', DONE) },
  { id: '504', type: RELATES, outwardIssue: stub('20005', 'ENG-5', 'Related work', TODO) },
  { id: '505', type: CLONERS, inwardIssue: stub('20006', 'ENG-6', 'A clone of ENG-1', TODO) },
];

const ENG_STATUSES = [{ id: '1', name: 'Task', subtask: false, statuses: [TODO, DOING, DONE] }];

function issue(id, key, fields = {}) {
  return {
    id, key,
    fields: {
      summary: `Summary of ${key}`, description: null, status: TODO, project: PROJECT,
      issuetype: TASK_TYPE, created: '2026-01-01T00:00:00.000Z', duedate: null, resolutiondate: null,
      labels: [], assignee: null, parent: null, ...fields,
    },
  };
}

function seed({ extraChildren = 0 } = {}) {
  const children = [
    issue('20010', 'ENG-10', { parent: { id: '20001', key: 'ENG-1', fields: { summary: 'The task', issuetype: TASK_TYPE } }, status: DOING }),
  ];
  for (let i = 0; i < extraChildren; i++) {
    children.push(issue(String(30000 + i), `ENG-${1000 + i}`, { parent: { id: '20001', key: 'ENG-1', fields: { summary: 'The task', issuetype: TASK_TYPE } } }));
  }
  return createFakeJiraClient({
    projects: [PROJECT],
    projectStatuses: { ENG: ENG_STATUSES },
    issues: [
      issue('20001', 'ENG-1', {
        summary: 'The task',
        description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Do the thing.' }] }] },
        issuelinks: ENG1_LINKS,
        _comments: [
          // Out of order on purpose: the route sorts oldest first.
          { id: 7002, created: '2026-01-03T00:00:00.000Z', author: { accountId: 'acc-bob', displayName: 'Bob' },
            body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second.' }] }] } },
          { id: 7001, created: '2026-01-02T00:00:00.000Z', author: { accountId: 'acc-ada', displayName: 'Ada' },
            body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First.' }] }] } },
        ],
        _transitions: [{ id: '213', name: 'Done', to: DONE }],
      }),
      ...children,
    ],
  });
}

beforeEach(() => {
  fake = seed();
  jiraProvider.configure({ client: fake, clientFactory: () => fake, site: SITE });
});

afterEach(() => {
  jiraProvider.client = saved.client;
  jiraProvider.clientFactory = saved.clientFactory;
  jiraProvider.site = saved.site;
});

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore: {
      validateToken: async () => ({ tokenId: 't1', urlKey: 'acme-jira', label: 'test', scope: 'readWrite', createdBy: 'u1' }),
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

async function call(app, method, path, body) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { Authorization: 'Bearer anything', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let parsed = {};
    try { parsed = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: parsed };
  } finally {
    await new Promise(r => server.close(r));
  }
}

describe('LIN-4645 witness 1: Jira issue links read the right way round', () => {
  test('each link lands in the list Linear\'s model puts it in, with the source→target verb, and none is dropped', () => {
    const { relations, inverseRelations } = jiraIssueLinks(ENG1_LINKS);
    // "this <type> relatedIssue"
    assert.deepEqual(relations.nodes.map(r => [r.id, r.type, r.relatedIssue.identifier]), [
      ['501', 'blocks', 'ENG-2'],
      ['503', 'duplicate', 'ENG-4'],
      ['504', 'related', 'ENG-5'],
    ]);
    // "issue <type> this": ENG-3 blocks ENG-1, ENG-6 clones ENG-1.
    assert.deepEqual(inverseRelations.nodes.map(r => [r.id, r.type, r.issue.identifier]), [
      ['502', 'blocks', 'ENG-3'],
      ['505', 'clones', 'ENG-6'],
    ]);
    assert.equal(relations.nodes.length + inverseRelations.nodes.length, ENG1_LINKS.length, 'no link dropped');
    assert.deepEqual(inverseRelations.nodes[0].issue, {
      id: '20003', identifier: 'ENG-3', title: 'Blocks ENG-1', state: { id: '12', name: 'In Progress', type: 'started' },
    });
  });

  test('a renamed or site-specific type keeps its outward phrase, then its name; a link naming no issue is skipped', () => {
    const { relations, inverseRelations } = jiraIssueLinks([
      { id: '1', type: { name: 'Gates', inward: 'is gated by', outward: 'gates' }, inwardIssue: stub('9', 'X-9', 't', TODO) },
      { id: '2', type: { name: 'Bare' }, outwardIssue: stub('8', 'X-8', 't', TODO) },
      { id: '3', type: BLOCKS },
    ]);
    assert.deepEqual(inverseRelations.nodes.map(r => r.type), ['gates']);
    assert.deepEqual(relations.nodes.map(r => r.type), ['Bare']);
    assert.deepEqual(jiraIssueLinks(undefined), { relations: { nodes: [] }, inverseRelations: { nodes: [] } });
  });

  test('relations() and issueDetail() give identical lists for the same issue', async () => {
    const detail = await jiraProvider.issueDetail(SCOPE, 'ENG-1');
    const rel = await jiraProvider.relations(SCOPE, 'ENG-1');
    assert.deepEqual(rel.relations, detail.relations);
    assert.deepEqual(rel.inverseRelations, detail.inverseRelations);
    assert.equal(rel.trashed, false);
    assert.equal(detail.relations.nodes.length, 3);
  });
});

describe('LIN-4645: GET /api/proxy/issues/:key on Jira returns the task, its context and comments', () => {
  test('200 with description, parent-free top level, subtasks, comments oldest first with the author id, and links', async () => {
    const { status, body } = await call(buildApp(), 'GET', '/api/proxy/issues/ENG-1');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.identifier, 'ENG-1');
    assert.equal(body.title, 'The task');
    assert.equal(body.description, 'Do the thing.');
    assert.equal(body.state.type, 'unstarted');
    assert.equal(body.teamId, 'ENG');
    assert.equal(body.trashed, false);
    assert.equal(body.url, undefined, 'the backend deep link is dropped, as for every provider');
    assert.deepEqual(body.children.map(c => [c.identifier, c.title, c.state.type]), [['ENG-10', 'Summary of ENG-10', 'started']]);
    assert.deepEqual(body.comments.map(c => [c.body, c.user.id, c.user.name]), [
      ['First.', 'acc-ada', 'Ada'],
      ['Second.', 'acc-bob', 'Bob'],
    ]);
    assert.deepEqual(body.relations.map(r => [r.type, r.relatedIssue.identifier]), [['blocks', 'ENG-2'], ['duplicate', 'ENG-4'], ['related', 'ENG-5']]);
    assert.deepEqual(body.inverseRelations.map(r => [r.type, r.issue.identifier]), [['blocks', 'ENG-3'], ['clones', 'ENG-6']]);
    assert.equal('truncated' in body, false, 'no list was cut, so no truncated key');
  });

  test('a subtask carries its parent with the parent\'s title', async () => {
    const { status, body } = await call(buildApp(), 'GET', '/api/proxy/issues/ENG-10');
    assert.equal(status, 200);
    assert.deepEqual(body.parent, { id: '20001', identifier: 'ENG-1', title: 'The task' });
  });

  test('GET /api/proxy/relations/:key answers the same links', async () => {
    const { status, body } = await call(buildApp(), 'GET', '/api/proxy/relations/ENG-1');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.trashed, false);
    assert.deepEqual(body.relations.map(r => r.relatedIssue.identifier), ['ENG-2', 'ENG-4', 'ENG-5']);
    assert.deepEqual(body.inverseRelations.map(r => r.issue.identifier), ['ENG-3', 'ENG-6']);
  });
});

describe('LIN-4645 witness 2: a missing Jira issue is 404 Issue not found', () => {
  // The real client throws status 404 on a missing key; the fake returns null.
  // The stub is the real client's behaviour, so the fake cannot hide it.
  function throwing404() {
    const err = new Error('Jira API error 404: Issue does not exist or you do not have permission to see it.');
    err.status = 404;
    return { getIssue: async () => { throw err; } };
  }

  for (const path of ['/api/proxy/issues/ENG-404', '/api/proxy/relations/ENG-404']) {
    test(`${path} with the real client's 404 throw`, async () => {
      const stubClient = throwing404();
      jiraProvider.configure({ client: stubClient, clientFactory: () => stubClient });
      const { status, body } = await call(buildApp(), 'GET', path);
      assert.equal(status, 404);
      assert.equal(body.error, 'Issue not found');
    });
  }

  test('a non-404 failure still propagates (not read as missing)', async () => {
    const err = Object.assign(new Error('boom'), { status: 500 });
    const stubClient = { getIssue: async () => { throw err; } };
    jiraProvider.configure({ client: stubClient, clientFactory: () => stubClient });
    await assert.rejects(jiraProvider.issueDetail(SCOPE, 'ENG-1'), /boom/);
    await assert.rejects(jiraProvider.relations(SCOPE, 'ENG-1'), /boom/);
  });

  test('the fake\'s null is 404 too', async () => {
    const { status } = await call(buildApp(), 'GET', '/api/proxy/issues/ENG-999');
    assert.equal(status, 404);
  });
});

describe('LIN-4645 witness 3: a cut subtask list is named', () => {
  test('over the cap, the response carries truncated.children and exactly the cap', async () => {
    fake = seed({ extraChildren: JIRA_DETAIL_CHILD_CAP });
    jiraProvider.configure({ client: fake, clientFactory: () => fake });
    const { status, body } = await call(buildApp(), 'GET', '/api/proxy/issues/ENG-1');
    assert.equal(status, 200);
    assert.equal(body.children.length, JIRA_DETAIL_CHILD_CAP);
    assert.deepEqual(body.truncated, { children: true });
  });
});

describe('LIN-4645 witness 5: every endpoint a copied Jira prompt names answers through Harbour', () => {
  test('the prompt names /issues/{key} and /relations/{key}, and each, plus marking it done, answers without CAPABILITY_NOT_SUPPORTED', async () => {
    const prompt = buildProxyContextPreamble({ baseUrl: 'https://host', token: 'TOK', issueIdentifier: 'ENG-1', providerUi: jiraProvider.ui });
    // The brief is records-backed (routes/proxy-compute.js), the same on every provider.
    assert.ok(prompt.includes('/api/proxy/brief/ENG-1'));
    assert.ok(prompt.includes('/api/proxy/issues/ENG-1'), 'the Jira prompt names the raw issue read');
    assert.ok(prompt.includes('/relations/ENG-1'), 'the Jira prompt names the relations read');
    assert.ok(!prompt.includes('/api/proxy/search'), 'Jira has no search, so the prompt does not name it');

    const app = buildApp();
    const reads = [['GET', '/api/proxy/issues/ENG-1'], ['GET', '/api/proxy/relations/ENG-1']];
    for (const [method, path] of reads) {
      const { status, body } = await call(app, method, path);
      assert.notEqual(body.code, 'CAPABILITY_NOT_SUPPORTED', `${path}: ${JSON.stringify(body)}`);
      assert.equal(status, 200, `${path}: ${JSON.stringify(body)}`);
    }

    // "Mark it done": the symbolic alias resolves to the project's one done status.
    const done = await call(app, 'PATCH', '/api/proxy/issues/ENG-1', { stateId: 'done' });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.issue.state.type, 'completed');
    assert.equal((await fake.getIssue('ENG-1')).fields.status.id, '13');
    const reread = await call(app, 'GET', '/api/proxy/issues/ENG-1');
    assert.equal(reread.body.state.name, 'Done');
  });
});
