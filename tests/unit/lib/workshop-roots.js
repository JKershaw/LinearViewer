// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The workshop-only roots and the workshop test home (LIN-4608 P1, LIN-4761).
 *
 * The workshop is the full private tree; the public tree is what the export ships. These roots
 * exist only in the workshop: research papers, reviews, the archive, experiments and the recorded
 * eval fixtures. A census that excludes one of them may skip its "stale exclusion: this path does
 * not exist" check for that root alone, since in the public tree the whole root is absent by design
 * (plan-c5bab815 decision 4). The list is the one place that says so; the workshop test
 * tests/unit/workshop/workshop-roots.test.js holds that each root still exists in the workshop, so
 * the list cannot go stale, and that the export's HELD_ROOTS are all in it.
 *
 * It lives beside the census helpers, not under scripts/export/, because shipped censuses import it
 * and the export's own files may stay out of the public tree.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const WORKSHOP_ONLY_ROOTS = Object.freeze([
  'docs/papers/',
  'docs/reviews/',
  'docs/archive/',
  'experiments/',
  'scripts/eval/fixtures/',
]);

/** True when a repo-relative path lies under a workshop-only root. */
export const isUnderWorkshopOnlyRoot = (path) => WORKSHOP_ONLY_ROOTS.some((root) => path.startsWith(root));

// Where tests whose subject is private material live (plan-c5bab815 decision 1). Both trees are
// carried `out` by the export manifest and run by the workshop's CI only.
export const WORKSHOP_UNIT_DIR = 'tests/unit/workshop/';
export const WORKSHOP_E2E_DIR = 'tests/e2e/workshop/';
// The glob every unit-test command names. In the public tree it matches nothing and `node --test`
// passes on that (finding-705edcbf): no skip logic anywhere.
export const WORKSHOP_UNIT_GLOB = 'tests/unit/workshop/*.test.js';

/**
 * The `.js` files a census of the unit suites should read, as names relative to tests/unit/: the top
 * level and the workshop folder (`workshop/<name>`), which the unit run covers too. The workshop folder
 * is absent from the public tree, so a missing folder lists nothing rather than throwing.
 */
export function unitSuiteFiles(unitDir) {
  const workshop = join(unitDir, 'workshop');
  const top = readdirSync(unitDir).filter((f) => f.endsWith('.js'));
  const held = existsSync(workshop) ? readdirSync(workshop).filter((f) => f.endsWith('.js')).map((f) => `workshop/${f}`) : [];
  return [...top, ...held].sort();
}
