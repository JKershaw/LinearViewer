// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4531: a kind listed as having no run has a line in the integration design's §11 saying why (split from "a kind
 * listed as having no run is refused a run when fresh, and has a §11 line in the design" in
 * tests/unit/lin-4531-asking-kinds.test.js by LIN-4763, LIN-4608 P3).
 *
 * A workshop test: the design (docs/plans/survey/integration/design.md) is in the Survey notebook, which stays in the
 * workshop and is not in the public tree (plan-c5bab815 decision 1). The run rule itself is tested in
 * tests/unit/lin-4531-asking-kinds.test.js, which ships.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lin-4531-asking-kinds-design.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NO_RUN_JUSTIFIED } from '../lib/no-run-kinds.js';

const DESIGN = fileURLToPath(new URL('../../../docs/plans/survey/integration/design.md', import.meta.url));

describe('every census kind that asks has a run rule (LIN-4531)', () => {
  test('a kind listed as having no run has a §11 line in the design', () => {
    const design = readFileSync(DESIGN, 'utf8');
    const section = design.slice(design.indexOf('## 11. For John'));
    for (const [kind, anchor] of Object.entries(NO_RUN_JUSTIFIED)) {
      assert.match(section, /^11\. /m, `${anchor} must exist in design §11`);
      const item = section.slice(section.search(/^11\. /m));
      assert.match(item, new RegExp(`\`${kind}\``), `§11 item 11 names \`${kind}\``);
    }
  });
});
