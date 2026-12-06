// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';

// LIN-3247 (P2 of LIN-2949): the run-evidence fragment mounted at the top of
// the per-session page. A finished run renders asked / done / checked (the
// review's claim and the live head, side by side), the collapsed review ledger,
// and the close-out box.
//
// GitHub is stubbed HERMETICALLY: the server-side PR-state read goes through
// `readPrStatusFailOpen`, whose cache is primed by `/test/seed-pr-status`
// (routes/test.js, test-only). No live api.github.com request is made.
//
// Guest / non-owner coverage is at unit level (tests/unit/render-run-evidence
// .test.js: "a guest / non-owner renders no box at all"): this harness has no
// non-owner session — `workspaceFromUrl` requires `req.session.workspaces`.

const REPO = 'acme/widget';
const PR = `https://github.com/${REPO}/pull/12`;
const PR_HEAD = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const REVIEW_SHA = 'abc1234';

const REVIEW_BODY = [
  '## Review — seeded',
  '',
  'CI on `abc1234` is green.',
  '',
  'CI covers the deliverable; nothing to record.',
  '',
  '**Verdict: Approve — conditional on close-out settling the findings.**',
].join('\n');

let URL_KEY;

test.beforeEach(async ({ page, localWorkerUrlKey }) => {
  URL_KEY = localWorkerUrlKey;
  await page.request.get('/test/clear-pr-status');
  await page.request.get(`/test/clear-ticket-records?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-local-store`);
  await page.goto(`/test/clear-dispatch-queue?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-dispatch-history?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-agent-status?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-observation-sessions?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-sessions-feed-cache?urlKey=${URL_KEY}`);
});

test.afterEach(async ({ page }) => {
  await page.request.get('/test/clear-pr-status');
});

// Seed a local workspace whose issue carries the PR URL + the review ledger, so
// the page's run-evidence read finds them through the REAL local provider.
async function seedLocalWorkspaceWithEvidence(page, { extraPrUrl = null } = {}) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const comments = [
    { id: 'c-pr', body: `Opened the pull request: ${PR}${extraPrUrl ? ` and ${extraPrUrl}` : ''}`, createdAt: '2026-07-01T10:00:00Z', user: 'Runner' },
    { id: 'c-review', body: REVIEW_BODY, createdAt: '2026-07-02T10:00:00Z', user: 'Reviewer' },
    // LIN-4438: a blind read naming every PR after the review, so the box meets the PR's own state
    // (head moved, several PRs) rather than the blind-read gate in front of it.
    { id: 'c-read', body: `## Blind read\nVerdict: same. It left the seeded area neither better nor worse.\n\nRead: ${[PR, extraPrUrl].filter(Boolean).join(', ')}.`, createdAt: '2026-07-02T11:00:00Z', user: 'Reader' },
  ];
  const resp = await page.request.post('/test/set-local-session', {
    data: {
      urlKey: URL_KEY,
      runnerKey: true,
      projects: [{ id: id('rev-proj'), name: 'Evidence Project', content: 'Seeded project', sortOrder: 1 }],
      issues: [{
        id: id('rev-issue'), identifier: 'LOCAL-EV1', title: 'Finished run evidence', description: 'Seeded run-evidence task',
        projectId: id('rev-proj'), sortOrder: 1, state: { name: 'In Progress', type: 'started' },
        url: `/workspace/${URL_KEY}/issue/${id('rev-issue')}`,
        comments,
      }],
    },
  });
  expect(resp.ok(), `local seed failed: ${resp.status()} ${await resp.text()}`).toBeTruthy();
  // LIN-4527: a dispatched ticket has its task (every dispatch seats it); the findings reading reads "not read" without it.
  const seat = await page.request.get(`/test/seed-ticket-task?urlKey=${URL_KEY}&ticket=LOCAL-EV1`);
  expect(seat.ok(), `task seed failed: ${seat.status()} ${await seat.text()}`).toBeTruthy();
  // LIN-4518 step 3: the same trail as records, which the box reads: each PR at the head the review read, the review on
  // them, and the blind read after it.
  const prs = [PR, extraPrUrl].filter(Boolean);
  const trail = await page.request.post('/test/seed-ticket-records', {
    data: { urlKey: URL_KEY, ticket: 'LOCAL-EV1', events: [
      ...prs.map((pr) => ({ kind: 'pr', at: '2026-07-01T10:00:00Z', pr, head: REVIEW_SHA })),
      { kind: 'review', at: '2026-07-02T10:00:00Z', on: prs, head: REVIEW_SHA },
      { kind: 'blindRead', at: '2026-07-02T11:00:00Z', on: prs },
    ] },
  });
  expect(trail.ok(), `records seed failed: ${trail.status()} ${await trail.text()}`).toBeTruthy();
}

// Seed a finished (terminal [done]) session on LOCAL-EV1 so session.seedIssue
// resolves to it and the run reconstructs with a transcript.
async function seedFinishedRun(page) {
  const anchor = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
    data: { prompt: 'orchestrate', promptName: 'autopilot', kind: 'autopilot', issueIdentifier: 'LOCAL-EV1', issueTitle: 'Finished run evidence', target: 'cli', stopAt: 'pr' },
  });
  expect(anchor.status(), `anchor seed failed: ${await anchor.text()}`).toBe(201);
  const anchorId = (await anchor.json()).item.id;

  const worker = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
    data: { prompt: 'implement', promptName: 'implementation', kind: 'implementation', issueIdentifier: 'LOCAL-EV1', issueTitle: 'Finished run worker', target: 'cli', reportsTo: anchorId },
  });
  expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
  const workerId = (await worker.json()).item.id;

  const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`)).json();
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const take = await page.request.post(`/api/dispatch/take/${workerId}`, { headers: auth });
  expect(take.status(), `take failed: ${await take.text()}`).toBe(200);
  await page.request.post(`/api/dispatch/feedback/${workerId}`, {
    headers: auth, data: { message: `[evidence] opened PR ${PR}`, url: PR, urlLabel: 'PR #12' },
  });
  await page.request.post(`/api/dispatch/feedback/${workerId}`, {
    headers: auth, data: { message: '[done] landed the change' },
  });
}

async function discoverSessionId(page) {
  const resp = await page.request.get(`/workspace/${URL_KEY}/api/dashboard/sessions`);
  expect(resp.status(), `sessions feed failed: ${await resp.text()}`).toBe(200);
  const body = await resp.json();
  const all = [...(body.active || []), ...(body.recent || [])];
  const seeded = all.find(s => s.seedIssue === 'LOCAL-EV1' && String(s.runId || '').length > 0);
  expect(seeded, `no reconstructed session: ${JSON.stringify(body.counts)}`).toBeTruthy();
  return seeded.runId;
}

async function gotoSession(page, sessionId) {
  await page.goto(`/workspace/${URL_KEY}/observation/run/${encodeURIComponent(sessionId)}`);
  await page.waitForLoadState('networkidle');
}

test.describe('Run evidence on the session page (LIN-3247)', () => {
  test('moved head: asked/done/checked rows, collapsed ledger, not-ready box — and no straggler flags', async ({ page }) => {
    await seedLocalWorkspaceWithEvidence(page);
    await seedFinishedRun(page);
    await page.request.post('/test/seed-pr-status', {
      data: { repo: REPO, number: 12, readable: true, state: 'open', merged: false, headSha: PR_HEAD, checks: [{ name: 'unit', conclusion: 'success' }] },
    });
    const sessionId = await discoverSessionId(page);
    await gotoSession(page, sessionId);

    const evidence = page.locator('[data-testid="run-evidence"]');
    await expect(evidence).toBeVisible();

    // LIN-3251 §4 slots: evidence after the header strip and before the steps;
    // the close-out box after the steps. (The paragraph slot is omitted here when
    // empty, so the evidence/step/box positions are the load-bearing assertion.)
    const evidenceBox = await evidence.boundingBox();
    const headerBox = await page.locator('.sess-run-header').boundingBox();
    const stepsBox = await page.locator('.sess-steps').boundingBox();
    const closeOutBox = await page.locator('[data-testid="run-evidence-closeout"]').boundingBox();
    expect(headerBox.y).toBeLessThan(evidenceBox.y);
    expect(evidenceBox.y).toBeLessThan(stepsBox.y);
    expect(stepsBox.y).toBeLessThan(closeOutBox.y);

    // No straggler waiting/parked flags above it — a finished run is finished.
    await expect(page.locator('[data-testid="session-waiting-banner"]')).toHaveCount(0);

    // asked / done rows.
    await expect(page.locator('[data-testid="run-evidence-asked"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-done"]')).toContainText('PR #12');

    // The checked row is TWO labelled lines, never blended.
    const reviewLine = page.locator('[data-testid="run-evidence-checked-review"]');
    const nowLine = page.locator('[data-testid="run-evidence-checked-now"]');
    await expect(reviewLine).toBeVisible();
    await expect(nowLine).toBeVisible();
    // LIN-4518 step 3: the review line reads the verdict record (its word and the head it read), as the close-out spec does.
    await expect(reviewLine).toContainText('Approve');
    await expect(nowLine).toContainText('passing');
    // Review recorded a different head → shown, not gated.
    await expect(page.locator('[data-testid="run-evidence-head-moved"]')).toBeVisible();

    // The ledger is COLLAPSED by default and expands to items with marks.
    const ledger = page.locator('[data-testid="run-evidence-ledger"]');
    await expect(ledger).toBeAttached();
    expect(await ledger.evaluate(el => el.open)).toBe(false);
    await ledger.locator('summary').click();
    // LIN-4495: the ledger's items are records now; the reading says what is open to close-out.
    await expect(page.locator('[data-testid="run-evidence-findings"]')).toContainText('no open findings to close-out');
    // Each claim is one step from its proof: the follow-up ticket is shown.


    // LIN-3418: the review saw a different head, so the box is NOT ready: it says
    // why instead of inviting a close-out beside the "head moved" line.
    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="not-ready"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout-withheld"]')).toContainText('the pull request changed since the review approved it');
    await expect(page.locator('[data-testid="run-evidence-closeout-press"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="ready"]')).toHaveCount(0);
  });

  test('withheld: an unreadable PR read says "not checked" and shows the withheld box', async ({ page }) => {
    await seedLocalWorkspaceWithEvidence(page);
    await seedFinishedRun(page);
    await page.request.post('/test/seed-pr-status', {
      data: { repo: REPO, number: 12, readable: false, reason: 'not readable: private or unknown repository' },
    });
    const sessionId = await discoverSessionId(page);
    await gotoSession(page, sessionId);

    await expect(page.locator('[data-testid="run-evidence-checked-now"]')).toContainText('not checked');
    await expect(page.locator('[data-testid="run-evidence-not-checked"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout-withheld"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="ready"]')).toHaveCount(0);
  });

  test('withheld: more than one PR withholds the ready box and says what is known', async ({ page }) => {
    await seedLocalWorkspaceWithEvidence(page, { extraPrUrl: `https://github.com/${REPO}/pull/13` });
    await seedFinishedRun(page);
    const sessionId = await discoverSessionId(page);
    await gotoSession(page, sessionId);

    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="multiple-prs"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout-withheld"]')).toContainText('more than one PR');
    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="ready"]')).toHaveCount(0);
  });
});

// ─── LIN-3251 (RC2): the live PR line, hermetic ──────────────────────────────
//
// LIN-3247's `/test/seed-pr-status` primes BOTH the evidence fail-open cache and
// the pr-state route's whole-reader cache, so the header line is served from the
// stub. The route makes zero live GitHub calls; the server-side counter proves it.
test.describe('Header PR line on the session page (LIN-3251)', () => {
  async function noLiveGitHubFetches(page) {
    const resp = await page.request.get('/test/pr-state-upstream-count');
    expect(resp.ok(), `count read failed: ${await resp.text()}`).toBeTruthy();
    return (await resp.json()).count;
  }

  test('open PR: the header line shows the open copy, with no live GitHub fetch', async ({ page }) => {
    await seedLocalWorkspaceWithEvidence(page);
    await seedFinishedRun(page);
    await page.request.post('/test/seed-pr-status', {
      data: { repo: REPO, number: 12, readable: true, state: 'open', merged: false, headSha: PR_HEAD, checks: [{ name: 'unit', conclusion: 'success' }] },
    });
    const sessionId = await discoverSessionId(page);
    await gotoSession(page, sessionId);

    await expect(page.locator('[data-testid="session-pr-line"]'))
      .toHaveText('Nothing has been merged. PR #12 is open: checks passing.');
    expect(await noLiveGitHubFetches(page)).toBe(0, 'the primed route cache made no live GitHub call');
  });

  test('merged PR: the header line shows the merged copy, with no live GitHub fetch', async ({ page }) => {
    await seedLocalWorkspaceWithEvidence(page);
    await seedFinishedRun(page);
    await page.request.post('/test/seed-pr-status', {
      data: { repo: REPO, number: 12, readable: true, state: 'closed', merged: true, headSha: PR_HEAD, checks: [{ name: 'unit', conclusion: 'success' }] },
    });
    const sessionId = await discoverSessionId(page);
    await gotoSession(page, sessionId);

    await expect(page.locator('[data-testid="session-pr-line"]')).toHaveText('PR #12 was merged.');
    expect(await noLiveGitHubFetches(page)).toBe(0, 'the primed route cache made no live GitHub call');
  });
});
