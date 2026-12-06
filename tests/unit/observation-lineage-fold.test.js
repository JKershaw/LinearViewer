// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-1487 (S2c): the Observation feed folds a multi-wake lineage into one
// visual unit at RENDER time, WITHOUT folding the payload. These unit
// tests pin the four things the plan judged unit-provable:
//
//   T2 — `runSignature` is INVARIANT to lineage grouping (the fold must not
//        touch the repaint/summary-fetch gate), with a positive control that it
//        DOES move on a per-run agentState change (so the invariance isn't a
//        vacuous "signature is constant" pass).
//   T3 — `segmentsByLineage` grouping: two same-lineage runs → one group; a lone run
//        → its own group (rendered bare); THREE null-lineage runs → THREE groups,
//        never one bogus mega-group; mixed order preserved.
//   T4 — exactly one `is-rail-start` and one `is-rail-end` per task block,
//        regardless of grouping; a single-run block stamps BOTH on its one run.
//   T6 — a lineage spanning two issues splits across task blocks (deliberate
//        limitation): `segmentsByTask` groups by issue BEFORE the fold sees it.
//
// public/observation.js is a native ES module (LIN-4463 piece 4). It is imported
// through `importWorld` (tests/unit/helpers/import-world.js) and the real pure
// helpers are read off the module namespace.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { importWorld } from './helpers/import-world.js';

const escapeHtml = (str) => {
  if (str === undefined || str === null) return '';
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
};
// One world for the file: the page's window stubs and the escapeHtml global, restored when the file's tests are done.
const world = await importWorld({
  window: { addEventListener() {} },
  globals: { escapeHtml },
});
after(() => world.restore());
const page = await world.importPage('observation.js');
const { runSignature, segmentsByLineage, renderTaskBlock, renderTasks } = page;

// A minimal worker segment. `agentState` drives the signature term and the node
// state; `lineageId`/`issueIdentifier` drive the grouping.
function segment(loopId, { lineageId, agentState = 'complete', issueIdentifier = 'LIN-1' } = {}) {
  return {
    loopId,
    // Only set the key when explicitly provided, so `undefined` models a stale
    // doc that never carried a lineageId.
    ...(lineageId !== undefined ? { lineageId } : {}),
    issueIdentifier,
    issueTitle: `Title ${loopId}`,
    agentState,
    stage: null, promptName: 'implementation', kind: 'implementation',
    iteration: null, agentSummary: null, runtime: null, metrics: [], toolPeak: null,
    producedArtifacts: [],
  };
}
const run = (segments, extra = {}) => ({
  runId: 's1', status: 'in-progress', segmentCount: segments.length,
  lastActivity: '2026-07-24T00:00:00.000Z', tasksTouched: [], segments, ...extra,
});
// Rebuild the group arrays with Array.from so deepStrictEqual compares structure, not the realm the arrays were made in.
const ids = (groups) => Array.from(groups, g => Array.from(g, r => r.loopId));
const count = (hay, needle) => hay.split(needle).length - 1;

// ─── T2: signature invariance to the fold, with a positive control ───────────
test.describe('T2 — runSignature is invariant to lineage grouping', () => {
  test('adding lineageId to runs does not move the signature', () => {
    const plain = run([segment('a', { lineageId: undefined }), segment('b', { lineageId: undefined })]);
    const folded = run([segment('a', { lineageId: 'L' }), segment('b', { lineageId: 'L' })]);
    // Same loopIds + agentStates → identical signature, whether or not the two
    // runs now share a lineage. The fold is presentation-only.
    assert.equal(runSignature(folded), runSignature(plain));
  });

  test('POSITIVE CONTROL: a per-run agentState change DOES move the signature', () => {
    const before = run([segment('a', { lineageId: 'L', agentState: 'running' }), segment('b', { lineageId: 'L' })]);
    const after = run([segment('a', { lineageId: 'L', agentState: 'complete' }), segment('b', { lineageId: 'L' })]);
    // If the signature had folded the run term away, this transition inside a
    // lineage would be invisible and the open card would freeze. It must change.
    assert.notEqual(runSignature(after), runSignature(before));
  });
});

// ─── T3: the grouping function, including the null-collapse hazard ───────────
test.describe('T3 — segmentsByLineage grouping', () => {
  test('two runs sharing a lineage fold into one group', () => {
    const groups = segmentsByLineage([segment('a', { lineageId: 'L' }), segment('b', { lineageId: 'L' })]);
    assert.deepEqual(ids(groups), [['a', 'b']]);
  });

  test('a lone run is its own group (renders bare)', () => {
    const groups = segmentsByLineage([segment('a', { lineageId: 'L' })]);
    assert.deepEqual(ids(groups), [['a']]);
  });

  test('THREE null-lineage runs → THREE groups, never one mega-group', () => {
    // The one bug that must not be written: grouping on raw `r.lineageId` would
    // collapse all three under a single `undefined` key. The `?? loopId`
    // fallback keeps them as three lineages-of-one.
    const groups = segmentsByLineage([
      segment('a', { lineageId: undefined }),
      segment('b', { lineageId: undefined }),
      segment('c', { lineageId: null }),
    ]);
    assert.deepEqual(ids(groups), [['a'], ['b'], ['c']]);
  });

  test('mixed lineages preserve first-seen order; a lineage moves together', () => {
    // a(L1), b(L2), c(L1) → L1 folds [a,c] at a's position, then L2 [b].
    const groups = segmentsByLineage([
      segment('a', { lineageId: 'L1' }),
      segment('b', { lineageId: 'L2' }),
      segment('c', { lineageId: 'L1' }),
    ]);
    assert.deepEqual(ids(groups), [['a', 'c'], ['b']]);
  });

  test('a group of ≥2 wraps in an obs-lineage unit; a group of 1 renders bare', () => {
    const two = renderTaskBlock(run([]), 'LIN-1', null,
      [segment('a', { lineageId: 'L' }), segment('b', { lineageId: 'L' })]);
    assert.match(two, /obs-lineage/, 'multi-run lineage is wrapped');
    assert.match(two, /obs-lineage-runs/);
    // Both runs keep their own per-run node/toggle target underneath.
    assert.ok(count(two, 'obs-worker-head') === 2, 'both runs keep their own head');
    assert.ok(count(two, 'data-loop="a"') === 1 && count(two, 'data-loop="b"') === 1,
      'each run keeps its own data-loop key');

    const one = renderTaskBlock(run([]), 'LIN-1', null, [segment('a', { lineageId: 'L' })]);
    assert.doesNotMatch(one, /obs-lineage/, 'a lone run is never wrapped (byte-identical to before the fold)');
  });
});

// ─── T4: rail-trim classes — exactly one start/end per task block ────────────
test.describe('T4 — rail classes are stamped once per task block', () => {
  for (const n of [1, 2, 5]) {
    test(`${n} run(s), one lineage: exactly one is-rail-start and one is-rail-end`, () => {
      const segments = Array.from({ length: n }, (_, i) => segment(`r${i}`, { lineageId: 'L' }));
      const html = renderTaskBlock(run([]), 'LIN-1', null, segments);
      assert.equal(count(html, 'is-rail-start'), 1, 'exactly one rail start');
      assert.equal(count(html, 'is-rail-end'), 1, 'exactly one rail end');
    });
  }

  test('mixed grouping (folded + bare) still yields exactly one start and one end', () => {
    const segments = [
      segment('a', { lineageId: 'L1' }), segment('b', { lineageId: 'L1' }), // folded pair
      segment('c', { lineageId: undefined }),                          // bare
    ];
    const html = renderTaskBlock(run([]), 'LIN-1', null, segments);
    assert.equal(count(html, 'is-rail-start'), 1);
    assert.equal(count(html, 'is-rail-end'), 1);
  });

  test('a single-run block stamps BOTH classes on its one worker (matches the old sole :first+:last)', () => {
    const html = renderTaskBlock(run([]), 'LIN-1', null, [segment('a', { lineageId: 'L' })]);
    // Both trims land on the same <li class="obs-worker …">.
    assert.match(html, /class="obs-worker is-rail-start is-rail-end"/);
  });

  test('an empty task block emits no rail classes', () => {
    const html = renderTaskBlock(run([]), 'LIN-1', null, []);
    assert.equal(count(html, 'is-rail-start'), 0);
    assert.equal(count(html, 'is-rail-end'), 0);
  });
});

// ─── T6: cross-issue lineage splits across task blocks (deliberate) ──────────
test.describe('T6 — a lineage spanning two issues splits (accepted limitation)', () => {
  test('two same-lineage runs on different issues render as two separate folds', () => {
    // One lineage 'L', but the two wakes ran against different issues. renderTasks
    // groups by issueIdentifier FIRST (segmentsByTask), so the fold — nested inside
    // each task block — never sees them together. Two task blocks, each a
    // lineage-of-one (bare), NOT one merged obs-lineage unit.
    const segments = [
      segment('a', { lineageId: 'L', issueIdentifier: 'LIN-10' }),
      segment('b', { lineageId: 'L', issueIdentifier: 'LIN-20' }),
    ];
    const html = renderTasks(run(segments, { tasksTouched: ['LIN-10', 'LIN-20'] }));
    assert.equal(count(html, 'obs-task-head'), 2, 'two task blocks, one per issue');
    // Neither block wraps: each holds a single run, so no obs-lineage unit is
    // emitted — the cross-issue lineage is deliberately NOT merged.
    assert.doesNotMatch(html, /obs-lineage/, 'the cross-issue lineage is split, not folded into one unit');
    assert.ok(count(html, 'data-loop="a"') === 1 && count(html, 'data-loop="b"') === 1);
  });
});
