// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4531 (LIN-4529 plan D2, John's ruling 23 Nov on question-6a487149): every dispatch kind that asks in production either
 * starts a run, or inherits the run it resumes, or has a line in the integration design's §11 saying why not. That design is
 * in the Survey notebook, which stays in the workshop, so its §11 lines are checked there
 * (tests/unit/workshop/lin-4531-asking-kinds-design.test.js, LIN-4763).
 *
 * The kinds are the production census (LIN-4531 comment d119199f, read-only over dispatch-history, 23 Nov, window 2026-08-31 to
 * 2026-11-23): 815 asks, all in dispatch-history. A question can be written only under a run (lib/run-lineage.js writerOf refuses
 * a credential with no run, `no-run`), so this test pins where a run comes from for each kind. A new kind that asks must be added
 * here with its run rule, or the census test fails.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { startsRunRow, passIdFor } from '../../lib/run-identity.js';
import { NO_RUN_JUSTIFIED } from './lib/no-run-kinds.js';

/** The census's asking kinds, with their ask counts (the comment's table). `wake` and `custom` are follow-up-heavy; see below. */
const CENSUS_ASKS = Object.freeze({
  'wake': 305, 'close-out': 99, 'research': 84, 'implementation': 83, 'review': 64, 'custom': 49, 'plan-review': 32,
  'scoping': 24, 'plan': 18, 'autopilot': 12, 'bug': 11, 'blocked': 10, 'design': 10, 'breakdown': 7, 'spike': 3,
  'look-into': 2, 'triage': 1, 'retrospective-audit': 1,
});

/** Kinds whose fresh row starts a run: every stage kind (lib/prompts/stage-kinds.js) is one. */
const STAGE_KIND_ASKS = ['close-out', 'research', 'implementation', 'review', 'plan-review', 'scoping', 'plan', 'bug', 'blocked', 'design', 'breakdown', 'spike', 'look-into', 'triage', 'retrospective-audit'];

const RUN = 'run-parent';

describe('every census kind that asks has a run rule', () => {
  test('the census covers the kinds the ask counts name, and no kind is left unplaced', () => {
    const placed = new Set([...STAGE_KIND_ASKS, 'wake', 'autopilot', ...Object.keys(NO_RUN_JUSTIFIED)]);
    assert.deepEqual([...placed].sort(), Object.keys(CENSUS_ASKS).sort());
  });

  test('every stage kind that asks starts its own run when fresh', () => {
    for (const kind of STAGE_KIND_ASKS) {
      assert.equal(startsRunRow({ kind, followUpTo: null }), true, `${kind} must start a run, so its records and questions have one`);
    }
  });

  test('a fresh autopilot kickoff starts its run, and its follow-up does not', () => {
    assert.equal(startsRunRow({ kind: 'autopilot', followUpTo: null }), true);
    assert.equal(startsRunRow({ kind: 'autopilot', followUpTo: 'some-row' }), false);
  });

  test('a wake row and a custom follow-up continue the run they resume, and start none', () => {
    for (const kind of ['wake', 'custom']) {
      assert.equal(startsRunRow({ kind, followUpTo: 'some-row' }), false, `${kind} follow-up starts no run`);
      assert.equal(passIdFor({ kind, id: 'row-x', resumedPassId: RUN, followUpTo: 'some-row' }), RUN, `${kind} follow-up inherits the run`);
    }
  });

  test('a question resume (a custom follow-up with no kind) continues the asking run, so the answer lands on the run that asked', () => {
    assert.equal(passIdFor({ kind: 'custom', id: 'fu-0', resumedPassId: RUN, followUpTo: 'run-tail' }), RUN);
  });

  // LIN-4763: this was one test with "and has a §11 line in the design"; that half reads the design, which is in the
  // workshop (tests/unit/workshop/lin-4531-asking-kinds-design.test.js).
  test('a kind listed as having no run is refused a run when fresh', () => {
    for (const kind of Object.keys(NO_RUN_JUSTIFIED)) {
      assert.equal(startsRunRow({ kind, followUpTo: null }), false, `${kind} fresh starts no run`);
      assert.equal(passIdFor({ kind, id: 'row-fresh', resumedPassId: null, followUpTo: null }), null, `${kind} fresh belongs to no run`);
    }
  });
});
