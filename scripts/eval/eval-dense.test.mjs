// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1693 — cost-accounting and dry-run regression tests for the dense sweep
 * harness (scripts/eval/eval-dense.mjs).
 *
 *   node --test scripts/eval/eval-dense.test.mjs
 *
 * Every case runs the harness as a CHILD process with STUB=1 (an injected
 * transport) from a cwd that has no .env, then reads the emitted summary.json.
 * OPENROUTER_API_KEY is removed from the child env, so the run is provably
 * key-free and makes zero network calls. Nothing here touches the paid path.
 *
 * Cost cases use a tiny generated leaf-only fixture (single hop per run) and
 * STUB_COST to make per-call spend exact and deterministic. The stub and records
 * cases run on the committed sample (tests/fixtures/eval-sample/, LIN-4763): the
 * recorded corpus under scripts/eval/fixtures/ stays in the workshop, and its
 * counts are pinned there (tests/unit/workshop/eval-dense-corpus.test.js).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runHarness, SAMPLE_FIXTURES_DIR } from '../../tests/unit/lib/eval-dense-run.js';

const near = (a, b) => Math.abs(a - b) < 1e-9;

test('STUB runs with OPENROUTER_API_KEY unset (reaches the stub transport)', (t) => {
  const r = runHarness({ STUB: '1', FIXTURES_DIR: SAMPLE_FIXTURES_DIR });
  t.after(r.cleanup);
  assert.equal(r.res.status, 0, r.res.stderr);
  assert.ok(r.summary, 'summary.json was written');
  assert.equal(r.summary.production.errors, 0, 'no run may error without a key under STUB');
  // The sample's 4 targets x 5 models. Under the stub every hop answers with a code route's action or the target's
  // expected one, and each sample target is a childless leaf the descent stops on, so every run hits.
  assert.equal(r.summary.production.hit, 20);
  assert.equal(r.summary.production.n, 20);
});

test('the sweep reads its trail, landing and plan-review loop from records, never from a comment', (t) => {
  const r = runHarness({ STUB: '1', FIXTURES_DIR: SAMPLE_FIXTURES_DIR });
  t.after(r.cleanup);
  assert.equal(r.res.status, 0, r.res.stderr);
  const { records } = r.summary;
  assert.ok(records.seeded > 0, 'the authored records are seeded into a records store');
  assert.equal(records.hops.comments, 0, 'no hop is handed a comment-only context');
  assert.ok(records.hops.records > 0, 'every hop is handed a records context');
  // The sample's two FIX-812 targets are seeded from their authored events: a review with no PR is a verdict on the
  // task's plan (LIN-4518 finding-d3b5b9de), so neither is handed "not read" for its trail.
  assert.equal(records.seeded, 2);
});

test('cost of a failed attempt that is then retried is counted', (t) => {
  const r = runHarness(
    { STUB: '1', STUB_COST: '0.25', STUB_BAD_AT: '1', MODELS: 'stub/model' },
    ['LEAF-1']
  );
  t.after(r.cleanup);
  assert.equal(r.res.status, 0, r.res.stderr);
  assert.equal(r.summary.production.errors, 0, 'the retried attempt should succeed');
  assert.equal(r.summary.totalRuns, 1);
  assert.ok(
    near(r.summary.totalCostUsd, 0.5),
    `both attempts must be counted ($0.50), got $${r.summary.totalCostUsd}`
  );
});

test('cost of an error run is counted (not 0)', (t) => {
  const r = runHarness(
    { STUB: '1', STUB_COST: '0.25', STUB_BAD_ALWAYS: '1', MODELS: 'stub/model' },
    ['LEAF-1']
  );
  t.after(r.cleanup);
  assert.equal(r.res.status, 0, r.res.stderr);
  assert.equal(r.summary.production.errors, 1, 'both attempts fail the parser');
  assert.equal(r.summary.totalRuns, 1);
  assert.ok(
    near(r.summary.totalCostUsd, 0.5),
    `an error run must still record its spend ($0.50), got $${r.summary.totalCostUsd}`
  );
});

test('MAX_USD is checked before each run and a steady sweep halts below the cap', (t) => {
  const r = runHarness(
    { STUB: '1', STUB_COST: '0.3', MAX_USD: '1', MODELS: 'stub/model' },
    ['LEAF-1', 'LEAF-2', 'LEAF-3', 'LEAF-4', 'LEAF-5', 'LEAF-6', 'LEAF-7', 'LEAF-8', 'LEAF-9', 'LEAF-10']
  );
  t.after(r.cleanup);
  assert.equal(r.res.status, 0, r.res.stderr);
  assert.equal(r.summary.halted?.reason, 'budget');
  assert.ok(
    r.summary.totalCostUsd <= r.summary.maxUsd,
    `spend $${r.summary.totalCostUsd} must not exceed the $${r.summary.maxUsd} cap`
  );
  assert.ok(
    near(r.summary.totalCostUsd, 0.9),
    `expected the halt before the fourth $0.30 run ($0.90), got $${r.summary.totalCostUsd}`
  );
});
