// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2010 — provider identity registry, barrel guard.
 *
 * Beat 1 of 4: only the barrel's registration guard. Deliberately NOT
 * co-located with tests/unit/providers.test.js (registers stub providers into
 * the shared registry Map at :156/:180) or tests/unit/render-provider-strings.test.js
 * (same problem) — both would poison this file's live `getAllProviders()` read.
 *
 * Beats 2-4 extend this same file with the landing-order, addProvider-gate,
 * and entryCta assertions named in the plan's step 8.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { getAllProviders, getProvider } from '../../lib/providers/index.js';
import { renderAllAreas as renderSettingsPage } from '../helpers/render-settings-areas.js';

describe('LIN-2010 provider identity registry — barrel guard', () => {
  test('the barrel registers exactly the four known providers', () => {
    const names = getAllProviders().map((p) => p.name).sort();
    assert.deepEqual(names, ['github', 'jira', 'linear', 'local']);
    assert.equal(getAllProviders().length, 4);
  });
});

describe('LIN-2010 provider identity registry — step-3 declarations (beat 2)', () => {
  test('github declares an addProvider.configPredicate function (F1)', () => {
    const github = getProvider('github');
    assert.equal(typeof github.addProvider.configPredicate, 'function');
  });

  test('local declares no addProvider — its onboarding door is POST /workspace/new, not /providers/add', () => {
    assert.equal(getProvider('local').addProvider, null);
  });

  test('local declares no entryCta — a declared absence, not derived from capability', () => {
    assert.equal(getProvider('local').entryCta, null);
  });
});

describe('LIN-2010 provider identity registry — step 8 (beat 4)', () => {
  test('the declared landingCatalogue order is pinned as a literal (carried correction N2)', () => {
    // LIN-4649 removed the landing's providers strip, the one reader of
    // `landingCatalogue`. The getter stays (a close-out finding on LIN-4649 asks
    // whether to retire it); until then its declared order stays pinned as a
    // literal, never recomputed by the same sort a reader would use.
    const names = [...getAllProviders()]
      .filter((p) => p.landingCatalogue)
      .sort((a, b) => a.landingCatalogue.order - b.landingCatalogue.order)
      .map((p) => p.ui.displayName);
    assert.deepEqual(names, ['Linear', 'GitHub Issues', 'Jira', 'Local']);
  });

  test('the Settings add-row sequence is pinned (carried correction N3) — derived from barrel import order, otherwise unpinned', () => {
    // render-settings.test.js asserts presence of each row, never sequence.
    // The barrel's import order (lib/providers/index.js) is what determines
    // this order at runtime — nothing else pins it without this assertion.
    const html = renderSettingsPage('Acme', { urlKey: 'acme', workspaces: [], currentModel: 'x', availableModels: [] });
    const rows = [...html.matchAll(/data-testid="settings-provider-add-([a-z-]+)"/g)]
      .map((m) => m[1])
      .filter((name) => !name.startsWith('hint-') && !name.startsWith('btn'));
    // LIN-4705: Linear's add makes a separate workspace (`createsWorkspace`), so Sources lists no Linear row; a
    // Linear workspace is made from Add a workspace.
    assert.deepEqual(rows, ['github', 'jira']);
    assert.ok(!rows.includes('local'), 'local must never appear in the add-row set');
  });

  // LIN-4705 retired the new-workspace verb (`settings-provider-new-workspace-*`). Its replacement, the one pointer to
  // Add a workspace, is `settings-new-workspace-link`: still outside the `settings-provider-add-*` scrape prefix, so the
  // row-sequence pin above never counts it as a provider row.
  test('the Add a workspace pointer is not captured by the add-row scrape regex (LIN-2803, LIN-4705)', () => {
    const html = renderSettingsPage('Acme', { urlKey: 'acme', workspaces: [], currentModel: 'x', availableModels: [], githubEnabled: true });
    assert.match(html, /data-testid="settings-new-workspace-link"/, 'sanity: the pointer must actually render for this fixture');
    assert.doesNotMatch(html, /settings-provider-new-workspace-/, 'the retired verb is gone');
    const rows = [...html.matchAll(/data-testid="settings-provider-add-([a-z-]+)"/g)].map((m) => m[1]);
    assert.ok(!rows.some((name) => name.includes('new-workspace')), 'the pointer must never match the -add- scrape prefix');
  });
});
