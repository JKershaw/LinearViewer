// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4698 — setting up Simple Dispatcher and the Claude Code runner is clear.
 *
 * Done when someone setting up either one for the first time can make its key and see it working, without help,
 * and never mistakes one for the other, or for an agent key. These journeys walk that in the real app:
 *
 *   - Simple Dispatcher: a fresh owner sees "Not set up" in the Settings list, opens Settings › Taking work, makes
 *     the key (shown once, named "Simple Dispatcher"), sees "Key made, not used yet", polls with it the way Simple
 *     Dispatcher does (`GET /api/dispatch/poll`), presses Check again, and sees "Last used". The runner stays
 *     "No key yet" throughout, and Agent access never lists the key.
 *   - The Claude Code runner: with a runner key (seeded through the production mint, routes/test.js), the same area
 *     shows the runner set up and the dispatcher not.
 *
 * Seeding goes through `seedLocal` (tests/fixtures/local-harness.js); selection through `data-testid`s.
 */
import { test, expect } from '../fixtures/test-base.js';
import { seedWorkspaceOwnership } from '../fixtures/workspace-ownership.js';
import { SELECTORS, settings, makeDispatcherKey } from '../helpers.js';

test.describe('Settings › Taking work (LIN-4698)', () => {
  test('someone setting up Simple Dispatcher for the first time makes its key and sees it working', async ({ page, request, seedLocal }) => {
    const { urlKey } = await seedLocal();
    await page.goto(`/test/clear-dispatch-tokens?urlKey=${urlKey}`);
    await seedWorkspaceOwnership(page, urlKey);

    // A fresh owner: the Settings list says where to start.
    await page.goto(`/workspace/${urlKey}/settings`);
    await expect(settings(page).navState('taking-work')).toHaveText('Not set up');
    await settings(page).navRow('taking-work').click();
    await expect(page).toHaveURL(new RegExp(`/workspace/${urlKey}/settings/taking-work$`));
    await expect(page.getByTestId('settings-dispatcher-about')).toContainText('A program on your machine');
    await expect(page.getByTestId('settings-dispatcher-status')).toHaveText('No key yet');
    await expect(page.getByTestId('settings-runner-status')).toHaveText('No key yet');

    // Make the key: shown once, under the name Simple Dispatcher.
    const token = await makeDispatcherKey(page, urlKey);
    expect(token).toMatch(/^hbd_/);
    await expect(page.getByTestId('settings-dispatcher-expiry')).toContainText('It expires');

    await page.getByTestId('settings-dispatcher-status-check').click();
    await expect(page.getByTestId('settings-dispatcher-status')).toHaveText('Key made, not used yet');
    await expect(settings(page).navState('taking-work')).toHaveText('Dispatcher key');
    const row = page.locator(SELECTORS.settings.dispatcherKeys);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Simple Dispatcher');

    // Simple Dispatcher polls with it.
    const poll = await request.get('/api/dispatch/poll', { headers: { Authorization: `Bearer ${token}` } });
    expect(poll.status()).toBe(200);

    // Check again: it is working. The runner is still not set up; the two never read as one.
    await page.getByTestId('settings-dispatcher-status-check').click();
    await expect(page.getByTestId('settings-dispatcher-status')).toHaveText(/^Last used /);
    await expect(page.getByTestId('settings-dispatcher-status')).toHaveAttribute('data-tone', 'ok');
    await expect(page.getByTestId('settings-runner-status')).toHaveText('No key yet');

    // Not an agent key: Agent access neither lists nor counts it.
    await expect(settings(page).navState('agent-access')).toHaveText('0 live keys');
    await settings(page).gotoArea(urlKey, 'agent-access');
    await expect(page.locator(SELECTORS.settings.keyRows)).toHaveCount(0);

    // Running says whether runs go ahead, never "Runner ready".
    await expect(settings(page).navState('running')).toHaveText('Running');
  });

  test('the Claude Code runner: with a runner key, the runner reads set up and the dispatcher does not', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal(undefined, { runnerKey: true });
    await settings(page).gotoArea(urlKey, 'taking-work');
    await expect(settings(page).navState('taking-work')).toHaveText('Runner key');
    await expect(page.getByTestId('settings-runner-status')).toHaveText('Key made, not used yet');
    await expect(page.getByTestId('settings-dispatcher-status')).toHaveText('No key yet');
    await expect(page.locator(SELECTORS.settings.runnerKeys)).toHaveCount(1);
    await expect(page.locator(SELECTORS.settings.dispatcherKeys)).toHaveCount(0);
    await expect(page.getByTestId('settings-runner-about')).toContainText('with no Simple Dispatcher');
    await expect(page.getByTestId('settings-runner-setup')).toHaveAttribute('href', `/workspace/${urlKey}/runner`);
  });

  test('no page says "queue token" or "legacy", and only Taking work links to the runner page', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal(undefined, { runnerKey: true });
    await seedWorkspaceOwnership(page, urlKey);
    await makeDispatcherKey(page, urlKey, 'e2e words');
    for (const path of ['/dispatch', '/settings/running', '/settings/taking-work', '/settings/agent-access', '/settings/health', '/']) {
      await page.goto(`/workspace/${urlKey}${path}`);
      const text = await page.locator('body').innerText();
      expect(text, path).not.toMatch(/queue token|legacy/i);
      const runnerLinks = await page.locator(`a[href="/workspace/${urlKey}/runner"]`).count();
      expect(runnerLinks, path).toBe(path === '/settings/taking-work' ? 1 : 0);
    }
  });
});
