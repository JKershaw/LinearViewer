// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { seedWorkspaceOwnership } from '../fixtures/workspace-ownership.js';

// LIN-3248 (P3 of LIN-2949): the close-out box on a finished stop-at-PR run.
// Ready (standard and stepped, for N2), the "or merge it yourself" link, the
// neutral merged state with open ledger items marked "open at merge", and no
// straggler flags at the top of the page.
//
// GitHub is stubbed hermetically through `/test/seed-pr-status` (as P2's
// run-evidence spec does); the page's close-out state is the server-rendered
// `deriveCloseOutState` model.

const REPO = 'acme/widget';
const PR = `https://github.com/${REPO}/pull/12`;
// Begins with REVIEW_SHA: a head the review saw, so the box is ready (LIN-3418: a moved head is not).
const PR_HEAD = 'abc1234deadbeefdeadbeefdeadbeefdeadbeef0';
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

async function seedLocalWorkspaceWithEvidence(page) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const comments = [
    { id: 'c-pr', body: `Opened the pull request: ${PR}`, createdAt: '2026-07-01T10:00:00Z', user: 'Runner' },
    { id: 'c-review', body: REVIEW_BODY, createdAt: '2026-07-02T10:00:00Z', user: 'Reviewer' },
    // LIN-4438: a blind read naming the PR after the review, so close-out is ready (the gate is met).
    { id: 'c-read', body: `## Blind read\nVerdict: same. It left the seeded area neither better nor worse.\n\nRead: ${PR}.`, createdAt: '2026-07-02T11:00:00Z', user: 'Reader' },
  ];
  const resp = await page.request.post('/test/set-local-session', {
    data: {
      urlKey: URL_KEY,
      runnerKey: true,
      projects: [{ id: id('co-proj'), name: 'Close-out Project', content: 'Seeded project', sortOrder: 1 }],
      issues: [{
        id: id('co-issue'), identifier: 'LOCAL-CO1', title: 'Finished stop-at-PR run', description: 'Seeded close-out task',
        projectId: id('co-proj'), sortOrder: 1, state: { name: 'In Progress', type: 'started' },
        url: `/workspace/${URL_KEY}/issue/${id('co-issue')}`,
        comments,
      }],
    },
  });
  expect(resp.ok(), `local seed failed: ${resp.status()} ${await resp.text()}`).toBeTruthy();
  // LIN-4527: a dispatched ticket has its task (every dispatch seats it); the findings reading reads "not read" without it.
  const seat = await page.request.get(`/test/seed-ticket-task?urlKey=${URL_KEY}&ticket=LOCAL-CO1`);
  expect(seat.ok(), `task seed failed: ${seat.status()} ${await seat.text()}`).toBeTruthy();
  // LIN-4518 step 3: the same trail as records, which the box reads: the PR, approved at the head the review read, and the
  // blind read after the review.
  const trail = await page.request.post('/test/seed-ticket-records', {
    data: { urlKey: URL_KEY, ticket: 'LOCAL-CO1', events: [
      { kind: 'pr', at: '2026-07-01T10:00:00Z', pr: PR, head: REVIEW_SHA },
      { kind: 'review', at: '2026-07-02T10:00:00Z', on: PR, head: REVIEW_SHA },
      { kind: 'blindRead', at: '2026-07-02T11:00:00Z', on: PR },
    ] },
  });
  expect(trail.ok(), `records seed failed: ${trail.status()} ${await trail.text()}`).toBeTruthy();
  // LIN-3383: queueing work for a runner is owner-only; state the owner explicitly
  // rather than inheriting it from first-binder order.
  await seedWorkspaceOwnership(page, URL_KEY, 'owner');
}

// Seed a finished stop-at-PR run on LOCAL-CO1. The variant is the row's own
// `variant` field — the promptName is deliberately the SAME generic
// `Autopilot (LOCAL-CO1)` for both, mirroring a real stepper kickoff, so this
// proves the N2 copy is driven by the row variant, never by promptName.
async function seedFinishedRun(page, { variant = 'standard', stopAt = 'pr' } = {}) {
  const promptName = 'Autopilot (LOCAL-CO1)';
  const anchor = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
    data: { prompt: 'orchestrate', promptName, kind: 'autopilot', issueIdentifier: 'LOCAL-CO1', issueTitle: 'Finished stop-at-PR run', target: 'cli', stopAt, variant },
  });
  expect(anchor.status(), `anchor seed failed: ${await anchor.text()}`).toBe(201);
  const anchorId = (await anchor.json()).item.id;

  const worker = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
    data: { prompt: 'implement', promptName: 'implementation', kind: 'implementation', issueIdentifier: 'LOCAL-CO1', issueTitle: 'Runner', target: 'cli', reportsTo: anchorId },
  });
  expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
  const workerId = (await worker.json()).item.id;

  const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`)).json();
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  // Take the anchor too, so the run row is history-only (production shape; F3).
  await page.request.post(`/api/dispatch/take/${anchorId}`, { headers: auth });
  await page.request.post(`/api/dispatch/take/${workerId}`, { headers: auth });
  await page.request.post(`/api/dispatch/feedback/${workerId}`, {
    headers: auth, data: { message: `[evidence] opened PR ${PR}`, url: PR, urlLabel: 'PR #12' },
  });
  await page.request.post(`/api/dispatch/feedback/${workerId}`, {
    headers: auth, data: { message: '[done] landed the change' },
  });
}

async function discoverSessionId(page) {
  const resp = await page.request.get(`/workspace/${URL_KEY}/api/dashboard/sessions`);
  const body = await resp.json();
  const all = [...(body.active || []), ...(body.recent || [])];
  // Select THIS spec's seeded run, not a stale session left by another local
  // spec sharing the worker's urlKey.
  const seeded = all.find(s => s.seedIssue === 'LOCAL-CO1' && String(s.runId || '').length > 0);
  expect(seeded, `no reconstructed session: ${JSON.stringify(body.counts)}`).toBeTruthy();
  return seeded.runId;
}

async function gotoSession(page, sessionId) {
  await page.goto(`/workspace/${URL_KEY}/observation/run/${encodeURIComponent(sessionId)}`);
  await page.waitForLoadState('networkidle');
}

async function openReadySession(page, { variant = 'standard' } = {}) {
  await seedLocalWorkspaceWithEvidence(page);
  await seedFinishedRun(page, { variant });
  await page.request.post('/test/seed-pr-status', {
    data: { repo: REPO, number: 12, readable: true, state: 'open', merged: false, headSha: PR_HEAD, checks: [{ name: 'unit', conclusion: 'success' }] },
  });
  const sessionId = await discoverSessionId(page);
  await gotoSession(page, sessionId);
}

test.describe('Close-out box on the session page (LIN-3248)', () => {
  test('ready: box sits under the evidence rows, ledger collapsed, no stragglers, standard promise', async ({ page }) => {
    await openReadySession(page);

    const evidence = page.locator('[data-testid="run-evidence"]');
    await expect(evidence).toBeVisible();

    // LIN-3251 §4 slots: evidence after the header strip and before the steps;
    // the close-out box after the steps (the old bundled `run-evidence-mount`
    // wrapper is gone in LIN-3251).
    const evidenceBox = await evidence.boundingBox();
    const headerBox = await page.locator('.sess-run-header').boundingBox();
    const stepsBox = await page.locator('.sess-steps').boundingBox();
    const boxBox = await page.locator('[data-testid="run-evidence-closeout"]').boundingBox();
    expect(headerBox.y).toBeLessThan(evidenceBox.y);
    expect(evidenceBox.y).toBeLessThan(stepsBox.y);
    expect(stepsBox.y).toBeLessThan(boxBox.y);

    // Asked / done / checked, then the collapsed ledger, then the ready box.
    await expect(page.locator('[data-testid="run-evidence-asked"]')).toBeVisible();
    const reviewLine = page.locator('[data-testid="run-evidence-checked-review"]');
    const nowLine = page.locator('[data-testid="run-evidence-checked-now"]');
    await expect(reviewLine).toBeVisible();
    await expect(nowLine).toBeVisible();
    // LIN-4518 step 3: the review line reads the verdict record (its word and the head it read); a conditional approval's
    // conditions are findings to close-out, counted in the ledger, not the review's wording.
    await expect(reviewLine).toContainText('Approve');
    await expect(reviewLine).toContainText('sha abc1234');

    const ledger = page.locator('[data-testid="run-evidence-ledger"]');
    await expect(ledger).toBeAttached();
    expect(await ledger.evaluate(el => el.open)).toBe(false);

    // No straggler flags above the mount.
    await expect(page.locator('[data-testid="session-waiting-banner"]')).toHaveCount(0);

    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="ready"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout-ready"]')).toContainText('PR ready for close-out');
    await expect(page.locator('[data-testid="run-evidence-closeout-press"]')).toContainText('close out & merge');
    await expect(page.locator('[data-testid="run-evidence-closeout-merge-yourself"]')).toContainText('or merge it yourself on GitHub');
    // N2, standard direction: the promise is shown.
    await expect(page.locator('[data-testid="run-evidence-closeout-promise"]')).toContainText('leaves the merge to a person');
  });

  test('N2, stepped direction: the promise is omitted on a stepped run', async ({ page }) => {
    await openReadySession(page, { variant: 'stepper' });

    const box = page.locator('[data-testid="run-evidence-closeout"]');
    await expect(box).toHaveAttribute('data-variant', 'stepper');
    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="ready"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout-promise"]')).toHaveCount(0);
    // The press is still offered.
    await expect(page.locator('[data-testid="run-evidence-closeout-press"]')).toBeVisible();
  });

  test('a merged PR reads neutrally: a reload records the self-merge (check fires for merged) and sets Done', async ({ page }) => {
    await seedLocalWorkspaceWithEvidence(page);
    await seedFinishedRun(page);
    await page.request.post('/test/seed-pr-status', {
      data: { repo: REPO, number: 12, readable: true, state: 'closed', merged: true, headSha: PR_HEAD, checks: [{ name: 'unit', conclusion: 'success' }] },
    });
    const sessionId = await discoverSessionId(page);

    // B1: a page load that already sees the merge must still call `check`, so the
    // `{by:'person'}` record is made and Done is set — not just the rendered text.
    const checkResponse = page.waitForResponse(r =>
      r.url().includes('/run-evidence/LOCAL-CO1/check') && r.request().method() === 'POST');
    await gotoSession(page, sessionId);
    const checkBody = await (await checkResponse).json();
    expect(checkBody.recorded, 'the self-merge is recorded on load').toHaveLength(1);
    expect(checkBody.recorded[0].by).toBe('person');
    expect(checkBody.done, 'R1 sets Done within its bounds').toBe(true);

    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="merged"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout-neutral"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout"]')).not.toContainText(/merged by you|you merged/i);

    // Open items are NOT hoisted: they stay in the collapsed ledger, marked.
    const ledger = page.locator('[data-testid="run-evidence-ledger"]');
    expect(await ledger.evaluate(el => el.open)).toBe(false);
    await ledger.locator('summary').click();
    // LIN-4495: the ledger's items are records now; the box reads the findings to close-out, none open here.
    await expect(page.locator('[data-testid="run-evidence-findings"]')).toContainText('no open findings to close-out');
    // Nothing above the evidence rows.
    await expect(page.locator('[data-testid="session-waiting-banner"]')).toHaveCount(0);
  });

  test('F1: a non-stop-at-PR merged run reads neutrally and never POSTs check', async ({ page }) => {
    await seedLocalWorkspaceWithEvidence(page);
    await seedFinishedRun(page, { stopAt: null });
    await page.request.post('/test/seed-pr-status', {
      data: { repo: REPO, number: 12, readable: true, state: 'closed', merged: true, headSha: PR_HEAD, checks: [{ name: 'unit', conclusion: 'success' }] },
    });
    const sessionId = await discoverSessionId(page);

    const checks = [];
    page.on('request', r => { if (r.url().includes('/run-evidence/LOCAL-CO1/check')) checks.push(r); });
    await gotoSession(page, sessionId);

    await expect(page.locator('[data-testid="run-evidence-closeout"][data-state="merged"]')).toBeVisible();
    await expect(page.locator('[data-testid="run-evidence-closeout-neutral"]')).toContainText('already merged');
    await expect(page.locator('[data-testid="run-evidence-closeout-merged"]')).toHaveCount(0);
    // Give the on-load check a chance to (not) fire.
    await page.waitForTimeout(600);
    expect(checks, 'a non-stop-at merged page must not POST check').toHaveLength(0);
  });
});
