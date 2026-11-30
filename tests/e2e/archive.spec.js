import { test, expect } from '@playwright/test';

// Archive pages: numbered standalone HTML documents under docs/archive/,
// served verbatim at /archive/:n with no auth. Archives #1 and #2 are the
// first and second editions of "The Harbour Archive" museum page; #3 is a
// different kind of document — the 2026-08-03 project brief, companion to
// docs/reviews/recent-headwinds-review-2026-08-03.md. The numbering is a
// sequence of standalone documents, not of Harbour Archive editions.
//
// The landing page's archive section links the Harbour Archive specifically
// (hard-coded /archive/2), so adding a non-Archive document does NOT move it —
// that is asserted below so the two cannot drift silently.

test.describe('Archive Pages', () => {

  test('serves archive #1 without authentication', async ({ page }) => {
    const response = await page.goto('/archive/1');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/The Harbour Archive/);
  });

  test('serves archive #2 (the second edition) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/2');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/The Harbour Archive/);
  });

  test('serves archive #3 (the project brief) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/3');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/Project Brief/);
  });

  test('serves archive #5 (the essay) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/5');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/The Cheap Ships/);
  });

  test('serves archive #6 (the project manager\'s briefing) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/6');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/Harbour from the Bridge/);
  });

  test('serves archive #7 (the second essay) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/7');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/Learning While the Tools Change/);
  });

  test('serves archive #8 (the expedition report) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/8');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/Eight Lines, Forty-One Sessions/);
  });

  test('archive #8 loads its self-hosted faces and draws its five figures', async ({ page }) => {
    // Its charts are inline SVG and HTML, with no scripts; a moved face would
    // silently fall back to system fonts.
    await page.goto('/archive/8');
    const result = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        loaded: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family),
        figures: document.querySelectorAll('figure').length,
        scripts: document.querySelectorAll('script').length,
      };
    });
    expect(result.loaded).toContain('Inter');
    expect(result.loaded).toContain('JetBrains Mono');
    expect(result.figures).toBe(5);
    expect(result.scripts).toBe(0);
  });

  test('serves archive #9 (the V1 Passage debrief) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/9');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/Surgery at Sea/);
  });

  test('archive #9 loads its faces, draws its five figures, and every Library link lands', async ({ page }) => {
    // Its citations go to the Library by paper name; a renamed paper would
    // strand a link silently.
    await page.goto('/archive/9');
    const result = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        loaded: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family),
        figures: document.querySelectorAll('figure').length,
        scripts: document.querySelectorAll('script').length,
        internal: [...new Set([...document.querySelectorAll('a[href^="/"]')].map((a) => a.getAttribute('href')))],
      };
    });
    expect(result.loaded).toContain('Inter');
    expect(result.loaded).toContain('JetBrains Mono');
    expect(result.figures).toBe(5);
    expect(result.scripts).toBe(0);
    expect(result.internal.length).toBeGreaterThan(10);
    for (const href of result.internal) {
      const response = await page.request.get(href);
      expect(response.status(), href).toBe(200);
    }
  });

  test('serves archive #10 (the essay on checking) without authentication', async ({ page }) => {
    const response = await page.goto('/archive/10');
    expect(response.status()).toBe(200);
    await expect(page).toHaveTitle(/fantastically busy weaving this magic cloth/);
  });

  test('archive #10 loads its faces and photographs, and its Baby emulator runs to the stop', async ({ page }) => {
    // Its photographs are inlined as data URIs and its emulator is an inline script, so a CSP
    // that dropped `data:` images or the script's hash would break the page silently.
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto('/archive/10');
    const result = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        loaded: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family),
        shape: document.querySelectorAll('.shape-fig svg').length,
      };
    });
    expect(result.loaded).toContain('Inter');
    expect(result.loaded).toContain('JetBrains Mono');
    expect(result.shape).toBe(3);
    // The photographs load lazily, so bring each into view before asking whether it drew.
    const photos = await page.locator('figure.photo img').all();
    expect(photos).toHaveLength(6);
    for (const img of photos) {
      await img.scrollIntoViewIfNeeded();
      await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
    }
    const run = page.locator('.run-btn');
    await run.scrollIntoViewIfNeeded();
    await expect(run).toBeVisible();
    await run.click();
    await expect(page.locator('.run-status')).toContainText('Stopped at line 18', { timeout: 15000 });
    expect(errors).toEqual([]);
  });

  test('archive #7 loads its faces and every in-page link lands', async ({ page }) => {
    // Its superscript citations, back-links and section cross-references are
    // all fragment links; a renumbered entry would strand one silently.
    await page.goto('/archive/7');
    const result = await page.evaluate(async () => {
      await document.fonts.ready;
      return {
        loaded: [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family),
        stranded: [...document.querySelectorAll('a[href^="#"]')]
          .map((a) => a.getAttribute('href'))
          .filter((href) => !document.getElementById(href.slice(1))),
      };
    });
    expect(result.loaded).toContain('Inter');
    expect(result.loaded).toContain('JetBrains Mono');
    expect(result.stranded).toEqual([]);
  });

  test('archive #3 loads its self-hosted faces from public/fonts', async ({ page }) => {
    // It links /fonts/*.woff2 rather than inlining them as base64 (same origin,
    // unlike the published artifact). A moved or renamed face would silently
    // degrade the page to system fallbacks, so assert the faces actually load.
    await page.goto('/archive/3');
    const loaded = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family);
    });
    expect(loaded).toContain('Inter');
    expect(loaded).toContain('JetBrains Mono');
  });

  test('archive #1 is a standalone snapshot — no shared app chrome', async ({ page }) => {
    await page.goto('/archive/1');
    // LIN-4568: no frame chrome (the old .page-footer it once checked for is gone from the app).
    await expect(page.locator('[data-testid="frame-footer"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="frame-rail"], [data-testid="frame-public-band"]')).toHaveCount(0);
  });

  test('404s an archive number that does not exist', async ({ page }) => {
    const response = await page.goto('/archive/999');
    expect(response.status()).toBe(404);
  });

  test('404s a non-numeric archive path', async ({ page }) => {
    const response = await page.goto('/archive/not-a-number');
    expect(response.status()).toBe(404);
  });

  test('landing page links to the latest archive edition', async ({ page }) => {
    await page.goto('/');
    const link = page.locator('[data-testid="landing-archive-link"]');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', '/archive/2');
    await link.click();
    await expect(page).toHaveTitle(/The Harbour Archive/);
  });
});
