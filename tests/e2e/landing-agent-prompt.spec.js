// SPDX-License-Identifier: AGPL-3.0-or-later
import http from 'node:http';
import { test, expect } from '../fixtures/test-base.js';

// LIN-4085: the agent prompt under the hero sign-in buttons on `/` (after the short steps since
// LIN-4649). Browser witnesses for what the unit tests cannot see: the copy button puts the
// prompt on the clipboard (landing-copy.js still works without app.js), the block sits under the Linear CTA, the page does not scroll sideways at 320px, and without
// JS there is a selectable prompt and no dead button.

const BLOCK = '[data-testid="landing-agent-prompt"]';
const TEXT = '[data-testid="landing-agent-prompt-text"]';
const COPY = '[data-testid="landing-agent-prompt-copy"]';

test.describe('Landing agent prompt (LIN-4085)', () => {
  test('sits under the hero sign-in buttons, right after the short steps (LIN-4649)', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const linear = await page.locator('[data-testid="landing-cta-linear"]').boundingBox();
    const block = await page.locator(BLOCK).boundingBox();
    expect(linear).not.toBeNull();
    expect(block).not.toBeNull();
    expect(block.y).toBeGreaterThan(linear.y + linear.height);
    // Only the three steps sit between the two: the block is the page's second section.
    const before = await page.evaluate(() => {
      const block = document.querySelector('[data-testid="landing-agent-prompt"]');
      const prev = block.previousElementSibling;
      return [prev?.dataset.testid ?? null, prev?.previousElementSibling?.tagName ?? null];
    });
    expect(before).toEqual(['landing-steps', null]);
  });

  test('the copy button puts the origin-filled prompt on the clipboard', async ({ page, context, baseURL }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    const copy = page.locator(COPY);
    await expect(copy).toHaveText('Copy prompt');
    await copy.click();
    await expect(copy).toHaveText('Copied');
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    const shown = await page.locator(TEXT).textContent();
    expect(clipboard.trim()).toBe(shown.trim());
    expect(clipboard).toContain(`${baseURL}/getting-started.md`);
  });

  test('at 320px the block fits the width, with no sideways page scroll, in light and dark', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 900 });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      const block = page.locator(BLOCK);
      await block.scrollIntoViewIfNeeded();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${scheme}: page scrolls sideways`).toBeLessThanOrEqual(0);
      const box = await block.boundingBox();
      expect(box.width).toBeLessThanOrEqual(320);
      const file = testInfo.outputPath(`agent-prompt-320-${scheme}.png`);
      await block.screenshot({ path: file });
      await testInfo.attach(`agent-prompt-320-${scheme}.png`, { path: file, contentType: 'image/png' });
    }
  });

  test('at desktop width the block is visible in both themes', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await expect(page.locator(BLOCK)).toBeVisible();
      const file = testInfo.outputPath(`agent-prompt-desktop-${scheme}.png`);
      await page.locator(BLOCK).screenshot({ path: file });
      await testInfo.attach(`agent-prompt-desktop-${scheme}.png`, { path: file, contentType: 'image/png' });
    }
  });

  test('without JS the prompt is selectable text and no copy button exists', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
    const page = await context.newPage();
    try {
      await page.goto('/');
      await expect(page.locator(TEXT)).toBeVisible();
      await expect(page.locator(COPY)).toHaveCount(0);
      expect(await page.locator(TEXT).textContent()).toContain('/getting-started.md');
    } finally {
      await context.close();
    }
  });

  // Finding 1 of the LIN-4085 review: the landing prompt is an instruction surface, so the
  // origin it carries must be the validated one (publicOrigin with safeHost), never raw
  // Host-derived text. The guide routes have a unit test for this; `/` is wired in server.js
  // and only a request to the running server can catch a regression there.
  test('a hostile Host header never reaches the prompt: the canonical origin is used', async ({ baseURL }) => {
    const { port } = new URL(baseURL);
    const body = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/', method: 'GET', headers: { Host: 'evil.example/<script>alert(1)</script>' } },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => (res.statusCode === 200 ? resolve(data) : reject(new Error(`status ${res.statusCode}`))));
        },
      );
      req.on('error', reject);
      req.end();
    });
    const start = body.indexOf('data-testid="landing-agent-prompt-text"');
    expect(start, 'the prompt block is on the page').toBeGreaterThan(-1);
    const block = body.slice(start, body.indexOf('</pre>', start));
    expect(block).toContain('harbour.cat/getting-started.md');
    expect(block).not.toContain('evil.example');
  });
});
