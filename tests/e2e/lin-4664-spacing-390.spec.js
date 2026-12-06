// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { test, expect } from '../fixtures/test-base.js';
import { seedShapedWorkspace } from '../fixtures/local-harness.js';
import { placeFor } from '../../lib/places.js';
import { FEATURES, EXPERIMENTAL_VIEWS } from '../../lib/feature-defaults.js';
import { AREAS } from '../../lib/settings-areas.js';
import { renderStepFace } from '../../lib/render-run-steps.js';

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
const PUBLIC = ['/', '/kpis', '/privacy', '/terms', '/styleguide', '/templates', '/library', '/archive/1'];
const EVERY_FLAG = Object.fromEntries([FEATURES.ROADMAP, FEATURES.LIVE_CONSOLE, ...EXPERIMENTAL_VIEWS.map(v => v.flag)].map(f => [f, true]));
const ASSERTED = new Set(['list-no-gutter', 'flush-edge', 'wrap-row-gap', 'markerless-indent', 'page-wider']);

// Runs in the page. Returns one entry per kind and place.
function audit() {
  const W = window.innerWidth;
  const found = [];
  const px = (v) => parseFloat(v) || 0;
  const transparent = (c) => c === 'transparent' || /rgba\(.*,\s*0\)$/.test(c);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      if (e.tagName === 'DETAILS' && !e.open && e !== el && !el.closest('summary')) return false;
    }
    return true;
  };
  const name = (el) => {
    const parts = [];
    for (let e = el, i = 0; e && e.nodeType === 1 && i < 3; e = e.parentElement, i += 1) {
      let p = e.tagName.toLowerCase();
      if (e.dataset.testid) p += `[data-testid="${e.dataset.testid}"]`;
      else if (e.classList.length) p += `.${[...e.classList].join('.')}`;
      parts.unshift(p);
    }
    return parts.join(' > ');
  };
  const textRects = (root, limit = 40) => {
    const rects = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && rects.length < limit; n = walker.nextNode()) {
      if (!n.textContent.trim() || !visible(n.parentElement)) continue;
      if (n.parentElement.closest('pre, textarea, input, select, svg, canvas, [aria-hidden="true"]')) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) if (r.width > 0) rects.push({ r, el: n.parentElement });
    }
    return rects;
  };
  const marks = (li) => {
    const s = getComputedStyle(li);
    return s.display === 'list-item' && s.listStyleType !== 'none' && s.listStylePosition === 'outside';
  };

  // 1. list-no-gutter, and 4. markerless-indent (the base gutter turned off by a later zero-specificity rule, which
  // any class rule still beats, so only a list whose padding is the base rule's changes)
  const lists = [...document.querySelectorAll('ul, ol')].filter(visible);
  const before = lists.map(l => getComputedStyle(l).paddingLeft);
  const off = document.createElement('style');
  off.textContent = ':where(ul, ol) { padding-left: 0; }';
  document.head.append(off);
  const without = lists.map(l => getComputedStyle(l).paddingLeft);
  off.remove();
  lists.forEach((list, i) => {
    const items = [...list.children].filter(c => c.tagName === 'LI' && visible(c));
    const li = items[0];
    if (!li) return;
    if (marks(li)) {
      const box = list.parentElement;
      const bs = getComputedStyle(box);
      const containerLeft = box.getBoundingClientRect().left + px(bs.borderLeftWidth) + px(bs.paddingLeft);
      const indent = Math.round(li.getBoundingClientRect().left - containerLeft);
      if (indent < px(getComputedStyle(li).fontSize)) found.push({ kind: 'list-no-gutter', where: name(list), detail: `item ${indent}px inside its container` });
    } else if (!items.some(marks) && before[i] !== without[i]) {
      found.push({ kind: 'markerless-indent', where: name(list), detail: `no markers, padding-left ${before[i]} from the base list gutter` });
    }
  });

  // 2. flush-edge
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el) || el.closest('pre, table, svg, button, summary, [role="button"], a, label, select, input, textarea')) continue;
    const s = getComputedStyle(el);
    if (!/block|flex|grid|list-item/.test(s.display)) continue;
    const bl = px(s.borderLeftWidth);
    const accent = bl >= 1 && s.borderLeftStyle !== 'none' && !transparent(s.borderLeftColor);
    const filled = !transparent(s.backgroundColor) && el !== document.body && el.tagName !== 'HTML';
    if (!accent && !filled) continue;
    if (px(s.paddingLeft) >= 2) continue;
    const inner = el.getBoundingClientRect().left + bl;
    const hit = textRects(el).find(({ r }) => r.left - inner < 2 && r.left - inner > -1);
    if (hit) found.push({ kind: 'flush-edge', where: name(el), detail: `${accent ? `${bl}px left border` : `fill ${s.backgroundColor}`}, padding-left ${s.paddingLeft}; text "${hit.el.textContent.trim().slice(0, 40)}"` });
  }

  // viewport-edge (reported, not asserted)
  for (const { r, el } of textRects(document.querySelector('main') || document.body, 4000)) {
    if (el.closest('[data-testid="frame-rail"], [data-testid="frame-band"]')) continue;
    if (r.left < 8 || r.right > W - 8) found.push({ kind: 'viewport-edge', where: name(el), detail: `text "${el.textContent.trim().slice(0, 40)}" at ${Math.round(r.left)}–${Math.round(r.right)} of ${W}` });
  }

  // page-wider: the page scrolls sideways, or a box's content runs past it. Each box's scrollWidth is compared with
  // its clientWidth, since html's `overflow-x: clip` hides an overflow from the page's own scrollWidth (Lesson,
  // docs/areas/front-end-browser.md, LIN-4560). A box that scrolls by design (overflow-x auto or scroll, a pre)
  // and whatever is inside it are skipped, and so are a field (its text scrolls inside it) and a box that truncates
  // its line with an ellipsis (the band's page name, a timeline bar's label).
  const doc = document.documentElement;
  if (doc.scrollWidth > doc.clientWidth + 1) found.push({ kind: 'page-wider', where: 'html', detail: `scrollWidth ${doc.scrollWidth} > clientWidth ${doc.clientWidth}` });
  const scrolls = (e) => { const x = getComputedStyle(e).overflowX; return x === 'auto' || x === 'scroll'; };
  for (const el of document.querySelectorAll('body *')) {
    if (el.clientWidth === 0 || el.scrollWidth <= el.clientWidth + 1 || !visible(el) || el.closest('pre, svg, canvas, textarea, select, input')) continue;
    if (getComputedStyle(el).textOverflow === 'ellipsis') continue;
    let inScroller = false;
    for (let e = el; e && e !== doc; e = e.parentElement) if (scrolls(e)) { inScroller = true; break; }
    if (inScroller) continue;
    // Name what sticks out: the deepest descendant past the box's right edge, a field included, so the failure says
    // what to fix rather than only which ancestors grew.
    const edge = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
    const past = [...el.querySelectorAll('*')].filter(d => d.getBoundingClientRect().right > edge + 1 && d.getBoundingClientRect().width > 0);
    const culprit = past.find(d => !past.some(o => o !== d && d.contains(o)));
    const by = culprit ? `; ${name(culprit)} ends at ${Math.round(culprit.getBoundingClientRect().right - edge)}px past it, ${Math.round(culprit.getBoundingClientRect().width)}px wide, min-width ${getComputedStyle(culprit).minWidth}` : '';
    found.push({ kind: 'page-wider', where: name(el), detail: `scrollWidth ${el.scrollWidth} > clientWidth ${el.clientWidth}${by}` });
  }

  // 3. wrap-row-gap
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el)) continue;
    const s = getComputedStyle(el);
    if (!/flex/.test(s.display) || s.flexWrap !== 'wrap' || s.flexDirection !== 'row') continue;
    const kids = [...el.children].filter(visible);
    if (kids.length < 2) continue;
    const tops = new Set(kids.map(k => Math.round(k.getBoundingClientRect().top)));
    if (tops.size < 2) continue;
    const plain = kids.every(k => { const ks = getComputedStyle(k); return px(ks.borderTopWidth) === 0 && transparent(ks.backgroundColor); });
    const lh = px(s.lineHeight) || px(s.fontSize) * 1.2;
    if (plain && px(s.rowGap) > lh / 2) found.push({ kind: 'wrap-row-gap', where: name(el), detail: `row-gap ${s.rowGap} vs line ${Math.round(lh)}px, ${tops.size} rows` });
  }

  const seen = new Map();
  for (const f of found) {
    const k = `${f.kind}|${f.where}`;
    if (!seen.has(k)) seen.set(k, f);
  }
  return [...seen.values()];
}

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

async function measure(page, label, faults, notes) {
  // A bounded settle: a page that polls may never go idle, and the measures read layout, not late data.
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  for (const f of await page.evaluate(audit)) {
    const line = `${label}: ${f.kind} ${f.where} (${f.detail})`;
    (ASSERTED.has(f.kind) ? faults : notes).push(line);
  }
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
