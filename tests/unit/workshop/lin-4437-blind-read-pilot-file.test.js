// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4437: the blind read's pilot file in the Survey notebook is a pointer now, not a second live copy of the prompt
 * (split from "the landing's repository names the Repository line; the pilot file is a pointer now" in
 * tests/unit/lin-4437-blind-read.test.js by LIN-4763, LIN-4608 P3).
 *
 * A workshop test: the pilot file lives in the Survey notebook (docs/plans/survey/), which stays in the workshop and is
 * not in the public tree (plan-c5bab815 decision 1). The rendered prompt is tested in tests/unit/lin-4437-blind-read.test.js
 * against its frozen copy, tests/fixtures/blind-read-piloted.txt, which ships.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lin-4437-blind-read-pilot-file.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PILOT = fileURLToPath(new URL('../../../docs/plans/survey/blind-read-prompt.md', import.meta.url));

describe('the prompt is the piloted text (LIN-4437)', () => {
  test('the pilot file is a pointer now', () => {
    assert.doesNotMatch(readFileSync(PILOT, 'utf8'), /^```$/m, 'no second live copy of the prompt');
  });
});
