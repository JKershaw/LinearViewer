// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * E2E tests for the public Harbour Library (LIN-3344, Part A of LIN-3342).
 *
 * The Library requires no authentication. Search must work with JavaScript
 * off, so those paths run under `javaScriptEnabled: false`; the CSP check runs
 * with JS on, because `securitypolicyviolation` needs a listener.
 *
 * In the workshop tree since LIN-4762 (LIN-4608 P2): it walks the real shelves, papers and essays, which the public
 * tree does not ship (plan-c5bab815 decision 1). The Library's logic is unit-tested on a fixture docs root
 * (tests/unit/library.test.js).
 */
import { test, expect } from '@playwright/test';
import { expectNoClippedOverflow, SELECTORS } from '../../helpers.js';

test.describe('Library — server-rendered, no JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('index renders Start here, the shelves and Archive editions', async ({ page }) => {
    await page.goto('/library');
    await expect(page.getByRole('heading', { level: 2, name: 'Start here', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Essays', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Papers', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Other documents', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Archive editions', exact: true })).toBeVisible();
    await expect(page.locator('[data-testid="library-item-link"]').first()).toBeVisible();
  });

  test('a search submitted with JavaScript off lands on a result', async ({ page }) => {
    await page.goto('/library');
    await page.fill('[data-testid="library-search-input"]', 'review loops');
    await page.press('[data-testid="library-search-input"]', 'Enter');
    await expect(page).toHaveURL(/\/library\?q=/);
    const result = page.locator('[data-testid="library-result-link"]', { hasText: 'plan-review' }).first();
    await expect(result).toBeVisible();
  });

  test('a result links to a readable document page', async ({ page }) => {
    await page.goto('/library?q=review+loops');
    await page.locator('[data-testid="library-result-link"]').first().click();
    // LIN-4567: the document's name is the public frame's one h1, and the tab title starts with it.
    const name = await page.locator(SELECTORS.nav.heading).textContent();
    expect(name.trim().length).toBeGreaterThan(0);
    await expect(page).toHaveTitle(`${name.trim()} · Harbour`);
    await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /.+/);
  });

  test('a document serves a working .md link', async ({ page, request }) => {
    await page.goto('/library/review-loops');
    const md = page.locator('[data-testid="library-markdown-link"]');
    await expect(md).toHaveAttribute('href', '/library/review-loops.md');
    const res = await request.get('/library/review-loops.md');
    expect(res.status()).toBe(200);
    expect(await res.text()).toMatch(/plan-review/i);
  });

  test('a document page has a link back to the Library', async ({ page }) => {
    await page.goto('/library/review-loops');
    await expect(page.locator(SELECTORS.nav.back)).toHaveText('\u2190 Library');
    await page.locator(SELECTORS.nav.back).click();
    await expect(page).toHaveURL(/\/library$/);
    await expect(page.locator('h2', { hasText: 'Papers' })).toBeVisible();
  });
});

test.describe('Library — CSP', () => {
  test('no securitypolicyviolation fires on index, a document, or results', async ({ page }) => {
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
      });
    });

    // `addInitScript` resets the array on every navigation, so assert after EACH
    // goto. Reading only at the end would check just the last page and miss a
    // violation on the index or the document (LIN-3344 review F3).
    await page.goto('/library');
    expect(await page.evaluate(() => window.__cspViolations), 'index').toEqual([]);

    await page.goto('/library/review-loops');
    expect(await page.evaluate(() => window.__cspViolations), 'document').toEqual([]);

    await page.goto('/library?q=review+loops');
    expect(await page.evaluate(() => window.__cspViolations), 'results').toEqual([]);
  });

  // The Baby (lib/library-baby.js) is the one Library script besides the theme pre-paint, pinned by hash in
  // LIBRARY_CSP. If the hash drifted from the script the browser would block it and the button would never appear.
  test('the essay\'s Baby runs to its stop, its figures draw, and nothing is blocked', async ({ page }) => {
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
      });
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto('/library/fantastically-busy');
    const figures = await page.locator('figure.library-figure img').all();
    expect(figures.length).toBeGreaterThanOrEqual(10);
    for (const img of figures) {
      await img.scrollIntoViewIfNeeded();
      await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
    }
    await expect(page.locator('figure.library-pull').first()).toBeVisible();
    const run = page.locator('.library-baby__run');
    await run.scrollIntoViewIfNeeded();
    await expect(run).toBeVisible();
    await run.click();
    await expect(page.locator('.library-baby__status')).toContainText('Stopped at line 18, after 2,854 instructions', { timeout: 15000 });
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

// LIN-3345 (Part B of LIN-3342): crawler files. Run against the real server so
// the Archive locs (served by server.js, not the Library router) are exercised
// too — every sitemap URL must resolve 200 and carry no `noindex`.
test.describe('Library — crawler files', () => {
  test('every sitemap <loc> resolves 200 without noindex and without a query', async ({ request }) => {
    const res = await request.get('/sitemap.xml');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('application/xml');
    const xml = await res.text();
    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs.length).toBeGreaterThan(0);
    expect(locs.some((loc) => new URL(loc).pathname === '/library')).toBe(true);
    for (const loc of locs) {
      expect(loc).not.toContain('?');
      const page = await request.get(loc);
      expect(page.status(), loc).toBe(200);
      expect(page.headers()['x-robots-tag'], loc).not.toBe('noindex');
    }
  });

  test('robots.txt allows crawling and points at the sitemap', async ({ request }) => {
    const res = await request.get('/robots.txt');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toContain('text/plain');
    const body = await res.text();
    expect(body).toMatch(/^Allow: \/$/m);
    expect(body).toContain('/sitemap.xml');
    expect(body).not.toMatch(/Disallow:/);
  });
});

// LIN-3351: figures are <img> SVGs with their own prefers-color-scheme rule. An
// <img> SVG follows the embedder's color-scheme in Chromium/Firefox; WebKit does
// not (accepted status quo — it keeps the light figure), so this is Chromium-only.
test.describe('Library figures — dark mode', () => {
  const canvasLuminance = async (page) => {
    const img = page.locator('.library-doc__body img').first();
    await expect(img).toBeVisible();
    await img.scrollIntoViewIfNeeded();
    const png = await img.screenshot();
    return page.evaluate(async (b64) => {
      const i = new Image();
      i.src = `data:image/png;base64,${b64}`;
      await i.decode();
      const c = document.createElement('canvas');
      c.width = i.width; c.height = i.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(i, 0, 0);
      const [r, g, b] = ctx.getImageData(2, 2, 1, 1).data;
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }, png.toString('base64'));
  };

  test.describe('OS dark scheme', () => {
    test.use({ colorScheme: 'dark' });
    test('a figure canvas is dark, not a white block', async ({ page, browserName }) => {
      test.skip(browserName === 'webkit', 'WebKit does not apply the embedder color-scheme to <img> SVGs');
      await page.goto('/library/cost-mix');
      expect(await canvasLuminance(page)).toBeLessThan(0.2);
    });
  });

  test.describe('theme=dark cookie with a light OS', () => {
    test.use({ colorScheme: 'light' });
    test('the html.theme-dark path also darkens the figure', async ({ page, context, browserName }) => {
      test.skip(browserName === 'webkit', 'WebKit does not apply the embedder color-scheme to <img> SVGs');
      await context.addCookies([{ name: 'theme', value: 'dark', url: 'http://localhost:3001' }]);
      await page.goto('/library/cost-mix');
      await expect(page.locator('html')).toHaveClass(/theme-dark/);
      expect(await canvasLuminance(page)).toBeLessThan(0.2);
    });
  });

  test.describe('light scheme', () => {
    test.use({ colorScheme: 'light' });
    test('a figure canvas stays white', async ({ page }) => {
      await page.goto('/library/cost-mix');
      expect(await canvasLuminance(page)).toBeGreaterThan(0.9);
    });
  });

  // LIN-3980 finding: a stored light preference on a dark system must give light
  // figures too. Library pages are is-landing, and library.css once re-darkened the
  // figures on body.is-landing under the OS scheme, beside a light page.
  test.describe('stored light preference with a dark OS', () => {
    test.use({ colorScheme: 'dark' });
    test('the page and its figures stay light', async ({ page, context, browserName }) => {
      test.skip(browserName === 'webkit', 'WebKit does not apply the embedder color-scheme to <img> SVGs');
      await context.addCookies([{ name: 'theme', value: 'light', url: 'http://localhost:3001' }]);
      await page.goto('/library/cost-mix');
      await expect(page.locator('html')).not.toHaveClass(/theme-dark/);
      expect(await canvasLuminance(page)).toBeGreaterThan(0.9);
    });
  });
});

// LIN-3761 — wide tables were clipped and unreachable under `overflow-x: clip`
// (LIN-1068). Sweep every catalog document at phone widths; never `scrollWidth`
// on the root as the witness (LIN-3715).
for (const width of [390, 320]) {
  test.describe(`Library — no clipped overflow at ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test('every catalog document keeps wide content reachable', async ({ page, request }) => {
      test.setTimeout(300_000);
      const xml = await (await request.get('/sitemap.xml')).text();
      const paths = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
        .map((m) => new URL(m[1]).pathname)
        .filter((p) => p.startsWith('/library/'));
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) {
        await page.goto(path);
        const hasTable = (await page.locator('.library-doc__body table').count()) > 0;
        if (hasTable) {
          const unwrapped = await page.locator('.library-doc__body table:not(.library-doc__table-wrap table)').count();
          expect(unwrapped, `${path}: table outside a wrapper`).toBe(0);
        }
        await expectNoClippedOverflow(page, hasTable ? { wrapSel: '.library-doc__table-wrap', wraps: true } : {});
        // Behavioural reachability: a wrapper that overflows its box scrolls.
        const stuck = await page.evaluate(() => [...document.querySelectorAll('.library-doc__table-wrap')]
          .filter((w) => w.scrollWidth > w.clientWidth)
          .filter((w) => { w.scrollLeft = 9999; return w.scrollLeft <= 0; }).length);
        expect(stuck, `${path}: overflowing table cannot be scrolled`).toBe(0);
      }
    });
  });
}
