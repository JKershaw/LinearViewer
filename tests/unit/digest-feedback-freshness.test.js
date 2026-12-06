// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3011 (LIN-2996 Phase 3): direct unit coverage for `isFreshDigest` (and, until LIN-4623 deleted it,
 * `applyHarvestedAbortToDigest`), the two new `lib/digest-feedback.js` exports
 * this phase adds. Neither exists at HEAD yet (LIN-3008/Phase 0 landed
 * `digestFeedback`/`deriveLoopFacingFacts`, but not these two), so this whole
 * file fails to LOAD today:
 *
 *   SyntaxError: The requested module '../../lib/digest-feedback.js' does not
 *   provide an export named 'isFreshDigest'
 *
 * That import-time crash IS this file's red evidence — every case below is new
 * coverage for behavior that does not exist yet, so a whole-file failure is the
 * correct (and only possible) TDD-red signal at this granularity. It is
 * deliberately kept in its own file, isolated from `digest-feedback.test.js`
 * (which already covers `digestFeedback` and passes today), so this crash
 * cannot hide any currently-passing test's ability to run.
 *
 * `isFreshDigest(doc)` mirrors Phase 4's Mongo `FRESH_DIGEST` `$cond` in JS:
 * `v(doc) = doc.feedbackVersion ?? 0`; fresh iff `doc.feedbackDigest` is a
 * non-null object AND `doc.feedbackDigest.version === v(doc)`.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isFreshDigest } from '../../lib/digest-feedback.js';

// The six row shapes the plan's real-mongod freshness-agreement test also
// seeds (mongo-smoke.test.js) — pinned here in pure JS first.
describe('isFreshDigest(doc) — v(doc) = doc.feedbackVersion ?? 0', () => {
  test('legacy: both feedbackVersion and feedbackDigest absent -> not fresh', () => {
    assert.equal(isFreshDigest({}), false);
  });

  test('seeded-empty: feedbackVersion:0, feedbackDigest:null -> not fresh', () => {
    assert.equal(isFreshDigest({ feedbackVersion: 0, feedbackDigest: null }), false);
  });

  test('fresh: feedbackDigest.version === feedbackVersion -> fresh', () => {
    assert.equal(isFreshDigest({ feedbackVersion: 3, feedbackDigest: { version: 3 } }), true);
  });

  test('stale: feedbackDigest.version !== feedbackVersion -> not fresh', () => {
    assert.equal(isFreshDigest({ feedbackVersion: 3, feedbackDigest: { version: 2 } }), false);
  });

  test('healed-at-0: a legacy row healed once, version 0 on both sides -> fresh', () => {
    assert.equal(isFreshDigest({ feedbackVersion: 0, feedbackDigest: { version: 0 } }), true);
  });

  test('digest without a `.version` key -> not fresh (never crashes on the missing key)', () => {
    assert.equal(isFreshDigest({ feedbackVersion: 0, feedbackDigest: { terminal: null } }), false);
  });

  test('feedbackVersion absent, digest present with version 0 -> fresh (v(doc) defaults to 0)', () => {
    assert.equal(isFreshDigest({ feedbackDigest: { version: 0 } }), true);
  });
});

// LIN-4623: `applyHarvestedAbortToDigest` is deleted with the Loop's abort harvest it fed (lib/pipeline-loops.js): an abort
// ends its target's step, which the step-state rule reads (lib/step-state.js), so no digest is rewritten for it.
