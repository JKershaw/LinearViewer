/**
 * LIN-4642: Jira's backlog reads as backlog, and Won't Do reads as cancelled.
 *
 * Jira has no backlog or cancelled status category: a "Backlog" status sits in To Do (`new`) and a "Won't Do" status
 * in Done (`done`). Harbour used to read the category alone, so a backlog task showed in Home's Up next with the
 * Backlog fold empty, and a Won't Do task counted as completed with a completedAt. The fix is one mapping of (status,
 * resolution) used by the issue read, the status menu (`states()`) and completedAt; these tests pin it.
 *
 * The acceptance witness runs the real read path: a seeded fake Jira through `JiraProvider.fetchProjects`, the
 * server's own tree builders (`buildForest`, `partitionCompleted`), then Home's `buildHomeView`. The fake answers a
 * search with only the fields it was asked for (LIN-4641), so a resolution seeded here reaches the mapping only
 * because `JIRA_ISSUE_FIELDS` requests it.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JiraProvider, JIRA_ISSUE_FIELDS, jiraStatusToType } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { githubProjectStatusToCanonical } from '../../lib/providers/github-projects/index.js';
import { BACKLOG_STATUS_WORDS, CANCELED_STATUS_WORDS, normalizeStatusName } from '../../lib/providers/status-words.js';
import { buildForest, partitionCompleted } from '../../lib/tree.js';
import { buildHomeView } from '../../lib/home-view.js';
import { isTerminalState } from '../../lib/providers/state-map.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SITE = 'https://acme.atlassian.net';
const SCOPE = { email: 'a@b.com', apiToken: 't', site: SITE };
const PROJECT = { id: '10001', key: 'ENG', name: 'Engineering' };
const EPIC_ISSUETYPE = { id: '10000', name: 'Epic', hierarchyLevel: 1 };

const status = (id, name, key) => ({ id, name, statusCategory: { key } });
const TODO = status('101', 'To Do', 'new');
const IN_PROGRESS = status('102', 'In Progress', 'indeterminate');
const DONE = status('103', 'Done', 'done');
const WONT_DO = status('104', "Won't Do", 'done');
const BACKLOG = status('106', 'Backlog', 'new');

describe('LIN-4642: jiraStatusToType — category first, the name and resolution refine within it', () => {
  const cases = [
    // [status name, category, resolution name, expected type]
    ['Backlog', 'new', null, 'backlog'],
    ['  BACKLOG ', 'new', null, 'backlog'],
    ['Triage', 'new', null, 'backlog'],
    ['Icebox', 'new', null, 'backlog'],
    ['To Do', 'new', null, 'unstarted'],
    ['Open', 'new', null, 'unstarted'],
    ['Selected for Development', 'new', null, 'unstarted'],
    ['Product Backlog Review', 'new', null, 'unstarted'], // whole-name match only, never a substring
    ['Done', 'new', null, 'unstarted'], // a name never crosses its category
    ['In Progress', 'indeterminate', null, 'started'],
    ['Backlog', 'indeterminate', null, 'started'],
    ["Won't Do", 'indeterminate', null, 'started'],
    ['Done', 'done', null, 'completed'],
    ['Done', 'done', 'Done', 'completed'],
    ['Closed', 'done', 'Fixed', 'completed'],
    ['Backlog', 'done', null, 'completed'], // "Backlog" in done stays completed
    ["Won't Do", 'done', null, 'canceled'],
    ['Won’t Do', 'done', null, 'canceled'], // the curly apostrophe Jira's UI often renders
    ['Cancelled', 'done', null, 'canceled'],
    ['Abandoned', 'done', null, 'canceled'],
    ['Done', 'done', "Won't Do", 'canceled'],
    ['Done', 'done', "Won't Fix", 'canceled'],
    ['Closed', 'done', 'Cannot Reproduce', 'canceled'],
    ['Closed', 'done', 'Incomplete', 'canceled'],
    ['Done', 'done', 'won’t do', 'canceled'],
    ['Done', 'done', 'Duplicate', 'duplicate'],
    ["Won't Do", 'done', 'Duplicate', 'duplicate'],
    ['To Do', 'new', "Won't Do", 'unstarted'], // a stale resolution on a reopened issue does not cancel it
    ['In Progress', 'indeterminate', 'Duplicate', 'started'],
    ['Weird', 'something-else', null, 'unstarted'],
    ["Won't Do", undefined, "Won't Do", 'unstarted'], // missing category: non-terminal default, never guessed
  ];
  for (const [name, key, resolution, expected] of cases) {
    test(`${JSON.stringify(name)} in ${key ?? '(no category)'}${resolution ? ` resolved ${JSON.stringify(resolution)}` : ''} → ${expected}`, () => {
      const st = { name, ...(key === undefined ? {} : { statusCategory: { key } }) };
      assert.equal(jiraStatusToType(st, resolution ? { id: '1', name: resolution } : null), expected);
    });
  }

  test('no status at all reads unstarted', () => {
    assert.equal(jiraStatusToType(undefined), 'unstarted');
    assert.equal(jiraStatusToType(null, null), 'unstarted');
  });
});

describe('LIN-4642: one shared list of backlog and canceled status words', () => {
  test('normalizeStatusName lowercases, trims and folds curly apostrophes', () => {
    assert.equal(normalizeStatusName('  Won’t Do '), "won't do");
    assert.equal(normalizeStatusName('‘Backlog’'), "'backlog'");
    assert.equal(normalizeStatusName(null), '');
  });

  test('GitHub Projects reads the same lists, its behaviour unchanged', () => {
    for (const word of BACKLOG_STATUS_WORDS) assert.equal(githubProjectStatusToCanonical(word).type, 'backlog', word);
    for (const word of CANCELED_STATUS_WORDS) assert.equal(githubProjectStatusToCanonical(word).type, 'canceled', word);
    // GitHub keeps its own normalization (no apostrophe folding): byte-for-byte what it did before.
    assert.equal(githubProjectStatusToCanonical('Won’t Do').type, 'unstarted');
  });
});

describe('LIN-4642: every JQL search asks Jira for the resolution', () => {
  test('JIRA_ISSUE_FIELDS includes resolution', () => {
    assert.ok(JIRA_ISSUE_FIELDS.includes('resolution'), `JIRA_ISSUE_FIELDS: ${JIRA_ISSUE_FIELDS.join(',')}`);
  });
});

// ---------------------------------------------------------------------------
// Acceptance: the real read path, fetchProjects -> the server's tree builders -> buildHomeView.
// ---------------------------------------------------------------------------
const EPIC = {
  id: '10500', key: 'ENG-0',
  fields: { summary: 'Engineering', description: null, issuetype: EPIC_ISSUETYPE, status: TODO, project: PROJECT, created: '2025-12-01T00:00:00.000Z', labels: [], assignee: null, parent: null },
};
const EPIC_REF = { id: EPIC.id, key: EPIC.key, fields: { issuetype: EPIC_ISSUETYPE, summary: 'Engineering' } };

function issue(n, st, { resolution, resolutiondate = null } = {}) {
  return {
    id: String(20000 + n),
    key: `ENG-${n}`,
    fields: {
      summary: `Task ${n}`, description: null, status: st, project: PROJECT,
      created: `2026-11-${String(10 + n).padStart(2, '0')}T09:00:00.000Z`, duedate: null, resolutiondate,
      labels: [], assignee: null, parent: EPIC_REF,
      ...(resolution ? { resolution: { id: '1', name: resolution } } : {}),
    },
  };
}

const SEED = {
  projects: [PROJECT],
  projectStatuses: {
    ENG: [{ id: '1', name: 'Task', subtask: false, statuses: [TODO, IN_PROGRESS, DONE, WONT_DO, BACKLOG] }],
  },
  issues: [
    EPIC,
    issue(1, BACKLOG),
    issue(2, TODO),
    issue(3, WONT_DO, { resolution: "Won't Do", resolutiondate: '2026-11-20T00:00:00.000Z' }),
    issue(4, DONE, { resolution: "Won't Do", resolutiondate: '2026-11-21T00:00:00.000Z' }),
    issue(5, DONE, { resolution: 'Done', resolutiondate: '2026-11-22T00:00:00.000Z' }),
    issue(6, DONE, { resolution: 'Duplicate', resolutiondate: '2026-11-23T00:00:00.000Z' }),
    issue(7, IN_PROGRESS),
  ],
};

function providerFor(seed = SEED) {
  const client = createFakeJiraClient(seed);
  return new JiraProvider({ clientFactory: () => client, site: SITE });
}

/** The server's own preparation (server.js fetchAndPrepareProjects): buildForest, then partitionCompleted per project. */
function treesOf({ projects, issues }) {
  const forest = buildForest(issues);
  return projects.map(project => {
    const { roots } = forest.get(project.id) || { roots: [] };
    const { incomplete, completed, completedCount } = partitionCompleted(roots);
    return { project: { ...project, collapsed: false }, incomplete, completed, completedCount };
  });
}

describe('LIN-4642 acceptance: a Jira project with Backlog and Won\'t Do, read through to Home', () => {
  test('each issue reads the type the team sees in Jira, and only completed issues carry completedAt', async () => {
    const { issues } = await providerFor().fetchProjects(SCOPE);
    const by = Object.fromEntries(issues.map(i => [i.identifier, i]));
    assert.deepEqual(
      ['ENG-1', 'ENG-2', 'ENG-3', 'ENG-4', 'ENG-5', 'ENG-6', 'ENG-7'].map(k => [k, by[k].state.name, by[k].state.type, by[k].completedAt]),
      [
        ['ENG-1', 'Backlog', 'backlog', null],
        ['ENG-2', 'To Do', 'unstarted', null],
        ['ENG-3', "Won't Do", 'canceled', null],
        ['ENG-4', 'Done', 'canceled', null],
        ['ENG-5', 'Done', 'completed', '2026-11-22T00:00:00.000Z'],
        ['ENG-6', 'Done', 'duplicate', null],
        ['ENG-7', 'In Progress', 'started', null],
      ],
    );
  });

  test('Home: the Backlog-status task is in the Backlog fold and not Up next; the To Do task is Up next', async () => {
    const read = await providerFor().fetchProjects(SCOPE);
    const trees = treesOf(read);
    const open = read.issues.filter(i => !isTerminalState(i.state.type));
    const orderedCards = open.map(i => ({ id: i.id, identifier: i.identifier, isSeed: false }));
    const view = buildHomeView({ inProgressTrees: [], trees, states: new Map(), orderedCards });

    const upNext = view.upNext.map(row => row.issue.identifier);
    assert.ok(!upNext.includes('ENG-1'), `a backlog task must not be Up next: ${upNext}`);
    assert.ok(upNext.includes('ENG-2'), `the To Do task is Up next: ${upNext}`);

    const split = view.projectSplits.get(EPIC.id);
    assert.ok(split, `a split for the Engineering epic: ${[...view.projectSplits.keys()]}`);
    assert.deepEqual(split.backlog.map(root => root.issue.identifier), ['ENG-1']);
    assert.ok(!split.lead.concat(split.leadRest).some(root => root.issue.identifier === 'ENG-1'));
    assert.equal(view.trees.find(t => t.project.id === EPIC.id).backlogCount, 1);
  });

  test('a single-issue read (fetchIssueFields) maps the resolution the same way', async () => {
    const provider = providerFor();
    const four = await provider.fetchIssueFields(SCOPE, 'ENG-4');
    assert.equal(four.state.type, 'canceled');
    assert.equal(four.completedAt, null);
    const five = await provider.fetchIssueFields(SCOPE, 'ENG-5');
    assert.equal(five.state.type, 'completed');
  });

  test('the status menu lists each status with its own type', async () => {
    const states = await providerFor().states(SCOPE, 'ENG');
    assert.deepEqual(
      Object.fromEntries(states.map(s => [s.name, s.type])),
      { 'To Do': 'unstarted', 'In Progress': 'started', Done: 'completed', "Won't Do": 'canceled', Backlog: 'backlog' },
    );
  });
});

describe('LIN-4642 census: statusCategory is read in one place', () => {
  test('lib/providers/jira/index.js reads statusCategory only inside jiraStatusToType and the JQL builders', () => {
    const src = readFileSync(join(__dirname, '../../lib/providers/jira/index.js'), 'utf8');
    // Drop comments so prose about the category is not counted as a read.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
    // The enclosing definition: the nearest `function name(` or class method head (`  async name(...) {`) above.
    const DEFINITION = /function\s+([A-Za-z0-9_]+)\s*\(|^ {2}(?:async\s+)?(?!if\b|for\b|while\b|switch\b|catch\b)([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/gm;
    const readers = new Set();
    for (const m of code.matchAll(/statusCategory/g)) {
      const last = [...code.slice(0, m.index).matchAll(DEFINITION)].pop();
      readers.add(last ? (last[1] || last[2]) : '(module scope)');
    }
    // tierJql / mineTierJql (LIN-4657) write a JQL clause; they never map a status.
    assert.deepEqual([...readers].sort(), ['jiraStatusToType', 'mineTierJql', 'tierJql'],
      'a new reader of statusCategory would map Jira statuses a second way; route it through jiraStatusToType');
  });
});
