// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4248: the Survey notebook keeps one live copy of the Survey text, in the templates (moved from
 * tests/unit/lin-4248-survey-stages.test.js by LIN-4763, LIN-4608 P3).
 *
 * A workshop test: its subject is the Survey notebook (docs/plans/survey.md and docs/plans/survey/), which stays in the
 * workshop and is not in the public tree (plan-c5bab815 decision 1). The templates themselves are tested in
 * tests/unit/lin-4248-survey-stages.test.js, which ships.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lin-4248-survey-notebook.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { generatePrompt } from '../../../lib/prompt-templates.js';
import { SURVEYS, FIXTURE_ISSUE, FIXTURE_CONTEXT } from '../lib/survey-stage-fixture.js';

const ROOT = new URL('../../../', import.meta.url);
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8');

describe('LIN-4248 notebook: one live copy of the Survey text, in the templates', () => {
  const DOCS = ['docs/plans/survey/prompt.md', 'docs/plans/survey/global-offshoot-prompt-v2-code.md'];

  test('the notebook paths landed on main, and the two prompt docs point at the templates', () => {
    for (const rel of ['docs/plans/survey.md', 'docs/plans/survey/notes-2026-11-05.md', 'experiments/place-change/place-change.mjs']) {
      assert.ok(read(rel).length > 0, `${rel} is on main`);
    }
    for (const rel of DOCS) assert.match(read(rel), /survey-(task|place)` template in `lib\/prompt-template-defs\.js`/, `${rel} points at its template`);
  });

  test('no long line of either rendered Survey body is repeated in the two prompt docs', () => {
    for (const kind of SURVEYS) {
      const body = generatePrompt(kind, FIXTURE_ISSUE, FIXTURE_CONTEXT).prompt.split('\n');
      const longLines = body.filter(l => l.length > 40 && !l.includes('A fixture ticket') && !l.includes('Its description'));
      for (const rel of DOCS) {
        const text = read(rel);
        for (const line of longLines) assert.ok(!text.includes(line), `${kind}: "${line.slice(0, 50)}..." is copied into ${rel}`);
      }
    }
  });
});
