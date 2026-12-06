// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '@playwright/test';

// The landing's Archive and Library cards over the real shelves (moved from tests/e2e/landing.spec.js by LIN-4762,
// LIN-4608 P2). The cards are drawn only when the docs root holds the archive edition and the papers (lib/render-landing.js);
// the workshop holds both, so it sees all three links, exactly as before. The archive and the papers are private
// material (plan-c5bab815 decision 1): a public tree draws Lighthouse alone, which tests/e2e/landing.spec.js allows.

test.describe('Landing Page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => localStorage.clear());
  });

  test('shows the trimmed page: the steps, then the Archive, Library and Lighthouse links (LIN-4649)', async ({ page }) => {
    await page.goto('/');
    const steps = page.locator('[data-testid="landing-steps"] li');
    await expect(steps).toHaveCount(3);
    for (const [id, href] of [['archive', '/archive/2'], ['library', '/library'], ['lighthouse', 'https://lighthouse.harbour.cat']]) {
      await expect(page.locator(`[data-testid="landing-${id}-link"]`)).toBeVisible();
      await expect(page.locator(`[data-testid="landing-${id}-link"]`)).toHaveAttribute('href', href);
    }
    // Nothing of the old page is left: tests/unit/render-landing.test.js allow-lists every landing-* test id, so a
    // removed section's id there fails; no count-0 check on the old ids here, as one can never fail again.
    const text = await page.locator('body').innerText();
    expect(text).not.toMatch(/\$|OpenRouter|free tier/i);
    // The public landing names no Harbour OS and links no os.harbour.cat (LIN-4487).
    await expect(page.locator('a[href="https://os.harbour.cat"]')).toHaveCount(0);
  });

  // LIN-3345: the Library is discoverable from the homepage; LIN-4649 made it one link, after the Archive.
  test('the three links run Archive, Library, Lighthouse, and the two on this server resolve', async ({ page, request }) => {
    await page.goto('/');
    const ids = await page.locator('main a[data-testid$="-link"]').evaluateAll((els) => els.map((e) => e.dataset.testid));
    expect(ids).toEqual(['landing-archive-link', 'landing-library-link', 'landing-lighthouse-link']);
    for (const id of ['landing-archive-link', 'landing-library-link']) {
      const href = await page.locator(`[data-testid="${id}"]`).getAttribute('href');
      const res = await request.get(href);
      expect(res.status(), href).toBe(200);
    }
  });
});
