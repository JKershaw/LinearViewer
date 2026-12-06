// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../../fixtures/test-base.js';
import { seedShapedWorkspace } from '../../fixtures/local-harness.js';
import { SELECTORS } from '../../helpers.js';
import { checkPublicPage } from '../../fixtures/public-frame.js';

/**
 * LIN-4567: a Library document keeps the public frame rules (moved from the public walk in tests/e2e/frame-rules.spec.js
 * by LIN-4762, LIN-4608 P2). A document's name is its own heading (`name: null`) and its way back is the Library. The
 * papers are private material the public tree does not ship (plan-c5bab815 decision 1), so the walk of a real
 * document is here; the Library index is walked in both trees. Each page is checked with the same `checkPublicPage`
 * the public walk uses, and the document's h1 must share the index's left edge and size.
 */
const WIDTHS = [1280, 390];
const PATHS = [
  { path: '/library', name: 'Library' },
  { path: '/library/review-loops', name: null, back: '/library' },
];

for (const signedIn of [false, true]) {
  test.describe(`a Library document keeps the public frame rules, signed ${signedIn ? 'in' : 'out'}`, () => {
    let home = null;
    let signedInFooter;

    test.beforeEach(async ({ page, localWorkerUrlKey }) => {
      const { urlKey } = await seedShapedWorkspace(page, { urlKey: localWorkerUrlKey, tasks: 30, projects: 3, questions: 0 });
      await page.goto(`/workspace/${urlKey}/settings`);
      signedInFooter = (await page.locator(SELECTORS.nav.footer).textContent()).replace(/\s+/g, ' ').trim();
      if (signedIn) home = `/workspace/${urlKey}/`;
      else await page.context().clearCookies();
    });

    for (const width of WIDTHS) {
      test(`at ${width}px: a real Library document keeps the rules`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const edges = new Set();
        const sizes = new Set();
        for (const entry of PATHS) {
          const f = await checkPublicPage(page, entry, { signedIn, home, signedInFooter });
          edges.add(f.h1Left);
          sizes.add(f.h1Size);
        }
        expect(edges.size, `one left edge: ${[...edges]}`).toBe(1);
        expect(sizes.size, `one heading size: ${[...sizes]}`).toBe(1);
      });
    }
  });
}
