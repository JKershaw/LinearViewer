// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4761 (LIN-4608 P1): the workshop-only roots list cannot go stale.
 *
 * A workshop test: it runs in the workshop's CI (via tests/unit/workshop/*.test.js) and is carried out
 * of the public tree, where these roots are absent by design. Censuses may skip their "stale
 * exclusion" check only for the roots in WORKSHOP_ONLY_ROOTS (plan-c5bab815 decision 4); this file
 * runs that check over the list itself, here where every root must exist.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELD_ROOTS } from '../../../scripts/export/paths.mjs';
import { WORKSHOP_E2E_DIR, WORKSHOP_ONLY_ROOTS, WORKSHOP_UNIT_DIR, isUnderWorkshopOnlyRoot } from '../lib/workshop-roots.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);

describe('the workshop-only roots (LIN-4761)', () => {
  test('each root is a repo-relative tree path ending in /', () => {
    for (const root of WORKSHOP_ONLY_ROOTS) assert.match(root, /^[a-z][^/]*(\/[^/]+)*\/$/, root);
    assert.equal(new Set(WORKSHOP_ONLY_ROOTS).size, WORKSHOP_ONLY_ROOTS.length, 'a root is listed twice');
    assert.ok(Object.isFrozen(WORKSHOP_ONLY_ROOTS));
  });

  test('each root exists in the workshop and holds tracked files', () => {
    for (const root of WORKSHOP_ONLY_ROOTS) {
      assert.ok(tracked.some((f) => f.startsWith(root)), `stale workshop-only root: no tracked file under ${root}`);
    }
  });

  test('the export\'s held roots are all workshop-only roots', () => {
    for (const held of HELD_ROOTS) assert.ok(WORKSHOP_ONLY_ROOTS.includes(held), `${held} is held by the export but not in WORKSHOP_ONLY_ROOTS`);
  });

  test('isUnderWorkshopOnlyRoot matches under a root and nothing beside one', () => {
    assert.equal(isUnderWorkshopOnlyRoot('docs/reviews/a.md'), true);
    assert.equal(isUnderWorkshopOnlyRoot('scripts/eval/fixtures/recommend/x.json'), true);
    assert.equal(isUnderWorkshopOnlyRoot('docs/reviews'), false);
    assert.equal(isUnderWorkshopOnlyRoot('docs/reviews-old/a.md'), false);
    assert.equal(isUnderWorkshopOnlyRoot('scripts/eval/fixtures-widened/x.json'), false);
  });

  test('both workshop test folders exist here, each with its README', () => {
    for (const dir of [WORKSHOP_UNIT_DIR, WORKSHOP_E2E_DIR]) assert.ok(existsSync(join(ROOT, dir, 'README.md')), `${dir}README.md is missing`);
  });
});
