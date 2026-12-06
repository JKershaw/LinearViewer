// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The public frame's rules, read and checked per page (LIN-4567). Shared by tests/e2e/frame-rules.spec.js, which walks
 * every public page, and tests/e2e/workshop/library-frame-rules.spec.js, which walks a real Library document (LIN-4762:
 * the papers are workshop-only, so the public walk names no document). One copy, so the two walks cannot drift.
 */
import { expect } from '@playwright/test';

/** The data-place (or test id) of the focused element, and whether its outline shows. */
export async function focused(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const style = el ? getComputedStyle(el) : null;
    return {
      id: el?.id || null,
      testid: el?.getAttribute('data-testid') || null,
      place: el?.dataset?.place || null,
      outline: style ? style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0 : false,
    };
  });
}

/** Reads the public frame's rules off the page in one pass. */
export async function readPublicFrame(page) {
  return page.evaluate(() => {
    const h1s = [...document.querySelectorAll('h1')];
    const rect = h1s[0]?.getBoundingClientRect();
    const band = document.querySelector('[data-testid="frame-public-band"]');
    return {
      h1Count: h1s.length,
      h1Text: h1s[0]?.textContent.trim() || null,
      h1Left: rect ? Math.round(rect.left) : null,
      h1Size: h1s[0] ? getComputedStyle(h1s[0]).fontSize : null,
      title: document.title,
      rail: !!document.querySelector('[data-testid="frame-rail"]'),
      band: !!band,
      bandHeight: band ? Math.round(band.getBoundingClientRect().height) : null,
      brandHref: band?.querySelector('[data-testid="rail-brand"]')?.getAttribute('href') ?? null,
      backHref: band?.querySelector('[data-testid="frame-back"]')?.getAttribute('href') ?? null,
      signIn: !!band?.querySelector('[data-testid="frame-sign-in"]'),
      previewSignIn: !!band?.querySelector('[data-testid="nav-login-linear"]'),
      openWorkspace: band?.querySelector('[data-testid="frame-open-workspace"]')?.getAttribute('href') ?? null,
      footer: document.querySelector('[data-testid="frame-footer"]')?.textContent.replace(/\s+/g, ' ').trim(),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
}

/**
 * Loads one public page and checks the frame's per-page rules: it renders, one h1 naming the page and the tab, the
 * signed-in pages' footer, no sideways scroll, an unstretched band, the band's links for this viewer, and the skip link
 * as the first Tab stop. Returns what was read, for the caller's cross-page checks (one left edge, one heading size,
 * one band height per group).
 *
 * @param {import('@playwright/test').Page} page
 * @param {{path: string, name?: string|null, back?: string, status?: number, previewSignIn?: boolean}} entry
 * @param {{signedIn: boolean, home: string|null, signedInFooter: string}} viewer
 */
export async function checkPublicPage(page, entry, { signedIn, home, signedInFooter }) {
  const response = await page.goto(entry.path);
  expect(response.status(), `${entry.path}: the page renders`).toBe(entry.status || 200);
  await page.waitForLoadState('networkidle');
  const f = await readPublicFrame(page);

  expect(f.band && !f.rail, `${entry.path}: the public band, no rail`).toBe(true);
  expect(f.h1Count, `${entry.path}: one h1`).toBe(1);
  if (entry.name) expect(f.h1Text, `${entry.path}: the h1 is the page's name, not "Harbour"`).toBe(entry.name);
  expect(f.h1Text).not.toBe('Harbour');
  // The tab starts `<Page> · Harbour` (Swipe's preview adds the card on show after it, LIN-4564).
  expect(f.title.startsWith(`${f.h1Text} · Harbour`), `${entry.path}: the tab "${f.title}" names the page`).toBe(true);
  expect(f.footer, `${entry.path}: the footer is the signed-in pages' footer`).toBe(signedInFooter);
  expect(f.scrollWidth, `${entry.path}: no sideways scroll`).toBeLessThanOrEqual(f.innerWidth);
  expect(f.bandHeight, `${entry.path}: the band is not stretched by the page's spare height`).toBeLessThan(200);

  if (signedIn) {
    expect(f.brandHref, `${entry.path}: signed in, the wordmark leads to the viewer's Home`).toBe(home);
    expect(f.openWorkspace, `${entry.path}: signed in, "Open your workspace"`).toBe(home);
    expect(f.signIn).toBe(false);
    expect(f.backHref, `${entry.path}: signed in, the way back`).toBe(entry.back || home);
  } else {
    expect(f.brandHref, `${entry.path}: signed out, the wordmark leads to /`).toBe('/');
    expect(f.backHref, `${entry.path}: signed out, the way back`).toBe(entry.back || '/');
    expect(entry.previewSignIn ? f.previewSignIn : f.signIn, `${entry.path}: signed out, a way to sign in`).toBe(true);
    expect(f.openWorkspace).toBe(null);
  }

  // The first Tab stop is the skip link, and it lands in <main>.
  await page.keyboard.press('Tab');
  expect((await focused(page)).testid, `${entry.path}: the first Tab stop is the skip link`).toBe('frame-skip');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await focused(page)).id).toBe('main');
  return f;
}
