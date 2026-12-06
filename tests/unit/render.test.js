// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for render.js
 *
 * Run with: node --test tests/unit/render.test.js
 *
 * Tests the simplified 3-label system:
 * - preparing: Pre-implementation work
 * - blocked: Work stuck on external dependency
 * - bug: Investigating unexpected behavior
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { renderDisplayLabels, renderPage, renderDetailsContent } from '../../lib/render.js';
import { PERIODICALS_PROJECT_ID, NO_PROJECT_ID, buildInProgressForest } from '../../lib/tree.js';
import { testMockPeriodicalsTree } from '../fixtures/periodicals-tree.js';
// Side-effect import: the Linear provider self-registers on load, so getProvider
// ('linear') (used by the add-task link) resolves in this unit-test context.
import '../../lib/providers/linear/index.js';
import { linearProvider } from '../../lib/providers/linear/index.js';
import { registerProvider } from '../../lib/providers/registry.js';
// Side-effect imports (LIN-1973 F2): self-register Local/GitHub/
// Jira so the "+ Add task across real providers" describe block below can
// resolve them by name through getProviderForWorkspace, same as Linear above.
import '../../lib/providers/local/index.js';
import '../../lib/providers/github/index.js';
import { ProviderInterface } from '../../lib/providers/interface.js';
import '../../lib/providers/jira/index.js';
import { holdClock } from '../fixtures/form-nonce-normalise.js';

// LIN-4119: the project sections are the backlog page's. A test that asserts them renders through this, which is
// renderPage in backlog page mode (Home renders no project sections from S3a-3 on).
const renderBacklogPage = (projectTrees, inProgressTrees, recentActivityTrees, organizationName, options = {}) =>
  renderPage(projectTrees, inProgressTrees, recentActivityTrees, organizationName, { ...options, pageMode: 'backlog' });

// =============================================================================
// renderDisplayLabels Tests
// =============================================================================
//
// `renderDisplayLabels` is still live (Home's Details metadata, the periodicals
// path). These cases were lost when the dead `renderLabels` combiner was removed
// (LIN-2944 P1 addendum 7); restored unchanged against `renderDisplayLabels`.

describe('renderDisplayLabels', () => {
  test('renders regular label as plain text', () => {
    const issue = {
      id: 'issue-1',
      labels: { nodes: [{ name: 'feature' }] },
      state: { type: 'completed' }
    };
    assert.strictEqual(renderDisplayLabels(issue), 'feature');
  });

  test('renders multiple regular labels comma-separated', () => {
    const issue = {
      id: 'issue-1',
      labels: { nodes: [{ name: 'feature' }, { name: 'priority' }] },
      state: { type: 'completed' }
    };
    const result = renderDisplayLabels(issue);
    assert.ok(result.includes('feature'));
    assert.ok(result.includes('priority'));
    assert.strictEqual(result, 'feature, priority');
  });

  test('returns empty string for no labels', () => {
    const issue = {
      id: 'issue-1',
      labels: { nodes: [] },
      state: { type: 'completed' }
    };
    assert.strictEqual(renderDisplayLabels(issue), '');
  });

  test('handles missing labels gracefully', () => {
    const issue = {
      id: 'issue-1',
      labels: null,
      state: { type: 'completed' }
    };
    assert.strictEqual(renderDisplayLabels(issue), '');
  });

  test('handles an empty labels object', () => {
    const issue = {
      id: 'issue-undef',
      labels: {},
      state: { type: 'completed' }
    };
    assert.strictEqual(renderDisplayLabels(issue), '');
  });

  test('escapes HTML in label names', () => {
    const issue = {
      id: 'issue-xss',
      labels: { nodes: [{ name: '<script>alert("xss")</script>' }] },
      state: { type: 'completed' }
    };
    const result = renderDisplayLabels(issue);
    assert.ok(!result.includes('<script>'));
    assert.ok(result.includes('&lt;script&gt;'));
  });
});

// =============================================================================
// renderPage Description Tests (LIN-151)
// =============================================================================

describe('renderPage description rendering', () => {
  // Helper to create minimal project tree structure
  function createProjectTree(issue) {
    return {
      project: {
        id: 'project-1',
        name: 'Test Project',
        content: null,
        url: null
      },
      incomplete: [{
        issue,
        children: [],
        depth: 0
      }],
      completed: [],
      completedCount: 0
    };
  }

  describe('--- delimited blocks in descriptions (LIN-151)', () => {
    const issueWithDashBlock = {
      id: 'issue-dash',
      title: 'Issue with dashes',
      description: 'Some intro\n---\nContent between dashes\n---\nMore text',
      state: { type: 'started' },
      labels: { nodes: [] },
      url: 'https://linear.app/test'
    };

    test('renders --- blocks as prompt container on landing page', () => {
      const projectTree = createProjectTree(issueWithDashBlock);
      const result = renderPage([projectTree], [], [], 'Test', { isLanding: true });

      // Should have prompt-container with "Setup Prompt" for landing page
      assert.ok(result.includes('prompt-container'), 'Landing page should render prompt container');
      assert.ok(result.includes('Setup Prompt'), 'Landing page should show "Setup Prompt" name');
    });

    test('does NOT render --- blocks as prompt container for authenticated users', () => {
      // LIN-442: the authenticated dashboard defers the detail block to a lazy
      // per-issue fetch, so the description renders via renderDetailsContent (the
      // /api/detail payload), not inline in renderPage.
      const detail = renderDetailsContent(issueWithDashBlock, { isLanding: false, urlKey: 'test' });

      // Should NOT have the "Setup Prompt" container that comes from --- blocks
      // (There may be other prompt-containers for the interactive prompt UI)
      assert.ok(!detail.includes('Setup Prompt'), 'Authenticated view should NOT render "Setup Prompt"');

      // The description text should be rendered as plain text
      assert.ok(detail.includes('Some intro'), 'Description intro should be visible');
    });

    test('renders description with --- as plain text for authenticated users', () => {
      const issueWithHorizontalRule = {
        id: 'issue-hr',
        title: 'Issue with markdown HR',
        description: 'Above the line\n---\nBelow the line\n---\nEnd',
        state: { type: 'started' },
        labels: { nodes: [] },
        url: 'https://linear.app/test'
      };

      const projectTree = createProjectTree(issueWithHorizontalRule);
      const result = renderBacklogPage([projectTree], [], [], 'Test', { isLanding: false, urlKey: 'ws' });

      // Should render as plain text, not as a prompt
      assert.ok(!result.includes('class="prompt-container"') ||
                !result.includes('Setup Prompt'),
                'Should not render --- content as Setup Prompt');
    });
  });
});

// =============================================================================
// Lazy detail rendering (LIN-442)
//
// The authenticated dashboard ships collapsed lines only: renderNode emits an
// empty, lazy `.details` wrapper and the client fetches the rendered block from
// /api/detail on first expand. The landing page (no fetch route) stays inline.
// =============================================================================

describe('lazy detail rendering (LIN-442)', () => {
  const heavyIssue = {
    id: 'issue-heavy',
    identifier: 'TEST-9',
    title: 'Heavy issue',
    description: 'A long description that used to be serialized inline on every load',
    state: { type: 'started' },
    estimate: 5,
    labels: { nodes: [] },
    url: 'https://linear.app/test/issue/TEST-9'
  };
  function tree(issue) {
    return {
      project: { id: 'project-1', name: 'Test Project', content: null, url: null },
      incomplete: [{ issue, children: [], depth: 0 }],
      completed: [],
      completedCount: 0
    };
  }

  test('authenticated dashboard emits an empty lazy wrapper, not inline detail', () => {
    const result = renderBacklogPage([tree(heavyIssue)], [], [], 'Test', { isLanding: false, urlKey: 'ws' });

    // The wrapper is present and flagged lazy, carrying the keys the client fetch needs.
    assert.ok(result.includes('data-lazy="1"'), 'emits a lazy details wrapper');
    assert.ok(result.includes('data-details-for="issue-heavy"'), 'wrapper keyed by issue id');
    assert.ok(result.includes('data-url-key="ws"'), 'wrapper carries urlKey for the fetch');

    // The heavy inline content must NOT be in the page payload anymore.
    assert.ok(!result.includes('A long description'), 'description is deferred, not inline');
    assert.ok(!result.includes('data-toggle="comments"'), 'comments shell is deferred');
    assert.ok(!result.includes('data-toggle="details"'), 'Details sub-toggle is deferred');
  });

  test('landing page still renders detail inline (no lazy wrapper, no fetch route)', () => {
    const result = renderPage([tree(heavyIssue)], [], [], 'Test', { isLanding: true });

    assert.ok(!result.includes('data-lazy'), 'no lazy wrapper on landing');
    assert.ok(result.includes('A long description'), 'description rendered inline for landing');
  });

  test('renderDetailsContent returns the inner block the route serves', () => {
    const detail = renderDetailsContent(heavyIssue, { isLanding: false, urlKey: 'ws' });
    assert.ok(detail.includes('A long description'), 'description present in detail content');
    assert.ok(detail.includes('data-toggle="comments"'), 'comments shell present in detail content');
    assert.ok(!detail.startsWith('<div class="details'), 'returns inner content, not the wrapper');
  });
});

// =============================================================================
// Tree-row status routed through the shared status primitive (LIN-850)
//
// The project-tree row status glyph moved off a hand-rolled `.state` span onto
// the shared `renderStatusPill` bare variant. It must render box-less (no pill
// chrome — the LIN-782 lock) while preserving the data-status / aria-label
// contract and the backlog ◌ glyph.
// =============================================================================

describe('tree-row status primitive (LIN-850)', () => {
  function tree(issue) {
    return {
      project: { id: 'project-1', name: 'Test Project', content: null, url: null },
      incomplete: [{ issue, children: [], depth: 0 }],
      completed: [],
      completedCount: 0
    };
  }

  test('status glyph is the bare status-pill, preserving data-status + aria-label', () => {
    const issue = { id: 'i-started', title: 'A started task', state: { type: 'started' }, labels: { nodes: [] } };
    const result = renderPage([tree(issue)], [], [], 'Test', { isLanding: true });
    // Routed through the shared primitive as the box-less bare variant…
    assert.match(result, /<span class="status-pill status-pill--in-progress status-pill--bare"[^>]*>/);
    // …carrying the llms.txt selector contract + a11y label…
    assert.match(result, /status-pill--bare" data-status="in-progress" aria-label="Status: In Progress"/);
    // …and the state glyph in the char slot.
    assert.match(result, /status-pill__char">◐<\/span>/);
    // The legacy hand-rolled `.state` span is gone from tree rows.
    assert.ok(!result.includes('<span class="state in-progress"'), 'no legacy .state span on tree rows');
  });

  test('backlog rows keep the ◌ glyph (not the pill default ○)', () => {
    const issue = { id: 'i-backlog', title: 'A backlog task', state: { type: 'backlog' }, labels: { nodes: [] } };
    const result = renderPage([tree(issue)], [], [], 'Test', { isLanding: true });
    assert.match(result, /status-pill--backlog status-pill--bare" data-status="backlog" aria-label="Status: Backlog"/);
    assert.match(result, /status-pill--bare"[^>]*><span class="status-pill__char">◌<\/span>/);
  });
});

// =============================================================================
// Keyboard-operable expandable rows (LIN-566)
//
// The shared `.line.expandable` primitive must be a real control: role=button,
// tabindex=0, and aria-expanded so keyboard/SR users can expand it. This is the
// markup half of the fix (the toggleItem aria sync + keydown handler is client
// behaviour, covered by the e2e landing focus-order probe).
// =============================================================================

describe('expandable row accessibility markup (LIN-566)', () => {
  const expandableIssue = {
    id: 'issue-a11y',
    identifier: 'TEST-566',
    title: 'A row with details to expand',
    description: 'Some description so the row is expandable',
    state: { type: 'started' },
    labels: { nodes: [] },
    url: 'https://linear.app/test/issue/TEST-566'
  };
  function tree(issue) {
    return {
      project: { id: 'project-1', name: 'Test Project', content: null, url: null },
      incomplete: [{ issue, children: [], depth: 0 }],
      completed: [],
      completedCount: 0
    };
  }

  test('expandable rows are keyboard-operable controls (role/tabindex/aria-expanded)', () => {
    const result = renderPage([tree(expandableIssue)], [], [], 'Test', { isLanding: true });
    const lineMatch = result.match(/<div class="line[^"]*expandable[^"]*"[^>]*>/);
    assert.ok(lineMatch, 'an expandable line row is present');
    const line = lineMatch[0];
    assert.ok(line.includes('role="button"'), 'expandable row has role=button');
    assert.ok(line.includes('tabindex="0"'), 'expandable row is focusable');
    assert.ok(line.includes('aria-expanded="false"'), 'expandable row starts not-expanded');
  });

  test('non-expandable rows are not made focusable controls', () => {
    const bareIssue = {
      id: 'issue-bare',
      title: 'Nothing to expand',
      state: { type: 'started' },
      labels: { nodes: [] }
    };
    const result = renderPage([tree(bareIssue)], [], [], 'Test', { isLanding: true });
    const lineMatch = result.match(/<div class="line(?![^"]*expandable)[^"]*"[^>]*>/);
    assert.ok(lineMatch, 'a non-expandable line row is present');
    assert.ok(!lineMatch[0].includes('role="button"'), 'non-expandable row is not a button control');
    assert.ok(!lineMatch[0].includes('tabindex'), 'non-expandable row is not focusable');
  });

  test('periodical rows are keyboard-operable controls', () => {
    const result = renderBacklogPage([testMockPeriodicalsTree], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace'
    });
    const lineMatch = result.match(/<div class="line expandable"[^>]*data-status="periodical"?[^>]*>|<div class="line expandable"[^>]*>/);
    assert.ok(lineMatch, 'a periodical expandable row is present');
    assert.ok(lineMatch[0].includes('role="button"'), 'periodical row has role=button');
    assert.ok(lineMatch[0].includes('tabindex="0"'), 'periodical row is focusable');
    assert.ok(lineMatch[0].includes('aria-expanded="false"'), 'periodical row starts not-expanded');
  });

  // LIN-1279: the "Mint + Autopilot" action is a SECOND container on each
  // periodical row. LIN-3849: it is a key tool, so it always renders (it was
  // gated behind the per-user `proxy` flag); only the Dispatch disclosure is a
  // run control and needs `runControls` (the periodicals' Dispatch was ungated
  // before).
  test('no flags: both containers render but neither offers Dispatch', () => {
    const result = renderBacklogPage([testMockPeriodicalsTree], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace',
      featureFlags: {}
    });
    assert.ok(result.includes('data-kind="periodical"'), 'plain Mint container renders');
    assert.ok(result.includes('+ Autopilot'), 'the "+ Autopilot" affordance renders with no flag set');
    assert.ok(result.includes('data-proxy-force="true"'), 'the variant forces proxy context on');
    assert.ok(!result.includes('dispatch-disclosure-placeholder'), 'no Dispatch for a viewer without run controls');
  });

  test('run controls: Dispatch renders on both containers', () => {
    const result = renderBacklogPage([testMockPeriodicalsTree], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace',
      featureFlags: { runControls: true }
    });
    assert.ok(result.includes('periodical-options-'), 'plain Mint options panel renders');
    assert.ok(result.includes('periodical-autopilot-options-'), 'autopilot options panel renders');
    assert.ok(result.includes('+ Autopilot'), 'the "+ Autopilot" affordance is labelled');
    // The variant carries the kickoff-endpoint tail (HTML-escaped in the container).
    assert.ok(result.includes('/api/proxy/autopilot/kickoff'), 'the variant prompt names the kickoff endpoint');
  });
});

// =============================================================================
// Add-task link guard for synthetic project ids (LIN-341)
// =============================================================================

describe('add-task link guard (LIN-341)', () => {
  function projectTreeWithId(id, name) {
    return {
      project: { id, name, content: null, url: null },
      incomplete: [{
        issue: { id: `${id}-issue`, title: 'A task', state: { type: 'started' }, labels: { nodes: [] } },
        children: [],
        depth: 0
      }],
      completed: [],
      completedCount: 0
    };
  }

  test('real project id renders the "+ Add task" link', () => {
    const result = renderBacklogPage([projectTreeWithId('real-project', 'Real')], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace'
    });
    // LIN-1553/LIN-1973: Linear derives ui.inlineCreate (session-auth
    // createIssue), so a real project links to the dedicated /task/new page
    // instead of the external deep-link (and, before this landing, an inline
    // form). Assert the create affordance via its stable container testid and
    // that it points at the drill-down page, not an inline form.
    assert.ok(result.includes('data-testid="create-task"'), 'real project should have create-task affordance');
    assert.ok(result.includes('data-testid="create-task-trigger"'), 'renders a link, not an inline form');
    assert.ok(/href="\/workspace\/test-workspace\/task\/new\?projectId=real-project"/.test(result), 'links to the dedicated create page, carrying the project id');
    assert.ok(!result.includes('data-testid="create-task-form"'), 'the inline create form is gone (LIN-1973)');
  });

  test('__no_project__ suppresses the add-task link (latent bug fixed)', () => {
    const result = renderBacklogPage([projectTreeWithId(NO_PROJECT_ID, 'No Project')], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace'
    });
    assert.ok(!result.includes('data-testid="create-task"'), 'no-project should NOT have create-task affordance');
  });

  test('__periodicals__ suppresses the add-task link', () => {
    const result = renderBacklogPage([testMockPeriodicalsTree], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace'
    });
    assert.ok(!result.includes('data-testid="create-task"'), 'periodicals should NOT have create-task affordance');
  });

  // LIN-1973 review F2: the prior pin only checked the `create-task-form`
  // TESTID was gone, which is weaker than the ticket's test plan asked for
  // ("a test asserting the old inline-form markup classes are fully
  // absent"). Pin every CSS class/attribute the removed `renderInlineCreateForm`
  // (LIN-1553, `lib/render.js` @ be218338) emitted, by exact string — a class
  // name reintroduced anywhere on the page (not just the create-task testid)
  // must fail this test.
  test('every removed inline-create-form CSS class/attribute is absent, not just its testid (F2)', () => {
    const result = renderBacklogPage([projectTreeWithId('real-project', 'Real')], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace'
    });
    const removedMarkers = [
      'inline-issue"', 'inline-issue-trigger', 'inline-issue-form', 'inline-issue-submit',
      'inline-issue-status', 'inline-field"', 'inline-field-label', 'inline-field-input',
      'inline-field-textarea', 'inline-field-actions', 'data-inline-create', 'data-inline-status',
      'create-task-toggle', 'create-task-title', 'create-task-description', 'create-task-teamId',
      'create-task-projectId', 'create-task-priority', 'create-task-stateId', 'create-task-submit',
    ];
    for (const marker of removedMarkers) {
      assert.ok(!result.includes(marker), `removed inline-create marker "${marker}" must not appear anywhere in the page`);
    }
  });
});

// =============================================================================
// "+ Add task" per real provider (LIN-1973 review F2): the guard block above
// only exercised Linear (via getProviderForWorkspace's no-match fallback) and
// a generic stub (further below); this pins the affordance — and which of the
// two branches it takes — against every REAL in-tree provider that ships one.
// =============================================================================

describe('"+ Add task" across real providers (LIN-1973 F2)', () => {
  function projectTreeWithId(id, name) {
    return {
      project: { id, name, content: null, url: null },
      incomplete: [{
        issue: { id: `${id}-issue`, title: 'A task', state: { type: 'started' }, labels: { nodes: [] } },
        children: [],
        depth: 0
      }],
      completed: [],
      completedCount: 0
    };
  }

  function renderForProvider(providerName) {
    return renderBacklogPage([projectTreeWithId('real-project', 'Real')], [], [], 'Test', {
      isLanding: false,
      urlKey: 'ws',
      workspaces: [{ id: 'w1', name: 'WS', urlKey: 'ws', provider: providerName }],
      workspace: { id: 'w1', name: 'WS', urlKey: 'ws', provider: providerName }
    });
  }

  test('Linear (ui.inlineCreate: createIssue implemented) — links to the dedicated /task/new page', () => {
    const result = renderForProvider('linear');
    assert.ok(result.includes('data-testid="create-task-trigger"'));
    assert.ok(/href="\/workspace\/ws\/task\/new\?projectId=real-project"/.test(result));
  });

  test('Local (ui.inlineCreate: createIssue implemented) — links to the dedicated /task/new page', () => {
    const result = renderForProvider('local');
    assert.ok(result.includes('data-testid="create-task-trigger"'));
    assert.ok(/href="\/workspace\/ws\/task\/new\?projectId=real-project"/.test(result));
  });

  test('GitHub (ui.inlineCreate: createIssue implemented) — links to the dedicated /task/new page', () => {
    const result = renderForProvider('github');
    assert.ok(result.includes('data-testid="create-task-trigger"'));
    assert.ok(/href="\/workspace\/ws\/task\/new\?projectId=real-project"/.test(result));
  });

  test('a read-only provider (no createIssue, no getCreateTaskUrl) — no "+ Add task" affordance at all', () => {
    const readOnly = new ProviderInterface();
    readOnly.name = 'read-only-tracker';
    registerProvider(readOnly);
    const result = renderForProvider('read-only-tracker');
    assert.ok(!result.includes('data-testid="create-task"'), 'no in-app create');
    assert.ok(!result.includes('data-action="create-task"'), 'no external deep-link either');
  });

  // LIN-4451: Jira implements createIssue, so it takes the same in-app path as Linear. The
  // external create dialog is retired as the create action; the deep-link override remains
  // only as the `ui.write` gate, which is not rendered as a link when `inlineCreate` is true.
  test('Jira (createIssue implemented, LIN-4451) — links to the in-app /task/new page, not the external create dialog', () => {
    const result = renderForProvider('jira');
    assert.ok(result.includes('data-testid="create-task-trigger"'), 'Jira gets the in-app create page');
    assert.ok(/href="\/workspace\/ws\/task\/new\?projectId=real-project"/.test(result));
    assert.ok(!result.includes('data-action="create-task"'), 'the external deep link is retired as the create action');
  });
});

// =============================================================================
// External deep-link branch byte-identity (LIN-1973 review F2): the
// landing comment for PR #1101 claimed this was pinned by a diff-equality
// check that did not actually exist. This is that pin — any edit to the
// `ui.write` branch below must be a deliberate, reviewed change, not a silent
// side effect of touching the neighbouring `ui.inlineCreate` branch this
// session added. Jira took this branch until LIN-4451 gave it createIssue; no
// in-tree provider takes it now, so the pin guards the branch's text only.
// =============================================================================

describe('External deep-link branch stays byte-identical (LIN-1973 F2)', () => {
  test('the `else if (isRealProject && ui.write)` branch in lib/render.js is pinned verbatim', async () => {
    const fs = await import('node:fs/promises');
    const src = await fs.readFile(new URL('../../lib/render.js', import.meta.url), 'utf8');
    const match = src.match(/ {2}\} else if \(isRealProject && ui\.write\) \{\n( {4}addTaskLink = `.*`\n)( {2}\})/);
    assert.ok(match, 'the Jira/external-deep-link branch must still exist, unchanged in shape');
    assert.strictEqual(
      match[1],
      '    addTaskLink = `<div class="add-task-link"><a href="${createTaskProvider.getCreateTaskUrl(urlKey, project.id)}" target="_blank" class="detail-link" data-action="create-task">+ Add task</a></div>`\n'
    );
  });
});

// =============================================================================
// In-Progress subtask project tag (LIN-903)
// =============================================================================
// A parented in-progress subtask with its own, DIFFERENT project stays nested
// under its parent in the feed and shows that project as an inline tag ("project
// acts as a tag, not a group"). End-to-end through buildInProgressForest → renderPage.

describe('in-progress subtask project tag (LIN-903)', () => {
  const projects = [
    { id: 'proj-1', name: 'Project One', sortOrder: 1 },
    { id: 'proj-2', name: 'Project Two', sortOrder: 2 }
  ];
  const mk = (o) => ({ createdAt: '2020-01-01T00:00:00.000Z', labels: { nodes: [] }, ...o });

  test('nested subtask with a differing project renders its own project as a tag', () => {
    const parent = mk({ id: 'parent', title: 'Parent', project: { id: 'proj-1' }, state: { name: 'In Progress', type: 'started' } });
    const child = mk({ id: 'child', title: 'Child', project: { id: 'proj-2' }, parent: { id: 'parent' }, state: { name: 'In Progress', type: 'started' } });

    const trees = buildInProgressForest([parent, child], projects);
    const result = renderPage([], trees, [], 'Test', { isLanding: true });

    // The child row (depth 1) carries the differing project as an inline tag.
    const childLine = result.match(/<div class="line[^"]*"[^>]*data-id="child"[^>]*>[\s\S]*?<\/div>/);
    assert.ok(childLine, 'child row is present');
    assert.ok(childLine[0].includes('<span class="in-progress-project">Project Two</span>'),
      'nested subtask shows its own project as a tag');
    assert.strictEqual(childLine[0].includes('data-depth="1"'), true, 'child renders nested at depth 1');
  });

  test('a subtask sharing the parent project renders no tag', () => {
    const parent = mk({ id: 'parent', title: 'Parent', project: { id: 'proj-1' }, state: { name: 'In Progress', type: 'started' } });
    const child = mk({ id: 'child', title: 'Child', project: { id: 'proj-1' }, parent: { id: 'parent' }, state: { name: 'In Progress', type: 'started' } });

    const trees = buildInProgressForest([parent, child], projects);
    const result = renderPage([], trees, [], 'Test', { isLanding: true });

    const childLine = result.match(/<div class="line[^"]*"[^>]*data-id="child"[^>]*>[\s\S]*?<\/div>/);
    assert.ok(childLine, 'child row is present');
    assert.ok(!childLine[0].includes('in-progress-project'), 'same-project subtask has no tag');
  });
});

// =============================================================================
// Projects-page section-primitive adoption (LIN-979)
// =============================================================================
// Characterization pins for the container/section-primitive adoption pass.
//
// ADOPTED: the top-level Projects region is now composed via `renderSection`
// (was a hand-rolled bare `<section role="region">`). The INTENDED, documented
// diff is that it now carries the shared `.section` class; the load-bearing
// contract — the `role="region"` + `aria-label="Projects"` selector that
// `/llms.txt` (line 32) and consumers depend on — is preserved byte-for-byte.
//
// DELIBERATELY NOT ADOPTED: the in-progress and recent-activity regions are
// bespoke-for-reason — their `.running-header` / `.up-next-header`
// are click-to-collapse controls (app.js), not section headings, and their
// `.tree` bodies are the collapse targets. `renderSection` models a heading +
// body, not a collapse control, so a swap would break the collapse wiring and
// the CSS/JS class hooks. These pins prove they were left intact.
describe('projects-page section-primitive adoption (LIN-979)', () => {
  const mk = (o) => ({ createdAt: '2020-01-01T00:00:00.000Z', labels: { nodes: [] }, ...o });
  const projectTree = {
    project: { id: 'proj-1', name: 'Test Project', content: null, url: null },
    incomplete: [{ issue: mk({ id: 'i1', identifier: 'T-1', title: 'One', state: { type: 'started' } }), children: [], depth: 0 }],
    completed: [],
    completedCount: 0
  };

  test('Projects region composes renderSection while preserving the role/aria-label selector contract', () => {
    const result = renderPage([projectTree], [], [], 'Test', { isLanding: true });
    // Adopted primitive: the shared `.section` chrome now wraps the region...
    assert.match(result, /<section class="section" role="region" aria-label="Projects">/,
      'Projects region is composed via renderSection (carries .section)');
    // ...and the /llms.txt selector contract is intact (role + aria-label).
    assert.ok(result.includes('role="region" aria-label="Projects"'),
      'role="region" aria-label="Projects" preserved for /llms.txt + consumers');
    // No hand-rolled classless `<section role="region"` remains for Projects.
    assert.ok(!/<section role="region" aria-label="Projects">/.test(result),
      'the old hand-rolled bare <section> is gone');
  });

  test('the Running and recently moved region is left bespoke (collapse control, not renderSection)', () => {
    const trees = buildInProgressForest(
      [mk({ id: 'p', title: 'P', project: { id: 'proj-1' }, state: { name: 'In Progress', type: 'started' } })],
      [{ id: 'proj-1', name: 'Test Project', sortOrder: 1 }]
    );
    const recent = [{ projectName: 'Test Project', roots: [
      { issue: mk({ id: 'r1', identifier: 'T-2', title: 'Shipped', state: { name: 'Done', type: 'completed' }, completedAt: '2020-02-01T00:00:00.000Z' }), children: [], depth: 0, projectName: 'Test Project' }
    ] }];
    const result = renderPage([projectTree], trees, recent, 'Test', { isLanding: true });

    // Deliberately untouched: still a hand-rolled <div> region with a collapse
    // control + .tree body — NOT wrapped in .section. LIN-4113: the recent rows are
    // a block inside this region (no separate section any more).
    assert.ok(result.includes('<div class="running-section" role="region" aria-label="Running and recently moved" data-testid="running-section">'),
      'running region kept as a bespoke collapsible <div>');
    assert.ok(result.includes('<div class="running-header" data-testid="running-header">'),
      'running collapse control (header) intact');
    assert.ok(result.includes('<div class="running-recent" data-testid="running-recent">'),
      'recent block sits inside the running region');
    assert.ok(!result.includes('recent-activity-section'),
      'the old recent-activity section is gone');
    assert.ok(!/<section class="section"[^>]*aria-label="Running and recently moved"/.test(result),
      'running region was NOT force-fitted onto renderSection');
  });
});

// =============================================================================
// Periodicals group rendering (LIN-341)
// =============================================================================

describe('Periodicals group rendering (LIN-341)', () => {
  test('renders the synthetic group with the periodicals colour hook', () => {
    const result = renderBacklogPage([testMockPeriodicalsTree], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace'
    });
    assert.ok(result.includes('data-project-type="periodicals"'), 'has data-project-type hook');
    assert.ok(result.includes(`data-id="${PERIODICALS_PROJECT_ID}"`), 'has synthetic project id');
    assert.ok(result.includes('Documentation Review'), 'shows the Documentation Review row');
  });

  test('the row is dispatchable with kind=periodical and no Linear link', () => {
    const result = renderBacklogPage([testMockPeriodicalsTree], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace',
      featureFlags: { runControls: true }
    });
    assert.ok(result.includes('data-kind="periodical"'), 'dispatch container tagged kind=periodical');
    // LIN-1137: the server now renders a placeholder div instead of the dispatch
    // buttons directly; initDispatchDisclosures() replaces it client-side.
    assert.ok(result.includes('dispatch-disclosure-placeholder'), 'has a dispatch disclosure placeholder');
    // Synthetic rows are not Linear issues: no \"View in Linear\" link.
    assert.ok(!result.includes('View in Linear'), 'no View in Linear link for periodicals');
  });

  test('flag-off parity: omitting the group yields no periodicals markup', () => {
    const result = renderBacklogPage([], [], [], 'Test', {
      isLanding: false,
      urlKey: 'test-workspace'
    });
    assert.ok(!result.includes('data-project-type="periodicals"'), 'no periodicals hook when group absent');
    assert.ok(!result.includes('data-kind="periodical"'), 'no periodical dispatch when group absent');
  });
});

// =============================================================================
// Capability-aware rendering (LIN-177 S3)
//
// Rendering reads the active workspace's provider `ui` capability surface
// (write/comments/estimates/displayName) instead of hard-coding Linear. These
// permutations register a stub provider and assert each gate independently.
// =============================================================================

describe('capability-aware rendering (LIN-177 S3)', () => {
  // A project + one issue carrying every detail the gates touch: a url (View-in
  // link), an estimate (estimates gate), state (so it renders details).
  function stubTree() {
    return {
      project: { id: 'p1', name: 'Proj', content: null, url: 'https://stub.example/projects/p1' },
      incomplete: [{
        issue: {
          id: 'i1',
          identifier: 'STB-1',
          title: 'A task',
          state: { type: 'started' },
          url: 'https://stub.example/issue/STB-1',
          estimate: 3,
          labels: { nodes: [] }
        },
        children: [],
        depth: 0
      }],
      completed: [],
      completedCount: 0
    };
  }

  // Register a stub provider with a fully controllable `ui` surface. Each call
  // uses a fresh name so permutations don't clobber one another (the registry
  // is module-global and last-write-wins).
  let stubSeq = 0;
  function makeStubProvider(ui) {
    const name = `stub-${stubSeq++}`;
    const provider = {
      name,
      ui: { write: true, comments: true, estimates: true, subtasks: true, displayName: 'Stub Tracker', ...ui },
      getCreateTaskUrl: (urlKey, projectId) => `https://stub.example/${urlKey}/new?project=${projectId}`
    };
    registerProvider(provider);
    return provider;
  }
  function renderWithProviderUi(ui) {
    const provider = makeStubProvider(ui);
    return renderBacklogPage([stubTree()], [], [], 'Test', {
      isLanding: false,
      urlKey: 'ws',
      workspaces: [{ id: 'w1', name: 'WS', urlKey: 'ws', provider: provider.name }],
      workspace: { id: 'w1', name: 'WS', urlKey: 'ws', provider: provider.name }
    });
  }
  // LIN-442: detail content (comments toggle, estimate, View-in link) is now
  // served by the lazy /api/detail surface, i.e. renderDetailsContent — so the
  // detail-scoped capability gates are asserted there rather than in renderPage.
  function detailContentWithProviderUi(ui) {
    const provider = makeStubProvider(ui);
    return renderDetailsContent(stubTree().incomplete[0].issue, {
      isLanding: false,
      urlKey: 'ws',
      provider
    });
  }

  test('displayName drives "View in {provider}" links, never hard-codes Linear', () => {
    const result = renderWithProviderUi({ displayName: 'Stub Tracker' });
    assert.ok(result.includes('View in Stub Tracker →'), 'uses provider displayName');
    assert.ok(!result.includes('View in Linear'), 'no hard-coded Linear text');
  });

  test('write=true shows "+ Add task" with the provider-resolved create URL', () => {
    const result = renderWithProviderUi({ write: true });
    assert.ok(result.includes('data-action="create-task"'), 'add-task link present');
    assert.ok(result.includes('https://stub.example/ws/new?project=p1'), 'create URL comes from the active provider, not a pinned Linear lookup');
    assert.ok(!result.includes('linear.app/'), 'does not fall back to a Linear URL');
  });

  test('write=false hides "+ Add task"', () => {
    const result = renderWithProviderUi({ write: false });
    assert.ok(!result.includes('data-action="create-task"'), 'add-task link suppressed when write is unavailable');
  });

  test('comments=true shows the Comments toggle; comments=false hides it', () => {
    assert.ok(detailContentWithProviderUi({ comments: true }).includes('data-toggle="comments"'), 'comments toggle shown');
    assert.ok(!detailContentWithProviderUi({ comments: false }).includes('data-toggle="comments"'), 'comments toggle hidden');
  });

  test('estimates=true shows "N pts"; estimates=false hides it', () => {
    assert.ok(detailContentWithProviderUi({ estimates: true }).includes('3 pts'), 'estimate shown');
    assert.ok(!detailContentWithProviderUi({ estimates: false }).includes('3 pts'), 'estimate hidden');
  });

  // ---------------------------------------------------------------------------
  // Attachments gallery (LIN-652) — capability-gated, /api/image-relayed.
  // ---------------------------------------------------------------------------
  // An issue carrying a formal image attachment + a markdown image in the
  // description + a markdown image in a comment, so the gallery aggregates all
  // three sources.
  function issueWithImages() {
    return {
      id: 'i1',
      identifier: 'STB-1',
      title: 'A task',
      state: { type: 'started' },
      url: 'https://stub.example/issue/STB-1',
      description: 'See ![desc shot](https://uploads.linear.app/desc.png)',
      attachments: { nodes: [{ id: 'a1', title: 'Formal', url: 'https://cdn.linear.app/formal.jpg' }] },
      comments: { nodes: [{ id: 'c1', body: '![from comment](https://uploads.linear.app/c.gif)' }] },
      labels: { nodes: [] },
    };
  }
  function detailWithImages(ui) {
    const provider = makeStubProvider(ui);
    return renderDetailsContent(issueWithImages(), { isLanding: false, urlKey: 'ws', provider });
  }

  test('attachments=true shows the gallery; attachments=false hides it', () => {
    const on = detailWithImages({ attachments: true });
    assert.ok(on.includes('data-toggle="attachments"'), 'attachments toggle shown when capable');
    assert.ok(on.includes('Attachments (3)'), 'toggle counts every image (formal + desc + comment)');

    const off = detailWithImages({ attachments: false });
    assert.ok(!off.includes('data-toggle="attachments"'), 'attachments toggle hidden when capability is off');
  });

  test('gallery routes Linear-hosted images through the /api/image relay', () => {
    const html = detailWithImages({ attachments: true });
    assert.ok(
      html.includes('/workspace/ws/api/image?url=' + encodeURIComponent('https://uploads.linear.app/desc.png')),
      'description image rewritten to the session-auth relay'
    );
    assert.ok(
      html.includes('/workspace/ws/api/image?url=' + encodeURIComponent('https://cdn.linear.app/formal.jpg')),
      'formal attachment rewritten to the relay'
    );
    assert.ok(html.includes('loading="lazy"'), 'images lazy-load so bytes stay off the wire until expand');
    assert.ok(html.includes('data-original-src='), 'original URL retained for the client error fallback');
  });

  test('no attachments section when the issue has no images (byte-parity preserved)', () => {
    const provider = makeStubProvider({ attachments: true });
    const bare = renderDetailsContent(stubTree().incomplete[0].issue, { isLanding: false, urlKey: 'ws', provider });
    assert.ok(!bare.includes('data-toggle="attachments"'), 'no gallery toggle for an image-free issue');
  });

  test('landing page never renders the gallery', () => {
    const provider = makeStubProvider({ attachments: true });
    const landing = renderDetailsContent(issueWithImages(), { isLanding: true, urlKey: 'ws', provider });
    assert.ok(!landing.includes('data-toggle="attachments"'), 'gallery suppressed on the landing page');
  });

  test('source badge appears per-task only when showSource is on (LIN-544)', () => {
    const githubTree = {
      project: { id: 'p1', name: 'Proj', content: null, url: null },
      incomplete: [{
        issue: { id: '42', identifier: '#42', title: 'A GitHub task', source: 'github', state: { type: 'started' }, labels: { nodes: [] } },
        children: [],
        depth: 0
      }],
      completed: [],
      completedCount: 0
    };
    const opts = { isLanding: false, urlKey: 'ws', workspaces: [{ id: 'w1', name: 'WS', urlKey: 'ws' }] };

    const withBadge = renderBacklogPage([githubTree], [], [], 'Test', { ...opts, showSource: true });
    assert.ok(withBadge.includes('data-testid="issue-source"'), 'source badge present when showSource on');
    assert.ok(withBadge.includes('data-source="github"'), 'badge reflects the issue source');

    const withoutBadge = renderBacklogPage([githubTree], [], [], 'Test', { ...opts, showSource: false });
    assert.ok(!withoutBadge.includes('data-testid="issue-source"'), 'badge suppressed when showSource off (single-provider parity)');
  });

  test('truncation notice appears only when truncated is on (LIN-2006)', () => {
    const opts = { isLanding: false, urlKey: 'ws', workspaces: [{ id: 'w1', name: 'WS', urlKey: 'ws' }] };

    const withNotice = renderBacklogPage([], [], [], 'Test', { ...opts, truncated: true });
    assert.ok(withNotice.includes('truncation-notice'), 'notice present when truncated is on');
    // LIN-4658: a bare `truncated` with no lists (a source that gives no reason) draws the one notice's own sentence for
    // a cut it cannot name, and the old "results cap" sentence is gone. The named words are pinned in
    // tests/unit/lin-4658-read-notice.test.js.
    assert.ok(withNotice.includes('data-testid="read-notice-unexplained"'), 'a cut no list explains says so');
    assert.ok(!withNotice.includes('results cap'), 'the old sentence is gone');
    assert.ok(!withNotice.includes('projects or issues'), 'copy must not claim project coverage the boolean does not carry');

    const withoutNotice = renderBacklogPage([], [], [], 'Test', { ...opts, truncated: false });
    assert.ok(!withoutNotice.includes('truncation-notice'), 'notice suppressed when truncated is off');

    const defaultRender = renderBacklogPage([], [], [], 'Test', opts);
    assert.ok(!defaultRender.includes('truncation-notice'), 'notice suppressed by default (truncated omitted)');
  });

  test('source notice names each degraded source, escapes it, and an empty or absent list is byte-identical (LIN-3774)', (t) => {
    holdClock(t); // LIN-4687: both renders mint the same form nonce
    const opts = { isLanding: false, urlKey: 'ws', workspaces: [{ id: 'w1', name: 'WS', urlKey: 'ws' }] };
    const baseline = renderBacklogPage([], [], [], 'Test', opts);

    const degraded = renderBacklogPage([], [], [], 'Test', { ...opts, degradedSources: [{ provider: 'github', scope: 'JKershaw/LinearViewer' }] });
    assert.ok(degraded.includes('data-testid="dashboard-source-notice"'), 'notice present');
    assert.ok(degraded.includes('data-source="github"'));
    // LIN-3826: the advice names a real Settings control; per-provider words are pinned in lin-3826-legacy-secondary-remedy.test.js.
    assert.match(degraded, />remove GitHub Issues<\/a> in Settings and add it again/, 'display name in both places');
    assert.ok(!degraded.includes('remove github'), 'raw key not used as the label');
    assert.ok(degraded.includes("GitHub Issues (JKershaw/LinearViewer) didn't load, so its tasks are missing"), 'says what failed');
    assert.ok(degraded.includes('the rest is up to date'), 'says what still works');
    assert.ok(degraded.includes('Reload, or'), 'says what the reader can do');
    // LIN-4552: one small line, not the truncation box.
    assert.match(degraded, /<p class="source-notice" data-testid="dashboard-source-notice"/, 'one line');
    assert.ok(!degraded.includes('truncation-notice'), 'not the truncation box');
    assert.ok(!degraded.includes('data-testid="read-notice"'), 'the read notice is not reused');

    const escaped = renderBacklogPage([], [], [], 'Test', { ...opts, degradedSources: [{ provider: 'github', scope: '<img src=x onerror=alert(1)>' }] });
    assert.ok(!escaped.includes('<img src=x'), 'scope is escaped');
    assert.ok(escaped.includes('&lt;img src=x'));

    const two = renderBacklogPage([], [], [], 'Test', { ...opts, degradedSources: [{ provider: 'github', scope: 'a/b' }, { provider: 'jira', scope: 'https://c.atlassian.net' }] });
    assert.equal(two.split('data-testid="dashboard-source-notice"').length - 1, 2, 'one notice per degraded source');

    assert.equal(renderBacklogPage([], [], [], 'Test', { ...opts, degradedSources: [] }), baseline, 'empty list: byte-identical');
    assert.equal(renderBacklogPage([], [], [], 'Test', { ...opts, degradedSources: undefined }), baseline, 'undefined list: byte-identical');
    assert.ok(!baseline.includes('dashboard-source-notice'));
  });

  test('legacy/Linear workspace renders byte-identically (back-compat)', () => {
    // No `provider` field on the workspace → resolves the Linear provider, whose
    // ui keeps all affordances on and displayName 'Linear'. Page-level affordances
    // stay in renderPage; detail-level ones (LIN-442) live in the lazy detail
    // content — assert each on its own surface.
    const result = renderBacklogPage([stubTree()], [], [], 'Test', {
      isLanding: false,
      urlKey: 'ws',
      workspaces: [{ id: 'w1', name: 'WS', urlKey: 'ws' }],
      workspace: { id: 'w1', name: 'WS', urlKey: 'ws' }
    });
    // LIN-1553/LIN-1973: Linear's ui.inlineCreate is true, so the project links
    // to the dedicated /task/new page (the external linear.app deep-link is
    // replaced for it).
    assert.ok(result.includes('data-testid="create-task-trigger"'), 'create-page link present for Linear');
    assert.ok(/href="\/workspace\/ws\/task\/new\?projectId=/.test(result), 'links to the dedicated create page');

    const detail = renderDetailsContent(stubTree().incomplete[0].issue, {
      isLanding: false,
      urlKey: 'ws',
      provider: linearProvider
    });
    assert.ok(detail.includes('View in Linear →'), 'Linear display name preserved');
    assert.ok(detail.includes('data-toggle="comments"'), 'comments toggle present for Linear');
    assert.ok(detail.includes('3 pts'), 'estimate present for Linear');
  });
});

// =============================================================================
// Recent activity section (LIN-490)
// =============================================================================

describe('Recent activity section', () => {
  function activityNode(id, kind, at, overrides = {}) {
    return {
      issue: {
        id, identifier: id, title: `Issue ${id}`,
        state: { name: 'Done', type: 'completed' },
        ...overrides
      },
      children: [],
      depth: 0,
      projectName: 'Product',
      activityKind: kind,
      activityAt: at
    };
  }

  const forest = (roots) => [{ projectId: null, projectName: null, roots }];

  test('the recent block is labelled "In the last day", not "Recent activity" or "Recently Completed"', () => {
    const trees = forest([activityNode('a', 'completed', new Date(Date.now() - 3600 * 1000).toISOString())]);
    const html = renderPage([], [], trees, 'Test', { isLanding: true });
    assert.ok(html.includes('data-testid="running-recent-label">In the last day</div>'), 'recent block label renamed (LIN-4113)');
    assert.ok(html.includes('aria-label="Running and recently moved"'), 'the region carries the desk name');
    assert.ok(!html.includes('Recent activity'), 'old "Recent activity" label gone');
    assert.ok(!html.includes('Recently Completed'), 'old label gone');
  });

  test('time badge carries the activity kind word and keys on activityAt', () => {
    const createdAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const trees = forest([
      activityNode('c', 'created', createdAt, { state: { name: 'Backlog', type: 'backlog' }, completedAt: null })
    ]);
    const html = renderPage([], [], trees, 'Test', { isLanding: true });
    assert.ok(html.includes('created'), 'shows the "created" activity word');
    // A created (non-completed) row still gets a time badge even with no completedAt.
    assert.ok(html.includes('class="completed-time"'), 'activity time badge present for created row');
  });
});

// =============================================================================
// Per-render-instance mount key (LIN-732 / LIN-2944 P1)
// =============================================================================
//
// The same issue can render in two sections at once (In Progress + its project
// tree). Home's opened-task mount carries the per-render instance key
// (`data-instance-key`); `public/app.js` passes it to `PromptSection.init` as the
// dispatch-disclosure `idPrefix`, so the two appearances get disjoint panel ids.
// The truth condition is unchanged (LIN-732); the carrier moved from the
// server-rendered disclosure placeholder to the shared component's mount.
describe('Per-render-instance mount key (LIN-732)', () => {
  const issue = {
    id: 'i1', identifier: 'STB-1', title: 'A task',
    state: { type: 'started' }, labels: { nodes: [] }
  };
  const flags = { runControls: true };
  const opts = (section) => ({ isLanding: false, urlKey: 'ws', featureFlags: flags, section });

  test('renders exactly one opened-task mount for the signed-in detail fragment', () => {
    const html = renderDetailsContent(issue, opts(''));
    assert.equal((html.match(/data-prompt-mount="1"/g) || []).length, 1, 'exactly one mount');
    assert.ok(html.includes('data-issue-id="i1"'), 'mount carries the issue id');
  });

  test('no section ⇒ instance key is the bare issue id', () => {
    const html = renderDetailsContent(issue, opts(''));
    assert.ok(html.includes('data-instance-key="i1"'), 'instance key keyed on issue id');
  });

  test('section is folded into the instance key', () => {
    const html = renderDetailsContent(issue, opts('in-progress'));
    assert.ok(html.includes('data-instance-key="in-progress-i1"'), 'instance key namespaced by section');
    assert.ok(!html.includes('data-instance-key="i1"'), 'no bare issue-id key remains');
  });

  test('two sections yield disjoint instance keys for the same issue (no DOM collision)', () => {
    const key = (section) => (renderDetailsContent(issue, opts(section)).match(/data-instance-key="([^"]+)"/) || [])[1];
    assert.ok(key('in-progress'), 'In Progress mount found');
    assert.ok(key('project'), 'project mount found');
    assert.notEqual(key('in-progress'), key('project'), 'the two appearances share no instance key');
  });
});

// =============================================================================
// Home has no second opened-task renderer (LIN-2944 P1 addendum 7)
// =============================================================================
//
// The inline renderer (prompt buttons, recommend + Autopilot containers) is
// retired; the detail fragment mounts the shared `PromptSection` instead.
describe('Home retires its inline opened-task renderer (LIN-2944 P1)', () => {
  const issue = {
    id: 'i1', identifier: 'STB-1', title: 'A task',
    state: { type: 'started' }, labels: { nodes: [] }
  };
  const provider = { name: 'jira', ui: { displayName: 'Jira' } };
  const render = (flags = {}) => renderDetailsContent(issue, { isLanding: false, urlKey: 'ws', provider, featureFlags: flags });

  test('emits the shared-component mount and no legacy opened-task markup', () => {
    const html = render({ runControls: true });
    assert.ok(html.includes('data-prompt-mount="1"'), 'shared component mount present');
    for (const legacy of ['label-prompt', 'suggest-btn', 'autopilot-btn', 'recommend-container', 'autopilot-container', 'data-disclosure-prefix']) {
      assert.ok(!html.includes(legacy), `no legacy "${legacy}" markup remains`);
    }
  });

  test('the mount threads the resolved provider source and url key (LIN-1904/LIN-1910)', () => {
    const html = render({});
    assert.ok(html.includes('data-source="jira"'), 'provider name stamped as data-source');
    assert.ok(html.includes('data-url-key="ws"'), 'workspace url key stamped');
  });
});

// =============================================================================
// Per-task Chat deep-link (LIN-1007)
// =============================================================================
//
// A flag-gated navigation affordance in the expanded issue-row detail that deep
// links to the experimental task-chat page with THIS task preselected via the
// existing `?task=<identifier>` contract. Strictly gated on
// `featureFlags.taskChat === true`; off/absent ⇒ nothing renders (the first-class
// page stays byte-identical for non-flag-holders).
describe('Per-task Chat deep-link (LIN-1007)', () => {
  const issue = {
    id: 'i1', identifier: 'CHT-1', title: 'A task',
    state: { type: 'started' }, labels: { nodes: [] }
  };
  const render = (taskChat, urlKey = 'ws') => renderDetailsContent(issue, {
    isLanding: false, urlKey, featureFlags: { taskChat }
  });

  test('taskChat on ⇒ chat link renders with the correct deep-link href', () => {
    const html = render(true);
    assert.ok(html.includes('data-testid="issue-chat-link"'), 'chat link present when flag on');
    assert.ok(html.includes('href="/workspace/ws/task-chat?task=CHT-1"'),
      'href deep-links to task-chat with the identifier on the ?task= param');
  });

  test('taskChat off ⇒ nothing renders', () => {
    assert.ok(!render(false).includes('issue-chat-link'), 'no chat link when flag is false');
  });

  test('taskChat absent ⇒ nothing renders', () => {
    const html = renderDetailsContent(issue, { isLanding: false, urlKey: 'ws', featureFlags: {} });
    assert.ok(!html.includes('issue-chat-link'), 'no chat link when flag is absent');
  });

  test('both urlKey and identifier are URL-encoded in the href', () => {
    const spicy = {
      id: 'i2', identifier: 'A B/1', title: 'Spicy',
      state: { type: 'started' }, labels: { nodes: [] }
    };
    const html = renderDetailsContent(spicy, {
      isLanding: false, urlKey: 'w s/k', featureFlags: { taskChat: true }
    });
    assert.ok(html.includes('href="/workspace/w%20s%2Fk/task-chat?task=A%20B%2F1"'),
      'urlKey and identifier are percent-encoded, no raw spaces or slashes');
  });

  test('link falls back to issue.id when no identifier', () => {
    const noIdent = { id: 'raw-id', title: 'No identifier', state: { type: 'started' }, labels: { nodes: [] } };
    const html = renderDetailsContent(noIdent, {
      isLanding: false, urlKey: 'ws', featureFlags: { taskChat: true }
    });
    assert.ok(html.includes('href="/workspace/ws/task-chat?task=raw-id"'),
      'identifier falls back to issue.id (matches the sibling sections)');
  });
});

// =============================================================================
// Task-edit link gate (LIN-1565)
// =============================================================================
//
// The edit affordance in a task's Details panel used to be an inline form; it is
// now a link to the dedicated task-edit page. The GATE did not change — it is
// still `provider.ui.inlineEdit`, read off `ui.*` exclusively per the LIN-177
// convention — but nothing pinned it before, so a regression in either the gate
// or the href would have been silent. The page's route reads the SAME flag
// (tests/unit/task-edit-route.test.js), so these two suites together assert the
// link and its destination can never disagree about who may edit.

describe('task-edit link (LIN-1565)', () => {
  let seq = 0;
  function providerWith(inlineEdit) {
    const name = `edit-gate-stub-${++seq}`;
    registerProvider({
      name,
      ui: { write: true, comments: true, inlineEdit, displayName: 'Stub Tracker' },
    });
    return { name, ui: { write: true, comments: true, inlineEdit, displayName: 'Stub Tracker' } };
  }
  const issue = {
    id: 'issue-uuid-1',
    identifier: 'STB-7',
    title: 'A task',
    state: { type: 'started' },
    labels: { nodes: [] },
  };
  function render(inlineEdit, opts = {}) {
    return renderDetailsContent(issue, {
      isLanding: false, urlKey: 'ws', provider: providerWith(inlineEdit), ...opts
    });
  }

  test('inlineEdit true ⇒ the link renders with the right href', () => {
    // LIN-1904: the href now carries `?source=<resolved provider>` so the
    // task-edit page (and its PATCH submit) resolve THIS issue's own binding —
    // capture the provider passed in rather than the `render()` wrapper's
    // hidden one, so the expected href can name it.
    const provider = providerWith(true);
    const html = renderDetailsContent(issue, { isLanding: false, urlKey: 'ws', provider });
    assert.ok(html.includes('data-testid="issue-edit-link"'), 'edit link present');
    assert.ok(html.includes(`href="/workspace/ws/task/issue-uuid-1/edit?source=${encodeURIComponent(provider.name)}"`),
      'href points at the task-edit page for this issue, carrying the resolved provider as ?source=');
  });

  test('inlineEdit false ⇒ no link at all', () => {
    const html = render(false);
    assert.ok(!html.includes('issue-edit-link'), 'no edit affordance for a read-only provider');
    assert.ok(!html.includes('/edit"'), 'no edit href leaks through');
  });

  test('the landing page never renders the link', () => {
    const html = renderDetailsContent(issue, {
      isLanding: true, urlKey: 'ws', provider: providerWith(true)
    });
    assert.ok(!html.includes('issue-edit-link'));
  });

  test('no urlKey ⇒ no link (there is no page to link to)', () => {
    const html = renderDetailsContent(issue, {
      isLanding: false, urlKey: null, provider: providerWith(true)
    });
    assert.ok(!html.includes('issue-edit-link'));
  });

  test('urlKey and issue id are URL-encoded in the href', () => {
    const spicy = { id: 'a b/1', identifier: 'A B/1', title: 'Spicy', state: { type: 'started' }, labels: { nodes: [] } };
    const provider = providerWith(true);
    const html = renderDetailsContent(spicy, {
      isLanding: false, urlKey: 'w s/k', provider
    });
    assert.ok(html.includes(`href="/workspace/w%20s%2Fk/task/a%20b%2F1/edit?source=${encodeURIComponent(provider.name)}"`),
      'urlKey and issue id are percent-encoded, no raw spaces or slashes');
  });

  test('the inline edit FORM is gone — only the link remains', () => {
    const html = render(true);
    assert.ok(!html.includes('data-inline-edit'), 'no inline edit form markup');
    assert.ok(!html.includes('edit-issue-trigger'), 'no inline edit toggle');
    assert.ok(!html.includes('edit-issue-form'), 'no inline edit form');
  });
});

// =============================================================================
// Task-page link on Home details (LIN-3331)
// =============================================================================
describe('task-page link (LIN-3331)', () => {
  let seq = 0;
  function providerWith(ui = {}) {
    const name = `task-page-stub-${++seq}`;
    const uiDefaults = { write: true, comments: true, displayName: 'Stub Tracker', ...ui };
    registerProvider({ name, ui: uiDefaults });
    return { name, ui: uiDefaults };
  }
  const issue = {
    id: 'issue-uuid-1',
    identifier: 'STB-7',
    title: 'A task',
    state: { type: 'started' },
    labels: { nodes: [] },
  };

  test('renders a task-page link for a signed-in workspace, carrying the provider as ?source=', () => {
    const provider = providerWith();
    const html = renderDetailsContent(issue, { isLanding: false, urlKey: 'ws', provider });
    assert.ok(html.includes('data-testid="issue-task-page-link"'), 'task-page link present');
    assert.ok(html.includes(`href="/workspace/ws/task/STB-7?source=${encodeURIComponent(provider.name)}"`),
      'href points at the task page, carrying the resolved provider');
  });

  test('is NOT gated on ui.inlineEdit (a read-only workspace still links)', () => {
    const provider = providerWith({ inlineEdit: false });
    const html = renderDetailsContent(issue, { isLanding: false, urlKey: 'ws', provider });
    assert.ok(html.includes('data-testid="issue-task-page-link"'), 'task-page link present without inlineEdit');
    assert.ok(!html.includes('issue-edit-link'), 'the edit link stays gated');
  });

  test('never emits a bindingScope, even on a pairing-era row carrying one', () => {
    const provider = providerWith();
    const bound = { ...issue, bindingScope: 'team/a' };
    const html = renderDetailsContent(bound, { isLanding: false, urlKey: 'ws', provider });
    assert.ok(html.includes(`href="/workspace/ws/task/STB-7?source=${encodeURIComponent(provider.name)}"`),
      'the link carries only ?source=<kind>');
    assert.ok(!html.includes('bindingScope'), 'no bindingScope anywhere in the fragment');
  });

  test('the landing page and a missing urlKey omit the link', () => {
    assert.ok(!renderDetailsContent(issue, { isLanding: true, urlKey: 'ws', provider: providerWith() }).includes('issue-task-page-link'));
    assert.ok(!renderDetailsContent(issue, { isLanding: false, urlKey: null, provider: providerWith() }).includes('issue-task-page-link'));
  });
});

// =============================================================================
// Home script list (LIN-2944 P1 addendum 9 / N1 M10)
// =============================================================================
// Home must load the shared opened-task component script. Dropping
// /prompt-section.js from the list left all unit tests green (surviving M10).
describe('Home script list (LIN-2944 P1)', () => {
  test('signed-in pages load app.js as a module, which imports the shared component (LIN-4463 piece 5)', () => {
    const trees = [{ project: { id: 'p1', name: 'P' }, incomplete: [], completed: [], completedCount: 0 }];
    const authed = renderPage(trees, [], [], 'Org', { urlKey: 'ws', workspaces: [{ urlKey: 'ws', provider: 'linear' }] });
    assert.match(authed, /<script type="module" src="\/app\.js"><\/script>/, 'app.js is a module');
    assert.ok(!authed.includes('src="/prompt-section.js"'), 'the component is not a tag of its own: app.js imports it');
    assert.match(readFileSync(new URL('../../public/app.js', import.meta.url), 'utf8'), /^import \* as PromptSection from '\.\/prompt-section\.js'/m);
  });
});
