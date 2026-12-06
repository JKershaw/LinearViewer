// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4658 (piece 2 of LIN-4647, plan-c2cefa3c): the one notice every page that draws tracker tasks renders from its
 * read's `cappedTiers` and `failedTiers` (lib/components/read-notice.js). Its words: which lists were cut, whether your
 * own open tasks are all there, what did not load, and what to do. A cut and a failure read differently, and the old
 * "results cap" sentence is gone.
 *
 * Each page's renderer is driven with a Jira workspace and an in-progress cut, so a page that stops drawing the notice
 * fails here; tests/e2e/jira-read-notice.spec.js drives the same pages through the server on a Jira fake past the cap.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4658-read-notice.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { renderReadNotice, readCutOf } from '../../lib/components/read-notice.js';
import { JiraProvider, JIRA_TIER_CAPS, JIRA_READ_TIERS } from '../../lib/providers/jira/index.js';
import { renderPage } from '../../lib/render.js';
import { renderSwipePage } from '../../lib/render-swipe.js';
import { renderSwimPage } from '../../lib/render-swim.js';
import { renderShipPage } from '../../lib/render-ship.js';
import { renderRoadmapPage } from '../../lib/render-roadmap.js';
import { renderSearchPage } from '../../lib/render-search.js';
import { renderDashboardAfterRefresh } from '../../lib/dashboard-refresh.js';

const jira = new JiraProvider({});
const JIRA_WS = { id: 'ws-j', name: 'Acme', urlKey: 'acme', provider: 'jira', bindings: [{ provider: 'jira', scope: 'https://acme.atlassian.net' }] };

/** The notice's text without tags, one line per sentence. */
const text = (html) => html.replace(/<[^>]+>/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');

describe('the limits the notice names are the read\'s own', () => {
  test('every pass name has a limit, and the provider carries them', () => {
    assert.deepEqual(Object.keys(JIRA_TIER_CAPS).sort(), [...JIRA_READ_TIERS].sort());
    assert.equal(jira.readTierCaps, JIRA_TIER_CAPS);
    assert.equal(JIRA_TIER_CAPS['in-progress'], 2000);
    assert.equal(JIRA_TIER_CAPS['to-do'], 200);
  });

  test('every pass name has its own words in the notice, never the fallback for an unknown list', () => {
    // The notice's labels (lib/components/read-notice.js LISTS) and the provider's names (JIRA_READ_TIERS) are two
    // spellings of one list; a pass added to the provider without a label would read "<name> list" on every page.
    for (const tier of JIRA_READ_TIERS) {
      const html = renderReadNotice({ truncated: true, cappedTiers: [], failedTiers: [tier], provider: jira });
      assert.doesNotMatch(html, new RegExp(`${tier} list`), `${tier} has no label of its own`);
    }
  });
});

describe('a cut and a failure read differently (witness: capped vs failed)', () => {
  test('a capped to-do list says it shows only the most recent 200; a failed one says it did not load and to reload', () => {
    const cut = text(renderReadNotice({ truncated: true, cappedTiers: ['to-do'], failedTiers: [], provider: jira }));
    const failed = text(renderReadNotice({ truncated: true, cappedTiers: [], failedTiers: ['to-do'], provider: jira }));
    assert.match(cut, /Cut short: this page shows only the 200 most recently updated to-do tasks\./);
    assert.match(cut, /Older ones are still in Jira\./);
    assert.doesNotMatch(cut, /didn’t load/);
    assert.match(failed, /The to-do tasks didn’t load, so some tasks are missing\. Reload to try again\./);
    assert.doesNotMatch(failed, /Cut short|most recently updated/);
    assert.notEqual(cut, failed);
  });

  test('the in-progress cut names its 2,000', () => {
    const html = renderReadNotice({ truncated: true, cappedTiers: ['in-progress'], failedTiers: [], provider: jira });
    assert.match(text(html), /the 2,000 most recently updated in-progress tasks/);
    assert.match(html, /data-capped="in-progress"/);
    assert.match(html, /data-failed=""/);
  });

  test('several lists are named in one sentence, each with its own limit; epics keep the first, not the newest', () => {
    const t = text(renderReadNotice({ truncated: true, cappedTiers: ['in-progress', 'done', 'epics'], failedTiers: [], provider: jira }));
    assert.match(t, /only the 2,000 most recently updated in-progress tasks, the 200 most recently updated done tasks and the first 500 epics\./);
  });

  test('the old "results cap" sentence is gone from every form of the notice', () => {
    for (const args of [
      { truncated: true },
      { truncated: true, failedTiers: null },
      { truncated: true, cappedTiers: ['in-progress'], failedTiers: [] },
      { truncated: true, cappedTiers: [], failedTiers: ['done'] },
    ]) {
      const html = renderReadNotice({ ...args, provider: jira });
      assert.ok(html.includes('data-testid="read-notice"'), JSON.stringify(args));
      assert.doesNotMatch(html, /results cap/);
    }
  });
});

describe('whether your own tasks are complete (witness: own tasks complete)', () => {
  test('with to-do capped and mine not capped, the notice says your own open tasks are all there', () => {
    const html = renderReadNotice({ truncated: true, cappedTiers: ['to-do'], failedTiers: [], provider: jira });
    assert.match(html, /data-testid="read-notice-mine">⚠ Your own open tasks are all here\.</);
  });

  test('mine capped: your own were cut too, with their limit', () => {
    const t = text(renderReadNotice({ truncated: true, cappedTiers: ['mine'], failedTiers: [], provider: jira }));
    assert.match(t, /Your own open tasks were cut too: only your 500 most recently updated are here\./);
    assert.doesNotMatch(t, /all here/);
  });

  test('mine failed: your tasks didn\'t load, and to reload', () => {
    const t = text(renderReadNotice({ truncated: true, cappedTiers: [], failedTiers: ['mine'], provider: jira }));
    assert.match(t, /Your own tasks didn’t load, so some of yours may be missing\./);
    assert.match(t, /Reload to try again\./);
    assert.doesNotMatch(t, /all here/);
  });

  test('a projects cut says some projects were not read, and your own tasks are all here except in those', () => {
    const t = text(renderReadNotice({ truncated: false, cappedTiers: ['projects'], failedTiers: [], provider: jira }));
    assert.match(t, /Some projects were not read \(only the first 500 were\), so tasks in the rest are missing\./);
    assert.match(t, /Your own open tasks are all here, except any in the projects that were not read\./);
  });

  test('a provider with no pass for your own tasks says nothing about them', () => {
    const linearLike = { ui: { displayName: 'Linear' } };
    const html = renderReadNotice({ truncated: true, cappedTiers: ['to-do'], failedTiers: [], provider: linearLike });
    assert.doesNotMatch(html, /read-notice-mine/);
    assert.match(text(html), /only the most recently updated to-do tasks/);
  });
});

describe('what the notice draws when nothing names the cut', () => {
  test('a whole read draws nothing', () => {
    assert.equal(renderReadNotice({ truncated: false, cappedTiers: [], failedTiers: [], provider: jira }), '');
    assert.equal(renderReadNotice(), '');
  });

  test('a source cut short with no reason (failedTiers null) draws its own sentence, never a silent page', () => {
    const html = renderReadNotice({ truncated: true, cappedTiers: [], failedTiers: null });
    assert.match(html, /data-testid="read-notice-unexplained"/);
    assert.match(text(html), /Some tasks may be missing: the tracker’s answer was cut short, so this page is incomplete\. Reload to try again\./);
  });

  test('a cut flag with both lists empty is never drawn as a whole read', () => {
    assert.match(renderReadNotice({ truncated: true, cappedTiers: [], failedTiers: [], provider: jira }), /read-notice-unexplained/);
  });
});

describe('more than one source: each sentence says which', () => {
  test('provider-named entries are grouped and prefixed with the source\'s name', () => {
    const t = text(renderReadNotice({ truncated: true, cappedTiers: ['jira:in-progress'], failedTiers: ['jira:done'] }));
    assert.match(t, /Jira: Cut short: this page shows only the 2,000 most recently updated in-progress tasks\./);
    assert.match(t, /Jira: The done tasks didn’t load/);
    assert.match(t, /Jira: Your own open tasks are all here\./);
  });

  test('names are escaped', () => {
    const html = renderReadNotice({ truncated: true, cappedTiers: ['<img src=x>'], failedTiers: [] });
    assert.doesNotMatch(html, /<img src=x>/);
  });
});

describe('readCutOf: what a page passes, picked off its read', () => {
  test('lists pass through; a truncated read with no failed list keeps null; an absent read is whole', () => {
    assert.deepEqual(readCutOf({ truncated: true, cappedTiers: ['in-progress'], failedTiers: [] }), { truncated: true, cappedTiers: ['in-progress'], failedTiers: [] });
    assert.deepEqual(readCutOf({ truncated: true }), { truncated: true, cappedTiers: [], failedTiers: null });
    assert.deepEqual(readCutOf(null), { truncated: false, cappedTiers: [], failedTiers: [] });
  });
});

describe('every page draws the one notice (witness: every page, at the renderer)', () => {
  const cut = { truncated: true, cappedTiers: ['in-progress'], failedTiers: [] };
  const frame = { urlKey: 'acme', workspaces: [JIRA_WS], workspace: JIRA_WS, deployInfo: {}, featureFlags: { roadmap: true, ship: true } };
  const pages = {
    Home: (o) => renderPage([], [], [], 'Acme', { isLanding: false, ...frame, ...o }),
    Backlog: (o) => renderPage([], [], [], 'Acme', { isLanding: false, pageMode: 'backlog', ...frame, ...o }),
    Swipe: (o) => renderSwipePage({ projectTrees: [], inProgressTrees: [], recentActivityTrees: [] }, { ...frame, ...o }),
    Swim: (o) => renderSwimPage({ projectTrees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'Acme' }, { ...frame, ...o }),
    Ship: (o) => renderShipPage({ projectTrees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'Acme' }, { ...frame, ...o }),
    Roadmap: (o) => renderRoadmapPage({ roadmapModel: {}, organizationName: 'Acme' }, { ...frame, ...o }),
    Search: (o) => renderSearchPage({ q: 'x', workspaceName: 'Acme', ...frame, ...o }),
  };
  for (const [name, render] of Object.entries(pages)) {
    test(`${name} draws exactly one notice naming in-progress, and none for a whole read`, () => {
      const html = render(cut);
      assert.equal(html.match(/data-testid="read-notice"/g)?.length, 1, `${name}: one notice`);
      assert.match(html, /data-capped="in-progress"/);
      assert.match(html, /the 2,000 most recently updated in-progress tasks/);
      assert.match(html, /Your own open tasks are all here\./);
      assert.doesNotMatch(render({ truncated: false, cappedTiers: [], failedTiers: [] }), /data-testid="read-notice"/, `${name}: whole read`);
    });
  }
});

describe('the post-401 re-render keeps the notice (witness: 401 re-render)', () => {
  test('renderDashboardAfterRefresh threads cappedTiers and failedTiers into renderPage, and the page draws them', async () => {
    let options = null;
    let html = null;
    const res = { send(body) { html = body; return this; } };
    await renderDashboardAfterRefresh({
      customPromptsStore: { list: async () => [] },
      getDeployInfo: () => ({}),
      fetchAndPrepareProjects: async () => ({
        trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'Acme', teams: [], selectedTeamId: null,
        showSource: false, truncated: true, cappedTiers: ['in-progress'], failedTiers: ['done'], stateIssues: [],
      }),
      orderIssuesForSwipe: () => [],
      renderPage: (trees, inProgressTrees, recentActivityTrees, organizationName, opts) => {
        options = opts;
        return renderPage(trees, inProgressTrees, recentActivityTrees, organizationName, { isLanding: false, ...opts });
      },
      getFeatureFlags: () => ({}),
      homeRowStates: async () => null,
      resolveRunControls: async () => ({ runControls: false, runSetup: false }),
      getProviderForWorkspace: () => ({ supports: () => false }),
    }, { workspace: JIRA_WS, session: { workspaces: [JIRA_WS] }, teamId: null, assigneeState: { selectedAssignee: 'all', resolvedAssigneeName: null }, openRouterSource: null, res });
    assert.deepEqual(options.cappedTiers, ['in-progress']);
    assert.deepEqual(options.failedTiers, ['done']);
    assert.equal(options.truncated, true);
    assert.match(html, /data-capped="in-progress" data-failed="done"/);
    assert.match(html, /The done tasks didn’t load/);
  });
});
