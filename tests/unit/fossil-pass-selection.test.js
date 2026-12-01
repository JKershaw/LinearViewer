/**
 * Unit tests for the fossil pass's SELECTION logic
 * (`scripts/fossil-pass-lin2633.js`, LIN-2653 S1 of LIN-2633).
 *
 * Pure and fixture-based — no database at all. Revision 2 of the approved plan
 * moved selection out of the store and into the script, so the logic under
 * test here is plain functions over Loop-record fixtures; only the narrow
 * single-row write still needs a real MangoDB tmpdir (see
 * tests/unit/dispatch-store-bookkeeping.test.js).
 *
 * Fixtures are built through `__internal._buildLoops` with real marker text,
 * NEVER hand-built Loop literals — the same discipline
 * tests/unit/observer-sweep.test.js states for its own classification section,
 * and the reason these tests can be trusted about `loopLastActivityMs` /
 * `lineageLastActivityMs` / `feedback[]`, all of which are DERIVED fields a
 * hand-built literal would let us fake into agreement.
 *
 * Coverage: T1 (age gate), T3 (lineage-alive), T4 (live queue sibling),
 * T5 (terminal), T6 (cancelled/expired), T7 (exact boundary, strict >),
 * T10 (a failed/inconclusive liveness read leaves the row unstamped),
 * and the F3 gate (silent by heartbeats, recent by raw feedback).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { __internal } from '../../lib/pipeline-loops.js';
import { FOSSIL_AGE_MS, classifyLoop, buildSweepPayload } from '../../lib/observer-sweep.js';
import { computeSupersededLoopIds } from '../../lib/loop-supersede.js';
import { loopLastActivityMs } from '../../lib/live-console.js';
// The ROW's own heartbeat clock, the quantity these sanity checks measure. LIN-4621 made `loopLastActivityMs` read a
// loop's step when it carries one (`stepState`), and these loops carry the step view (LIN-4623), so the row's own clock
// is read with the step keys taken off.
const rowClockMs = (loop) => {
  const { stepState, storedStepState, stepWords, stepStatus, stepCompletedAt, runState, stepLastActivityAt, ...row } = loop;
  return loopLastActivityMs(row);
};
import { RECENT_ACTIVITY_MS } from '../../lib/step-state.js';
import {
  selectFossilRows,
  isProvenSilent,
  ownRawLastActivityMs,
  hasLiveSessionGroupSibling,
  epochMs,
  bucketForAge,
  AGE_BUCKETS
} from '../../scripts/fossil-pass-lin2633.js';
import { withStepViewByRule } from '../fixtures/step-view-stub.js';

// LIN-4623: the production read carries each history row's step view (`listHistory` with `withLineage`, the store's
// `stepViewsOf`); `_buildLoops` is driven directly here, so the rows get the same view from the same rule first.
const _buildLoops = (args) => __internal._buildLoops({ ...args, historyItems: withStepViewByRule(args.historyItems || [], { now: (args.now || NOW).getTime() }) });

const NOW = new Date('2026-09-05T12:00:00.000Z');
const NOW_MS = NOW.getTime();

// Ages expressed against the IMPORTED constant, never a local literal — a
// local `7 * 24 * 60 * 60 * 1000` here would keep passing if the script
// redefined FOSSIL_AGE_MS, which is exactly the mutation T1 must catch.
const daysAgo = (d) => new Date(NOW_MS - d * 24 * 60 * 60 * 1000).toISOString();
const msAgo = (ms) => new Date(NOW_MS - ms).toISOString();

let idCounter = 0;

function historyItem(overrides = {}) {
  return {
    id: `hist-${idCounter++}`,
    promptName: 'implementation',
    prompt: 'implementation prompt text',
    issueId: 'uuid-1',
    issueIdentifier: `LIN-${900 + (idCounter % 90)}`,
    issueTitle: 'Issue',
    issueUrl: 'https://linear.app/x/issue/LIN-900',
    workspace: { urlKey: 'ws' },
    dispatchedAt: daysAgo(20),
    dispatchedBy: 'user-1',
    target: 'cli',
    repo: null,
    status: 'taken',
    resolvedAt: daysAgo(20),
    takenByTokenLabel: 'consumer-1',
    feedback: [],
    ...overrides
  };
}

function liveItem(overrides = {}) {
  return {
    id: `live-${idCounter++}`,
    promptName: 'plan',
    prompt: 'plan prompt text',
    issueId: 'uuid-2',
    issueIdentifier: 'LIN-800',
    issueTitle: 'Issue',
    issueUrl: 'https://linear.app/x/issue/LIN-800',
    workspace: { urlKey: 'ws' },
    dispatchedAt: daysAgo(1),
    dispatchedBy: 'user-1',
    target: 'cli',
    repo: null,
    expiresAt: msAgo(-86400000),
    ...overrides
  };
}

// Build one workspace's non-lean loops (lean: false is the production read —
// gate 3 needs raw feedback[]).
function build({ historyItems = [], liveItems = [], agentStatusEntries = [] } = {}) {
  return _buildLoops({ historyItems, liveItems, agentStatusEntries, now: NOW });
}

function select(loops) {
  return selectFossilRows({ loops, now: NOW_MS });
}

const eligibleIds = (loops) => select(loops).eligible.map((r) => r.loopId).sort();
const reasonFor = (loops, loopId) => select(loops).skipped.find((s) => s.loopId === loopId)?.reason;

// ─── T1: the age gate ──────────────────────────────────────────────────────

describe('fossil pass T1 — the age gate', () => {
  test('a 3-day-silent row is NOT selected; an 8-day-silent row IS', () => {
    const fresh = historyItem({ id: 'h-3d', dispatchedAt: daysAgo(3), resolvedAt: daysAgo(3) });
    const fossil = historyItem({ id: 'h-8d', dispatchedAt: daysAgo(8), resolvedAt: daysAgo(8) });
    const loops = build({ historyItems: [fresh, fossil] });

    assert.deepEqual(eligibleIds(loops), ['h-8d'], 'only the row past the threshold is eligible');
    assert.equal(reasonFor(loops, 'h-3d'), 'own-row-recent-activity', 'the fresh row is refused on its own activity');
  });

  test('the age gate is load-bearing on its OWN: a row gate 3 would pass is still refused by gate 2', () => {
    // The 3-day row above is refused by gate 2 AND gate 3 alike (with no
    // feedback, both clocks reduce to its take), so it cannot witness gate 2
    // by itself — dropping gate 2 would leave it refused anyway. This row
    // separates them: its own raw feedback is 12 days old, so GATE 3 PASSES
    // it, but another delivery of its step was active a day ago, and gate 2
    // reads the step's last activity, so only gate 2 can refuse it.
    //
    // LIN-4623: the witness used to be an agent-status decoration a day ago,
    // which fed `loopLastActivityMs`. Gate 2 now reads the step-state rule's
    // `stepLastActivityAt` (the step's latest entry or take, the census's own
    // clock), which an agent-status decoration is not part of; a later
    // delivery of the same step is.
    const row = historyItem({
      id: 'h-agent-fresh', issueIdentifier: 'LIN-905', rootItemId: 'root-905',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [{ message: '[working] 2 tools/9s · alive', timestamp: daysAgo(12) }]
    });
    const later = historyItem({
      id: 'h-agent-fresh-2', issueIdentifier: 'LIN-905', rootItemId: 'root-905',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [{ message: '[working] 3 tools/12s · alive', timestamp: daysAgo(1) }]
    });
    const loops = build({ historyItems: [row, later] });
    const loop = loops.find((l) => l.loopId === 'h-agent-fresh');

    assert.ok(
      NOW_MS - ownRawLastActivityMs(loop) > FOSSIL_AGE_MS,
      'sanity: gate 3 alone would admit this row — its own raw feedback is ancient'
    );
    assert.ok(
      NOW_MS - Date.parse(loop.stepLastActivityAt) < FOSSIL_AGE_MS,
      'sanity: but gate 2 sees its step\'s recent activity'
    );
    assert.deepEqual(eligibleIds(loops), [], 'the age gate must refuse it on its own');
    assert.equal(reasonFor(loops, 'h-agent-fresh'), 'lineage-alive', 'and says another delivery of the step holds it');
  });

  test('the cutoff is the IMPORTED FOSSIL_AGE_MS, not a local literal — a row just past it is selected, just inside it is not', () => {
    // Expressed purely in terms of the imported constant: if the script
    // redefined it (say to 30 days), the "just past" row would stop being
    // selected and this test would die. A local literal here could not tell.
    const justPast = historyItem({
      id: 'h-just-past',
      dispatchedAt: msAgo(FOSSIL_AGE_MS + 60_000),
      resolvedAt: msAgo(FOSSIL_AGE_MS + 60_000)
    });
    const justInside = historyItem({
      id: 'h-just-inside',
      dispatchedAt: msAgo(FOSSIL_AGE_MS - 60_000),
      resolvedAt: msAgo(FOSSIL_AGE_MS - 60_000)
    });
    const loops = build({ historyItems: [justPast, justInside] });

    assert.deepEqual(eligibleIds(loops), ['h-just-past']);
  });
});

// ─── T2: census-agreement — the eligible set is a SUBSET, never a superset ──

describe('fossil pass T2 — census agreement is an identity, not a coincidence', () => {
  test('the eligible set is a subset of the census\'s own fossil rows for the same now/loops', () => {
    // N5's derivation, applied: `buildSweepPayload` returns
    // `staleAttentionCount` as a bare NUMBER and does not export
    // `rankableSinceMs`, so "the rows the census counted as stale" is not
    // directly readable. It IS recoverable as `attentionKeysFull` (every
    // attention-eligible row, unfiltered by the fossil cut) minus the loopIds
    // still enumerated in `attention` (the fresh ones) — valid while the
    // fixture's fresh population stays under ATTENTION_CAP (25), which this
    // fixture's 3 fresh rows satisfy comfortably.
    const rows = [
      // Fossils the pass should select.
      historyItem({ id: 'c-fossil-1', issueIdentifier: 'LIN-1210', dispatchedAt: daysAgo(9), resolvedAt: daysAgo(9) }),
      historyItem({ id: 'c-fossil-2', issueIdentifier: 'LIN-1211', dispatchedAt: daysAgo(15), resolvedAt: daysAgo(15) }),
      historyItem({
        id: 'c-fossil-blocked', issueIdentifier: 'LIN-1212', dispatchedAt: daysAgo(20), resolvedAt: daysAgo(20),
        feedback: [{ message: '[blocked] need a decision', timestamp: daysAgo(20) }]
      }),
      // Fresh rows the census enumerates and the pass must never select.
      historyItem({ id: 'c-fresh-1', issueIdentifier: 'LIN-1213', dispatchedAt: daysAgo(2), resolvedAt: daysAgo(2) }),
      historyItem({
        id: 'c-fresh-blocked', issueIdentifier: 'LIN-1214', dispatchedAt: daysAgo(3), resolvedAt: daysAgo(3),
        feedback: [{ message: '[blocked] need a decision', timestamp: daysAgo(3) }]
      }),
      // A row gate 3 refuses but the census still counts as stale — the case
      // that makes this a SUBSET rather than an equality. LIN-4623: the census
      // clock is the step's last activity, which counts every entry that speaks
      // for the step; an entry tagged with ANOTHER step speaks for that step
      // (docs/architecture/runs-and-steps.md), so the census does not see it,
      // while gate 3 reads the row's own raw feedback unfiltered and does. (It
      // used to be a recent `[blocked]` line, which the old heartbeat-only
      // clock did not count; the step clock does.)
      historyItem({
        id: 'c-f3-refused', rootItemId: 'c-f3-refused', issueIdentifier: 'LIN-1215', dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
        feedback: [
          { message: '[blocked] need a decision', timestamp: daysAgo(12) },
          { message: '[working] 1 tools/2s · alive', timestamp: msAgo(2 * 60 * 60 * 1000), rootItemId: 'another-step' }
        ]
      })
    ];
    const loops = build({ historyItems: rows });
    const payload = buildSweepPayload(loops, { now: NOW_MS, staleMs: RECENT_ACTIVITY_MS });

    // N5's recovery: every attention-eligible loopId, minus those still
    // enumerated in `attention` (the fresh ones) = the fossil-cut rows.
    const enumerated = new Set(payload.attention.map((a) => a.loopId));
    const censusFossilIds = payload.attentionKeysFull
      .map(([loopId]) => loopId)
      .filter((loopId) => !enumerated.has(loopId));

    assert.ok(payload.attention.length < 25, 'sanity: the fresh population is under ATTENTION_CAP, so the derivation is valid');
    assert.equal(censusFossilIds.length, payload.staleAttentionCount,
      'sanity: the recovered set size matches the census\'s own staleAttentionCount');
    assert.ok(censusFossilIds.length > 0, 'sanity: the census really did cut some rows as fossils');

    const selected = eligibleIds(loops);
    for (const id of selected) {
      assert.ok(censusFossilIds.includes(id),
        `${id} was selected but the census does not count it as a fossil — the pass must never be a SUPERSET of the census`);
    }

    // And it is a STRICT subset here: the F3-refused row is a census fossil
    // the pass declines to stamp, which is the conservative direction.
    assert.ok(censusFossilIds.includes('c-f3-refused'), 'sanity: the census counts the F3 row as stale');
    assert.ok(!selected.includes('c-f3-refused'), 'but the pass refuses it — strictly fewer, never more');
  });
});

// ─── T7: the exact boundary, strict > ──────────────────────────────────────

describe('fossil pass T7 — the exact FOSSIL_AGE_MS boundary is strict >', () => {
  test('a row at EXACTLY FOSSIL_AGE_MS is excluded (matching buildSweepPayload:271)', () => {
    const exact = historyItem({
      id: 'h-exact',
      dispatchedAt: msAgo(FOSSIL_AGE_MS),
      resolvedAt: msAgo(FOSSIL_AGE_MS)
    });
    const loops = build({ historyItems: [exact] });

    // Sanity: the fixture really does sit on the boundary, so this is a
    // boundary test rather than an accidentally-fresh row.
    assert.equal(
      NOW_MS - rowClockMs(loops[0]), FOSSIL_AGE_MS,
      'sanity: the row sits exactly on the threshold'
    );
    assert.deepEqual(eligibleIds(loops), [], 'strict > means exactly-at-threshold is NOT past it');
    assert.equal(isProvenSilent(loops[0], NOW_MS).silent, false);

    // One millisecond older flips it — proving the assertion above is about
    // the boundary and not about some unrelated refusal.
    const oneMsOlder = historyItem({
      id: 'h-1ms-past',
      dispatchedAt: msAgo(FOSSIL_AGE_MS + 1),
      resolvedAt: msAgo(FOSSIL_AGE_MS + 1)
    });
    assert.deepEqual(eligibleIds(build({ historyItems: [oneMsOlder] })), ['h-1ms-past']);
  });
});

// ─── T3: lineage-alive ─────────────────────────────────────────────────────

describe('fossil pass T3 — a lineage-alive row is never stamped', () => {
  test('a row silent 10 days whose lineage sibling heartbeated on the lane clock\'s edge is excluded (via the lane gate — a fresh lineage reads `working`)', () => {
    // Lineage is stitched on `rootItemId ?? loopId`
    // (lib/pipeline-loops.js:664) — NOT sessionGroupId — and
    // lineageLastActivityMs is parsed from the SIBLING's heartbeat feedback.
    // That derivation is exactly why this goes through _buildLoops rather
    // than hand-setting the field: a literal could fake agreement.
    const fossil = historyItem({
      id: 'h-lineage-old', issueIdentifier: 'LIN-910', rootItemId: 'root-1',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10),
      feedback: [{ message: '[working] 4 tools/20s · alive', timestamp: daysAgo(10) }]
    });
    const liveSibling = historyItem({
      id: 'h-lineage-fresh', issueIdentifier: 'LIN-911', rootItemId: 'root-1',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10),
      // LIN-4623: five minutes ago, inside the one clock (`RECENT_ACTIVITY_MS`, 15 minutes); it was an hour, inside the
      // old 1h lane clock.
      feedback: [{ message: '[working] 9 tools/44s · alive', timestamp: msAgo(5 * 60 * 1000) }]
    });
    const loops = build({ historyItems: [fossil, liveSibling] });

    const fossilLoop = loops.find((l) => l.loopId === 'h-lineage-old');
    assert.ok(
      Number.isFinite(fossilLoop.lineageLastActivityMs),
      'sanity: the lineage clock really is populated for this row — otherwise the gate could not fire'
    );
    assert.ok(
      NOW_MS - fossilLoop.lineageLastActivityMs < FOSSIL_AGE_MS,
      'sanity: and it is inside the threshold'
    );

    assert.ok(!eligibleIds(loops).includes('h-lineage-old'), 'a row whose lineage is alive must never be stamped');
    // Attributed to the LANE gate, not to gate 2: a heartbeat on another
    // delivery of the step five minutes ago is inside the one clock, and every
    // delivery of a step reads the step, so the row classifies `working`. It is
    // refused before gate 2 is even reached.
    // Two independent guards then, arranged front to back; the next test
    // covers the window where gate 2 is the one that fires.
    assert.equal(reasonFor(loops, 'h-lineage-old'), 'not-silent-or-blocked');
  });

  test('a row whose lineage sibling heartbeated 2 DAYS ago is excluded by GATE 2, attributed to the lineage', () => {
    // The window that makes gate 2's lineage attribution reachable: older
    // than RECENT_ACTIVITY_MS (15 min, so the lane is `silent`, not `working`)
    // but newer than FOSSIL_AGE_MS (7d, so the row is not a fossil). This is
    // the case the plan's T3 is really about — a lineage that is quiet but
    // demonstrably not dead.
    const fossil = historyItem({
      id: 'h-lineage-2d-old', issueIdentifier: 'LIN-915', rootItemId: 'root-3',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10),
      feedback: [{ message: '[working] 4 tools/20s · alive', timestamp: daysAgo(10) }]
    });
    const sibling = historyItem({
      id: 'h-lineage-2d-fresh', issueIdentifier: 'LIN-916', rootItemId: 'root-3',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10),
      feedback: [{ message: '[working] 9 tools/44s · alive', timestamp: daysAgo(2) }]
    });
    const loops = build({ historyItems: [fossil, sibling] });
    const fossilLoop = loops.find((l) => l.loopId === 'h-lineage-2d-old');

    const ageOfLineage = NOW_MS - fossilLoop.lineageLastActivityMs;
    assert.ok(ageOfLineage > RECENT_ACTIVITY_MS, 'sanity: past the lane-stale threshold, so the lane is silent not working');
    assert.ok(ageOfLineage < FOSSIL_AGE_MS, 'sanity: but inside the fossil threshold, so the lineage is not dead');
    assert.equal(
      classifyLoop(fossilLoop, { superseded: computeSupersededLoopIds(loops), now: NOW_MS, staleMs: RECENT_ACTIVITY_MS }),
      'silent',
      'sanity: it really does reach the lane gate as a selected lane'
    );

    assert.ok(!eligibleIds(loops).includes('h-lineage-2d-old'), 'a quiet-but-alive lineage must still block the stamp');
    assert.equal(reasonFor(loops, 'h-lineage-2d-old'), 'lineage-alive', 'and gate 2 attributes it to the lineage, not to its own activity');

    // The witness that this is really about the lineage: the row's OWN
    // signals alone are well past the threshold.
    const ownOnly = rowClockMs({ ...fossilLoop, lineageLastActivityMs: null });
    assert.ok(NOW_MS - ownOnly > FOSSIL_AGE_MS, 'its own activity is ancient — only the lineage keeps it alive');
  });

  test('control: the SAME row with no fresh lineage sibling IS selected', () => {
    const fossil = historyItem({
      id: 'h-lineage-solo', issueIdentifier: 'LIN-912', rootItemId: 'root-2',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10),
      feedback: [{ message: '[working] 4 tools/20s · alive', timestamp: daysAgo(10) }]
    });
    assert.deepEqual(eligibleIds(build({ historyItems: [fossil] })), ['h-lineage-solo']);
  });

  test('lineageLastActivityMs === null is INERT — neither a free pass nor a blanket refusal', () => {
    // A lineage that never parsed a heartbeat contributes nothing to
    // Math.max. The row is then judged on its OWN signals: old own-activity
    // is selected, recent own-activity is not.
    const oldOwn = historyItem({
      id: 'h-nulllin-old', issueIdentifier: 'LIN-913',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10)
    });
    const recentOwn = historyItem({
      id: 'h-nulllin-recent', issueIdentifier: 'LIN-914',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10),
      feedback: [{ message: '[blocked] need a decision', timestamp: msAgo(2 * 60 * 60 * 1000) }]
    });

    const oldLoops = build({ historyItems: [oldOwn] });
    assert.equal(oldLoops[0].lineageLastActivityMs, null, 'sanity: no lineage heartbeat was ever parsed');
    assert.deepEqual(eligibleIds(oldLoops), ['h-nulllin-old'], 'null lineage is not a blanket refusal');

    const recentLoops = build({ historyItems: [recentOwn] });
    assert.equal(recentLoops[0].lineageLastActivityMs, null, 'sanity: same null lineage');
    assert.deepEqual(eligibleIds(recentLoops), [], 'null lineage is not a free pass either');
  });
});

// ─── The F3 gate: silent by heartbeats, recent by raw feedback ─────────────

describe('fossil pass F3 gate — the row\'s own raw, unfiltered feedback', () => {
  test('a row whose heartbeat clock is 10 days stale but whose OWN feedback carries a [blocked] 2 hours ago is NOT selected', () => {
    // This is the gap gate 2 cannot see: parseHeartbeats filters to
    // heartbeat-shaped messages, so a [blocked] marker contributes nothing to
    // telemetry.metrics or to a sibling's lineage clock.
    const row = historyItem({
      id: 'h-f3-blocked', issueIdentifier: 'LIN-920',
      dispatchedAt: daysAgo(10), resolvedAt: daysAgo(10),
      feedback: [
        { message: '[working] 3 tools/12s · alive', timestamp: daysAgo(10) },
        { message: '[blocked] need a decision on the auth flow', timestamp: msAgo(2 * 60 * 60 * 1000) }
      ]
    });
    const loops = build({ historyItems: [row] });

    // Sanity: gate 2 ALONE would have allowed this row through — that is what
    // makes gate 3 load-bearing rather than redundant.
    assert.ok(
      NOW_MS - rowClockMs(loops[0]) > FOSSIL_AGE_MS,
      'sanity: the heartbeat-based clock alone reads this row as ancient'
    );
    assert.ok(
      NOW_MS - ownRawLastActivityMs(loops[0]) < FOSSIL_AGE_MS,
      'sanity: but its own RAW feedback carries activity inside the threshold'
    );

    assert.deepEqual(eligibleIds(loops), [], 'the F3 gate must refuse it');
    assert.equal(reasonFor(loops, 'h-f3-blocked'), 'own-row-recent-activity');
  });

  test('a recent DECISION entry (kind: decision, skipped by parseHeartbeats) also refuses the row', () => {
    const row = historyItem({
      id: 'h-f3-decision', issueIdentifier: 'LIN-921',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [
        { message: '[working] 3 tools/12s · alive', timestamp: daysAgo(12) },
        { message: '[decision] which auth flow?', kind: 'decision', timestamp: msAgo(3 * 60 * 60 * 1000) }
      ]
    });
    const loops = build({ historyItems: [row] });

    assert.ok(NOW_MS - rowClockMs(loops[0]) > FOSSIL_AGE_MS, 'sanity: invisible to the heartbeat clock');
    assert.deepEqual(eligibleIds(loops), [], 'any feedback kind counts for gate 3, not just heartbeats');
  });

  test('a recent [evidence] entry also refuses the row', () => {
    const row = historyItem({
      id: 'h-f3-evidence', issueIdentifier: 'LIN-922',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [
        { message: '[working] 3 tools/12s · alive', timestamp: daysAgo(12) },
        { message: '[evidence] PR opened · https://example.com/pr/1', timestamp: msAgo(4 * 60 * 60 * 1000) }
      ]
    });
    assert.deepEqual(eligibleIds(build({ historyItems: [row] })), []);
  });

  test('control: the same row with its non-heartbeat activity ALSO past the threshold IS selected', () => {
    const row = historyItem({
      id: 'h-f3-old', issueIdentifier: 'LIN-923',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [
        { message: '[working] 3 tools/12s · alive', timestamp: daysAgo(12) },
        { message: '[blocked] need a decision on the auth flow', timestamp: daysAgo(9) }
      ]
    });
    assert.deepEqual(eligibleIds(build({ historyItems: [row] })), ['h-f3-old']);
  });

  test('gate 3 can only SHRINK the eligible set relative to gate 2 alone (it cannot reopen F1)', () => {
    // Property check over a mixed fixture: every row gate 3 admits was
    // already admitted by gate 2, so the eligible set is a subset of the
    // gate-2-only set — never a superset.
    const rows = [
      historyItem({ id: 'p-1', issueIdentifier: 'LIN-930', dispatchedAt: daysAgo(9), resolvedAt: daysAgo(9) }),
      historyItem({
        id: 'p-2', issueIdentifier: 'LIN-931', dispatchedAt: daysAgo(9), resolvedAt: daysAgo(9),
        feedback: [{ message: '[blocked] fresh', timestamp: msAgo(60 * 60 * 1000) }]
      }),
      historyItem({ id: 'p-3', issueIdentifier: 'LIN-932', dispatchedAt: daysAgo(2), resolvedAt: daysAgo(2) }),
      historyItem({
        id: 'p-4', issueIdentifier: 'LIN-933', dispatchedAt: daysAgo(20), resolvedAt: daysAgo(20),
        feedback: [{ message: '[working] 1 tools/2s · alive', timestamp: daysAgo(19) }]
      })
    ];
    const loops = build({ historyItems: rows });
    const gate2Only = loops
      .filter((l) => NOW_MS - rowClockMs(l) > FOSSIL_AGE_MS)
      .map((l) => l.loopId);
    const selected = eligibleIds(loops);

    for (const id of selected) {
      assert.ok(gate2Only.includes(id), `${id} was selected but would NOT have passed gate 2 alone — gate 3 must never grow the set`);
    }
    assert.ok(selected.length < gate2Only.length, 'and on this fixture it genuinely does shrink it');
  });
});

// ─── T4: a live queue sibling ──────────────────────────────────────────────

describe('fossil pass T4 — a row with a live queue sibling is never stamped', () => {
  test('a fossil sharing sessionGroupId with a still-QUEUED (source: live) row is excluded', () => {
    const fossil = historyItem({
      id: 'h-sib-fossil', issueIdentifier: 'LIN-940', sessionGroupId: 'grp-live',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12)
    });
    const queuedSibling = liveItem({
      id: 'l-sib-queued', issueIdentifier: 'LIN-941', sessionGroupId: 'grp-live'
    });
    const loops = build({ historyItems: [fossil], liveItems: [queuedSibling] });

    const fossilLoop = loops.find((l) => l.loopId === 'h-sib-fossil');
    assert.ok(hasLiveSessionGroupSibling(fossilLoop, loops), 'sanity: the scan sees the queued sibling');
    assert.ok(!eligibleIds(loops).includes('h-sib-fossil'));
    assert.equal(reasonFor(loops, 'h-sib-fossil'), 'live-session-group-sibling');
  });

  test('control: the same fossil with no queued sibling IS selected', () => {
    const fossil = historyItem({
      id: 'h-sib-solo', issueIdentifier: 'LIN-942', sessionGroupId: 'grp-dead',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12)
    });
    assert.deepEqual(eligibleIds(build({ historyItems: [fossil] })), ['h-sib-solo']);
  });

  test('a followUpTo successor excludes the row too — via an EXPLICIT superseded check, because classifyLoop alone does not', () => {
    const original = historyItem({
      id: 'h-superseded', issueIdentifier: 'LIN-943',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [{ message: '[blocked] need a decision', timestamp: daysAgo(12) }]
    });
    const followUp = historyItem({
      id: 'h-successor', issueIdentifier: 'LIN-944', followUpTo: 'h-superseded',
      dispatchedAt: daysAgo(1), resolvedAt: daysAgo(1),
      feedback: [{ message: '[done] resumed and finished', timestamp: daysAgo(1) }]
    });
    const loops = build({ historyItems: [original, followUp] });

    // NOT via classifyLoop, contrary to the plan's settled design call 2: a
    // superseded blocked row classifies `silent` (pinned independently by
    // tests/unit/observer-sweep.test.js:341), which is a SELECTED lane. The
    // script therefore carries an explicit `superseded.has(loopId)` check;
    // without it this row would be stamped. See the comment at that check.
    assert.equal(
      classifyLoop(loops.find((l) => l.loopId === 'h-superseded'), {
        superseded: computeSupersededLoopIds(loops), now: NOW_MS, staleMs: RECENT_ACTIVITY_MS
      }),
      'silent',
      'the plan claimed `unknown` here; it is `silent`, which is why the explicit check is needed'
    );
    assert.ok(!eligibleIds(loops).includes('h-superseded'), 'a row answered by a follow-up must never be stamped');
    assert.equal(reasonFor(loops, 'h-superseded'), 'superseded-by-follow-up');
  });

  test('null sessionGroupId matches no sibling (the chosen N3 semantics), and such a row is still judged on gates 2 and 3', () => {
    const legacyFossil = historyItem({
      id: 'h-nogroup', issueIdentifier: 'LIN-945', sessionGroupId: null,
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12)
    });
    const legacyQueued = liveItem({ id: 'l-nogroup', issueIdentifier: 'LIN-946', sessionGroupId: null });
    const loops = build({ historyItems: [legacyFossil], liveItems: [legacyQueued] });

    const fossilLoop = loops.find((l) => l.loopId === 'h-nogroup');
    assert.equal(hasLiveSessionGroupSibling(fossilLoop, loops), false, 'a null group id is not a wildcard');
    assert.deepEqual(eligibleIds(loops), ['h-nogroup']);
  });
});

// ─── T5 / T6: terminal and already-resolved rows ───────────────────────────

describe('fossil pass T5 — a terminal row is never stamped', () => {
  test('a [done]-10-days-ago row is excluded and attributed to terminal', () => {
    const done = historyItem({
      id: 'h-done', issueIdentifier: 'LIN-950',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [{ message: '[done] shipped', timestamp: daysAgo(10) }]
    });
    const loops = build({ historyItems: [done] });

    assert.equal(loops[0].ownEnd?.status, 'done', 'sanity: the row really posted its [done] (LIN-4623: its own end, `ownEnd`)');
    assert.deepEqual(eligibleIds(loops), []);
    assert.equal(reasonFor(loops, 'h-done'), 'terminal');
  });

  test('[failed] and [aborted] are terminal too', () => {
    for (const marker of ['[failed] gave up', '[aborted] cancelled mid-run']) {
      const row = historyItem({
        id: `h-term-${marker.slice(1, 5)}`, issueIdentifier: 'LIN-951',
        dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
        feedback: [{ message: marker, timestamp: daysAgo(10) }]
      });
      const loops = build({ historyItems: [row] });
      assert.deepEqual(eligibleIds(loops), [], `${marker} must never be stamped`);
    }
  });
});

describe('fossil pass T6 — cancelled/expired rows are never selected', () => {
  test('a cancelled row and an expired row are both excluded as not-taken', () => {
    const cancelled = historyItem({
      id: 'h-cancelled', issueIdentifier: 'LIN-960', status: 'cancelled',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      feedback: [{ message: '[blocked] stale, cancelled after', timestamp: daysAgo(12) }]
    });
    const expired = historyItem({
      id: 'h-expired', issueIdentifier: 'LIN-961', status: 'expired',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12)
    });
    const loops = build({ historyItems: [cancelled, expired] });

    assert.deepEqual(eligibleIds(loops), []);
    assert.equal(reasonFor(loops, 'h-cancelled'), 'not-taken');
    assert.equal(reasonFor(loops, 'h-expired'), 'not-taken');
  });

  test('an already-stamped row is skipped as already-stamped — the pass is idempotent', () => {
    const stamped = historyItem({
      id: 'h-stamped', issueIdentifier: 'LIN-962',
      dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
      bookkeeping: { at: daysAgo(1), by: 'operator-1', reason: 'fossil-pass-lin2633' }
    });
    const loops = build({ historyItems: [stamped] });

    assert.deepEqual(eligibleIds(loops), []);
    assert.equal(reasonFor(loops, 'h-stamped'), 'already-stamped');
  });
});

// ─── T10: the safe default, expressed positively ───────────────────────────

describe('fossil pass T10 — an inconclusive activity read leaves the row unstamped', () => {
  test('a row whose activity cannot be established as a finite instant is treated as LIVE', () => {
    // Positive framing: eligibility REQUIRES proof of silence. A row with no
    // establishable activity instant has no such proof, so it is left alone —
    // rather than being swept up by a "stamp unless proven live" default,
    // which on a failed read degrades to "stamp everything".
    const loops = build({
      historyItems: [historyItem({ id: 'h-ok', issueIdentifier: 'LIN-970', dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12) })]
    });
    // Force the inconclusive shape onto a REAL built loop (rather than
    // fixturing a malformed dispatch, which `_buildLoops` would drop
    // outright): zero every activity signal the way a failed derivation
    // would leave them.
    const inconclusive = { ...loops[0], loopId: 'h-inconclusive', dispatchedAt: null, agentTimestamp: null, telemetry: { metrics: [] }, lineageLastActivityMs: null };

    assert.equal(rowClockMs(inconclusive), 0, 'sanity: no activity signal can be established');
    const proof = isProvenSilent(inconclusive, NOW_MS);
    assert.equal(proof.silent, false, 'an unestablishable clock must never read as silent');
    assert.equal(proof.reason, 'inconclusive-activity');

    const result = select([inconclusive]);
    assert.deepEqual(result.eligible, [], 'and it must not be stamped');
    // Through the full chain this row is refused one gate EARLIER, by
    // classifyLoop's own zero-activity guard (`lib/observer-sweep.js`, the
    // `loopLastActivityMs(loop) === 0` branch) which emits `unknown` — a
    // second, independent conservative guard in front of the one asserted
    // above, not a weaker one. Either reason is a refusal; what must never
    // happen is selection.
    assert.ok(
      ['not-silent-or-blocked', 'inconclusive-activity'].includes(result.skipped[0].reason),
      `an inconclusive row must be refused, got reason ${result.skipped[0].reason}`
    );
  });

  test('an unparseable feedback timestamp makes the row inconclusive, never silent', () => {
    const loops = build({
      historyItems: [historyItem({
        id: 'h-badts', issueIdentifier: 'LIN-971',
        dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
        feedback: [{ message: '[working] beat', timestamp: daysAgo(12) }]
      })]
    });
    const corrupted = { ...loops[0], feedback: [{ message: '[working] beat', timestamp: 'not-a-date' }] };

    assert.equal(ownRawLastActivityMs(corrupted), null, 'an unparseable entry cannot be proven old');
    assert.equal(isProvenSilent(corrupted, NOW_MS).reason, 'inconclusive-activity');
    assert.deepEqual(select([corrupted]).eligible, [], 'so the row is left alone');
  });

  test('epochMs returns null (never 0) for an unparseable value — 0 would read as ancient-therefore-stampable', () => {
    assert.equal(epochMs(null), null);
    assert.equal(epochMs(undefined), null);
    assert.equal(epochMs('not-a-date'), null);
    assert.equal(epochMs(NaN), null);
    assert.equal(epochMs(new Date('nope')), null);
    assert.equal(epochMs('2026-09-05T12:00:00.000Z'), NOW_MS);
    assert.equal(epochMs(NOW_MS), NOW_MS);
    assert.equal(epochMs(new Date(NOW_MS)), NOW_MS);
  });
});

// ─── Report grouping primitives ────────────────────────────────────────────

describe('fossil pass — age bucketing', () => {
  test('bucket boundaries are lower-inclusive/upper-exclusive, so no age double-counts', () => {
    const day = 24 * 60 * 60 * 1000;
    assert.equal(bucketForAge(7 * day), '7-10d');
    assert.equal(bucketForAge(9.9 * day), '7-10d');
    assert.equal(bucketForAge(10 * day), '10-14d');
    assert.equal(bucketForAge(14 * day), '14-21d');
    assert.equal(bucketForAge(21 * day), '21-30d');
    assert.equal(bucketForAge(30 * day), '>30d');
    assert.equal(bucketForAge(60 * day), '>30d');
  });

  test('the bucket set is exactly the five the report promises', () => {
    assert.deepEqual(AGE_BUCKETS.map((b) => b.key), ['7-10d', '10-14d', '14-21d', '21-30d', '>30d']);
  });

  test('a selected row carries its bucket and lane, and the counts reconcile with the eligible list', () => {
    const rows = [
      historyItem({ id: 'b-8d', issueIdentifier: 'LIN-980', dispatchedAt: daysAgo(8), resolvedAt: daysAgo(8) }),
      historyItem({ id: 'b-12d', issueIdentifier: 'LIN-981', dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12) }),
      historyItem({
        id: 'b-16d-blocked', issueIdentifier: 'LIN-982', dispatchedAt: daysAgo(16), resolvedAt: daysAgo(16),
        feedback: [{ message: '[blocked] need a decision', timestamp: daysAgo(16) }]
      })
    ];
    const result = select(build({ historyItems: rows }));

    assert.equal(result.eligible.length, 3);
    assert.equal(result.bucketCounts['7-10d'], 1);
    assert.equal(result.bucketCounts['10-14d'], 1);
    assert.equal(result.bucketCounts['14-21d'], 1);
    assert.equal(result.bucketCounts['>30d'], 0, 'the retention edge keeps this empty');
    assert.equal(result.laneCounts.silent, 2);
    assert.equal(result.laneCounts.blocked, 1);
    assert.equal(
      Object.values(result.bucketCounts).reduce((a, b) => a + b, 0), result.eligible.length,
      'bucket counts must reconcile against the eligible list'
    );
    assert.equal(
      result.laneCounts.silent + result.laneCounts.blocked, result.eligible.length,
      'lane counts must reconcile too'
    );
  });

  test('every skipped row carries exactly one reason, so the skip counts partition the corpus', () => {
    const rows = [
      historyItem({ id: 'm-fresh', issueIdentifier: 'LIN-990', dispatchedAt: daysAgo(1), resolvedAt: daysAgo(1) }),
      historyItem({ id: 'm-cancelled', issueIdentifier: 'LIN-991', status: 'cancelled', dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12) }),
      historyItem({
        id: 'm-done', issueIdentifier: 'LIN-992', dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12),
        feedback: [{ message: '[done] shipped', timestamp: daysAgo(11) }]
      }),
      historyItem({ id: 'm-fossil', issueIdentifier: 'LIN-993', dispatchedAt: daysAgo(12), resolvedAt: daysAgo(12) })
    ];
    const result = select(build({ historyItems: rows }));

    assert.equal(result.eligible.length + result.skipped.length, 4, 'every row is accounted for exactly once');
    const totalSkips = Object.values(result.skippedCounts).reduce((a, b) => a + b, 0);
    assert.equal(totalSkips, result.skipped.length, 'the counts sum to the itemised list');
  });
});

// ─── LIN-2991/LIN-3022 A1: the fossil guard (regression, per plan-review 18a547e2) ─

describe('fossil pass — answered-decision guard (LIN-2991 §2, plan-review 18a547e2 correction A1)', () => {
  // A1: unlike every other new test this ticket adds, this one is NOT
  // expected to be red against unfixed code — the plan-review's own probe at
  // 63da5387 found the row already classifies `resolved` today, through the
  // scalar `isDecisionAnswered`. It is a REGRESSION GUARD, exempted from the
  // "a test that already passes unmodified is not evidence" rule. Its only
  // valid red witness is the mutation below: reverting
  // `isDecisionAnsweredInLineage`'s `if (!answeredByLineage) return
  // isDecisionAnswered(loop);` own-loop fallback (scripts/fossil-pass-lin2633.js's
  // `selectFossilRows` deliberately passes no `answeredByLineage` map at all,
  // per A2/A3), which would let this old, still-`[blocked]` row become
  // eligible for a `--execute` bookkeeping stamp — a real widening of an
  // operator write script's selection set.
  test('an old, [blocked] row is resolved, not eligible, once its lineage\'s question has settled; its own answer stamp alone no longer discharges it (LIN-4538)', () => {
    const rows = [
      historyItem({
        id: 'h-ans-fossil', issueIdentifier: 'LIN-994', dispatchedAt: daysAgo(20), resolvedAt: daysAgo(20),
        feedback: [
          { message: '[blocked] need a decision', timestamp: daysAgo(20) },
          {
            kind: 'decision', timestamp: daysAgo(20),
            message: `[decision] ${JSON.stringify({ decision_id: 'h-ans', question: 'Proceed?', options: [{ id: 'a', label: 'Go' }, { id: 'b', label: 'Hold' }] })}`
          },
          { kind: 'decision-answer', timestamp: daysAgo(20), message: JSON.stringify({ decision_id: 'h-ans' }) }
        ]
      })
    ];
    const loops = build({ historyItems: rows });
    const superseded = computeSupersededLoopIds(loops);
    const standing = new Map([[loops[0].lineageId ?? loops[0].loopId, 'settled']]);
    assert.equal(
      classifyLoop(loops[0], { superseded, now: NOW_MS, staleMs: RECENT_ACTIVITY_MS }), 'blocked',
      'the answer stamp on the row\'s own feedback no longer discharges it: the question record does'
    );
    assert.equal(classifyLoop(loops[0], { superseded, now: NOW_MS, staleMs: RECENT_ACTIVITY_MS, questionStanding: standing }), 'resolved');

    const result = selectFossilRows({ loops, now: NOW_MS, questionStanding: standing });
    assert.deepEqual(result.eligible, [], 'a resolved row is not silent-or-blocked, so it must never reach eligible');
    assert.equal(result.skipped.find((s) => s.loopId === 'h-ans-fossil')?.reason, 'not-silent-or-blocked');
  });
});

// ─── LIN-3036 review L2: the withdrawn sibling of the answered-decision guard ─

describe('fossil pass — withdrawn-decision guard (LIN-2891/LIN-3036 Surface 6 caller 3)', () => {
  // L2: caller 3 (`selectFossilRows`) is the one `classifyLoop` call site that
  // passes no `answeredByLineage` map, so it was only ever witnessed through
  // direct no-map `classifyLoop` calls. This drives `selectFossilRows` itself
  // and pins that a withdrawn blocked row is discharged by the item-scoped
  // withdrawal read on the loop's OWN feedback — skipped as
  // `not-silent-or-blocked` and never eligible for a stamp. Dropping
  // `|| isDecisionWithdrawn(loop)` from `classifyLoop` (mutation M10) leaves the
  // row `blocked` here, so it falls through the lane gate into `eligible`.
  test('an old, [blocked] row is resolved, not eligible, once its lineage\'s question has settled; a withdrawal stamp alone no longer discharges it (LIN-4538)', () => {
    const rows = [
      historyItem({
        id: 'h-withdrawn-fossil', issueIdentifier: 'LIN-995', dispatchedAt: daysAgo(20), resolvedAt: daysAgo(20),
        feedback: [
          { message: '[blocked] need a decision', timestamp: daysAgo(20) },
          {
            kind: 'decision', timestamp: daysAgo(20),
            message: `[decision] ${JSON.stringify({ decision_id: 'h-wd', question: 'Proceed?', options: [{ id: 'a', label: 'Go' }, { id: 'b', label: 'Hold' }] })}`
          },
          { kind: 'decision-withdrawn', timestamp: daysAgo(20), message: JSON.stringify({ decision_id: 'h-wd', reason: 'asker retracted it' }) }
        ]
      })
    ];
    const loops = build({ historyItems: rows });
    assert.equal(loops[0].wakeMarker, 'blocked', 'sanity: the blocked marker is really present');
    assert.equal(loops[0].withdrawal?.decisionId, 'h-wd', 'sanity: the withdrawal derives onto the loop');
    const superseded = computeSupersededLoopIds(loops);
    const standing = new Map([[loops[0].lineageId ?? loops[0].loopId, 'settled']]);
    assert.equal(
      classifyLoop(loops[0], { superseded, now: NOW_MS, staleMs: RECENT_ACTIVITY_MS }), 'blocked',
      'a withdrawal on the row\'s own feedback no longer discharges it: the question record does (LIN-4538)'
    );
    assert.equal(classifyLoop(loops[0], { superseded, now: NOW_MS, staleMs: RECENT_ACTIVITY_MS, questionStanding: standing }), 'resolved');

    const result = selectFossilRows({ loops, now: NOW_MS, questionStanding: standing });
    assert.deepEqual(result.eligible, [], 'a resolved row is not silent-or-blocked, so it must never reach eligible (never stamped)');
    assert.equal(result.skipped.find((s) => s.loopId === 'h-withdrawn-fossil')?.reason, 'not-silent-or-blocked');
  });
});
