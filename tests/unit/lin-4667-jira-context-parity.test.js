/**
 * LIN-4667 (piece B of LIN-4646, plan-1bdaf14a): Jira's fetchIssueContext returns
 * Linear's context shape, each fact read from Jira's own field.
 *
 * Before this, the Jira context was a bespoke mapper: the parent was hard-coded
 * `title: null` with no state (a prompt printed `ENG-1: "null" (Unknown)`), an epic
 * parent was dropped and `project` was the native Jira project with no description,
 * and the issue carried no createdAt/updatedAt and no blockedBy.
 *
 * The tests drive the REAL JiraProvider on the repo's fake client. A failed read is
 * driven by a throwing stub over the fake (providers lesson, LIN-4645: the real
 * client throws where the fake returns null, so the fake alone passes either way).
 *
 * Slice 1: parent, project = the epic, dates, blockers. Slice 2: siblings and cousins.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JiraProvider, JIRA_DETAIL_CHILD_CAP } from '../../lib/providers/jira/index.js';
import { SIBLING_CAP, COUSIN_CAP } from '../../lib/openrouter.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';

const SITE = 'https://acme.atlassian.net';
const SCOPE = { email: 'ada@acme.com', apiToken: 'tok-123', site: SITE };

const PROJECT = { id: '10001', key: 'ENG', name: 'Engineering' };
const TODO = { id: '11', name: 'To Do', statusCategory: { key: 'new' } };
const DOING = { id: '12', name: 'In Progress', statusCategory: { key: 'indeterminate' } };
const DONE = { id: '13', name: 'Done', statusCategory: { key: 'done' } };
const EPIC_TYPE = { id: '10000', name: 'Epic', hierarchyLevel: 1 };
const STORY_TYPE = { id: '10001', name: 'Story', hierarchyLevel: 0 };
const SUBTASK_TYPE = { id: '10002', name: 'Sub-task', hierarchyLevel: -1, subtask: true };
const BLOCKS = { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const RELATES = { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' };
const EPIC_LINK_FIELD = { id: 'customfield_10014', name: 'Epic Link', schema: { custom: 'com.pyxis.greenhopper.jira:gh-epic-link' } };

const adf = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

function issue(id, key, fields = {}) {
  return {
    id, key,
    fields: {
      summary: `Summary of ${key}`, description: null, status: TODO, project: PROJECT, issuetype: STORY_TYPE,
      created: '2026-01-01T00:00:00.000Z', updated: '2026-01-05T00:00:00.000Z', duedate: null, resolutiondate: null,
      labels: [], assignee: null, parent: null, ...fields,
    },
  };
}

// How Jira nests a parent on its child: id, key and a few of the parent's fields.
const nested = (parent, extra = {}) => ({
  id: parent.id, key: parent.key,
  fields: { summary: parent.fields.summary, status: parent.fields.status, issuetype: parent.fields.issuetype, ...extra },
});

// The tree: epic ENG-9 > story ENG-2 > subtask ENG-3; ENG-4 is a story with no epic.
const EPIC = issue('30009', 'ENG-9', { summary: 'Checkout epic', description: adf('Everything about checkout.'), issuetype: EPIC_TYPE, status: DOING });
const STORY = issue('20002', 'ENG-2', { summary: 'Pay by card', description: adf('The story plan.'), status: DOING, parent: nested(EPIC) });
const SUBTASK = issue('20003', 'ENG-3', {
  summary: 'Card form', issuetype: SUBTASK_TYPE, parent: nested(STORY),
  created: '2026-02-01T10:00:00.000Z', updated: '2026-02-03T11:00:00.000Z',
  issuelinks: [
    { id: '601', type: BLOCKS, inwardIssue: { id: '20007', key: 'ENG-7', fields: { summary: 'Payments API', status: DOING, issuetype: STORY_TYPE } } },
    { id: '602', type: BLOCKS, inwardIssue: { id: '20008', key: 'ENG-8', fields: { summary: 'Old blocker', status: DONE, issuetype: STORY_TYPE } } },
    // Not blockers of ENG-3: ENG-3 blocks ENG-5 (outward), and a relates link.
    { id: '603', type: BLOCKS, outwardIssue: { id: '20005', key: 'ENG-5', fields: { summary: 'Receipt', status: TODO, issuetype: STORY_TYPE } } },
    { id: '604', type: RELATES, inwardIssue: { id: '20006', key: 'ENG-6', fields: { summary: 'Related', status: TODO, issuetype: STORY_TYPE } } },
  ],
});
const LONE = issue('20004', 'ENG-4', { summary: 'No epic here' });

function fakeProvider(extra = {}) {
  const client = createFakeJiraClient({ projects: [PROJECT], issues: [EPIC, STORY, SUBTASK, LONE], ...extra });
  return { client, provider: new JiraProvider({ clientFactory: () => client, site: SITE }) };
}

/** A throwing stub over the fake: `getIssue(key)` throws as the real client does on a 5xx. */
function failingReads(client, keys) {
  const getIssue = client.getIssue.bind(client);
  client.getIssue = async (key, opts) => {
    if (keys.includes(key)) {
      const err = new Error(`Jira API GET /rest/api/3/issue/${key} failed: 503 Service Unavailable`);
      err.status = 503;
      throw err;
    }
    return getIssue(key, opts);
  };
  return client;
}

describe('LIN-4667 parent: real title, status and description from one read of the parent', () => {
  test('a subtask\'s parent carries the story\'s title, status and description', async () => {
    // The nested parent carries id and key only, so the title and status can come only from the parent read.
    const { client, provider } = fakeProvider();
    const getIssue = client.getIssue.bind(client);
    client.getIssue = async (key, opts) => {
      const got = await getIssue(key, opts);
      if (got?.key === 'ENG-3') got.fields.parent = { id: STORY.id, key: STORY.key };
      return got;
    };
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(ctx.parent.id, '20002');
    assert.equal(ctx.parent.identifier, 'ENG-2');
    assert.equal(ctx.parent.title, 'Pay by card');
    assert.equal(ctx.parent.state.name, 'In Progress');
    assert.equal(ctx.parent.state.type, 'started');
    assert.equal(ctx.parent.description, 'The story plan.');
  });

  test('a failed parent read (throwing stub) keeps the nested title and status, leaves the description off, and the context returns', async () => {
    const { client, provider } = fakeProvider();
    failingReads(client, ['ENG-2', '20002']);
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(ctx.issue.identifier, 'ENG-3');
    assert.equal(ctx.parent.identifier, 'ENG-2');
    assert.equal(ctx.parent.title, 'Pay by card', 'title from fields.parent.fields.summary, never null');
    assert.equal(ctx.parent.state.name, 'In Progress', 'status from fields.parent.fields.status');
    assert.equal('description' in ctx.parent, false, 'best-effort: no description is invented');
    // With the story unread its epic is unknown: the native project stands, no description.
    assert.deepEqual(ctx.project, { name: 'Engineering', description: null });
  });

  test('an epic parent is not a subtask parent: parent is null', async () => {
    const { provider } = fakeProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-2');
    assert.equal(ctx.parent, null);
  });
});

describe('LIN-4667 project = the epic, with its description', () => {
  test('a task whose own parent is an epic shows the epic as the project', async () => {
    const { provider } = fakeProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-2');
    assert.deepEqual(ctx.project, { name: 'Checkout epic', description: 'Everything about checkout.' });
  });

  test('a subtask under a story under an epic shows the story\'s epic', async () => {
    const { provider } = fakeProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.deepEqual(ctx.project, { name: 'Checkout epic', description: 'Everything about checkout.' });
  });

  test('a legacy Epic Link task shows its epic', async () => {
    const legacyEpic = issue('40001', 'ENG-40', { summary: 'Legacy epic', description: adf('Linked the old way.'), issuetype: EPIC_TYPE });
    const linked = issue('40002', 'ENG-41', { summary: 'Linked story', customfield_10014: 'ENG-40' });
    const { provider } = fakeProvider({ issues: [EPIC, STORY, SUBTASK, LONE, legacyEpic, linked], fields: [EPIC_LINK_FIELD] });
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-41');
    assert.deepEqual(ctx.project, { name: 'Legacy epic', description: 'Linked the old way.' });
    assert.equal(ctx.parent, null);
  });

  test('no epic: the native Jira project\'s name, no description', async () => {
    const { provider } = fakeProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-4');
    assert.deepEqual(ctx.project, { name: 'Engineering', description: null });
  });

  test('a failed epic read (throwing stub) keeps the nested summary as the name and leaves the description off', async () => {
    const { client, provider } = fakeProvider();
    failingReads(client, ['ENG-9', '30009']);
    const own = await provider.fetchIssueContext(SCOPE, 'ENG-2');
    assert.equal(own.issue.identifier, 'ENG-2');
    assert.deepEqual(own.project, { name: 'Checkout epic' });
    const viaStory = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.deepEqual(viaStory.project, { name: 'Checkout epic' });
    assert.equal(viaStory.parent.title, 'Pay by card', 'the story read still succeeded');
  });

  test('an epic task pays for no Epic Link discovery (an epic is never epic-linked)', async () => {
    const { client, provider } = fakeProvider({ fields: [EPIC_LINK_FIELD] });
    let listFieldsCalls = 0;
    const listFields = client.listFields.bind(client);
    client.listFields = async () => { listFieldsCalls += 1; return listFields(); };
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-9');
    assert.equal(listFieldsCalls, 0);
    assert.deepEqual(ctx.project, { name: 'Engineering', description: null });
  });

  test('a task with a native epic parent, or a subtask of one, pays for no Epic Link discovery', async () => {
    const { client, provider } = fakeProvider({ fields: [EPIC_LINK_FIELD] });
    let listFieldsCalls = 0;
    const listFields = client.listFields.bind(client);
    client.listFields = async () => { listFieldsCalls += 1; return listFields(); };
    await provider.fetchIssueContext(SCOPE, 'ENG-2');
    await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(listFieldsCalls, 0);
  });
});

describe('LIN-4667 issue fields: createdAt, updatedAt, blockedBy', () => {
  test('createdAt and updatedAt come from fields.created / fields.updated', async () => {
    const { provider } = fakeProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(ctx.issue.createdAt, '2026-02-01T10:00:00.000Z');
    assert.equal(ctx.issue.updatedAt, '2026-02-03T11:00:00.000Z');
  });

  test('blockedBy lists the inward Blocks links only, in Linear\'s shape', async () => {
    const { provider } = fakeProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.deepEqual(ctx.issue.blockedBy, [
      { identifier: 'ENG-7', title: 'Payments API', state: { name: 'In Progress', type: 'started' } },
      { identifier: 'ENG-8', title: 'Old blocker', state: { name: 'Done', type: 'completed' } },
    ]);
  });

  test('an issue with no links has an empty blockedBy', async () => {
    const { provider } = fakeProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-4');
    assert.deepEqual(ctx.issue.blockedBy, []);
  });
});

// Slice 2. Other children: ENG-2's subtasks beside ENG-3, and ENG-9's issues beside ENG-2.
const sub = (id, key, status) => issue(id, key, { summary: `Subtask ${key}`, issuetype: SUBTASK_TYPE, status, parent: nested(STORY) });
const mate = (id, key, status) => issue(id, key, { summary: `Story ${key}`, status, parent: nested(EPIC) });
const STORY_SUBTASKS = [sub('20031', 'ENG-31', DONE), sub('20032', 'ENG-32', DOING), sub('20033', 'ENG-33', TODO)];
const EPIC_MATES = [mate('20052', 'ENG-52', TODO), mate('20051', 'ENG-51', DOING), mate('20053', 'ENG-53', DONE)];

function familyProvider(extraIssues = [], extra = {}) {
  return fakeProvider({ issues: [EPIC, STORY, SUBTASK, LONE, ...STORY_SUBTASKS, ...EPIC_MATES, ...extraIssues], ...extra });
}

/** A throwing stub over the fake's search: a search whose JQL contains one of `needles` throws. */
function failingSearches(client, needles) {
  const searchAllIssues = client.searchAllIssues.bind(client);
  client.searchAllIssues = async (jql, opts) => {
    if (needles.some(n => jql.includes(n))) {
      const err = new Error('Jira API GET /rest/api/3/search/jql failed: 503 Service Unavailable');
      err.status = 503;
      throw err;
    }
    return searchAllIssues(jql, opts);
  };
  return client;
}

const ids = list => list.map(i => i.identifier);

describe('LIN-4667 siblings: the other children of the same container', () => {
  test('a subtask\'s siblings are its story\'s other subtasks, in-progress then to-do then done, never the task', async () => {
    const { provider } = familyProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.deepEqual(ids(ctx.siblings), ['ENG-32', 'ENG-33', 'ENG-31']);
    assert.equal(ctx.siblingsTotal, 3);
    assert.equal(ctx.parentChildCount, 4, 'the story\'s children, the task included, as Linear counts them');
    assert.equal(ctx.siblingsCut, false);
    assert.deepEqual(ctx.siblings[0], { id: '20032', identifier: 'ENG-32', title: 'Subtask ENG-32', state: { id: '12', name: 'In Progress', type: 'started' } });
  });

  test('with no subtask parent, the siblings are the epic\'s other issues, never the task', async () => {
    const { provider } = familyProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-2');
    assert.deepEqual(ids(ctx.siblings), ['ENG-51', 'ENG-52', 'ENG-53']);
    assert.equal(ctx.siblingsTotal, 3);
    assert.equal(ctx.parentChildCount, null, 'an epic is the project, not a parent');
  });

  test('a legacy Epic Link task\'s siblings are the epic\'s other linked issues', async () => {
    const legacyEpic = issue('40001', 'ENG-40', { summary: 'Legacy epic', issuetype: EPIC_TYPE });
    const linked = issue('40002', 'ENG-41', { summary: 'Linked story', customfield_10014: 'ENG-40' });
    const other = issue('40003', 'ENG-42', { summary: 'Also linked', customfield_10014: 'ENG-40', status: DOING });
    const { provider } = familyProvider([legacyEpic, linked, other], { fields: [EPIC_LINK_FIELD] });
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-41');
    assert.deepEqual(ids(ctx.siblings), ['ENG-42']);
    assert.equal(ctx.siblingsTotal, 1);
  });

  test('more than SIBLING_CAP siblings: the top SIBLING_CAP shown, the true total kept', async () => {
    const extra = Array.from({ length: SIBLING_CAP + 2 }, (_, i) => sub(String(21000 + i), `ENG-${100 + i}`, TODO));
    const { provider } = familyProvider(extra);
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(ctx.siblings.length, SIBLING_CAP);
    assert.equal(ctx.siblingsTotal, 3 + SIBLING_CAP + 2);
    assert.equal(ctx.siblings[0].identifier, 'ENG-32', 'in-progress first');
    assert.equal(ids(ctx.siblings).includes('ENG-3'), false);
  });

  test('a sibling search cut at its read cap says so, and the total never claims more than was read', async () => {
    const extra = Array.from({ length: JIRA_DETAIL_CHILD_CAP + 2 }, (_, i) => sub(String(100000 + i), `ENG-${5000 + i}`, TODO));
    const { provider } = familyProvider(extra);
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(ctx.siblingsCut, true);
    assert.ok(ctx.siblingsTotal <= JIRA_DETAIL_CHILD_CAP, `siblingsTotal ${ctx.siblingsTotal} is at most what one capped read returned`);
    assert.ok(ctx.siblingsTotal >= JIRA_DETAIL_CHILD_CAP - 1);
    assert.equal(ctx.siblings.length, SIBLING_CAP);
  });

  test('no container (no parent, no epic): no siblings', async () => {
    const { provider } = familyProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-4');
    assert.deepEqual(ctx.siblings, []);
    assert.equal(ctx.siblingsTotal, 0);
    assert.equal(ctx.siblingsCut, false);
  });

  test('a failed sibling search (throwing stub) leaves siblings empty and the context returns', async () => {
    const { client, provider } = familyProvider();
    failingSearches(client, ['parent = "ENG-2"']);
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(ctx.issue.identifier, 'ENG-3');
    assert.deepEqual(ctx.siblings, []);
    assert.equal(ctx.siblingsTotal, 0);
    assert.equal(ctx.parent.title, 'Pay by card');
  });
});

describe('LIN-4667 cousins: a subtask\'s story\'s epic-mates', () => {
  test('a subtask under a story under an epic gets the epic\'s other issues, never the story', async () => {
    const { provider } = familyProvider();
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.deepEqual(ids(ctx.cousins), ['ENG-51', 'ENG-52', 'ENG-53']);
    assert.equal(ctx.cousinsTotal, 3);
    assert.equal(ctx.cousinsCut, false);
  });

  test('more than COUSIN_CAP epic-mates: COUSIN_CAP shown, sorted by state then identifier, the true total kept', async () => {
    const extra = Array.from({ length: COUSIN_CAP + 3 }, (_, i) => mate(String(22000 + i), `ENG-${200 + i}`, TODO));
    const { provider } = familyProvider(extra);
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.equal(ctx.cousins.length, COUSIN_CAP);
    assert.equal(ctx.cousinsTotal, 3 + COUSIN_CAP + 3);
    assert.equal(ctx.cousins[0].identifier, 'ENG-51', 'in-progress first');
    assert.equal(ctx.cousins[1].identifier, 'ENG-200', 'then to-do by identifier');
  });

  test('no cousins for a task that is not a subtask under an epic story', async () => {
    const { provider } = familyProvider();
    for (const key of ['ENG-2', 'ENG-4']) {
      const ctx = await provider.fetchIssueContext(SCOPE, key);
      assert.deepEqual(ctx.cousins, [], key);
      assert.equal(ctx.cousinsTotal, 0, key);
    }
  });

  test('a failed epic-mates search (throwing stub) leaves cousins empty and the context returns', async () => {
    const { client, provider } = familyProvider();
    failingSearches(client, ['parent = "ENG-9"']);
    const ctx = await provider.fetchIssueContext(SCOPE, 'ENG-3');
    assert.deepEqual(ctx.cousins, []);
    assert.equal(ctx.cousinsTotal, 0);
    assert.deepEqual(ids(ctx.siblings), ['ENG-32', 'ENG-33', 'ENG-31'], 'the sibling search is unaffected');
  });
});
