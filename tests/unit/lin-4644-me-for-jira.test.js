// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4644: "Me" for Jira. Harbour knows who signed in with Jira (the `displayName` stored at sign-in, LIN-4493), so the
 * assignee filter offers Me on Jira and resolves it to that name, and never to `provider.viewer(scope)`, whose call scope in
 * a Jira workspace is the credential holder's.
 *
 * Witnesses, each run on the real server.js source (sliced and run in a vm, as tests/unit/lin-4494-home-assignee.test.js
 * does, since server.js is not import-safe):
 *  1. A Jira `?assignee=me` with a stored name resolves to it and never calls viewer(). Before: "all".
 *  2. The wrong-person guard: Jira with `supports('viewer')` true and a viewer naming someone else, signed-in account with
 *     no stored name. Me is not offered and does not resolve to that other person.
 *  3. Offered exactly when honoured: canFilterByMeFor on Jira follows the stored name; other providers keep
 *     `supports('viewer')` and read no name to decide.
 *  4. One people read per request, however many times Home asks.
 *  5. Every place that offers Me asks canFilterByMeFor, so Home, /backlog and the post-401 refresh cannot drift.
 *  6. The retired "never ran live" claims do not come back in lib/ or tests/.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { renderDashboardAfterRefresh } from '../../lib/dashboard-refresh.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER_SRC = readFileSync(join(ROOT, 'server.js'), 'utf8');

/** resolveAssigneeSelection through to the next route docstring: it carries meIsStoredNameOnly and canFilterByMeFor. */
function sliceMeRule() {
  const startIdx = SERVER_SRC.indexOf('async function resolveAssigneeSelection(req, provider, scope, rawAssignee = req.query.assignee) {');
  assert.notEqual(startIdx, -1, 'expected resolveAssigneeSelection in server.js');
  const endIdx = SERVER_SRC.indexOf('\n/**\n * Workspace project view', startIdx);
  assert.notEqual(endIdx, -1, 'expected the docstring marker bounding the Me rule');
  return SERVER_SRC.slice(startIdx, endIdx);
}

/** A provider as the Me rule sees it: its name, whether it declares viewer, and a counted viewer(). */
function makeProvider({ name = 'jira', supportsViewer = false, viewerName = 'Credential Holder' } = {}) {
  const calls = { viewer: 0 };
  return {
    name,
    calls,
    supports: (method) => method === 'viewer' && supportsViewer,
    viewer: async () => { calls.viewer += 1; return { name: viewerName }; },
  };
}

function loadMeRule({ stored = null } = {}) {
  const reads = { stored: 0 };
  const context = vm.createContext({
    console: { error() {} },
    storedPersonNameOf: async () => { reads.stored += 1; return stored; },
  });
  const fns = vm.runInContext(`${sliceMeRule()}\n({ resolveAssigneeSelection, canFilterByMeFor })`, context);
  return { ...fns, reads };
}

// The VM's objects come from another realm: a JSON round-trip makes them this realm's plain values.
const plain = (value) => JSON.parse(JSON.stringify(value));
const signedIn = (assignee = 'me') => ({ query: { assignee }, session: { accountId: 'acc-ann' }, workspace: { urlKey: 'acme' } });

describe('witness 1: a Jira ?assignee=me resolves to the signed-in person', () => {
  test('the stored sign-in name answers, and viewer() is never called', async () => {
    const { resolveAssigneeSelection } = loadMeRule({ stored: 'Ann Example' });
    const provider = makeProvider();
    const out = plain(await resolveAssigneeSelection(signedIn(), provider, { token: 'x' }));
    assert.deepEqual(out, { selectedAssignee: 'me', resolvedAssigneeName: 'Ann Example' });
    assert.equal(provider.calls.viewer, 0);
  });

  test('the same holds once Jira declares viewer (PR #2580), so the two can land in either order', async () => {
    const { resolveAssigneeSelection } = loadMeRule({ stored: 'Ann Example' });
    const provider = makeProvider({ supportsViewer: true });
    const out = plain(await resolveAssigneeSelection(signedIn(), provider, { token: 'x' }));
    assert.deepEqual(out, { selectedAssignee: 'me', resolvedAssigneeName: 'Ann Example' });
    assert.equal(provider.calls.viewer, 0);
  });
});

describe('witness 2: Me on Jira is never the workspace credential holder', () => {
  test('no stored name: Me resolves to all, not to the person viewer() names', async () => {
    const { resolveAssigneeSelection } = loadMeRule({ stored: null });
    const provider = makeProvider({ supportsViewer: true, viewerName: 'Credential Holder' });
    const out = plain(await resolveAssigneeSelection(signedIn(), provider, { token: 'x' }));
    assert.deepEqual(out, { selectedAssignee: 'all', resolvedAssigneeName: null });
    assert.equal(provider.calls.viewer, 0, 'viewer() is the credential holder on Jira and is never asked');
  });

  test('no stored name: the Me row is not offered either', async () => {
    const { canFilterByMeFor } = loadMeRule({ stored: null });
    assert.equal(await canFilterByMeFor(signedIn(), makeProvider({ supportsViewer: true })), false);
  });

  test('a signed-out request reads no name and gets all', async () => {
    const { resolveAssigneeSelection, reads } = loadMeRule({ stored: 'Ann Example' });
    const provider = makeProvider({ supportsViewer: true });
    const req = { query: { assignee: 'me' }, session: {}, workspace: { urlKey: 'acme' } };
    assert.deepEqual(plain(await resolveAssigneeSelection(req, provider, {})), { selectedAssignee: 'all', resolvedAssigneeName: null });
    assert.equal(reads.stored, 0);
    assert.equal(provider.calls.viewer, 0);
  });
});

describe('witness 3: the Me row is offered exactly when it can be honoured', () => {
  test('Jira offers Me when the signed-in account has a stored name', async () => {
    const { canFilterByMeFor } = loadMeRule({ stored: 'Ann Example' });
    assert.equal(await canFilterByMeFor(signedIn(), makeProvider()), true);
  });

  test('Jira offers no Me for an account with no stored name', async () => {
    const { canFilterByMeFor } = loadMeRule({ stored: null });
    assert.equal(await canFilterByMeFor(signedIn(), makeProvider()), false);
  });

  test('other providers keep supports(viewer), and read no stored name to decide', async () => {
    for (const name of ['linear', 'github', 'local']) {
      const on = loadMeRule({ stored: null });
      assert.equal(await on.canFilterByMeFor(signedIn(), makeProvider({ name, supportsViewer: true })), true, `${name} with viewer`);
      const off = loadMeRule({ stored: 'Ann Example' });
      assert.equal(await off.canFilterByMeFor(signedIn(), makeProvider({ name, supportsViewer: false })), false, `${name} without viewer`);
      assert.equal(on.reads.stored + off.reads.stored, 0, `${name}: the offer reads no name`);
    }
  });

  test('other providers still fall back to viewer() when no name is stored (LIN-4494, unchanged)', async () => {
    const { resolveAssigneeSelection } = loadMeRule({ stored: null });
    const provider = makeProvider({ name: 'linear', supportsViewer: true, viewerName: 'From Linear' });
    const out = plain(await resolveAssigneeSelection(signedIn(), provider, {}));
    assert.deepEqual(out, { selectedAssignee: 'me', resolvedAssigneeName: 'From Linear' });
    assert.equal(provider.calls.viewer, 1);
  });

  test('the post-401 refresh renders the canFilterByMe its caller passes, not a provider read', async () => {
    let options = null;
    const res = { send(body) { this.body = body; return this; } };
    const deps = {
      customPromptsStore: { list: async () => [] },
      getDeployInfo: () => ({}),
      getFeatureFlags: () => ({}),
      // A provider that would answer false if the refresh read it: the refresh must not.
      getProviderForWorkspace: () => ({ name: 'jira', supports: () => false }),
      fetchAndPrepareProjects: async () => ({ projectTrees: [], inProgressTrees: [], recentActivityTrees: [], teams: [], availableAssignees: [] }),
      resolveRunControls: async () => ({ runControls: false, runSetup: false }),
      homeRowStates: async () => null,
      orderIssuesForSwipe: () => [],
      renderPage: (...args) => { options = args[4]; return '<html/>'; },
      writeTaskFacts: () => ({ written: false }),
    };
    const workspace = { id: 'ws-1', urlKey: 'acme', provider: 'jira' };
    const session = { accountId: 'acc-ann', workspaces: [workspace] };
    const assigneeState = { selectedAssignee: 'all', resolvedAssigneeName: null };
    await renderDashboardAfterRefresh(deps, { workspace, session, teamId: null, assigneeState, canFilterByMe: true, openRouterSource: null, res });
    assert.equal(options.canFilterByMe, true);
    await renderDashboardAfterRefresh(deps, { workspace, session, teamId: null, assigneeState, canFilterByMe: false, openRouterSource: null, res });
    assert.equal(options.canFilterByMe, false);
  });
});

describe('witness 4: the stored name is read once per request', () => {
  test('two asks on one request share one people read; a new request reads again', async () => {
    const start = SERVER_SRC.indexOf('function storedPersonNameOf(req) {');
    const end = SERVER_SRC.indexOf('\n/**', start);
    assert.ok(start !== -1 && end !== -1, 'expected storedPersonNameOf and readStoredPersonName in server.js');
    const calls = { storedNameOf: 0 };
    const context = vm.createContext({
      console: { error() {} },
      storedNameOf: async () => { calls.storedNameOf += 1; return 'Ann Example'; },
      listWorkspacePeople: async () => [],
      canonicalAccountIdOf: async (id) => id,
    });
    const storedPersonNameOf = vm.runInContext(`${SERVER_SRC.slice(start, end)}\nstoredPersonNameOf`, context);
    const req = signedIn();
    assert.equal(await storedPersonNameOf(req), 'Ann Example');
    assert.equal(await storedPersonNameOf(req), 'Ann Example');
    assert.equal(calls.storedNameOf, 1);
    await storedPersonNameOf(signedIn());
    assert.equal(calls.storedNameOf, 2);
    assert.equal(await storedPersonNameOf({ session: {}, workspace: { urlKey: 'acme' } }), null, 'signed out reads nothing');
    assert.equal(calls.storedNameOf, 2);
  });
});

describe('witness 5: every place that offers Me asks the one rule', () => {
  test('Home and /backlog ask canFilterByMeFor, and no Me offer reads supports(viewer) directly', () => {
    const asks = SERVER_SRC.match(/const canFilterByMe = await canFilterByMeFor\(req, provider\);/g) || [];
    assert.equal(asks.length, 2, 'Home and /backlog');
    assert.doesNotMatch(SERVER_SRC, /canFilterByMe\s*[:=]\s*provider\.supports\('viewer'\)/);
  });

  test('the post-401 refresh is handed canFilterByMeFor\'s answer, and does not read the provider itself', () => {
    assert.match(SERVER_SRC, /const canFilterByMe = await canFilterByMeFor\(\{ session, workspace \}, getProviderForWorkspace\(workspace\)\);/);
    const refresh = readFileSync(join(ROOT, 'lib/dashboard-refresh.js'), 'utf8');
    assert.doesNotMatch(refresh, /supports\('viewer'\)\s*[,)]/);
    assert.doesNotMatch(refresh, /getProviderForWorkspace\(/);
  });
});

describe('witness 6: Jira sign-in is not said to have never run live', () => {
  const RETIRED = [/No live Atlassian/i, /live Atlassian (OAuth )?app exists/i, /doc-derived, unobserved/i];
  function* jsFiles(dir) {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules') continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) yield* jsFiles(path);
      else if (path.endsWith('.js') || path.endsWith('.mjs')) yield path;
    }
  }

  test('the retired phrases are absent from lib/, routes/ and tests/', () => {
    const self = fileURLToPath(import.meta.url);
    const hits = [];
    for (const dir of ['lib', 'routes', 'tests']) {
      for (const path of jsFiles(join(ROOT, dir))) {
        if (path === self) continue;
        const text = readFileSync(path, 'utf8');
        for (const phrase of RETIRED) if (phrase.test(text)) hits.push(`${relative(ROOT, path)}: ${phrase}`);
      }
    }
    assert.deepEqual(hits, []);
  });

  test('the OAuth module says what was seen live and keeps rotation unconfirmed', () => {
    const oauth = readFileSync(join(ROOT, 'lib/providers/jira/oauth.js'), 'utf8');
    assert.match(oauth, /Sign-in with Jira runs live/);
    assert.match(oauth, /NOT observed, and still taken from Atlassian's documentation: that refresh\n \* tokens rotate/);
  });
});

describe('LIN-3092: a viewer that answers for an app is never Me (GitHub)', () => {
  // GitHub's viewer() is the App's bot account (the agent API's identity), declared by viewerIsSignedInPerson: false.
  const githubLike = () => ({ ...makeProvider({ name: 'github', supportsViewer: true, viewerName: 'harbour-app[bot]' }), viewerIsSignedInPerson: false });

  test('canFilterByMeFor offers no Me row, even with a stored name, and reads no name to decide', async () => {
    const { canFilterByMeFor, reads } = loadMeRule({ stored: 'Ann Example' });
    assert.equal(await canFilterByMeFor(signedIn(), githubLike()), false);
    assert.equal(reads.stored, 0);
  });

  test('?assignee=me resolves to "all", never to the bot, and viewer() is never called', async () => {
    const { resolveAssigneeSelection } = loadMeRule({ stored: 'Ann Example' });
    const provider = githubLike();
    const out = plain(await resolveAssigneeSelection(signedIn(), provider, { repo: 'o/r', token: 'x' }));
    assert.deepEqual(out, { selectedAssignee: 'all', resolvedAssigneeName: null });
    assert.equal(provider.calls.viewer, 0);
  });

  test('the real GitHubProvider declares it', async () => {
    const { GitHubProvider } = await import('../../lib/providers/github/index.js');
    const provider = new GitHubProvider();
    assert.equal(provider.supports('viewer'), true);
    assert.equal(provider.viewerIsSignedInPerson, false);
  });
});
