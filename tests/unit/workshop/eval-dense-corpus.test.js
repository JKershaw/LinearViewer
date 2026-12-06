// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1693, LIN-4518: the dense sweep's counts over the recorded corpus (split from scripts/eval/eval-dense.test.mjs by
 * LIN-4763, LIN-4608 P3).
 *
 * A workshop test: the recorded corpus (scripts/eval/fixtures/recommend and its authored records) is under a
 * workshop-only root and is not in the public tree (plan-c5bab815 decision 1). The harness itself ships, and
 * scripts/eval/eval-dense.test.mjs tests it on the committed sample (tests/fixtures/eval-sample/) in both trees; these
 * pins say what the sweep reads on the corpus, so a route or records change that moves them is seen here.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/eval-dense-corpus.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runHarness } from '../lib/eval-dense-run.js';

// With no FIXTURES_DIR the harness reads its default, the corpus under scripts/eval/fixtures/recommend.
test('the stub sweep over the recorded corpus hits 250 of its 280 runs', (t) => {
  const r = runHarness({ STUB: '1' });
  t.after(r.cleanup);
  assert.equal(r.res.status, 0, r.res.stderr);
  assert.equal(r.summary.production.errors, 0, 'no run may error without a key under STUB');
  // 56 targets × 5 models. Under the stub the answer is a code route's or the stub's expected
  // action, so the hit count moves only where a route's action moves. LIN-4518 (finding-004175cc)
  // hands every hop its trail, landing and plan-review loop from records: 250/280. The FIX-812 approve hops are
  // read from records now (a no-PR review on the plan), and the stub answers every model hop with its expected
  // action, so their hits are unchanged, not re-earned. The 25 misses
  // the previous count held are the pre-existing LIN-385 / LIN-389 / LIN-428 descent cases; the
  // other 5 are LIN-3135, whose review comment reads as `unknown` on the comment path. Its records
  // hold the approval, so the blind read is owed and the route sends it (the expectation there was
  // written from the unreadable verdict).
  assert.equal(r.summary.production.hit, 250);
  assert.equal(r.summary.production.n, 280);
});

test('the stub sweep over the recorded corpus seeds 29 targets from their authored records', (t) => {
  const r = runHarness({ STUB: '1' });
  t.after(r.cleanup);
  assert.equal(r.res.status, 0, r.res.stderr);
  const { records } = r.summary;
  assert.equal(records.hops.comments, 0, 'no hop is handed a comment-only context');
  // 29 targets are seeded from their authored events. FIX-812 x2 are among them: a review with no PR is a verdict on
  // the task's plan (LIN-4518 finding-d3b5b9de), so no target is handed "not read" for its trail.
  assert.equal(records.seeded, 29);
});
