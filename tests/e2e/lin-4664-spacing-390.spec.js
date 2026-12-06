// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { test, expect } from '../fixtures/test-base.js';
import { seedShapedWorkspace } from '../fixtures/local-harness.js';
import { placeFor } from '../../lib/places.js';
import { FEATURES, EXPERIMENTAL_VIEWS } from '../../lib/feature-defaults.js';
import { AREAS } from '../../lib/settings-areas.js';
import { renderStepFace } from '../../lib/render-run-steps.js';
import { measure } from '../fixtures/spacing-audit.js';

/**
 * LIN-4664: spacing on every page, at a phone and a desktop width. Every framed page (each place, each Settings area,
 * each experimental view), the signed-out public pages and a run page with a check-in lineage are walked at 390px and
 * 1280px, and each is measured for the spacing faults the ticket showed:
 *
 *   list-no-gutter     a list that draws outside markers has less than 1em of indent, so the bullet falls into the
 *                      page gutter (on /kpis, at x=0)
 *   flush-edge         text touches the inner edge of a box that draws a left border or a fill and has no left padding
 *                      (a lineage run's text against its status accent)
 *   wrap-row-gap       a wrapped flex row of plain text whose row gap is larger than half its line (the run face's
 *                      mono lines, a line apart)
 *   page-wider         the page scrolls sideways, or a box's content runs past it (scrollWidth over clientWidth)
 *   markerless-indent  a list that draws no markers takes its indent from the base list gutter (style.css): that
 *                      gutter is for bullets, so a markerless list sets `padding: 0` in its own rule. Measured by
 *                      turning the base rule off and seeing whose padding changes.
 *
 * Text near the viewport edge is measured too and written to the test's annotations for a person, not asserted: a
 * framed page's gutter is the frame's (public/frame.css), and its faults are another measure.
 *
 * What the walk cannot see: pages that need data the seed lacks, states behind a click, and the dark theme (the
 * gutters are theme-neutral). The investigation's probe (LIN-4664) took screenshots of each page; this keeps its
 * measures and page walk as an assertion.
 */

const WIDTHS = [390, 1280];
const TASK = 'SHAPE-61'; // in progress, with a parent and an open question (seedShapedWorkspace)

const FRAMED = [
  { key: 'connect' },
  { key: 'search', query: '?q=Finished+item+42' },
  { key: 'home' },
  { key: 'backlog' },
  { key: 'task', path: `/task/${TASK}` },
  { key: 'task-edit', path: `/task/${TASK}/edit` },
  { key: 'task-new' },
  { key: 'runs' },
  { key: 'run', seeded: 'run' },
  { key: 'live' },
  { key: 'swipe' },
  { key: 'swim' },
  { key: 'roadmap' },
  ...EXPERIMENTAL_VIEWS.map(({ path }) => ({ key: path })),
  { key: 'dispatch' },
  { key: 'kpis' },
  { key: 'escalation' },
  { key: 'effort' },
  { key: 'prompts' },
  { key: 'custom-prompts' },
  { key: 'audit' },
  { key: 'settings' },
  ...AREAS.map(area => ({ key: 'settings', path: `/settings/${area.id}`, name: `settings/${area.id}` })),
  { key: 'runner' },
  { key: 'project' },
];
// LIN-4762: the archive (/archive/1) is workshop-only; it is measured in tests/e2e/workshop/archive-spacing-390.spec.js.
const PUBLIC = ['/', '/kpis', '/privacy', '/terms', '/styleguide', '/templates', '/library'];
const EVERY_FLAG = Object.fromEntries([FEATURES.ROADMAP, FEATURES.LIVE_CONSOLE, ...EXPERIMENTAL_VIEWS.map(v => v.flag)].map(f => [f, true]));

/** A run page whose lineage holds the ticket's check-in shape: a parked autopilot with a child link, then a wake. */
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

test.describe('LIN-4664 spacing on every page', () => {
  test.setTimeout(300000);

  for (const width of WIDTHS) {
    test(`no list, edge or row-gap spacing faults at ${width}px`, async ({ page, browser, localWorkerUrlKey }, testInfo) => {
      const { urlKey } = await seedShapedWorkspace(page, { urlKey: localWorkerUrlKey, tasks: 120, projects: 30, questions: 2, runnerKey: true, features: { ...EVERY_FLAG } });
      // The other width's run is still open on the same task, and a second open dispatch for a task is refused (409).
      for (const seam of ['clear-dispatch-queue', 'clear-dispatch-history']) {
        expect((await page.request.get(`/test/${seam}?urlKey=${urlKey}`)).ok()).toBe(true);
      }
      const run = await page.request.post(`/workspace/${urlKey}/api/dispatch`, {
        data: { prompt: 'p', promptName: 'autopilot', kind: 'autopilot', issueIdentifier: TASK, issueTitle: 'Walk run', target: 'cli' },
      });
      expect(run.status(), await run.text()).toBe(201);
      const runPath = `/observation/run/${encodeURIComponent((await run.json()).item.id)}`;
      await page.setViewportSize({ width, height: 900 });
      const faults = [];
      const notes = [];
      const unreached = [];

      for (const entry of FRAMED) {
        const label = entry.name || entry.key;
        const path = entry.seeded ? runPath : (entry.path || placeFor(entry.key).path);
        const resp = await page.goto(`/workspace/${urlKey}${path}${entry.query || ''}`);
        if (!resp || resp.status() >= 400) { unreached.push(`${label} ${resp?.status()}`); continue; }
        await measure(page, label, faults, notes);
      }

      // The lineage card as the ticket drew it: the golden lineage page, its runs replaced by faces from the real renderer.
      const golden = JSON.parse(readFileSync('tests/fixtures/render-run-golden.json', 'utf8'))['priced-lineage'];
      await page.setContent(golden);
      await page.evaluate((html) => { document.querySelector('.sess-lineage-runs').innerHTML = html; }, lineageFaces());
      await measure(page, 'run-checkin-lineage', faults, notes);

      const ctx = await browser.newContext({ viewport: { width, height: 900 }, baseURL: testInfo.project.use.baseURL });
      const anon = await ctx.newPage();
      for (const p of PUBLIC) {
        const resp = await anon.goto(p);
        if (!resp || resp.status() >= 400) { unreached.push(`public ${p} ${resp?.status()}`); continue; }
        await measure(anon, `public ${p}`, faults, notes);
      }
      await ctx.close();

      for (const n of notes) testInfo.annotations.push({ type: 'viewport-edge', description: n });
      expect(unreached, 'every page in the walk renders').toEqual([]);
      expect(faults, `spacing faults at ${width}px`).toEqual([]);
    });
  }
});
