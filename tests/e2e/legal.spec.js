// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '@playwright/test';
import { SELECTORS } from '../helpers.js';

// LIN-4567 (LIN-4342 piece 6): Privacy and Terms sit in the public frame. The page's name is its one h1 (it was a Plain
// title h2 under a "Harbour" h1), its sections are h2, the band's wordmark and way back lead home, and the footer is the
// one every page shares (it marks no page).

test.describe('Legal Pages', () => {

  test.describe('Privacy Policy', () => {
    test('loads without authentication', async ({ page }) => {
      await page.goto('/privacy');
      await expect(page).toHaveTitle(/Privacy Policy/);
      await expect(page.locator(SELECTORS.nav.heading)).toHaveText('Privacy Policy');
      await expect(page).toHaveTitle('Privacy Policy · Harbour');
    });

    test('contains required sections', async ({ page }) => {
      await page.goto('/privacy');
      await expect(page.locator('h2:has-text("What Harbour stores")')).toBeVisible();
      await expect(page.locator('h2:has-text("Sign-in tokens")')).toBeVisible();
      await expect(page.locator('h2:has-text("Cookies")')).toBeVisible();
      await expect(page.locator('h2:has-text("Who processes it")')).toBeVisible();
      await expect(page.locator('h2:has-text("Who can see it")')).toBeVisible();
      await expect(page.locator('h2:has-text("How long it is kept")')).toBeVisible();
      await expect(page.locator('h2:has-text("Getting your data deleted")')).toBeVisible();
      await expect(page.locator('a[href*="github.com/JKershaw/LinearViewer/issues"]')).toHaveCount(0);
    });

    test('has the shared footer, with Terms a link', async ({ page }) => {
      await page.goto('/privacy');
      await expect(page.locator(SELECTORS.nav.footer)).toBeVisible();
      await expect(page.locator(SELECTORS.nav.footerLink('terms'))).toHaveAttribute('href', '/terms');
    });

    test('does not show authenticated navigation', async ({ page }) => {
      await page.goto('/privacy');
      await expect(page.locator(SELECTORS.nav.rail)).toHaveCount(0);
      await expect(page.locator(SELECTORS.nav.signIn)).toBeVisible();
    });
  });

  test.describe('Terms of Service', () => {
    test('loads without authentication', async ({ page }) => {
      await page.goto('/terms');
      await expect(page).toHaveTitle(/Terms of Service/);
      await expect(page.locator(SELECTORS.nav.heading)).toHaveText('Terms of Service');
      await expect(page).toHaveTitle('Terms of Service · Harbour');
    });

    test('contains required sections', async ({ page }) => {
      await page.goto('/terms');
      await expect(page.locator('h2:has-text("Service Description")')).toBeVisible();
      await expect(page.locator('h2:has-text("No Warranty")')).toBeVisible();
      await expect(page.locator('h2:has-text("Your Responsibilities")')).toBeVisible();
      await expect(page.locator('h2:has-text("Limitation of Liability")')).toBeVisible();
      await expect(page.locator('h2:has-text("Changes to Terms")')).toBeVisible();
      await expect(page.locator('h2:has-text("Contact")')).toBeVisible();
    });

    test('has the shared footer, with Privacy a link', async ({ page }) => {
      await page.goto('/terms');
      await expect(page.locator(SELECTORS.nav.footer)).toBeVisible();
      await expect(page.locator(SELECTORS.nav.footerLink('privacy'))).toHaveAttribute('href', '/privacy');
    });

    test('does not show authenticated navigation', async ({ page }) => {
      await page.goto('/terms');
      await expect(page.locator(SELECTORS.nav.rail)).toHaveCount(0);
      await expect(page.locator(SELECTORS.nav.signIn)).toBeVisible();
    });
  });

  test.describe('Navigation', () => {
    test('can navigate from privacy to terms', async ({ page }) => {
      await page.goto('/privacy');
      await page.locator(SELECTORS.nav.footerLink('terms')).click();
      await expect(page).toHaveTitle(/Terms of Service/);
    });

    test('can navigate from terms to privacy', async ({ page }) => {
      await page.goto('/terms');
      await page.locator(SELECTORS.nav.footerLink('privacy')).click();
      await expect(page).toHaveTitle(/Privacy Policy/);
    });

    test('the band\'s wordmark links back to home', async ({ page }) => {
      await page.goto('/privacy');
      await page.locator(SELECTORS.nav.publicBrand).click();
      // Home is the unauthenticated landing — fronted by the Harbour brand hero
      // whose lowercase `harbour` wordmark is the page <h1> (LIN-726).
      await expect(page.locator('[data-testid="landing-hero"]')).toBeVisible();
      await expect(page.locator('h1.landing-wordmark')).toContainText('harbour');
    });
  });

  test.describe('Footer Links on Other Pages', () => {
    test('landing page footer has privacy and terms links (LIN-4568: the footer every page shares)', async ({ page }) => {
      await page.goto('/');
      await expect(page.locator(SELECTORS.nav.footer)).toBeVisible();
      await expect(page.locator(SELECTORS.nav.footerLink('privacy'))).toHaveAttribute('href', '/privacy');
      await expect(page.locator(SELECTORS.nav.footerLink('terms'))).toHaveAttribute('href', '/terms');
    });
  });

  // LIN-3958: the Plain layout's measures, at the two widths the visual replay uses. node --test cannot
  // compute layout, so these read the rendered page.
  test.describe('Layout', () => {
    const WIDTHS = [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
    ];

    for (const { width, height } of WIDTHS) {
      for (const path of ['/privacy', '/terms']) {
        test(`${path} at ${width}px: the title and heading step up from the prose, and the measure holds`, async ({ page }) => {
          await page.setViewportSize({ width, height });
          await page.goto(path);
          const m = await page.evaluate(() => {
            const px = (el) => parseFloat(getComputedStyle(el).fontSize);
            const title = document.querySelector('main h1');
            const heading = document.querySelector('.plain-page .section .section-header');
            const para = document.querySelector('.plain-page .section p:not([class])');
            return {
              title: px(title),
              heading: px(heading),
              prose: px(para),
              proseWidth: para.getBoundingClientRect().width,
              measure: px(para) * 40,
            };
          });
          expect(m.heading).toBeGreaterThanOrEqual(1.2 * m.prose);
          // LIN-4567: the title is the frame's h1, the size every page's h1 shares. At 1280 it steps above the section
          // heading; at 390 the shared phone step (1.2rem, 19.2px) sits level with the Plain heading (20px), the gap
          // LIN-3958 recorded for the brand h1 and left to the stylesheet rebuild (LIN-4017). It still steps above the prose.
          if (width === 390) expect(m.title).toBeGreaterThanOrEqual(1.2 * m.prose);
          else expect(m.title).toBeGreaterThan(m.heading);
          expect(m.proseWidth).toBeLessThanOrEqual(m.measure + 0.5);
          if (width === 390) expect(m.prose).toBeGreaterThanOrEqual(15);
        });
      }

      test(`/privacy at ${width}px: list text is the prose face, and at phone width it clears the bullet`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.goto('/privacy');
        const m = await page.evaluate(() => {
          const li = document.querySelector('.plain-page .section li');
          const para = document.querySelector('.plain-page .section p:not([class])');
          const main = document.querySelector('.plain-page');
          return {
            liFace: getComputedStyle(li).fontFamily,
            paraFace: getComputedStyle(para).fontFamily,
            liFontSize: parseFloat(getComputedStyle(li).fontSize),
            gutter: li.getBoundingClientRect().left - main.getBoundingClientRect().left,
          };
        });
        expect(m.liFace).toContain('Inter');
        expect(m.liFace).toBe(m.paraFace);
        if (width === 390) expect(m.gutter).toBeGreaterThanOrEqual(1.25 * m.liFontSize);
      });
    }

    test('/styleguide at 390px: no zero-width list is visible', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/styleguide');
      const visibleEmpty = await page.evaluate(() => {
        const hidden = (el) => {
          for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).display === 'none') return true;
          return false;
        };
        return [...document.querySelectorAll('main ul')]
          .filter((ul) => ul.getBoundingClientRect().width === 0 && !hidden(ul)).length;
      });
      expect(visibleEmpty).toBe(0);
    });

    // LIN-3958 (review finding 1): the Plain prose rules reach only unclassed prose, so /styleguide's builder
    // samples keep the face and colour of the live pieces. The sans prose it does take is named here too.
    for (const { width, height } of WIDTHS) {
      test(`/styleguide at ${width}px: builder samples keep their own face and colour, and its prose is sans`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.goto('/styleguide');
        const m = await page.evaluate(() => {
          const probe = document.createElement('span');
          probe.style.color = 'var(--fg)';
          document.body.appendChild(probe);
          const fg = getComputedStyle(probe).color;
          probe.remove();
          const look = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const cs = getComputedStyle(el);
            return { face: cs.fontFamily, color: cs.color };
          };
          return {
            fg,
            fontSample: look('main p.sg-font-sample[style*="font-size"]'),
            emptyState: look('main p.emptyState'),
            navItem: look('main .settings-nav-list li'),
            intro: look('main p.sg-intro'),
            anatomyLabel: look('main .sg-settings-anatomy dt'),
            // The two "Section component" specimens are nested in a section: components, not Plain headings.
            nested: [...document.querySelectorAll('main section.section > section.section > .section-header')].map((el) => {
              const cs = getComputedStyle(el);
              return { ruled: el.classList.contains('section-header--ruled'), weight: cs.fontWeight, size: parseFloat(cs.fontSize) };
            }),
          };
        });
        expect(m.fontSample).not.toBeNull();
        // LIN-4009: the font-size specimen is words in the body face, not a mono machine fact (it inherited mono before).
        expect(m.fontSample.face).toContain('Inter');
        expect(m.fontSample.color).toBe(m.fg);
        // LIN-4009: an empty-state sentence and a nav label are words, so the content face.
        expect(m.emptyState.face).toContain('Inter');
        expect(m.navItem.face).toContain('Inter');
        expect(m.navItem.color).toBe(m.fg);
        expect(m.intro.face).toContain('Inter');
        expect(m.anatomyLabel.face).toContain('Inter');
        // LIN-3958 (review round 2): the Plain heading step reaches only the page's own section headings, so the
        // nested specimens keep the canonical weight, and the ruled one stays 1.1x the boxed one.
        expect(m.nested).toHaveLength(2);
        for (const h of m.nested) expect(h.weight).toBe('500');
        const boxed = m.nested.find((h) => !h.ruled);
        const ruled = m.nested.find((h) => h.ruled);
        expect(ruled.size / boxed.size).toBeCloseTo(1.1, 2);
      });
    }
  });
});
