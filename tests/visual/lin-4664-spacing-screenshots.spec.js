// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4664: the spacing fixes, one element shot per fix at 390px and 1280px, for the PR's before/after pairs.
 * Writes tests/screenshots/lin-4664/<fix>-<width>-<LIN4664_SHOT>.png (LIN4664_SHOT defaults to "after"); run it on
 * main with LIN4664_SHOT=before and LIN4664_SHOT_DIR pointing here for the "before" half. Asserts nothing: the
 * measures are tests/e2e/lin-4664-spacing-390.spec.js.
 *
 *   npx playwright test --config=playwright.visual.config.js tests/visual/lin-4664-spacing-screenshots.spec.js
 */
import { readFileSync, mkdirSync } from 'node:fs';
import { test } from '../fixtures/test-base.js';
import { seedShapedWorkspace } from '../fixtures/local-harness.js';
import { placeFor } from '../../lib/places.js';
import { EXPERIMENTAL_VIEWS } from '../../lib/feature-defaults.js';
import { renderStepFace } from '../../lib/render-run-steps.js';

const SHOT = process.env.LIN4664_SHOT || 'after';
const OUT = process.env.LIN4664_SHOT_DIR || 'tests/screenshots/lin-4664';
const COLLECTIVE = EXPERIMENTAL_VIEWS.find(v => v.path === 'collective');

function lineageFaces() {
  const now = new Date('2026-12-03T21:40:00Z');
  const loop = (id, i, kind, parked) => ({
    loopId: id, iteration: i, issueIdentifier: 'LIN-4647', issueTitle: parked ? 'Jira limits never break a page or hide tasks quietly' : null,
    kind, status: 'claimed', dispatchedAt: '2026-12-03T19:29:00Z', claimedAt: '2026-12-03T19:29:00Z',
    telemetry: parked ? { parkedWait: { what: 'child run LIN-4647 "Jira limits never break a page or hide tasks quietly"', since: '2026-12-03T19:29:00Z', runIds: ['c1'] } } : null,
  });
  const costs = new Map([['a1', { loopId: 'a1', status: 'included', label: 'included in the step total' }], ['a3', { loopId: 'a3', status: 'included', label: 'included in the step total' }]]);
  return [loop('a1', 1, 'autopilot', true), loop('a3', 3, 'wake', false)]
    .map(l => `<li class="sess-run" data-testid="session-run" data-status="running" data-loop-id="${l.loopId}">${renderStepFace(l, { now, pageLoopIds: new Set(['c1']), loopCostsByLoopId: costs })}</li>`)
    .join('');
}

test.setTimeout(180000);

for (const width of [390, 1280]) {
  test(`LIN-4664 spacing shots at ${width}px (${SHOT})`, async ({ page, browser, localWorkerUrlKey }, testInfo) => {
    mkdirSync(OUT, { recursive: true });
    const shot = (name) => ({ path: `${OUT}/${name}-${width}-${SHOT}.png`, timeout: 15000 });
    const features = COLLECTIVE ? { [COLLECTIVE.flag]: true } : {};
    const { urlKey } = await seedShapedWorkspace(page, { urlKey: localWorkerUrlKey, tasks: 60, projects: 30, questions: 0, runnerKey: true, features });
    for (const seam of ['clear-dispatch-queue', 'clear-dispatch-history']) await page.request.get(`/test/${seam}?urlKey=${urlKey}`);
    // The kinds list draws only once the workspace has dispatched something.
    for (const [kind, issue] of [['autopilot', 'SHAPE-21'], ['implementation', 'SHAPE-22'], ['review', 'SHAPE-23']]) {
      await page.request.post(`/workspace/${urlKey}/api/dispatch`, { data: { prompt: 'p', promptName: kind, kind, issueIdentifier: issue, issueTitle: kind, target: 'cli' } });
    }
    await page.setViewportSize({ width, height: 900 });

    // /kpis (the ticket's first screenshot): the dispatch kinds list, framed and public.
    await page.goto(`/workspace/${urlKey}${placeFor('kpis').path}`);
    await page.getByTestId('workspace-kpis-section-kinds').screenshot(shot('kpis-kinds'));

    // The run page's check-in lineage (the ticket's second screenshot).
    await page.setContent(JSON.parse(readFileSync('tests/fixtures/render-run-golden.json', 'utf8'))['priced-lineage']);
    await page.evaluate((html) => { document.querySelector('.sess-lineage-runs').innerHTML = html; }, lineageFaces());
    await page.locator('.sess-lineage').first().screenshot(shot('run-lineage'));

    // Collective's setup fields (a wrapped label above its list).
    if (COLLECTIVE) {
      await page.goto(`/workspace/${urlKey}${placeFor(COLLECTIVE.path).path}`);
      await page.locator('.collective-setup').first().screenshot(shot('collective-setup'));
    }

    // /styleguide's anatomy lists and the question card's outcomes, signed out.
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, baseURL: testInfo.project.use.baseURL });
    const anon = await ctx.newPage();
    await anon.goto('/styleguide');
    await anon.getByTestId('styleguide-question-card-outcomes').screenshot(shot('styleguide-outcomes'));
    await anon.locator('.sg-settings-anatomy').first().screenshot(shot('styleguide-anatomy'));
    await anon.goto('/kpis');
    await anon.locator('ul').filter({ has: anon.locator('li') }).last().screenshot(shot('public-kpis-list'));
    await ctx.close();
  });
}
