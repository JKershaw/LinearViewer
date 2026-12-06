// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4657 (piece 1 of LIN-4647, plan-ee7c52fd): the Jira provider reads the signed-in person's own open tasks in full,
 * names what each read cut (`cappedTiers`) apart from what failed (`failedTiers`), lets a caller take an in-progress
 * read cut at its cap (`allowCut`) instead of a throw, and requests `updated` so an edit shows as edited.
 *
 * Each describe block is one witness from the plan. The fake (lib/providers/jira/fake-client.js) answers only the
 * fields a search asks for, resolves `assignee = currentUser()` from its seeded `myself`, and cuts `listAllProjects`
 * at the real client's 500, so these fail the way live Jira would if the provider forgot any of it.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4657-jira-own-tasks.test.js
 */
import { test, describe } from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { JiraProvider, JiraInProgressCapExceededError, JIRA_ISSUE_FIELDS, JIRA_READ_TIERS } from '../../lib/providers/jira/index.js'
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js'
import { buildRecentActivityForest } from '../../lib/tree.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SITE = 'https://acme.atlassian.net'
const scope = { email: 'a@b.com', apiToken: 't', site: SITE }

const ME = { accountId: 'acct-me', displayName: 'Mina Okafor', emailAddress: 'mina@example.com' }
const SOMEONE_ELSE = { accountId: 'acct-other', displayName: 'Someone Else' }
const ENG = { id: '10001', key: 'ENG', name: 'Engineering' }
const OPS = { id: '10002', key: 'OPS', name: 'Operations' }

const CATEGORY = { todo: 'new', inProgress: 'indeterminate', done: 'done' }

/** A Jira REST issue as the fake stores it. `updated` is an ISO time; `assignee` a Jira user or null. */
function jiraIssue({ id, key, project, category, updated, created = '2026-01-01T00:00:00.000Z', assignee = SOMEONE_ELSE }) {
  return {
    id: String(id),
    key,
    fields: {
      summary: `Task ${key}`, description: null,
      status: { id: '1', name: category, statusCategory: { key: category } },
      issuetype: { id: '10', name: 'Task', hierarchyLevel: 0 },
      project, created, updated, duedate: null, resolutiondate: null,
      labels: [], assignee, parent: null,
    },
  }
}

/** ISO time `n` minutes after a fixed base, so ordering by `updated` is exact. */
function minutesAfterBase(n) {
  return new Date(Date.parse('2026-06-01T00:00:00.000Z') + n * 60_000).toISOString()
}

/** A capped raw array as the real client stamps it. */
function capped(items = []) {
  const out = [...items]
  out.truncated = true
  return out
}
function whole(items = []) {
  const out = [...items]
  out.truncated = false
  return out
}

/** A stub client routing each pass by its JQL; `routes` maps a pass name to an async answer. */
function routingStub(routes = {}) {
  const pass = jql => {
    if (jql.includes('assignee = currentUser()')) return 'mine'
    if (jql.includes('statusCategory = "In Progress"')) return 'in-progress'
    if (jql.includes('statusCategory = "To Do"')) return 'to-do'
    if (jql.includes('statusCategory = "Done"')) return 'done'
    if (jql.includes('issuetype = Epic')) return 'epics'
    throw new Error(`unrouted JQL: ${jql}`)
  }
  return {
    listAllProjects: async () => whole([ENG]),
    listFields: async () => [],
    searchAllIssues: async jql => (routes[pass(jql)] ? routes[pass(jql)]() : whole()),
  }
}

describe('LIN-4657 witness: the person\'s own open tasks are read however old', () => {
  // 300 To Do tasks across two projects (250 ENG, 50 OPS), everyone else's, newer than the person's own: the to-do pass
  // keeps the newest 200, site-wide or within ENG alone, so before the `mine` pass the person's task fell outside the read.
  function seed() {
    const issues = []
    for (let i = 1; i <= 300; i++) {
      const project = i <= 250 ? ENG : OPS
      issues.push(jiraIssue({ id: 20000 + i, key: `${project.key}-${i}`, project, category: CATEGORY.todo, updated: minutesAfterBase(i) }))
    }
    // The person's own: the oldest by `updated` of all 300+ tasks.
    issues.push(jiraIssue({ id: 29001, key: 'ENG-901', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(-1000), assignee: ME }))
    // And one of theirs in the other project, for the team-scoped read.
    issues.push(jiraIssue({ id: 29002, key: 'OPS-902', project: OPS, category: CATEGORY.todo, updated: minutesAfterBase(-999), assignee: ME }))
    return { projects: [ENG, OPS], issues, myself: ME }
  }

  test('fetchProjects includes the person\'s oldest open task when 300 To Do tasks sit above it', async () => {
    const client = createFakeJiraClient(seed())
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    const result = await provider.fetchProjects(scope)
    const mine = result.issues.find(i => i.identifier === 'ENG-901')
    assert.ok(mine, `the person's oldest To Do task is in the read (got ${result.issues.length} issues)`)
    assert.equal(mine.assignee.name, ME.displayName)
    assert.ok(result.issues.find(i => i.identifier === 'OPS-902'), 'their task in the other project is read too')
    // The site-wide to-do pass is still cut, and says so by name.
    assert.ok(result.cappedTiers.includes('to-do'), `cappedTiers: ${result.cappedTiers}`)
    assert.equal(result.cappedTiers.includes('mine'), false, 'the person\'s own pass was read in full')
    assert.deepEqual(result.failedTiers, [])
    assert.equal(new Set(result.issues.map(i => i.id)).size, result.issues.length, 'merged by id: no task twice')
  })

  test('a team-scoped read returns only that project\'s tasks, the person\'s included', async () => {
    const client = createFakeJiraClient(seed())
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    const result = await provider.fetchProjects(scope, 'ENG')
    assert.ok(result.issues.length > 0)
    assert.ok(result.issues.every(i => i.team.id === 'ENG'), 'every task is ENG\'s')
    assert.ok(result.issues.find(i => i.identifier === 'ENG-901'), 'the person\'s ENG task is there')
    assert.equal(result.issues.find(i => i.identifier === 'OPS-902'), undefined, 'their OPS task is not')
  })

  test('the mine pass reads open tasks only, and only the signed-in person\'s', async () => {
    const seen = []
    const stub = routingStub()
    const inner = stub.searchAllIssues
    stub.searchAllIssues = async (jql, opts) => { seen.push({ jql, opts }); return inner(jql, opts) }
    const provider = new JiraProvider({ clientFactory: () => stub, site: SITE })
    await provider.fetchProjects(scope)
    const mine = seen.find(s => s.jql.includes('assignee = currentUser()'))
    assert.ok(mine, 'a mine pass ran')
    assert.equal(mine.jql, 'project in ("ENG") AND assignee = currentUser() AND statusCategory != "Done" ORDER BY updated DESC, key ASC')
    assert.equal(mine.opts.cap, 500, 'its own cap (the client\'s DEFAULT_SEARCH_CAP)')
    assert.deepEqual(mine.opts.fields, JIRA_ISSUE_FIELDS, 'the same fields as every pass')
  })
})

describe('LIN-4657 witness: ?assignee=me works on Jira', () => {
  test('viewer(scope) returns the signed-in person and supports(\'viewer\') is true', async () => {
    const client = createFakeJiraClient({ projects: [ENG], issues: [], myself: ME })
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    assert.equal(provider.supports('viewer'), true)
    assert.deepEqual(await provider.viewer(scope), { id: ME.accountId, name: ME.displayName, email: ME.emailAddress })
  })

  // server.js is not import-safe in a unit test; resolveAssigneeSelection is sliced and run for real, as
  // tests/unit/lin-2526-resolve-assignee-selection.test.js does, here against the real Jira provider over the fake.
  function sliceResolveAssigneeSelection() {
    const src = readFileSync(join(__dirname, '../../server.js'), 'utf8')
    const start = src.indexOf('async function resolveAssigneeSelection(req, provider, scope, rawAssignee = req.query.assignee) {')
    assert.notEqual(start, -1, 'resolveAssigneeSelection is in server.js')
    const end = src.indexOf('\n/**\n * Workspace project view', start)
    assert.notEqual(end, -1, 'the docstring bounding resolveAssigneeSelection is where it was')
    return src.slice(start, end)
  }

  test('resolveAssigneeSelection resolves `me` to the name the person\'s Jira tasks carry', async () => {
    const issues = [
      jiraIssue({ id: 1, key: 'ENG-1', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(1), assignee: ME }),
      jiraIssue({ id: 2, key: 'ENG-2', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(2) }),
    ]
    const client = createFakeJiraClient({ projects: [ENG], issues, myself: ME })
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    // LIN-4644: on Jira, `me` is the name stored from `/myself` at sign-in (LIN-4493), never viewer(), whose call scope is
    // the workspace credential's holder (tests/unit/lin-4644-me-for-jira.test.js). The stub is that stored name.
    const context = vm.createContext({ console: { error() {} }, storedPersonNameOf: async () => ME.displayName })
    const resolveAssigneeSelection = vm.runInContext(`${sliceResolveAssigneeSelection()}\nresolveAssigneeSelection`, context)

    const req = { query: { assignee: 'me' }, session: { accountId: 'acc-mina' }, workspace: { urlKey: 'acme' } }
    const state = await resolveAssigneeSelection(req, provider, scope)
    assert.deepEqual({ ...state }, { selectedAssignee: 'me', resolvedAssigneeName: ME.displayName })

    // The page's in-memory cut (fetchAndPrepareProjects) keeps tasks whose assignee.name is the resolved name.
    const { issues: read } = await provider.fetchProjects(scope)
    assert.deepEqual(read.filter(i => i.assignee?.name === state.resolvedAssigneeName).map(i => i.identifier), ['ENG-1'])
  })
})

describe('LIN-4657 witness: an in-progress read past its cap, with and without allowCut', () => {
  // 2,001 in-progress tasks, one past IN_PROGRESS_SAFETY_CAP (2000). The oldest by `updated` carries the lowest key, so
  // the old `key ASC` order would have kept it and cut the newest.
  function seed() {
    const issues = []
    for (let i = 1; i <= 2001; i++) {
      issues.push(jiraIssue({ id: 30000 + i, key: `ENG-${String(i).padStart(5, '0')}`, project: ENG, category: CATEGORY.inProgress, updated: minutesAfterBase(i) }))
    }
    return { projects: [ENG], issues, myself: ME }
  }

  test('allowCut: true returns the newest tasks, names in-progress in cappedTiers, and does not throw', async () => {
    const client = createFakeJiraClient(seed())
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    const result = await provider.fetchProjects(scope, null, { allowCut: true })
    assert.ok(result.cappedTiers.includes('in-progress'), `cappedTiers: ${result.cappedTiers}`)
    assert.equal(result.truncated, true)
    assert.deepEqual(result.failedTiers, [])
    assert.equal(result.issues.length, 2000)
    assert.equal(result.issues.find(i => i.identifier === 'ENG-00001'), undefined, 'the least recently updated task is the one cut')
    assert.ok(result.issues.find(i => i.identifier === 'ENG-02001'), 'the most recently updated task is kept')
  })

  test('[guard] without allowCut it still throws JiraInProgressCapExceededError', async () => {
    const client = createFakeJiraClient(seed())
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    await assert.rejects(() => provider.fetchProjects(scope), JiraInProgressCapExceededError)
    await assert.rejects(() => provider.fetchProjects(scope, null, { allowCut: false }), JiraInProgressCapExceededError)
  })
})

describe('LIN-4657 witness: capped is not failed', () => {
  const provider = stub => new JiraProvider({ clientFactory: () => stub, site: SITE })

  test('a to-do pass that throws is in failedTiers and not in cappedTiers', async () => {
    const result = await provider(routingStub({ 'to-do': async () => { throw new Error('to-do boom') } })).fetchProjects(scope)
    assert.deepEqual(result.failedTiers, ['to-do'])
    assert.deepEqual(result.cappedTiers, [])
    assert.equal(result.truncated, true)
  })

  test('a to-do pass that hits its cap is in cappedTiers and not in failedTiers', async () => {
    const result = await provider(routingStub({ 'to-do': async () => capped() })).fetchProjects(scope)
    assert.deepEqual(result.cappedTiers, ['to-do'])
    assert.deepEqual(result.failedTiers, [])
    assert.equal(result.truncated, true)
  })

  test('a mine pass that throws is in failedTiers, and the read still returns', async () => {
    const todo = whole([jiraIssue({ id: 1, key: 'ENG-1', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(1) })])
    const result = await provider(routingStub({
      'to-do': async () => todo,
      mine: async () => { throw new Error('mine boom') },
    })).fetchProjects(scope)
    assert.deepEqual(result.failedTiers, ['mine'])
    assert.deepEqual(result.cappedTiers, [])
    assert.deepEqual(result.issues.map(i => i.identifier), ['ENG-1'], 'the other passes still render')
  })

  test('a mine pass that hits its own cap is named mine in cappedTiers', async () => {
    const result = await provider(routingStub({ mine: async () => capped() })).fetchProjects(scope)
    assert.deepEqual(result.cappedTiers, ['mine'])
  })

  test('every name a read reports is one of the fixed words', async () => {
    assert.deepEqual([...JIRA_READ_TIERS], ['in-progress', 'to-do', 'done', 'epics', 'mine', 'projects'])
    // The list is derived from the same table the passes are named from, so what a read reports is always inside it.
    const result = await provider(routingStub({ mine: async () => capped() })).fetchProjects(scope)
    for (const name of [...result.cappedTiers, ...result.failedTiers]) {
      assert.ok(JIRA_READ_TIERS.includes(name), `${name} is not in JIRA_READ_TIERS`)
    }
  })
})

describe('LIN-4657 witness: projects past 500', () => {
  test('listAllProjects hitting its cap puts projects in cappedTiers', async () => {
    const projects = Array.from({ length: 501 }, (_, i) => ({ id: String(50000 + i), key: `P${i}`, name: `Project ${i}` }))
    const client = createFakeJiraClient({ projects, issues: [], myself: ME })
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    const result = await provider.fetchProjects(scope)
    assert.deepEqual(result.cappedTiers, ['projects'])
    assert.deepEqual(result.failedTiers, [])
    // `truncated` keeps the meaning every current consumer reads: issue passes capped or failed.
    assert.equal(result.truncated, false)
  })

  test('500 projects is whole', async () => {
    const projects = Array.from({ length: 500 }, (_, i) => ({ id: String(50000 + i), key: `P${i}`, name: `Project ${i}` }))
    const client = createFakeJiraClient({ projects, issues: [], myself: ME })
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    assert.deepEqual((await provider.fetchProjects(scope)).cappedTiers, [])
  })
})

describe('LIN-4657 witness: an edit shows as edited', () => {
  test('a Jira issue updated yesterday and created last week carries updatedAt and is an edited recent row', async () => {
    const day = 24 * 60 * 60 * 1000
    const updated = new Date(Date.now() - day).toISOString()
    const created = new Date(Date.now() - 7 * day - 60_000).toISOString()
    const client = createFakeJiraClient({
      projects: [ENG],
      issues: [jiraIssue({ id: 1, key: 'ENG-1', project: ENG, category: CATEGORY.todo, updated, created })],
      myself: ME,
    })
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    const { issues, projects } = await provider.fetchProjects(scope)
    assert.equal(issues[0].updatedAt, updated, 'updatedAt comes from fields.updated, which the search must request')
    const [tree] = buildRecentActivityForest(issues, projects, 7)
    assert.ok(tree, 'a recent row exists')
    const row = tree.roots.find(r => r.issue.identifier === 'ENG-1')
    assert.equal(row?.activityKind, 'edited')
    assert.equal(row.activityAt, updated)
  })

  test('a single-issue read carries updatedAt too', async () => {
    const client = createFakeJiraClient({
      projects: [ENG],
      issues: [jiraIssue({ id: 1, key: 'ENG-1', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(5) })],
    })
    const provider = new JiraProvider({ clientFactory: () => client, site: SITE })
    const issue = await provider.fetchIssueFields(scope, 'ENG-1')
    assert.equal(issue.updatedAt, minutesAfterBase(5))
  })
})

describe('LIN-4657: the fake answers the mine pass as Jira does', () => {
  test('assignee = currentUser() matches the seeded person; statusCategory != "Done" drops done tasks', async () => {
    const client = createFakeJiraClient({
      projects: [ENG],
      myself: ME,
      issues: [
        jiraIssue({ id: 1, key: 'ENG-1', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(1), assignee: ME }),
        jiraIssue({ id: 2, key: 'ENG-2', project: ENG, category: CATEGORY.done, updated: minutesAfterBase(2), assignee: ME }),
        jiraIssue({ id: 3, key: 'ENG-3', project: ENG, category: CATEGORY.inProgress, updated: minutesAfterBase(3), assignee: ME }),
        jiraIssue({ id: 4, key: 'ENG-4', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(4) }),
        jiraIssue({ id: 5, key: 'ENG-5', project: ENG, category: CATEGORY.todo, updated: minutesAfterBase(5), assignee: null }),
      ],
    })
    const out = await client.searchAllIssues('project in ("ENG") AND assignee = currentUser() AND statusCategory != "Done" ORDER BY updated DESC, key ASC')
    assert.deepEqual(out.map(i => i.key), ['ENG-3', 'ENG-1'])
    assert.equal((await client.getMyself()).accountId, ME.accountId)
  })

  test('with no seeded person the fake keeps its long-standing Tester', async () => {
    assert.deepEqual(await createFakeJiraClient().getMyself(), { accountId: 'fake-account', emailAddress: 'tester@example.com', displayName: 'Tester' })
  })
})
