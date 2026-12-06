// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3092: a GitHub workspace answers the agent API's reads, and can create labels.
 *
 * Before: `GET /api/proxy/me`, `/projects`, `/issues` and `/issues/{id}` answered
 * 422 CAPABILITY_NOT_SUPPORTED on GitHub (GitHubProvider never implemented
 * `viewer`/`projects`/`issues`/`issueDetail`), closed issues could not be read at
 * all, and a label could only be made in GitHub's settings.
 *
 * The route tests drive the real `createProxyRoutes` with a real GitHubProvider
 * over the in-memory fake client. The fake returns null for a missing issue where
 * the real client THROWS a 404 (docs/areas/providers.md, LIN-4645), so the
 * missing-issue cases drive a throwing stub as well. The pagination cases drive
 * the real `createGitHubClient` over a stub fetch, since the walks live there.
 */
process.env.NODE_ENV = 'test';

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp, call, makeFakeProvider } from './lib/proxy-fake-deps.js';
import { GitHubProvider } from '../../lib/providers/github/index.js';
import { createGitHubClient } from '../../lib/providers/github/client.js';
import { createFakeGitHubClient } from '../../lib/providers/github/fake-client.js';
import { PROVIDER_SURFACE, LabelExistsError } from '../../lib/providers/interface.js';

const REPO = 'octocat/hello-world';

function ghIssue(number, { state = 'open', pr = false, labels = [], milestone = null } = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: `body ${number}`,
    state,
    state_reason: state === 'closed' ? 'completed' : null,
    closed_at: state === 'closed' ? '2026-03-01T00:00:00Z' : null,
    created_at: '2026-01-01T00:00:00Z',
    html_url: `https://github.com/${REPO}/issues/${number}`,
    labels,
    milestone,
    ...(pr ? { pull_request: { url: 'x' } } : {}),
  };
}

function comment(i) {
  // Minute-spaced, so oldest-first order is checkable.
  const at = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
  return { id: 1000 + i, body: `c${i}`, created_at: at, user: { id: 500 + (i % 3), login: `user${i % 3}` } };
}

/** A GitHubProvider over a fake repo, and an app whose workspace resolves to it. */
function githubWorld(seed = {}, { scope = REPO } = {}) {
  const fake = createFakeGitHubClient({ [REPO]: seed, ...(seed._users ? { _users: seed._users } : {}) });
  const provider = new GitHubProvider({ client: fake, repo: REPO, clientFactory: () => fake });
  const app = buildApp({
    provider,
    resolveWorkspaceAccess: async () => ({ token: scope, reason: 'ok' }),
    getWorkspaceAccessToken: async () => scope,
  });
  return { fake, provider, app };
}

const savedSlug = process.env.GITHUB_APP_SLUG;
afterEach(() => {
  if (savedSlug === undefined) delete process.env.GITHUB_APP_SLUG;
  else process.env.GITHUB_APP_SLUG = savedSlug;
});

// ---------------------------------------------------------------------------
// The strongest catch: a read regressing to 422 fails here.
// ---------------------------------------------------------------------------
describe('LIN-3092 — GitHub implements every agent API read, and createLabel', () => {
  test('supports() is true for every PROVIDER_SURFACE.apiReads method and createLabel; ui.issueDetail follows', () => {
    const provider = new GitHubProvider();
    for (const method of PROVIDER_SURFACE.apiReads) assert.equal(provider.supports(method), true, method);
    assert.equal(provider.supports('createLabel'), true);
    assert.equal(provider.ui.issueDetail, true);
  });

  test('each read answers 200 over HTTP (none is CAPABILITY_NOT_SUPPORTED)', async () => {
    process.env.GITHUB_APP_SLUG = 'harbour-app';
    const { app } = githubWorld({ issues: [ghIssue(1)], _users: { 'harbour-app[bot]': { id: 99, login: 'harbour-app[bot]' } } }, { scope: { repo: REPO, token: 'inst' } });
    for (const path of ['/api/proxy/me', '/api/proxy/projects', '/api/proxy/issues', '/api/proxy/issues/1']) {
      const res = await call(app, 'GET', path);
      assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
    }
  });

  test('relations and comment edit/delete stay declined (the gap list), so the fix is not a blanket yes', () => {
    const provider = new GitHubProvider();
    for (const method of ['relations', 'createRelation', 'deleteRelation', 'updateComment', 'deleteComment', 'cycles', 'uploadFile']) {
      assert.equal(provider.supports(method), false, method);
    }
  });
});

// ---------------------------------------------------------------------------
// GET /api/proxy/issues with ?state=
// ---------------------------------------------------------------------------
describe('LIN-3092 — GET /api/proxy/issues on GitHub: state filter and an honest page walk', () => {
  // 250 issues: every third closed, every seventh a pull request.
  const SEED = Array.from({ length: 250 }, (_, k) => {
    const n = k + 1;
    return ghIssue(n, { state: n % 3 === 0 ? 'closed' : 'open', pr: n % 7 === 0 });
  });
  const expected = (pred) => SEED.filter(i => !i.pull_request && pred(i)).map(i => `#${i.number}`).sort();

  async function walk(app, query) {
    const seen = [];
    let after = null;
    for (let guard = 0; guard < 20; guard++) {
      const q = new URLSearchParams({ limit: '100', ...query, ...(after ? { after } : {}) });
      const res = await call(app, 'GET', `/api/proxy/issues?${q}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      seen.push(...res.body.issues);
      if (!res.body.pageInfo.hasNextPage) return seen;
      after = res.body.pageInfo.endCursor;
    }
    throw new Error('walk did not end');
  }

  test('state=all walks every issue exactly once, no pull request, across page seams', async () => {
    const { app } = githubWorld({ issues: SEED });
    const seen = await walk(app, { state: 'all' });
    const ids = seen.map(i => i.identifier);
    assert.equal(new Set(ids).size, ids.length, 'no issue twice');
    assert.deepEqual([...ids].sort(), expected(() => true));
  });

  test('the default is open; state=closed reads closed issues, each carrying its state', async () => {
    const { app } = githubWorld({ issues: SEED });
    const open = await walk(app, {});
    assert.deepEqual(open.map(i => i.identifier).sort(), expected(i => i.state === 'open'));
    const closed = await walk(app, { state: 'closed' });
    assert.deepEqual(closed.map(i => i.identifier).sort(), expected(i => i.state === 'closed'));
    for (const issue of closed) {
      assert.equal(issue.state.type, 'completed');
      assert.equal(issue.completedAt, '2026-03-01T00:00:00Z');
    }
  });

  test('a changed limit mid-walk cannot shift the pages: the cursor carries the page size', async () => {
    const { app } = githubWorld({ issues: SEED });
    const first = await call(app, 'GET', '/api/proxy/issues?state=all&limit=100');
    const second = await call(app, 'GET', `/api/proxy/issues?state=all&limit=7&after=${encodeURIComponent(first.body.pageInfo.endCursor)}`);
    const firstIds = first.body.issues.map(i => i.identifier);
    for (const issue of second.body.issues) assert.ok(!firstIds.includes(issue.identifier), `${issue.identifier} repeated`);
    assert.ok(second.body.issues.length > 7, 'the second page kept the first page\'s size');
  });

  test('a value outside open|closed|all is 400', async () => {
    const { app } = githubWorld({ issues: SEED });
    const res = await call(app, 'GET', '/api/proxy/issues?state=done');
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'state must be one of open, closed, all');
  });

  test('a cursor this provider did not mint is 400, not 500', async () => {
    const { app } = githubWorld({ issues: SEED });
    for (const after of ['abc', '0:100', '2:500', '2']) {
      const res = await call(app, 'GET', `/api/proxy/issues?after=${encodeURIComponent(after)}`);
      assert.equal(res.status, 400, `${after}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, 'INVALID_INPUT');
      assert.match(res.body.error, /Invalid page cursor/);
    }
  });

  test('a teamId is refused 400 (GitHub has no teams), never dropped', async () => {
    const { app } = githubWorld({ issues: SEED });
    const res = await call(app, 'GET', '/api/proxy/issues?teamId=eng');
    assert.equal(res.status, 400);
    assert.match(res.body.error, /no teams/);
  });

  test('a provider without a state filter is refused 400 naming it; without state its call is unchanged', async () => {
    const calls = [];
    const provider = { ...makeFakeProvider(), ui: { displayName: 'Linear' }, issues: async (_t, opts) => { calls.push(opts); return { nodes: [], pageInfo: {} }; } };
    const app = buildApp({ provider });
    const refused = await call(app, 'GET', '/api/proxy/issues?state=closed');
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, 'The state filter is not supported on Linear workspaces: omit state');
    assert.deepEqual(calls, []);
    const plain = await call(app, 'GET', '/api/proxy/issues');
    assert.equal(plain.status, 200);
    assert.deepEqual(calls, [{ teamId: null, first: 50, after: null }]);
  });

  test('provider: a full raw page of pull requests is an empty page that says more remain', async () => {
    const prs = Array.from({ length: 5 }, (_, k) => ghIssue(k + 1, { pr: true }));
    const provider = new GitHubProvider({ client: { listIssuesPage: async () => prs } });
    const page = await provider.issues(REPO, { first: 5 });
    assert.deepEqual(page.nodes, []);
    assert.deepEqual(page.pageInfo, { hasNextPage: true, endCursor: '2:5' });
  });

  test('provider: per_page is capped at GitHub\'s 100 whatever limit allows', async () => {
    const seen = [];
    const provider = new GitHubProvider({ client: { listIssuesPage: async (_r, opts) => { seen.push(opts); return []; } } });
    await provider.issues(REPO, { first: 250 });
    assert.deepEqual(seen, [{ state: 'open', page: 1, perPage: 100 }]);
  });
});

// ---------------------------------------------------------------------------
// GET /api/proxy/issues/{id}
// ---------------------------------------------------------------------------
describe('LIN-3092 — GET /api/proxy/issues/{id} on GitHub', () => {
  const comments = Array.from({ length: 130 }, (_, i) => comment(i));

  test('12 and #12 (sent %2312) both read the issue: description, labels, state, milestone, every comment oldest-first', async () => {
    const issue = { ...ghIssue(12, { labels: [{ name: 'bug' }], milestone: { number: 3, title: 'M3' } }), comments: [...comments].reverse() };
    const { app } = githubWorld({ issues: [issue] });
    for (const id of ['12', '%2312']) {
      const res = await call(app, 'GET', `/api/proxy/issues/${id}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const body = res.body;
      assert.equal(body.identifier, '#12');
      assert.equal(body.description, 'body 12');
      assert.deepEqual(body.labels, ['bug']);
      assert.deepEqual(body.project, { id: '3', name: 'M3' });
      assert.equal(body.state.type, 'unstarted');
      assert.equal(body.comments.length, 130);
      assert.deepEqual(body.comments.map(c => c.body), comments.map(c => c.body));
      assert.deepEqual(body.comments[1].user, { id: '501', name: 'user1' });
      assert.equal(body.parent, null);
      assert.deepEqual(body.children, []);
      assert.deepEqual(body.relations, []);
      assert.equal(body.truncated, undefined, 'nothing was cut');
      assert.ok(body.untrustedText, 'tracker text is marked untrusted (LIN-4680)');
      assert.equal(body.url, undefined, 'the deep link is neutralised');
    }
  });

  test('a closed issue reads, with completedAt', async () => {
    const { app } = githubWorld({ issues: [ghIssue(4, { state: 'closed' })] });
    const res = await call(app, 'GET', '/api/proxy/issues/4');
    assert.equal(res.status, 200);
    assert.equal(res.body.state.type, 'completed');
    assert.equal(res.body.completedAt, '2026-03-01T00:00:00Z');
  });

  test('a pull request number, a non-numeric id and a missing number are 404 Issue not found', async () => {
    const { app } = githubWorld({ issues: [ghIssue(5, { pr: true })] });
    for (const id of ['5', 'abc', '404']) {
      const res = await call(app, 'GET', `/api/proxy/issues/${id}`);
      assert.equal(res.status, 404, id);
      assert.equal(res.body.error, 'Issue not found');
    }
  });

  test('a cut comment walk is named in truncated.comments', async () => {
    const cut = [comment(1)];
    cut.truncated = true;
    const provider = new GitHubProvider({ client: { getIssue: async () => ghIssue(9), listComments: async () => cut } });
    const detail = await provider.issueDetail(REPO, '9');
    assert.deepEqual(detail.truncated, { comments: true });
  });

  test('fetchIssueComments reads the same full walk (130, not the first 100)', async () => {
    const { provider } = githubWorld({ issues: [{ ...ghIssue(12), comments }] });
    const read = await provider.fetchIssueComments(REPO, '#12');
    assert.equal(read.length, 130);
    assert.equal(read[0].authorId, '500');
  });
});

// ---------------------------------------------------------------------------
// The real client throws 404 where the fake returns null.
// ---------------------------------------------------------------------------
describe('LIN-3092 — a missing issue on the REAL client shape (throws status 404) is a 404 at the route', () => {
  function throwingWorld() {
    const notFound = () => { const err = new Error('GitHub API GET /repos/x/issues/77 failed: Not Found'); err.status = 404; throw err; };
    const client = { getIssue: async () => notFound(), listLabels: async () => [{ name: 'bug' }], listComments: async () => [] };
    const provider = new GitHubProvider({ client });
    const app = buildApp({ provider, resolveWorkspaceAccess: async () => ({ token: REPO, reason: 'ok' }) });
    return { app, provider };
  }

  test('detail', async () => {
    const res = await call(throwingWorld().app, 'GET', '/api/proxy/issues/77');
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'Issue not found');
  });

  test('a write guard read (label add, description append)', async () => {
    const { app } = throwingWorld();
    const label = await call(app, 'POST', '/api/proxy/issues/77/labels', { body: { labelId: 'bug' } });
    assert.equal(label.status, 404, JSON.stringify(label.body));
    assert.equal(label.body.error, 'Issue not found');
    const append = await call(app, 'POST', '/api/proxy/issues/77/description/append', { body: { block: 'x' } });
    assert.equal(append.status, 404, JSON.stringify(append.body));
    assert.equal(append.body.error, 'Issue not found');
  });

  test('every provider read of one issue answers null, not a throw', async () => {
    const { provider } = throwingWorld();
    assert.equal(await provider.issueWriteGuard(REPO, '77'), null);
    assert.equal(await provider.issueDescription(REPO, '77'), null);
    assert.equal(await provider.issueLabels(REPO, '77'), null);
    assert.deepEqual(await provider.updateIssueLabels(REPO, '77', ['bug']), { success: false, issue: null });
    await assert.rejects(provider.fetchIssueFields(REPO, '77'), /Issue not found: 77/);
  });

  test('any other upstream failure still throws', async () => {
    const provider = new GitHubProvider({ client: { getIssue: async () => { const e = new Error('boom'); e.status = 500; throw e; } } });
    await assert.rejects(provider.issueWriteGuard(REPO, '1'), /boom/);
  });
});

// ---------------------------------------------------------------------------
// GET /api/proxy/projects and /api/proxy/me
// ---------------------------------------------------------------------------
describe('LIN-3092 — GET /api/proxy/projects and /api/proxy/me on GitHub', () => {
  test('projects are the open milestones, ids that createIssue\'s projectId takes', async () => {
    const milestones = [
      ...Array.from({ length: 120 }, (_, k) => ({ number: k + 1, title: `M${k + 1}`, state: 'open', description: null })),
      ...Array.from({ length: 5 }, (_, k) => ({ number: 200 + k, title: `Old ${k}`, state: 'closed' })),
    ];
    const { app, fake } = githubWorld({ milestones });
    const res = await call(app, 'GET', '/api/proxy/projects');
    assert.equal(res.status, 200);
    assert.equal(res.body.projects.length, 120);
    assert.ok(!res.body.projects.some(p => p.id === REPO), 'the board container is not a project');
    assert.deepEqual(res.body.projects[2], { id: '3', name: 'M3', content: null });

    const created = await call(app, 'POST', '/api/proxy/issues', { body: { title: 'filed', projectId: res.body.projects[2].id } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const stored = await fake.getIssue(REPO, created.body.issue.id);
    assert.equal(stored.milestone.number, 3);
  });

  test('a projectId read from /projects past the 100th milestone resolves on POST /issues (the board\'s one-page read would 422)', async () => {
    const milestones = Array.from({ length: 150 }, (_, k) => ({ number: k + 1, title: `M${k + 1}`, state: 'open', description: null }));
    const { app, fake } = githubWorld({ milestones });
    assert.equal((await fake.listMilestones(REPO)).length, 100, 'the board read is one page, as the real client\'s is');
    const listed = await call(app, 'GET', '/api/proxy/projects');
    assert.equal(listed.body.projects.length, 150);
    const id = listed.body.projects[139].id;
    assert.equal(id, '140');
    const created = await call(app, 'POST', '/api/proxy/issues', { body: { title: 'filed late', projectId: id } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal((await fake.getIssue(REPO, created.body.issue.id)).milestone.number, 140);
  });

  test('me on the App path is the App\'s bot account, read by its login', async () => {
    process.env.GITHUB_APP_SLUG = 'harbour-app';
    const { app } = githubWorld({ _users: { 'harbour-app[bot]': { id: 4242, login: 'harbour-app[bot]' } } }, { scope: { repo: REPO, token: 'inst' } });
    const res = await call(app, 'GET', '/api/proxy/me');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { id: '4242', name: 'harbour-app[bot]', email: null });
  });

  test('me with GITHUB_APP_SLUG unset names the setting (500 PROVIDER_NOT_CONFIGURED), not the generic failure', async () => {
    delete process.env.GITHUB_APP_SLUG;
    const { app } = githubWorld({}, { scope: { repo: REPO, token: 'inst' } });
    const res = await call(app, 'GET', '/api/proxy/me');
    assert.equal(res.status, 500);
    assert.equal(res.body.code, 'PROVIDER_NOT_CONFIGURED');
    assert.equal(res.body.retryable, false);
    assert.match(res.body.error, /GITHUB_APP_SLUG/);
  });

  test('me on a bare repo scope (boot client, PAT) reads /user', async () => {
    const { app } = githubWorld({});
    const res = await call(app, 'GET', '/api/proxy/me');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { id: '1', name: 'tester', email: null });
  });
});

// ---------------------------------------------------------------------------
// POST /api/proxy/labels
// ---------------------------------------------------------------------------
describe('LIN-3092 — POST /api/proxy/labels', () => {
  test('creates a label whose id is at once listed and usable by addLabel', async () => {
    const { app, fake } = githubWorld({ labels: [{ name: 'bug', color: 'd73a4a' }], issues: [ghIssue(7)] });
    const created = await call(app, 'POST', '/api/proxy/labels', { body: { name: ' triage ', color: '#A2EEEF', description: 'needs a look' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body, { success: true, label: { id: 'triage', name: 'triage', color: 'a2eeef' } });

    const listed = await call(app, 'GET', '/api/proxy/labels');
    assert.ok(listed.body.labels.some(l => l.id === 'triage'));

    const added = await call(app, 'POST', '/api/proxy/issues/7/labels', { body: { labelId: created.body.label.id } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual((await fake.getIssue(REPO, 7)).labels.map(l => l.name), ['triage']);
  });

  test('a name already taken (any case) is 409 LABEL_EXISTS', async () => {
    const { app } = githubWorld({ labels: [{ name: 'Bug' }] });
    const res = await call(app, 'POST', '/api/proxy/labels', { body: { name: 'bug' } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'LABEL_EXISTS');
  });

  test('the real client\'s 422 already_exists body maps to LabelExistsError', async () => {
    const fetchImpl = async () => ({
      ok: false, status: 422, statusText: 'Unprocessable Entity',
      text: async () => JSON.stringify({ message: 'Validation Failed', errors: [{ resource: 'Label', code: 'already_exists', field: 'name' }] }),
    });
    const provider = new GitHubProvider({ client: createGitHubClient({ token: 't', fetchImpl }) });
    await assert.rejects(provider.createLabel(REPO, { name: 'bug' }), LabelExistsError);
  });

  test('another 422 is not read as a duplicate', async () => {
    const fetchImpl = async () => ({
      ok: false, status: 422, statusText: 'Unprocessable Entity',
      text: async () => JSON.stringify({ message: 'Validation Failed', errors: [{ resource: 'Label', code: 'invalid', field: 'color' }] }),
    });
    const provider = new GitHubProvider({ client: createGitHubClient({ token: 't', fetchImpl }) });
    await assert.rejects(provider.createLabel(REPO, { name: 'x' }), (err) => !(err instanceof LabelExistsError) && err.status === 422);
  });

  test('bad fields are refused 400, never skipped', async () => {
    const { app, fake } = githubWorld({});
    const cases = [
      [{}, 'name is required'],
      [{ name: '   ' }, 'name is required'],
      [{ name: 'x'.repeat(51) }, 'name exceeds maximum length of 50'],
      [{ name: 'ok', color: 'zzz' }, 'color must be 6 hex digits, e.g. "d73a4a" or "#d73a4a"'],
      [{ name: 'ok', color: null }, 'color must be 6 hex digits, e.g. "d73a4a" or "#d73a4a"'],
      [{ name: 'ok', description: 'd'.repeat(101) }, 'description exceeds maximum length of 100'],
      [{ name: 'ok', description: 7 }, 'description must be a string'],
    ];
    for (const [body, error] of cases) {
      const res = await call(app, 'POST', '/api/proxy/labels', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error, error);
    }
    assert.deepEqual(await fake.listLabels(REPO), [], 'nothing was created');
  });

  test('a provider without createLabel answers 422 CAPABILITY_NOT_SUPPORTED', async () => {
    const provider = { ...makeFakeProvider(), supports: (m) => m !== 'createLabel' };
    const res = await call(buildApp({ provider }), 'POST', '/api/proxy/labels', { body: { name: 'x' } });
    assert.equal(res.status, 422);
    assert.equal(res.body.code, 'CAPABILITY_NOT_SUPPORTED');
  });
});

// ---------------------------------------------------------------------------
// The real client's walks
// ---------------------------------------------------------------------------
describe('LIN-3092 — createGitHubClient walks every page and says when it was cut', () => {
  function pagedFetch(all, seen) {
    return async (url) => {
      seen.push(url);
      const u = new URL(url);
      const page = Number(u.searchParams.get('page') || 1);
      const per = Number(u.searchParams.get('per_page') || 100);
      const body = all.slice((page - 1) * per, page * per);
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
  }

  test('130 comments across two pages', async () => {
    const seen = [];
    const client = createGitHubClient({ token: 't', fetchImpl: pagedFetch(Array.from({ length: 130 }, (_, i) => comment(i)), seen) });
    const out = await client.listComments(REPO, 12);
    assert.equal(out.length, 130);
    assert.equal(out.truncated, undefined);
    assert.equal(seen.length, 2);
  });

  test('a list longer than the cap is cut and flagged; one exactly at the cap is not; the walk stops reading at its bound', async () => {
    const rows = (n) => Array.from({ length: n }, (_, i) => ({ name: `l${i}` }));
    // 450 rows, cap 200: pages 1-2 fill the cap, page 3 is the one look-ahead that finds more; pages 4-5 are never read.
    const seen = [];
    const over = createGitHubClient({ token: 't', fetchImpl: pagedFetch(rows(450), seen) });
    const cut = await over.listLabels(REPO, { cap: 200 });
    assert.equal(cut.length, 200);
    assert.equal(cut.truncated, true);
    assert.equal(seen.length, Math.ceil(200 / 100) + 1, `read ${seen.length} pages: ${seen.join(' ')}`);
    assert.match(seen[seen.length - 1], /page=3$/);

    // Exactly at the cap: the look-ahead page is empty, so nothing is flagged and nothing past it is read.
    const exactSeen = [];
    const exact = createGitHubClient({ token: 't', fetchImpl: pagedFetch(rows(200), exactSeen) });
    const whole = await exact.listLabels(REPO, { cap: 200 });
    assert.equal(whole.length, 200);
    assert.equal(whole.truncated, undefined);
    assert.equal(exactSeen.length, Math.ceil(200 / 100) + 1);

    // The same bound holds for every walked list, not only labels.
    for (const read of ['listAllMilestones', 'listOpenMilestones']) {
      const s2 = [];
      const c = createGitHubClient({ token: 't', fetchImpl: pagedFetch(rows(450), s2) });
      const out = await c[read](REPO, { cap: 200 });
      assert.equal(out.length, 200, read);
      assert.equal(out.truncated, true, read);
      assert.equal(s2.length, 3, `${read} read ${s2.length} pages`);
    }
  });

  test('listAllMilestones asks for every state; the board\'s listMilestones is still one page', async () => {
    const seen = [];
    const client = createGitHubClient({ token: 't', fetchImpl: pagedFetch(Array.from({ length: 130 }, (_, i) => ({ number: i + 1 })), seen) });
    assert.equal((await client.listAllMilestones(REPO)).length, 130);
    assert.match(seen[0], /\/milestones\?state=all&per_page=100&page=1$/);
    assert.equal(seen.length, 2);
    seen.length = 0;
    assert.equal((await client.listMilestones(REPO)).length, 100);
    assert.equal(seen.length, 1);
  });

  test('open milestones are read with state=open; the issue page keeps pull requests for the caller', async () => {
    const seen = [];
    const client = createGitHubClient({ token: 't', fetchImpl: pagedFetch([ghIssue(1), ghIssue(2, { pr: true })], seen) });
    await client.listOpenMilestones(REPO);
    assert.match(seen[0], /\/milestones\?state=open&per_page=100&page=1$/);
    const page = await client.listIssuesPage(REPO, { state: 'closed', page: 1, perPage: 50 });
    assert.equal(page.length, 2);
    assert.match(seen[1], /\/issues\?state=closed&per_page=50&page=1$/);
  });
});
