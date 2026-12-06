// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/periodical-runs.js's `foldPeriodicalRuns` (LIN-1827,
 * sub-ticket of LIN-373 Approach C). Two layers, per the plan's test
 * strategy (mirroring tests/unit/dispatch-store-add-feedback-atomic.test.js's
 * own split):
 *  - Hand-fixture (most of this file): no store, no mock, no backend — every
 *    row is a literal JS object built by the factories below, feeding the
 *    pure fold directly.
 *  - Round-trip (bottom describe block): a real `MangoClient` over a tmpdir,
 *    never `tests/fixtures/mock-collection.js` — the mock honours exclusion
 *    projections (`{field: 0}`) only and silently no-ops on
 *    `PERIODICAL_PROJECTION`'s inclusion form (`{field: 1}`), so it cannot
 *    fail on a wrong projection or prove read-order behaviour the way a real
 *    engine can.
 *
 * Load-bearing assertions in this file:
 *  - `lastDispatchedAt` is a MAX over matched `taken` history rows'
 *    `dispatchedAt`, independent of input order — never `rows[0]`. Two plan
 *    reviews on this ticket caught an unpinned version of this property; the
 *    "order independence" describe block below is the test that exists
 *    specifically to close it, with a non-max row placed FIRST in the input
 *    array so an `rows[0]` implementation fails unconditionally.
 *  - `due`/`recent` is compared in MILLISECONDS against the cadence boundary,
 *    never through the floored `daysSince` display field, and the boundary
 *    is inclusive (`>=`) — at exactly one cadence period elapsed the state
 *    is `due`.
 *  - Only `status === 'taken'` history rows count as run evidence;
 *    `followUpTo`/`abort` exclude a row from evidence unconditionally; any
 *    live queue row reads `recent` regardless of what history alone says.
 *  - `never` vs `unknown` split on `effectiveHorizonMs = Math.min(horizonMs,
 *    historyTtlMs)` vs `historyTtlMs` — `unknown` is unreachable by any
 *    production caller at HEAD (both default to 30 days) but is pinned here
 *    as a defensive branch for a narrower horizon.
 *  - The join resolves `periodicalId` first, falls back to an
 *    exact-or-`"+ Autopilot"`-suffix title match ONLY for rows with no
 *    `periodicalId`, and an ambiguous title match or a stamped-but-unmatched
 *    `periodicalId` both resolve to no template, silently.
 *
 * Run: `npm run test:unit` (or `node --test tests/unit/periodical-runs.test.js`).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import {
  foldPeriodicalRuns,
  resolveCadenceMs,
  CADENCE_MS,
  DEFAULT_CADENCE_MS,
  DEFAULT_HORIZON_MS
} from '../../lib/periodical-runs.js';
import { PERIODICAL_PROJECTION, PERIODICAL_HISTORY_PROJECTION, DispatchQueueStore } from '../../lib/dispatch-store.js';
import { PERIODICALS, resolvePeriodicalIdFromGateMarker, buildPeriodicalGateMarker } from '../../lib/periodicals.js';

const WEEK_MS = CADENCE_MS.weekly;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-08-03T00:00:00.000Z').getTime();
const HISTORY_TTL_MS = 30 * DAY_MS;
const URL_KEY = 'acme';

// ── Fixture factories ───────────────────────────────────────────────────────

/** Mirrors a PERIODICALS registry entry (lib/periodicals.js's PeriodicalTemplate typedef, :93-104). */
function template(over = {}) {
  return {
    id: 'documentation-review',
    title: 'Documentation Review',
    mode: 'corrective',
    cadence: 'weekly',
    scope: 'repo',
    ...over
  };
}

/** Mirrors `_formatItem`'s output (lib/dispatch-store.js:1826) as read under PERIODICAL_PROJECTION — a queue row carries no `status` field at all. */
function queueRow(over = {}) {
  return {
    kind: 'custom',
    periodicalId: null,
    promptName: 'Prompt',
    followUpTo: null,
    abort: false,
    ...over
  };
}

/**
 * Mirrors `_formatHistoryItem`'s output (lib/dispatch-store.js:1301) as read
 * under PERIODICAL_HISTORY_PROJECTION. Defaults to a terminal `[done]` marker
 * (LIN-2385) so the ~38 existing positive-evidence call sites in this file
 * keep passing under the new gate without each being individually touched —
 * a call site that wants to exercise the negative (no-marker / non-`done`
 * marker) direction passes `feedback` explicitly (see the evidence-rules
 * describe block below).
 */
function historyRow(over = {}) {
  // LIN-4623: the default [done] lands five minutes after the row's own dispatch. It was pinned to 2026-07-01, so a row
  // dispatched later posted its end before it existed, which the step-state rule reads as the step picked up again.
  const dispatchedAt = over.dispatchedAt ?? '2026-07-01T00:00:00.000Z';
  return {
    kind: 'custom',
    periodicalId: null,
    promptName: 'Prompt',
    dispatchedAt,
    status: 'taken',
    followUpTo: null,
    abort: false,
    feedback: [{ message: '[done] Task completed', timestamp: Number.isFinite(Date.parse(dispatchedAt)) ? new Date(Date.parse(dispatchedAt) + 5 * 60_000).toISOString() : '2026-07-01T00:05:00.000Z' }],
    ...over
  };
}

// ── T18 (LIN-2653): the pinned reader `foldPeriodicalRuns` ──────────────────
//
// The fossil pass writes only `bookkeeping` and never touches `status`, so a
// stamped history row must fold IDENTICALLY to the same row unstamped. The
// fold counts a row as run evidence only when it is both `status: 'taken'` and
// carries a terminal `done` marker (LIN-2385); the stamp changes neither, so a
// stamped row must keep contributing exactly as before — the cadence clock must
// not move just because an operator retired a different, unrelated row.

describe('T18 — foldPeriodicalRuns is unchanged for a bookkeeping-stamped row (LIN-2653)', () => {
  const STAMP = { at: '2026-07-15T00:00:00.000Z', by: 'operator-1', reason: 'fossil-pass-lin2633' };

  test('a stamped evidence row folds byte-identically to its unstamped twin', () => {
    const t = template({ id: 'documentation-review' });
    // In-horizon on purpose: the fixture default (2026-07-01) is 33 days
    // before NOW and would count as NO evidence, making a byte-identity
    // assertion vacuously true over two empty folds.
    const base = { periodicalId: 'documentation-review', repo: 'harbour', dispatchedAt: '2026-08-02T00:00:00.000Z' };

    const before = foldPeriodicalRuns([t], { historyRows: [historyRow(base)] }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    const after = foldPeriodicalRuns([t], { historyRows: [historyRow({ ...base, bookkeeping: STAMP })] }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });

    assert.deepStrictEqual(after, before,
      'the whole fold result must be byte-identical — runs, state, daysSince, lastDispatchedAt, repos');
    assert.equal(after[0].runs, 1, 'sanity: the row really did count as evidence');
    assert.equal(after[0].state, before[0].state);
  });

  test('a stamped row still counts as run evidence — the stamp does not silently retire the cadence clock', () => {
    const t = template({ id: 'documentation-review' });
    const stamped = historyRow({ periodicalId: 'documentation-review', dispatchedAt: '2026-08-02T00:00:00.000Z', bookkeeping: STAMP });

    const [result] = foldPeriodicalRuns([t], { historyRows: [stamped] }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });

    assert.equal(result.runs, 1, 'a stamped row is still a run');
    assert.equal(result.state, 'recent', 'and still resets the cadence clock');
    assert.ok(result.lastDispatchedAt, 'and still carries its dispatch instant');
  });

  test('the fold is blind to the stamp across every state it can emit', () => {
    const t = template({ id: 'documentation-review' });
    // due (old evidence), recent (fresh evidence), never (no evidence at all).
    const cases = [
      ['recent', [historyRow({ periodicalId: 'documentation-review', dispatchedAt: '2026-08-02T00:00:00.000Z' })]],
      ['due', [historyRow({ periodicalId: 'documentation-review', dispatchedAt: '2026-06-01T00:00:00.000Z' })]],
      ['never', []]
    ];
    for (const [label, rows] of cases) {
      const before = foldPeriodicalRuns([t], { historyRows: rows }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
      const stampedRows = rows.map((r) => ({ ...r, bookkeeping: STAMP }));
      const after = foldPeriodicalRuns([t], { historyRows: stampedRows }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
      assert.deepStrictEqual(after, before, `fold must be identical for the ${label} case`);
    }
  });
});

// ── resolveCadenceMs ─────────────────────────────────────────────────────────

describe('resolveCadenceMs', () => {
  test("'weekly' resolves to WEEK_MS", () => {
    assert.equal(resolveCadenceMs('weekly'), WEEK_MS);
  });

  test("'WEEKLY' normalises via case/whitespace, same as 'weekly'", () => {
    assert.equal(resolveCadenceMs('  WEEKLY  '), WEEK_MS);
  });

  test('undefined falls back to DEFAULT_CADENCE_MS', () => {
    // The cadence-vocabulary table has exactly one entry whose value equals
    // the fallback (weekly === DEFAULT_CADENCE_MS), so the fallback is
    // otherwise unobservable through the fold itself — this direct export
    // test is the only thing that pins it.
    assert.equal(resolveCadenceMs(undefined), DEFAULT_CADENCE_MS);
  });

  test('an unrecognised word falls back to DEFAULT_CADENCE_MS, never throws', () => {
    assert.equal(resolveCadenceMs('monthly'), DEFAULT_CADENCE_MS);
  });

  test('a non-string falls back to DEFAULT_CADENCE_MS, never throws', () => {
    assert.equal(resolveCadenceMs(42), DEFAULT_CADENCE_MS);
    assert.equal(resolveCadenceMs(null), DEFAULT_CADENCE_MS);
    assert.equal(resolveCadenceMs({}), DEFAULT_CADENCE_MS);
  });
});

// ── All four states reachable ───────────────────────────────────────────────

describe('foldPeriodicalRuns — all four states', () => {
  test('due: a taken history row older than one cadence period, no queue row', () => {
    const t = template({ cadence: 'weekly' });
    const rows = {
      historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - WEEK_MS - DAY_MS).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'due');
  });

  test('recent: a taken history row within one cadence period, no queue row', () => {
    const t = template({ cadence: 'weekly' });
    const rows = {
      historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - DAY_MS).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'recent');
  });

  test('never: no matched row at all, and the horizon is not narrower than the reference read window', () => {
    const t = template();
    const [result] = foldPeriodicalRuns([t], {}, { now: NOW, horizonMs: DEFAULT_HORIZON_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'never');
  });

  test('unknown (synthetic): no matched row, horizon narrower than the reference read window', () => {
    // Unreachable by any production caller at HEAD — both `horizonMs` and the
    // reference `historyTtlMs` read-window input default to 30 days, so
    // `effectiveHorizonMs` always equals `historyTtlMs` in production. This
    // fixture forces `horizonMs < historyTtlMs` to exercise the defensive
    // branch directly, per research beat 3 §2 — kept so a future reader does
    // not delete it as dead code.
    const t = template();
    const [result] = foldPeriodicalRuns([t], {}, { now: NOW, horizonMs: 7 * DAY_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'unknown');
  });
});

// ── due/recent boundary, in milliseconds ────────────────────────────────────

describe('foldPeriodicalRuns — due/recent boundary (ms, inclusive)', () => {
  test('at exactly one cadence period elapsed, state is due (>=, not >)', () => {
    const t = template({ cadence: 'weekly' });
    const rows = {
      historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - WEEK_MS).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'due');
  });

  test('one millisecond short of one cadence period, state is recent', () => {
    const t = template({ cadence: 'weekly' });
    const rows = {
      historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - WEEK_MS + 1).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'recent');
  });

  test('the boundary is never read through the floored daysSince field (a same-day cadence would misfire on <1-day floors)', () => {
    // A cadence far under a day makes the point concrete: if state were
    // compared via floored daysSince (always 0 for a same-day gap), this
    // would incorrectly read `recent` forever. Comparing in ms gets it right.
    const t = template({ cadence: 'weekly' });
    const twoWeeksMs = 2 * WEEK_MS;
    const rows = {
      historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - twoWeeksMs).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'due');
    assert.equal(result.daysSince, 14);
  });
});

// ── Joins ────────────────────────────────────────────────────────────────────

describe('foldPeriodicalRuns — joins', () => {
  test('periodicalId wins over a title match when both could apply', () => {
    const docReview = template({ id: 'documentation-review', title: 'Documentation Review' });
    const secReview = template({ id: 'security-review', title: 'Security Review' });
    // promptName would title-match secReview, but periodicalId points at docReview.
    const rows = {
      historyRows: [historyRow({ periodicalId: 'documentation-review', promptName: 'Security Review', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })]
    };
    const [doc, sec] = foldPeriodicalRuns([docReview, secReview], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(doc.runs, 1);
    assert.equal(sec.runs, 0);
  });

  test('title fallback applies only when periodicalId is absent (null)', () => {
    const t = template({ id: 'documentation-review', title: 'Documentation Review' });
    const rows = {
      historyRows: [historyRow({ periodicalId: null, promptName: 'Documentation Review', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
  });

  test('title fallback matches the exact title', () => {
    const t = template({ title: 'Documentation Review' });
    const rows = { historyRows: [historyRow({ periodicalId: null, promptName: 'Documentation Review', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
  });

  test('title fallback matches the "<title> + Autopilot" suffix (Mint + Autopilot dispatch)', () => {
    const t = template({ title: 'Documentation Review' });
    const rows = { historyRows: [historyRow({ periodicalId: null, promptName: 'Documentation Review + Autopilot', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
  });

  test('title fallback is exact-or-suffix only, never a startsWith/prefix match', () => {
    const t = template({ title: 'Documentation Review' });
    const rows = { historyRows: [historyRow({ periodicalId: null, promptName: 'Documentation Review Extended', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.state, 'never');
  });

  test('an ambiguous title match (row matches two templates) resolves to no template, not shared evidence', () => {
    const a = template({ id: 'a', title: 'Shared Title' });
    const b = template({ id: 'b', title: 'Shared Title' });
    const rows = { historyRows: [historyRow({ periodicalId: null, promptName: 'Shared Title', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [resultA, resultB] = foldPeriodicalRuns([a, b], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(resultA.runs, 0);
    assert.equal(resultB.runs, 0);
  });

  test('title fallback applies to queue rows too, not just history rows (AC3)', () => {
    // Every other join test in this block runs on historyRows; _resolveTemplateForRow
    // is shared code, but "uniformly across both reads" was an inference until
    // pinned here (review F3).
    const t = template({ title: 'Documentation Review' });
    const rows = { queueRows: [queueRow({ periodicalId: null, promptName: 'Documentation Review' })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'recent');
  });

  test('a stamped-but-unmatched periodicalId (a since-removed template) contributes to nothing and throws nothing', () => {
    const t = template({ id: 'documentation-review' });
    const rows = {
      historyRows: [historyRow({ periodicalId: 'a-removed-template-id', promptName: 'Documentation Review', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })]
    };
    assert.doesNotThrow(() => {
      const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
      // No fallback to the (matching) title, per the module's join rule.
      assert.equal(result.runs, 0);
      assert.equal(result.state, 'never');
    });
  });
});

// ── LIN-2575 acceptance witness: the derived join key ────────────────────────
//
// The lane/batch shape that produced the 2026-08-23 reports: a non-'periodical'
// history row whose promptName is the lane's own batch header (matching no
// template title) and which carries no periodicalId, so the fold cannot match
// it. The dispatch seam derives the canonical id from the minted task's LIN-694
// gate marker at dispatch time (lib/periodicals.js's
// resolvePeriodicalIdFromGateMarker); stamped, the same row folds to `recent`.
// These two assertions are the witness the ticket names: unstamped = invisible,
// stamped-with-the-derived-id = run evidence.

describe('LIN-2575 — a lane-produced report row folds to recent once its dispatch stamps the derived periodicalId', () => {
  test('unstamped batch/lane row is not evidence; the same row stamped with the gate-derived id is', () => {
    const t = template({ id: 'code-quality', title: 'Code Quality Review' });
    const laneRow = historyRow({
      kind: 'implementation',
      periodicalId: null,
      promptName: 'W8 advisory reviews — overdue periodicals',
      dispatchedAt: new Date(NOW - DAY_MS).toISOString()
    });

    const [unstamped] = foldPeriodicalRuns([t], { historyRows: [laneRow] }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(unstamped.runs, 0);
    assert.equal(unstamped.state, 'never', 'no join key and no title match: the 08-23 false-`due` shape');

    // The minted Stage-2 task carries the gate marker; the registry id and the
    // marker slug DELIBERATELY differ ('code-quality-review' vs 'code-quality'),
    // so this pins the slug -> id resolution rather than a string equality.
    const mintedTaskDescription = `${buildPeriodicalGateMarker('Code Quality Review')}\n\nRun the review.`;
    const derived = resolvePeriodicalIdFromGateMarker(mintedTaskDescription);
    assert.equal(derived, 'code-quality');

    const [stamped] = foldPeriodicalRuns([t], { historyRows: [{ ...laneRow, periodicalId: derived }] }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(stamped.runs, 1);
    assert.equal(stamped.state, 'recent');
  });
});

// ── LIN-2575 close-out: the derivation × queue-branch interaction ─────────
//
// Review's ledger item 2. Stamping the derived `periodicalId` at the dispatch
// seam changes how an IN-FLIGHT edition reads, not just an archived one: a
// queue row is Rule 1 evidence (`recent`) the moment it can be joined, and a
// queue row carries no run evidence, so a stamped in-flight hop reads
// `recent` with `runs: 0` and `lastDispatchedAt: null`.
//
// That transient reading is intended, and it is transient BY CONSTRUCTION
// rather than by convention: LIN-2385's evidence gate (`status: 'taken'` AND
// a terminal `done` marker) drops the row again on archive unless the run
// actually finished. Row C is the load-bearing one — it proves the false
// reading cannot outlive the queue row. Without it, a future relaxation of
// the evidence gate could turn the transient `recent` into a permanent one
// and no test would redden.
//
// A→B is the behaviour change this ticket introduces; C is its self-correction;
// D is the ticket's acceptance witness holding end to end.

describe('LIN-2575 — a stamped in-flight edition reads recent transiently, and the evidence gate reverts it on archive', () => {
  const t = template({ id: 'code-quality', title: 'Code Quality Review' });
  // The canonical id as the dispatch seam derives it from the minted Stage-2
  // task's LIN-694 gate marker — not a literal, so this block fails if the
  // slug→id resolution ever drifts.
  const derived = resolvePeriodicalIdFromGateMarker(
    `${buildPeriodicalGateMarker('Code Quality Review')}\n\nRun the review.`
  );

  /** The lane's own batch header: matches no template title, so the title-fallback join cannot fire. */
  const LANE_PROMPT_NAME = 'W8 advisory reviews — overdue periodicals';

  function fold(rows) {
    return foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS })[0];
  }

  test('A — unstamped in-flight lane hop is invisible to the fold', () => {
    const row = fold({ queueRows: [queueRow({ kind: 'implementation', periodicalId: null, promptName: LANE_PROMPT_NAME })] });
    assert.equal(row.state, 'never');
    assert.equal(row.runs, 0);
    assert.equal(row.lastDispatchedAt, null);
  });

  test('B — the same hop, stamped by the derivation, reads recent with no run evidence', () => {
    const row = fold({ queueRows: [queueRow({ kind: 'implementation', periodicalId: derived, promptName: LANE_PROMPT_NAME })] });
    assert.equal(row.state, 'recent', 'a joinable live queue row is Rule 1 evidence');
    assert.equal(row.runs, 0, 'a queue row is not run evidence — `recent` here means in flight, not completed');
    assert.equal(row.lastDispatchedAt, null);
  });

  test('C — on archive without a terminal done marker the reading reverts: the transient recent cannot persist', () => {
    const row = fold({
      historyRows: [historyRow({
        kind: 'implementation',
        periodicalId: derived,
        promptName: LANE_PROMPT_NAME,
        dispatchedAt: new Date(NOW - DAY_MS).toISOString(),
        // Archived having never declared completion — LIN-2385's gate drops it.
        feedback: [{ message: 'Working on it', timestamp: new Date(NOW - DAY_MS).toISOString() }]
      })]
    });
    assert.equal(row.state, 'never', 'LIN-2385 gate drops the row; the stamp alone never manufactures evidence');
    assert.equal(row.runs, 0);
    assert.equal(row.lastDispatchedAt, null);
  });

  test('D — archived having reached terminal done, the stamped row is durable run evidence', () => {
    const dispatchedAt = new Date(NOW - DAY_MS).toISOString();
    const row = fold({
      historyRows: [historyRow({
        kind: 'implementation',
        periodicalId: derived,
        promptName: LANE_PROMPT_NAME,
        dispatchedAt
      })]
    });
    assert.equal(row.state, 'recent');
    assert.equal(row.runs, 1);
    assert.equal(row.lastDispatchedAt, new Date(dispatchedAt).getTime());
  });
});

// ── Evidence rules ───────────────────────────────────────────────────────────

describe('foldPeriodicalRuns — evidence rules', () => {
  // LIN-2385: the two-part rule. `status: 'taken'` is a permissive claim gate
  // (rows below still exercise it for cancelled/expired exclusion); a taken
  // row additionally needs a terminal `done`/`complete` feedback marker to
  // count as REAL run evidence — a claim that was taken and then failed, or
  // never reported, must not reset the cadence clock (the 2026-08-07
  // false-`recent` incident this ticket exists to fix).
  test("a 'taken' history row WITH a terminal [done] marker counts as run evidence", () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, status: 'taken', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
    assert.equal(result.state, 'recent');
  });

  // Explicitly constructed, not relying on historyRow()'s default — the
  // fixture the fix exists to close: a claim, no delivery.
  test("a 'taken' history row with NO feedback marker at all does not count as run evidence", () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, status: 'taken', dispatchedAt: new Date(NOW - DAY_MS).toISOString(), feedback: [] })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.lastDispatchedAt, null);
    assert.equal(result.state, 'never');
  });

  // The regression case for the 2026-08-07 incident recorded in
  // docs/reviews/recent-headwinds-review-2026-08-23.md:108 — a mint claimed
  // and then [failed] was stored 'taken' and reset the cadence clock for a
  // week under the pre-fix single-clause gate.
  test("a 'taken' history row with a terminal [failed] marker does not count as run evidence", () => {
    const t = template();
    const rows = {
      historyRows: [historyRow({
        periodicalId: t.id,
        status: 'taken',
        dispatchedAt: new Date(NOW - DAY_MS).toISOString(),
        feedback: [{ message: '[failed] remote-control never connected', timestamp: new Date(NOW - DAY_MS).toISOString() }]
      })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.lastDispatchedAt, null);
    assert.equal(result.state, 'never');
  });

  // Both accepted markers count, not just [done].
  test("a 'taken' history row with a terminal [complete] marker also counts as run evidence", () => {
    const t = template();
    const rows = {
      historyRows: [historyRow({
        periodicalId: t.id,
        status: 'taken',
        dispatchedAt: new Date(NOW - DAY_MS).toISOString(),
        feedback: [{ message: '[complete] done', timestamp: new Date(NOW - DAY_MS).toISOString() }]
      })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
    assert.equal(result.state, 'recent');
  });

  test("a 'cancelled' history row is excluded from runs and lastDispatchedAt", () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, status: 'cancelled', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.lastDispatchedAt, null);
    assert.equal(result.state, 'never');
  });

  test("an 'expired' history row is excluded from runs and lastDispatchedAt", () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, status: 'expired', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.state, 'never');
  });

  test('a history row with followUpTo set is excluded even when otherwise taken', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, status: 'taken', followUpTo: 'some-earlier-dispatch-id', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.state, 'never');
  });

  test('a history row with abort === true is excluded even when otherwise taken', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, status: 'taken', abort: true, dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.state, 'never');
  });

  test('a queue row with followUpTo set does not contribute to recent', () => {
    const t = template();
    const rows = { queueRows: [queueRow({ periodicalId: t.id, followUpTo: 'some-earlier-dispatch-id' })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'never');
  });

  test('a queue row with abort === true does not contribute to recent', () => {
    const t = template();
    const rows = { queueRows: [queueRow({ periodicalId: t.id, abort: true })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'never');
  });

  test('cancelled/expired rows newer than the newest taken row do not win the max or inflate runs (AC4)', () => {
    // The shape AC4 demands to the line: excluded rows placed NEWER than the
    // taken row, with runs AND lastDispatchedAt (and the state it drives)
    // both asserted — a mutant that filters `runs` by status but takes the
    // max over every non-excluded row passes if either assertion is dropped
    // (review F1: it reports `recent` when the truth is `due`).
    const t = template({ cadence: 'weekly' });
    const takenAt = new Date(NOW - 14 * DAY_MS).toISOString();
    const rows = {
      historyRows: [
        historyRow({ periodicalId: t.id, status: 'taken', dispatchedAt: takenAt }),
        historyRow({ periodicalId: t.id, status: 'cancelled', dispatchedAt: new Date(NOW - DAY_MS).toISOString() }),
        historyRow({ periodicalId: t.id, status: 'expired', dispatchedAt: new Date(NOW - DAY_MS).toISOString() })
      ]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
    assert.equal(result.lastDispatchedAt, new Date(takenAt).getTime());
    assert.equal(result.daysSince, 14);
    assert.equal(result.state, 'due');
  });
});

// ── Queue precedence ─────────────────────────────────────────────────────────

describe('foldPeriodicalRuns — queue precedence', () => {
  test('a live queue row reads recent even when history alone would say due', () => {
    const t = template({ cadence: 'weekly' });
    const rows = {
      queueRows: [queueRow({ periodicalId: t.id })],
      historyRows: [historyRow({ periodicalId: t.id, status: 'taken', dispatchedAt: new Date(NOW - WEEK_MS - DAY_MS).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'recent');
  });

  test('a queue row needs no status field at all to contribute recent — queue docs carry none', () => {
    const t = template();
    const row = queueRow({ periodicalId: t.id });
    assert.equal('status' in row, false);
    const [result] = foldPeriodicalRuns([t], { queueRows: [row] }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'recent');
  });

  // Regression (LIN-2385): rule 1 (the live-queue-row -> `recent` anti-double-
  // dispatch short-circuit) must survive the new terminal-marker gate on rule
  // 2 unchanged — a queue row carries no `feedback` at all, so it must never
  // be run through `deriveTerminalStatus`.
  test('a live queue row still reads recent under the new terminal-marker gate, even with no history evidence at all', () => {
    const t = template();
    const rows = { queueRows: [queueRow({ periodicalId: t.id })], historyRows: [] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'recent');
  });
});

// ── Per-repo lanes (LIN-1932 beat 2: B4, B7) ────────────────────────────────

describe('foldPeriodicalRuns — per-repo lanes (LIN-1932)', () => {
  test('B4: a live queue row for repo-a does not mark repo-b recent — rule 1 is per-lane, not per-template', () => {
    // Direct mutant-killer for `hasRecentQueueRow.set(template.id, true)`
    // (unconditional per template) surviving unchanged: that shape would
    // mark repo-b recent too, even though repo-b has no queue row of its
    // own and its own history is aged past cadence.
    const t = template({ cadence: 'weekly' });
    const rows = {
      queueRows: [queueRow({ periodicalId: t.id, repo: 'repo-a' })],
      historyRows: [historyRow({ periodicalId: t.id, repo: 'repo-b', status: 'taken', dispatchedAt: new Date(NOW - WEEK_MS - DAY_MS).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    const repoALane = result.repos.find(l => l.repo === 'repo-a');
    const repoBLane = result.repos.find(l => l.repo === 'repo-b');
    assert.ok(repoALane, 'expected a repo-a lane');
    assert.ok(repoBLane, 'expected a repo-b lane');
    assert.equal(repoALane.state, 'recent');
    assert.equal(repoBLane.state, 'due');
  });

  test('B7: a history row aged out of the effective horizon leaves no inner lane Map — top-level AND lane read null/never/null, never -Infinity/due', () => {
    // The empty-inner-Map hazard (plan-review f1ef4ad9 blocking finding): an
    // inner Map created but left empty would send Math.max() an empty
    // argument list (-Infinity), flipping state to 'due' and, at the wire
    // boundary, throwing RangeError on `new Date(-Infinity).toISOString()`.
    // The invariant (getOrCreate only at first write, after the horizon
    // guard) means this template's inner Maps are never created at all.
    const t = template();
    const rows = {
      historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - 40 * DAY_MS).toISOString() })]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, horizonMs: HISTORY_TTL_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.lastDispatchedAt, null);
    assert.equal(result.state, 'never');
    assert.equal(result.daysSince, null);
    // Same guard, pinned at the per-lane emit path too — not exercised by
    // the pre-existing top-level-only backstop at :443, since that test
    // predates the `repos` field.
    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0].isDefault, true);
    assert.equal(result.repos[0].state, 'never');
    assert.equal(result.repos[0].lastDispatchedAt, null);
    assert.equal(result.repos[0].daysSince, null);
  });
});

// ── Retention boundary (never vs unknown) ──────────────────────────────────

describe('foldPeriodicalRuns — retention boundary', () => {
  test('effectiveHorizonMs === historyTtlMs (horizonMs >= historyTtlMs) with no matched row → never', () => {
    const t = template();
    const [result] = foldPeriodicalRuns([t], {}, { now: NOW, horizonMs: HISTORY_TTL_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'never');
  });

  test('a larger horizonMs than historyTtlMs is still capped at historyTtlMs → never', () => {
    const t = template();
    const [result] = foldPeriodicalRuns([t], {}, { now: NOW, horizonMs: HISTORY_TTL_MS * 2, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'never');
  });

  test('effectiveHorizonMs < historyTtlMs (horizonMs narrower) with no matched row → unknown', () => {
    const t = template();
    const [result] = foldPeriodicalRuns([t], {}, { now: NOW, horizonMs: HISTORY_TTL_MS - 1, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.state, 'unknown');
  });
});

// ── Effective horizon is re-applied to history rows (review F2) ────────────

describe('foldPeriodicalRuns — effective horizon filters history rows, not just the never/unknown split', () => {
  // Plan test 8: three points at the same injected `now` around the
  // effective-horizon edge (`now - effectiveHorizonMs`), asserting
  // included / included / excluded. Before this fix, no row was ever age-filtered
  // by the fold at all — a caller's `since` was trusted blindly.
  const edge = NOW - HISTORY_TTL_MS;

  test('a history row exactly at the effective horizon boundary is included ($gte parity)', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(edge).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, horizonMs: HISTORY_TTL_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
  });

  test('a history row 1ms inside (newer than) the effective horizon boundary is included', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(edge + 1).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, horizonMs: HISTORY_TTL_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
  });

  test('a history row 1ms outside (older than) the effective horizon boundary is excluded', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(edge - 1).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, horizonMs: HISTORY_TTL_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.state, 'never');
  });

  test('a taken row older than the 30-day read window (40d) is excluded, not read as due', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - 40 * DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, horizonMs: HISTORY_TTL_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.state, 'never');
  });

  test('a caller-narrowed horizonMs (7d) excludes a 20d-old taken row even though historyTtlMs (30d) alone would not', () => {
    // The exact probe from the review: without the fold re-applying
    // effectiveHorizonMs, the caller's narrower horizon was silently ignored.
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - 20 * DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, horizonMs: 7 * DAY_MS, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 0);
    assert.equal(result.state, 'unknown');
  });
});

// ── Timestamp tolerance ──────────────────────────────────────────────────────

describe('foldPeriodicalRuns — dispatchedAt tolerance', () => {
  test('an ISO string dispatchedAt parses normally', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: '2026-08-02T00:00:00.000Z' })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
    assert.equal(result.lastDispatchedAt, new Date('2026-08-02T00:00:00.000Z').getTime());
  });

  test('a Date object dispatchedAt parses normally', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date('2026-08-02T00:00:00.000Z') })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.runs, 1);
    assert.equal(result.lastDispatchedAt, new Date('2026-08-02T00:00:00.000Z').getTime());
  });

  test('an absent dispatchedAt is skipped — no throw, no evidence contributed', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: undefined })] };
    assert.doesNotThrow(() => {
      const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
      assert.equal(result.runs, 0);
      assert.equal(result.state, 'never');
    });
  });

  test('a garbage dispatchedAt is skipped — no throw, no evidence contributed', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: 'not-a-real-date' })] };
    assert.doesNotThrow(() => {
      const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
      assert.equal(result.runs, 0);
      assert.equal(result.state, 'never');
    });
  });
});

// ── daysSince ─────────────────────────────────────────────────────────────────

describe('foldPeriodicalRuns — daysSince', () => {
  test('is floored, not rounded', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - (2 * DAY_MS + 23 * 60 * 60 * 1000)).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.daysSince, 2);
  });

  test('is null when there is no matched evidence', () => {
    const t = template();
    const [result] = foldPeriodicalRuns([t], {}, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.daysSince, null);
  });

  test('is null when lastDispatchedAt is future-dated relative to now (clock skew), not negative', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW + DAY_MS).toISOString() })] };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.daysSince, null);
  });
});

// ── historyTtlMs is a required contract, not tolerant row data (review F4) ──

describe('foldPeriodicalRuns — historyTtlMs is required', () => {
  test('an omitted historyTtlMs throws rather than silently degrading every template to unknown', () => {
    const t = template();
    assert.throws(() => foldPeriodicalRuns([t], {}, { now: NOW }), TypeError);
  });

  test('a non-finite historyTtlMs (NaN) throws', () => {
    const t = template();
    assert.throws(() => foldPeriodicalRuns([t], {}, { now: NOW, historyTtlMs: NaN }), TypeError);
  });

  test('the required-input TypeError names the read-horizon input, not a store TTL (LIN-3163)', () => {
    const t = template();
    assert.throws(
      () => foldPeriodicalRuns([t], {}, { now: NOW }),
      err => err instanceof TypeError
        && /historyTtlMs/.test(err.message)
        && /read-horizon input/.test(err.message)
        && !/store/.test(err.message),
      'the message must describe the read-horizon input; evidence is lifetime-retained'
    );
  });
});

// ── Registry cadence stays in sync with CADENCE_MS ──────────────────────────

describe('foldPeriodicalRuns — registry cadence consistency', () => {
  test('every PERIODICALS entry\'s cadence is a recognised key of CADENCE_MS', () => {
    // A registry entry whose cadence isn't a CADENCE_MS key silently falls
    // through resolveCadenceMs's fallback — this fails loudly instead so a
    // future entry with an unrecognised cadence string is caught here rather
    // than discovered as a due/recent misread in production.
    for (const p of PERIODICALS) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(CADENCE_MS, p.cadence),
        `PERIODICALS entry '${p.id}' has cadence '${p.cadence}', not a recognised key of CADENCE_MS`
      );
    }
  });
});

// ── mode/cadence carried through ────────────────────────────────────────────

describe('foldPeriodicalRuns — mode/cadence pass-through', () => {
  test('mode and cadence are carried straight through from the matched template, not re-derived', () => {
    const t = template({ mode: 'advisory', cadence: 'weekly' });
    const [result] = foldPeriodicalRuns([t], {}, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.mode, 'advisory');
    assert.equal(result.cadence, 'weekly');
  });
});

// ── Determinism ──────────────────────────────────────────────────────────────

describe('foldPeriodicalRuns — determinism', () => {
  test('identical inputs + identical injected now produce identical output (the fold reads no clock)', () => {
    const t = template();
    const rows = { historyRows: [historyRow({ periodicalId: t.id, dispatchedAt: new Date(NOW - DAY_MS).toISOString() })] };
    const opts = { now: NOW, historyTtlMs: HISTORY_TTL_MS };
    const first = foldPeriodicalRuns([t], rows, opts);
    const second = foldPeriodicalRuns([t], rows, opts);
    assert.deepEqual(first, second);
  });
});

// ── Projection self-check ────────────────────────────────────────────────────

describe('foldPeriodicalRuns — projection coverage', () => {
  // LIN-2385: the queue read (`listItems`) never gains `feedback` (it has no
  // row-bounding predicate of any kind — granting it would re-open the
  // unbounded whole-workspace read PERIODICAL_PROJECTION exists to prevent),
  // so the fields the fold reads off a QUEUE row must stay a subset of the
  // narrower PERIODICAL_PROJECTION, not the widened history-only constant.
  test('every field the fold reads off a QUEUE row is a key of PERIODICAL_PROJECTION', () => {
    const fieldsTheFoldReadsFromQueueRows = ['periodicalId', 'promptName', 'followUpTo', 'abort', 'repo'];
    for (const field of fieldsTheFoldReadsFromQueueRows) {
      assert.equal(PERIODICAL_PROJECTION[field], 1, `PERIODICAL_PROJECTION is missing '${field}'`);
    }
  });

  // Ties this module to lib/dispatch-store.js's PERIODICAL_HISTORY_PROJECTION
  // so a future field the fold starts reading off a HISTORY row, but the
  // projection doesn't grant, fails loudly here rather than silently arriving
  // as `undefined` in production — the exact silent-drop class both plan
  // reviews caught for followUpTo/abort, now extended to `feedback` (LIN-2385).
  test('every field the fold reads off a HISTORY row is a key of PERIODICAL_HISTORY_PROJECTION', () => {
    const fieldsTheFoldReadsFromHistoryRows = ['periodicalId', 'promptName', 'dispatchedAt', 'status', 'followUpTo', 'abort', 'repo', 'feedback'];
    for (const field of fieldsTheFoldReadsFromHistoryRows) {
      assert.equal(PERIODICAL_HISTORY_PROJECTION[field], 1, `PERIODICAL_HISTORY_PROJECTION is missing '${field}'`);
    }
  });
});

// ── Order independence (the property this beat exists to pin) ──────────────

describe('foldPeriodicalRuns — lastDispatchedAt order independence (blocking correction 2)', () => {
  // Hand-fixture, not round-trip: this needs no backend at all to prove — a
  // plain array with the non-max row placed first is sufficient to fail an
  // `rows[0]` implementation unconditionally, with no dependence on emergent
  // MangoDB/Mongo read order. The round-trip group below separately exercises
  // the same property against a real store, where an `rows[0]`-shaped bug
  // could otherwise hide behind incidental insertion order — this test is
  // the one that fails it no matter what, regardless of backend.
  test('a non-max dispatchedAt FIRST in the input array does not win — lastDispatchedAt is the true max', () => {
    const t = template();
    const older = '2026-07-20T00:00:00.000Z';
    const newer = '2026-08-01T00:00:00.000Z';
    const rows = {
      historyRows: [
        historyRow({ periodicalId: t.id, dispatchedAt: older }), // non-max, listed first
        historyRow({ periodicalId: t.id, dispatchedAt: newer })  // true max, listed second
      ]
    };
    const [result] = foldPeriodicalRuns([t], rows, { now: NOW, historyTtlMs: HISTORY_TTL_MS });
    assert.equal(result.lastDispatchedAt, new Date(newer).getTime());
    assert.equal(result.runs, 2);
  });
});

// ── Round-trip (real MangoDB tmpdir — see file header for why) ─────────────

describe('periodical-runs round-trip (real MangoDB tmpdir)', () => {
  let dbDir;
  let client;
  let counter = 0;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'periodical-runs-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });

  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  function freshStore() {
    const db = client.db(`periodical_runs_${counter++}`);
    return new DispatchQueueStore({
      collection: db.collection('dispatch-queue'),
      historyCollection: db.collection('dispatch-history')
    });
  }

  // A projection missing exactly the two fields blocking corrections 1/2
  // depend on — the falsification probe: this is what proves the vehicle CAN
  // fail on a wrong projection, unlike tests/fixtures/mock-collection.js,
  // which honours exclusion projections only and silently leaks every field
  // back regardless of an inclusion projection like PERIODICAL_PROJECTION.
  const PROJECTION_MISSING_EXCLUSION_FIELDS = {
    kind: 1, periodicalId: 1, promptName: 1, dispatchedAt: 1, status: 1
  };

  test('PERIODICAL_PROJECTION survives a real archive round trip: followUpTo, abort, periodicalId, promptName, dispatchedAt, status, kind all read back', async () => {
    const store = freshStore();
    const created = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: 'Documentation Review',
      kind: 'custom',
      periodicalId: 'documentation-review',
      followUpTo: 'an-earlier-dispatch-id',
      abort: true
    });
    await store.takeItem(created._id, URL_KEY, 'token-a');

    const { items } = await store.listHistory(URL_KEY, { limit: 100, projection: PERIODICAL_PROJECTION });
    assert.equal(items.length, 1);
    const [row] = items;
    assert.equal(row.kind, 'custom');
    assert.equal(row.periodicalId, 'documentation-review');
    assert.equal(row.promptName, 'Documentation Review');
    assert.equal(row.status, 'taken');
    assert.equal(row.followUpTo, 'an-earlier-dispatch-id');
    assert.equal(row.abort, true);
    assert.ok(row.dispatchedAt, 'dispatchedAt must be present');
    assert.equal(new Date(row.dispatchedAt).getTime(), created.dispatchedAt.getTime());
  });

  test('the SAME row read under a deliberately incomplete projection loses followUpTo/abort — proving this vehicle can fail (unlike the mock)', async () => {
    const store = freshStore();
    const created = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: 'Documentation Review',
      kind: 'custom',
      periodicalId: 'documentation-review',
      followUpTo: 'an-earlier-dispatch-id',
      abort: true
    });
    await store.takeItem(created._id, URL_KEY, 'token-a');

    const { items } = await store.listHistory(URL_KEY, { limit: 100, projection: PROJECTION_MISSING_EXCLUSION_FIELDS });
    assert.equal(items.length, 1);
    const [row] = items;
    // The fields the wrong projection omitted come back falsy — this is the
    // exact silent-drop shape the first plan-review caught for the ORIGINAL
    // PERIODICAL_PROJECTION draft (which omitted followUpTo/abort for real).
    assert.equal(row.followUpTo, null);
    assert.equal(row.abort, false);
    // Fields the wrong projection still grants keep reading correctly —
    // confirms the failure above is projection-shaped, not a broken store.
    assert.equal(row.periodicalId, 'documentation-review');
    assert.equal(row.status, 'taken');
  });

  // LIN-1932 beat 1, B3: falsification probe. Originally written against a
  // PERIODICAL_PROJECTION missing `repo: 1` — the deliberately-incomplete
  // projection this bug was about (no separate constant needed, since the
  // production projection itself was missing the field). Proved the silent
  // drop was real against the store's actual read path, and that it was
  // projection-shaped, not a broken store: periodicalId/status (fields the
  // projection already granted) kept reading correctly on the same row.
  // Now pins the fix: PERIODICAL_PROJECTION carries `repo: 1` (beat 2), so
  // a repo-stamped row reads back correctly instead of silently dropping.
  test('LIN-1932 B3: a repo-stamped row reads back repo: null under PERIODICAL_PROJECTION (repo not yet projected), while periodicalId/status still read correctly', async () => {
    const store = freshStore();
    const created = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: 'Documentation Review',
      kind: 'custom',
      periodicalId: 'documentation-review',
      repo: 'repo-a'
    });
    await store.takeItem(created._id, URL_KEY, 'token-a');

    const { items } = await store.listHistory(URL_KEY, { limit: 100, projection: PERIODICAL_PROJECTION });
    assert.equal(items.length, 1);
    const [row] = items;
    // This pins the fix: PERIODICAL_PROJECTION now carries `repo: 1` (beat 2),
    // so a genuinely repo-stamped row reads back 'repo-a' instead of the
    // pre-fix silent drop to `repo: null`.
    assert.equal(row.repo, 'repo-a');
    assert.equal(row.periodicalId, 'documentation-review');
    assert.equal(row.status, 'taken');
  });

  // LIN-1932 beat 1, B1: history-lane split. Two archived `taken` rows for
  // ONE template — repo-a and the default (null) lane — both in-window.
  // Read with a projection that DOES include repo (repo: 1 added on top of
  // PERIODICAL_PROJECTION) so this test exercises the FOLD's re-key, not the
  // projection gap B3 already covers on its own. Asserts two DISTINCT lanes,
  // runs: 1 each — not merely "a repo-a lane exists" (the plan is explicit
  // that a fold which duplicated every row onto every lane would also pass
  // that weaker assertion).
  test('LIN-1932 B1: two taken rows (repo-a, default) for one template split into two lanes, runs: 1 each — not one merged lane', async () => {
    const store = freshStore();
    const repoProjection = { ...PERIODICAL_HISTORY_PROJECTION, repo: 1 };
    const t = template({ id: 'documentation-review', title: 'Documentation Review' });

    const repoARow = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: t.title,
      kind: 'custom',
      periodicalId: t.id,
      repo: 'repo-a'
    });
    await store.takeItem(repoARow._id, URL_KEY, 'token-a');
    // LIN-2385: the new gate needs a terminal marker, not just 'taken'.
    await store.addFeedback(repoARow._id, URL_KEY, { message: '[done] done' }, 'token-a');

    // A small real delay, not a fabricated timestamp (mirrors the true-max
    // round-trip test below): addItem always stamps dispatchedAt from the
    // clock, so this only guarantees the default row lands strictly later,
    // making it the unambiguous max for the top-level assertion below.
    await new Promise(resolve => setTimeout(resolve, 5));

    const defaultRow = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: t.title,
      kind: 'custom',
      periodicalId: t.id,
      repo: null
    });
    await store.takeItem(defaultRow._id, URL_KEY, 'token-b');
    await store.addFeedback(defaultRow._id, URL_KEY, { message: '[done] done' }, 'token-b');
    assert.ok(defaultRow.dispatchedAt.getTime() > repoARow.dispatchedAt.getTime(), 'test setup sanity: defaultRow must be strictly later than repoARow');

    const { items: historyRows } = await store.listHistory(URL_KEY, { limit: 100, projection: repoProjection });
    assert.equal(historyRows.length, 2);

    const [result] = foldPeriodicalRuns([t], { historyRows }, { now: NOW, historyTtlMs: HISTORY_TTL_MS });

    // Pins the fold's re-key (beat 2): the two rows split into distinct
    // `repos` lanes for repo-a and the default (null) lane, rather than
    // collapsing into a single top-level `runs: 2` keyed on template.id
    // alone.
    assert.ok(Array.isArray(result.repos), 'foldPeriodicalRuns must return a `repos` lane array per template');
    assert.equal(result.repos.length, 2, 'expected exactly two lanes: repo-a and the default null lane');
    const repoALane = result.repos.find(l => l.repo === 'repo-a');
    const defaultLane = result.repos.find(l => l.repo === null);
    assert.ok(repoALane, 'expected a repo-a lane');
    assert.ok(defaultLane, 'expected a default (null) lane');
    assert.equal(repoALane.runs, 1);
    assert.equal(defaultLane.runs, 1);

    // §3 aggregation properties (beat 4 corrective): every OTHER `runs`
    // assertion in this file sits on a single-lane fixture, where a sum is
    // indistinguishable from "return the first/only lane's count" — this is
    // the one two-lane fixture that can actually catch a mis-implementation
    // like `laneRuns.get(firstLane)` surviving in place of a real reduce.
    assert.equal(result.runs, 2, 'top-level runs must be the SUM across lanes (1 + 1), not either lane\'s own count');
    assert.equal(result.lastDispatchedAt, defaultRow.dispatchedAt.getTime(), 'top-level lastDispatchedAt must be the MAX across lanes (the later default-lane row), not repo-a\'s earlier one');
  });

  test('LIN-1932 B2: a live queue row for repo-a and an aged taken row for repo-b — repo-a reads recent, repo-b reads due, and no default lane is spuriously marked recent', async () => {
    const store = freshStore();
    const t = template({ id: 'documentation-review', title: 'Documentation Review', cadence: 'weekly' });

    // Live queue row for repo-a — never archived, so it stays on the queue
    // (the "in-flight run against repo A" the ticket's queue-half bug describes).
    await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: t.title,
      kind: 'custom',
      periodicalId: t.id,
      repo: 'repo-a'
    });

    // Archived taken row for repo-b, aged past the weekly cadence.
    const repoBRow = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: t.title,
      kind: 'custom',
      periodicalId: t.id,
      repo: 'repo-b'
    });
    await store.takeItem(repoBRow._id, URL_KEY, 'token-b');
    // LIN-2385: the new gate needs a terminal marker, not just 'taken'.
    await store.addFeedback(repoBRow._id, URL_KEY, { message: '[done] done' }, 'token-b');

    const queueRows = await store.listItems(URL_KEY, { projection: PERIODICAL_PROJECTION });
    const { items: historyRows } = await store.listHistory(URL_KEY, { limit: 100, projection: PERIODICAL_HISTORY_PROJECTION });
    assert.equal(queueRows.length, 1);
    assert.equal(historyRows.length, 1);

    // Inject `now` one cadence period + a day past repo-b's real dispatchedAt.
    const fakeNow = repoBRow.dispatchedAt.getTime() + WEEK_MS + DAY_MS;

    const [result] = foldPeriodicalRuns([t], { queueRows, historyRows }, { now: fakeNow, historyTtlMs: HISTORY_TTL_MS });

    const repoALane = result.repos.find(l => l.repo === 'repo-a');
    const repoBLane = result.repos.find(l => l.repo === 'repo-b');
    const defaultLane = result.repos.find(l => l.isDefault);

    assert.ok(repoALane, 'expected a repo-a lane');
    assert.ok(repoBLane, 'expected a repo-b lane');
    assert.equal(repoALane.state, 'recent');
    assert.equal(repoBLane.state, 'due');
    // The load-bearing assertion: neither row was stamped repo: null, so no
    // default lane should appear at all. Pre-fix, an unprojected queue row
    // silently read repo: null and put the in-flight run on the DEFAULT
    // lane instead of repo-a's own — exactly the direction that points at
    // re-dispatching a run already underway.
    assert.equal(defaultLane, undefined, 'no row here was stamped repo: null — a default lane appearing at all would mean the projection or fold miscategorized a repo-stamped row');
  });

  test('PERIODICAL_PROJECTION survives a real queue-row round trip too (no status field — queue docs carry none)', async () => {
    const store = freshStore();
    const created = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: 'Documentation Review',
      kind: 'custom',
      periodicalId: 'documentation-review',
      followUpTo: 'an-earlier-dispatch-id',
      abort: true
    });

    const items = await store.listItems(URL_KEY, { projection: PERIODICAL_PROJECTION });
    assert.equal(items.length, 1);
    const [row] = items;
    assert.equal(row.kind, 'custom');
    assert.equal(row.periodicalId, 'documentation-review');
    assert.equal(row.promptName, 'Documentation Review');
    assert.equal(row.followUpTo, 'an-earlier-dispatch-id');
    assert.equal(row.abort, true);
    assert.ok(row.dispatchedAt, 'dispatchedAt must be present');
    assert.equal(new Date(row.dispatchedAt).getTime(), created.dispatchedAt.getTime());
  });

  // Remedy (a), blocking correction 2: this is the property two plan reviews
  // found unpinned. `addItem` stamps `dispatchedAt` itself (a caller-supplied
  // value is ignored), so rows are created ascending by construction — the
  // only way to get a non-max row first is to control ARCHIVE order instead.
  // `_archiveItem` strips `resolvedAt` under PERIODICAL_PROJECTION (it isn't
  // one of the projected fields) and `listHistory`'s unlimited branch issues
  // no `.sort()`, so once `resolvedAt` is gone what the read reflects is
  // archive/insertion order, not chronological order. Archiving OLDEST-first
  // therefore leaves the non-max row first in the read — the failing
  // direction for an `rows[0]` implementation. Archiving newest-first would
  // be the vacuous direction (an `rows[0]` bug would pass by accident), which
  // is exactly why it is not used here.
  test('lastDispatchedAt is the true max over a real archive round trip, even when the OLDER row is archived (and so read back) first', async () => {
    const store = freshStore();
    const t = template({ id: 'documentation-review', title: 'Documentation Review' });

    const older = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: t.title,
      kind: 'custom',
      periodicalId: t.id
    });
    // A small real delay, not a fabricated timestamp: addItem always stamps
    // `dispatchedAt` from the clock, so this only guarantees the two calls
    // land in genuinely distinct, ascending milliseconds.
    await new Promise(resolve => setTimeout(resolve, 5));
    const newer = await store.addItem(URL_KEY, {
      prompt: 'run the review',
      promptName: t.title,
      kind: 'custom',
      periodicalId: t.id
    });
    assert.ok(newer.dispatchedAt.getTime() > older.dispatchedAt.getTime(), 'test setup sanity: newer must be strictly later than older');

    // Archive OLDEST-first — the failing direction for rows[0] (see comment above).
    await store.takeItem(older._id, URL_KEY, 'token-a');
    await store.addFeedback(older._id, URL_KEY, { message: '[done] done' }, 'token-a');
    await store.takeItem(newer._id, URL_KEY, 'token-a');
    await store.addFeedback(newer._id, URL_KEY, { message: '[done] done' }, 'token-a');

    // LIN-3812: the store now sorts newest-first in the query, so the read no longer reflects
    // archive order. Put the read back in the failing direction (non-max row first) explicitly.
    const { items: read } = await store.listHistory(URL_KEY, { limit: 100, projection: PERIODICAL_HISTORY_PROJECTION });
    const historyRows = [...read].sort((a, b) => Date.parse(a.dispatchedAt) - Date.parse(b.dispatchedAt));
    assert.equal(historyRows.length, 2);
    assert.equal(historyRows[0].dispatchedAt, older.dispatchedAt.toISOString(), 'sanity: the non-max row is first in the fold input');

    const [result] = foldPeriodicalRuns([t], { historyRows }, {
      now: newer.dispatchedAt.getTime() + 1000,
      // LIN-3163 (LIN-3157 B): dispatch-history is lifetime-retained, so the
      // fold is fed the fixed 30-day READ horizon (DEFAULT_HORIZON_MS) — the
      // store no longer carries a `historyTtl`. The route passes READ_HORIZON_MS.
      historyTtlMs: DEFAULT_HORIZON_MS
    });
    assert.equal(result.lastDispatchedAt, newer.dispatchedAt.getTime());
    assert.equal(result.runs, 2);
  });

  // LIN-2385, B4: `listHistory`'s `periodicalEvidenceRow` option is a
  // deliberate, scoped `$or` exception (see its own doc comment in
  // lib/dispatch-store.js) — tests/fixtures/mock-collection.js cannot express
  // `$or`, so this is exercised ONLY here, against a real MangoDB tmpdir
  // instance, per the LIN-2079 precedent.
  describe('listHistory periodicalEvidenceRow (LIN-2385, B4 — real engine only)', () => {
    // `listHistory` reads the HISTORY collection — a row only lands there once
    // archived (taken/cancelled/expired), never straight off `addItem`, so
    // every case here takes its row first.
    async function archivedRow(store, over) {
      const item = await store.addItem(URL_KEY, { prompt: 'p', promptName: 'n', ...over });
      await store.takeItem(item._id, URL_KEY, 'token-a');
      return item;
    }

    // The row-count assertion alone cannot tell a pushed-down `$or` from a
    // JS-side re-filter — both return the same two rows. So this test pins the
    // property in BOTH halves: the query object the storage engine actually
    // receives carries the `$or`, AND the real engine resolves it to exactly
    // the two admitted rows. Dropping the clause from `listHistory` fails the
    // first assertion; an engine that ignored `$or` would fail the second.
    test('pushdown: the $or clause reaches the query the engine receives, not a JS-side re-filter', async () => {
      const store = freshStore();
      // Three archived rows: one admitted on kind, one admitted on periodicalId
      // (with a NON-'periodical' kind — exactly the batch/lane shape Part A's
      // JS-side relaxation targets), one excluded (neither).
      await archivedRow(store, { kind: 'periodical', periodicalId: null });
      await archivedRow(store, { kind: 'implementation', periodicalId: 'documentation-review' });
      await archivedRow(store, { kind: 'implementation', periodicalId: null });

      // Observe, don't stub: the real `find` still runs, so the row assertions
      // below remain a genuine real-engine round trip.
      const queriesSeen = [];
      const realFind = store.historyCollection.find.bind(store.historyCollection);
      store.historyCollection.find = (query, opts) => {
        queriesSeen.push(query);
        return realFind(query, opts);
      };

      const { items } = await store.listHistory(URL_KEY, { limit: 100, periodicalEvidenceRow: true });

      // (the lean read's self-heal adds `_id $in` re-reads; the scoped query itself is one)
      const scoped = queriesSeen.filter(q => !q._id);
      assert.equal(scoped.length, 1, 'the history read issues exactly one scoped find');
      assert.deepEqual(
        scoped[0].$or,
        [{ kind: 'periodical' }, { periodicalId: { $ne: null } }],
        'the admission predicate is pushed into the query, not applied after the read'
      );

      assert.equal(items.length, 2, 'exactly the kind:periodical row and the periodicalId-stamped row are selected');
      assert.deepEqual(
        items
          .map(row => ({ kind: row.kind, periodicalId: row.periodicalId ?? null }))
          .sort((a, b) => a.kind.localeCompare(b.kind)),
        [
          { kind: 'implementation', periodicalId: 'documentation-review' },
          { kind: 'periodical', periodicalId: null }
        ],
        'and they are the kind-admitted and periodicalId-admitted rows specifically'
      );
    });

    test('(b) a kind: "periodical" row is admitted', async () => {
      const store = freshStore();
      await archivedRow(store, { kind: 'periodical', periodicalId: null });
      const { items } = await store.listHistory(URL_KEY, { limit: 100, periodicalEvidenceRow: true });
      assert.equal(items.length, 1);
      assert.equal(items[0].kind, 'periodical');
    });

    test('(c) a non-periodical-kind row with periodicalId != null is admitted', async () => {
      const store = freshStore();
      await archivedRow(store, { kind: 'implementation', periodicalId: 'documentation-review' });
      const { items } = await store.listHistory(URL_KEY, { limit: 100, periodicalEvidenceRow: true });
      assert.equal(items.length, 1);
      assert.equal(items[0].periodicalId, 'documentation-review');
    });

    test('(d) a non-periodical-kind row with periodicalId == null is excluded', async () => {
      const store = freshStore();
      await archivedRow(store, { kind: 'implementation', periodicalId: null });
      const { items } = await store.listHistory(URL_KEY, { limit: 100, periodicalEvidenceRow: true });
      assert.equal(items.length, 0);
    });
  });
});
