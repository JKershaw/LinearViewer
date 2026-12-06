// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';

// "The Ship's Biscuit" — experimental, flag-gated LLM-set newspaper (LIN-818, V1:
// front page + index only). Seeds via /test/set-session (the test-token workspace),
// so the generate endpoint serves a deterministic MOCK edition (buildMockEdition,
// grounded in the real deterministic model) without an OpenRouter key. A quiet
// window (nothing landed, nothing ran) produces an honest slow-news-day edition; seeding
// one agent-status entry gives the model feedstock so real inert headlines render. The
// test-token workspace's mock issues carry completions 2 to 28 days old, which count as
// landed work (LIN-4500), so only the "day" window is quiet.

let URL_KEY;
let PAGE_URL;
let SETTINGS_URL;
let GENERATE_API;

const featuresParam = (obj) => `features=${encodeURIComponent(JSON.stringify(obj))}`;

test.beforeEach(({ workerUrlKey }) => {
  URL_KEY = workerUrlKey;
  PAGE_URL = `/workspace/${URL_KEY}/ship-biscuit`;
  SETTINGS_URL = `/workspace/${URL_KEY}/settings/features`;
  GENERATE_API = `/workspace/${URL_KEY}/api/ship-biscuit/generate`;
});

test.describe("The Ship's Biscuit (experimental)", () => {
  test.describe('Feature flag gating', () => {
    test('redirects to settings when the flag is off', async ({ page }) => {
      await page.goto(`/test/set-session?urlKey=${URL_KEY}`);
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
      expect(page.url()).toContain('/settings');
    });

    test('loads when the flag is on', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ shipBiscuit: true })}&urlKey=${URL_KEY}`);
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('.page-header h1')).toHaveText("Ship's biscuit"); // LIN-4564: the frame's h1 is the registry's name; the masthead leads the line under it
    });

    test('toggle lives in the Experimental section and defaults off', async ({ page }) => {
      await page.goto(`/test/set-session?urlKey=${URL_KEY}`);
      await page.goto(SETTINGS_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.settings.groupTitles, { hasText: 'Views' })).toBeVisible();
      const toggle = page.locator('[data-feature="shipBiscuit"]');
      await expect(toggle).toBeVisible();
      await expect(page.locator(SELECTORS.settings.switch('shipBiscuit'))).toContainText('off');
    });

    test('settings link to the page appears only when the flag is on', async ({ page }) => {
      await page.goto(`/test/set-session?urlKey=${URL_KEY}`);
      await page.goto(SETTINGS_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.nav.place('ship-biscuit'))).toHaveCount(0);

      await page.goto(`/test/set-session?${featuresParam({ shipBiscuit: true })}&urlKey=${URL_KEY}`);
      await page.goto(SETTINGS_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.nav.place('ship-biscuit'))).toBeVisible();
    });
  });

  test.describe('Page structure', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ shipBiscuit: true })}&urlKey=${URL_KEY}`);
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
    });

    test('has a run-the-presses button, a window selector and an empty state', async ({ page }) => {
      await expect(page.locator('#ship-biscuit-generate')).toBeVisible();
      await expect(page.locator('#ship-biscuit-window')).toBeVisible();
      await expect(page.locator('#ship-biscuit-empty')).toBeVisible();
    });

    test('includes the ship-biscuit stylesheet and script', async ({ page }) => {
      await expect(page.locator('link[href="/ship-biscuit.css"]')).toHaveCount(1);
      await expect(page.locator('script[src="/ship-biscuit.js"]')).toHaveCount(1);
    });
  });

  test.describe('Generation', () => {
    test.beforeEach(async ({ page }) => {
      // Start from a clean slate so quiet-window behaviour is deterministic.
      //
      // `isQuiet` needs no sources and no unread source (lib/ship-biscuit.js). The sources
      // are landed work (close-out merges joined to tracker completions, LIN-4500) and the
      // background: observation sessions, status and roadmap reports. Merges are recorded only
      // on the local worker key, never this one. Clearing agent-status alone left
      // the observation read-model behind, so any earlier spec in the same shard
      // that materialised a session (any agent-status write fires the
      // materializer) made this window silently non-quiet — a real ordering
      // dependency this suite carried, exposed when LIN-1588's new tests shifted
      // Playwright's shard balance and put session-page.spec.js in front of it.
      await page.goto(`/test/clear-agent-status?urlKey=${URL_KEY}`);
      await page.goto(`/test/clear-observation-sessions?urlKey=${URL_KEY}`);
      await page.goto(`/test/clear-sessions-feed-cache?urlKey=${URL_KEY}`);
      await page.goto(`/test/clear-ship-biscuit?urlKey=${URL_KEY}`);
      await page.goto(`/test/set-session?${featuresParam({ shipBiscuit: true })}&urlKey=${URL_KEY}`);
    });

    test('a quiet window yields an honest slow-news-day edition, never fabricated headlines', async ({ page }) => {
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
      // The test-token workspace carries tracker completions from the last month (LIN-4500 counts
      // them as landed work), dated 2+ days ago. The "day" window is the one with nothing landed in it.
      await page.locator('#ship-biscuit-window').selectOption('day');
      await page.locator('#ship-biscuit-generate').click();

      // The front page renders with a lede, and the index is an honest quiet note —
      // no headline links at all.
      await expect(page.locator('[data-testid="ship-biscuit-lede"]')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('[data-testid="ship-biscuit-quiet"]')).toBeVisible();
      await expect(page.locator('[data-testid="ship-biscuit-headline"]')).toHaveCount(0);
    });

    test('seeded activity produces a front page with clickable-but-inert headlines', async ({ page }) => {
      // Seed one agent-status entry so the deterministic model has feedstock.
      await page.request.post(`/test/seed-agent-status`, {
        data: { urlKey: URL_KEY, taskIdentifier: 'TEST-1', summary: 'Implemented the widget and verified it end to end.' }
      });

      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
      await page.locator('#ship-biscuit-generate').click();

      // A real front page (LIN-1198): a lead headline + lede plus at least one index headline.
      await expect(page.locator('[data-testid="ship-biscuit-lede"]')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('[data-testid="ship-biscuit-lead-headline"]')).toBeVisible();
      const headline = page.locator('[data-testid="ship-biscuit-headline"]').first();
      await expect(headline).toBeVisible();

      // The lead headline is inert plain text (an h2), not a clickable link.
      await expect(page.locator('h2[data-testid="ship-biscuit-lead-headline"]')).toHaveCount(1);

      // The index headline is inert in V1: clicking it does NOT navigate; it surfaces a note.
      await headline.click();
      expect(page.url()).toContain('/ship-biscuit');
      await expect(page.locator('.ship-biscuit-inert-note').first()).toBeVisible();
    });

    test('a generated edition persists and re-renders on reload with the lead story (durable store)', async ({ page }) => {
      await page.request.post(`/test/seed-agent-status`, {
        data: { urlKey: URL_KEY, taskIdentifier: 'TEST-2', summary: 'Fixed the flaky test and re-ran CI green.' }
      });
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
      await page.locator('#ship-biscuit-generate').click();
      await expect(page.locator('[data-testid="ship-biscuit-lead-headline"]')).toBeVisible({ timeout: 5000 });
      const clientHeadline = await page.locator('[data-testid="ship-biscuit-lead-headline"]').textContent();

      // Reload: the server renders the latest saved edition from the durable store —
      // server first-paint ↔ client post-generate parity (the lead story survives).
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expect(page.locator('[data-testid="ship-biscuit-lead-headline"]')).toBeVisible();
      await expect(page.locator('[data-testid="ship-biscuit-lead-headline"]')).toHaveText(clientHeadline);
      await expect(page.locator('[data-testid="ship-biscuit-headline"]').first()).toBeVisible();
    });
  });

  test.describe('Generate endpoint', () => {
    test('returns 403 when the feature flag is off', async ({ page }) => {
      await page.goto(`/test/set-session?urlKey=${URL_KEY}`);
      const res = await page.request.post(GENERATE_API, { data: {} });
      expect(res.status()).toBe(403);
    });

    test('returns a durable edition record when the flag is on', async ({ page }) => {
      await page.goto(`/test/clear-agent-status?urlKey=${URL_KEY}`);
      await page.goto(`/test/set-session?${featuresParam({ shipBiscuit: true })}&urlKey=${URL_KEY}`);
      const res = await page.request.post(GENERATE_API, { data: { window: 'week' } });
      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(body.edition).toBeTruthy();
      expect(body.edition.id).toBeTruthy();
      expect(body.edition.window).toBe('week');
      expect(typeof body.edition.frontPage.lede).toBe('string');
      // Lead-story shape is present in the durable record (LIN-1198).
      expect(typeof body.edition.frontPage.headline).toBe('string');
      expect(typeof body.edition.frontPage.standfirst).toBe('string');
      expect(Array.isArray(body.edition.index)).toBe(true);
    });

    test('clamps an oversized window to the month max', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ shipBiscuit: true })}&urlKey=${URL_KEY}`);
      const res = await page.request.post(GENERATE_API, { data: { window: 'quarter' } });
      expect(res.status()).toBe(200);
      const body = await res.json();
      expect(body.edition.window).toBe('month');
    });
  });
});
