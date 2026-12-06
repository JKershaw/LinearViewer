// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3328 — the task-page stage vocabulary added beside `SPINE`.
 *
 * `USUAL_STAGES` is the ordered guess a task page draws after the furthest
 * stage a task reached; `STAGE_LABELS` is the one map every dispatch kind's
 * display word comes from. Both live beside `SPINE`, which is deliberately
 * unchanged (the run page's "n of 4" progress depends on it).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SPINE, USUAL_STAGES, STAGE_LABELS, STEP_KIND_WORDS } from '../../lib/run-view.js';
import { DISPATCH_KINDS } from '../../lib/prompt-templates.js';
import { ROW_ONLY_KINDS } from '../../lib/dispatch-fields.js';

describe('run-view: stage vocabulary (LIN-3328)', () => {
  test('SPINE is pinned — the run page "n of 5" depends on it (LIN-4437: + blind-read between review and close-out)', () => {
    assert.deepEqual(SPINE, ['plan', 'implementation', 'review', 'blind-read', 'close-out']);
  });

  test('USUAL_STAGES is research ahead of SPINE, plan-review after plan', () => {
    assert.deepEqual(USUAL_STAGES, ['research', 'plan', 'plan-review', 'implementation', 'review', 'blind-read', 'close-out']);
    assert.deepEqual(USUAL_STAGES.filter(kind => kind !== 'research' && kind !== 'plan-review'), SPINE);
  });

  // LIN-4376: the row-only kinds (`wake`, `leftover`) come from their one declaration.
  test('every dispatch kind and row-only kind carries a non-empty stage label', () => {
    for (const kind of new Set([...DISPATCH_KINDS, ...ROW_ONLY_KINDS])) {
      assert.equal(typeof STAGE_LABELS[kind], 'string', `no STAGE_LABELS entry for "${kind}"`);
      assert.ok(STAGE_LABELS[kind].trim().length > 0, `empty STAGE_LABELS entry for "${kind}"`);
    }
  });

  test('the usual stages are all labelled', () => {
    for (const kind of USUAL_STAGES) {
      assert.ok(STAGE_LABELS[kind], `the usual stage "${kind}" needs a label`);
    }
  });

  test('STEP_KIND_WORDS agrees with STAGE_LABELS', () => {
    for (const kind of Object.keys(STEP_KIND_WORDS)) {
      assert.equal(
        STAGE_LABELS[kind],
        STEP_KIND_WORDS[kind],
        `"${kind}" drifted between STAGE_LABELS and STEP_KIND_WORDS`
      );
    }
  });
});
