// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3689 — the workspace KPIs page renderer.
 * Run with: node --test tests/unit/render-workspace-kpis.test.js
 */
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderWorkspaceKpisPage } from '../../lib/render-workspace-kpis.js';
import { ROLLUP_LOOKBACK_DAYS } from '../../lib/kpi-daily-rollup.js';
import { readSheets, declOf, rulesFor } from '../helpers/css-rules.js';

const totals = { agentActions: 5, dispatches: 4, autopilotRuns: 1, feedbackNotes: 2 };

const DAYS = Array.from({ length: 30 }, (_, i) => `2026-05-${String(12 + i).padStart(2, '0')}`).map(d => (d > '2026-05-31' ? `2026-06-${String(Number(d.slice(8)) - 31).padStart(2, '0')}` : d));
const series = (...nonZero) => DAYS.map((_, i) => nonZero[i] ?? 0);
const daily = (overrides = {}) => ({
  days: DAYS,
  dispatches: series(1, 2),
  autopilotRuns: series(0, 1),
  agentActions: series(3),
  done: series(0, 1),
  doneTotal: { since: '2026-03-03', through: '2026-06-09', done: [4, 0, 2], total: 412 },
  runsByKind: {
    weeks: ['2026-05-14', '2026-05-21', '2026-05-28', '2026-06-04'],
    kinds: [{ label: 'implementation', counts: [1, 0, 2, 0] }, { label: 'other', counts: [0, 1, 0, 0] }]
  },
  cost: { perDay: series(0, 0.5), pricedCount: 1, lineageCount: 3 },
  ...overrides
});

const stats = (overrides = {}) => ({
  generatedAt: '2026-06-10T12:00:00.000Z',
  activity: { last7: { ...totals, dispatches: 3 }, last30: totals },
  funnel: { dispatched: 4, taken: 2, reported: 2, completed: 1, medianWaitMinutes: 10 },
  kinds: [{ label: 'implementation', count: 3 }, { label: 'autopilot', count: 1 }],
  daily: daily(),
  stored: { customPrompts: 2, roadmapReports: 1, roadmapReportsCap: 20 },
  empty: false,
  ...overrides
});

const render = (s, extra = {}) => renderWorkspaceKpisPage('Acme', { urlKey: 'acme', workspaces: [{ urlKey: 'acme', name: 'Acme' }], stats: s, ...extra });
const has = (html, id) => html.includes(`data-testid="${id}"`);
const valueOf = (html, id) => new RegExp(`data-testid="${id}">([^<]*)<`).exec(html)?.[1];

test('renders every section, card and value test id', () => {
  const html = render(stats());
  for (const name of ['activity', 'funnel', 'kinds', 'stored']) assert.ok(has(html, `workspace-kpis-section-${name}`), name);
  for (const card of ['dispatches', 'autopilot-runs', 'agent-actions', 'feedback-notes']) {
    assert.ok(has(html, `workspace-kpis-card-${card}`), card);
    assert.ok(has(html, `workspace-kpis-value-${card}-7d`), `${card} 7d`);
    assert.ok(has(html, `workspace-kpis-value-${card}-30d`), `${card} 30d`);
  }
  for (const stage of ['dispatched', 'taken', 'reported', 'completed']) assert.ok(has(html, `workspace-kpis-funnel-${stage}`), stage);
  assert.ok(has(html, 'workspace-kpis-median-wait'));
  assert.ok(has(html, 'workspace-kpis-card-custom-prompts'));
  assert.ok(has(html, 'workspace-kpis-card-roadmap-reports'));
  assert.equal(html.match(/data-testid="workspace-kpis-kind-row"/g).length, 2);
  assert.equal(has(html, 'workspace-kpis-empty'), false);
  assert.equal(valueOf(html, 'workspace-kpis-value-dispatches-7d'), '3');
  assert.equal(valueOf(html, 'workspace-kpis-value-dispatches-30d'), '4');
  assert.match(html, /newest 20/);
  assert.match(html, /10 min/);
});

test('escapes kind labels', () => {
  const html = render(stats({ kinds: [{ label: '<img src=x onerror=alert(1)>', count: 1 }] }));
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('a null median or a non-finite count shows "-", never NaN', () => {
  const html = render(stats({ funnel: { dispatched: NaN, taken: undefined, reported: 0, completed: 0, medianWaitMinutes: null } }));
  assert.doesNotMatch(html, /NaN|undefined|null/);
  assert.match(html, /data-testid="workspace-kpis-median-wait">\s*<div class="kpi-card-label">[^<]*<\/div>\s*<div class="kpi-card-value">-</);
});

test('the empty state replaces activity, funnel and kinds; stored stays', () => {
  const html = render(stats({ empty: true }));
  assert.ok(has(html, 'workspace-kpis-empty'));
  for (const name of ['activity', 'funnel', 'kinds']) assert.equal(has(html, `workspace-kpis-section-${name}`), false, name);
  assert.ok(has(html, 'workspace-kpis-section-stored'));
});

// LIN-4565 (LIN-4342 piece 4): the page sits in the frame as the place KPIs.
test('the rail marks KPIs for the owner with run controls, the one marked item', () => {
  const html = render(stats(), { featureFlags: { owner: true, runControls: true } });
  assert.match(html, /data-testid="rail-place-kpis" data-place="kpis" aria-current="page"/);
  assert.equal((html.match(/class="frame-rail__item[^"]*"[^>]*aria-current=/g) || []).length, 1, 'exactly one rail item is marked');
  assert.doesNotMatch(html, /data-testid="frame-back"/, 'a place has no way back');
});

test('KPIs leads to the two pages drilled in under it, Escalation and Effort', () => {
  const html = render(stats());
  assert.match(html, /<a href="\/workspace\/acme\/escalation-kpis" data-testid="workspace-kpis-link-escalation">Escalation<\/a>/);
  assert.match(html, /<a href="\/workspace\/acme\/effort-readout" data-testid="workspace-kpis-link-effort">Effort<\/a>/);
  // The empty page keeps the line: the two pages read other data than this page's 30-day window.
  assert.match(render(stats({ empty: true })), /data-testid="workspace-kpis-more"/);
});

test('names the workspace in the title and carries no cross-workspace content', () => {
  const html = render(stats());
  assert.match(html, /<title>KPIs · Acme<\/title>/);
  assert.match(html, /This workspace, last 7 and 30 days/);
});

// LIN-3711: trend charts.
const SECTIONS = ['done-per-day', 'runs-by-kind', 'cost'];

test('renders the three trend sections with canvas, disclosure and table each', () => {
  const html = render(stats());
  for (const name of SECTIONS) {
    assert.ok(has(html, `workspace-kpis-section-${name}`), `section ${name}`);
    // LIN-3732: the tasks-done canvas is made by the toggle's page function.
    if (name === 'done-per-day') { assert.ok(has(html, 'workspace-kpis-toggle-done-per-day')); continue; }
    assert.ok(has(html, `workspace-kpis-chart-${name}`), `canvas ${name}`);
    assert.ok(html.includes(`id="chart-${name}"`), `canvas id ${name}`);
    assert.match(html, new RegExp(`<details class="kpi-numbers" data-testid="workspace-kpis-numbers-${name}"><summary>Show the numbers</summary>`));
    assert.match(html, new RegExp(`<table data-testid="workspace-kpis-table-${name}">`));
  }
  assert.ok(html.includes('id="chart-runs-by-kind"') && html.includes('id="chart-cost"'));
  assert.match(html, /Tasks the agent marked done, by day\./);
  assert.match(html, /not a verified merge/);
});

test('the three activity cards get a sparkline and feedback notes does not', () => {
  const html = render(stats());
  for (const card of ['dispatches', 'autopilot-runs', 'agent-actions']) assert.ok(has(html, `workspace-kpis-spark-${card}`), card);
  assert.equal(has(html, 'workspace-kpis-spark-feedback-notes'), false);
});

test('the tables hold the series: today is marked, weeks are labelled, a total column sums the kinds', () => {
  const html = render(stats());
  const table = name => new RegExp(`data-testid="workspace-kpis-table-${name}">([\\s\\S]*?)</table>`).exec(html)[1];
  assert.match(table('done-per-day'), /2026-06-10 · today, so far<\/td><td>0<\/td>/);
  assert.match(table('done-per-day'), /<td>2026-05-13<\/td><td>1<\/td>/);
  assert.match(table('runs-by-kind'), /<th>week starting<\/th><th>implementation<\/th><th>other<\/th><th>total<\/th>/);
  assert.match(table('runs-by-kind'), /<td>2026-05-21<\/td><td>0<\/td><td>1<\/td><td>1<\/td>/);
  assert.match(table('cost'), /<td>2026-05-13<\/td><td>\$0\.50<\/td>/);
});

test('cost: API-equivalent wording, priced N of M tasks, no priced tasks is never $0', () => {
  const html = render(stats());
  assert.match(html, /<h2>API-equivalent cost<\/h2>/);
  assert.match(html, /priced 1 of 3 tasks/);
  assert.match(html, /not a bill/);

  const none = render(stats({ daily: daily({ cost: { perDay: series(), pricedCount: 0, lineageCount: 2 } }) }));
  assert.match(none, /no priced tasks yet/);
  assert.doesNotMatch(none, /\$0\.00/);

  const tiny = render(stats({ daily: daily({ cost: { perDay: series(0.001), pricedCount: 1, lineageCount: 1 } }) }));
  assert.match(tiny, /<td>&lt;\$0\.01<\/td>/);
});

test('a noscript line says charts need JavaScript', () => {
  const html = render(stats());
  assert.match(html, /<noscript><p[^>]*data-testid="workspace-kpis-noscript">Charts need JavaScript/);
});

test('scripts load Chart.js before the shared helper; the page script and app.js are modules (LIN-4471, LIN-4463)', () => {
  const html = render(stats());
  // Chart.js comes before the helper that draws with it. common.js is first (LIN-4565: the frame puts it first, for the
  // counts' updaters); neither chart script reads it. The page script and app.js are modules, so their place in the list
  // does not matter: a module runs after every classic script, wherever it is listed. Their tags are pinned by source.
  const classic = ['/common.js', '/chart.umd.min.js', '/chart-helpers.js'].map(src => html.indexOf(`<script src="${src}"`));
  assert.ok(classic.every(i => i > -1), 'all three classic scripts present');
  assert.deepEqual([...classic].sort((a, b) => a - b), classic);
  assert.match(html, /<script type="module" src="\/workspace-kpis\.js"><\/script>/);
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.equal(html.includes('/kpis.css'), false, 'the public stylesheet is not loaded');
  assert.match(html, /<script type="application\/json" data-global="__WORKSPACE_KPI_DATA__">/);
});

test('a hostile kind is escaped in the table and cannot break out of the embedded JSON', () => {
  const evil = '</script><b>x</b>';
  const html = render(stats({ daily: daily({ runsByKind: { weeks: ['2026-05-14'], kinds: [{ label: evil, counts: [1] }] } }) }));
  assert.equal(html.includes(evil), false);
  assert.match(html, /&lt;\/script&gt;&lt;b&gt;x&lt;\/b&gt;/);
  const embedded = /data-global="__WORKSPACE_KPI_DATA__">([\s\S]*?)<\/script>/.exec(html)[1];
  assert.equal(JSON.parse(embedded).runsByKind.kinds[0].label, evil);
});

test('the empty state hides the trend sections and embeds no data', () => {
  const html = render(stats({ empty: true }));
  for (const name of SECTIONS) assert.equal(has(html, `workspace-kpis-section-${name}`), false, name);
  assert.equal(html.includes('__WORKSPACE_KPI_DATA__'), false);
});

test('escalation-kpis.css carries the chart height, empty-note, sparkline and numbers rules', () => {
  // Asked of the sheet the escalation page loads (LIN-4015): what applies to each selector, not how it is written.
  const sheets = readSheets(['/style.css', '/common-actions.css', '/escalation-kpis.css']);
  assert.equal(declOf(sheets, '.kpi-chart-canvas', 'height'), '200px');
  assert.equal(declOf(sheets, '.kpi-chart-canvas', 'height', { media: '(min-width: 641px)' }), '240px');
  for (const rule of ['.kpi-chart-empty', '.kpi-card-spark', '.kpi-numbers-wrap']) assert.ok(rulesFor(sheets, rule).length > 0, rule);
  assert.equal(declOf(sheets, '.kpi-numbers-wrap', 'overflow-x'), 'auto');
});

// LIN-3713: time to merge, from the forge's own PR times
const withMerge = mergeTime => render(stats({ mergeTime }));

test('merge-time card: median and p90 with the n line from 3 merges', () => {
  const html = withMerge({ n: 5, medianHours: 3, p90Hours: 10.5 });
  assert.ok(has(html, 'workspace-kpis-card-merge-time'));
  assert.match(html, /median 3h · p90 10\.5h/);
  assert.match(html, /n = 5 merges · 30d/);
  assert.equal(html.includes('too few merges'), false);
});

test('merge-time card: under 3 reads too few merges, with the n line, at n = 2 and n = 0', () => {
  for (const mergeTime of [{ n: 2, medianHours: 1, p90Hours: 2 }, { n: 0, medianHours: null, p90Hours: null }]) {
    const html = withMerge(mergeTime);
    assert.match(html, /○ too few merges with forge times/);
    assert.match(html, new RegExp(`n = ${mergeTime.n} merges · 30d`));
    assert.equal(/median \d/.test(html), false);
  }
});

test('merge-time card: the merge-time note is always there and no NaN or null text appears', () => {
  for (const mergeTime of [{ n: 4, medianHours: 1, p90Hours: 2 }, { n: 0, medianHours: null, p90Hours: null }, undefined]) {
    const html = withMerge(mergeTime);
    assert.ok(has(html, 'workspace-kpis-merge-time-note'));
    assert.match(html, /when a person sets a task Done through Harbour.*Other merges, such as one closed outside Harbour, are not counted/);
    assert.equal(/NaN|undefined|>null</.test(html), false);
  }
});

// LIN-3732: this workspace's running total beside the tasks-done chart.
const textOf = (html, id) => new RegExp(`data-testid="${id}"[^>]*>([^<]*)<`).exec(html)?.[1];

test('the since line says "done", gives the oldest rolled-up day as D Mon YYYY and the total', () => {
  const html = render(stats());
  assert.equal(textOf(html, 'workspace-kpis-done-since'), 'Tasks done since 3 Mar 2026: 412');
  assert.ok(!/Tasks finished since/.test(html));
});

test('the caption is hidden, names yesterday and the axis start, says approximate, and pins the lookback', () => {
  const html = render(stats());
  assert.match(new RegExp('<p[^>]*hidden[^>]*data-testid="workspace-kpis-total-caption"').exec(html)?.[0] ?? '', /hidden/);
  const caption = textOf(html, 'workspace-kpis-total-caption');
  assert.match(caption, /through 9 Jun 2026/);
  assert.match(caption, /axis starts at 3 Mar 2026/);
  assert.match(caption, /Approximate/);
  assert.ok(caption.includes(`more than ${ROLLUP_LOOKBACK_DAYS} days`), 'the 7 is ROLLUP_LOOKBACK_DAYS');
});

test('null gives no since line and no caption, but the toggle mount and a hidden empty note', () => {
  const html = render(stats({ daily: daily({ doneTotal: null }) }));
  assert.equal(has(html, 'workspace-kpis-done-since'), false);
  assert.equal(has(html, 'workspace-kpis-total-caption'), false);
  assert.equal(has(html, 'workspace-kpis-toggle-done-per-day'), true);
  assert.equal(textOf(html, 'workspace-kpis-total-empty'), '○ no running total yet');
});

test('the toggle is on the tasks-done section only, and no button is server-rendered', () => {
  const html = render(stats());
  assert.equal((html.match(/data-testid="workspace-kpis-toggle-/g) || []).length, 1);
  const section = html.slice(html.indexOf('workspace-kpis-section-done-per-day'), html.indexOf('workspace-kpis-section-runs-by-kind'));
  assert.ok(section.includes('workspace-kpis-toggle-done-per-day') && !/<button/.test(section));
});

test('the embedded series carries doneTotal for the script, so the script holds no copy', () => {
  const html = render(stats());
  assert.match(html, /__WORKSPACE_KPI_DATA__/);
  assert.ok(html.includes('"doneTotal":{"since":"2026-03-03"'));
});

test('LIN-4178: a started day with no priced task is "-", a day with a priced $0 is $0.00, a priced day is its figure', () => {
  // Day 0 has no figure (its one started task is unpriced), day 1 a complete $0, day 2 a priced $2.50.
  const perDay = series();
  perDay[0] = null;
  perDay[1] = 0;
  perDay[2] = 2.5;
  const html = render(stats({ daily: daily({ cost: { perDay, pricedCount: 2, lineageCount: 3 } }) }));
  const costTable = html.slice(html.indexOf('data-testid="workspace-kpis-table-cost"'));
  const cells = [...costTable.matchAll(/<td>([^<]*)<\/td><td>([^<]*)<\/td>/g)].map(m => m[2]);
  assert.equal(cells[0], '-', 'an unpriced started day has no figure');
  assert.equal(cells[1], '$0.00', 'a complete zero is shown as $0.00');
  assert.equal(cells[2], '$2.50');
  assert.doesNotMatch(costTable.slice(0, costTable.indexOf('</table>')), /<td>\$0\.00<\/td><td>\$0\.00<\/td><td>\$0\.00<\/td>/, 'not every day reads $0.00');
});
