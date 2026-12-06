// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3365: the false-live-rows instrument. Real MangoDB tmpdir for the history
 * reads; ticket state, loops and decisions are injected.
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { runFalseLiveRows, defaultReadTicketState, createPacedMemoReader } from '../../scripts/false-live-rows.js';
import { runLineageBackfill } from '../../scripts/lineage-close-backfill-lin3365.js';
import { TICKET_CLOSED_GRACE_MS } from '../../lib/lineage-closure.js';
import { AgentStatusStore } from '../../lib/agent-status-store.js';
import { getLoopsForWorkspace } from '../../lib/pipeline-loops.js';
import { closeTicketRows } from '../../lib/ticket-close-closer.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { createRecordWrites } from '../../lib/records/writes.js';
import { isTerminalState } from '../../lib/providers/state-map.js';
import { endOpenQuestionsOfTicket } from '../../lib/records/question-facts.js';

const NOW = Date.UTC(2026, 9, 1);
const ago = (days, min = 0) => new Date(NOW - days * 86400000 + min * 60000);

describe('false-live-rows (LIN-3365)', () => {
  let dbDir, client, store, history, records, writes, counter = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'false-live-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    const db = client.db(`fl_${counter++}`);
    history = db.collection('dispatch-history');
    store = new DispatchQueueStore({ collection: db.collection('dispatch-queue'), historyCollection: history });
    store._notifyWriteForDoc = () => {};
    records = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
    writes = createRecordWrites({ recordsStore: records, isTerminalState, readTicket: null, askedText: () => '', stageKinds: ['implementation'], listPeople: async () => [] });
  });

  const seed = (id, o = {}) => history.insertOne({
    _id: id, urlKey: 'acme', issueIdentifier: 'LIN-1', stepId: 'P', kind: 'implementation', status: 'taken',
    dispatchedAt: ago(2, 1), resolvedAt: ago(2, 2), followUpTo: 'P', feedback: [], bookkeeping: null, ...o
  });
  // LIN-4538: an open question on a task, raised at `at` (default now). The task is made first, as the route makes it.
  const askOpen = async (task, at = new Date()) => {
    const made = await records.ensureTask('acme', { identifier: task, title: task }, { by: 'implementation' });
    assert.ok(made.id, `task refused: ${JSON.stringify(made)}`);
    const snap = await writes.add({
      urlKey: 'acme', kind: 'question', by: 'implementation', at: at.toISOString(),
      input: { asks: 'Which way?', options: ['left', 'right'], recommended: 'left', 'if-unanswered': 'pick left', to: 'project', in: made.id },
    });
    assert.ok(snap.record, `question refused: ${JSON.stringify(snap.problems)}`);
    return snap.record.id;
  };
  // LIN-4623: the Loop carries its step (lib/pipeline-loops.js `_stepFields`): a blocked step with no recorded activity.
  const blockedLoop = (loopId, issueIdentifier) => ({ loopId, issueIdentifier, terminalStatus: null, wakeMarker: 'blocked', agentState: null, historyStatus: 'taken', source: 'history', bookkeeping: null,
    stepState: 'waiting', storedStepState: 'waiting', stepStatus: 'blocked', stepLastActivityAt: null });
  const termTicket = { issueId: 'iid', stateType: 'completed' };
  const run = (o = {}) => runFalseLiveRows({
    dispatchStore: store, recordsStore: records, urlKeys: ['acme'], now: NOW,
    readLoops: async () => [], readTicketState: async () => null, readTicketBlockers: async () => null, ...o
  });
  const w = (r) => r.perWorkspace[0];

  async function lineageFixture() {
    await seed('P', { followUpTo: null, dispatchedAt: ago(2), resolvedAt: ago(2), feedback: [{ message: '[done] ok', timestamp: ago(2, 30), stepId: 'P' }] });
    await seed('beat');                                      // clause 2
    await seed('queued-busy', { resolvedAt: ago(2, 45) });   // taken after the terminal: NOT counted
    await seed('w-old', { kind: 'wake', stepId: 'R', followUpTo: 'X', dispatchedAt: ago(1, 1), resolvedAt: ago(1, 2), feedback: [{ message: 'hb', timestamp: ago(1, 3), stepId: 'R' }] });
    await seed('w-new', { kind: 'wake', stepId: 'R', followUpTo: 'X', dispatchedAt: ago(1, 10), resolvedAt: ago(1, 11), feedback: [{ message: 'hb', timestamp: ago(1, 12), stepId: 'R' }] }); // clause 1: w-old
    await seed('w-pre', { kind: 'wake', stepId: 'S', followUpTo: 'X', dispatchedAt: ago(1, 1), resolvedAt: ago(1, 2) });
    await seed('w-succ-unposted', { kind: 'wake', stepId: 'S', followUpTo: 'X', dispatchedAt: ago(1, 10), resolvedAt: ago(1, 11) }); // pre-first-heartbeat: not clause 1
    await seed('beat-inflight', { stepId: 'T', followUpTo: null, dispatchedAt: ago(1, 1), resolvedAt: ago(1, 2) });
    await seed('beat-later', { stepId: 'T', followUpTo: 'beat-inflight', dispatchedAt: ago(1, 10), resolvedAt: ago(1, 11) }); // informational
  }

  test('clauses 1 and 2 flag their rows; queued-busy, pre-heartbeat successor and in-flight non-wake rows are not counted; headline puts unknown first', async () => {
    await lineageFixture();
    const r = await run();
    assert.equal(w(r).clause1, 1);
    assert.equal(w(r).clause2, 1);
    assert.equal(w(r).informational, 1);
    assert.match(r.report.split('\n')[0], /^# False live rows — unknown: 0 \| false-live: 2 \(c1 1, c2 1, c3 0, c4 0, c8 0\)/);
  });

  test('clause 3 flags blocked/silent rows on a terminal ticket (canceled and duplicate included); a row quiet less than the grace and an open ticket are not counted', async () => {
    const states = {
      'LIN-OLD': termTicket,
      'LIN-CXL': { issueId: 'i2', stateType: 'canceled' },
      'LIN-DUP': { issueId: 'i3', stateType: 'duplicate' },
      'LIN-FRESH': termTicket,
      'LIN-OPEN': { issueId: 'i4', stateType: 'started' }
    };
    const r = await run({
      readLoops: async () => [
        blockedLoop('l1', 'LIN-OLD'), blockedLoop('l1b', 'LIN-CXL'), blockedLoop('l1c', 'LIN-DUP'),
        // LIN-4623: the quiet bound reads the step's last activity (`stepLastActivityAt`), the one clock's input.
        { ...blockedLoop('l2', 'LIN-FRESH'), dispatchedAt: new Date(NOW - 1000).toISOString(), stepLastActivityAt: new Date(NOW - 1000).toISOString() },
        blockedLoop('l3', 'LIN-OPEN')
      ],
      readTicketState: async (_k, issue) => states[issue]
    });
    assert.equal(w(r).clause3, 3);
  });

  test('clause 3 mirrors the closer: a blocked row whose lineage asked a question that is now answered is settled, not false-live (LIN-4538)', async () => {
    // The question records `run` = the asking run; with no run record its lineage is that run id, the loop's lineageId ?? loopId.
    const askFrom = async (task, run) => {
      const made = await records.ensureTask('acme', { identifier: task, title: task }, { by: 'implementation' });
      assert.ok(made.id, `task refused: ${JSON.stringify(made)}`);
      const snap = await writes.add({
        urlKey: 'acme', kind: 'question', by: 'implementation', pass: run, at: new Date(NOW - 3 * TICKET_CLOSED_GRACE_MS).toISOString(),
        input: { asks: 'Which way?', options: ['left', 'right'], recommended: 'left', 'if-unanswered': 'pick left', to: 'project', in: made.id },
      });
      assert.ok(snap.record, `question refused: ${JSON.stringify(snap.problems)}`);
      return snap.record.id;
    };
    const answered = await askFrom('LIN-ANS', 'l-answered');
    await records.end('acme', answered, { state: 'answered', reason: 'answered by decision-z' }, { by: 'person:acct-owner' });
    await askFrom('LIN-NONE', 'l-other'); // an unrelated lineage's question: the control, it does not settle l-none
    const r = await run({
      readLoops: async () => [blockedLoop('l-answered', 'LIN-ANS'), blockedLoop('l-none', 'LIN-NONE')],
      readTicketState: async () => termTicket
    });
    assert.equal(w(r).clause3, 1, 'only the loop with no settled question is counted');
  });

  test('clause 4 flags an open question on a terminal ticket, raised past the grace; a question on an open ticket is not counted', async () => {
    await askOpen('LIN-OLD', ago(0, -60));
    await askOpen('LIN-OPEN', ago(0, -60));
    const r = await run({
      readTicketState: async (_k, issue) => (issue === 'LIN-OLD' ? termTicket : { issueId: 'x', stateType: 'started' })
    });
    assert.equal(w(r).clause4, 1);
  });

  test('a question raised less than the grace before the run is not clause 4 (it may still be live); an ended question is not open', async () => {
    const q = await askOpen('LIN-DONE', new Date(NOW - 1000));
    const answered = await askOpen('LIN-DONE', new Date(NOW - 3 * TICKET_CLOSED_GRACE_MS));
    await records.end('acme', answered, { state: 'answered', reason: 'answered by decision-z' }, { by: 'person:acct-owner' });
    const r = await run({ readTicketState: async () => termTicket });
    assert.equal(w(r).clause4, 0, `${q} is fresh and ${answered} is answered`);
  });

  test('writer/measurer tie: the closer takes clauses 3 and 4 from N to 0, with 0 false closes', async () => {
    const agentStatusStore = new AgentStatusStore({ collection: client.db('fl_status').collection('s') });
    const mins = (m) => new Date(Date.now() - m * 60000);
    await history.insertOne({ _id: 'b1', urlKey: 'acme', issueIdentifier: 'LIN-1', issueId: 'iid-1', stepId: 'b1', kind: 'implementation', status: 'taken', dispatchedAt: mins(300), resolvedAt: mins(299), bookkeeping: null, feedback: [
      { message: '[blocked] waiting', timestamp: mins(280) }] });
    await askOpen('LIN-1', mins(290));
    const readLoops = () => getLoopsForWorkspace('acme', { lean: true, steps: true, dispatchStore: store, agentStatusStore }); // LIN-4623: the step view the closer reads, as the script's own read
    const readTicketState = async () => ({ issueId: 'iid-1', stateType: 'completed' });
    const now = Date.now();
    const before = await runFalseLiveRows({ dispatchStore: store, recordsStore: records, urlKeys: ['acme'], now, readLoops, readTicketState });
    assert.equal(w(before).clause3, 1);
    assert.equal(w(before).clause4, 1);
    await closeTicketRows({ urlKey: 'acme', ticket: { issueId: 'iid-1', identifier: 'LIN-1', stateType: 'completed' }, dispatchStore: store, agentStatusStore, now, log: () => {} });
    await endOpenQuestionsOfTicket({ recordsStore: records, writes, urlKey: 'acme', ticket: 'LIN-1' });
    const after = await runFalseLiveRows({ dispatchStore: store, recordsStore: records, urlKeys: ['acme'], now, readLoops, readTicketState });
    assert.equal(w(after).clause3, 0);
    assert.equal(w(after).clause4, 0);
    assert.equal(w(after).falseCloses.reopened.length, 0);
  });

  test('an unreadable ticket is unknown, never false-live, and leads the headline', async () => {
    await askOpen('LIN-Y', ago(0, -60));
    const r = await run({
      readLoops: async () => [blockedLoop('l1', 'LIN-X')],
      readTicketState: async () => null
    });
    assert.equal(w(r).unknown, 2);
    assert.equal(w(r).clause3, 0);
    assert.equal(w(r).clause4, 0);
    assert.match(r.report.split('\n')[0], /unknown: 2 \| false-live: 0/);
  });

  test('false closes: each case is flagged', async () => {
    await seed('P', { followUpTo: null, dispatchedAt: ago(2), resolvedAt: ago(2) });
    await seed('bad-handed', { bookkeeping: { at: ago(1), by: 'x', reason: 'handed-on' }, kind: 'wake' });
    await seed('bad-term', { bookkeeping: { at: ago(1), by: 'x', reason: 'lineage-terminal' }, stepId: 'Q' });
    await seed('reopened', { stepId: 'Z', bookkeeping: { at: ago(1), by: 'x', reason: 'ticket-closed' } });
    // A question the closer ended "ticket closed" on a ticket that is open now (LIN-4538): a false close.
    const closed = await askOpen('LIN-W', ago(1));
    await endOpenQuestionsOfTicket({ recordsStore: records, writes, urlKey: 'acme', ticket: 'LIN-W' });
    const r = await run({ readTicketState: async () => ({ issueId: 'x', stateType: 'started' }) });
    const fc = w(r).falseCloses;
    assert.deepEqual(fc['handed-on'], ['bad-handed']);
    assert.deepEqual(fc['lineage-terminal'], ['bad-term']);
    assert.deepEqual(fc.reopened.sort(), ['reopened', `${closed}:question`].sort());
  });

  test('a correct handed-on / lineage-terminal stamp is not a false close', async () => {
    await seed('P', { followUpTo: null, dispatchedAt: ago(2), resolvedAt: ago(2), feedback: [{ message: '[done] ok', timestamp: ago(2, 30), stepId: 'P' }] });
    await seed('ok-term', { bookkeeping: { at: ago(2, 40), by: 'x', reason: 'lineage-terminal' } });
    const r = await run();
    assert.deepEqual(w(r).falseCloses['lineage-terminal'], []);
  });

  test('LIN-4670: a superseded stamp is false unless a root run on its step\'s ROOT ticket was taken outside the step by the stamp', async () => {
    // Step S (root on LIN-1) stamped superseded after a fresh run on LIN-1 was taken: a correct close.
    await seed('S', { followUpTo: null, stepId: 'S', kind: 'autopilot', dispatchedAt: ago(2), resolvedAt: ago(2), bookkeeping: { at: ago(1, 10), by: 'run-takeover', reason: 'superseded' } });
    await seed('S-wake', { followUpTo: 'S', stepId: 'S', kind: 'wake', dispatchedAt: ago(2, 5), resolvedAt: ago(2, 6), bookkeeping: { at: ago(1, 10), by: 'run-takeover', reason: 'superseded' } });
    await seed('fresh', { followUpTo: null, stepId: 'fresh', kind: 'autopilot', dispatchedAt: ago(1, 9), resolvedAt: ago(1, 9) });
    // Step E (root on the epic) stamped superseded although only its wake sits on LIN-1, under the child's ticket: false.
    await seed('E', { followUpTo: null, stepId: 'E', kind: 'autopilot', issueIdentifier: 'LIN-EPIC', dispatchedAt: ago(2), resolvedAt: ago(2), bookkeeping: { at: ago(1, 10), by: 'run-takeover', reason: 'superseded' } });
    await seed('E-wake', { followUpTo: 'E', stepId: 'E', kind: 'wake', issueIdentifier: 'LIN-1', dispatchedAt: ago(2, 5), resolvedAt: ago(2, 6), bookkeeping: { at: ago(1, 10), by: 'run-takeover', reason: 'superseded' } });
    // Step T (root on LIN-2) stamped superseded with no run ever taken on LIN-2 after it: false.
    await seed('T', { followUpTo: null, stepId: 'T', issueIdentifier: 'LIN-2', dispatchedAt: ago(2), resolvedAt: ago(2), bookkeeping: { at: ago(1, 10), by: 'run-takeover', reason: 'superseded' } });
    // A child that reports to a supervisor is no takeover, even on the ticket.
    await seed('child', { followUpTo: null, stepId: 'child', issueIdentifier: 'LIN-2', reportsTo: 'T', dispatchedAt: ago(1, 9), resolvedAt: ago(1, 9) });
    const r = await run();
    assert.deepEqual(w(r).falseCloses.superseded.sort(), ['E', 'E-wake', 'T']);
    assert.deepEqual(w(r).falseCloses['blocker-cleared'], []);
    assert.match(r.report, /superseded with no root run taken on its ticket 3/);
    assert.match(r.report.split('\n')[0], /false closes: 3/);
  });

  test('LIN-4671: a blocker-cleared stamp is false when its step\'s ROOT ticket still has a declared blocker that is not terminal; counted in the total', async () => {
    const stamp = { at: ago(1, 10), by: 'blocker-closer', reason: 'blocker-cleared' };
    // Step K (root on LIN-1): its blockers all terminal now: a correct close.
    await seed('K', { followUpTo: null, stepId: 'K', kind: 'autopilot', dispatchedAt: ago(2), resolvedAt: ago(2), bookkeeping: stamp });
    // Step F (root on LIN-2): a blocker still open: false, and its wake with it (the wake's own ticket is not read).
    await seed('F', { followUpTo: null, stepId: 'F', kind: 'autopilot', issueIdentifier: 'LIN-2', dispatchedAt: ago(2), resolvedAt: ago(2), bookkeeping: stamp });
    await seed('F-wake', { followUpTo: 'F', stepId: 'F', kind: 'wake', issueIdentifier: 'LIN-1', dispatchedAt: ago(2, 5), resolvedAt: ago(2, 6), bookkeeping: stamp });
    // Step U (root on LIN-3): its blockers cannot be read: unknown, never false.
    await seed('U', { followUpTo: null, stepId: 'U', kind: 'autopilot', issueIdentifier: 'LIN-3', dispatchedAt: ago(2), resolvedAt: ago(2), bookkeeping: stamp });
    const blockers = {
      'LIN-1': { blockers: [{ identifier: 'LIN-9', stateType: 'completed' }], truncated: false },
      'LIN-2': { blockers: [{ identifier: 'LIN-9', stateType: 'completed' }, { identifier: 'LIN-8', stateType: 'started' }], truncated: false }
    };
    const read = [];
    const r = await run({ readTicketBlockers: async (_k, issue) => { read.push(issue); return blockers[issue] ?? null; } });
    assert.deepEqual(w(r).falseCloses['blocker-cleared'].sort(), ['F', 'F-wake']);
    assert.equal(w(r).unknown, 1, 'the unreadable ticket is unknown');
    assert.deepEqual([...new Set(read)].sort(), ['LIN-1', 'LIN-2', 'LIN-3'], 'read by the ROOT ticket');
    assert.match(r.report, /blocker-cleared with a declared blocker not terminal now \(a blocker reopened since counts too\) 2/);
    assert.match(r.report.split('\n')[0], /false closes: 2/);
  });

  test('LIN-4671: the default blockers reader reads the proxy\'s relations, as the closer reads them; failure is null', async () => {
    const { defaultReadTicketBlockers } = await import('../../scripts/false-live-rows.js');
    const urls = [];
    const fetchImpl = async (url) => { urls.push(url); return { ok: true, status: 200, json: async () => ({ trashed: false, relations: [], inverseRelations: [{ type: 'blocks', issue: { identifier: 'LIN-9', state: { type: 'started' } } }] }) }; };
    const got = await defaultReadTicketBlockers('acme', 'LIN-1', { base: 'http://h', fetchImpl, ticketUrlKey: 'acme' });
    assert.deepEqual(got, { blockers: [{ identifier: 'LIN-9', stateType: 'started' }], truncated: false });
    assert.deepEqual(urls, ['http://h/api/proxy/relations/LIN-1']);
    assert.equal(await defaultReadTicketBlockers('other', 'LIN-1', { base: 'http://h', fetchImpl, ticketUrlKey: 'acme' }), null, 'another workspace is never read');
    assert.equal(await defaultReadTicketBlockers('acme', 'LIN-1', { base: 'http://h', fetchImpl: async () => ({ ok: false, status: 500 }), ticketUrlKey: 'acme' }), null);
  });

  test('LIN-4670: clause 8 counts the rows a fresh root run overtook while they waited, and reads 0 once the backfill stamps them', async () => {
    const S = await import('../fixtures/lin-4670-takeover-scenario.js');
    const { runLineageBackfill } = await import('../../scripts/lineage-close-backfill-lin3365.js');
    await S.seedHistory(history, [...S.lin4647Docs({ urlKey: 'acme' }), S.supervisorDoc('fresh', { urlKey: 'acme', dispatched: S.ago(61) })]);
    const before = await run({ now: Date.now() });
    assert.equal(w(before).clause8, 2);
    assert.match(before.report.split('\n')[0], /\(c1 0, c2 0, c3 0, c4 0, c8 2\)/);
    await runLineageBackfill({ dispatchStore: store, urlKeys: ['acme'], now: Date.now(), execute: true });
    const after = await run({ now: Date.now() });
    assert.equal(w(after).clause8, 0);
    assert.deepEqual(w(after).falseCloses.superseded, [], 'the backfill\'s stamps are correct closes');
  });

  test('after running the backfill on the fixture, clauses 1 and 2 read 0', async () => {
    await lineageFixture();
    const before = await run();
    assert.equal(w(before).clause1 + w(before).clause2, 2);
    await runLineageBackfill({ dispatchStore: store, urlKeys: ['acme'], now: NOW, execute: true });
    const after = await run();
    assert.equal(w(after).clause1, 0);
    assert.equal(w(after).clause2, 0);
  });

  test('is read-only: it writes nothing', async () => {
    await lineageFixture();
    const snap = JSON.stringify(await history.find({}).sort({ _id: 1 }).toArray());
    await run();
    assert.equal(JSON.stringify(await history.find({}).sort({ _id: 1 }).toArray()), snap);
  });

  test('default ticket read: no base or a failing fetch yields null (unknown)', async () => {
    assert.equal(await defaultReadTicketState('acme', 'LIN-1', { base: '' }), null);
    assert.equal(await defaultReadTicketState('acme', 'LIN-1', { base: 'http://x', fetchImpl: async () => { throw new Error('down'); } }), null);
    const fetchImpl = async () => ({ ok: true, json: async () => ({ id: 'iid', state: { type: 'completed' } }) });
    const ok = await defaultReadTicketState('acme', 'LIN-1', { base: 'http://x', fetchImpl, ticketUrlKey: 'acme' });
    assert.equal(ok.stateType, 'completed');
  });

  test('default ticket read is scoped to the passed workspace: any other urlKey (or none) reads unknown, never fetches', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls += 1; return { ok: true, json: async () => ({ state: { type: 'completed' }, completedAt: '2026-09-30T00:00:00Z' }) }; };
    assert.equal(await defaultReadTicketState('other', 'LIN-1', { base: 'http://x', fetchImpl, ticketUrlKey: 'acme' }), null);
    assert.equal(await defaultReadTicketState('acme', 'LIN-1', { base: 'http://x', fetchImpl, ticketUrlKey: undefined }), null);
    assert.equal(calls, 0);
    assert.equal((await defaultReadTicketState('acme', 'LIN-1', { base: 'http://x', fetchImpl, ticketUrlKey: 'acme' })).stateType, 'completed');
    assert.equal(calls, 1);
  });

  test('report says other-workspace tickets read unknown', async () => {
    const r = await run();
    assert.match(r.report, /includes: tickets of any workspace other than --ticket-workspace/);
  });
  describe('paced, retrying ticket reader (LIN-3399)', () => {
    const okRes = { status: 200, ok: true, json: async () => ({ id: 'iid', state: { type: 'completed' } }) };
    const res429 = (retryAfter) => ({ status: 429, ok: false, headers: { get: (h) => (h === 'retry-after' ? retryAfter ?? null : null) }, json: async () => ({}) });
    const opts = (fetchImpl, extra = {}) => ({ base: 'http://x', fetchImpl, ticketUrlKey: 'acme', sleep: async (ms) => { opts.slept.push(ms); }, ...extra });
    beforeEach(() => { opts.slept = []; });

    test('a 429 is retried (honouring Retry-After, else backing off) and then reads the state', async () => {
      const seq = [res429('3'), res429(), okRes];
      let calls = 0;
      const r = await defaultReadTicketState('acme', 'LIN-1', opts(async () => seq[calls++]));
      assert.equal(r.stateType, 'completed');
      assert.equal(calls, 3);
      assert.deepEqual(opts.slept, [3000, 4000]);
    });

    test('exhausted 429 retries still return null (unknown), after maxRetries + 1 fetches', async () => {
      let calls = 0;
      const r = await defaultReadTicketState('acme', 'LIN-1', opts(async () => { calls += 1; return res429(); }, { maxRetries: 2 }));
      assert.equal(r, null);
      assert.equal(calls, 3);
    });

    test('a 404, another non-ok status and a thrown error are NOT retried', async () => {
      for (const impl of [
        async () => ({ status: 404, ok: false }),
        async () => ({ status: 500, ok: false }),
        async () => { throw new Error('down'); }
      ]) {
        let calls = 0;
        const r = await defaultReadTicketState('acme', 'LIN-1', opts(async () => { calls += 1; return impl(); }));
        assert.equal(r, null);
        assert.equal(calls, 1);
      }
      assert.deepEqual(opts.slept, []);
    });

    test('the ticketUrlKey guard still holds with retries enabled', async () => {
      let calls = 0;
      assert.equal(await defaultReadTicketState('other', 'LIN-1', opts(async () => { calls += 1; return okRes; })), null);
      assert.equal(calls, 0);
    });

    test('the paced memo reader reads each ticket once, spaces underlying reads, and memoises null', async () => {
      const reads = [];
      let t = 1000;
      const slept = [];
      const read = createPacedMemoReader(async (k, i) => { reads.push(i); return i === 'LIN-N' ? null : { stateType: 'completed' }; },
        { paceMs: 1100, clock: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } });
      await read('acme', 'LIN-1'); await read('acme', 'LIN-1'); await read('acme', 'LIN-N'); await read('acme', 'LIN-N'); await read('acme', 'LIN-2');
      assert.deepEqual(reads, ['LIN-1', 'LIN-N', 'LIN-2']);
      assert.equal(slept.length, 2);
      assert.ok(slept.every(ms => ms === 1100));
    });

    test('one run reads a ticket once across the clause checks and the false-close checks', async () => {
      await seed('closed', { bookkeeping: { at: ago(1), by: 'ticket-closer', reason: 'ticket-closed' } });
      const seen = [];
      await run({
        readLoops: async () => [blockedLoop('l1', 'LIN-1')],
        readTicketState: async (_k, issue) => { seen.push(issue); return termTicket; }
      });
      assert.deepEqual(seen, ['LIN-1']);
    });
  });
});
