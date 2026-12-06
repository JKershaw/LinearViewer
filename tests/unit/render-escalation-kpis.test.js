// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/render-escalation-kpis.js (LIN-1736)
 *
 * Run with: node --test tests/unit/render-escalation-kpis.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { renderEscalationKpisPage } from '../../lib/render-escalation-kpis.js';

function baseKpis(overrides = {}) {
  return {
    escalationRate: { raisedInWindow: 5, perDay: 0.17, targetPerDay: null, overTarget: null },
    timeToResponse: { count: 3, medianMs: 3600000, maxMs: 7200000 },
    falseEscalation: { dismissed: 1, answered: 2, total: 3, rate: 1 / 3 },
    unansweredAge: { count: 2, staleCount: 1, maxAgeMs: 90000000, staleThresholdMs: 86400000 },
    ...overrides,
  };
}

describe('renderEscalationKpisPage', () => {
  test('renders a complete HTML document with all four stat cards', () => {
    const html = renderEscalationKpisPage({
      urlKey: 'acme', workspaces: [{ urlKey: 'acme', name: 'Acme' }], featureFlags: { owner: true, runControls: true },
      kpis: baseKpis(), windowDays: 30, generatedAt: '2026-08-23T00:00:00.000Z',
    });
    assert.ok(html.startsWith('<!DOCTYPE') || html.includes('<html'), 'a full document');
    // LIN-4565: in the frame the page is named by its place (lib/places.js): Escalation, drilled in under KPIs.
    assert.match(html, /<h1>Escalation<\/h1>/);
    assert.match(html, /<title>Escalation · Acme<\/title>/);
    assert.match(html, /data-testid="frame-back">← KPIs</, 'the way back is KPIs');
    assert.match(html, /data-place="kpis" aria-current="true"/, 'KPIs, its parent, is the marked rail item');
    for (const testId of ['kpi-escalation-rate', 'kpi-time-to-response', 'kpi-false-escalation', 'kpi-unanswered-age']) {
      assert.ok(html.includes(`data-testid="${testId}"`), `missing ${testId}`);
    }
  });

  test('shows "no target set" when targetPerDay is null, and the target value when supplied', () => {
    const noTarget = renderEscalationKpisPage({ urlKey: 'acme', kpis: baseKpis(), windowDays: 30 });
    assert.ok(noTarget.includes('no target set'));

    const withTarget = renderEscalationKpisPage({
      urlKey: 'acme',
      kpis: baseKpis({ escalationRate: { raisedInWindow: 5, perDay: 0.17, targetPerDay: 2, overTarget: false } }),
      windowDays: 30,
    });
    assert.ok(withTarget.includes('target'));
    assert.ok(!withTarget.includes('no target set'));
  });

  test('a stale unanswered count renders the warn accent class', () => {
    const html = renderEscalationKpisPage({ urlKey: 'acme', kpis: baseKpis({ unansweredAge: { count: 1, staleCount: 1, maxAgeMs: 90000000, staleThresholdMs: 86400000 } }), windowDays: 30 });
    assert.ok(/kpi-card--warn"[^>]*data-testid="kpi-unanswered-age"/.test(html) || html.includes('kpi-card--warn'));
  });

  test('zero resolved rulings in the window renders an honest empty state, not a fabricated 0%', () => {
    const html = renderEscalationKpisPage({
      urlKey: 'acme',
      kpis: baseKpis({ timeToResponse: { count: 0, medianMs: null, maxMs: null }, falseEscalation: { dismissed: 0, answered: 0, total: 0, rate: null } }),
      windowDays: 30,
    });
    assert.ok(html.includes('no rulings resolved in this window'));
  });

  test('escapes the workspace name in the title', () => {
    const html = renderEscalationKpisPage({ urlKey: 'acme', workspaces: [{ id: 'w', urlKey: 'acme', name: '<script>alert(1)</script>' }], kpis: baseKpis(), windowDays: 30 });
    assert.ok(!html.includes('<script>alert(1)</script>'));
    // LIN-4759: the name now reaches the page from the workspace list; it is there, escaped.
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  test('the window selector preselects the requested windowDays', () => {
    const html = renderEscalationKpisPage({ urlKey: 'acme', kpis: baseKpis(), windowDays: 90 });
    assert.ok(html.includes('<option value="90" selected>90 days</option>'));
  });
});
