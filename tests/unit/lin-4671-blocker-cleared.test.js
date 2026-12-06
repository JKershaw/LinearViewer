// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4671 (piece 2 of LIN-4665, plan-887b8efd): a Harbour write that makes the last tracker-declared blocker of a
 * ticket terminal ends that ticket's wait.
 *
 * When the written ticket B is terminal, the ticket-write closer (`createOnTicketWrite`, lib/ticket-close-closer.js)
 * reads, through the seam's relations reader, the tickets B blocks; for each such ticket C with a stored-`waiting` step
 * whose every declared blocker is terminal and whose task holds no open question, C's waiting steps are stamped closed
 * `blocker-cleared` (`closeBlockerClearedSteps`, lib/dispatch-store.js). Every "needs you" surface reads the stored step
 * state, so C's old run stops saying it waits.
 *
 * Real store, real engine: a `DispatchQueueStore` over a MangoDB tmpdir (the closer's filter needs the real engine), the
 * rows of LIN-4647's shape (tests/fixtures/lin-4670-takeover-scenario.js) filed on ticket C, their step values stored by
 * the rule, as a live store holds them. The tracker is a fake `relations()` read.
 *
 * Witnesses:
 *   - C blocked by B and D: B's terminal write leaves C waiting; D's then closes it `blocker-cleared`, on every surface
 *     (proxy list, task page sessions/check-ins/header, Runs card, runIsWaiting, Live Console);
 *   - C with an open question does not close;
 *   - a provider without relations reads and closes nothing; a failing relations read changes nothing and throws nothing;
 *   - a written terminal ticket with no waiting step on another ticket makes no relations read;
 *   - a cut-short (truncated) or unreadable read of C, an unknown blocker state, and a non-terminal write all leave C waiting;
 *   - the read cap: past `BLOCKED_TICKET_READ_CAP` blocked waiting tickets, the rest stay waiting, unread;
 *   - the encodings: Linear/Jira `blocks` both ways, Local's outgoing `blocked-by`.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4671-blocker-cleared.test.js
 */
process.env.NODE_ENV = 'test';

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { createRecordWrites } from '../../lib/records/writes.js';
import { isTerminalState } from '../../lib/providers/state-map.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { createLiveConsoleRoutes } from '../../routes/live-console.js';
import { getLoopsForIssue, getRunsForWorkspace } from '../../lib/pipeline-loops.js';
import { buildTaskPageModel } from '../../lib/task-page-loader.js';
import { enrichLoop } from '../../lib/run-loop-state.js';
import { deriveRunWaiting } from '../../routes/dashboard-run-state.js';
import { buildRunPayload } from '../../routes/dashboard-feed.js';
import { runIsWaiting } from '../../lib/run-view.js';
import { computeSupersededLoopIds } from '../../lib/loop-supersede.js';
import {
  createOnTicketWrite, clearBlockedTickets, relationsReaderFor, ticketsBlockedBy, blockersOf, BLOCKED_TICKET_READ_CAP
} from '../../lib/ticket-close-closer.js';
import { lin4647Docs, seedHistory, OWNER } from '../fixtures/lin-4670-takeover-scenario.js';

const URL_KEY = 'lin-4671';
const C = 'LIN-C';
const PEOPLE = [{ accountId: OWNER, name: 'Owner' }];
const OPEN_ROWS = ['old-sup', 'old-wake-2'];

const harness = createMangoTmpdir('lin-4671-blocker-');
let db, store, history, records, writes;

before(() => harness.connect());
after(() => harness.close());

beforeEach(async () => {
  db = harness.freshDb();
  history = db.collection('dispatch-history');
  store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
  store._notifyWriteForDoc = () => {};
  await db.collection(RECORDS_COLLECTION).createIndex({ urlKey: 1, id: 1, v: 1 }, { unique: true });
  records = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
  writes = createRecordWrites({ recordsStore: records, isTerminalState, readTicket: null, askedText: () => '', stageKinds: ['implementation'], listPeople: async () => PEOPLE });
});

// ─── The tracker (a fake `relations()` read, Linear's encoding) ─────────────────────────────────────────────────

const ref = (identifier, type) => ({ id: `id-${identifier}`, identifier, title: identifier, state: { name: type, type } });

/**
 * A tracker of `blocks` relations and ticket states. `relations(issue)` answers in the provider shape: an outgoing
 * `blocks` on the blocker, an inverse `blocks` on the blocked ticket. Every read is logged.
 */
function tracker({ blocks = [], states = {} } = {}) {
  const reads = [];
  const st = { ...states };
  // A read by id (`id-<identifier>`, as the write's payload carries it) or by identifier, as a provider answers both.
  const relations = (asked) => { const issue = String(asked).replace(/^id-/, ''); return {
    trashed: false,
    relations: { nodes: blocks.filter(([from]) => from === issue).map(([, to]) => ({ id: `${issue}>${to}`, type: 'blocks', relatedIssue: ref(to, st[to] ?? 'started') })) },
    inverseRelations: { nodes: blocks.filter(([, to]) => to === issue).map(([from]) => ({ id: `${from}>${issue}`, type: 'blocks', issue: ref(from, st[from] ?? 'started') })) }
  }; };
  const readRelations = async (issue) => { reads.push(String(issue).replace(/^id-/, '')); return relations(issue); };
  return { reads, states: st, readRelations, relations };
}

const closer = () => createOnTicketWrite({ dispatchStore: store, recordsStore: records, sessionsFeedCache: null, agentStatusStore: { listStatus: async () => ({ items: [], total: 0 }) } });
/** The write that makes `issue` terminal, as a seam passes it. */
async function writeTerminal(on, t, issue, type = 'completed') {
  t.states[issue] = type;
  return on({ urlKey: URL_KEY, written: { id: `id-${issue}`, identifier: issue, state: { type } }, readRelations: t.readRelations });
}

const doc = (id) => history.findOne({ _id: id });
async function storedStateOf(id) { return (await doc(id))?.stepState ?? null; }
async function stampOf(id) { return (await doc(id))?.bookkeeping ?? null; }
const seedC = (issue = C) => seedHistory(history, lin4647Docs({ urlKey: URL_KEY, issue }));
async function assertStillWaiting(why) {
  for (const id of OPEN_ROWS) {
    assert.equal(await stampOf(id), null, `${id}: no stamp (${why})`);
    assert.equal(await storedStateOf(id), 'waiting', `${id}: still stored waiting (${why})`);
  }
}

async function askOpenQuestion(ticket = C) {
  const made = await records.ensureTask(URL_KEY, { identifier: ticket, title: ticket }, { by: 'autopilot' });
  assert.ok(made.id, `task refused: ${JSON.stringify(made)}`);
  const snap = await writes.add({
    urlKey: URL_KEY, kind: 'question', by: 'autopilot', pass: 'old-sup',
    input: { asks: 'Merge PR #2580 first, or carry on without it?', options: ['wait', 'carry on'], recommended: 'wait', 'if-unanswered': 'wait', to: `person:${OWNER}`, in: made.id }
  });
  assert.ok(snap.record, `question refused: ${JSON.stringify(snap.problems)}`);
  return snap.record.id;
}

// ─── Surfaces (as tests/unit/lin-4670-superseded-wait.test.js reads them) ─────────────────────────────────────────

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

/** What each "needs you" surface says waits, over the store as it stands. */
async function waits() {
  const proxy = await call(proxyApp(), '/api/proxy/dispatch?limit=100');
  assert.equal(proxy.status, 200, `proxy answered ${proxy.status}: ${JSON.stringify(proxy.body)}`);
  const loops = await getLoopsForIssue(URL_KEY, C, { ...deps(), horizon: 'all', noPrompt: true, steps: true });
  const model = buildTaskPageModel({ identifier: C, loops, enrichLoop, deriveRunWaiting, now: new Date() });
  const superseded = computeSupersededLoopIds(loops);
  const cards = new Map();
  for (const run of await getRunsForWorkspace(URL_KEY, { ...deps(), lean: true })) cards.set(run.runId, buildRunPayload(run, { urlKey: URL_KEY, name: URL_KEY }));
  const live = await call(liveApp(), `/workspace/${URL_KEY}/api/live-console/events`);
  assert.equal(live.status, 200, `live console answered ${live.status}: ${JSON.stringify(live.body)}`);
  return {
    proxy: new Map(proxy.body.items.map(i => [i.id, i])),
    seen: {
      proxyWaiting: proxy.body.items.filter(i => i.stepState === 'waiting').map(i => i.id).sort(),
      taskSessionsWaiting: model.attempts.filter(a => a.state === 'waiting').map(a => a.loopId).sort(),
      taskCheckInsWaiting: model.stages.flatMap(st => st.checkIns).filter(c => c.state === 'waiting').map(c => c.loopId).sort(),
      taskWaitingFor: model.waitingFor,
      headerSaysWaiting: /Waiting for PR #2580/.test(model.sentence || ''),
      runsCardWaiting: cards.get('old-sup')?.waiting ?? 'no card for old-sup',
      runIsWaiting: loops.filter(l => runIsWaiting(l, superseded)).map(l => l.loopId).sort(),
      liveConsoleWaiting: [...new Set((live.body.events || []).filter(e => /is waiting on you/.test(e.summary || '')).map(e => e.loopId))].sort()
    }
  };
}

// ─── The rule ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('the last declared blocker\'s terminal write ends the blocked ticket\'s wait, on every "needs you" surface', () => {
  test('C blocked by B and D: B\'s write leaves C waiting; D\'s write then closes it blocker-cleared everywhere', async () => {
    await seedC();
    const before = await waits();
    assert.ok(before.seen.proxyWaiting.length > 0 && before.seen.runsCardWaiting === true && before.seen.taskSessionsWaiting.length > 0,
      `setup: C's old run waits on the surfaces: ${JSON.stringify(before.seen)}`);

    const t = tracker({ blocks: [['LIN-B', C], ['LIN-D', C]] });
    const on = closer();
    const first = await writeTerminal(on, t, 'LIN-B');
    assert.deepEqual(first.blockerCleared.held, [{ ticket: C, why: 'blocker-open' }], 'D is still open');
    await assertStillWaiting('a blocker remains');
    assert.deepEqual((await waits()).seen, before.seen, 'every surface still says C waits');

    const second = await writeTerminal(on, t, 'LIN-D', 'canceled');
    assert.deepEqual(second.blockerCleared.cleared, [C]);
    assert.equal(second.blockerCleared.closedRows, OPEN_ROWS.length);
    for (const id of OPEN_ROWS) {
      const stamp = await stampOf(id);
      assert.equal(stamp?.reason, 'blocker-cleared', `${id}: reason`);
      assert.equal(stamp?.by, 'blocker-closer', `${id}: stamped by the closer`);
    }
    for (const id of ['old-survey', 'old-build']) assert.equal(await stampOf(id), null, `${id}: a row with its own [done] is not stamped`);
    assert.equal((await stampOf('old-wake-1'))?.reason, 'handed-on', 'an existing stamp is kept');

    const after = await waits();
    for (const id of OPEN_ROWS) {
      assert.equal(after.proxy.get(id).status, 'closed', `${id}: proxy status`);
      assert.equal(after.proxy.get(id).closedReason, 'blocker-cleared', `${id}: proxy closedReason`);
    }
    assert.deepEqual(after.seen, {
      proxyWaiting: [], taskSessionsWaiting: [], taskCheckInsWaiting: [], taskWaitingFor: null, headerSaysWaiting: false,
      runsCardWaiting: false, runIsWaiting: [], liveConsoleWaiting: []
    });
  });

  test('a ticket with a single blocker clears on that blocker\'s write; a Local-style outgoing blocked-by reads the same', async () => {
    await seedC();
    const reads = [];
    // Local stores "C blocked-by B" as an outgoing relation on C: on B it is an inverse `blocked-by`.
    const local = {
      'LIN-B': { trashed: false, relations: { nodes: [] }, inverseRelations: { nodes: [{ type: 'blocked-by', issue: ref(C, 'started') }] } },
      [C]: { trashed: false, relations: { nodes: [{ type: 'blocked-by', relatedIssue: ref('LIN-B', 'completed') }] }, inverseRelations: { nodes: [] } }
    };
    const out = await closer()({ urlKey: URL_KEY, written: { identifier: 'LIN-B', state: { type: 'completed' } }, readRelations: async (i) => { reads.push(i); return local[i] ?? null; } });
    assert.deepEqual(out.blockerCleared.cleared, [C]);
    assert.deepEqual(reads, ['LIN-B', C]);
    for (const id of OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'blocker-cleared');
  });

  test('the written blocker B counts as terminal whatever a lagging read of C still says of it', async () => {
    await seedC();
    // The tracker has not caught up: it keeps B `started` in C's relations while the write's payload says `completed`.
    const t = tracker({ blocks: [['LIN-B', C]], states: { 'LIN-B': 'started' } });
    const out = await closer()({ urlKey: URL_KEY, written: { id: 'id-LIN-B', identifier: 'LIN-B', state: { type: 'completed' } }, readRelations: t.readRelations });
    assert.equal(t.states['LIN-B'], 'started', 'setup: the tracker still reads B as started');
    assert.deepEqual(out.blockerCleared.cleared, [C]);
    for (const id of OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'blocker-cleared', `${id}: closed on the write's word, not the lagging read`);
  });

  test('C with an open question on its task does not close', async () => {
    await seedC();
    await askOpenQuestion();
    const t = tracker({ blocks: [['LIN-B', C]] });
    const out = await writeTerminal(closer(), t, 'LIN-B');
    assert.deepEqual(out.blockerCleared.held, [{ ticket: C, why: 'open-question' }]);
    await assertStillWaiting('an open question');
  });

  test('a provider without relations reads and closes nothing (the seam passes no reader)', async () => {
    await seedC();
    const provider = { supports: (m) => m !== 'relations', relations: async () => { throw new Error('never called'); } };
    const readRelations = relationsReaderFor(provider, 'scope');
    assert.equal(readRelations, null);
    const out = await closer()({ urlKey: URL_KEY, written: { identifier: 'LIN-B', state: { type: 'completed' } }, readRelations });
    assert.deepEqual(out.blockerCleared, { cleared: [], held: [], closedRows: 0, reads: 0, failures: 0 });
    await assertStillWaiting('no relations');
    assert.equal(relationsReaderFor(null, 'scope'), null);
    assert.equal(relationsReaderFor({ supports: () => true }, 'scope'), null, 'no relations method');
  });

  test('a failing relations read changes nothing and throws nothing (B\'s read, then C\'s)', async () => {
    await seedC();
    const logs = [];
    for (const failOn of ['LIN-B', C]) {
      const t = tracker({ blocks: [['LIN-B', C]], states: { 'LIN-B': 'completed' } });
      const readRelations = async (i) => { if (i === failOn) throw new Error(`tracker down on ${i}`); return t.readRelations(i); };
      const out = await clearBlockedTickets({ urlKey: URL_KEY, ticket: { identifier: 'LIN-B', stateType: 'completed' }, readRelations, dispatchStore: store, recordsStore: records, log: (m) => logs.push(m) });
      assert.equal(out.failures, 1, `${failOn}: counted`);
      assert.deepEqual(out.cleared, []);
      await assertStillWaiting(`read of ${failOn} failed`);
    }
    assert.equal(logs.length, 2);
    // Through onTicketWrite, as the seam calls it: resolves, never rejects.
    const out = await closer()({ urlKey: URL_KEY, written: { identifier: 'LIN-B', state: { type: 'completed' } }, readRelations: async () => { throw new Error('down'); } });
    assert.equal(out.blockerCleared.failures, 1);
    await assertStillWaiting('onTicketWrite with a failing read');
  });

  test('a written terminal ticket with no waiting step on another ticket makes no relations read', async () => {
    const t = tracker({ blocks: [['LIN-B', C]] });
    const empty = await writeTerminal(closer(), t, 'LIN-B');
    assert.equal(empty.blockerCleared.reads, 0);
    assert.deepEqual(t.reads, [], 'nothing waits at all: no read');
    // A wait on B itself is B's own (the ticket-closed closer's), not one B unblocks.
    await seedC('LIN-B');
    await writeTerminal(closer(), t, 'LIN-B');
    assert.deepEqual(t.reads, [], 'only B waits: no read');
  });

  test('B blocks nothing that waits: one read of B, none of C, nothing closed', async () => {
    await seedC();
    const t = tracker({ blocks: [['LIN-B', 'LIN-OTHER']] });
    const out = await writeTerminal(closer(), t, 'LIN-B');
    assert.deepEqual(t.reads, ['LIN-B']);
    assert.deepEqual(out.blockerCleared.cleared, []);
    await assertStillWaiting('B blocks another ticket');
  });

  test('a cut-short read of C, an unreadable C, a trashed C and a blocker with no state type all leave C waiting', async () => {
    await seedC();
    const t = tracker({ blocks: [['LIN-B', C]], states: { 'LIN-B': 'completed' } });
    const variants = {
      truncated: (r) => ({ ...r, truncated: { inverseRelations: true } }),
      unread: () => null,
      trashed: (r) => ({ ...r, trashed: true }),
      'blocker-open': (r) => ({ ...r, inverseRelations: { nodes: [...r.inverseRelations.nodes, { type: 'blocks', issue: { identifier: 'LIN-X', state: {} } }] } })
    };
    for (const [why, shape] of Object.entries(variants)) {
      const readRelations = async (i) => (i === C ? shape(t.relations(i)) : t.relations(i));
      const out = await clearBlockedTickets({ urlKey: URL_KEY, ticket: { identifier: 'LIN-B', stateType: 'completed' }, readRelations, dispatchStore: store, recordsStore: records });
      assert.deepEqual(out.held, [{ ticket: C, why }], why);
      await assertStillWaiting(why);
    }
  });

  test('no records store: the question cannot be read, so C stays waiting', async () => {
    await seedC();
    const t = tracker({ blocks: [['LIN-B', C]] });
    const on = createOnTicketWrite({ dispatchStore: store, recordsStore: null, agentStatusStore: { listStatus: async () => ({ items: [], total: 0 }) } });
    const out = await writeTerminal(on, t, 'LIN-B');
    assert.deepEqual(out.blockerCleared.held, [{ ticket: C, why: 'questions-unread' }]);
    await assertStillWaiting('no records store');
  });

  test('a non-terminal write reads nothing; the ticket-closed closer\'s rejection does not stop the clearing and still reaches the caller', async () => {
    await seedC();
    const t = tracker({ blocks: [['LIN-B', C]] });
    assert.equal(await closer()({ urlKey: URL_KEY, written: { identifier: 'LIN-B', state: { type: 'started' } }, readRelations: t.readRelations }), null);
    assert.deepEqual(t.reads, []);
    const rejecting = createOnTicketWrite({ dispatchStore: store, recordsStore: records, closeRows: async () => { throw new Error('closer exploded'); } });
    await assert.rejects(writeTerminal(rejecting, t, 'LIN-B'), /closer exploded/);
    for (const id of OPEN_ROWS) assert.equal((await stampOf(id))?.reason, 'blocker-cleared', `${id}: cleared although the other closer threw`);
  });

  test(`the read cap: past ${BLOCKED_TICKET_READ_CAP} blocked waiting tickets, the rest stay waiting, unread`, async () => {
    const tickets = Array.from({ length: BLOCKED_TICKET_READ_CAP + 2 }, (_, i) => `LIN-C${i}`);
    for (const [i, issue] of tickets.entries()) await seedHistory(history, lin4647Docs({ urlKey: URL_KEY, issue, prefix: `c${i}` }));
    const t = tracker({ blocks: tickets.map(c => ['LIN-B', c]) });
    const logs = [];
    t.states['LIN-B'] = 'completed';
    const out = await clearBlockedTickets({ urlKey: URL_KEY, ticket: { identifier: 'LIN-B', stateType: 'completed' }, readRelations: t.readRelations, dispatchStore: store, recordsStore: records, log: (m) => logs.push(m) });
    assert.equal(out.cleared.length, BLOCKED_TICKET_READ_CAP);
    assert.deepEqual(out.held, tickets.slice(BLOCKED_TICKET_READ_CAP).map(c => ({ ticket: c, why: 'cap' })));
    assert.equal(t.reads.length, 1 + BLOCKED_TICKET_READ_CAP, 'B, then one read per ticket up to the cap');
    assert.match(logs[0], /stay waiting/);
    const last = BLOCKED_TICKET_READ_CAP + 1;
    assert.equal(await storedStateOf(`c${last}-sup`), 'waiting', 'a ticket past the cap stays waiting');
  });
});

describe('the relation encodings', () => {
  test('ticketsBlockedBy and blockersOf read the provider shape and the proxy\'s flat arrays', () => {
    const nested = {
      relations: { nodes: [{ type: 'blocks', relatedIssue: ref('LIN-2', 'started') }, { type: 'related', relatedIssue: ref('LIN-3', 'started') }, { type: 'blocked-by', relatedIssue: ref('LIN-4', 'completed') }] },
      inverseRelations: { nodes: [{ type: 'blocks', issue: ref('LIN-5', 'canceled') }, { type: 'blocked-by', issue: ref('LIN-6', 'started') }, { type: 'duplicate', issue: ref('LIN-7', 'started') }] }
    };
    assert.deepEqual(ticketsBlockedBy(nested), ['LIN-2', 'LIN-6']);
    assert.deepEqual(blockersOf(nested), [{ identifier: 'LIN-5', stateType: 'canceled' }, { identifier: 'LIN-4', stateType: 'completed' }]);
    const flat = { relations: nested.relations.nodes, inverseRelations: nested.inverseRelations.nodes };
    assert.deepEqual(ticketsBlockedBy(flat), ['LIN-2', 'LIN-6']);
    assert.deepEqual(blockersOf(flat), blockersOf(nested));
    assert.deepEqual(ticketsBlockedBy(null), []);
    assert.deepEqual(blockersOf({}), []);
  });

  test('relationsReaderFor reads through the provider with the seam\'s scope', async () => {
    const calls = [];
    const reader = relationsReaderFor({ supports: (m) => m === 'relations', relations: async (scope, id) => { calls.push([scope, id]); return { ok: true }; } }, 'tok');
    assert.deepEqual(await reader('LIN-1'), { ok: true });
    assert.deepEqual(calls, [['tok', 'LIN-1']]);
  });
});
