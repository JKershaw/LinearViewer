// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { seedShapedWorkspace } from '../fixtures/local-harness.js';
import { placeFor } from '../../lib/places.js';

// LIN-4664 (review finding): the lineage's runs keep a --space-2h gutter from their status accent
// (`.sess-lineage .sess-run`, public/session.css), which costs the boxes inside an opened run 12px at a
// phone's width. The page-walk spec measures the runs closed; this opens every run of a real two-run lineage
// (transcript entries with long unbroken tokens, the lineage's reply box) at 390px and asserts nothing sticks out.

test('an opened check-in lineage run fits a 390px phone: transcript and reply box stay inside the card', async ({ page, workerUrlKey }) => {
  const key = workerUrlKey;
  await page.goto(`/test/set-session?urlKey=${key}`);
  for (const seam of ['clear-ticket-records', 'clear-dispatch-queue', 'clear-dispatch-history', 'clear-agent-status', 'clear-observation-sessions', 'clear-sessions-feed-cache']) {
    await page.goto(`/test/${seam}?urlKey=${key}`);
  }

  const res = await page.request.post(`/workspace/${key}/api/dispatch`, {
    data: { prompt: 'investigate the flake', promptName: 'implementation', kind: 'implementation', issueIdentifier: 'LIN-4664', issueTitle: 'Sweep every page for padding and margin problems', target: 'cli' },
  });
  expect(res.status(), await res.text()).toBe(201);
  const anchor = (await res.json()).item;
  const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${key}`)).json();
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const long = 'https://example.com/' + 'a-very-long-unbroken-path-segment-'.repeat(8);

  const beat = async (id, message) => {
    const r = await page.request.post(`/api/dispatch/feedback/${id}`, { headers: auth, data: { message } });
    expect(r.status(), await r.text()).toBe(200);
  };
  expect((await page.request.post(`/api/dispatch/take/${anchor.id}`, { headers: auth })).status()).toBe(200);
  await beat(anchor.id, '[working] 4 tools/20s · alive');
  await beat(anchor.id, `[working] read ${long}`);

  const reply = await page.request.post(`/workspace/${key}/api/dispatch`, { data: { prompt: 'continue investigating the flake', followUpTo: anchor.id, target: 'cli' } });
  expect(reply.status(), await reply.text()).toBe(201);
  const followUp = (await reply.json()).item;
  expect((await page.request.post(`/api/dispatch/take/${followUp.id}`, { headers: auth })).status()).toBe(200);
  await beat(followUp.id, '[working] 9 tools/45s · alive');
  await beat(followUp.id, `[working] wrote ${long} and a long line of prose that has to wrap inside the box at a phone's width, not past it`);

  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`/workspace/${key}/observation/run/${encodeURIComponent(anchor.id)}`);
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

  const lineage = page.locator('[data-testid="session-lineage"]');
  await expect(lineage).toHaveCount(1);
  const runs = lineage.locator('[data-testid="session-run"]');
  expect(await runs.count()).toBeGreaterThanOrEqual(2);
  for (const head of await runs.locator('[data-testid="session-run-toggle"]').all()) await head.click();
  await expect(lineage.locator('.sess-run--expanded')).toHaveCount(await runs.count());
  // The opened runs hold what the finding named: a transcript with entries, and the lineage's one reply box.
  await expect(lineage.locator('.sess-run-tx li').first()).toBeVisible();
  await expect(lineage.locator('.sess-inline-reply')).toBeVisible();

  const sticksOut = () => page.evaluate(() => {
    const out = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) out.push(`page ${root.scrollWidth} > ${root.clientWidth}`);
    for (const run of document.querySelectorAll('.sess-lineage')) {
      const edge = run.getBoundingClientRect().right;
      for (const el of run.querySelectorAll('*')) {
        if (el.closest('pre') || getComputedStyle(el).overflowX === 'auto' || getComputedStyle(el).overflowX === 'scroll') continue;
        const box = el.getBoundingClientRect();
        if (box.width && box.right > edge + 1) out.push(`${el.tagName.toLowerCase()}.${el.className} right ${Math.round(box.right)} > card ${Math.round(edge)}`);
        if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth) out.push(`${el.tagName.toLowerCase()}.${el.className} scrollWidth ${el.scrollWidth} > ${el.clientWidth}`);
      }
    }
    return out;
  });
  expect(await sticksOut(), 'nothing in an opened lineage run sticks out at 390px').toEqual([]);

  // The dark theme is pure colour overrides, so the gutter and fit are the same (LIN-4664 dark spot-check).
  const gutter = () => page.evaluate(() => getComputedStyle(document.querySelector('.sess-lineage .sess-run')).paddingLeft);
  const light = await gutter();
  await page.evaluate(() => document.documentElement.classList.add('theme-dark'));
  expect(await gutter()).toBe(light);
  expect(await sticksOut(), 'nothing sticks out in the dark theme either').toEqual([]);
});

// The other half of the dark spot-check: the workspace /kpis page's lists keep their bullet gutter in both themes.
test('the /kpis lists keep their bullet gutter at 390px in the light and the dark theme', async ({ page, localWorkerUrlKey }) => {
  const { urlKey } = await seedShapedWorkspace(page, { urlKey: localWorkerUrlKey, tasks: 60, projects: 30, questions: 0, runnerKey: true });
  for (const seam of ['clear-dispatch-queue', 'clear-dispatch-history']) await page.request.get(`/test/${seam}?urlKey=${urlKey}`);
  // The kinds list draws only once the workspace has dispatched something.
  for (const [kind, issue] of [['autopilot', 'SHAPE-21'], ['implementation', 'SHAPE-22'], ['review', 'SHAPE-23']]) {
    const r = await page.request.post(`/workspace/${urlKey}/api/dispatch`, { data: { prompt: 'p', promptName: kind, kind, issueIdentifier: issue, issueTitle: kind, target: 'cli' } });
    expect(r.status(), await r.text()).toBe(201);
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`/workspace/${urlKey}${placeFor('kpis').path}`);
  const gutters = () => page.evaluate(() => [...document.querySelectorAll('main ul, main ol, ul, ol')]
    .filter(l => getComputedStyle(l).listStyleType !== 'none')
    .map(l => parseFloat(getComputedStyle(l).paddingLeft)));
  const light = await gutters();
  expect(light.length, 'the page draws at least one bulleted list').toBeGreaterThan(0);
  for (const g of light) expect(g).toBeGreaterThanOrEqual(16);
  await page.evaluate(() => document.documentElement.classList.add('theme-dark'));
  expect(await gutters()).toEqual(light);
});
