// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit coverage for the Live Console swimlane timeline data layer
 * (LIN-1742, Phase 1 of LIN-1720): `buildTimeline` derives a flat, last-24h
 * run list from the same loops the feed already loads, `packTimelineRows`
 * packs that list into non-overlapping display rows grouped by session
 * lineage. Both are pure and `now`-injected, same discipline as the rest of
 * lib/live-console.js.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildTimeline,
  packTimelineRows,
  loopLastActivityMs,
  isFreshlyActive,
  buildConsoleFeed,
  TIMELINE_RUN_CAP,
  TIMELINE_ROW_BUFFER_MS,
} from '../../lib/live-console.js';
import {
  computeTimelineZoom,
  computeTimelinePan,
  computeTimelineFit,
  timelineRunOverlapsWindow,
  TIMELINE_MIN_SPAN_MS,
  TIMELINE_MAX_SPAN_MS,
  TIMELINE_FIT_MIN_SPAN_MS,
} from '../../lib/timeline-zoom.js';
import { withStep } from '../fixtures/legacy-loop-step.js'; // LIN-4623: legacy per-row fixture words → the step view a run read gives

const NOW = Date.parse('2026-07-31T12:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// A lean loop record, shaped like getLoopsForWorkspace(lean) output after the
// route folds in { workspaceUrlKey, workspaceName }.
function loop(over = {}) {
  return withStep({
    loopId: 'l1',
    issueIdentifier: 'LIN-1',
    agentState: 'running',
    dispatchedAt: new Date(NOW - HOUR).toISOString(),
    ...over,
  });
}

// A buildTimeline output row, for packTimelineRows tests that don't need to
// go through buildTimeline itself.
function run(over = {}) {
  return {
    id: 'r1',
    issueIdentifier: 'LIN-1',
    kind: 'implementation',
    promptName: 'implementation',
    outcomeKind: 'done',
    start: NOW - HOUR,
    end: NOW - 30 * MIN,
    stillRunning: false,
    clippedStart: false,
    groupKey: 'r1',
    followUpTo: null,
    workspaceUrlKey: 'acme',
    ...over,
  };
}

// ─── loopLastActivityMs ───────────────────────────────────────────────────────

test('loopLastActivityMs takes the latest of dispatch/agent/heartbeat/lineage signals', () => {
  const l = loop({
    dispatchedAt: new Date(NOW - 3 * HOUR).toISOString(),
    agentTimestamp: new Date(NOW - 2 * HOUR).toISOString(),
    telemetry: { metrics: [{ timestamp: new Date(NOW - HOUR).toISOString() }] },
    lineageLastActivityMs: NOW - 30 * MIN,
  });
  assert.equal(loopLastActivityMs(l), NOW - 30 * MIN);
});

test('loopLastActivityMs is 0 for a loop with no timing signals at all', () => {
  assert.equal(loopLastActivityMs({}), 0);
});

// ─── isFreshlyActive ──────────────────────────────────────────────────────────

test('isFreshlyActive requires BOTH isLoopActive and recent activity', () => {
  const fresh = loop({ dispatchedAt: new Date(NOW - 5 * MIN).toISOString() });
  assert.equal(isFreshlyActive(fresh, NOW, HOUR), true);

  const stale = loop({ dispatchedAt: new Date(NOW - 2 * HOUR).toISOString() });
  assert.equal(isFreshlyActive(stale, NOW, HOUR), false);

  // isLoopActive alone has no time component — a TERMINAL loop is never fresh
  // regardless of how recent its activity was.
  const terminal = loop({ terminalStatus: 'completed', dispatchedAt: new Date(NOW - MIN).toISOString() });
  assert.equal(isFreshlyActive(terminal, NOW, HOUR), false);
});

// ─── buildTimeline: window-overlap filter + M5 clip ──────────────────────────

test('buildTimeline excludes a run whose activity predates the 24h window entirely', () => {
  // The F1 pair: a 30-day-old `taken`-only row (no agent-status match,
  // agentState:'running' by the untimed default) must never surface as a
  // live full-width bar.
  const stale = loop({ loopId: 'stale', dispatchedAt: new Date(NOW - 30 * DAY).toISOString() });
  const { runs, totalInWindow } = buildTimeline([stale], { now: NOW });
  assert.deepEqual(runs, []);
  assert.equal(totalInWindow, 0);
});

test('F1 pair: the SAME shape with last activity 5 minutes ago renders open-ended (end: null)', () => {
  const fresh = loop({ loopId: 'fresh', dispatchedAt: new Date(NOW - 5 * MIN).toISOString() });
  const { runs } = buildTimeline([fresh], { now: NOW });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].end, null);
  assert.equal(runs[0].stillRunning, true);
});

test('M5: a run whose dispatch predates the window is clipped to the left edge, never dropped', () => {
  const longRunning = loop({
    loopId: 'long',
    dispatchedAt: new Date(NOW - 30 * HOUR).toISOString(),
    telemetry: { metrics: [{ timestamp: new Date(NOW - 2 * MIN).toISOString() }] }, // fresh heartbeat
  });
  const { runs } = buildTimeline([longRunning], { now: NOW });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].clippedStart, true);
  assert.equal(runs[0].start, NOW - 24 * HOUR);
});

test('LIN-2243: a run carries its ticketWalk from telemetry; a non-lane run carries null', () => {
  const laneRun = loop({
    loopId: 'lane-1',
    dispatchedAt: new Date(NOW - HOUR).toISOString(),
    telemetry: { ticketWalk: [{ identifier: 'LIN-1', state: 'done', outcomeLine: null, timestamp: null }] },
  });
  const { runs } = buildTimeline([laneRun, loop({ loopId: 'plain-1' })], { now: NOW });
  const lane = runs.find(r => r.id === 'lane-1');
  const plain = runs.find(r => r.id === 'plain-1');
  assert.deepEqual(lane.ticketWalk, [{ identifier: 'LIN-1', state: 'done', outcomeLine: null, timestamp: null }]);
  assert.equal(plain.ticketWalk, null);
});

test('a run dispatched within the window is not clipped', () => {
  const r = loop({ dispatchedAt: new Date(NOW - HOUR).toISOString() });
  const { runs } = buildTimeline([r], { now: NOW });
  assert.equal(runs[0].clippedStart, false);
  assert.equal(runs[0].start, NOW - HOUR);
});

// ─── buildTimeline: bar end (terminal vs claim-time vs stale) ────────────────

test('a terminal run ends at terminalCompletedAt, never at resolvedAt/takenAt (the claim time)', () => {
  const r = loop({
    terminalStatus: 'completed',
    terminalCompletedAt: new Date(NOW - 10 * MIN).toISOString(),
    resolvedAt: new Date(NOW - 50 * MIN).toISOString(),
    takenAt: new Date(NOW - 50 * MIN).toISOString(),
    dispatchedAt: new Date(NOW - HOUR).toISOString(),
  });
  const { runs } = buildTimeline([r], { now: NOW });
  assert.equal(runs[0].end, NOW - 10 * MIN);
  assert.equal(runs[0].stillRunning, false);
});

test('a stale (not freshly active) running loop ends at its own last activity, stillRunning: "unknown"', () => {
  const r = loop({
    dispatchedAt: new Date(NOW - 3 * HOUR).toISOString(),
    telemetry: { metrics: [{ timestamp: new Date(NOW - 90 * MIN).toISOString() }] }, // beyond a 1h staleMs
  });
  const { runs } = buildTimeline([r], { now: NOW, staleMs: HOUR });
  assert.equal(runs[0].end, NOW - 90 * MIN);
  assert.equal(runs[0].stillRunning, 'unknown');
});

// ─── outcomeKind ──────────────────────────────────────────────────────────────

test('outcomeKind is derived from terminalStatus when present, else "working"', () => {
  const done = loop({ terminalStatus: 'completed', terminalCompletedAt: new Date(NOW - MIN).toISOString() });
  const failed = loop({ loopId: 'f', terminalStatus: 'failed', terminalCompletedAt: new Date(NOW - MIN).toISOString() });
  const running = loop({ loopId: 'r', dispatchedAt: new Date(NOW - MIN).toISOString() });
  const { runs } = buildTimeline([done, failed, running], { now: NOW });
  const byId = Object.fromEntries(runs.map(x => [x.id, x.outcomeKind]));
  assert.equal(byId.l1, 'done');
  assert.equal(byId.f, 'failed');
  assert.equal(byId.r, 'working');
});

// ─── no issueIdentifier / tolerant input ──────────────────────────────────────

test('buildTimeline drops rows with no issueIdentifier and is tolerant of junk input', () => {
  const noIssue = loop({ issueIdentifier: null });
  const { runs } = buildTimeline([noIssue, null, undefined], { now: NOW });
  assert.deepEqual(runs, []);
  assert.deepEqual(buildTimeline(null, { now: NOW }), { runs: [], truncated: false, totalInWindow: 0 });
  assert.deepEqual(buildTimeline([loop()], {}), { runs: [], truncated: false, totalInWindow: 0 }); // no `now`
});

// ─── truncation disclosure (LIN-1494 disclose-don't-drop) ────────────────────

test('buildTimeline caps at TIMELINE_RUN_CAP and discloses truncation', () => {
  const loops = Array.from({ length: TIMELINE_RUN_CAP + 10 }, (_, i) => loop({
    loopId: `l${i}`,
    dispatchedAt: new Date(NOW - (i + 1) * MIN).toISOString(),
  }));
  const { runs, truncated, totalInWindow } = buildTimeline(loops, { now: NOW });
  assert.equal(totalInWindow, TIMELINE_RUN_CAP + 10);
  assert.equal(truncated, true);
  assert.equal(runs.length, TIMELINE_RUN_CAP);
  // Kept the MOST RECENT (sorted newest-first) — l0 was dispatched 1 minute ago.
  assert.equal(runs[0].id, 'l0');
});

test('buildTimeline does not truncate when at or under the cap', () => {
  const { truncated } = buildTimeline([loop()], { now: NOW });
  assert.equal(truncated, false);
});

// ─── groupKey precedence ──────────────────────────────────────────────────────

test('groupKey precedence: runId > reportsTo > lineageId > loopId (singleton)', () => {
  const a = loop({ loopId: 'a', runId: 'sg', reportsTo: 'sess', lineageId: 'lin' });
  const b = loop({ loopId: 'b', reportsTo: 'sess', lineageId: 'lin' });
  const c = loop({ loopId: 'c', lineageId: 'lin' });
  const d = loop({ loopId: 'd' });
  const { runs } = buildTimeline([a, b, c, d], { now: NOW });
  const byId = Object.fromEntries(runs.map(r => [r.id, r.groupKey]));
  assert.equal(byId.a, 'sg');
  assert.equal(byId.b, 'sess');
  assert.equal(byId.c, 'lin');
  assert.equal(byId.d, 'd');
});

// ─── packTimelineRows ─────────────────────────────────────────────────────────

test('packTimelineRows packs non-overlapping runs in the same group into ONE row', () => {
  const a = run({ id: 'a', groupKey: 'g', start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });
  const b = run({ id: 'b', groupKey: 'g', start: NOW - HOUR, end: NOW - 30 * MIN });
  const { rows } = packTimelineRows([a, b]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].map(r => r.id), ['a', 'b']);
});

test('packTimelineRows splits OVERLAPPING runs in the same group into separate rows', () => {
  const a = run({ id: 'a', groupKey: 'g', start: NOW - 3 * HOUR, end: NOW - HOUR });
  const b = run({ id: 'b', groupKey: 'g', start: NOW - 2 * HOUR, end: NOW - 30 * MIN }); // overlaps a
  const { rows } = packTimelineRows([a, b]);
  assert.equal(rows.length, 2);
});

test('an open-ended (still-running) run occupies its row through the window — nothing shares it after', () => {
  const a = run({ id: 'a', groupKey: 'g', start: NOW - 3 * HOUR, end: null, stillRunning: true });
  const b = run({ id: 'b', groupKey: 'g', start: NOW - HOUR, end: NOW - 30 * MIN });
  const { rows } = packTimelineRows([a, b]);
  assert.equal(rows.length, 2);
});

// LIN-1908 Phase A split this test's old claim ("different groups ALWAYS land
// in different rows") into the two behaviors it used to conflate: two group-
// rows closer together than TIMELINE_ROW_BUFFER_MS still split (unchanged —
// sharing them would visually merge non-overlapping runs), but two group-rows
// farther apart than the buffer now SHARE a display row (the new dense-
// packing behavior — this is what collapses many standalone session groups
// onto a handful of rows).
test('two groups closer together than the row buffer still land in different rows', () => {
  const a = run({ id: 'a', groupKey: 'g1', start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });
  const b = run({ id: 'b', groupKey: 'g2', start: (NOW - 2 * HOUR) + MIN, end: NOW - HOUR }); // 1min gap, well under the buffer
  const { rows } = packTimelineRows([a, b]);
  assert.equal(rows.length, 2);
});

test('two groups farther apart than the row buffer now SHARE a display row', () => {
  const a = run({ id: 'a', groupKey: 'g1', start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });
  const b = run({ id: 'b', groupKey: 'g2', start: NOW - HOUR, end: NOW - 30 * MIN }); // 1h gap, well over the buffer
  const { rows } = packTimelineRows([a, b]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].map(r => r.id), ['a', 'b']);
});

test('two runs exactly TIMELINE_ROW_BUFFER_MS apart in different groups share a row; one ms closer, they split', () => {
  const a = run({ id: 'a', groupKey: 'g1', start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });

  const atBuffer = run({
    id: 'atBuffer', groupKey: 'g2',
    start: (NOW - 2 * HOUR) + TIMELINE_ROW_BUFFER_MS,
    end: (NOW - 2 * HOUR) + TIMELINE_ROW_BUFFER_MS + MIN,
  });
  assert.equal(packTimelineRows([a, atBuffer]).rows.length, 1);

  const underBuffer = run({
    id: 'underBuffer', groupKey: 'g2',
    start: (NOW - 2 * HOUR) + TIMELINE_ROW_BUFFER_MS - 1,
    end: (NOW - 2 * HOUR) + TIMELINE_ROW_BUFFER_MS - 1 + MIN,
  });
  assert.equal(packTimelineRows([a, underBuffer]).rows.length, 2);
});

// LIN-1908 Phase A anti-no-op fixture — this is the load-bearing regression
// test for the plan review's finding 1: a literal implementation of the
// cross-group first-fit that feeds units in descending-start order (the
// order `orderedGroups` used to produce) measures ZERO row reduction here
// (200 rows either way). Sorting ascending before first-fit is what actually
// collapses them.
test('LIN-1908 Phase A: 200 standalone single-run groups collapse onto a small constant row count, not 200', () => {
  const N = 200;
  const spacedRuns = (spacingMs) => Array.from({ length: N }, (_, i) => {
    const start = NOW - (N - i) * spacingMs;
    return run({ id: `r${i}`, groupKey: `g${i}`, start, end: start + MIN });
  });

  const tight = packTimelineRows(spacedRuns(7 * MIN)); // < the ~8.6min row buffer
  assert.equal(tight.rows.length, 2);
  assert.equal(tight.rows.flat().length, N); // no run dropped

  const wide = packTimelineRows(spacedRuns(20 * MIN)); // > the ~8.6min row buffer
  assert.equal(wide.rows.length, 1);
  assert.equal(wide.rows.flat().length, N);
});

// LIN-1744 (Phase 3): a run missing groupKey entirely must never throw, and
// must fall back to a sane display — non-overlapping runs sharing the same
// (absent) key still pack as an ungrouped single row, same as if each had its
// own unique key and simply didn't overlap in time.
test('packTimelineRows tolerates a missing groupKey, falling back to a sane ungrouped display', () => {
  const a = run({ id: 'a', groupKey: undefined, start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });
  const b = run({ id: 'b', groupKey: undefined, start: NOW - HOUR, end: NOW - 30 * MIN });
  assert.doesNotThrow(() => packTimelineRows([a, b]));
  const { rows } = packTimelineRows([a, b]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].map(r => r.id), ['a', 'b']);
});

// LIN-1908 Phase A: rows are no longer emitted most-recently-active-first —
// that ordering was the deliberate, accepted trade-off named in the design
// (a row no longer means "one session lineage"). Display-row order is now
// first-fit / ascending-start creation order. The fixture keeps the two
// groups' gap under the row buffer so they don't collapse into one row,
// which would make the ordering claim unobservable.
test('rows are emitted in ascending-start creation order, not most-recently-active-first', () => {
  const older = run({ id: 'old', groupKey: 'g1', start: NOW - 5 * HOUR, end: NOW - 4 * HOUR });
  const newer = run({ id: 'new', groupKey: 'g2', start: (NOW - 4 * HOUR) + MIN, end: NOW - 3 * HOUR }); // 1min gap, under the buffer
  const { rows } = packTimelineRows([older, newer]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0][0].id, 'old');
  assert.equal(rows[1][0].id, 'new');
});

test('a followUpTo pointing at an in-window run gets a connector edge', () => {
  const a = run({ id: 'a', groupKey: 'g', start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });
  const b = run({ id: 'b', groupKey: 'g', start: NOW - HOUR, end: NOW - 30 * MIN, followUpTo: 'a' });
  const { connectors, rows } = packTimelineRows([a, b]);
  assert.deepEqual(connectors, [{ fromId: 'a', toId: 'b' }]);
  assert.equal(rows.flat().find(r => r.id === 'b').connectorTruncated, false);
});

test('a followUpTo pointing OUTSIDE the run list sets connectorTruncated instead of a connector', () => {
  const b = run({ id: 'b', groupKey: 'g', followUpTo: 'ghost-not-in-list' });
  const { connectors, rows } = packTimelineRows([b]);
  assert.deepEqual(connectors, []);
  assert.equal(rows.flat().find(r => r.id === 'b').connectorTruncated, true);
});

test('a run with no followUpTo carries connectorTruncated: false', () => {
  const a = run({ id: 'a' });
  const { rows } = packTimelineRows([a]);
  assert.equal(rows.flat()[0].connectorTruncated, false);
});

test('packTimelineRows is tolerant of empty/non-array input', () => {
  assert.deepEqual(packTimelineRows([]), { rows: [], connectors: [] });
  assert.deepEqual(packTimelineRows(null), { rows: [], connectors: [] });
});

test('packTimelineRows accepts a custom groupKeyOf', () => {
  const a = run({ id: 'a', groupKey: 'ignored-a', workspaceUrlKey: 'ws1', start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });
  const b = run({ id: 'b', groupKey: 'ignored-b', workspaceUrlKey: 'ws1', start: NOW - HOUR, end: NOW - 30 * MIN });
  const { rows } = packTimelineRows([a, b], { groupKeyOf: r => r.workspaceUrlKey });
  // Both share the custom group key and don't overlap → packed into one row.
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].map(r => r.id), ['a', 'b']);
});

// ─── packTimelineRows: fold kind:'wake' runs into their target (LIN-2905) ─────

test('LIN-2905: a parent run + 20 wake loops targeting it yields ONE row with 20 wakeMarkers, not 21 runs', () => {
  const parent = run({ id: 'parent', groupKey: 'g', start: NOW - 3 * HOUR, end: null, stillRunning: true });
  const wakes = Array.from({ length: 20 }, (_, i) => run({
    id: `wake${i}`, kind: 'wake', followUpTo: 'parent', groupKey: 'g',
    issueIdentifier: `LIN-CHILD-${i}`, start: NOW - HOUR + i * MIN,
  }));
  const { rows, connectors } = packTimelineRows([parent, ...wakes]);
  assert.equal(rows.flat().length, 1, 'only the parent gets a row — no wake row of its own');
  const packedParent = rows.flat()[0];
  assert.equal(packedParent.id, 'parent');
  assert.equal(packedParent.wakeMarkers.length, 20);
  assert.equal(packedParent.wakeCount, 20);
  assert.deepEqual(connectors, [], 'a folded wake never draws a connector — it has no bar to connect');
});

test('LIN-2905: a wake whose target is outside the packed run list is dropped — no bar, no connector, no marker anywhere', () => {
  const wake = run({ id: 'wake1', kind: 'wake', followUpTo: 'aged-out-of-window', groupKey: 'g' });
  const { rows, connectors } = packTimelineRows([wake]);
  assert.equal(rows.flat().length, 0);
  assert.deepEqual(connectors, []);
});

test('LIN-2905: a wake whose target was truncated away by TIMELINE_RUN_CAP drops the same way — byId.has() is false identically for both causes', () => {
  const wake = run({ id: 'wake1', kind: 'wake', followUpTo: 'truncated-away-by-cap', groupKey: 'g' });
  const { rows, connectors } = packTimelineRows([wake]);
  assert.equal(rows.flat().length, 0);
  assert.deepEqual(connectors, []);
});

test('LIN-2905: a non-wake followUpTo run is completely unaffected by the fold — connector + own bar exactly as today', () => {
  const a = run({ id: 'a', groupKey: 'g', start: NOW - 3 * HOUR, end: NOW - 2 * HOUR });
  const b = run({ id: 'b', groupKey: 'g', start: NOW - HOUR, end: NOW - 30 * MIN, followUpTo: 'a' });
  const wake = run({ id: 'wake1', kind: 'wake', followUpTo: 'b', groupKey: 'g', start: NOW - 20 * MIN });
  const { rows, connectors } = packTimelineRows([a, b, wake]);
  assert.deepEqual(connectors, [{ fromId: 'a', toId: 'b' }]);
  const packedB = rows.flat().find(r => r.id === 'b');
  assert.equal(packedB.connectorTruncated, false);
  assert.equal(rows.flat().length, 2, 'a and b render; the wake targeting b is folded away');
});

test("LIN-2905: wakeMarkers carry {id, at, issueIdentifier, outcomeKind, stillRunning} per wake; wakeCount === wakeMarkers.length", () => {
  const target = run({ id: 'target', groupKey: 'g', end: null, stillRunning: true });
  const wake = run({
    id: 'wake1', kind: 'wake', followUpTo: 'target', groupKey: 'g',
    issueIdentifier: 'LIN-CHILD', start: NOW - 10 * MIN, outcomeKind: 'done', stillRunning: false,
  });
  const { rows } = packTimelineRows([target, wake]);
  const packed = rows.flat().find(r => r.id === 'target');
  assert.equal(packed.wakeCount, 1);
  assert.deepEqual(packed.wakeMarkers, [{
    id: 'wake1', at: NOW - 10 * MIN, issueIdentifier: 'LIN-CHILD', outcomeKind: 'done', stillRunning: false,
  }]);
});

test('LIN-2905 (F1): a folded wake that is still running or ended non-done carries that on its marker, distinct from a quiet done wake', () => {
  const target = run({ id: 'target', groupKey: 'g' });
  const runningWake = run({ id: 'w-running', kind: 'wake', followUpTo: 'target', groupKey: 'g', outcomeKind: 'working', stillRunning: true });
  const failedWake = run({ id: 'w-failed', kind: 'wake', followUpTo: 'target', groupKey: 'g', outcomeKind: 'failed', stillRunning: false });
  const { rows } = packTimelineRows([target, runningWake, failedWake]);
  const packed = rows.flat().find(r => r.id === 'target');
  const byId = Object.fromEntries(packed.wakeMarkers.map(m => [m.id, m]));
  assert.equal(byId['w-running'].stillRunning, true);
  assert.equal(byId['w-running'].outcomeKind, 'working');
  assert.equal(byId['w-failed'].outcomeKind, 'failed');
  assert.equal(byId['w-failed'].stillRunning, false);
});

test('LIN-2905: packing a wake + its target does not mutate the runs array buildTimeline produced', () => {
  const target = run({ id: 'target', groupKey: 'g' });
  const wake = run({ id: 'wake1', kind: 'wake', followUpTo: 'target', groupKey: 'g' });
  const inputs = [target, wake];
  const refs = inputs.slice();
  const snapshots = inputs.map(r => JSON.stringify(r));
  packTimelineRows(inputs);
  inputs.forEach((r, i) => {
    assert.equal(r, refs[i], 'same object reference after packing — no write-through via byId');
    assert.equal(JSON.stringify(r), snapshots[i], 'own-property snapshot unchanged after packing');
  });
});

test('LIN-2905 (F3): a non-wake run whose followUpTo resolves to a FOLDED wake loses its connector and is marked truncated', () => {
  // Convention is that a non-wake run's followUpTo points at a session ROOT,
  // never a wake — but the API forwards followUpTo blindly, so an
  // out-of-convention caller pointing at a wake is reachable.
  const wake = run({ id: 'wake1', kind: 'wake', followUpTo: 'ghost-target', groupKey: 'g', start: NOW - 3 * HOUR });
  const follower = run({ id: 'follower', groupKey: 'g', followUpTo: 'wake1', start: NOW - HOUR });
  const { rows, connectors } = packTimelineRows([wake, follower]);
  assert.deepEqual(connectors, []);
  const packedFollower = rows.flat().find(r => r.id === 'follower');
  assert.equal(packedFollower.connectorTruncated, true);
});

test('LIN-2905 (L4): a wake whose followUpTo resolves to ANOTHER folded wake is dropped, not folded onto the root target', () => {
  // A wake can never itself beget a wake in practice (dispatch-wake.js's
  // `if (child.kind === 'wake') return null` guard, LIN-901) — but
  // packTimelineRows forwards followUpTo blindly, so this path is reachable
  // by construction here even though convention says it cannot happen (the
  // same reachability argument F3's test above already exercises for its
  // own sibling case).
  const target = run({ id: 'target', groupKey: 'g' });
  const w1 = run({ id: 'w1', kind: 'wake', followUpTo: 'target', groupKey: 'g', issueIdentifier: 'LIN-W1' });
  const w2 = run({ id: 'w2', kind: 'wake', followUpTo: 'w1', groupKey: 'g', issueIdentifier: 'LIN-W2' });
  const { rows, connectors } = packTimelineRows([target, w1, w2]);
  assert.deepEqual(connectors, [], 'neither wake ever draws a connector — they have no bar to connect');
  const packedTarget = rows.flat().find(r => r.id === 'target');
  assert.equal(rows.flat().length, 1, 'only the root target gets a row');
  assert.deepEqual(packedTarget.wakeMarkers.map(m => m.id), ['w1'], 'w2 is dropped outright — its marker is keyed to w1\'s id, which is never decorated');
  assert.equal(packedTarget.wakeCount, 1);
});

// ─── buildConsoleFeed integration ─────────────────────────────────────────────

test('buildConsoleFeed folds a packed timeline into its return, sharing laneStaleMs with lane-dropping', () => {
  // Stale at the DEFAULT 1h laneStaleMs: dropped from `lanes`, but the
  // timeline answers a different question (is this within the last 24h) and
  // still surfaces it, stale-marked.
  const staleLoop = loop({ loopId: 'stale', dispatchedAt: new Date(NOW - 2 * HOUR).toISOString() });
  const { timeline, lanes } = buildConsoleFeed({ statusItems: [], loops: [staleLoop] }, { now: NOW });
  assert.equal(lanes.length, 0);
  assert.equal(timeline.rows.flat().length, 1);
  assert.equal(timeline.rows.flat()[0].stillRunning, 'unknown');
  assert.equal(timeline.totalInWindow, 1);
  assert.equal(timeline.truncated, false);
  assert.deepEqual(timeline.connectors, []);
});

test('buildConsoleFeed threads a configured laneStaleMs into buildTimeline (one shared knob)', () => {
  // Stale by the default 1h, but FRESH by a configured 3h — must survive as a
  // lane AND as an open-ended timeline bar, since both read the same knob.
  const l = loop({ dispatchedAt: new Date(NOW - 2 * HOUR).toISOString() });
  const { timeline, lanes } = buildConsoleFeed({ statusItems: [], loops: [l] }, { now: NOW, laneStaleMs: 3 * HOUR });
  assert.equal(lanes.length, 1);
  assert.equal(timeline.rows.flat()[0].stillRunning, true);
  assert.equal(timeline.rows.flat()[0].end, null);
});

test('the history-page branch (loops: []) yields an empty/absent timeline shape', () => {
  // Mirrors routes/live-console.js's history-page call: loops:[] (status-only read).
  const { timeline } = buildConsoleFeed({ statusItems: [], loops: [] }, { now: NOW, before: NOW });
  assert.deepEqual(timeline, { rows: [], connectors: [], truncated: false, totalInWindow: 0 });
});

// ─── computeTimelineZoom / computeTimelinePan (LIN-1743, Phase 2) ────────────
// Pure zoom/pan math shared by the wheel/pinch/preset call sites in
// public/live-console.js (mirrored on window in public/common.js).

const VIEWPORT_W = 900;

test('computeTimelineZoom clamps the span to [minSpanMs, maxSpanMs]', () => {
  // A large zoom-IN delta would shrink the span far below the interactive
  // floor (TIMELINE_MIN_SPAN_MS, LIN-1928: 5min — NOT the separate, larger
  // TIMELINE_FIT_MIN_SPAN_MS default-window floor) — clamps to the floor.
  const zoomedIn = computeTimelineZoom({
    startMs: NOW - HOUR, endMs: NOW, focalX: VIEWPORT_W / 2,
    deltaZoom: -10, viewportWidthPx: VIEWPORT_W, nowMs: NOW,
  });
  assert.equal(zoomedIn.endMs - zoomedIn.startMs, TIMELINE_MIN_SPAN_MS);

  // A large zoom-OUT delta from a short span would grow it past 24h — clamps to the ceiling.
  const zoomedOut = computeTimelineZoom({
    startMs: NOW - HOUR, endMs: NOW, focalX: VIEWPORT_W / 2,
    deltaZoom: 10, viewportWidthPx: VIEWPORT_W, nowMs: NOW,
  });
  assert.equal(zoomedOut.endMs - zoomedOut.startMs, TIMELINE_MAX_SPAN_MS);
});

test('computeTimelineZoom keeps the instant under the focal point stationary', () => {
  // Window comfortably inside the axis bounds so clamping never engages —
  // isolates the focal-point invariant from the edge-clamp behaviour below.
  const startMs = NOW - 10 * HOUR;
  const endMs = NOW - 2 * HOUR;
  const focalX = 300; // arbitrary point inside the viewport, not dead centre
  const span = endMs - startMs;
  const focalMsBefore = startMs + (focalX / VIEWPORT_W) * span;

  const next = computeTimelineZoom({
    startMs, endMs, focalX, deltaZoom: -0.5, viewportWidthPx: VIEWPORT_W, nowMs: NOW,
  });
  const nextSpan = next.endMs - next.startMs;
  const focalMsAfter = next.startMs + (focalX / VIEWPORT_W) * nextSpan;
  assert.ok(Math.abs(focalMsAfter - focalMsBefore) < 1, 'focal instant drifted across the zoom');
  assert.ok(nextSpan < span, 'a negative deltaZoom should zoom in (shrink the span)');
});

test('computeTimelineZoom clamps the window to the fixed [now - maxSpanMs, now] axis', () => {
  // Zooming out from a window already at the live edge must never push endMs
  // past "now" or startMs past the 24h floor.
  const next = computeTimelineZoom({
    startMs: NOW - 2 * HOUR, endMs: NOW, focalX: VIEWPORT_W, // focal pinned to the right edge
    deltaZoom: 5, viewportWidthPx: VIEWPORT_W, nowMs: NOW,
  });
  assert.equal(next.endMs, NOW);
  assert.ok(next.startMs >= NOW - TIMELINE_MAX_SPAN_MS);
});

test('computeTimelineZoom is a no-op on degenerate input (zero viewport, inverted window)', () => {
  assert.deepEqual(
    computeTimelineZoom({ startMs: NOW - HOUR, endMs: NOW, focalX: 10, deltaZoom: -1, viewportWidthPx: 0, nowMs: NOW }),
    { startMs: NOW - HOUR, endMs: NOW }
  );
  assert.deepEqual(
    computeTimelineZoom({ startMs: NOW, endMs: NOW - HOUR, focalX: 10, deltaZoom: -1, viewportWidthPx: VIEWPORT_W, nowMs: NOW }),
    { startMs: NOW, endMs: NOW - HOUR }
  );
});

test('computeTimelinePan preserves the span and shifts the window by deltaPx', () => {
  const startMs = NOW - 10 * HOUR;
  const endMs = NOW - 8 * HOUR; // 2h span, well inside the axis bounds
  const span = endMs - startMs;
  // Dragging right (positive deltaPx) reveals earlier time — window moves back.
  const next = computeTimelinePan({ startMs, endMs, deltaPx: 90, viewportWidthPx: VIEWPORT_W, nowMs: NOW });
  assert.equal(next.endMs - next.startMs, span);
  assert.ok(next.startMs < startMs);
  assert.ok(next.endMs < endMs);
});

test('computeTimelinePan clamps at the live edge (cannot pan past "now")', () => {
  const next = computeTimelinePan({
    startMs: NOW - 2 * HOUR, endMs: NOW, deltaPx: -500, // drag left: reveal LATER time
    viewportWidthPx: VIEWPORT_W, nowMs: NOW,
  });
  assert.equal(next.endMs, NOW);
});

test('computeTimelinePan clamps at the history edge (cannot pan past now - 24h)', () => {
  const next = computeTimelinePan({
    startMs: NOW - TIMELINE_MAX_SPAN_MS, endMs: NOW - TIMELINE_MAX_SPAN_MS + 2 * HOUR,
    deltaPx: 500, // drag right: reveal EARLIER time, past the axis floor
    viewportWidthPx: VIEWPORT_W, nowMs: NOW,
  });
  assert.equal(next.startMs, NOW - TIMELINE_MAX_SPAN_MS);
});

test('computeTimelinePan is a no-op on degenerate input (zero viewport, inverted window)', () => {
  assert.deepEqual(
    computeTimelinePan({ startMs: NOW - HOUR, endMs: NOW, deltaPx: 50, viewportWidthPx: 0, nowMs: NOW }),
    { startMs: NOW - HOUR, endMs: NOW }
  );
});

// timelineRunOverlapsWindow (LIN-1743 review F1) — the client-side culling
// predicate the reviewer found missing: a run wholly outside the current
// zoomed view window rendered as a phantom edge sliver instead of
// disappearing, and the empty-state check counted it as present. Covered here
// (rather than only via E2E) because the E2E seed seam always dispatches at
// "now" (see tests/e2e/live-console.spec.js's seedTerminalWorker comment) —
// arbitrary timestamps are cheap with `now` injected.
test('timelineRunOverlapsWindow: a run entirely BEFORE the window does not overlap', () => {
  assert.equal(
    timelineRunOverlapsWindow({ start: NOW - 5 * HOUR, end: NOW - 4 * HOUR }, NOW - HOUR, NOW, NOW),
    false
  );
});

test('timelineRunOverlapsWindow: a run entirely AFTER the window does not overlap', () => {
  // Window bounds needn't end at "now" — a panned-back-in-time window has
  // both edges in the past, and a run starting after windowEnd is future
  // relative to that window even though it's already happened relative to now.
  assert.equal(
    timelineRunOverlapsWindow({ start: NOW - HOUR, end: NOW - HOUR + MIN }, NOW - 5 * HOUR, NOW - 3 * HOUR, NOW),
    false
  );
});

test('timelineRunOverlapsWindow: a run spanning the whole window overlaps', () => {
  assert.equal(
    timelineRunOverlapsWindow({ start: NOW - 5 * HOUR, end: NOW - 4 * HOUR }, NOW - 4.5 * HOUR, NOW - 4.2 * HOUR, NOW),
    true
  );
});

test('timelineRunOverlapsWindow: a run partially clipped at the window edge overlaps', () => {
  assert.equal(
    timelineRunOverlapsWindow({ start: NOW - 90 * MIN, end: NOW - 30 * MIN }, NOW - HOUR, NOW, NOW),
    true
  );
});

test('timelineRunOverlapsWindow: an open-ended (still-running, end: null) run overlaps whenever it started before the window closes', () => {
  assert.equal(
    timelineRunOverlapsWindow({ start: NOW - 10 * HOUR, end: null }, NOW - HOUR, NOW, NOW),
    true
  );
  assert.equal(
    // Panned window entirely before the run's own start: not overlapping even
    // though it's still running (an open end doesn't retroactively overlap
    // a window that closes before the run began).
    timelineRunOverlapsWindow({ start: NOW - HOUR, end: null }, NOW - 5 * HOUR, NOW - 2 * HOUR, NOW),
    false
  );
});

test('timelineRunOverlapsWindow: tolerant of a missing/malformed run', () => {
  assert.equal(timelineRunOverlapsWindow(null, NOW - HOUR, NOW, NOW), false);
  assert.equal(timelineRunOverlapsWindow({}, NOW - HOUR, NOW, NOW), false);
});

// ─── computeTimelineFit (LIN-1928, Phase B of LIN-1908) ──────────────────────
// The default/"fit" window: a ONE-SHOT computation the caller (public/
// live-console.js) latches at first paint and does not re-run on every poll.
// Deliberately clamps to TIMELINE_FIT_MIN_SPAN_MS (1h), NOT the lowered
// interactive TIMELINE_MIN_SPAN_MS floor (5min) — the two must stay separate
// so a ctrl+wheel/pinch zoom-in past the fit baseline still has room to
// shrink further (Revision 3's load-bearing finding).

test('computeTimelineFit clamps to the fit floor when every run is near "now"', () => {
  // Mirrors the e2e seed seam (always dispatches at "now"): the earliest
  // visible run is ~seconds old, so the raw span collapses toward 0 and the
  // fit window clamps to TIMELINE_FIT_MIN_SPAN_MS, NOT the lower interactive floor.
  const fit = computeTimelineFit({ runs: [{ start: NOW - 2000, end: null }], now: NOW });
  assert.equal(fit.endMs - fit.startMs, TIMELINE_FIT_MIN_SPAN_MS);
  assert.equal(fit.endMs, NOW);
});

test('computeTimelineFit covers the earliest visible run with a 5% margin, above the floor', () => {
  const earliest = NOW - 3 * HOUR;
  const fit = computeTimelineFit({ runs: [{ start: earliest, end: null }, { start: NOW - HOUR, end: NOW }], now: NOW });
  assert.equal(fit.endMs, NOW);
  assert.equal(fit.startMs, NOW - (NOW - earliest) * 1.05);
});

test('computeTimelineFit clamps to maxSpanMs when the earliest run predates the axis', () => {
  const fit = computeTimelineFit({ runs: [{ start: NOW - 30 * HOUR, end: null }], now: NOW });
  assert.equal(fit.endMs - fit.startMs, TIMELINE_MAX_SPAN_MS);
});

test('computeTimelineFit with no runs clamps to the floor (empty window, not a full day)', () => {
  const fit = computeTimelineFit({ runs: [], now: NOW });
  assert.equal(fit.endMs - fit.startMs, TIMELINE_FIT_MIN_SPAN_MS);
});

test('computeTimelineFit ignores runs with a missing/malformed start', () => {
  const fit = computeTimelineFit({ runs: [null, {}, { start: null }], now: NOW });
  assert.equal(fit.endMs - fit.startMs, TIMELINE_FIT_MIN_SPAN_MS);
});
