// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4707: Home shows straight away, and the tracker-drawn parts fill in after.
 *
 * Witnesses (plan-c8463cda, "the likeliest ways it breaks", 3):
 *  - The route answers a plain navigation with the shell while every tracker read hangs: the provider, the assignee
 *    resolution, the Me rule and the page gather never settle, and the shell still comes back with the frame, the halt banner,
 *    Waiting on you, the count line's waiting part and the slot for what is coming, and no desk section. Before LIN-4707 the
 *    route awaited all of them, so this timed out with nothing sent.
 *  - `?load=full` is today's page: it goes through the gather, and its document says `data-home-fill="done"`.
 *  - The shell module (lib/home-shell.js) on its own: titles from the held facts when warm, the identifier alone when cold,
 *    never the standing's tracker title lookup (no `workspace` passed); a member reads no standing and gets no section but a
 *    count line wrapper; a failed standing read costs the cards, never the page.
 *  - renderPage's two modes: the regions the fill replaces are drawn in both, empty in the shell.
 *
 * The route is sliced out of server.js's real source and run in a vm with its I/O faked, as lin-2006 does.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { renderHomeShell } from '../../lib/home-shell.js';
import { renderPage } from '../../lib/render.js';
import { renderDashboardAfterRefresh } from '../../lib/dashboard-refresh.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(__dirname, '../../server.js'), 'utf8');

const WORKSPACE = { id: 'ws-1', urlKey: 'acme', name: 'Acme', provider: 'linear' };

function question(overrides = {}) {
  return {
    questionId: 'question-aaa', short: 'Ship it now?', asks: 'Ship it now?', options: ['Yes', 'No'], optionWords: {},
    recommended: 'Yes', ifUnanswered: '', state: 'open', interactive: true, ticket: 'LIN-1', title: null, ...overrides,
  };
}

function sliceHomeRoute() {
  const routePrefix = "app.get('/workspace/:urlKey/', workspaceFromUrl, ";
  const startIdx = SERVER_SRC.indexOf(`${routePrefix}async (req, res) => {`);
  assert.notEqual(startIdx, -1, 'the Home route is in server.js');
  const endMarker = '\n})\n\n// =============================================================================\n// Workspace-Prefixed Dashboard Routes';
  const endIdx = SERVER_SRC.indexOf(endMarker, startIdx);
  assert.notEqual(endIdx, -1, 'the Home route is bounded by the Workspace-Prefixed Dashboard Routes block');
  const handler = SERVER_SRC.slice(startIdx + routePrefix.length, endIdx + 2);
  assert.equal((handler.match(/{/g) || []).length, (handler.match(/}/g) || []).length, 'the sliced route is brace-balanced');
  return handler;
}

const never = () => new Promise(() => {});

/** Runs the real Home route with every tracker read hanging. Returns what it sent within `ms`, and what was asked. */
async function runHomeRoute({ query = {}, flags = { owner: true, runControls: true }, ms = 1500 } = {}) {
  const asked = [];
  const hang = (name) => (...args) => { asked.push(name); return never(); };
  // The provider: any property read is a tracker touch, recorded, and its method never settles.
  const provider = new Proxy({}, { get(_t, prop) { asked.push(`provider.${String(prop)}`); return () => never(); } });
  const sent = { status: 200, body: null };
  const req = {
    workspace: WORKSPACE,
    query,
    session: { accountId: 'acc-owner', workspaces: [WORKSPACE] },
    get(header) { return header === 'host' ? 'example.com' : undefined; },
  };
  const res = {
    status(code) { sent.status = code; return this; },
    send(payload) { sent.body = payload; return this; },
  };
  const context = vm.createContext({
    getDeployInfo: () => ({}),
    getOpenRouterSource: () => null,
    resolveTeamSelection: async () => ({ teamId: null }),
    resolveAssigneeChoice: async () => undefined,
    getProviderForWorkspace: () => provider,
    getWorkspaceCallScope: () => ({}),
    // What can reach the tracker: each hangs, and is recorded if asked.
    resolveAssigneeSelection: hang('resolveAssigneeSelection'),
    canFilterByMeFor: hang('canFilterByMeFor'),
    gatherHomePage: hang('gatherHomePage'),
    homePipelineDeps: () => ({}),
    // The shell's store reads.
    renderHomeShell,
    renderPage,
    requestFeatureFlags: async () => flags,
    waitingStanding: async (args) => { asked.push(['waitingStanding', Object.keys(args).sort().join(',')]); return { questions: [question()], ruling: { rows: [{}] } }; },
    taskFacts: { read: () => ({ complete: false, issues: [] }) },
    customPromptsStore: { list: async () => [] },
    readFilledRung: async () => 'next-step', taskModeStore: null, accountStore: null,
    workspaceHaltStore: { getWorkspaceHalt: async () => ({ mode: 'pause', setAt: new Date(), setBy: 'acc-owner' }), getLastKnownHalt: () => null },
    readHaltForPoll: async () => null, POLL_HALT_READ_TIMEOUT_MS: 50,
    renderErrorPage: () => '<error/>',
    console: { log() {}, error() {} },
  });
  const handler = vm.runInContext(`(${sliceHomeRoute()})`, context);
  await Promise.race([handler(req, res), new Promise((resolve) => setTimeout(resolve, ms))]);
  return { sent, asked };
}

describe('the Home route answers with the shell while the tracker hangs (LIN-4707)', () => {
  test('a plain navigation sends the frame, halt, Waiting on you and the fill slot, with no tracker call', async () => {
    const { sent, asked } = await runHomeRoute();
    assert.ok(sent.body, 'the shell was sent while every tracker read hung');
    assert.equal(sent.status, 200);
    const html = sent.body;
    assert.match(html, /<main [^>]*data-home-fill="pending"/);
    assert.match(html, /data-testid="home-halt-banner"/, 'the halt banner is Harbour\'s own, drawn in the shell');
    assert.match(html, /data-testid="waiting-on-you"/);
    assert.match(html, /data-question-id="question-aaa"/, 'the owner\'s question card is in the shell');
    assert.match(html, /data-testid="in-progress-count"[^>]*>.*1 question/s, 'the count line carries the waiting part');
    assert.match(html, /data-testid="home-fill"/);
    assert.match(html, /Loading your tasks from Linear/);
    assert.doesNotMatch(html, /data-testid="running-section"/);
    assert.doesNotMatch(html, /data-testid="home-up-next-section"/);
    assert.doesNotMatch(html, /data-frame-filters/, 'the filter line comes from the read, so the shell has only its slot');
    assert.match(html, /data-home-region="filters"/);
    const trackerCalls = asked.filter((a) => typeof a === 'string');
    assert.deepEqual(trackerCalls, [], `no tracker read was asked: ${trackerCalls.join(', ')}`);
  });

  test('the shell reads Waiting on you without the standing\'s tracker title lookup (no `workspace`)', async () => {
    const { asked } = await runHomeRoute();
    const standing = asked.find((a) => Array.isArray(a) && a[0] === 'waitingStanding');
    assert.ok(standing, 'the owner\'s standing was read');
    assert.equal(standing[1], 'accountId,titlesOf,urlKey');
  });

  test('`?load=full` is today\'s page: it goes through the tracker read', async () => {
    const { sent, asked } = await runHomeRoute({ query: { load: 'full' }, ms: 200 });
    assert.equal(sent.body, null, 'the full page waits for the read, as Home always did');
    assert.ok(asked.includes('resolveAssigneeSelection'));
  });
});

/** The shell module with its store reads faked. */
async function shell({ flags = { owner: true, runControls: true }, held = { complete: false, issues: [] }, standing } = {}) {
  const calls = [];
  const html = await renderHomeShell({
    renderPage,
    requestFeatureFlags: async () => flags,
    waitingStanding: standing || (async (args) => { calls.push(args); return { questions: [question({ title: args.titlesOf ? args.titlesOf(['LIN-1'])['LIN-1'] ?? null : null })], ruling: { rows: [{}] } }; }),
    readTaskFacts: () => held,
    customPromptsStore: { list: async () => [] },
    readFilledRung: async () => 'next-step',
    onError: (e) => calls.push({ error: e.message }),
  }, { req: { session: { accountId: 'acc-owner', workspaces: [WORKSPACE] }, get: () => 'example.com' }, workspace: WORKSPACE, deployInfo: {}, openRouterSource: null });
  return { html, calls };
}

describe('lib/home-shell.js (LIN-4707)', () => {
  test('a cold held set: the standing gets no title source, and the card shows its identifier', async () => {
    const { html, calls } = await shell();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].titlesOf, null);
    assert.equal('workspace' in calls[0], false, 'no tracker title lookup');
    assert.match(html, /data-question-id="question-aaa"/);
    assert.match(html, /LIN-1/);
  });

  test('a warm held set: the standing gets the held titles', async () => {
    const { html, calls } = await shell({ held: { complete: true, issues: [{ identifier: 'LIN-1', title: 'Held title' }] } });
    assert.equal(typeof calls[0].titlesOf, 'function');
    assert.match(html, /Held title/, 'the held title reaches the shell card');
  });

  test('a member reads no standing, gets no Waiting section, and still gets the count line wrapper, hidden', async () => {
    const { html, calls } = await shell({ flags: { runControls: false } });
    assert.equal(calls.length, 0);
    assert.doesNotMatch(html, /data-testid="waiting-on-you"/);
    assert.match(html, /<span data-testid="in-progress-count" class="hidden"><\/span>/);
    assert.match(html, /data-home-fill="pending"/);
    assert.match(html, /data-testid="home-fill"/);
  });

  // LIN-4735: Waiting on you is the owner's whatever their keys, as the rail's questions count that links to it is.
  test('the owner with no live key reads the standing and gets the Waiting section with its card', async () => {
    const { html, calls } = await shell({ flags: { owner: true, runControls: false, runSetup: true } });
    assert.equal(calls.length, 1);
    assert.match(html, /data-testid="waiting-on-you"/);
    assert.match(html, /data-question-id="question-aaa"/);
  });

  test('a failed standing read costs the cards, never the page', async () => {
    const { html, calls } = await shell({ standing: async () => { throw new Error('store down'); } });
    assert.deepEqual(calls, [{ error: 'store down' }]);
    assert.match(html, /data-testid="waiting-on-you"/);
    assert.doesNotMatch(html, /data-question-id=/);
    assert.match(html, /data-home-fill="pending"/);
  });
});

describe('renderPage: the full page and the shell share the regions the fill replaces (LIN-4707)', () => {
  const base = {
    workspace: WORKSPACE, urlKey: 'acme', featureFlags: { owner: true, runControls: true }, rowStates: new Map(),
    homeView: { inProgressTrees: [], trees: [], recent: { nodes: [], remaining: 0 }, upNext: [], waiting: { questions: [] } },
  };

  test('the full page says done, draws its filter line, and wraps its read notices in the notices region', () => {
    const html = renderPage([], [], [], 'Acme', { ...base, truncated: true, teams: [{ id: 't1', name: 'One', key: 'ONE' }, { id: 't2', name: 'Two', key: 'TWO' }] });
    assert.match(html, /<main [^>]*data-home-fill="done"/);
    assert.match(html, /data-frame-filters/);
    assert.match(html, /<div class="home-region" data-home-region="notices">[\s\S]*data-testid="truncation-notice"|<div class="home-region" data-home-region="notices">[\s\S]*read-notice/);
    assert.doesNotMatch(html, /data-testid="home-fill"/);
    assert.match(html, /data-testid="home-backlog"/);
  });

  test('the shell says pending, and its notices region and filter slot are empty', () => {
    const html = renderPage([], [], [], null, { ...base, homeShell: true });
    assert.match(html, /<main [^>]*data-home-fill="pending"/);
    assert.match(html, /<div class="home-region" data-home-region="notices">\s*<\/div>/);
    assert.match(html, /<div class="home-region" data-home-region="filters" hidden><\/div>/);
    assert.match(html, /data-testid="home-fill-failed"[^>]*>[\s\S]*data-testid="home-fill-retry"/, 'the failed line is drawn by the server, hidden');
    assert.match(html, /<noscript><p><a href="\?load=full"/);
  });

  test('the backlog page is untouched: no fill marker, no region wrapper', () => {
    const html = renderPage([], [], [], 'Acme', { ...base, pageMode: 'backlog' });
    assert.doesNotMatch(html, /data-home-fill/);
    assert.doesNotMatch(html, /data-home-region/);
  });
});

// Plan step 7, and the plan review's note 2: an expired sign-in during the fill goes down the existing ladder
// (server.js handleUnauthorizedError), whose success tail is renderDashboardAfterRefresh. That document must be one the fill
// applies (`done`), and the failed-source lines only it draws must sit in the region the fill replaces.
test('the post-401 refresh draws the full Home document, with its failed sources in the notices region (LIN-4707)', async () => {
  const sent = { body: null };
  await renderDashboardAfterRefresh({
    customPromptsStore: { list: async () => [] },
    getDeployInfo: () => ({}),
    fetchAndPrepareProjects: async () => ({
      trees: [], inProgressTrees: [], recentActivityTrees: [], organizationName: 'Acme', teams: [], selectedTeamId: null,
      showSource: false, truncated: false, degradedSources: [{ provider: 'github', scope: 'acme/app' }],
    }),
    orderIssuesForSwipe: () => [],
    renderPage,
    getFeatureFlags: () => ({}),
    homeRowStates: async () => null,
    resolveRunControls: async () => ({ runControls: false, runSetup: false }),
  }, { workspace: WORKSPACE, session: { workspaces: [WORKSPACE] }, teamId: null, assigneeState: { selectedAssignee: 'all', resolvedAssigneeName: null }, openRouterSource: null, res: { send(body) { sent.body = body; } } });
  assert.match(sent.body, /<main [^>]*data-home-fill="done"/);
  assert.match(sent.body, /data-home-region="notices">[\s\S]*data-testid="dashboard-source-notice"[\s\S]*<\/div>/);
  const region = sent.body.slice(sent.body.indexOf('data-home-region="notices"'));
  assert.ok(region.indexOf('dashboard-source-notice') < region.indexOf('data-testid="home-backlog"'), 'the source line is inside the region, before the desk');
});
