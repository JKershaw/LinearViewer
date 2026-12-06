// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4382: the Survey notebook points at AUTOPILOT_PRECEDENCE instead of restating the ranks (moved from
 * tests/unit/lin-4382-precedence-written-once.test.js by LIN-4763, LIN-4608 P3).
 *
 * A workshop test: docs/plans/survey.md stays in the workshop and is not in the public tree (plan-c5bab815
 * decision 1). The docs that ship are checked in tests/unit/lin-4382-precedence-written-once.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lin-4382-survey-notes-pointer.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RANK_PATTERNS, squash } from '../lib/autopilot-rank-patterns.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('the Survey notebook points at AUTOPILOT_PRECEDENCE instead of restating it (LIN-4382)', () => {
  test('docs/plans/survey.md names the constant and spells out no ranks', () => {
    const doc = 'docs/plans/survey.md';
    const text = readFileSync(join(ROOT, doc), 'utf8');
    assert.ok(text.includes('AUTOPILOT_PRECEDENCE'), `${doc} names AUTOPILOT_PRECEDENCE`);
    const hit = RANK_PATTERNS.find((re) => re.test(squash(text)));
    assert.equal(hit, undefined, `${doc} restates the order (${hit})`);
  });
});
