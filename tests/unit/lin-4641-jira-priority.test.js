// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4641: Jira priorities reach Harbour.
 *
 * Before the fix every Jira issue arrived with `priority: 0`, for two reasons, both pinned here:
 *   1. `_toCanonicalIssue` hardcoded `priority: 0` and never read `fields.priority`;
 *   2. `JIRA_ISSUE_FIELDS` (the fields every JQL search asks for) had no `'priority'`, and
 *      `/rest/api/3/search/jql` returns only the fields it is asked for.
 * The Jira fake used to return every stored field whatever a search asked for, which hid (2); it now
 * answers with only the requested fields, as the real endpoint does, and the guard below pins that.
 *
 * Witnesses run end to end: a seeded Jira issue read through `JiraProvider.fetchProjects`, then handed
 * to Home's `buildHomeView`, shows its priority name on Up next and ranks by it, as a Linear issue does.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { JiraProvider, JIRA_ISSUE_FIELDS, jiraPriorityToHarbour } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { flattenIssue } from '../../lib/proxy-wire.js';
import { buildHomeView } from '../../lib/home-view.js';

const SITE = 'https://acme.atlassian.net';
const SCOPE = { email: 'a@b.com', apiToken: 't', site: SITE };
const PROJECT = { id: '10001', key: 'ENG', name: 'Engineering' };

/** One unstarted Jira issue in ENG, created at the same moment as the others so priority alone decides the ranking. */
const jiraIssue = (n, priority) => ({
  id: String(20000 + n),
  key: `ENG-${n}`,
  fields: {
    summary: `Task ${n}`,
    description: null,
    status: { id: '11', name: 'To Do', statusCategory: { key: 'new' } },
    project: PROJECT,
    created: '2026-11-20T09:00:00.000Z',
    duedate: null,
    resolutiondate: null,
    labels: [],
    assignee: null,
    ...(priority === undefined ? {} : { priority }),
  },
});

function providerFor(issues) {
  const client = createFakeJiraClient({ projects: [PROJECT], issues });
  return new JiraProvider({ clientFactory: () => client, site: SITE });
}

describe('LIN-4641: jiraPriorityToHarbour maps Jira priority onto Harbour\'s 0-4 scale', () => {
  test('Jira Cloud\'s built-in names: Highest Urgent, High High, Medium Medium, Low and Lowest Low', () => {
    assert.equal(jiraPriorityToHarbour({ id: '1', name: 'Highest' }), 1);
    assert.equal(jiraPriorityToHarbour({ id: '2', name: 'High' }), 2);
    assert.equal(jiraPriorityToHarbour({ id: '3', name: 'Medium' }), 3);
    assert.equal(jiraPriorityToHarbour({ id: '4', name: 'Low' }), 4);
    assert.equal(jiraPriorityToHarbour({ id: '5', name: 'Lowest' }), 4);
  });

  test('the older Server/Data Center names: Blocker, Critical, Major, Minor, Trivial', () => {
    assert.equal(jiraPriorityToHarbour({ id: '1', name: 'Blocker' }), 1);
    assert.equal(jiraPriorityToHarbour({ id: '2', name: 'Critical' }), 2);
    assert.equal(jiraPriorityToHarbour({ id: '3', name: 'Major' }), 3);
    assert.equal(jiraPriorityToHarbour({ id: '4', name: 'Minor' }), 4);
    assert.equal(jiraPriorityToHarbour({ id: '5', name: 'Trivial' }), 4);
  });

  test('a built-in name is read whatever its case or surrounding space, and whatever id it carries', () => {
    assert.equal(jiraPriorityToHarbour({ id: '10042', name: ' HIGH ' }), 2);
  });

  test('a renamed built-in priority lands by its built-in id (1-5)', () => {
    assert.equal(jiraPriorityToHarbour({ id: '1', name: 'P1 - drop everything' }), 1);
    assert.equal(jiraPriorityToHarbour({ id: 3, name: 'Normal-ish' }), 3);
    assert.equal(jiraPriorityToHarbour({ id: '5', name: 'Someday' }), 4);
  });

  test('a tenant-added priority with a name of its own, a missing priority and a malformed one read as 0 (No priority), never a guess', () => {
    assert.equal(jiraPriorityToHarbour({ id: '10000', name: 'P2' }), 0);
    assert.equal(jiraPriorityToHarbour(null), 0);
    assert.equal(jiraPriorityToHarbour(undefined), 0);
    assert.equal(jiraPriorityToHarbour('High'), 0);
    assert.equal(jiraPriorityToHarbour({}), 0);
  });
});

describe('LIN-4641: the Jira read carries the priority', () => {
  test('every JQL search asks Jira for the priority field', () => {
    assert.ok(JIRA_ISSUE_FIELDS.includes('priority'), `JIRA_ISSUE_FIELDS: ${JIRA_ISSUE_FIELDS.join(',')}`);
  });

  test('fetchProjects maps each issue\'s priority and names it as Linear does', async () => {
    const provider = providerFor([
      jiraIssue(1, { id: '2', name: 'High' }),
      jiraIssue(2, { id: '1', name: 'Highest' }),
      jiraIssue(3),
    ]);
    const { issues } = await provider.fetchProjects(SCOPE);
    const by = Object.fromEntries(issues.map(i => [i.identifier, i]));
    assert.deepEqual(
      [by['ENG-1'], by['ENG-2'], by['ENG-3']].map(i => [i.priority, i.priorityLabel]),
      [[2, 'High'], [1, 'Urgent'], [0, 'No priority']],
    );
  });

  test('a single-issue read (fetchIssueFields) carries it too', async () => {
    const provider = providerFor([jiraIssue(1, { id: '3', name: 'Medium' })]);
    const issue = await provider.fetchIssueFields(SCOPE, 'ENG-1');
    assert.equal(issue.priority, 3);
    assert.equal(issue.priorityLabel, 'Medium');
  });

  test('the agent API wire derives priorityLevel from it (High is level 3 of 4, ascending)', async () => {
    const provider = providerFor([jiraIssue(1, { id: '2', name: 'High' })]);
    const { issues: [issue] } = await provider.fetchProjects(SCOPE);
    const wire = flattenIssue({ ...issue });
    assert.equal(wire.priority, 2);
    assert.equal(wire.priorityLabel, 'High');
    assert.equal(wire.priorityLevel, 3);
  });
});

describe('LIN-4641: the Jira fake answers a search with only the fields it was asked for', () => {
  test('[guard] a field the search does not request comes back absent, as from real /search/jql', async () => {
    const client = createFakeJiraClient({ projects: [PROJECT], issues: [jiraIssue(1, { id: '2', name: 'High' })] });
    const [without] = await client.searchAllIssues('project in ("ENG") ORDER BY key ASC', { fields: ['summary'] });
    assert.deepEqual(Object.keys(without.fields), ['summary']);
    const { issues: [paged] } = await client.searchIssues('project in ("ENG") ORDER BY key ASC', { fields: ['summary', 'priority'] });
    assert.deepEqual(paged.fields.priority, { id: '2', name: 'High' });
    const [bare] = await client.searchAllIssues('project in ("ENG") ORDER BY key ASC');
    assert.deepEqual(bare.fields, {}, 'a search naming no fields gets none');
    const [all] = await client.searchAllIssues('project in ("ENG") ORDER BY key ASC', { fields: ['*all'] });
    assert.equal(all.fields.summary, 'Task 1');
  });
});

describe('LIN-4641: Home\'s Up next shows and ranks Jira priority as it does Linear\'s', () => {
  test('Up next names each Jira task\'s priority and ranks Urgent, High, Medium, Low, then No priority', async () => {
    const provider = providerFor([
      jiraIssue(1),
      jiraIssue(2, { id: '4', name: 'Low' }),
      jiraIssue(3, { id: '3', name: 'Medium' }),
      jiraIssue(4, { id: '2', name: 'High' }),
      jiraIssue(5, { id: '1', name: 'Highest' }),
    ]);
    const { issues } = await provider.fetchProjects(SCOPE);
    // Each Jira task under its own epic-less root, so Up next's one-per-epic rule keeps all five.
    const trees = issues.map(issue => ({
      project: { id: `p-${issue.identifier}`, name: issue.identifier, collapsed: false },
      incomplete: [{ issue, children: [], depth: 0 }],
      completed: [],
      completedCount: 0,
    }));
    const orderedCards = issues.map(i => ({ id: i.id, identifier: i.identifier, isSeed: false }));
    const view = buildHomeView({ inProgressTrees: [], trees, states: new Map(), orderedCards });
    assert.deepEqual(
      view.upNext.map(row => [row.issue.identifier, row.why]),
      [
        ['ENG-5', 'Urgent · added 20 Nov 2026'],
        ['ENG-4', 'High · added 20 Nov 2026'],
        ['ENG-3', 'Medium · added 20 Nov 2026'],
        ['ENG-2', 'Low · added 20 Nov 2026'],
        ['ENG-1', 'No priority · added 20 Nov 2026'],
      ],
    );
  });
});
