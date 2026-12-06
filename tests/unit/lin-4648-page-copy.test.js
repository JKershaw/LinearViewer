// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4648: pages on Jira load from a held copy of the tracker read, keyed by entry key (urlKey, accountId, resolved
 * teamId), refreshed in the background and after any change made through Harbour.
 *
 * Pure: an injected clock, the real JiraProvider over the in-memory fake client (lib/providers/jira/fake-client.js), and a
 * raw read built the way server.js `fetchRawProjects` builds it for a single Jira binding. Every Jira request is counted
 * at the fake client, so "no Jira request" is measured, not assumed. The fake cannot show latency (providers Lesson,
 * LIN-4450): the before-and-after time on a real Jira is the person's check.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4648-page-copy.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTaskFactsHolder, createTaskFactsRefresh, createPageCopyReader, createWorkspaceChangeHandler,
  pageCopyRefusalOf, gateRefusalOf, SERVE_MAX_AGE_MS, REFRESH_AFTER_MS, ATTEMPT_FLOOR_MS, PAGE_COPIES_PER_WORKSPACE,
} from '../../lib/task-facts-holder.js';
import { JiraProvider } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { matchTeamId } from '../../lib/workspace.js';
import { isHiddenState } from '../../lib/providers/state-map.js';
import { defaultJiraSeed, JIRA_SITE } from '../fixtures/jira-harness.js';
import { buildKeyStateInstances, buildRegistry } from '../fixtures/key-state-instances.js';

const MIN = 60 * 1000;
const URL_KEY = 'jira-acme';

function clock(start = 1_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

/** The default seed plus a second project (OPS) with one in-progress task, so a team read differs from the unscoped one. */
function twoProjectSeed() {
  const eng1 = defaultJiraSeed.issues.find((i) => i.key === 'ENG-1');
  const ops = { id: '10002', key: 'OPS', name: 'Operations' };
  return {
    ...defaultJiraSeed,
    projects: [...defaultJiraSeed.projects, ops],
    projectStatuses: { ...defaultJiraSeed.projectStatuses, OPS: defaultJiraSeed.projectStatuses.ENG },
    issues: [
      ...defaultJiraSeed.issues,
      {
        ...eng1, id: '30001', key: 'OPS-1',
        fields: { ...eng1.fields, summary: 'Ops task running', project: ops, parent: null, status: { id: '102', name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
      },
    ],
  };
}

/**
 * A Jira world: the real provider over a fake client whose every method call is counted, and the raw read and the
 * prepared fetch built over it the way server.js builds them for one Jira binding. `reads` records each raw read's
 * account and team, the way the request path would pass them.
 */
function jiraWorld({ seed = twoProjectSeed(), now } = {}) {
  const fake = createFakeJiraClient(seed);
  let requests = 0;
  const counted = new Proxy(fake, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      return (...args) => { requests += 1; return value.apply(target, args); };
    },
  });
  const provider = new JiraProvider({ client: counted, clientFactory: () => counted, site: JIRA_SITE });
  const scope = { email: 'a@b.com', apiToken: 't', site: JIRA_SITE };
  const reads = [];
  /** server.js fetchRawProjects, for a workspace with one Jira binding. */
  async function fetchRawProjects(workspace, teamId = null, _mock = null, { accountId = null } = {}) {
    reads.push({ accountId, teamId });
    const teams = await provider.fetchTeams(scope);
    const selectedTeamId = matchTeamId(teams, teamId);
    const read = await provider.fetchProjects(scope, selectedTeamId);
    return {
      teams, organizationName: read.organizationName, projects: read.projects, issues: read.issues, selectedTeamId,
      showSource: false, truncated: !!read.truncated, failedTiers: read.failedTiers ?? null, degradedSources: [],
      stateMock: false, pageCopy: provider.pageCopy === true,
    };
  }
  /** server.js fetchAndPrepareProjects, reduced to what the holder and the trigger read. */
  async function fetchAndPrepareProjects(workspace, teamId, mock, urlKey, opts) {
    const raw = await fetchRawProjects(workspace, teamId, mock, opts);
    const prepared = { stateIssues: raw.issues.filter((i) => !isHiddenState(i)), truncated: raw.truncated, degradedSources: [], selectedTeamId: raw.selectedTeamId, stateMock: false };
    Object.defineProperty(prepared, 'raw', { value: raw, enumerable: false });
    return prepared;
  }
  const holder = createTaskFactsHolder({ now });
  const refresh = createTaskFactsRefresh({ holder, fetchAndPrepareProjects, now, onError: () => {} });
  const readPageCopy = createPageCopyReader({ holder, refresh, fetchRawProjects, onError: () => {} });
  return {
    fake, provider, scope, holder, refresh, readPageCopy, fetchRawProjects, reads,
    requests: () => requests,
    workspace: { urlKey: URL_KEY, id: 'ws-jira' },
  };
}

const identifiers = (raw) => raw.issues.map((i) => i.identifier).sort();
/** A raw read as `fetchRawProjects` returns it; whole and Jira-declared by default. */
const rawRead = (over = {}) => ({ issues: [], teams: [], projects: [], selectedTeamId: null, truncated: false, failedTiers: [], degradedSources: [], stateMock: false, pageCopy: true, ...over });

describe('the page gate holds a capped read, never a failed or unexplained one (decision 3)', () => {
  test('caps alone are held; a failed tier, a degraded source, a mock set, an unexplained cut or an undeclared provider are not', () => {
    assert.equal(pageCopyRefusalOf(rawRead()), null);
    assert.equal(pageCopyRefusalOf(rawRead({ truncated: true, failedTiers: [] })), null, 'Jira caps: held, with truncated kept for the notice');
    assert.equal(pageCopyRefusalOf(rawRead({ truncated: true, failedTiers: ['to-do'] })), 'failed-tier');
    assert.equal(pageCopyRefusalOf(rawRead({ truncated: true, failedTiers: null })), 'truncated', 'a provider that gives no reason');
    assert.equal(pageCopyRefusalOf(rawRead({ degradedSources: [{ provider: 'github', scope: 'x' }] })), 'degraded');
    assert.equal(pageCopyRefusalOf(rawRead({ stateMock: true })), 'mock');
    assert.equal(pageCopyRefusalOf(rawRead({ pageCopy: false })), 'provider');
    assert.equal(pageCopyRefusalOf(null), 'no-set');
  });

  test('a read without an account is never held: a copy is one person\'s read', () => {
    const holder = createTaskFactsHolder();
    assert.deepEqual(holder.writePage({ urlKey: URL_KEY, accountId: null, teamId: null }, rawRead(), { generation: 0 }), { written: false, refusal: 'no-account' });
    assert.equal(holder.countFor(URL_KEY), 0);
  });

  test('a capped Jira read is held and served with truncated; a read with a failed tier is served live, every time, with truncated', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    // The to-do pass throws: the provider renders partial and names the failed tier.
    const original = world.fake.searchAllIssues;
    world.fake.searchAllIssues = async (jql, opts) => {
      if (jql.includes('statusCategory = "To Do"')) throw new Error('to-do tier boom');
      return original.call(world.fake, jql, opts);
    };
    const first = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.equal(first.source, 'live');
    assert.equal(first.raw.truncated, true, 'the page keeps its notice');
    assert.deepEqual(first.raw.failedTiers, ['to-do']);
    const before = world.requests();
    const second = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.equal(second.source, 'live', 'a failed read is never held, so the next page reads again');
    assert.ok(world.requests() > before);

    // Caps alone: the to-do pass is capped, not failed. Held, and served with its flag.
    world.fake.searchAllIssues = async (jql, opts) => {
      const result = await original.call(world.fake, jql, opts);
      if (jql.includes('statusCategory = "To Do"')) result.truncated = true;
      return result;
    };
    const capped = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-b' });
    assert.equal(capped.source, 'live');
    const held = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-b' });
    assert.equal(held.source, 'copy');
    assert.equal(held.raw.truncated, true, 'the held copy carries truncated, so the page shows its notice');
    assert.deepEqual(held.raw.failedTiers, []);
  });
});

describe('a second page load within the window makes no Jira request (decision 2)', () => {
  test('first load reads Jira as today; the second is served from the copy with zero requests', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    const first = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.equal(first.source, 'live');
    const firstRequests = world.requests();
    assert.ok(firstRequests > 0, 'the first load reads Jira');

    c.advance(REFRESH_AFTER_MS - 1);
    const second = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.equal(second.source, 'copy');
    assert.equal(world.requests(), firstRequests, 'no Jira request on the second load');
    assert.deepEqual(identifiers(second.raw), identifiers(first.raw));
  });

  test('past the refresh age the copy is served and refreshed in the background, under the same key; past the window it is a live read', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    const settled = world.requests();

    c.advance(REFRESH_AFTER_MS);
    const served = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.equal(served.source, 'copy', 'the page did not wait for the refresh');
    const pending = world.refresh.pageInFlightFor({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null });
    assert.ok(pending, 'the refresh for this key is running');
    assert.deepEqual(await pending, { written: true, refusal: null });
    assert.deepEqual(world.reads.at(-1), { accountId: 'acct-a', teamId: null }, 'refreshed with the key\'s own account, unscoped');
    assert.ok(world.requests() > settled);

    // The refresh wrote a new copy: it is young again, so the next page makes no request.
    const afterRefresh = world.requests();
    assert.equal((await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' })).source, 'copy');
    assert.equal(world.requests(), afterRefresh);

    c.advance(SERVE_MAX_AGE_MS);
    assert.equal((await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' })).source, 'live', 'a copy past the window is never served');
  });

  test('a refused refresh never fails a page: past the window with the attempt floor set, the page reads live', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    c.advance(SERVE_MAX_AGE_MS - 1);
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' }); // kicks the background refresh
    await world.refresh.pageInFlightFor({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null });
    world.holder.markChanged(URL_KEY); // the copy is dirty, and the floor is still set
    assert.equal(world.refresh.page({ urlKey: URL_KEY, workspace: world.workspace, accountId: 'acct-a' }).reason, 'attempt-floor');
    const page = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.equal(page.source, 'live', 'the page made its own read rather than failing or serving the dirty copy');
    assert.ok(ATTEMPT_FLOOR_MS > 0);
  });

  test('a live read that fails throws to the page as it always has, and holds nothing', async () => {
    const world = jiraWorld();
    world.fake.listAllProjects = async () => { throw Object.assign(new Error('401'), { status: 401 }); };
    await assert.rejects(world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' }), /401/);
    assert.equal(world.holder.countFor(URL_KEY), 0);
  });
});

describe('copies are keyed by account: one member never waits on, nor is served, another\'s read (decisions 2, 5)', () => {
  test('with A\'s refresh held open, B\'s cold page makes its own read under B\'s credential and does not wait', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    c.advance(REFRESH_AFTER_MS);

    // Hold A's background refresh open at the fake.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const original = world.fake.listAllProjects;
    world.fake.listAllProjects = async (...args) => { await gate; return original.apply(world.fake, args); };
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.ok(world.refresh.pageInFlightFor({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }), 'A\'s refresh is in flight');
    world.fake.listAllProjects = original;

    const readsBefore = world.reads.length;
    // A deadline, so a page that waits on A's held-open read fails here instead of hanging the run.
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('B waited on A\'s refresh')), 2000); });
    const b = await Promise.race([world.readPageCopy({ workspace: world.workspace, accountId: 'acct-b' }), deadline]).finally(() => clearTimeout(timer));
    assert.equal(b.source, 'live', 'B resolved without A\'s refresh landing');
    assert.deepEqual(world.reads.slice(readsBefore), [{ accountId: 'acct-b', teamId: null }], 'B\'s read is made under B\'s account');
    // A's slot and floor are A's: B's own refresh can start while A's is still in flight.
    c.advance(REFRESH_AFTER_MS);
    assert.equal(world.refresh.page({ urlKey: URL_KEY, workspace: world.workspace, accountId: 'acct-b' }).started, true);
    release();
    await world.refresh.inFlightFor(URL_KEY);
  });

  test('a copy written under one account is never served to another', async () => {
    const holder = createTaskFactsHolder();
    holder.writePage({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }, rawRead({ issues: [{ identifier: 'SECRET-1' }] }), { generation: 0 });
    assert.equal(holder.readPage({ urlKey: URL_KEY, accountId: 'acct-b', teamId: null }), null);
    assert.equal(holder.readPage({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }).raw.issues[0].identifier, 'SECRET-1');
  });
});

describe('team views are held per team, with the team\'s scope (decision 4)', () => {
  test('the second load of a team is served from its copy, and equals today\'s team-scoped read', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    const first = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a', teamId: 'OPS' });
    assert.equal(first.source, 'live');
    assert.equal(first.raw.selectedTeamId, 'OPS');
    const today = await world.provider.fetchProjects(world.scope, 'OPS');
    assert.deepEqual(identifiers(first.raw), today.issues.map((i) => i.identifier).sort(), 'the same read as today\'s team-scoped read');
    assert.deepEqual(identifiers(first.raw), ['OPS-1']);

    const requests = world.requests();
    const second = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a', teamId: 'OPS' });
    assert.equal(second.source, 'copy');
    assert.equal(world.requests(), requests);
    // The unscoped view is a different key: it is not served from the team copy.
    assert.equal((await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' })).source, 'live');
  });

  test('a team copy past the refresh age is served without a request and refreshed in the background with the team\'s scope', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a', teamId: 'OPS' });
    c.advance(REFRESH_AFTER_MS);
    const readsBefore = world.reads.length;
    const served = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a', teamId: 'OPS' });
    assert.equal(served.source, 'copy', 'the page was served from the old copy');
    await world.refresh.pageInFlightFor({ urlKey: URL_KEY, accountId: 'acct-a', teamId: 'OPS' });
    // One read in all, the background refresh's: the page itself made none.
    assert.deepEqual(world.reads.slice(readsBefore), [{ accountId: 'acct-a', teamId: 'OPS' }], 'the refresh read the team, under the key\'s account');
    assert.equal(world.holder.pageStateOf({ urlKey: URL_KEY, accountId: 'acct-a', teamId: 'OPS' }).ageMs, 0, 'the team copy was renewed');
  });

  test('a bogus team is a live read every time and creates no entry under it', async () => {
    const world = jiraWorld();
    const first = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a', teamId: 'NOPE' });
    assert.equal(first.source, 'live');
    assert.equal(first.raw.selectedTeamId, null, 'it resolved to unscoped, as today');
    assert.equal(world.holder.pageStateOf({ urlKey: URL_KEY, accountId: 'acct-a', teamId: 'NOPE' }), null);
    assert.equal((await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a', teamId: 'NOPE' })).source, 'live');
  });

  test('the copies a workspace holds are bounded; the least recently read goes first', () => {
    const c = clock();
    const holder = createTaskFactsHolder({ now: c.now });
    const key = (n) => ({ urlKey: URL_KEY, accountId: `acct-${n}`, teamId: null });
    for (let n = 0; n < PAGE_COPIES_PER_WORKSPACE; n++) {
      holder.writePage(key(n), rawRead(), { generation: 0 });
      c.advance(1);
    }
    holder.readPage(key(0)); // acct-0 is the oldest written, but read just now
    c.advance(1);
    for (let n = PAGE_COPIES_PER_WORKSPACE; n < PAGE_COPIES_PER_WORKSPACE + 5; n++) {
      holder.writePage(key(n), rawRead(), { generation: 0 });
      c.advance(1);
    }
    assert.equal(holder.countFor(URL_KEY), PAGE_COPIES_PER_WORKSPACE, 'never more than the bound');
    assert.ok(holder.readPage(key(0)), 'the copy read most recently stays');
    assert.equal(holder.readPage(key(1)), null, 'the least recently read went first');
    assert.ok(holder.readPage(key(PAGE_COPIES_PER_WORKSPACE + 4)));
  });
});

describe('a change made through Harbour is on the next page (decision 7)', () => {
  test('every copy of the workspace is dirty; one refresh starts, for the writer\'s own unscoped key', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    for (const [accountId, teamId] of [['acct-a', null], ['acct-a', 'OPS'], ['acct-b', null]]) {
      await world.readPageCopy({ workspace: world.workspace, accountId, teamId });
    }
    const onChange = createWorkspaceChangeHandler({ holder: world.holder, refresh: world.refresh, servesPageCopy: () => true });
    const readsBefore = world.reads.length;
    onChange({ urlKey: URL_KEY, accountId: 'acct-a', workspace: world.workspace });
    for (const [accountId, teamId] of [['acct-a', 'OPS'], ['acct-b', null]]) {
      assert.equal(world.holder.pageStateOf({ urlKey: URL_KEY, accountId, teamId }).dirty, true, `${accountId}/${teamId} is dirty`);
    }
    await world.refresh.inFlightFor(URL_KEY);
    assert.deepEqual(world.reads.slice(readsBefore), [{ accountId: 'acct-a', teamId: null }], 'only the writer\'s own unscoped copy refreshed');
    assert.equal(world.holder.pageStateOf({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }).dirty, false, 'and it is clean again');
    // Every other copy reads live on its next page, under its own credential.
    assert.equal((await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-b' })).source, 'live');
    assert.equal((await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a', teamId: 'OPS' })).source, 'live');
  });

  test('without the writer\'s workspace (an agent API write) or on a workspace that serves no copy, the change only dirties', async () => {
    const world = jiraWorld();
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    const agentWrite = createWorkspaceChangeHandler({ holder: world.holder, refresh: world.refresh, servesPageCopy: () => true });
    const readsBefore = world.reads.length;
    agentWrite({ urlKey: URL_KEY, accountId: 'acct-a' });
    assert.equal(world.refresh.inFlightFor(URL_KEY), null);
    assert.equal(world.holder.pageStateOf({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }).dirty, true);
    createWorkspaceChangeHandler({ holder: world.holder, refresh: world.refresh, servesPageCopy: () => false })({ urlKey: URL_KEY, accountId: 'acct-a', workspace: world.workspace });
    assert.equal(world.refresh.inFlightFor(URL_KEY), null);
    assert.equal(world.reads.length, readsBefore);
  });

  test('the dirty race: a refresh in flight when the change lands cannot clear it; the next page is live and shows the change', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    c.advance(REFRESH_AFTER_MS);

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const original = world.fake.listAllProjects;
    world.fake.listAllProjects = async (...args) => { const r = await original.apply(world.fake, args); await gate; return r; };
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' }); // kicks the background refresh, held open
    const pending = world.refresh.pageInFlightFor({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null });
    assert.ok(pending);
    world.fake.listAllProjects = original;

    // The change lands while that refresh is in flight (through the fake, the way a provider write lands in Jira).
    await world.provider.updateIssue(world.scope, 'ENG-1', { title: 'Renamed through Harbour' });
    world.holder.markChanged(URL_KEY);
    assert.equal(world.refresh.pageInFlightFor({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }), null, 'a page never waits on a pre-change refresh');

    release();
    assert.deepEqual(await pending, { written: false, refusal: 'superseded' }, 'the pre-change read did not land as clean');
    assert.equal(world.holder.pageStateOf({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }).dirty, true);

    const next = await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    assert.equal(next.source, 'live');
    assert.ok(next.raw.issues.some((i) => i.title === 'Renamed through Harbour'), 'the next page shows the change');
    assert.equal(world.holder.pageStateOf({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }).dirty, false, 'a read started after the change cleared it');
  });
});

describe('task-facts readers keep refusing a capped set (decision 6)', () => {
  test('a capped read held as a page copy never reaches the task-facts entry: /state reads cold, as today on Jira', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    const original = world.fake.searchAllIssues;
    world.fake.searchAllIssues = async (jql, opts) => {
      const result = await original.call(world.fake, jql, opts);
      if (jql.includes('statusCategory = "To Do"')) result.truncated = true;
      return result;
    };
    const started = world.refresh({ urlKey: URL_KEY, workspace: world.workspace, accountId: 'acct-a' });
    assert.deepEqual(await started.promise, { written: false, refusal: 'truncated' }, 'the task-facts gate is unchanged');
    assert.deepEqual(world.holder.read(URL_KEY, { identifier: 'ENG-1' }), { complete: false, reason: 'cold' });
    assert.equal(world.holder.readPage({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }).raw.truncated, true, 'the same read is the account\'s page copy');
  });

  test('the task page\'s invalidate drops the task-facts entry only, never a page copy', async () => {
    const world = jiraWorld();
    const started = world.refresh({ urlKey: URL_KEY, workspace: world.workspace, accountId: 'acct-a' });
    assert.equal((await started.promise).written, true);
    assert.equal(world.holder.invalidate(URL_KEY), true);
    assert.equal(world.holder.read(URL_KEY).reason, 'cold');
    assert.ok(world.holder.readPage({ urlKey: URL_KEY, accountId: 'acct-a', teamId: null }), 'the page copy stays');
  });

  test('a page served from a copy is not written to task facts again (it would date an older read now)', () => {
    assert.equal(gateRefusalOf({ stateIssues: [], truncated: false, degradedSources: [], selectedTeamId: null, stateMock: false, fromCopy: true }), 'copy');
  });
});

describe('the per-key reset clears page copies, their refreshes and their floors (decision 8)', () => {
  test('after a reset the workspace holds nothing, no refresh is running, and every floor is gone', async () => {
    const c = clock();
    const world = jiraWorld({ now: c.now });
    const instances = buildKeyStateInstances({ now: c.now });
    instances.taskFacts = { holder: world.holder, refresh: world.refresh };
    const registry = buildRegistry(instances);

    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' });
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-b', teamId: 'OPS' });
    c.advance(REFRESH_AFTER_MS);
    await world.readPageCopy({ workspace: world.workspace, accountId: 'acct-a' }); // a refresh in flight, and a floor set
    assert.equal(registry.probeAll({ urlKey: URL_KEY })['task-facts'], 2);

    await registry.resetKey({ urlKey: URL_KEY }); // no workspace in ctx: nothing is refilled
    assert.equal(registry.probeAll({ urlKey: URL_KEY })['task-facts'], 0);
    assert.equal(world.refresh.inFlightFor(URL_KEY), null);
    assert.equal(world.refresh.page({ urlKey: URL_KEY, workspace: world.workspace, accountId: 'acct-a' }).started, true, 'the floor was forgotten');
    await world.refresh.inFlightFor(URL_KEY);
  });
});
