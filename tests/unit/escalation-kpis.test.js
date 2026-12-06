// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/escalation-kpis.js (LIN-1736)
 *
 * Run with: node --test tests/unit/escalation-kpis.test.js
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import { computeEscalationKpis } from '../../lib/escalation-kpis.js';
import { escalationEventsOfQuestions } from '../../lib/escalation-kpis.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { createRecordWrites } from '../../lib/records/writes.js';
import { isTerminalState } from '../../lib/providers/state-map.js';
import { questionFacts, endOpenQuestionsOfTicket, DISMISSED_REASON } from '../../lib/records/question-facts.js';

const NOW = new Date('2026-08-23T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function iso(offsetMsFromNow) {
  return new Date(NOW.getTime() + offsetMsFromNow).toISOString();
}

describe('computeEscalationKpis — empty input', () => {
  test('defaults are all present and zeroed/null, never throws or omits a key', () => {
    const result = computeEscalationKpis({ now: NOW });
    assert.deepStrictEqual(result.escalationRate, { raisedInWindow: 0, perDay: 0, targetPerDay: null, overTarget: null });
    assert.deepStrictEqual(result.timeToResponse, { count: 0, medianMs: null, maxMs: null });
    assert.deepStrictEqual(result.falseEscalation, { dismissed: 0, answered: 0, total: 0, rate: null });
    assert.deepStrictEqual(result.unansweredAge, { count: 0, staleCount: 0, maxAgeMs: 0, staleThresholdMs: DAY_MS });
  });

  test('non-array inputs are tolerated, never throw', () => {
    const result = computeEscalationKpis({ resolvedEvents: null, unansweredRows: undefined, now: NOW });
    assert.strictEqual(result.escalationRate.raisedInWindow, 0);
  });
});

describe('computeEscalationKpis — escalation rate', () => {
  test('counts both still-unanswered and already-resolved decisions raised in the window', () => {
    const result = computeEscalationKpis({
      unansweredRows: [{ decisionId: 'd-1', raisedAt: iso(-DAY_MS) }],
      resolvedEvents: [{ decisionId: 'd-2', raisedAt: iso(-2 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'answered' }],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.escalationRate.raisedInWindow, 2);
  });

  test('a decision raised BEFORE the window does not count', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [{ decisionId: 'd-1', raisedAt: iso(-40 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'answered' }],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.escalationRate.raisedInWindow, 0);
  });

  test('perDay divides the count by the window length in days', () => {
    const result = computeEscalationKpis({
      unansweredRows: [
        { decisionId: 'd-1', raisedAt: iso(-DAY_MS) },
        { decisionId: 'd-2', raisedAt: iso(-DAY_MS) },
      ],
      windowMs: 10 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.escalationRate.raisedInWindow, 2);
    assert.strictEqual(result.escalationRate.perDay, 0.2);
  });

  test('with no targetPerDay, overTarget is null (no fabricated verdict)', () => {
    const result = computeEscalationKpis({ now: NOW });
    assert.strictEqual(result.escalationRate.targetPerDay, null);
    assert.strictEqual(result.escalationRate.overTarget, null);
  });

  test('a supplied targetPerDay produces a real over/under verdict', () => {
    const under = computeEscalationKpis({
      unansweredRows: [{ decisionId: 'd-1', raisedAt: iso(-DAY_MS) }],
      windowMs: 10 * DAY_MS,
      targetPerDay: 5,
      now: NOW,
    });
    assert.strictEqual(under.escalationRate.overTarget, false);

    const over = computeEscalationKpis({
      unansweredRows: Array.from({ length: 20 }, (_, i) => ({ decisionId: `d-${i}`, raisedAt: iso(-DAY_MS) })),
      windowMs: 10 * DAY_MS,
      targetPerDay: 0.5,
      now: NOW,
    });
    assert.strictEqual(over.escalationRate.overTarget, true);
  });
});

describe('computeEscalationKpis — time-to-response', () => {
  test('computes the duration from raisedAt to resolvedAt for resolved-in-window events', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [
        { decisionId: 'd-1', raisedAt: iso(-2 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'answered' },
      ],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.timeToResponse.count, 1);
    assert.strictEqual(result.timeToResponse.medianMs, DAY_MS);
    assert.strictEqual(result.timeToResponse.maxMs, DAY_MS);
  });

  test('median/max over several events', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [
        { decisionId: 'd-1', raisedAt: iso(-3 * DAY_MS), resolvedAt: iso(-2 * DAY_MS), outcome: 'answered' }, // 1 day
        { decisionId: 'd-2', raisedAt: iso(-5 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'answered' }, // 4 days
        { decisionId: 'd-3', raisedAt: iso(-10 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'dismissed' }, // 9 days
      ],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.timeToResponse.count, 3);
    assert.strictEqual(result.timeToResponse.medianMs, 4 * DAY_MS);
    assert.strictEqual(result.timeToResponse.maxMs, 9 * DAY_MS);
  });

  test('an event resolved OUTSIDE the window is excluded even if raised inside it', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [{ decisionId: 'd-1', raisedAt: iso(-DAY_MS), resolvedAt: iso(-40 * DAY_MS), outcome: 'answered' }],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.timeToResponse.count, 0);
  });

  test('an event with no raisedAt contributes to false-escalation counts but not a duration', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [{ decisionId: 'd-1', raisedAt: null, resolvedAt: iso(-DAY_MS), outcome: 'answered' }],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.timeToResponse.count, 0);
    assert.strictEqual(result.falseEscalation.answered, 1);
  });
});

describe('computeEscalationKpis — false-escalation rate', () => {
  test('rate = dismissed / (answered + dismissed), among resolved-in-window events', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [
        { decisionId: 'd-1', raisedAt: iso(-2 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'answered' },
        { decisionId: 'd-2', raisedAt: iso(-2 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'dismissed' },
        { decisionId: 'd-3', raisedAt: iso(-2 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'dismissed' },
      ],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.falseEscalation.answered, 1);
    assert.strictEqual(result.falseEscalation.dismissed, 2);
    assert.strictEqual(result.falseEscalation.total, 3);
    assert.strictEqual(result.falseEscalation.rate, 2 / 3);
  });

  test('rate is null (not 0) when nothing resolved in the window — an absence of data is not a perfect score', () => {
    const result = computeEscalationKpis({ now: NOW });
    assert.strictEqual(result.falseEscalation.total, 0);
    assert.strictEqual(result.falseEscalation.rate, null);
  });
});

describe('computeEscalationKpis — unanswered age', () => {
  test('age is measured from raisedAt to now, independent of the window', () => {
    const result = computeEscalationKpis({
      unansweredRows: [{ decisionId: 'd-1', raisedAt: iso(-3 * DAY_MS) }],
      windowMs: DAY_MS, // window shorter than the age — must not hide it
      now: NOW,
    });
    assert.strictEqual(result.unansweredAge.count, 1);
    assert.strictEqual(result.unansweredAge.maxAgeMs, 3 * DAY_MS);
  });

  test('staleCount counts rows older than staleThresholdMs; the threshold itself is not stale', () => {
    const result = computeEscalationKpis({
      unansweredRows: [
        { decisionId: 'd-1', raisedAt: iso(-DAY_MS - 1) }, // just over 24h
        { decisionId: 'd-2', raisedAt: iso(-DAY_MS + 1) }, // just under 24h
      ],
      staleThresholdMs: DAY_MS,
      now: NOW,
    });
    assert.strictEqual(result.unansweredAge.staleCount, 1);
    assert.strictEqual(result.unansweredAge.count, 2);
  });

  test('a row with no parseable raisedAt is excluded from age stats entirely (never counted as age 0)', () => {
    const result = computeEscalationKpis({
      unansweredRows: [{ decisionId: 'd-1', raisedAt: null }, { decisionId: 'd-2', raisedAt: 'not-a-date' }],
      now: NOW,
    });
    assert.strictEqual(result.unansweredAge.count, 0);
    assert.strictEqual(result.unansweredAge.maxAgeMs, 0);
  });

  test('a custom staleThresholdMs is echoed back for the renderer to label correctly', () => {
    const result = computeEscalationKpis({ staleThresholdMs: 6 * 60 * 60 * 1000, now: NOW });
    assert.strictEqual(result.unansweredAge.staleThresholdMs, 6 * 60 * 60 * 1000);
  });
});

// LIN-2650 WS0 §6: 'self-resolved' gets its own bucket, and the fix's own
// atomicity depends on getting ALL of this right in one commit — one
// fixture mixing dismissed/answered/self-resolved, one assertion block over
// every sub-object the return value carries, so a fix landing on only one
// metric cannot pass.
describe('computeEscalationKpis — self-resolved outcome (LIN-2650)', () => {
  test('a self-resolved row is excluded from falseEscalation and timeToResponse, still counted as raised, and reported in its own selfResolved.count', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [
        { decisionId: 'd-answered', raisedAt: iso(-2 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'answered' },
        { decisionId: 'd-dismissed', raisedAt: iso(-2 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'dismissed' },
        { decisionId: 'd-self-resolved', raisedAt: iso(-3 * DAY_MS), resolvedAt: iso(-DAY_MS), outcome: 'self-resolved' },
      ],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });

    // escalationRate.raisedInWindow: the self-resolved row was genuinely
    // RAISED in-window and must still count as having been raised — the
    // early `continue` lives in the SEPARATE resolved-in-window loop
    // (:115-122), not this raised-in-window one (:104-107), so all three
    // rows count here regardless of outcome.
    assert.strictEqual(result.escalationRate.raisedInWindow, 3);

    // falseEscalation.total/.dismissed/.answered/.rate: computed as if the
    // self-resolved row did not exist — the exact pre-existing 2/3 shape
    // from the false-escalation describe block above, unaffected by adding
    // a third outcome value to the fixture.
    assert.strictEqual(result.falseEscalation.answered, 1);
    assert.strictEqual(result.falseEscalation.dismissed, 1);
    assert.strictEqual(result.falseEscalation.total, 2, 'the self-resolved row must not book into either counter');
    assert.strictEqual(result.falseEscalation.rate, 0.5);

    // timeToResponse.count/.medianMs/.maxMs: computed as if the self-resolved
    // row did not exist — it never reaches the guarded durations.push.
    assert.strictEqual(result.timeToResponse.count, 2, 'the self-resolved row must not reach durations.push');
    assert.strictEqual(result.timeToResponse.medianMs, DAY_MS);
    assert.strictEqual(result.timeToResponse.maxMs, DAY_MS);

    // selfResolved.count: the one row, correctly bucketed.
    assert.deepStrictEqual(result.selfResolved, { count: 1 });
  });

  test('a self-resolved row resolved OUTSIDE the window contributes to nothing, same as any other outcome', () => {
    const result = computeEscalationKpis({
      resolvedEvents: [{ decisionId: 'd-1', raisedAt: iso(-DAY_MS), resolvedAt: iso(-40 * DAY_MS), outcome: 'self-resolved' }],
      windowMs: 30 * DAY_MS,
      now: NOW,
    });
    assert.deepStrictEqual(result.selfResolved, { count: 0 });
  });
});

describe('computeEscalationKpis — windowMs is echoed back', () => {
  test('the effective window is reported on the result', () => {
    const result = computeEscalationKpis({ windowMs: 7 * DAY_MS, now: NOW });
    assert.strictEqual(result.windowMs, 7 * DAY_MS);
  });
});

// ─── LIN-4538 (P7a): the KPIs read question records ─────────────────────────
// The real question writers and ends, read back through the real fact reader the KPI route uses (questionFacts) and mapped by
// escalationEventsOfQuestions, so each witness covers the whole chain. A dismissal is a question ended `withdrawn` by a person
// with reason "dismissed"; a question whose ticket closed is self-resolved, never a dismissal.
describe('computeEscalationKpis — question records (LIN-4538)', () => {
  const URL_KEY = 'kpi-workspace';
  const ACCOUNT = 'acct-owner';
  const PERSON = `person:${ACCOUNT}`;
  const PEOPLE = [{ accountId: ACCOUNT, name: 'Owner' }];
  const harness = createMangoTmpdir('lin-4538-kpi-');
  let records;
  let writes;

  before(() => harness.connect());
  after(() => harness.close());
  beforeEach(async () => {
    const db = harness.freshDb();
    await db.collection(RECORDS_COLLECTION).createIndex({ urlKey: 1, id: 1, v: 1 }, { unique: true });
    records = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
    writes = createRecordWrites({ recordsStore: records, isTerminalState, readTicket: null, askedText: () => '', stageKinds: ['implementation'], listPeople: async () => PEOPLE });
  });

  async function askQuestion(task) {
    const made = await records.ensureTask(URL_KEY, { identifier: task, title: task }, { by: 'implementation' });
    assert.ok(made.id, `task refused: ${JSON.stringify(made)}`);
    const snap = await writes.add({
      urlKey: URL_KEY, kind: 'question', by: 'implementation', pass: null,
      input: { asks: 'Ship it?', options: ['yes', 'no'], recommended: 'yes', 'if-unanswered': 'hold', to: PERSON, in: task },
    });
    assert.ok(snap.record, `question refused: ${JSON.stringify(snap.problems)}`);
    return snap.record.id;
  }

  async function kpisNow() {
    const facts = await questionFacts(records, URL_KEY);
    return computeEscalationKpis({ ...escalationEventsOfQuestions(facts), windowMs: 30 * DAY_MS, now: new Date(Date.now() + 1000) });
  }

  test('an answered question books as answered; a person\'s dismissal books as a dismissal; the rate is the dismissals over both', async () => {
    const answered = await askQuestion('LIN-100');
    const dismissed = await askQuestion('LIN-101');
    await records.end(URL_KEY, answered, { state: 'answered', reason: 'answered by decision-a' }, { by: PERSON });
    await records.end(URL_KEY, dismissed, { state: 'withdrawn', reason: DISMISSED_REASON }, { by: PERSON });
    const kpis = await kpisNow();
    assert.strictEqual(kpis.falseEscalation.answered, 1);
    assert.strictEqual(kpis.falseEscalation.dismissed, 1);
    assert.strictEqual(kpis.falseEscalation.total, 2);
    assert.strictEqual(kpis.falseEscalation.rate, 0.5);
    assert.strictEqual(kpis.escalationRate.raisedInWindow, 2);
  });

  test('a closed ticket\'s open question is self-resolved and is NOT a false escalation', async () => {
    await askQuestion('LIN-102');
    const ended = await endOpenQuestionsOfTicket({ recordsStore: records, writes, urlKey: URL_KEY, ticket: 'LIN-102' });
    assert.strictEqual(ended.ended, 1);
    const kpis = await kpisNow();
    assert.strictEqual(kpis.selfResolved.count, 1, 'the ticket-closed question is self-resolved');
    assert.strictEqual(kpis.falseEscalation.dismissed, 0, 'a ticket closing is not a dismissal');
    assert.strictEqual(kpis.falseEscalation.total, 0);
    assert.strictEqual(kpis.falseEscalation.rate, null);
    assert.strictEqual(kpis.escalationRate.raisedInWindow, 1, 'it was still raised in the window');
  });

  test('an agent\'s withdrawal, even with the reason "dismissed", is not a dismissal; an open question is unanswered age, not an outcome', async () => {
    const byAgent = await askQuestion('LIN-103');
    await askQuestion('LIN-104');
    await records.end(URL_KEY, byAgent, { state: 'withdrawn', reason: DISMISSED_REASON }, { by: 'implementation' });
    const kpis = await kpisNow();
    assert.strictEqual(kpis.falseEscalation.dismissed, 0);
    assert.strictEqual(kpis.falseEscalation.total, 0, 'an agent withdrawal settles no outcome');
    assert.strictEqual(kpis.unansweredAge.count, 1, 'the open question is the one unanswered row');
    assert.strictEqual(kpis.escalationRate.raisedInWindow, 2, 'both were raised');
  });

  test('LIN-4550: a person\'s dismissal ended `dismissed` and an old one ended `withdrawn` "dismissed" both book as dismissals; an agent\'s withdrawal books as neither', async () => {
    const newer = await askQuestion('LIN-105');
    const older = await askQuestion('LIN-106');
    const byAgent = await askQuestion('LIN-107');
    await records.end(URL_KEY, newer, { state: 'dismissed', reason: DISMISSED_REASON }, { by: PERSON });
    await records.end(URL_KEY, older, { state: 'withdrawn', reason: DISMISSED_REASON }, { by: PERSON });
    await records.end(URL_KEY, byAgent, { state: 'withdrawn', reason: 'answered it myself' }, { by: 'implementation' });
    const kpis = await kpisNow();
    assert.strictEqual(kpis.falseEscalation.dismissed, 2);
    assert.strictEqual(kpis.falseEscalation.answered, 0);
    assert.strictEqual(kpis.falseEscalation.total, 2, 'the agent withdrawal settles no outcome');
    assert.strictEqual(kpis.escalationRate.raisedInWindow, 3);
  });
});
