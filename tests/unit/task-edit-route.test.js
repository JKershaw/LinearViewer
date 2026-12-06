// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for routes/task-edit.js (LIN-1565).
 *
 * Run with: node --test tests/unit/task-edit-route.test.js
 *
 * Exercises the handler directly (bypassing the workspaceFromUrl middleware)
 * against a fake provider registered in the real registry — the pattern
 * tests/unit/dashboard-routes.test.js uses for the sibling drill-down page.
 *
 * The branches worth pinning are the ones a happy-path E2E can never reach:
 *   - `ui.inlineEdit` false → redirect to the dashboard (NOT to Settings; this
 *     is a drill-down page, so there is nothing for a user to enable)
 *   - a malformed id → 400 before any provider read
 *   - an unknown id → 404 with a rendered body, never a crash
 *   - `states()` throwing or being unsupported → still 200, degraded to the
 *     text input. This is the guard that keeps the dropdown from being able to
 *     take the page down, and it is the reason the read is BOTH capability-gated
 *     and try/caught.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createTaskEditRoutes } from '../../routes/task-edit.js';
import { registerProvider } from '../../lib/providers/registry.js';
// Side-effect import: the shared nav resolves the legacy default provider.
import '../../lib/providers/linear/index.js';
import { JiraProvider } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
import { GitHubProvider } from '../../lib/providers/github/index.js';

const ISSUE = {
  id: '11111111-2222-3333-4444-555555555555',
  identifier: 'LIN-42',
  title: 'Fix the thing',
  description: 'body',
  state: { name: 'In Progress', type: 'started' },
  priority: 2,
  team: { id: 'team-1' },
};

/**
 * Register a fake provider under a unique name and return that name, so tests
 * never contend over one shared registry slot.
 */
let providerSeq = 0;
function fakeProvider({
  inlineEdit = true,
  priority = true,
  ui = null, // LIN-2052: a real provider's own ui, when the test needs its exact surface
  supportsStates = true,
  states = async () => [{ id: 'started', name: 'In Progress', position: 2 }],
  fetchIssueFields = async () => ISSUE,
} = {}) {
  const name = `fake-task-edit-${++providerSeq}`;
  registerProvider({
    name,
    ui: ui ?? { inlineEdit, priority },
    supports: (cap) => (cap === 'states' ? supportsStates : true),
    states,
    fetchIssueFields,
  });
  return name;
}

function getHandler(router) {
  const layer = router.stack.find(l => l.route?.path === '/workspace/:urlKey/task/:issueId/edit' && l.route.methods.get);
  assert.ok(layer, 'GET /workspace/:urlKey/task/:issueId/edit is registered');
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function makeRouter() {
  return createTaskEditRoutes({
    workspaceFromUrl: (req, res, next) => next(),
    getOpenRouterSource: () => 'env',
    getDeployInfo: () => ({}),
  });
}

async function call({ referer, provider, urlKey = 'acme', issueId = ISSUE.id, bindings, source }) {
  const req = {
    session: { workspaces: [], features: {} },
    workspace: { urlKey, provider, accessToken: 'tok', ...(bindings ? { bindings } : {}) },
    params: { urlKey, issueId },
    query: source ? { source } : {},
    get: (name) => (String(name).toLowerCase() === 'referer' ? referer : 'localhost'),
  };
  const res = {
    statusCode: 200,
    body: null,
    redirectedTo: null,
    status(code) { this.statusCode = code; return this; },
    send(b) { this.body = b; return this; },
    redirect(url) { this.redirectedTo = url; return this; },
  };
  await getHandler(makeRouter())(req, res);
  return res;
}

describe('GET /workspace/:urlKey/task/:issueId/edit', () => {

  // LIN-4563: the rail lights Home or Backlog by where the person came from, and the way back (and Cancel) go there. Witness:
  // delete the route's `from: taskFromReferer(...)` line and the Backlog cases light Home.
  test('the rail lights Backlog and the way back and Cancel go there from Backlog; Home otherwise', async () => {
    const lit = (body) => [...body.matchAll(/data-place="([^"]+)" aria-current="true"/g)].map(m => m[1]);
    for (const [referer, place, back, href] of [
      ['http://localhost/workspace/acme/backlog', 'backlog', '← Backlog', '/workspace/acme/backlog'],
      ['http://localhost/workspace/acme/project?id=p1', 'backlog', '← Backlog', '/workspace/acme/backlog'],
      ['http://localhost/workspace/acme/', 'home', '← Home', '/workspace/acme/'],
      ['http://localhost/workspace/other/backlog', 'home', '← Home', '/workspace/acme/'],
      [undefined, 'home', '← Home', '/workspace/acme/'],
    ]) {
      const res = await call({ provider: fakeProvider(), referer });
      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(lit(res.body), [place], `lit from ${referer}`);
      assert.ok(res.body.includes(`data-testid="frame-back">${back}</a>`), `way back from ${referer}`);
      assert.ok(res.body.includes(`href="${href}" data-testid="task-edit-cancel"`), `Cancel from ${referer}`);
    }
  });
  test('renders the edit page for a provider with in-app edit support', async () => {
    const res = await call({ provider: fakeProvider() });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.includes('data-testid="task-edit-form"'));
    assert.ok(res.body.includes(`data-issue-id="${ISSUE.id}"`));
  });

  test('resolves an identifier as readily as a UUID (no resolver hop)', async () => {
    let seen = null;
    const provider = fakeProvider({ fetchIssueFields: async (_scope, id) => { seen = id; return ISSUE; } });
    const res = await call({ provider, issueId: 'LIN-42' });
    assert.strictEqual(seen, 'LIN-42', 'the raw param is handed to the provider unchanged');
    assert.strictEqual(res.statusCode, 200);
    // …but the form still carries the canonical id from the fetched record.
    assert.ok(res.body.includes(`data-issue-id="${ISSUE.id}"`));
  });

  test('redirects to the DASHBOARD (not Settings) when ui.inlineEdit is false', async () => {
    const res = await call({ provider: fakeProvider({ inlineEdit: false }) });
    assert.strictEqual(res.redirectedTo, '/workspace/acme/');
    assert.strictEqual(res.body, null, 'no page is rendered for a read-only provider');
  });

  test('gates BEFORE the provider read (a read-only provider costs no round trip)', async () => {
    let called = false;
    const provider = fakeProvider({
      inlineEdit: false,
      fetchIssueFields: async () => { called = true; return ISSUE; },
    });
    await call({ provider });
    assert.strictEqual(called, false);
  });

  test('400s a malformed issue id before any provider read', async () => {
    let called = false;
    const provider = fakeProvider({ fetchIssueFields: async () => { called = true; return ISSUE; } });
    const res = await call({ provider, issueId: 'not a valid id!' });
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(called, false);
  });

  test('404s an unknown / cross-workspace issue with a rendered body', async () => {
    const provider = fakeProvider({
      fetchIssueFields: async (_scope, id) => { throw new Error(`Issue not found: ${id}`); },
    });
    const res = await call({ provider, issueId: 'LIN-999' });
    assert.strictEqual(res.statusCode, 404);
    assert.ok(res.body.includes('data-testid="task-edit-not-found"'));
    assert.ok(res.body.startsWith('<!DOCTYPE html>'), 'a page, not a stack trace');
  });

  test('500s (not 404s) a genuine upstream failure', async () => {
    const provider = fakeProvider({
      fetchIssueFields: async () => { throw new Error('Upstream 503'); },
    });
    const res = await call({ provider });
    assert.strictEqual(res.statusCode, 500);
  });
});

describe('state control degradation', () => {
  test('a states() that throws still renders 200 with the text-input fallback', async () => {
    const provider = fakeProvider({ states: async () => { throw new Error('boom'); } });
    const res = await call({ provider });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(/<input[^>]*name="stateId"/.test(res.body), 'degraded to the text input');
    assert.ok(!/<select[^>]*name="stateId"/.test(res.body));
  });

  test('a provider that does not declare states() renders the text-input fallback', async () => {
    let called = false;
    const provider = fakeProvider({
      supportsStates: false,
      states: async () => { called = true; return []; },
    });
    const res = await call({ provider });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(called, false, 'the capability gate short-circuits the read');
    assert.ok(/<input[^>]*name="stateId"/.test(res.body));
  });

  test('a states() returning a non-array is treated as no states', async () => {
    const provider = fakeProvider({ states: async () => null });
    const res = await call({ provider });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(/<input[^>]*name="stateId"/.test(res.body));
  });

  test('passes the issue\'s team id through to states() (Linear needs a non-null team)', async () => {
    let seenTeam = 'unset';
    const provider = fakeProvider({ states: async (_scope, teamId) => { seenTeam = teamId; return []; } });
    await call({ provider });
    assert.strictEqual(seenTeam, 'team-1');
  });

  test('passes null when the issue carries no team, without throwing', async () => {
    let seenTeam = 'unset';
    const provider = fakeProvider({
      fetchIssueFields: async () => ({ ...ISSUE, team: undefined }),
      states: async (_scope, teamId) => { seenTeam = teamId; return []; },
    });
    const res = await call({ provider });
    assert.strictEqual(seenTeam, null);
    assert.strictEqual(res.statusCode, 200);
  });

  test('renders a real <select> when states are available', async () => {
    const res = await call({ provider: fakeProvider() });
    assert.ok(/<select[^>]*name="stateId"/.test(res.body));
  });

  // LIN-2032 gap 1 (LIN-2018 review ledger item 3): the generic 'a states()
  // that throws' test above proves the route's OWN try/catch works for any
  // error. This proves the specific case the ticket is about — a REAL
  // JiraProvider, backed by the fake Jira client, actually throwing on a
  // getProjectStatuses 403 (missing Browse Projects permission) — still
  // degrades cleanly, rather than assuming Jira's error shape (`err.status`,
  // no `.response`) happens to behave the same as a generic `Error`.
  test('a REAL Jira getProjectStatuses 403 (missing Browse Projects) still degrades to the text-input fallback', async () => {
    const jiraClient = createFakeJiraClient({ projects: [{ id: '10001', key: 'ENG', name: 'Engineering' }] });
    jiraClient.getProjectStatuses = async () => {
      const err = new Error('Jira API GET /rest/api/3/project/ENG/statuses failed: Forbidden — missing Browse Projects permission');
      err.status = 403;
      throw err;
    };
    // `client` (not just `clientFactory`) is set directly: this harness's
    // `scope` is the fake provider's bare 'tok' string (mirrors Linear), not a
    // Jira `{email,apiToken,site}` credential object, so `_clientFor` takes
    // its boot-configured-client fallback branch, same as a real single-tenant
    // DI setup.
    const realJiraProvider = new JiraProvider({ client: jiraClient, clientFactory: () => jiraClient, site: 'https://acme.atlassian.net' });
    const provider = fakeProvider({
      states: (scope, teamId) => realJiraProvider.states(scope, teamId),
    });
    const res = await call({ provider });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(/<input[^>]*name="stateId"/.test(res.body), 'degraded to the text input');
    assert.ok(!/<select[^>]*name="stateId"/.test(res.body));
  });
});

// LIN-2052: a GitHub-backed task edit has no Priority control, pinned beside the
// Jira priority pins (the F4 merge pin below and render-task-edit.test.js). The fake
// provider carries GitHub's REAL ui, so this fails if the GitHub provider stops
// overriding priority, not just if the renderer changes.
describe('GitHub-backed task edit hides priority (LIN-2052)', () => {
  test('the route renders no priority control for a GitHub-bound issue', async () => {
    const provider = fakeProvider({ ui: { ...new GitHubProvider().ui } });
    const res = await call({ provider });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.includes('data-testid="task-edit-form"'), 'the edit form still renders');
    assert.ok(
      !res.body.includes('data-testid="task-edit-priority"'),
      'GitHub cannot save priority; a rendered control would be a silent no-op on submit',
    );
  });
});

// =============================================================================
// The merge-resolution pin (LIN-1886 review F4 × LIN-1904)
// =============================================================================
//
// LIN-1904 replaced this route's `getProviderForWorkspace(workspace)` — the
// workspace's ACTIVE provider — with `resolveIssueBinding(workspace, source)`,
// the ISSUE's own binding. LIN-1886 independently added `ui` to the page
// options so the priority control can be hidden for a provider that cannot
// honour it (Jira). Merging the two is a correctness decision, not a textual
// one, and NEITHER side's tests reach it: `render-task-edit.test.js:237` passes
// `{ ui: { priority: false } }` straight to the RENDERER, never exercising the
// route's choice of provider, and LIN-1904's tests predate the flag. A wrong
// resolution — reading `ui` off the active provider — is silently green.
//
// So this is that test. It pins the resolution actually taken: `ui` comes from
// the PER-BINDING provider. The only variable between the two cases below is
// the `source` query param.
describe('ui is read off the ISSUE\'s binding, not the workspace\'s active provider (F4 merge pin)', () => {
  /** A two-binding workspace: active provider honours priority, the secondary one does not. */
  function twoBindingWorkspace() {
    const active = fakeProvider({ priority: true });
    const secondary = fakeProvider({ priority: false });
    return {
      active,
      secondary,
      bindings: [
        { provider: active, scope: 'ws-1', credentials: { token: 'tok' } },
        { provider: secondary, scope: 'ws-2', credentials: { token: 'other-tok' } },
      ],
    };
  }

  test('a foreign-bound issue hides the priority control even in a priority-honouring workspace', async () => {
    const { active, secondary, bindings } = twoBindingWorkspace();
    const res = await call({ provider: active, bindings, source: secondary });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(
      !res.body.includes('data-testid="task-edit-priority"'),
      'reading ui off the ACTIVE provider here would render a priority <select> the '
      + 'resolved provider silently drops on submit — the D3 harm ui.priority exists to prevent',
    );
  });

  test('the same workspace still renders it for an issue bound to the active provider', async () => {
    const { active, bindings } = twoBindingWorkspace();
    const res = await call({ provider: active, bindings, source: active });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(
      res.body.includes('data-testid="task-edit-priority"'),
      'the pin must not degenerate into hiding priority for everyone',
    );
  });

  test('an absent source falls back to the active provider\'s ui (single-binding workspaces unaffected)', async () => {
    const { active, bindings } = twoBindingWorkspace();
    const res = await call({ provider: active, bindings });
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.includes('data-testid="task-edit-priority"'));
  });
});
