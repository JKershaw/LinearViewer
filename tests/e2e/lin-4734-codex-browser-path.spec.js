// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';
import { seedLocalWorkspace, workspaceApiLocalSeed } from '../fixtures/local-harness.js';
import { seedWorkspaceOwnership } from '../fixtures/workspace-ownership.js';

// LIN-4734: the browser path for choosing Codex. The unit suite covers the server-rendered panel, the harness block and the
// proxy lane; this drives the real Dispatch page (harness select, model select, send with +proxy on) and reads the queued
// item back. Wrong would be: an OpenRouter or Claude id offered for codex (before or after the catalog fetch resolves),
// or a bootstrap token written into a Codex prompt.

const REPO_SEED = {
  projects: [{ id: 'local-proj-1', name: 'Project Alpha', content: 'Seeded project', sortOrder: 1 }],
  issues: [{
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', identifier: 'LIN-999', title: 'Flaky login test',
    description: '', projectId: 'local-proj-1', sortOrder: 1, state: { name: 'Todo', type: 'unstarted' },
  }],
};

test.describe('Dispatch page: choosing Codex (LIN-4734)', () => {
  let WS;
  let API_PREFIX;

  test.beforeEach(async ({ page, localWorkerUrlKey }) => {
    WS = localWorkerUrlKey;
    API_PREFIX = `/workspace/${WS}`;
    await seedLocalWorkspace(page, REPO_SEED, { runnerKey: true, proxyDefault: false, urlKey: WS });
    await seedWorkspaceOwnership(page, WS, 'owner');
    await page.goto(`/test/clear-dispatch-queue?urlKey=${WS}`);
    await page.goto(`${API_PREFIX}/dispatch`);
    await page.waitForLoadState('networkidle');
    await page.locator('.dispatch-toggle').click();
  });

  test('codex offers no OpenRouter or Claude id, before or after the catalog resolves, and a proxy dispatch keeps its token out of the prompt', async ({ page }) => {
    const controls = page.locator('.dispatch-exec-controls');
    const modelSelect = controls.locator('.dispatch-exec-model');
    await controls.locator('.dispatch-exec-harness-select').selectOption('codex');

    // Only the blank option and "other…": no curated list, no catalog merge.
    const values = async () => modelSelect.locator('option').evaluateAll((opts) => opts.map((o) => o.value));
    expect(await values()).toEqual(['', '__other__']);
    // The mock catalog the opencode spec waits on never reaches a Codex select.
    await page.waitForLoadState('networkidle');
    expect(await values()).toEqual(['', '__other__']);

    await page.locator('.dispatch-prompt-input').fill('Codex browser path');
    await page.locator('.prompt-proxy-toggle').click();
    await expect(page.locator('body')).toHaveAttribute('data-proxy-active', 'true');
    const send = page.locator('.dispatch-prompt-send[data-target="cli"]');
    await send.click();
    await expect(send).toHaveText('dispatched!');

    const { items } = await (await page.request.get(`${API_PREFIX}/api/dispatch`)).json();
    const item = items.find((i) => i.prompt.startsWith('Codex browser path'));
    expect(item).toBeDefined();
    expect(item.harness).toBe('codex');
    expect(item.prompt).not.toContain('Authorization: Bearer');
    expect(item.prompt).not.toContain('curl -X POST');

    // The token is held for the runner's poll, in the structured field.
    const tokenRes = await page.request.post(`${API_PREFIX}/api/dispatch/tokens`, { data: { label: 'lin-4734-e2e' } });
    expect(tokenRes.status()).toBe(201);
    const { token } = await tokenRes.json();
    const poll = await page.request.get('/api/dispatch/poll', { headers: { Authorization: `Bearer ${token}` } });
    expect(poll.status()).toBe(200);
    const polled = (await poll.json()).items.find((i) => i.prompt.startsWith('Codex browser path'));
    expect(polled.harness).toBe('codex');
    expect(polled.bootstrapToken).toBeTruthy();
    expect(polled.prompt).not.toContain(polled.bootstrapToken);
  });
});

// The Home Change drawer: choosing Codex offers no web target and no effort, and "Use for this run" queues a Codex row.
const RC = SELECTORS.runControl;

async function gotoHome(page, urlKey) {
  await page.goto(`/workspace/${urlKey}/`);
  await page.waitForLoadState('networkidle');
}

/** A never-run top task offers no step, so (as the run-control specs do) give it a failed research run first. */
async function seedFailedResearchOnTop(page, urlKey) {
  const identifier = await page.locator('[data-top-task="1"]').first().getAttribute('data-identifier');
  const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${urlKey}`)).json();
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const create = await page.request.post(`/workspace/${urlKey}/api/dispatch`, {
    data: { prompt: 'research prompt', promptName: 'research', kind: 'research', issueIdentifier: identifier, issueTitle: identifier, target: 'cli' },
  });
  expect(create.status(), await create.text()).toBe(201);
  const itemId = (await create.json()).item.id;
  expect((await page.request.post(`/api/dispatch/take/${itemId}`, { headers: auth })).status()).toBe(200);
  expect((await page.request.post(`/api/dispatch/feedback/${itemId}`, { headers: auth, data: { message: '[failed] the research could not finish' } })).status()).toBe(200);
}

test.describe('Home Change drawer: choosing Codex (LIN-4734)', () => {
  test('codex is offered no web target and no effort, and Use for this run queues a codex row with no effort', async ({ page, seedLocal, localWorkerUrlKey }) => {
    const key = localWorkerUrlKey;
    await seedLocal(workspaceApiLocalSeed, { openRouterConnected: true, runnerKey: true });
    for (const reset of ['clear-dispatch-queue', 'clear-dispatch-history', 'clear-dispatch-tokens']) {
      await page.request.get(`/test/${reset}?urlKey=${key}`);
    }
    await gotoHome(page, key);
    await seedFailedResearchOnTop(page, key);
    await gotoHome(page, key);
    const component = page.locator('.prompt-section').first();
    if (!(await component.isVisible())) await page.locator('[data-top-task="1"]').click();
    await expect(component).toBeVisible();
    await component.locator(RC.change).click();
    await component.locator('[data-testid="run-choose"]').click();
    await expect(component.locator(RC.numbers)).toBeVisible();

    await component.locator(RC.harness).selectOption('codex');
    await expect(component.locator(RC.target('web'))).toHaveCount(0);
    await expect(component.locator(RC.effortRow)).toBeHidden();
    await expect(component.locator(RC.willUse)).toContainText("Codex's own model");
    // No Claude or OpenRouter id is offered as a suggestion for Codex. The panel renders every harness's suggestions and
    // hides all but the one in force, so count the ones a person can see.
    await expect(component.locator('[data-decision-pick]:visible')).toHaveCount(0);

    await component.locator(RC.use).click();
    await expect(component.locator(RC.runsOn)).toContainText("Codex's own model");
    const [created] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/workspace/${key}/api/dispatch`) && !r.url().includes('/presets')),
      component.locator('[data-testid="opened-task-go"]').first().click(),
    ]);
    const { item } = await created.json();
    const stamped = await (await page.request.get(`/test/dispatch-item?urlKey=${key}&itemId=${encodeURIComponent(item._id || item.id)}`)).json();
    expect(stamped.row.harness).toBe('codex');
    expect(stamped.row.effort ?? null).toBeNull();
    expect(stamped.row.target).not.toBe('web');
    await component.locator('[data-testid="run-undo"]').click();
    for (const reset of ['clear-dispatch-queue', 'clear-dispatch-history', 'clear-dispatch-tokens']) {
      await page.request.get(`/test/${reset}?urlKey=${key}`);
    }
  });
});
