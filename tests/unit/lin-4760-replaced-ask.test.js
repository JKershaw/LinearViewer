// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4760: a person replaces a task's ask, and every reader sees the replacement.
 *
 * A task's `asked` was fixed once written, so a ticket whose description was rewritten after filing (LIN-1687: a feedback
 * ticket asking to rename the repo, rewritten into a plan that says the opposite) kept handing its first words to every
 * run on it and on every task under it. Now a person may revise `asked`; a stage, Harbour or an unnamed writer still
 * cannot (lib/records/check.js askedWriterProblems). The filed words stay as the task's earlier version.
 *
 * Witnesses (the plan's list, plan-4a169144):
 *   - the guard: what the loosened check must still stop (a stage, harbour, unnamed, a blank or removed ask);
 *   - Done-when 1 and 3: a parent's ask replaced by a person; the parent's and a child's brief (what a run is given,
 *     composeTaskBrief) carry the new words, not the marker, and say it was replaced; read as of before, the marker;
 *   - every reader: askedForTickets, askedForTicket, askedForStack and the recommendation input return the new words;
 *   - the routes: the proxy revise with a person's credential replaces it, a run's credential is refused; the task
 *     page's "Replace the request" form replaces it, and the page then shows the new words.
 */
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { createRecordsRouteHarness } from '../helpers/records-route-harness.js';
import { createFakeTracker } from '../helpers/fake-records-tracker.js';
import { checkRevise, checkEnd } from '../../lib/records/check.js';
import { index as buildIndex } from '../../lib/records/views.js';
import { buildBrief } from '../../lib/records/brief.js';
import { composeTaskBrief } from '../../lib/records/run-brief.js';
import { askedForStack } from '../../lib/task-stack.js';
import { prepareRecommendationInput } from '../../lib/recommendation-input.js';
import { createTaskRecordsRoutes, ASKED_NO_TASK, ASKED_REPLACED_REASON } from '../../routes/task-records.js';
import { renderTaskRecordsSection } from '../../lib/render-task-records.js';

const URL_KEY = 'lin-4760-workspace';
const PARENT = 'LIN-5001';
const CHILD = 'LIN-5002';
const LONE = 'LIN-5003';
// The marker: the filed words that must never reach a run once a person has replaced them.
const FILED = 'We should rename the GitHub repo from LinearViewer to Harbour.';
const NOW = 'v0.2.0 plan: LinearViewer keeps its name and goes private.';

const harness = createMangoTmpdir('lin-4760-');
let rh;
let store;
let tickets;

before(() => harness.connect());
after(() => harness.close());

beforeEach(async () => {
  tickets = new Map([
    [PARENT, { identifier: PARENT, title: 'Epic', description: FILED, state: { name: 'In Progress', type: 'started' }, parent: null }],
    [CHILD, { identifier: CHILD, title: 'Child', description: 'Make the child work.', state: { name: 'In Progress', type: 'started' }, parent: { identifier: PARENT } }],
    [LONE, { identifier: LONE, title: 'Lone', description: 'No task yet.', state: { name: 'Todo', type: 'unstarted' }, parent: null }]
  ]);
  rh = await createRecordsRouteHarness({ harness, urlKey: URL_KEY, tickets, people: [{ accountId: 'acc-john', name: 'John' }] });
  store = rh.store;
});
afterEach(async () => {
  if (rh) await rh.close();
  rh = null;
});

/** The child's task and its parent's, made as the first write on the child makes them (the parent from the tracker's words). */
async function makeTasks() {
  const child = await store.ensureTask(URL_KEY, { identifier: CHILD, asked: 'Make the child work.', parent: PARENT, closed: false, closedReason: null }, { by: 'harbour' });
  assert.ok(child.id, JSON.stringify(child));
  let parentId = await store.taskForTicket(URL_KEY, PARENT);
  if (!parentId) parentId = (await store.ensureTask(URL_KEY, { identifier: PARENT, asked: FILED, closed: false, closedReason: null }, { by: 'harbour' })).id;
  const childSnap = await store.current(URL_KEY, child.id);
  if (childSnap.in !== parentId) await store.revise(URL_KEY, child.id, { fields: {}, links: {}, in: parentId }, { by: 'harbour', reason: 'filed under its parent' });
  const parentSnap = await store.current(URL_KEY, parentId);
  if (parentSnap.fields?.asked !== FILED) throw new Error(`the parent was filed with ${JSON.stringify(parentSnap.fields)}`);
  return { parentId, childId: child.id };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the guard: only a person replaces a task\'s asked', () => {
  const prev = { kind: 'task', fields: { asked: FILED, ref: PARENT } };
  const ctx = (by) => ({ by, resolve: () => null, currentVersion: () => null, versionExists: () => false, addressees: { stages: [], people: [] } });
  const askedProblems = (input, by) => checkRevise(prev, { reason: 'the ask changed', ...input }, ctx(by)).problems.filter((p) => p.field === 'asked');

  test('a stage, harbour, an empty person and an unnamed writer are refused, each named', () => {
    for (const by of ['implementation', 'plan', 'autopilot', 'harbour', 'person:', undefined]) {
      const problems = askedProblems({ asked: NOW }, by);
      assert.equal(problems.length, 1, `${by}: ${JSON.stringify(problems)}`);
      assert.match(problems[0].message, /only a person replaces a task's asked/);
      assert.match(problems[0].message, by ? new RegExp(`'${by}'`) : /unnamed/);
    }
  });

  test('a person cannot remove it or leave it blank', () => {
    for (const asked of [null, '', '   \n ']) {
      const problems = askedProblems({ asked }, 'person:acc-john');
      assert.ok(problems.some((p) => /cannot be removed or left blank/.test(p.message)), `${JSON.stringify(asked)}: ${JSON.stringify(problems)}`);
    }
  });

  test('a person replaces it with new words, or sets one a task had none of', () => {
    assert.deepEqual(checkRevise(prev, { asked: NOW, reason: 'the ask changed' }, ctx('person:acc-john')).problems, []);
    const none = { kind: 'task', fields: { 'done-when': 'x' } };
    assert.deepEqual(checkRevise(none, { asked: NOW, reason: 'the ask was never filed' }, ctx('person:acc-john')).problems, []);
  });

  test('the dismissed end reads the writer by the same rule: a bare person: prefix is no person', () => {
    const question = { kind: 'question', fields: { asks: 'x?' } };
    const dismiss = (by) => checkEnd(question, { state: 'dismissed', reason: 'not needed' }, ctx(by)).problems.filter((p) => p.field === 'state');
    assert.deepEqual(dismiss('person:acc-john'), []);
    for (const by of ['person:', 'implementation', undefined]) assert.equal(dismiss(by).length, 1, String(by));
  });

  test('unchanged words stay a no-op for anyone, and a stage still revises the task\'s other fields', () => {
    assert.deepEqual(checkRevise(prev, { asked: FILED, reason: 'same words' }, ctx('implementation')).problems, []);
    assert.deepEqual(checkRevise(prev, { 'done-when': 'it ships', reason: 'sharper' }, ctx('implementation')).problems, []);
  });
});

describe('what a run is given: the replacement, for the task and every task under it', () => {
  test('the parent\'s and the child\'s brief quote the new words, say who replaced them, and never the filed ones', async () => {
    const { parentId, childId } = await makeTasks();
    const before = await composeTaskBrief({ store, urlKey: URL_KEY, taskId: childId, actor: 'implementation' });
    assert.ok(before.text.includes(FILED), 'before the replacement the child is given the filed words');
    await tick();
    const filedAt = new Date().toISOString();
    await tick();
    const token = await rh.mintPersonToken('acc-john');
    const r = await rh.post(`/api/proxy/records/${parentId}/revise`, token, { asked: NOW, reason: 'the description was rewritten into the v0.2.0 plan' });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    for (const taskId of [childId, parentId]) {
      const brief = await composeTaskBrief({ store, urlKey: URL_KEY, taskId, actor: 'implementation' });
      assert.ok(!brief.text.includes(FILED), `${taskId}: the filed words are gone from what a run is given`);
      assert.ok(!brief.text.includes('rename the GitHub repo'), `${taskId}: not even in part`);
      assert.ok(brief.text.includes(`asked (${parentId}, replaced by person:acc-john at `), `${taskId}: the replaced line\n${brief.text}`);
      assert.ok(brief.text.includes(`the words it replaced: get ${parentId}@1):\n${NOW}`), `${taskId}: the new words, and where the old ones live\n${brief.text}`);
    }

    // Read as of a time before the replacement: the words that stood then, and no replaced marker.
    const idx = buildIndex(await store.snapshots(URL_KEY));
    const then = buildBrief({ actor: 'implementation', taskId: childId, asOf: filedAt, idx });
    assert.ok(then.text.includes(`asked (${parentId}):\n${FILED}`), then.text);
    assert.ok(!then.text.includes('replaced by'), then.text);
    assert.equal(then.parts.task.asked.find((a) => a.task === parentId).replaced, undefined);
    const nowBrief = buildBrief({ actor: 'implementation', taskId: childId, idx });
    assert.deepEqual(nowBrief.parts.task.asked.find((a) => a.task === parentId).replaced?.earlier, `${parentId}@1`);
    // The child's own ask was never replaced: no marker on its line.
    assert.ok(nowBrief.text.includes(`asked (${childId}):\nMake the child work.`), nowBrief.text);
  });

  test('after a second replacement the pointer names the version holding the words just replaced, not the filed ones', async () => {
    const { parentId, childId } = await makeTasks();
    const token = await rh.mintPersonToken('acc-john');
    const SECOND = 'v0.2.1 plan: LinearViewer stays public.';
    for (const asked of [NOW, SECOND]) {
      const r = await rh.post(`/api/proxy/records/${parentId}/revise`, token, { asked, reason: 'the ask changed again' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const versions = (await store.snapshots(URL_KEY)).filter((x) => x.id === parentId).sort((a, b) => a.v - b.v);
    assert.deepEqual(versions.map((x) => x.fields?.asked), [FILED, NOW, SECOND], 'v1 filed, v2 and v3 by a person');
    for (const taskId of [childId, parentId]) {
      const brief = await composeTaskBrief({ store, urlKey: URL_KEY, taskId, actor: 'implementation' });
      assert.ok(brief.text.includes(`the words it replaced: get ${parentId}@2):\n${SECOND}`), `${taskId}: points at v2 (NOW), which SECOND replaced\n${brief.text}`);
      assert.ok(!brief.text.includes(`get ${parentId}@1`), `${taskId}: never at the filed version\n${brief.text}`);
      assert.ok(!brief.text.includes(FILED) && !brief.text.includes(NOW), `${taskId}: neither replaced wording reaches the run`);
    }
  });

  test('every reader of a ticket\'s ask returns the new words, never the filed ones', async () => {
    const { parentId } = await makeTasks();
    const token = await rh.mintPersonToken('acc-john');
    const r = await rh.post(`/api/proxy/records/${parentId}/revise`, token, { asked: NOW, reason: 'the ask changed' });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    assert.equal((await store.askedForTickets(URL_KEY, [PARENT])).get(PARENT), NOW);
    assert.equal(await store.askedForTicket(URL_KEY, PARENT), NOW);
    assert.equal((await askedForStack(store, URL_KEY, [{ identifier: PARENT }])).get(PARENT), NOW);
    const runsStore = { listItems: async () => [], listHistory: async () => ({ items: [], total: 0 }) };
    const input = await prepareRecommendationInput({ comments: [], children: [], issue: tickets.get(PARENT) }, { dispatchQueueStore: runsStore, urlKey: URL_KEY, identifier: PARENT, recordsStore: store });
    assert.equal(input.asked, NOW);
  });
});

describe('the routes: a person replaces it, a run cannot', () => {
  test('the proxy revise from a run\'s credential is refused and changes nothing', async () => {
    const { parentId } = await makeTasks();
    await store.openRun(URL_KEY, { id: 'row-impl', stage: 'implementation', lineage: 'row-impl', at: new Date().toISOString() });
    const token = await rh.mintRunToken('row-impl');
    const r = await rh.post(`/api/proxy/records/${parentId}/revise`, token, { asked: NOW, reason: 'I think the ask changed', pass: 'row-impl' });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /only a person replaces a task's asked; this writer is 'implementation'/);
    assert.equal((await store.current(URL_KEY, parentId)).fields.asked, FILED);
  });

  describe('the task page\'s "Replace the request" form', () => {
    let server;
    let base;
    afterEach(async () => {
      if (!server) return;
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      server = null;
    });
    async function serve() {
      const app = express();
      app.use(express.urlencoded({ extended: false }));
      app.use((req, res, next) => { req.workspace = { urlKey: URL_KEY, id: 'ws-1' }; req.session = { accountId: 'acc-john', workspaces: [] }; next(); });
      app.use(createTaskRecordsRoutes({
        workspaceFromUrl: (req, res, next) => next(),
        recordsStore: store,
        accountStore: { resolveCanonicalAccountId: async (id) => id },
        listPeople: async () => [{ accountId: 'acc-john', name: 'John' }],
        readTicket: async (_req, ref) => tickets.get(ref) ?? null,
        tracker: createFakeTracker().tracker,
      }));
      server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
      base = `http://127.0.0.1:${server.address().port}`;
    }
    const postForm = (path, fields) => fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

    test('it is offered prefilled with the rewritten description, replaces the ask as the person, and the page then shows it', async () => {
      const { parentId } = await makeTasks();
      tickets.get(PARENT).description = NOW;
      const offered = renderTaskRecordsSection({ views: [], identifier: PARENT, urlKey: URL_KEY, canAct: true, task: { id: parentId, asked: FILED }, description: NOW });
      assert.match(offered, /data-testid="task-record-asked-form"/);
      assert.match(offered, new RegExp(`<textarea name="asked"[^>]*>${NOW.replace(/[.]/g, '\\.')}</textarea>`));
      assert.match(offered, /The description has changed since the request was filed/);

      await serve();
      const r = await postForm(`/workspace/${URL_KEY}/task/${PARENT}/records/asked`, { asked: NOW.replace(/ /, '\r\n') });
      assert.equal(r.status, 303);
      assert.doesNotMatch(r.headers.get('location'), /records_refused/, r.headers.get('location'));
      const after = await store.current(URL_KEY, parentId);
      assert.equal(after.fields.asked, NOW.replace(/ /, '\n'), 'kept as written, a textarea CRLF read as LF');
      assert.equal(after.by, 'person:acc-john');
      assert.equal(after.reason, ASKED_REPLACED_REASON);

      const page = renderTaskRecordsSection({ views: [], identifier: PARENT, urlKey: URL_KEY, canAct: true, task: { id: parentId, asked: after.fields.asked }, description: after.fields.asked });
      assert.ok(page.includes(`>${after.fields.asked}</textarea>`), 'the page shows the request now held');
      assert.doesNotMatch(page, /The description has changed/);
    });

    test('a blank request is refused; a ticket with no task is refused and no task is made', async () => {
      const { parentId } = await makeTasks();
      await serve();
      const blank = await postForm(`/workspace/${URL_KEY}/task/${PARENT}/records/asked`, { asked: '  ' });
      assert.match(decodeURIComponent(blank.headers.get('location')), /cannot be removed or left blank/);
      assert.equal((await store.current(URL_KEY, parentId)).fields.asked, FILED);

      const lone = await postForm(`/workspace/${URL_KEY}/task/${LONE}/records/asked`, { asked: NOW });
      assert.equal(lone.status, 303);
      assert.ok(decodeURIComponent(lone.headers.get('location')).includes(ASKED_NO_TASK.slice(0, 60)), lone.headers.get('location'));
      assert.equal(await store.taskForTicket(URL_KEY, LONE), null);
    });

    test('no task, or a viewer who cannot act, is offered no form', () => {
      assert.doesNotMatch(renderTaskRecordsSection({ views: [], identifier: LONE, urlKey: URL_KEY, canAct: true, task: null }), /task-record-asked-form/);
      assert.doesNotMatch(renderTaskRecordsSection({ views: [], identifier: PARENT, urlKey: URL_KEY, canAct: false, task: { id: 'task-x', asked: FILED } }), /task-record-asked-form/);
    });
  });
});
