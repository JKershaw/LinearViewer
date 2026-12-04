/**
 * LIN-4670 (piece 1 of LIN-4665, plan-c0fa44eb): a newer root run ends an older run's wait.
 *
 * When a row that starts a root run (`startsRunRow`, no `reportsTo`, no `followUpTo`) is taken, every step on the same
 * ticket and workspace whose stored `stepState` is `waiting` is stamped closed with the reason `superseded`
 * (`closeLineageRows` over the step's rows up to the take). Every "needs you" surface reads the stored step state, so
 * the old run stops saying it waits; an open question it asked still shows and can be answered.
 *
 * Real store, real engine: a `DispatchQueueStore` over a MangoDB tmpdir, the setup of
 * `tests/unit/dispatch-store-close-rows.test.js` (the closer's filter uses `noOwnTerminalMarkerFilter`'s `$not` /
 * `$elemMatch`-on-regex over `feedback`, which the mock collection cannot evaluate). Rows are seeded with no terminal
 * marker of their own, so that filter returns them, and their step values are stored by the rule
 * (`recomputeLineageRows`) before the take, as a live store holds them.
 *
 * Witnesses:
 *   - the surface test, LIN-4647's shape (an old supervisor step with several rows and a `[blocked]` newest wake; a fresh
 *     autopilot kickoff on the same ticket is taken): the proxy list, the task page (sessions, check-ins, header
 *     sentence), the Runs card, `runIsWaiting` and the Live Console stop showing the wait; an open question still shows;
 *   - the guards, each tried: a `reportsTo` child, a cancelled queued fresh run, a `followUpTo` reply (custom and
 *     stage-kind), another ticket, another urlKey, an epic supervisor waiting via a wake filed under the ticket, and a
 *     supervised re-run under the same supervisor (an older worker's wait stays, as expected);
 *   - take is safe: a take whose closer read (or closer write) throws still returns its item;
 *   - answer after the stamp: the decision stands and one forced follow-up goes to the old tail.
 *     Beat 4 adds the same through HTTP (routes/question-answers.js -> enqueueFollowUp -> the real createDispatchItem):
 *     200, resumed, ONE forced follow-up to the old tail, no RUN_STOPPED (a superseded run is closed, not stopped).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4670-superseded-wait.test.js
 */
process.env.NODE_ENV = 'test';

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { recomputeLineageRows } from '../../lib/step-state.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { createRecordWrites } from '../../lib/records/writes.js';
import { isTerminalState } from '../../lib/providers/state-map.js';
import { fixedIdOf } from '../../lib/records/refs.js';
import { createQuestionAnswers } from '../../lib/question-answers.js';
import { openQuestionsForRun, openQuestionsForTask } from '../../lib/open-questions.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { createLiveConsoleRoutes } from '../../routes/live-console.js';
import { getLoopsForIssue, getRunsForWorkspace } from '../../lib/pipeline-loops.js';
import { buildTaskPageModel } from '../../lib/task-page-loader.js';
import { enrichLoop } from '../../lib/run-loop-state.js';
import { deriveRunWaiting } from '../../routes/dashboard-run-state.js';
import { buildRunPayload } from '../../routes/dashboard-feed.js';
import { runIsWaiting } from '../../lib/run-view.js';
import { computeSupersededLoopIds } from '../../lib/loop-supersede.js';

const URL_KEY = 'lin-4670';
const OTHER_KEY = 'lin-4670-other';
const TICKET = 'LIN-4647';
const OWNER = 'acct-owner';
const PEOPLE = [{ accountId: OWNER, name: 'Owner' }];
const NOW = Date.now();
/** A time `min` minutes before the test's now: the 15-minute activity rule reads the real clock. */
const ago = (min) => new Date(NOW - min * 60_000);
const BLOCKED_TEXT = '[blocked] Waiting for PR #2580 to merge before the next beat.';

const harness = createMangoTmpdir('lin-4670-superseded-');
let db, store, history, queue, records, writes;

before(() => harness.connect());
after(() => harness.close());

beforeEach(async () => {
  db = harness.freshDb();
  queue = db.collection('dispatch-queue');
  history = db.collection('dispatch-history');
  store = new DispatchQueueStore({ collection: queue, historyCollection: history });
  store._notifyWriteForDoc = () => {};
  await db.collection(RECORDS_COLLECTION).createIndex({ urlKey: 1, id: 1, v: 1 }, { unique: true });
  records = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
  writes = createRecordWrites({ recordsStore: records, isTerminalState, readTicket: null, askedText: () => '', stageKinds: ['implementation'], listPeople: async () => PEOPLE });
});

// ─── Rows (the stored history shape) ──────────────────────────────────────────────────────────────────────────

const progress = (step, min, text = 'working on it') => ({ message: text, kind: 'progress', stepId: step, timestamp: ago(min) });
const marker = (step, min, text) => ({ message: text, stepId: step, timestamp: ago(min) });

function takenDoc(id, { kind, dispatched, issue = TICKET, urlKey = URL_KEY, feedback = [], ...rest }) {
  const at = new Date(dispatched.getTime() + 30_000);
  return {
    _id: id, urlKey, prompt: 'work', promptName: kind, kind, target: 'cli', issueIdentifier: issue, issueUrl: null,
    dispatchedAt: dispatched, dispatchedBy: OWNER, takenAt: at, resolvedAt: at, status: 'taken', followUpTo: null,
    reportsTo: null, abort: false, cascade: false, sessionId: null, bookkeeping: null, feedback,
    expiresAt: new Date('2099-01-01T00:00:00.000Z'), ...rest
  };
}
const supervisorDoc = (id, o) => takenDoc(id, { kind: 'autopilot', stepId: id, passId: id, ...o });
const workerDoc = (id, sup, o) => takenDoc(id, { kind: 'implementation', reportsTo: sup, sessionId: sup, stepId: id, passId: id, ...o });
const wakeDoc = (id, sup, o) => takenDoc(id, { kind: 'wake', followUpTo: sup, reportsTo: sup, stepId: sup, ...o });

/** Insert history docs, then store their step values by the rule, as the live store holds them before the take. */
async function seedHistory(docs) {
  for (const d of docs) await history.insertOne(d);
  const byKey = new Map();
  for (const d of docs) { if (!byKey.has(d.urlKey)) byKey.set(d.urlKey, []); byKey.get(d.urlKey).push(d._id); }
  for (const [key, ids] of byKey) await recomputeLineageRows(history, key, ids, { wholeStep: true });
}

/**
 * LIN-4647's shape: the supervisor `old-sup` on the ticket; two workers that ended `[done]`, each waking it; the
 * first wake handed on; the newest wake, filed under the ticket, holds the supervisor's `[blocked]` (two hours ago).
 */
function lin4647Docs({ urlKey = URL_KEY, issue = TICKET, prefix = 'old' } = {}) {
  const sup = `${prefix}-sup`;
  return [
    supervisorDoc(sup, { urlKey, issue, dispatched: ago(240), feedback: [progress(sup, 239, 'Reading the ticket')] }),
    workerDoc(`${prefix}-survey`, sup, { urlKey, issue, kind: 'survey-task', dispatched: ago(230), feedback: [progress(`${prefix}-survey`, 225), marker(`${prefix}-survey`, 200, '[done] surveyed')] }),
    wakeDoc(`${prefix}-wake-1`, sup, { urlKey, issue, dispatched: ago(199), feedback: [progress(sup, 198, 'Dispatching the build')], bookkeeping: { at: ago(148), by: 'closer', reason: 'handed-on' } }),
    workerDoc(`${prefix}-build`, sup, { urlKey, issue, dispatched: ago(197), feedback: [progress(`${prefix}-build`, 190), marker(`${prefix}-build`, 150, '[done] PR opened')] }),
    wakeDoc(`${prefix}-wake-2`, sup, { urlKey, issue, dispatched: ago(149), feedback: [progress(sup, 148, 'Reading the build report'), marker(sup, 120, BLOCKED_TEXT)] })
  ];
}
/** The rows of the old supervisor's step that carry no stamp and no own terminal: the ones the take must stamp. */
const OLD_OPEN_ROWS = ['old-sup', 'old-wake-2'];
const OLD_RUN_ROWS = ['old-sup', 'old-survey', 'old-wake-1', 'old-build', 'old-wake-2'];

/** Add a row to the queue and take it, as a runner does. */
async function addAndTake(item, { urlKey = URL_KEY } = {}) {
  const added = await store.addItem(urlKey, { prompt: 'go', target: 'cli', ...item });
  const taken = await store.takeItem(added._id, urlKey);
  assert.ok(taken, `the take of ${added._id} returned its item`);
  return taken;
}
const freshKickoff = (issue = TICKET) => ({ kind: 'autopilot', promptName: 'autopilot', issueIdentifier: issue });

const doc = (id) => history.findOne({ _id: id });
async function storedStateOf(id) { return (await doc(id))?.stepState ?? null; }
async function stampOf(id) { return (await doc(id))?.bookkeeping ?? null; }

// ─── Surfaces ─────────────────────────────────────────────────────────────────────────────────────────────────

const deps = () => ({ dispatchStore: store, agentStatusStore: { listStatus: async () => ({ items: [], total: 0 }) } });

function proxyApp() {
  const app = express();
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore: { validateToken: async () => ({ tokenId: 't1', urlKey: URL_KEY, label: 'test', scope: 'read', createdBy: 'u1' }) },
    proxyEventStore: { recordEvent: async () => {} },
    resolveWorkspaceAccess: async () => ({ token: 'test-token', reason: 'ok' }),
    getWorkspaceAccessToken: async () => 'test-token',
    getWorkspaceOpenRouterKey: async () => null,
    agentStatusStore: {},
    dispatchQueueStore: store,
    workspaceFromUrl: (req, res, next) => next(),
    freeTierStore: { tryUse: async () => ({ allowed: true }) }
  }));
  return app;
}

function liveApp() {
  const app = express();
  app.use(createLiveConsoleRoutes({
    workspaceFromUrl: (req, res, next) => {
      req.workspace = { urlKey: URL_KEY, name: 'Acme' };
      req.session = { workspaces: [{ urlKey: URL_KEY, name: 'Acme' }], features: { liveConsole: true } };
      next();
    },
    agentStatusStore: { listStatus: async () => ({ items: [], total: 0 }) },
    dispatchQueueStore: store,
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({})
  }));
  return app;
}

async function call(app, path) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { Authorization: 'Bearer anything' } });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

/** Every "needs you" surface, read over the store as it stands. */
async function readSurfaces() {
  const proxy = await call(proxyApp(), '/api/proxy/dispatch?limit=100');
  assert.equal(proxy.status, 200, `proxy answered ${proxy.status}: ${JSON.stringify(proxy.body)}`);
  const proxyItems = new Map(proxy.body.items.map(i => [i.id, i]));

  const loops = await getLoopsForIssue(URL_KEY, TICKET, { ...deps(), horizon: 'all', noPrompt: true, steps: true });
  const model = buildTaskPageModel({ identifier: TICKET, loops, enrichLoop, deriveRunWaiting, now: new Date() });
  const superseded = computeSupersededLoopIds(loops);
  const waitingLoops = loops.filter(l => runIsWaiting(l, superseded)).map(l => l.loopId);

  const cards = new Map();
  for (const run of await getRunsForWorkspace(URL_KEY, { ...deps(), lean: true })) cards.set(run.runId, buildRunPayload(run, { urlKey: URL_KEY, name: URL_KEY }));

  const live = await call(liveApp(), `/workspace/${URL_KEY}/api/live-console/events`);
  assert.equal(live.status, 200, `live console answered ${live.status}: ${JSON.stringify(live.body)}`);
  const liveWaits = (live.body.events || []).filter(e => /is waiting on you/.test(e.summary || '')).map(e => e.loopId);

  return { proxyItems, model, waitingLoops, cards, liveWaits };
}

/** What each surface says waits, as one comparable object. */
function waitsOf(s) {
  return {
    proxyWaiting: [...s.proxyItems.values()].filter(i => i.stepState === 'waiting').map(i => i.id).sort(),
    taskSessionsWaiting: s.model.attempts.filter(a => a.state === 'waiting').map(a => a.loopId).sort(),
    taskCheckInsWaiting: s.model.stages.flatMap(st => st.checkIns).filter(c => c.state === 'waiting').map(c => c.loopId).sort(),
    taskWaitingFor: s.model.waitingFor,
    headerSaysWaiting: /Waiting for PR #2580/.test(s.model.sentence || ''),
    runsCardWaiting: s.cards.get('old-sup')?.waiting ?? 'no card for old-sup',
    runIsWaiting: [...s.waitingLoops].sort(),
    liveConsoleWaiting: [...new Set(s.liveWaits)].sort()
  };
}

/** A question the old run asked the person, on the ticket's task. */
async function askQuestionOf(run) {
  const made = await records.ensureTask(URL_KEY, { identifier: TICKET, title: TICKET }, { by: 'autopilot' });
  assert.ok(made.id, `task refused: ${JSON.stringify(made)}`);
  const snap = await writes.add({
    urlKey: URL_KEY, kind: 'question', by: 'autopilot', pass: run,
    input: { asks: 'Merge PR #2580 first, or carry on without it?', options: ['wait', 'carry on'], recommended: 'wait', 'if-unanswered': 'wait', to: `person:${OWNER}`, in: TICKET }
  });
  assert.ok(snap.record, `question refused: ${JSON.stringify(snap.problems)}`);
  return snap.record.id;
}

// ─── The surface test ───────────────────────────────────────────────────────────────────────────────────────────

describe('LIN-4647\'s shape: a fresh root run on the ticket ends the old run\'s wait on every surface', () => {
  test('the seeded store is what LIN-4647 saw: the old supervisor\'s step is waiting, on every surface (setup check)', async () => {
    await seedHistory(lin4647Docs());
    for (const id of OLD_OPEN_ROWS) assert.equal(await storedStateOf(id), 'waiting', `${id}: stored waiting before the take`);
    const before = waitsOf(await readSurfaces());
    assert.deepEqual(before.proxyWaiting, ['old-sup', 'old-wake-1', 'old-wake-2'], 'proxy shows the step waiting');
    assert.ok(before.taskSessionsWaiting.length > 0, `task page sessions show the wait: ${JSON.stringify(before)}`);
    assert.equal(before.runsCardWaiting, true, 'the Runs card is waiting');
    assert.ok(before.runIsWaiting.length > 0, 'runIsWaiting holds for a delivery of the old run');
  });

  test('taking a fresh autopilot kickoff stamps the old step\'s open rows closed / superseded, on the proxy list', async () => {
    await seedHistory(lin4647Docs());
    const fresh = await addAndTake(freshKickoff());
    const { proxyItems } = await readSurfaces();
    for (const id of OLD_OPEN_ROWS) {
      const item = proxyItems.get(id);
      assert.equal(item.status, 'closed', `${id}: status`);
      assert.equal(item.closedReason, 'superseded', `${id}: closedReason`);
      assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: the stored stamp`);
      assert.equal((await stampOf(id))?.by, 'run-takeover', `${id}: stamped by the take`);
    }
    assert.equal(proxyItems.get('old-wake-1').closedReason, 'handed-on', 'an existing stamp is kept');
    for (const id of ['old-survey', 'old-build']) assert.equal(await stampOf(id), null, `${id}: a row with its own [done] is not stamped`);
    assert.equal(await stampOf(fresh.id), null, 'the new run is not stamped');
    assert.equal(proxyItems.get(fresh.id).stepState, 'working', 'the new run works');
  });

  test('every "needs you" surface stops showing the old run: task page sessions, check-ins and header, Runs card, runIsWaiting, Live Console', async () => {
    await seedHistory(lin4647Docs());
    await addAndTake(freshKickoff());
    const after = waitsOf(await readSurfaces());
    assert.deepEqual(after, {
      proxyWaiting: [],
      taskSessionsWaiting: [],
      taskCheckInsWaiting: [],
      taskWaitingFor: null,
      headerSaysWaiting: false,
      runsCardWaiting: false,
      runIsWaiting: [],
      liveConsoleWaiting: []
    });
    for (const id of OLD_RUN_ROWS) assert.notEqual(await storedStateOf(id), 'waiting', `${id}: stored state no longer waiting`);
  });

  test('an open question the old run asked still shows, answerable, on the task and the run', async () => {
    await seedHistory(lin4647Docs());
    const q = await askQuestionOf('old-sup');
    await addAndTake(freshKickoff());
    for (const id of OLD_OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: stamped (so the question is read over a superseded run)`);
    const onTask = await openQuestionsForTask({ recordsStore: records, dispatchStore: store, urlKey: URL_KEY, accountId: OWNER, ticket: TICKET });
    const onRun = await openQuestionsForRun({ recordsStore: records, dispatchStore: store, urlKey: URL_KEY, accountId: OWNER, runId: 'old-sup' });
    for (const [where, rows] of [['task', onTask], ['run', onRun]]) {
      assert.deepEqual(rows.map(r => r.questionId), [q], `${where}: the question still shows`);
      assert.equal(rows[0].interactive, true, `${where}: answerable`);
      assert.equal(rows[0].state, 'resumable', `${where}: its run can be resumed`);
    }
    assert.equal((await records.current(URL_KEY, q)).state, 'open', 'the question stays open');
  });

  test('a fresh stage run (kind implementation, no reportsTo, no followUpTo) on the ticket supersedes too', async () => {
    await seedHistory(lin4647Docs());
    await addAndTake({ kind: 'implementation', promptName: 'implementation', issueIdentifier: TICKET });
    for (const id of OLD_OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: stamped`);
  });
});

// ─── The guards ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The old step is untouched: no new stamp, still stored waiting. */
async function assertUntouched(ids = OLD_OPEN_ROWS) {
  for (const id of ids) {
    assert.equal(await stampOf(id), null, `${id}: not stamped`);
    assert.equal(await storedStateOf(id), 'waiting', `${id}: still waiting`);
  }
}

describe('guards: what a take must not close', () => {
  test('a child with reportsTo the waiting supervisor leaves it waiting', async () => {
    await seedHistory(lin4647Docs());
    await addAndTake({ kind: 'implementation', promptName: 'implementation', issueIdentifier: TICKET, reportsTo: 'old-sup' });
    await assertUntouched();
  });

  // Beat 5, found by CI (tests/e2e/session-page.spec.js "a finished kick-off with a worker that just asked"): a kickoff
  // queued, its own worker dispatched and taken first and asking, THEN the kickoff taken. The worker's step was dispatched
  // before the kickoff's take but after the kickoff itself: it is the taker's own run's step, not an earlier run's.
  test('a root run taken after its own child asked leaves the child waiting (the child is newer than the taker)', async () => {
    const anchor = await store.addItem(URL_KEY, { prompt: 'orchestrate', target: 'cli', ...freshKickoff() });
    const worker = await store.addItem(URL_KEY, { prompt: 'implement', target: 'cli', kind: 'implementation', promptName: 'implementation', issueIdentifier: TICKET, reportsTo: anchor._id });
    assert.ok(await store.takeItem(worker._id, URL_KEY), 'the worker was taken');
    await store.addFeedback(worker._id, URL_KEY, { message: '[blocked] need your decision on the auth flow' }, null, null);
    assert.equal((await doc(worker._id))?.stepState, 'waiting', 'setup: the worker waits');
    assert.ok(await store.takeItem(anchor._id, URL_KEY), 'the kickoff was taken');
    assert.equal(await stampOf(worker._id), null, 'the worker is not stamped');
    assert.equal((await doc(worker._id))?.stepState, 'waiting', 'the worker still waits on you');
  });

  test('a queued fresh run that is cancelled closes nothing', async () => {
    await seedHistory(lin4647Docs());
    const added = await store.addItem(URL_KEY, { prompt: 'go', target: 'cli', ...freshKickoff() });
    assert.ok(await store.removeItem(URL_KEY, added._id), 'cancelled');
    await assertUntouched();
  });

  test('a followUpTo reply to the old tail resumes the step rather than closing it', async () => {
    await seedHistory(lin4647Docs());
    await addAndTake({ kind: 'custom', promptName: 'reply', issueIdentifier: TICKET, followUpTo: 'old-wake-2', stepId: 'old-sup' });
    for (const id of OLD_OPEN_ROWS) assert.equal(await stampOf(id), null, `${id}: not stamped`);
    const view = await store.stepViewOfId(URL_KEY, 'old-sup');
    assert.equal(view.storedState, 'working', 'the step resumed');
  });

  test('a stage-kind follow-up (followUpTo set) on the ticket is not a root run: it closes nothing', async () => {
    await seedHistory([...lin4647Docs(), workerDoc('older-impl', null, { dispatched: ago(300), reportsTo: null, sessionId: null, feedback: [marker('older-impl', 290, '[done] built')] })]);
    await addAndTake({ kind: 'implementation', promptName: 'implementation', issueIdentifier: TICKET, followUpTo: 'older-impl' });
    await assertUntouched();
  });

  test('a waiting step on another ticket is untouched', async () => {
    await seedHistory(lin4647Docs());
    await addAndTake(freshKickoff('LIN-9999'));
    await assertUntouched();
  });

  test('a waiting step in another urlKey is untouched', async () => {
    await seedHistory(lin4647Docs({ urlKey: OTHER_KEY }));
    await addAndTake(freshKickoff());
    for (const id of OLD_OPEN_ROWS) {
      const d = await history.findOne({ _id: id, urlKey: OTHER_KEY });
      assert.equal(d.bookkeeping, null, `${id}: not stamped`);
      assert.equal(d.stepState, 'waiting', `${id}: still waiting`);
    }
  });

  test('an epic supervisor waiting via a wake filed under the ticket is untouched (a step\'s ticket is its root row\'s)', async () => {
    const epic = [
      supervisorDoc('epic-sup', { issue: 'LIN-4665', dispatched: ago(240), feedback: [progress('epic-sup', 239, 'Planning the epic')] }),
      workerDoc('epic-child', 'epic-sup', { kind: 'autopilot', dispatched: ago(230), feedback: [progress('epic-child', 225), marker('epic-child', 150, '[done] child finished')] }),
      // The wake carries the child's ticket under the supervisor's step (lib/dispatch-wake.js).
      wakeDoc('epic-wake', 'epic-sup', { dispatched: ago(149), feedback: [progress('epic-sup', 148), marker('epic-sup', 120, BLOCKED_TEXT)] })
    ];
    await seedHistory(epic);
    for (const id of ['epic-sup', 'epic-wake']) assert.equal(await storedStateOf(id), 'waiting', `${id}: waiting before (setup check)`);
    await addAndTake(freshKickoff());
    await assertUntouched(['epic-sup', 'epic-wake']);
  });

  test('a supervised re-run under the same supervisor leaves an older worker\'s wait as it is (expected: a sibling never ends a sibling, LIN-1469)', async () => {
    await seedHistory([
      supervisorDoc('sup', { dispatched: ago(240), feedback: [progress('sup', 5, 'watching the workers')] }),
      workerDoc('worker-1', 'sup', { dispatched: ago(200), feedback: [progress('worker-1', 190), marker('worker-1', 120, '[blocked] Which schema do you want?')] })
    ]);
    assert.equal(await storedStateOf('worker-1'), 'waiting', 'setup check');
    await addAndTake({ kind: 'implementation', promptName: 'implementation', issueIdentifier: TICKET, reportsTo: 'sup' });
    await assertUntouched(['worker-1']);
  });
});

// ─── Take is safe ───────────────────────────────────────────────────────────────────────────────────────────────

describe('take is safe: the closer never fails a take', () => {
  test('a take whose closer read throws still returns its item, and the closer did run', async () => {
    await seedHistory(lin4647Docs());
    const realFind = history.find.bind(history);
    let closerReads = 0;
    history.find = (query, ...rest) => {
      if (JSON.stringify(query ?? {}).includes('"stepState":"waiting"')) { closerReads += 1; throw new Error('store down (test)'); }
      return realFind(query, ...rest);
    };
    try {
      const added = await store.addItem(URL_KEY, { prompt: 'go', target: 'cli', ...freshKickoff() });
      const taken = await store.takeItem(added._id, URL_KEY);
      assert.equal(taken?.id, added._id, 'the take returned its item');
      assert.ok(closerReads > 0, 'the take-time closer read the waiting steps (and that read threw)');
    } finally {
      history.find = realFind;
    }
    await assertUntouched();
  });

  test('a take whose closer write throws still returns its item', async () => {
    await seedHistory(lin4647Docs());
    let closerCalls = 0;
    store.closeLineageRows = async () => { closerCalls += 1; throw new Error('closeRows fault (test)'); };
    const added = await store.addItem(URL_KEY, { prompt: 'go', target: 'cli', ...freshKickoff() });
    const taken = await store.takeItem(added._id, URL_KEY);
    assert.equal(taken?.id, added._id, 'the take returned its item');
    assert.ok(closerCalls > 0, 'the take-time closer was called (and threw)');
  });
});

// ─── Answer after the stamp ─────────────────────────────────────────────────────────────────────────────────────

describe('answer after the stamp', () => {
  test('answering the open question on a superseded run stands the decision and sends one forced follow-up to the old tail', async () => {
    await seedHistory(lin4647Docs());
    const q = await askQuestionOf('old-sup');
    await addAndTake(freshKickoff());
    for (const id of OLD_OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: stamped before the answer`);

    const enqueueCalls = [];
    const service = createQuestionAnswers({
      recordsStore: records, writes, dispatchStore: store, now: () => new Date(),
      enqueueResume: async (args) => {
        enqueueCalls.push(args);
        await queue.insertOne({ _id: `fu-${enqueueCalls.length}`, urlKey: URL_KEY, followUpTo: args.followUpTo, stepId: 'old-sup', prompt: args.prompt, feedback: [], status: 'queued', dispatchedAt: new Date(), target: 'cli', expiresAt: new Date('2099-01-01T00:00:00.000Z') });
        return { status: 200, body: { queued: true, itemId: `fu-${enqueueCalls.length}` } };
      }
    });
    const out = await service.answer({ urlKey: URL_KEY, questionId: q, option: 'carry on', words: 'It merged; carry on.', by: `person:${OWNER}`, dispatchedBy: OWNER });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.resumed, true, 'the old run was resumed');
    assert.equal(enqueueCalls.length, 1, 'one follow-up');
    assert.equal(enqueueCalls[0].followUpTo, 'old-wake-2', 'to the old tail');
    assert.equal(enqueueCalls[0].force, true, 'forced: the tail\'s step has ended (superseded)');
    const decision = await records.current(URL_KEY, fixedIdOf('decision', q, 'answer'));
    assert.equal(decision?.fields?.answer, 'carry on', 'the decision stands');
    assert.equal((await records.current(URL_KEY, q)).state, 'answered');
  });
});

// ─── The old run's records (beat 2): the run ends through the onClosed seam; what it carried stays for its successor ──

describe('the old run\'s records after the takeover (the real run-records seam)', () => {
  test('the old run ends aborted, its open question stays open, and a person finding its brief carried stays open for the new run\'s brief', async (t) => {
    const { createRunRecords } = await import('../../lib/run-records.js');
    const { configureCommentIngest } = await import('../../lib/comment-ingest.js');
    const { composeRunBrief } = await import('../../lib/records/run-brief.js');
    const taskOfTicket = async (urlKey, ticket) => records.ensureTask(urlKey, { identifier: ticket, title: ticket }, { by: 'autopilot' });
    store.runRecords = createRunRecords({ recordsStore: records, taskOfTicket, readRow: (u, id) => store.rowForRunRecords(u, id) });
    configureCommentIngest({ writes, listPeople: async () => PEOPLE, cutoffOf: async () => null, ledger: { has: async () => false, record: async () => {} }, taskForTicket: async (u, ticket) => (await taskOfTicket(u, ticket)).id, taskOfTicket: async (u, ticket) => (await taskOfTicket(u, ticket)).id });
    t.after(() => configureCommentIngest(null));

    // The old run as it ran: taken (its run opened), briefed (the brief carried the person's finding), then blocked.
    // Its wakes carry its run (`passId`), as a wake minted under it does.
    await seedHistory(lin4647Docs().map(d => (d.kind === 'wake' ? { ...d, passId: 'old-sup' } : d)));
    await store.runRecords.onTaken(await doc('old-sup'));
    const taskId = (await taskOfTicket(URL_KEY, TICKET)).id;
    const finding = await writes.add({ urlKey: URL_KEY, kind: 'finding', input: { says: 'Keep the old flag.', to: taskId, in: taskId }, by: `person:${OWNER}`, via: 'comment', fixedId: fixedIdOf('finding', 'comment', 'c-4670'), at: ago(200).toISOString() });
    assert.ok(finding.record, `finding refused: ${JSON.stringify(finding.problems)}`);
    const oldBrief = await composeRunBrief({ store: records, urlKey: URL_KEY, runId: 'old-sup' });
    assert.ok(oldBrief.carries?.includes(finding.record.id), 'setup: the old run\'s brief carried the finding');
    const q = await askQuestionOf('old-sup');

    const fresh = await addAndTake(freshKickoff());
    for (const id of OLD_OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: stamped`);

    assert.equal((await records.run(URL_KEY, 'old-sup'))?.state, 'aborted', 'the old run ended through onClosed (aborted)');
    assert.equal((await records.run(URL_KEY, fresh.id))?.state, 'open', 'the new run is open');
    assert.equal((await records.current(URL_KEY, q)).state, 'open', 'the old run\'s question stays open');
    assert.equal((await records.current(URL_KEY, finding.record.id)).state, 'open', 'a superseded run did not act on what it carried: the finding stays open');
    const newBrief = await composeRunBrief({ store: records, urlKey: URL_KEY, runId: fresh.id });
    assert.ok(newBrief.carries?.includes(finding.record.id), 'the new run\'s brief carries the person\'s finding');
  });
});

describe('a later resume of the superseded run (the run page does not contradict it)', () => {
  test('answering after the takeover resumes the old run: its run record reopens and the run page reads it working, not closed', async () => {
    const { createRunRecords } = await import('../../lib/run-records.js');
    const { getRunsForIssues } = await import('../../lib/pipeline-loops.js');
    const { buildRunViewOverRecords } = await import('../../lib/run-view.js');
    const { renderRunTimesBody, renderRunStatusPill } = await import('../../lib/render-run-steps.js');
    const taskOfTicket = async (urlKey, ticket) => records.ensureTask(urlKey, { identifier: ticket, title: ticket }, { by: 'autopilot' });
    store.runRecords = createRunRecords({ recordsStore: records, taskOfTicket, readRow: (u, id) => store.rowForRunRecords(u, id) });

    await seedHistory(lin4647Docs().map(d => (d.kind === 'wake' ? { ...d, passId: 'old-sup' } : d)));
    await store.runRecords.onTaken(await doc('old-sup'));
    const q = await askQuestionOf('old-sup');
    await addAndTake(freshKickoff());
    assert.equal((await records.run(URL_KEY, 'old-sup'))?.state, 'aborted', 'setup: the takeover ended the old run');

    // The run page right after the takeover: the old run's newest delivery reads closed and stopped, never waiting.
    const viewOf = async () => {
      const runs = await getRunsForIssues(URL_KEY, deps(), [TICKET]);
      const run = runs.find(r => r.runId === 'old-sup');
      assert.ok(run, `the run page has old-sup (runs: ${runs.map(r => r.runId)})`);
      return { run, view: buildRunViewOverRecords(run, { now: new Date(), records: [] }) };
    };
    const closed = await viewOf();
    const tail = closed.run.loops.find(l => l.loopId === 'old-wake-2');
    assert.match(renderRunTimesBody(tail), /closed /, 'the tail says closed');
    assert.doesNotMatch(renderRunStatusPill(tail), /needs you|waiting/i, 'the tail\'s pill does not say it waits');
    assert.notEqual(closed.view.runState, 'waiting');

    // The answer resumes it: the follow-up goes to the old tail, forced, and is taken in the old run.
    const resumeIds = [];
    const service = createQuestionAnswers({
      recordsStore: records, writes, dispatchStore: store, now: () => new Date(),
      enqueueResume: async (args) => {
        const row = await store.addItem(URL_KEY, { prompt: args.prompt, target: args.target, kind: 'custom', promptName: 'resume', issueIdentifier: TICKET, followUpTo: args.followUpTo, stepId: 'old-sup', force: args.force }, { passId: args.runId });
        resumeIds.push(row._id);
        return { status: 200, body: { queued: true, itemId: row._id } };
      }
    });
    const out = await service.answer({ urlKey: URL_KEY, questionId: q, option: 'carry on', words: 'It merged; carry on.', by: `person:${OWNER}`, dispatchedBy: OWNER });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(resumeIds.length, 1, 'one follow-up');
    const resumed = await store.takeItem(resumeIds[0], URL_KEY);
    assert.ok(resumed, 'the resume was taken');

    assert.equal((await records.run(URL_KEY, 'old-sup'))?.state, 'open', 'the resume reopened the old run');
    const after = await viewOf();
    assert.equal(after.view.runState, 'working', 'the run page reads the resumed run working');
    const newest = after.run.loops.find(l => l.loopId === resumed.id);
    assert.doesNotMatch(renderRunTimesBody(newest), /closed /, 'the resumed delivery is not shown closed');
    for (const id of OLD_OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: its stamp stays (history), the step reads by its newest delivery`);
  });
});

describe('answer after the stamp, through the route and the real factory (beat 4)', () => {
  test('a superseded run\'s question is answered over HTTP: 200, the decision stands, ONE forced follow-up to the old tail, no RUN_STOPPED', async (t) => {
    const { createQuestionAnswerRoutes } = await import('../../routes/question-answers.js');
    const { createDispatchItem } = await import('../../lib/dispatch-factory.js');
    await seedHistory(lin4647Docs().map(d => (d.kind === 'wake' ? { ...d, passId: 'old-sup' } : d)));
    const q = await askQuestionOf('old-sup');
    // The fresh kickoff, through the real factory and the store's take: the take-time closer supersedes the old run.
    const kick = await createDispatchItem({
      store, urlKey: URL_KEY, kind: 'autopilot', prompt: 'Pick the ticket up again.', applyDefaultHarness: false,
      fields: { promptName: 'autopilot', issueIdentifier: TICKET, target: 'cli' }, finalizePrompt: async () => ({ prompt: 'Pick the ticket up again.' })
    });
    assert.ok(await store.takeItem(kick._id, URL_KEY), 'the kickoff was taken');
    for (const id of OLD_OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'superseded', `${id}: superseded before the answer`);
    assert.equal(await store.isRunStopped(URL_KEY, 'old-sup'), false, 'a superseded run is closed, not stopped');

    const app = express();
    app.use(express.json());
    app.use(createQuestionAnswerRoutes({
      workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: URL_KEY, id: 'ws-4670' }; req.session = { accountId: OWNER, workspaces: [] }; next(); },
      recordsStore: records,
      dispatchQueueStore: store,
      workspacePreferencesStore: null,
      proxyTokenStore: { async createToken() { return { token: 'minted' }; } },
      workspaceOwnerCheck: async ({ accountId }) => ({ status: accountId === OWNER ? 'owner' : 'not-owner' })
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/workspace/${URL_KEY}/questions/${q}/answer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ option: 'carry on', words: 'It merged; carry on.' })
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.resumed, true, 'the superseded run is resumed');
    const follow = [...await queue.find({ urlKey: URL_KEY }).toArray(), ...await history.find({ urlKey: URL_KEY }).toArray()].filter(r => r.followUpTo === 'old-wake-2');
    assert.equal(follow.length, 1, 'exactly one follow-up, to the old tail');
    assert.equal(follow[0].force, true, 'forced: the tail\'s step ended (superseded)');
    assert.equal((await records.current(URL_KEY, fixedIdOf('decision', q, 'answer')))?.fields?.answer, 'carry on', 'the decision stands');
    assert.equal((await records.current(URL_KEY, q)).state, 'answered');
  });
});
