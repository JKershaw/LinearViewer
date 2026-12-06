// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/liveness-detectors.js (LIN-3258).
 *
 * Pure detectors: Rule S (dispatcher silent) and Rule D2 (stopped or circular
 * wait), plus the D2 edge-precedence branch table (fixtures 4 and 7) and the
 * parent-edge applicability rules (RC1/RC4/RC5).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectDispatcherSilent,
  detectStoppedOrCircularWait,
  isParentAddressed,
  extractDispatchIds,
  WAKE_DELIVERY_GRACE_MS
} from '../../lib/liveness-detectors.js';
import { NOBODY_LISTENING_MS, buildConsumerPollWarning } from '../../lib/consumer-poll-warning.js';

const MIN = 60 * 1000;

function row({
  id,
  kind = 'custom',
  status = 'taken',
  reportsTo = null,
  followUpTo = null,
  issueIdentifier = null,
  dispatchedAt,
  feedback = []
}) {
  return { id, kind, status, reportsTo, followUpTo, issueIdentifier, dispatchedAt, stepId: id, feedback };
}

function feedback(message, iso) {
  return { message, timestamp: iso };
}

function mapOf(entries) {
  return new Map(entries);
}

function waitersFor(rowsByLineage) {
  return [...rowsByLineage.keys()].map((lineageId) => ({ lineageId }));
}

describe('Rule S: detectDispatcherSilent', () => {
  const dispatchedAt = '2026-10-02T17:25:00.000Z';

  test('fires past 20 minutes with a live item', () => {
    const now = Date.parse('2026-10-02T17:55:00.000Z');
    const result = detectDispatcherSilent({ now, lastSeenAt: dispatchedAt, liveItems: [{ status: 'queued', dispatchedAt }] });
    assert.equal(result.firing, true);
    assert.equal(result.startedAt, dispatchedAt);
  });

  test('does not fire at exactly 20 minutes or less', () => {
    const now = Date.parse(dispatchedAt) + NOBODY_LISTENING_MS;
    assert.equal(detectDispatcherSilent({ now, lastSeenAt: dispatchedAt, liveItems: [{ status: 'queued' }] }).firing, false);
  });

  test('agrees with buildConsumerPollWarning at the same age (one shared limit)', () => {
    const items = [{ status: 'queued' }];
    for (const [ageMs, stale] of [[NOBODY_LISTENING_MS, false], [NOBODY_LISTENING_MS + 1, true]]) {
      const now = Date.parse(dispatchedAt) + ageMs;
      const alarm = detectDispatcherSilent({ now, lastSeenAt: dispatchedAt, liveItems: items }).firing;
      const warning = buildConsumerPollWarning(dispatchedAt, { now: new Date(now) }) !== null;
      assert.equal(alarm, stale);
      assert.equal(warning, stale);
    }
  });

  test('does not fire with no queued/taken item', () => {
    const now = Date.parse('2026-10-02T18:10:00.000Z');
    assert.equal(detectDispatcherSilent({ now, lastSeenAt: dispatchedAt, liveItems: [] }).firing, false);
    assert.equal(detectDispatcherSilent({ now, lastSeenAt: dispatchedAt, liveItems: [{ status: 'done' }] }).firing, false);
  });

  test('counts a taken item as live', () => {
    const now = Date.parse('2026-10-02T18:10:00.000Z');
    assert.equal(detectDispatcherSilent({ now, lastSeenAt: dispatchedAt, liveItems: [{ status: 'taken' }] }).firing, true);
  });

  test('never polled: fires only once a live item is itself older than the threshold', () => {
    const now = Date.parse('2026-10-02T17:50:00.000Z');
    const fired = detectDispatcherSilent({ now, lastSeenAt: null, liveItems: [{ status: 'queued', dispatchedAt: '2026-10-02T17:25:00.000Z' }] });
    assert.equal(fired.firing, true);
    assert.equal(fired.startedAt, '2026-10-02T17:25:00.000Z');

    const tooFresh = detectDispatcherSilent({ now, lastSeenAt: null, liveItems: [{ status: 'queued', dispatchedAt: '2026-10-02T17:40:00.000Z' }] });
    assert.equal(tooFresh.firing, false);
  });
});

describe('D2 edge building: isParentAddressed / extractDispatchIds', () => {
  test('parent-addressed only when a parent noun follows a wait word within the window', () => {
    assert.equal(isParentAddressed('I am waiting on the orchestrator to dispatch a beat'), true);
    assert.equal(isParentAddressed('waiting on the parent session'), true);
    assert.equal(isParentAddressed('waiting on CI run 5 to finish'), false);
    assert.equal(isParentAddressed('blocked by PR #12 approval'), false);
  });

  test('extracts full UUIDs and 8-hex tokens', () => {
    const ids = extractDispatchIds('waiting on 2550fd09-3567-4416-8eb5-b4d3750a285f (head 634545b9)');
    assert.ok(ids.includes('2550fd09-3567-4416-8eb5-b4d3750a285f'));
    assert.ok(ids.includes('634545b9'));
  });
});

// LIN-4623: a `lineageInfo` entry is a lean Loop, which carries its step as the step-state rule stores it
// (`storedStepState`, lib/pipeline-loops.js `_stepFields`); the detectors read that, not the row's own `terminalStatus`.
describe('Rule D2: cycles, orphans, coverage and the RC1/RC4/RC5 precedence', () => {
  test('LIN-3238 shape: target-less parent-addressed wait + full-id text edge forms a cycle', () => {
    const parent = '8608873d-0000-0000-0000-000000000001';
    const child = '2550fd09-0000-0000-0000-000000000002';
    const rowsByLineage = mapOf([
      [parent, [row({
        id: parent,
        issueIdentifier: 'LIN-3238',
        dispatchedAt: '2026-10-02T14:14:00.000Z',
        feedback: [feedback(`[pending] waiting on the close-out session (dispatch ${child}) to merge`, '2026-10-02T15:04:38.966Z')]
      })]],
      [child, [row({
        id: child,
        kind: 'close-out',
        reportsTo: parent,
        issueIdentifier: 'LIN-3238',
        dispatchedAt: '2026-10-02T15:04:00.000Z',
        feedback: [feedback('[pending] I am waiting on the orchestrator to dispatch an implementation beat', '2026-10-02T15:12:57.700Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T15:20:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'cycle');
    assert.deepEqual(chains[0].members, [child, parent].sort());
    assert.equal(chains[0].startedAt, '2026-10-02T15:12:57.700Z');
    const kinds = chains[0].detail.edges.map((e) => e.kind).sort();
    assert.deepEqual(kinds, ['parent', 'text-dispatch']);
  });

  test('4a: child on an ACTIVE parent is covered', () => {
    const parent = 'aaaaaaaa-0000-0000-0000-000000000001';
    const child = 'bbbbbbbb-0000-0000-0000-000000000002';
    const rowsByLineage = mapOf([
      [parent, [row({
        id: parent,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [
          feedback('[pending] waiting on the child', '2026-10-02T09:50:00.000Z'),
          feedback('[working] heartbeat', '2026-10-02T10:05:00.000Z')
        ]
      })]],
      [child, [row({
        id: child,
        reportsTo: parent,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on the orchestrator to dispatch the next beat', '2026-10-02T09:55:00.000Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T10:10:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 0);
  });

  test('4b: child on a parent with a wake in flight is covered', () => {
    const parent = 'aaaaaaaa-0000-0000-0000-000000000003';
    const child = 'bbbbbbbb-0000-0000-0000-000000000004';
    const rowsByLineage = mapOf([
      [parent, [
        row({
          id: parent,
          dispatchedAt: '2026-10-02T09:00:00.000Z',
          feedback: [feedback('[pending] waiting on the child', '2026-10-02T09:50:00.000Z')]
        }),
        row({ id: 'cccccccc-0000-0000-0000-000000000005', kind: 'wake', status: 'queued', followUpTo: parent, dispatchedAt: '2026-10-02T09:55:00.000Z' })
      ]],
      [child, [row({
        id: child,
        reportsTo: parent,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on the orchestrator to dispatch the next beat', '2026-10-02T09:55:00.000Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T10:10:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 0);
  });

  test('4c: child on CI (no parent noun) under a parent on the child is covered', () => {
    const parent = 'aaaaaaaa-0000-0000-0000-000000000006';
    const child = 'bbbbbbbb-0000-0000-0000-000000000007';
    const rowsByLineage = mapOf([
      [parent, [row({
        id: parent,
        reportsTo: child,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on the child dispatch ${child}`, '2026-10-02T09:50:00.000Z')]
      })]],
      [child, [row({
        id: child,
        reportsTo: parent,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on CI run 37022288987 to finish', '2026-10-02T09:55:00.000Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T10:10:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 0);
  });

  test('fixture 6: a wake 90 s after the wait does not alarm (no three-minute merge)', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000008';
    const b = 'bbbbbbbb-0000-0000-0000-000000000009';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on ${b}`, '2026-10-02T09:50:00.000Z')]
      })]],
      [b, [row({
        id: b,
        reportsTo: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on the orchestrator to wake ${a}`, '2026-10-02T09:51:30.000Z')]
      })]]
    ]);
    // A wake row for B's wait lands at 09:53:00, 90 s after the 09:51:30 wait.
    rowsByLineage.get(b).push(row({ id: 'cccccccc-0000-0000-0000-000000000010', kind: 'wake', status: 'queued', followUpTo: b, dispatchedAt: '2026-10-02T09:53:00.000Z' }));
    const now = Date.parse('2026-10-02T10:00:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 0);
  });

  test('fixture 7 (RC4): parent-addressed + unresolvable 8-hex SHAs + resolvable sessionId still forms the parent edge', () => {
    const parent = 'dddddddd-0000-0000-0000-000000000011';
    const child = 'eeeeeeee-0000-0000-0000-000000000012';
    const rowsByLineage = mapOf([
      [parent, [row({
        id: parent,
        dispatchedAt: '2026-10-02T14:00:00.000Z',
        feedback: [feedback(`[pending] waiting on the close-out session (dispatch ${child})`, '2026-10-02T15:04:38.966Z')]
      })]],
      [child, [row({
        id: child,
        reportsTo: parent,
        dispatchedAt: '2026-10-02T15:04:00.000Z',
        feedback: [feedback(
          '[pending] CI green on 634545b9 (run 37022288987), base 0f10ab0a, comment e53d0af0; I am waiting on the orchestrator to dispatch a beat',
          '2026-10-02T15:12:57.700Z'
        )]
      })]]
    ]);
    const now = Date.parse('2026-10-02T15:20:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'cycle');
    assert.ok(chains[0].detail.edges.some((e) => e.kind === 'parent'));
  });

  test('parent-addressed with an unresolvable sessionId falls through to covered', () => {
    const child = 'eeeeeeee-0000-0000-0000-000000000013';
    const rowsByLineage = mapOf([
      [child, [row({
        id: child,
        reportsTo: 'ffffffff-0000-0000-0000-000000000099',
        dispatchedAt: '2026-10-02T15:04:00.000Z',
        feedback: [feedback('[pending] I am waiting on the orchestrator to dispatch a beat', '2026-10-02T15:12:57.700Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T15:20:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 0);
  });

  test('person text is covered even with a parent noun present', () => {
    const child = 'eeeeeeee-0000-0000-0000-000000000014';
    const parent = 'dddddddd-0000-0000-0000-000000000015';
    const rowsByLineage = mapOf([
      [parent, [row({ id: parent, dispatchedAt: '2026-10-02T14:00:00.000Z', feedback: [feedback('[pending] waiting on ' + child, '2026-10-02T15:00:00.000Z')] })]],
      [child, [row({
        id: child,
        reportsTo: parent,
        dispatchedAt: '2026-10-02T14:00:00.000Z',
        feedback: [feedback('[pending] waiting on the orchestrator for a ruling from John', '2026-10-02T15:10:00.000Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T15:20:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 0);
  });

  test('an orphan (stopped leaf) fires only after the delivery grace', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000020';
    const b = 'bbbbbbbb-0000-0000-0000-000000000021';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on the worker dispatch ${b}`, '2026-10-02T09:50:00.000Z')]
      })]],
      [b, [row({
        id: b,
        reportsTo: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[working] done, last heartbeat long ago', '2026-10-02T09:10:00.000Z')]
      })]]
    ]);
    const beforeGrace = Date.parse('2026-10-02T09:52:00.000Z');
    assert.equal(detectStoppedOrCircularWait({ now: beforeGrace, waiters: waitersFor(rowsByLineage), rowsByLineage }).chains.length, 0);
    const afterGrace = Date.parse('2026-10-02T09:55:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now: afterGrace, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'orphan');
    assert.equal(WAKE_DELIVERY_GRACE_MS, 3 * MIN);
  });

  test('RC7/RC9: a chain feeding into a cycle mints one cycle-record keyed on the CYCLE CORE, not the feeder-inclusive walk', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000030';
    const b = 'bbbbbbbb-0000-0000-0000-000000000031';
    const c = 'cccccccc-0000-0000-0000-000000000032';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on worker dispatch ${b}`, '2026-10-02T09:50:00.000Z')]
      })]],
      [b, [row({
        id: b,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on worker dispatch ${c}`, '2026-10-02T09:51:00.000Z')]
      })]],
      [c, [row({
        id: c,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on worker dispatch ${b}`, '2026-10-02T09:52:00.000Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T10:00:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 1, `one incident record, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
    assert.equal(chains[0].shape, 'cycle');
    // RC9: identity is the {B,C} core — the upstream feeder A is deliberately
    // NOT part of the record identity (it would otherwise re-key the incident
    // whenever it joins or leaves), while still being visible in the edges.
    assert.deepEqual(chains[0].members, [b, c].sort());
    assert.ok(!chains[0].members.includes(a), 'the feeder is not part of the cycle-core identity');
    assert.ok(chains[0].detail.edges.some((e) => e.from === a && e.to === b), 'the feeder edge stays in the detail');
    assert.equal(chains.filter((x) => x.shape === 'orphan').length, 0);
  });

  test('RC6: the waiter\'s own ticket and other terminal/live lineages of it never cover the cycle', () => {
    const parent = '8608873d-0000-0000-0000-000000000040';
    const child = '2550fd09-0000-0000-0000-000000000041';
    const terminalSameTicket = 'a0a0a0a0-0000-0000-0000-000000000042';
    const liveSameTicket = 'b0b0b0b0-0000-0000-0000-000000000043';
    const rowsByLineage = mapOf([
      [parent, [row({
        id: parent,
        issueIdentifier: 'LIN-3238',
        dispatchedAt: '2026-10-02T14:14:00.000Z',
        feedback: [feedback(`[pending] waiting on the LIN-3238 close-out session (dispatch ${child})`, '2026-10-02T15:04:38.966Z')]
      })]],
      [child, [row({
        id: child,
        kind: 'close-out',
        reportsTo: parent,
        issueIdentifier: 'LIN-3238',
        dispatchedAt: '2026-10-02T15:04:00.000Z',
        feedback: [feedback('[pending] I am waiting on the orchestrator to dispatch an implementation beat', '2026-10-02T15:12:57.700Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T15:20:00.000Z');
    // The sweep's lineageInfo holds every lean loop in the 30-day horizon: a
    // terminal and an unrelated live lineage of the SAME ticket.
    const lineageInfo = mapOf([
      [terminalSameTicket, { loopId: terminalSameTicket, issueIdentifier: 'LIN-3238', terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-02T12:00:00.000Z') }],
      [liveSameTicket, { loopId: liveSameTicket, issueIdentifier: 'LIN-3238', terminalStatus: null, lineageLastActivityMs: now - MIN }]
    ]);
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 1, `cycle must still fire, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
    assert.equal(chains[0].shape, 'cycle');
    assert.ok(!chains[0].members.includes(terminalSameTicket));
    assert.ok(!chains[0].members.includes(liveSameTicket));
  });

  test('RC12 (rule b): a wait on a DIFFERENT ticket whose only lineage TERMINATED after the wait is an orphan (a lost wake), not a cover', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000050';
    const doneTicket = 'c0c0c0c0-0000-0000-0000-000000000051';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        issueIdentifier: 'LIN-100',
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on the LIN-200 landed session to finish', '2026-10-02T09:50:00.000Z')]
      })]]
    ]);
    // The lineage is `done`, and it finished AFTER the wait began: a lost wake.
    // Rule (b) makes it a dead leaf. (At head this covered and the fixture was
    // edited to `null` to hide the regression.)
    const lineageInfo = mapOf([
      [doneTicket, { loopId: doneTicket, issueIdentifier: 'LIN-200', terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-02T09:55:00.000Z') }]
    ]);
    const now = Date.parse('2026-10-02T10:00:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'orphan');
    assert.deepEqual(chains[0].members, ['ticket:LIN-200']);
    assert.equal(chains[0].startedAt, '2026-10-02T09:55:00.000Z');
  });

  test('RC6/RC12: a wait on a DIFFERENT ticket whose only lineage STOPPED is an orphan, not a cover', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000050';
    const stoppedTicket = 'c0c0c0c0-0000-0000-0000-000000000051';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        issueIdentifier: 'LIN-100',
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on the LIN-200 landed session to finish', '2026-10-02T09:50:00.000Z')]
      })]]
    ]);
    const lineageInfo = mapOf([
      [stoppedTicket, { loopId: stoppedTicket, issueIdentifier: 'LIN-200', terminalStatus: null, lineageLastActivityMs: Date.parse('2026-10-02T09:10:00.000Z') }]
    ]);
    const now = Date.parse('2026-10-02T10:00:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'orphan');
  });

  test('RC12 (rule b): a wait on a ticket that TERMINATED before the wait began is context and is covered', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000050';
    const doneTicket = 'c0c0c0c0-0000-0000-0000-000000000051';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        issueIdentifier: 'LIN-100',
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on the LIN-200 landed session to finish', '2026-10-02T09:50:00.000Z')]
      })]]
    ]);
    // Done at 09:10, BEFORE the 09:50 wait: the id is context, not a target, so
    // the edge is dropped and the waiter is covered — it neither covers nor fires.
    const lineageInfo = mapOf([
      [doneTicket, { loopId: doneTicket, issueIdentifier: 'LIN-200', terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-02T09:10:00.000Z') }]
    ]);
    const now = Date.parse('2026-10-02T10:00:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 0, `a pre-wait terminal is context, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
  });

  test('N14 (M6): the onset is the FIRST [pending] of the run, not the latest hourly re-post', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000090';
    const c = 'cccccccc-0000-0000-0000-000000000091';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        // The LIN-3238 close-out shape: an hourly re-post of the same wait. The
        // run is unbroken, so onset stays the first post.
        feedback: [
          feedback(`[pending] waiting on the dead worker dispatch ${c}`, '2026-10-02T09:50:00.000Z'),
          feedback(`[pending] waiting on the dead worker dispatch ${c}`, '2026-10-02T10:50:00.000Z')
        ]
      })]],
      [c, [row({
        id: c,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[working] last moved long ago', '2026-10-02T09:10:00.000Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T11:00:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'orphan');
    assert.equal(chains[0].startedAt, '2026-10-02T09:50:00.000Z', 'onset is the run start, not the latest re-post');
  });

  test('RC8 (M12): an answered follow-up that is not a queued wake covers the chain', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000060';
    const b = 'bbbbbbbb-0000-0000-0000-000000000061';
    // A mutual wait a <-> b that would be a cycle, except b's wait is answered
    // by a follow-up row (a done implementation, not a queued/taken wake). With
    // the `answered` check disabled the cycle alarm fires, so this test is its
    // mutation witness.
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on worker dispatch ${b}`, '2026-10-02T09:50:00.000Z')]
      })]],
      [b, [
        row({
          id: b,
          dispatchedAt: '2026-10-02T09:00:00.000Z',
          feedback: [feedback(`[pending] waiting on the orchestrator dispatch ${a}`, '2026-10-02T09:51:00.000Z')]
        }),
        row({ id: 'd0d0d0d0-0000-0000-0000-000000000062', kind: 'implementation', status: 'done', followUpTo: b, dispatchedAt: '2026-10-02T09:55:00.000Z' })
      ]]
    ]);
    const now = Date.parse('2026-10-02T10:00:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 0);
  });

  test('RC8 (M13): a stale (>15 min) heartbeat does not cover a stopped chain', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000070';
    const b = 'bbbbbbbb-0000-0000-0000-000000000071';
    const make = (heartbeatAt) => mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on worker dispatch ${b}`, '2026-10-02T09:50:00.000Z')]
      })]],
      [b, [row({
        id: b,
        reportsTo: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[working] heartbeat', heartbeatAt)]
      })]]
    ]);
    const now = Date.parse('2026-10-02T10:00:00.000Z');

    const fresh = detectStoppedOrCircularWait({ now, waiters: waitersFor(make('2026-10-02T09:55:00.000Z')), rowsByLineage: make('2026-10-02T09:55:00.000Z') });
    assert.equal(fresh.chains.length, 0, 'a fresh heartbeat covers the chain');

    const stale = make('2026-10-02T09:40:00.000Z'); // 20 min old
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(stale), rowsByLineage: stale });
    assert.equal(chains.length, 1);
    assert.equal(chains[0].shape, 'orphan');
  });

  test('RC10: the WAITER\'s own post-wait activity older than the one clock (RECENT_ACTIVITY_MS, was ACTIVE_FRESH_MS) does not cover a stopped target', () => {
    const a = 'aaaaaaaa-0000-0000-0000-000000000080';
    const b = 'bbbbbbbb-0000-0000-0000-000000000081';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [
          feedback(`[pending] waiting on worker dispatch ${b}`, '2026-10-02T09:50:00.000Z'),
          // The waiter's OWN post-wait activity, 28 min old at `now`: past the
          // 15-min RECENT_ACTIVITY_MS bound (LIN-4621: the detectors' own copy
          // retired for the one clock), so it must NOT read as active. Drop
          // that bound and the waiter covers its own stopped chain (0 alarms).
          feedback('[working] a stale post-wait heartbeat', '2026-10-02T09:52:00.000Z')
        ]
      })]],
      [b, [row({
        id: b,
        reportsTo: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[working] target last moved long ago', '2026-10-02T09:10:00.000Z')]
      })]]
    ]);
    const now = Date.parse('2026-10-02T10:20:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage });
    assert.equal(chains.length, 1, `stale waiter activity must not cover the stopped target, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
    assert.equal(chains[0].shape, 'orphan');
  });
});

describe('RC13: context (terminated-before-wait) is dropped, not a cover', () => {
  test('P1: an older finished lineage does not hide a stopped current lineage of the same ticket', () => {
    const a = 'aaaaaaaa-0000-0000-0000-0000000000a1';
    const contextDone = 'c0c0c0c0-0000-0000-0000-0000000000a2';
    const stopped = 'c0c0c0c0-0000-0000-0000-0000000000a3';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        issueIdentifier: 'LIN-100',
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on the LIN-200 landed session to finish', '2026-10-02T09:50:00.000Z')]
      })]]
    ]);
    // Production shape: a ticket's first dispatch (contextDone) finished on
    // 1 Oct; the current dispatch stopped. The context lineage must not cover.
    const lineageInfo = mapOf([
      [contextDone, { loopId: contextDone, issueIdentifier: 'LIN-200', terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-01T12:00:00.000Z') }],
      [stopped, { loopId: stopped, issueIdentifier: 'LIN-200', terminalStatus: null, lineageLastActivityMs: Date.parse('2026-10-02T09:10:00.000Z') }]
    ]);
    const now = Date.parse('2026-10-02T10:30:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 1, `expected one orphan, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
    assert.equal(chains[0].shape, 'orphan');
    assert.deepEqual(chains[0].members, ['ticket:LIN-200']);
    assert.deepEqual(chains[0].leafLineages, [stopped], 'only the non-context (stopped) lineage is a leaf');
  });

  test('P2: an older finished lineage does not hide a lost-wake terminal lineage of the same ticket', () => {
    const a = 'aaaaaaaa-0000-0000-0000-0000000000b1';
    const contextDone = 'c0c0c0c0-0000-0000-0000-0000000000b2';
    const lostWake = 'c0c0c0c0-0000-0000-0000-0000000000b3';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        issueIdentifier: 'LIN-100',
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback('[pending] waiting on the LIN-200 landed session to finish', '2026-10-02T09:50:00.000Z')]
      })]]
    ]);
    const lineageInfo = mapOf([
      [contextDone, { loopId: contextDone, issueIdentifier: 'LIN-200', terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-01T12:00:00.000Z') }],
      [lostWake, { loopId: lostWake, issueIdentifier: 'LIN-200', terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-02T09:55:00.000Z') }]
    ]);
    const now = Date.parse('2026-10-02T10:30:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 1, `expected one orphan, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
    assert.equal(chains[0].shape, 'orphan');
    assert.deepEqual(chains[0].members, ['ticket:LIN-200']);
    assert.deepEqual(chains[0].leafLineages, [lostWake], 'the lost-wake terminal is the only leaf');
    assert.equal(chains[0].startedAt, '2026-10-02T09:55:00.000Z', 'onset is the lost wake, not the context mention');
  });

  test('R2: a dispatch target that finished before the wait is dropped, so a co-named stopped target still fires', () => {
    const a = 'aaaaaaaa-0000-0000-0000-0000000000c1';
    const contextX = 'c0c0c0c0-0000-0000-0000-0000000000c2';
    const stoppedY = 'c0c0c0c0-0000-0000-0000-0000000000c3';
    const rowsByLineage = mapOf([
      [a, [row({
        id: a,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on worker dispatch ${contextX} and worker dispatch ${stoppedY}`, '2026-10-02T09:50:00.000Z')]
      })]]
    ]);
    // X finished at 09:10, before the 09:50 wait (context); Y stopped. Keeping
    // X's edge would let it cover the waiter and hide the Y orphan (mutation R2).
    const lineageInfo = mapOf([
      [contextX, { loopId: contextX, terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-02T09:10:00.000Z') }],
      [stoppedY, { loopId: stoppedY, terminalStatus: null, lineageLastActivityMs: Date.parse('2026-10-02T09:10:00.000Z') }]
    ]);
    const now = Date.parse('2026-10-02T10:30:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 1, `expected one orphan on Y, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
    assert.equal(chains[0].shape, 'orphan');
    assert.deepEqual(chains[0].members, [stoppedY], 'the pre-wait terminal X is dropped, not a cover');
  });

  test('parent: a parent that finished before the wait is dropped, so a co-named stopped target still fires', () => {
    const child = 'aaaaaaaa-0000-0000-0000-0000000000d1';
    const parent = 'dddddddd-0000-0000-0000-0000000000d2';
    const stoppedY = 'dddddddd-0000-0000-0000-0000000000d3';
    const rowsByLineage = mapOf([
      [child, [row({
        id: child,
        reportsTo: parent,
        dispatchedAt: '2026-10-02T09:00:00.000Z',
        feedback: [feedback(`[pending] waiting on the orchestrator to dispatch a beat; also the worker dispatch ${stoppedY}`, '2026-10-02T09:50:00.000Z')]
      })]]
    ]);
    // The parent finished at 09:10, before the 09:50 wait (context). Keeping the
    // parent edge would cover the waiter and hide the Y orphan.
    const lineageInfo = mapOf([
      [parent, { loopId: parent, terminalStatus: 'done', storedStepState: 'done', lineageLastActivityMs: Date.parse('2026-10-02T09:10:00.000Z') }],
      [stoppedY, { loopId: stoppedY, terminalStatus: null, lineageLastActivityMs: Date.parse('2026-10-02T09:10:00.000Z') }]
    ]);
    const now = Date.parse('2026-10-02T10:30:00.000Z');
    const { chains } = detectStoppedOrCircularWait({ now, waiters: waitersFor(rowsByLineage), rowsByLineage, lineageInfo });
    assert.equal(chains.length, 1, `expected one orphan on Y, got ${JSON.stringify(chains.map((x) => [x.shape, x.members]))}`);
    assert.equal(chains[0].shape, 'orphan');
    assert.deepEqual(chains[0].members, [stoppedY], 'the pre-wait terminal parent is dropped, not a cover');
  });
});
