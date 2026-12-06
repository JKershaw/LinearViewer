// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3329 — routes/task-page.js.
 *
 *   - page: 404 for a malformed id or one the tracker doesn't know (no 400
 *     detail), 503 try-again when the tracker can't be read — stored sessions or
 *     not, there is no stored-only page — 422 binding refusal, 200 with the
 *     owner page otherwise, reading through the issue's own binding;
 *   - `/task/new` and `/task/:id/edit` still resolve to their own pages with the
 *     real routers mounted in server.js order, and server.js mounts this router
 *     AFTER task-create;
 *   - the state endpoint never touches a provider;
 *   - both routes sit behind `workspaceFromUrl` (signed-out → its redirect);
 *   - LIN-3975: the viewer is the owner or a member, read through the one owner seam, failing closed to member;
 *     the owner gets the run control's options, a member gets none and the next-step line instead.
 *
 * Run with: node --test tests/unit/task-page-route.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createTaskPageRoutes } from '../../routes/task-page.js';
import { createTaskCreateRoutes } from '../../routes/task-create.js';
import { createTaskEditRoutes } from '../../routes/task-edit.js';
import { createTaskPageLoader } from '../../lib/task-page-loader.js';
import { enrichLoop, deriveRunWaiting } from '../../routes/dashboard.js';
import { questionRecordsOf, questionsFromLoops } from './helpers/question-records.js';
import { registerProvider } from '../../lib/providers/registry.js';
import { heldTaskFacts, heldLoaderDeps } from '../fixtures/held-task-facts.js';
// Side-effect import: the shared nav resolves the legacy default provider.
import '../../lib/providers/linear/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-10-06T15:00:00.000Z');
const UUID = '11111111-2222-3333-4444-555555555555';

const ISSUE_CTX = {
  issue: { id: UUID, identifier: 'LIN-50', title: 'Build the task page', url: null, state: { name: 'In Progress', type: 'started' }, labels: [], blockedBy: [] },
  parent: null,
  children: [],
  comments: [],
};

const STORED_LOOP = {
  loopId: 'l1', issueIdentifier: 'LIN-50', issueId: UUID, issueTitle: 'Stored title', kind: 'implementation', iteration: 1,
  source: 'history', historyStatus: 'taken', agentState: 'running', dispatchedAt: '2026-10-06T14:00:00.000Z',
  takenAt: '2026-10-06T14:01:00.000Z', resolvedAt: '2026-10-06T14:01:00.000Z', terminalStatus: null, terminalCompletedAt: null,
  wakeMarker: null, waitingMessage: null, feedback: [], telemetry: { producedArtifacts: [] }, followUpTo: null,
};

let providerSeq = 0;
/** Register a spy provider under a unique name; every call is recorded. */
function spyProvider({ read = async () => ISSUE_CTX } = {}) {
  const name = `fake-task-page-${++providerSeq}`;
  const calls = [];
  const record = (method, fn) => async (...args) => { calls.push(method); return fn(...args); };
  registerProvider({
    name,
    ui: { inlineEdit: false, inlineCreate: false },
    supports: () => true,
    fetchRecommendationContext: record('fetchRecommendationContext', read),
    fetchIssueComments: record('fetchIssueComments', async () => []),
    fetchIssueFields: record('fetchIssueFields', async () => null),
    fetchProjects: record('fetchProjects', async () => ({ projects: [] })),
  });
  return { name, calls };
}

// LIN-4070: the state read is the held set's, so every loader here holds the task's tracker issue (the set `/state` reads).
// LIN-4538: a loop's ruling is the open question its run asked, addressed to the test account (session accountId 'acct-1').
function makeLoader({ loops = [STORED_LOOP], calls = null, issues = [ISSUE_CTX.issue] } = {}) {
  const loader = createTaskPageLoader({
    dispatchStore: {},
    agentStatusStore: {},
    enrichLoop,
    deriveRunWaiting,
    recordsStore: questionRecordsOf(questionsFromLoops(loops).map((q) => ({ ...q, to: 'person:acct-1' }))),
    getLoopsForIssue: async () => loops,
    getLoopsForIssues: async () => loops,
    now: () => NOW,
    ...heldLoaderDeps(heldTaskFacts({ issues, now: NOW })),
  });
  if (!calls) return loader;
  return {
    loadTaskPage: (args) => { calls.push(['loadTaskPage', args]); return loader.loadTaskPage(args); },
    loadTaskState: (args) => { calls.push(['loadTaskState', args]); return loader.loadTaskState(args); },
  };
}

// LIN-3975: the owner seam the route reads. The default answers "owner" for the test account; a member test passes its own.
const OWNER_CHECK = async () => ({ status: 'owner' });
const MEMBER_CHECK = async () => ({ status: 'not-owner' });

// `records`: the question records the owner's question section reads (LIN-4532); none by default.
function makeRouter(loader, workspaceFromUrl = (req, res, next) => next(), workspaceOwnerCheck = OWNER_CHECK, records = null) {
  return createTaskPageRoutes({
    workspaceFromUrl, getOpenRouterSource: () => 'env', getDeployInfo: () => ({}), loader, workspaceOwnerCheck, now: () => NOW,
    ...(records ? { recordsStore: records, dispatchStore: { isRunStopped: async () => false, runTailOf: async () => null }, accountStore: { resolveCanonicalAccountId: async (id) => id } } : {}),
  });
}

function handlerFor(router, path) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods.get);
  assert.ok(layer, `GET ${path} is registered`);
  return layer.route.stack;
}

async function call(router, path, { provider, params, query = {}, bindings, accountId = 'acct-1', referer } = {}) {
  const stack = handlerFor(router, path);
  const req = {
    session: { workspaces: [], features: {}, accountId },
    workspace: { urlKey: 'acme', provider, accessToken: 'tok', ...(bindings ? { bindings } : {}) },
    params: { urlKey: 'acme', ...params },
    query,
    get: (name) => (String(name).toLowerCase() === 'referer' ? referer : 'localhost'),
  };
  const res = {
    statusCode: 200, body: null, jsonBody: null, headers: {},
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    json(b) { this.jsonBody = b; return this; },
    set(k, v) { this.headers[k] = v; return this; },
  };
  await stack[stack.length - 1].handle(req, res, (err) => { if (err) throw err; });
  return res;
}

const PAGE = '/workspace/:urlKey/task/:identifier';
const STATE = '/workspace/:urlKey/api/task/:identifier/state';

describe('GET /workspace/:urlKey/task/:identifier', () => {
  test('renders the owner page, reading through the issue binding', async () => {
    const { name, calls } = spyProvider();
    const res = await call(makeRouter(makeLoader()), PAGE, { provider: name, params: { identifier: 'LIN-50' } });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /data-testid="task-page"/);
    // LIN-4563: the page's name, its h1 and tab, is the task's title; the identifier is the line under it.
    assert.match(res.body, /<h1>Build the task page<\/h1>/);
    assert.match(res.body, /<title>Build the task page · /);
    assert.match(res.body, /data-testid="task-page-ident">LIN-50</);
    assert.match(res.body, /data-state-url="\/workspace\/acme\/api\/task\/LIN-50\/state\?issueId=11111111-2222-3333-4444-555555555555"/);
    assert.match(res.body, /data-testid="task-page-owner-marker"/, 'the owner controls render');
    assert.match(res.body, /data-testid="task-page-run-control"/, 'LIN-3975: the owner with an unfinished task gets the run control');
    assert.deepEqual(calls.filter(c => c !== 'fetchProjects'), ['fetchRecommendationContext']);
  });

  // LIN-4563: the rail lights the place the person came from, and the way back goes there. Witness: drop `from` from the
  // route's pageOptions and the Backlog case lights Home.
  test('the rail lights Backlog and the way back goes there when the person came from Backlog; Home otherwise', async () => {
    const lit = (body) => [...body.matchAll(/data-place="([^"]+)" aria-current="true"/g)].map(m => m[1]);
    for (const [referer, place, back] of [
      ['http://localhost/workspace/acme/backlog', 'backlog', '← Backlog'],
      ['http://localhost/workspace/acme/project?id=p1', 'backlog', '← Backlog'],
      ['http://localhost/workspace/acme/', 'home', '← Home'],
      ['http://localhost/workspace/acme/swim', 'home', '← Home'],
      [undefined, 'home', '← Home'],
    ]) {
      const { name } = spyProvider();
      const res = await call(makeRouter(makeLoader()), PAGE, { provider: name, params: { identifier: 'LIN-50' }, referer });
      assert.deepEqual(lit(res.body), [place], `from ${referer}`);
      assert.ok(res.body.includes(`data-testid="frame-back">${back}</a>`), `from ${referer}: ${back}`);
    }
  });

  test('LIN-3975: a member reads the page with no owner control, no run control, and the next-step line', async () => {
    const { name } = spyProvider();
    const res = await call(makeRouter(makeLoader(), undefined, MEMBER_CHECK), PAGE, { provider: name, params: { identifier: 'LIN-50' } });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /data-testid="task-page"/);
    assert.doesNotMatch(res.body, /task-page-owner-marker|task-page-run-control|task-page-share-slot|task-page-question/);
    assert.doesNotMatch(res.body, /data-testid="run-evidence-closeout"/, 'no merge button for a member');
    assert.match(res.body, /data-testid="task-page-next"/, 'a member reads what comes next instead of the run control');
  });

  test('LIN-3975: no signed-in account, or an unreadable owner answer, is a member (fail closed)', async () => {
    const { name } = spyProvider();
    const throws = async () => { throw new Error('store down'); };
    const noAccount = await call(makeRouter(makeLoader()), PAGE, { provider: name, params: { identifier: 'LIN-50' }, accountId: null });
    assert.doesNotMatch(noAccount.body, /task-page-owner-marker/, 'no account reads as member');
    const unreadable = await call(makeRouter(makeLoader(), undefined, throws), PAGE, { provider: name, params: { identifier: 'LIN-50' } });
    assert.equal(unreadable.statusCode, 200);
    assert.doesNotMatch(unreadable.body, /task-page-owner-marker/, 'an unreadable owner answer reads as member');
  });

  test('a malformed id is a 404 body, never a 400 detail, and reads nothing', async () => {
    const loaderCalls = [];
    const { name, calls } = spyProvider();
    const res = await call(makeRouter(makeLoader({ calls: loaderCalls })), PAGE, { provider: name, params: { identifier: 'not a/valid id!' } });
    assert.equal(res.statusCode, 404);
    assert.match(res.body, /data-testid="task-page-not-found"/);
    assert.deepEqual(loaderCalls, []);
    assert.deepEqual(calls, []);
  });

  test('an unknown id (no sessions, tracker not found) is a 404 page', async () => {
    const { name } = spyProvider({ read: async () => { throw new Error('Issue not found: LIN-404'); } });
    const res = await call(makeRouter(makeLoader({ loops: [] })), PAGE, { provider: name, params: { identifier: 'LIN-404' } });
    assert.equal(res.statusCode, 404);
    assert.match(res.body, /data-testid="task-page-not-found"/);
    assert.match(res.body, /LIN-404/);
  });

  test('nothing stored and a tracker error that is not not-found → 503 try-again', async () => {
    const { name } = spyProvider({ read: async () => { throw new Error('upstream 502'); } });
    const res = await call(makeRouter(makeLoader({ loops: [] })), PAGE, { provider: name, params: { identifier: 'LIN-50' } });
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /Please try again shortly\./);
  });

  test('stored sessions and a tracker error → still the 503 try-again page, no stored-only page', async () => {
    const { name } = spyProvider({ read: async () => { throw new Error('upstream 502'); } });
    const res = await call(makeRouter(makeLoader()), PAGE, { provider: name, params: { identifier: 'LIN-50' } });
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /Please try again shortly\./);
    assert.doesNotMatch(res.body, /data-testid="task-page-track"|Stored title|Tracker details unavailable/, 'nothing stored is rendered');
  });

  test('stored sessions but the tracker says not found → the 404 page', async () => {
    const { name } = spyProvider({ read: async () => { throw new Error('Issue not found: LIN-50'); } });
    const res = await call(makeRouter(makeLoader()), PAGE, { provider: name, params: { identifier: 'LIN-50' } });
    assert.equal(res.statusCode, 404);
    assert.match(res.body, /data-testid="task-page-not-found"/);
    assert.doesNotMatch(res.body, /Stored title/);
  });
});

describe('GET /workspace/:urlKey/api/task/:identifier/state', () => {
  test('stored data only: no provider call, the same fragments, never done', async () => {
    const { name, calls } = spyProvider();
    const res = await call(makeRouter(makeLoader()), STATE, { provider: name, params: { identifier: 'LIN-50' }, query: { issueId: UUID } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, [], 'the state endpoint never touches the provider');
    // LIN-3373: the state read holds no verified brief/recap, so it sends no context.
    // LIN-3833: the state endpoint also carries the session summary the opened task's state block reads.
    // LIN-3968: `stripHtml` is the one-row stage strip Home pastes; `trackHtml` stays for the task page.
    // LIN-4010: `homeStatusHtml` is Home's one-line state (no "Harbour:" label); the task page keeps `headerHtml`.
    // LIN-4024: `questionHtml` is the question card, for a task waiting on an open ruling only (empty here: a running task).
    // LIN-4016: `taskState` is the task's own decided state (the row's decision, no tracker word); `sessions` gains
    // `queued`, `action` and `canStop` beside the unchanged fields. LIN-4071: `attention` is the subtask line (null when none),
    // the gather's words, and `status` is the gathered state's projection. The key set is pinned on purpose: change it here.
    // LIN-4616: `subtasksHtml` is the subtasks block and its done-of-total line (empty here: the task has no subtasks).
    // LIN-4617 (finding-071a00da): the summary block is `attempts` (it was `sessions`): the task page lists attempts, not sessions.
    assert.deepEqual(Object.keys(res.jsonBody).sort(), ['attempts', 'attention', 'headerHtml', 'homeStatusHtml', 'live', 'questionHtml', 'status', 'stripHtml', 'subtasksHtml', 'taskState', 'trackHtml']);
    assert.equal(res.jsonBody.subtasksHtml, '', 'a task with no subtasks draws no subtasks block');
    assert.equal(res.jsonBody.taskState.state, 'running', 'the decided state reads the same running session the row would');
    // LIN-4103 beat 2: the summary has no `next` field (no guessed step); `offered` is the failed-stage fact only.
    assert.deepEqual(Object.keys(res.jsonBody.attempts).sort(), ['action', 'busy', 'canStop', 'count', 'excluded', 'last', 'offered', 'queued', 'runWords', 'running']);
    assert.equal(res.jsonBody.questionHtml, '');
    // LIN-4010 review: a running task has no Home line (the running box names it once); the key stays, empty.
    assert.equal(res.jsonBody.homeStatusHtml, '', 'a running task\'s Home line is empty: the running box says it');
    assert.equal(res.jsonBody.status, 'running');
    assert.equal(res.jsonBody.live, true);
    assert.match(res.jsonBody.headerHtml, /data-testid="task-page-status"/);
    assert.match(res.jsonBody.trackHtml, /data-loop-id="l1"/);
    assert.doesNotMatch(res.jsonBody.headerHtml, /task-page-ask|task-page-owner-marker/, 'viewer-blind: no owner control is re-sent');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal('contextHtml' in res.jsonBody, false, 'LIN-3975: a poll never carries a brief or recap');
    assert.equal('contextSig' in res.jsonBody, false);
  });

  // LIN-4616: the subtasks ride from the held node the state was gathered over: the parent's FULL list of direct children,
  // a done-of-total line over them, each linked to its own task page with the task's provider kind.
  test('LIN-4616: a parent carries its subtasks from the held set, counted once, with the source on each link', async () => {
    const parent = { ...ISSUE_CTX.issue };
    const child = (n, type, name) => ({ id: `child-${n}`, identifier: `LIN-${n}`, title: `Child ${n}`, state: { name, type }, parent: { id: UUID } });
    // A held set drops `canceled` at the fetch (LIN-769) but keeps `duplicate`; the rule leaves the duplicate out too.
    const issues = [parent, child(61, 'completed', 'Done'), child(62, 'started', 'In Progress'), child(63, 'unstarted', 'Todo'), child(64, 'duplicate', 'Duplicate')];
    const res = await call(makeRouter(makeLoader({ issues })), STATE, { params: { identifier: 'LIN-50' }, query: { issueId: UUID, source: 'linear' } });
    assert.equal(res.statusCode, 200);
    const html = res.jsonBody.subtasksHtml;
    assert.match(html, /data-testid="task-subtasks-progress">1 of 3 subtasks done</);
    assert.deepEqual([...html.matchAll(/data-testid="task-page-subtasks-link" href="([^"]*)"/g)].map((m) => m[1]),
      ['/workspace/acme/task/LIN-61?source=linear', '/workspace/acme/task/LIN-62?source=linear', '/workspace/acme/task/LIN-63?source=linear']);
    assert.doesNotMatch(html, /LIN-64/, 'a duplicate subtask is counted, not listed');
  });

  test('LIN-4616: an incomplete held set sends no subtasksHtml, so each page keeps what it painted', async () => {
    // The held set does not hold the task: `task-missing`, an incomplete reply.
    const res = await call(makeRouter(makeLoader({ issues: [{ id: 'other', identifier: 'LIN-99', title: 'Other', state: { name: 'Todo', type: 'unstarted' } }] })), STATE, { params: { identifier: 'LIN-50' }, query: { issueId: UUID } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.jsonBody.incomplete, 'task-missing');
    assert.equal('subtasksHtml' in res.jsonBody, false);
  });

  test('a malformed id is a 404 and reads nothing', async () => {
    const loaderCalls = [];
    const res = await call(makeRouter(makeLoader({ calls: loaderCalls })), STATE, { provider: spyProvider().name, params: { identifier: 'bad id!' } });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(loaderCalls, []);
  });

  test('a malformed issueId hint is dropped, not passed to the cache read', async () => {
    const loaderCalls = [];
    await call(makeRouter(makeLoader({ calls: loaderCalls })), STATE, { provider: spyProvider().name, params: { identifier: 'LIN-50' }, query: { issueId: '../../etc' } });
    assert.equal(loaderCalls[0][1].issueId, null);
  });
});

describe('both routes sit behind workspaceFromUrl', () => {
  test('the injected middleware runs before each handler (signed-out → its redirect)', async () => {
    const marker = (req, res) => res.redirect('/');
    const router = makeRouter(makeLoader(), marker);
    for (const path of [PAGE, STATE]) {
      const stack = handlerFor(router, path);
      assert.equal(stack.length, 2);
      assert.equal(stack[0].handle, marker, `${path} runs workspaceFromUrl first`);
    }
  });
});

describe('route collisions: /task/new and /task/:id/edit', () => {
  /** The real routers, mounted in server.js order, on a loopback server. */
  async function withApp(fn) {
    const { name } = spyProvider();
    const loaderCalls = [];
    const app = express();
    const workspaceFromUrl = (req, res, next) => {
      req.workspace = { urlKey: req.params.urlKey, provider: name, accessToken: 'tok' };
      req.session = { workspaces: [], features: {} };
      next();
    };
    const deps = { workspaceFromUrl, getOpenRouterSource: () => 'env', getDeployInfo: () => ({}) };
    app.use(createTaskEditRoutes(deps));
    app.use(createTaskCreateRoutes(deps));
    app.use(createTaskPageRoutes({ ...deps, loader: makeLoader({ calls: loaderCalls }), now: () => NOW }));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      await fn(`http://127.0.0.1:${server.address().port}`, loaderCalls);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  test('/task/new is task-create\'s, not a task called "new"', async () => {
    await withApp(async (base, loaderCalls) => {
      const res = await fetch(`${base}/workspace/acme/task/new`, { redirect: 'manual' });
      // task-create redirects a provider without inline create to the backlog page, where Add task lives (LIN-4120).
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), '/workspace/acme/backlog');
      assert.deepEqual(loaderCalls, [], 'the task page never saw the request');
    });
  });

  test('/task/:id/edit is task-edit\'s', async () => {
    await withApp(async (base, loaderCalls) => {
      const res = await fetch(`${base}/workspace/acme/task/LIN-50/edit`, { redirect: 'manual' });
      assert.equal(res.status, 302, 'task-edit redirects a provider without inline edit');
      assert.deepEqual(loaderCalls, []);
    });
  });

  test('/task/LIN-50 is the task page', async () => {
    await withApp(async (base, loaderCalls) => {
      const res = await fetch(`${base}/workspace/acme/task/LIN-50`);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /data-testid="task-page"/);
      assert.equal(loaderCalls.length, 1);
    });
  });

  test('server.js mounts the task page AFTER task-create', () => {
    const src = readFileSync(join(__dirname, '../../server.js'), 'utf8');
    const create = src.indexOf('app.use(createTaskCreateRoutes(');
    const page = src.indexOf('app.use(createTaskPageRoutes(');
    assert.ok(create > 0 && page > 0, 'both are mounted');
    assert.ok(page > create, 'task page mounts after task-create, or /task/new is shadowed');
  });
});

// LIN-4024: a task that is waiting (the pill says so) sends its question card on /state to the owner only. The card
// carries an answer box, and a member never gets one (the task page's rule, read the same way).
describe('LIN-4024 — GET …/api/task/:identifier/state sends the question card to the owner only', () => {
  // An open ruling: a `[decision]` the worker is blocked on. Without the decision it reads parked, not a question.
  const WAITING_LOOP = {
    ...STORED_LOOP,
    loopId: 'impl-2', lineageId: 'impl-2', wakeMarker: 'blocked', waitingMessage: '[blocked] which API key?',
    feedback: [{ message: '[blocked] which API key?' }],
    decision: { decision_id: 'lin-50-rc', question: 'Which API key?' }, decisionCase: [], withdrawal: null,
  };

  const ASKED = () => questionRecordsOf([{ id: 'q-impl-2', ticket: 'LIN-50', run: 'impl-2', to: 'person:acct-1' }]);

  test('the owner gets the question card; a member gets none', async () => {
    const owner = await call(makeRouter(makeLoader({ loops: [WAITING_LOOP] }), undefined, OWNER_CHECK, ASKED()), STATE, { params: { identifier: 'LIN-50' }, query: { issueId: UUID } });
    assert.equal(owner.jsonBody.status, 'waiting');
    assert.match(owner.jsonBody.questionHtml, /data-testid="question-record-card"/, 'the owner sees the card');
    const member = await call(makeRouter(makeLoader({ loops: [WAITING_LOOP] }), undefined, MEMBER_CHECK, ASKED()), STATE, { params: { identifier: 'LIN-50' }, query: { issueId: UUID } });
    assert.equal(member.jsonBody.status, 'waiting');
    assert.equal(member.jsonBody.questionHtml, '', 'a member has no answer box');
  });

  // LIN-4549: the card names its task (the page's own: lib/open-questions.js titlesOf from the page's model), identifier then title.
  test('the owner\'s card carries the task line: the identifier, then the page\'s own title', async () => {
    const owner = await call(makeRouter(makeLoader({ loops: [WAITING_LOOP] }), undefined, OWNER_CHECK, ASKED()), STATE, { params: { identifier: 'LIN-50' }, query: { issueId: UUID } });
    assert.match(owner.jsonBody.questionHtml, /data-testid="question-record-card-task-id">LIN-50</);
    // The state read's model is titled from its stored loop (STORED_LOOP's issueTitle), the title this page shows.
    assert.match(owner.jsonBody.questionHtml, /data-testid="question-record-card-task-title">Stored title</);
  });

  // LIN-4538: an answered question is no longer asked, so the owner's card goes; the pill reads from the standing, not the card.
  test('an answered question sends no question card, even to the owner', async () => {
    const answered = questionRecordsOf([{ id: 'q-impl-2', ticket: 'LIN-50', run: 'impl-2', to: 'person:acct-1', ended: { state: 'answered', by: 'person:acct-1', reason: 'answered by d' } }]);
    const res = await call(makeRouter(makeLoader({ loops: [WAITING_LOOP] }), undefined, OWNER_CHECK, answered), STATE, { params: { identifier: 'LIN-50' }, query: { issueId: UUID } });
    assert.equal(res.jsonBody.questionHtml, '', 'no open question, no card');
  });
});
