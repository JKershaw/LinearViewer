// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Effort self-assessment read-out — operator-facing page renderer (LIN-2641).
 *
 * Mirrors `lib/render-escalation-kpis.js`'s conventions: `kpi-grid` of
 * per-kind `kpi-card`s, no `<table>` anywhere (there is zero `<table` markup
 * in `lib/*.js` today — S1 sweep). Zero I/O, per `lib/render-run.js`'s
 * convention — the route does every read and hands this a plain data object.
 *
 * Operator page, unflagged (LIN-2566 research's recommended placement). It sat
 * URL-only and unlinked until LIN-4565 put it in the frame as Effort, drilled in
 * under KPIs (lib/places.js), and gave the KPIs page a link to it.
 */

import { escapeHtml } from './utils/html.js';
import { renderFrame } from './components/frame.js';
import { formatUsd } from './cost-format.js';

function formatDuration(ms) {
  if (ms == null) return '—';
  const minutes = ms / 60000;
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hours = minutes / 60;
  if (hours < 48) return `${Math.round(hours * 10) / 10}h`;
  return `${Math.round((hours / 24) * 10) / 10}d`;
}

function formatPercent(rate) {
  return rate == null ? '—' : `${Math.round(rate * 1000) / 10}%`;
}

function formatEffort(distribution) {
  if (!distribution) return null;
  return Object.entries(distribution)
    .map(([level, count]) => `${escapeHtml(level)}: ${count}`)
    .join(', ');
}

/**
 * The "verdict not measured" line both survival cards show (LIN-4519): the issues whose gate verdict predates the verdict
 * records, with the instant those records begin (VERDICT_RECORDS_SINCE, the P5 writers' go-live) when it is known.
 */
function verdictNotMeasuredLine(s) {
  const since = s.verdictCoverageFrom ? `before ${escapeHtml(String(s.verdictCoverageFrom).slice(0, 16).replace('T', ' '))}` : 'yet';
  return `<div class="effort-card-sub">verdict not measured for ${s.verdictNotMeasured} (no verdict records ${since})</div>`;
}

/**
 * Survival copy for one card, per Step 6's four states (D8). Distinct
 * wording for each so a reader never conflates "nobody instruments this
 * yet" (ii), "excluded by construction — orchestration overhead" (iii), and
 * "this kind simply has no next-gate concept" (iv).
 */
function renderSurvival(card) {
  const s = card.survival;
  if (s.state === 'unavailable_records') {
    return `<div class="effort-card-value">—</div><div class="effort-card-sub">survival unavailable: no verdict records could be read</div>`;
  }
  if (s.state === 'computed' && card.kind === 'plan') {
    // LIN-4504: the gate is read from records over the issues they cover; the rest read not measured, never zero.
    const notMeasured = s.gateNotMeasured > 0
      ? `<div class="effort-card-sub">plan-review gate due/honoured: not measured for ${s.gateNotMeasured} (${s.gateCoverageFrom ? `no plan records before ${escapeHtml(String(s.gateCoverageFrom).slice(0, 10))}` : 'no plan records yet'})</div>`
      : '';
    // LIN-4519: a plan gate whose verdict row predates the verdict records reads not measured in the rate, never zero.
    const verdictNote = s.verdictNotMeasured > 0
      ? verdictNotMeasuredLine(s)
      : '';
    const gateNote = (s.gateDue > 0
      ? `<div class="effort-card-sub">plan-review gate due: ${s.gateDue} · honoured: ${s.gateHonoured} (${formatPercent(s.gateHonouredRate)})</div>`
      : '') + notMeasured + verdictNote;
    return `<div class="effort-card-value">${formatPercent(s.rate)}</div>
      <div class="effort-card-sub">${s.numerator} of ${s.denominator} first-pass approved</div>
      ${gateNote}`;
  }
  if (s.state === 'computed' && card.kind === 'implementation') {
    // LIN-4519: the gate verdict is read from verdict records from the cutover; the rest read not measured, never zero.
    const notMeasured = s.verdictNotMeasured > 0
      ? verdictNotMeasuredLine(s)
      : '';
    return `<div class="effort-card-value">${formatPercent(s.rate)}</div>
      <div class="effort-card-sub">${s.numerator} of ${s.denominator} approved (tier a/b only) · ${s.tierCCount} tier-c re-pass${s.tierCCount === 1 ? '' : 'es'} shown separately</div>${notMeasured}`;
  }
  if (s.state === 'not_instrumented') {
    return `<div class="effort-card-value">—</div><div class="effort-card-sub">not instrumented</div>`;
  }
  if (s.state === 'not_applicable_orchestration') {
    return `<div class="effort-card-value">—</div><div class="effort-card-sub">not applicable — orchestration step</div>`;
  }
  return `<div class="effort-card-value">—</div><div class="effort-card-sub">not applicable — no next-gate pair defined for this kind</div>`;
}

function renderExclusions(card) {
  const excludedTotal = Object.values(card.excluded).reduce((a, b) => a + b, 0);
  const inFlightTotal = Object.values(card.inFlight).reduce((a, b) => a + b, 0);
  if (!excludedTotal && !inFlightTotal) return '';
  const parts = [];
  if (excludedTotal) parts.push(`${excludedTotal} never ran`);
  if (inFlightTotal) parts.push(`${inFlightTotal} in flight`);
  return `<div class="effort-card-footnote">${escapeHtml(parts.join(' · '))}</div>`;
}

/**
 * R2 (implementation review `62e30986`): cost and duration cover different
 * denominators of the same session set (only the priced lineages sum into
 * cost; only the terminally-timed lineages mean into duration) — a partly
 * covered figure is disclosed rather than presented as if it summarised
 * every session.
 */
function renderCoverage(card) {
  const parts = [];
  if (card.costUnpricedCount > 0) {
    parts.push(`${card.costPricedCount} of ${card.sessionCount} lineage${card.sessionCount === 1 ? '' : 's'} priced (cost)`);
  }
  if (card.durationMissingCount > 0) {
    parts.push(`${card.durationCoveredCount} of ${card.sessionCount} lineage${card.sessionCount === 1 ? '' : 's'} timed (duration)`);
  }
  if (!parts.length) return '';
  return `<div class="effort-card-footnote effort-card-coverage" data-testid="effort-card-coverage-${escapeHtml(card.kind)}">${escapeHtml(parts.join(' · '))}</div>`;
}

/**
 * LIN-2830: one row per REALISED (harness, model, effort) group of this
 * kind's sessions — the bake-off granularity. Null cells render as the page's
 * established "—" figure placeholder (same convention as formatUsd/
 * formatDuration): a missing value is a missing datum, never a dropped row —
 * opencode posts no effort field by design, so its rows read "—" there.
 * Per-row partial cost/duration coverage is disclosed inline (R2 discipline,
 * row-scoped) rather than presented as if it covered the row's sessions.
 */
function renderGroupRows(card) {
  if (!Array.isArray(card.rows) || card.rows.length === 0) return '';
  const rowsHtml = card.rows.map((row) => {
    const coverage = [];
    if (row.sessionCount > row.costPricedCount) {
      coverage.push(`${row.costPricedCount} of ${row.sessionCount} priced`);
    }
    if (row.sessionCount > row.durationCoveredCount) {
      coverage.push(`${row.durationCoveredCount} of ${row.sessionCount} timed`);
    }
    return `<div class="effort-group-row">
      <span class="effort-group-cell effort-group-harness">${row.harness == null ? '—' : escapeHtml(row.harness)}</span>
      <span class="effort-group-cell effort-group-model">${row.model == null ? '—' : escapeHtml(row.model)}</span>
      <span class="effort-group-cell effort-group-effort">${row.effort == null ? '—' : escapeHtml(row.effort)}</span>
      <span class="effort-group-cell effort-group-sessions">${row.sessionCount} lineage${row.sessionCount === 1 ? '' : 's'}</span>
      <span class="effort-group-cell effort-group-cost">${formatUsd(row.costUsd) ?? '—'}</span>
      <span class="effort-group-cell effort-group-duration">${formatDuration(row.durationMs)}</span>
      ${coverage.length ? `<span class="effort-group-coverage">${escapeHtml(coverage.join(' · '))}</span>` : ''}
    </div>`;
  }).join('\n');
  return `<div class="effort-group-rows" data-testid="effort-card-rows-${escapeHtml(card.kind)}">
    <div class="effort-group-rows-head"><span>harness</span><span>model</span><span>effort</span><span>lineages</span><span>cost</span><span>duration</span></div>
    ${rowsHtml}
  </div>`;
}

function renderKindCard(card) {
  const effortText = formatEffort(card.effort);
  return `<div class="kpi-card effort-card" data-testid="effort-card-${escapeHtml(card.kind)}">
    <div class="kpi-card-label">${escapeHtml(card.kind)}</div>
    <div class="effort-card-row">
      <div class="effort-card-metric-group">
        <span class="effort-card-metric-label">cost (total)</span>
        <span class="effort-card-metric">${formatUsd(card.costUsd) ?? '—'}</span>
      </div>
      <div class="effort-card-metric-group">
        <span class="effort-card-metric-label">duration (mean)</span>
        <span class="effort-card-metric">${formatDuration(card.durationMs)}</span>
      </div>
      <div class="effort-card-metric-group">
        <span class="effort-card-metric-label">effort (count)</span>
        <span class="effort-card-metric" data-testid="effort-card-effort-${escapeHtml(card.kind)}">${effortText || 'not reported'}</span>
      </div>
    </div>
    <div class="effort-card-sub">${card.sessionCount} lineage session${card.sessionCount === 1 ? '' : 's'}</div>
    ${renderGroupRows(card)}
    ${renderSurvival(card)}
    ${renderCoverage(card)}
    ${renderExclusions(card)}
  </div>`;
}

/**
 * @param {Object} options
 * @param {string} options.urlKey
 * @param {Array<Object>} [options.workspaces]
 * @param {Object} [options.featureFlags]
 * @param {'oauth'|'env'|'free'|null} [options.openRouterSource] - the rail's AI status
 * @param {Object} [options.deployInfo] - the footer's deploy stamp (lib/deploy-info.js)
 * @param {ReturnType<import('./effort-readout.js').computeEffortReadout>} options.readout
 * @param {string} options.generatedAt
 * @returns {string}
 */
export function renderEffortReadoutPage(options = {}) {
  // LIN-4759: the frame names the workspace (workspaceLabel, from the session's list); a caller passes no name. A caller
  // still passing one first would shift its options into this slot, so it fails here instead of rendering a blank page.
  if (typeof options === 'string') throw new TypeError('renderEffortReadoutPage(options): the workspace name is not an argument (LIN-4759)');
  const { urlKey = null, workspaces = [], featureFlags = {}, openRouterSource = null, deployInfo = {}, readout, generatedAt = null } = options;

  const cards = readout.perKind.map(renderKindCard).join('\n');

  const population = readout.population;
  const populationCaption = `Live queue: ${population.liveCount} row${population.liveCount === 1 ? '' : 's'} (TTL-scoped, not row-limited) · History: showing ${population.historyCount} of ${population.historyTotal} most-recently-resolved rows${population.historyTruncated ? ' (truncated to the 200-row bound)' : ''}.`;

  const completenessHtml = readout.completeness.skipped > 0
    ? `<p class="effort-completeness effort-completeness--incomplete" data-testid="effort-completeness">${readout.completeness.skipped} issue read(s) skipped (retryable upstream error) — figures below are computed over the remaining ${readout.completeness.issuesInCorpus} issue(s).</p>`
    : `<p class="effort-completeness" data-testid="effort-completeness">${readout.completeness.issuesInCorpus} issue(s) read, complete.</p>`;

  const notesHtml = `<div class="effort-notes" data-testid="effort-notes">
    <p class="effort-caption" data-testid="effort-caption-ship-empty">${escapeHtml(readout.notes.effortShipEmpty)}</p>
    <details class="effort-notes-details">
      <summary>What this does not measure</summary>
      <ul>
        <li>${escapeHtml(readout.notes.reviewGateDueHonoured)}</li>
        <li>${escapeHtml(readout.notes.orchestrationKinds)}</li>
        <li>${escapeHtml(readout.notes.noGatePairKinds)}</li>
        <li>${escapeHtml(readout.notes.denominatorsNotComparable)}</li>
        <li>${escapeHtml(readout.notes.siblingCompleteness)}</li>
        <li>${escapeHtml(readout.notes.costUnit)}</li>
        <li>${escapeHtml(readout.notes.harnessModelRows)}</li>
        <li>${escapeHtml(readout.notes.walkKindBlindness)}</li>
        ${readout.notes.survivalUnavailable ? `<li>${escapeHtml(readout.notes.survivalUnavailable)}</li>` : ''}
        ${readout.notes.planRecordsCoverage ? `<li>${escapeHtml(readout.notes.planRecordsCoverage)}</li>` : ''}
      </ul>
    </details>
  </div>`;

  const content = `<div>
    <p class="effort-population" data-testid="effort-population">${escapeHtml(populationCaption)}</p>
    ${completenessHtml}
    <div class="kpi-grid effort-grid" data-testid="effort-grid">
      ${cards}
    </div>
    ${notesHtml}
    <p class="kpi-generated-at">${generatedAt ? `Generated ${escapeHtml(generatedAt)}` : ''}</p>
  </div>`;

  // LIN-4565 (LIN-4342 piece 4): the page sits in the frame as Effort, drilled in under KPIs (lib/places.js): KPIs is lit
  // and "← KPIs" is the way back; KPIs links here. Its name is the h1, the band and the tab.
  return renderFrame({
    place: 'effort',
    subtitle: 'Per-kind effort × cost × duration × survived-the-next-gate — LIN-2566 §5',
    urlKey,
    workspaces,
    featureFlags,
    openRouterSource,
    deployInfo,
    stylesheets: ['/style.css', '/common-actions.css', '/escalation-kpis.css', '/effort-readout.css'],
    content,
    scripts: ['/common.js', { module: '/app.js' }],
  });
}
