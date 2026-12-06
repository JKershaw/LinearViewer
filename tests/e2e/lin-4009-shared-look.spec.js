// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { localSeedId } from '../fixtures/local-harness.js';
import { seedQuestion } from '../fixtures/question-records.js';

// LIN-4009: one shared look across the pages a new user meets. Witnesses in a real browser:
// titles are left-aligned on Home, Settings and Live Console; a state has its own colour on Home (needs you,
// failed and running rows read differently; a ready row takes the brand); and no page scrolls sideways at a
// 390px phone, in light or dark.

const PHONE = { width: 390, height: 844 };
const TASKS = {
  needsYou: 'LOCAL-S1',
  failed: 'LOCAL-S2',
  running: 'LOCAL-S3',
  ready: 'LOCAL-S4',
};
let URL_KEY;

test.beforeEach(async ({ page, localWorkerUrlKey }) => {
  URL_KEY = localWorkerUrlKey;
  await page.request.get('/test/clear-comment-dedupe');
  await page.goto('/test/clear-local-store');
  await page.goto(`/test/clear-dispatch-queue?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-dispatch-history?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-agent-status?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-observation-sessions?urlKey=${URL_KEY}`);
  await page.goto(`/test/clear-sessions-feed-cache?urlKey=${URL_KEY}`);
  await page.request.get(`/test/clear-ticket-records?urlKey=${URL_KEY}`);
});

// Leave the shared workspace as it was found: seedStates leaves an open question on Home's "Waiting on you", which sits
// above the next spec's opened task (LIN-4566: lin-4010-home-opened-task.spec.js, sharded after this file, saw Run pushed
// off the first screen at 390px), and running sessions that move the next step another spec reads.
test.afterEach(async ({ page, localWorkerUrlKey }) => {
  for (const reset of ['clear-ticket-records', 'clear-dispatch-queue', 'clear-dispatch-history', 'clear-agent-status']) {
    await page.request.get(`/test/${reset}?urlKey=${localWorkerUrlKey}`);
  }
});

/** Four In Progress tasks under one project; sessions are seeded through the consumer API below. */
async function seedTasks(page) {
  const id = (raw) => localSeedId(URL_KEY, raw);
  const issues = Object.values(TASKS).map((identifier, i) => ({
    id: id(`shared-${i}`), identifier, title: `Shared look ${identifier}`, description: 'Seeded task',
    projectId: id('shared-proj'), sortOrder: i + 1,
    state: { name: 'In Progress', type: 'started' }, url: `/workspace/${URL_KEY}/issue/${id(`shared-${i}`)}`,
  }));
  const resp = await page.request.post('/test/set-local-session', {
    data: {
      urlKey: URL_KEY,
      runnerKey: true,
      openRouterConnected: false,
      projects: [{ id: id('shared-proj'), name: 'Shared look project', content: 'A project', sortOrder: 1 }],
      issues,
    },
  });
  expect(resp.ok(), `local seed failed: ${resp.status()} ${await resp.text()}`).toBeTruthy();
}

async function runnerToken(page) {
  const resp = await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`);
  return (await resp.json()).token;
}

/** Enqueue a session on `identifier`, take it, and post its feedback lines. */
async function seedSession(page, token, identifier, { kind, feedback = [] }) {
  const res = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
    data: { prompt: `${kind} prompt`, promptName: kind, kind, issueIdentifier: identifier, issueTitle: `Shared look ${identifier}`, target: 'cli' },
  });
  expect(res.status(), `dispatch seed failed: ${await res.text()}`).toBe(201);
  const itemId = (await res.json()).item.id;
  const taken = await page.request.post(`/api/dispatch/take/${itemId}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(taken.status(), `take failed: ${await taken.text()}`).toBe(200);
  for (const message of feedback) {
    const fb = await page.request.post(`/api/dispatch/feedback/${itemId}`, {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      data: { message },
    });
    expect(fb.status(), `feedback failed: ${await fb.text()}`).toBe(200);
  }
  return itemId;
}

async function seedStates(page) {
  const token = await runnerToken(page);
  // LIN-4010: "needs you" is an open question to the person (a bare [blocked] is a park). LIN-4538 (P7a): the ask is a question
  // record the waiting run asked, which is what Home reads now.
  const itemId = await seedSession(page, token, TASKS.needsYou, { kind: 'implementation', feedback: ['[blocked] which API key?'] });
  await seedQuestion(page, URL_KEY, { ticket: TASKS.needsYou, runId: itemId, asks: 'Which API key?', options: ['Use the staging key', 'Use the live key'], recommended: 'Use the staging key' });
  await seedSession(page, token, TASKS.failed, { kind: 'implementation', feedback: ['[failed] the build broke'] });
  await seedSession(page, token, TASKS.running, { kind: 'implementation' });
}

// Scoped to the In Progress section: the same task also appears under Recent activity and in the opened panel.
const rowState = (page, identifier) =>
  page.locator(`.running-section [data-testid="issue-line"][data-identifier="${identifier}"] [data-testid="issue-row-state"]`).first();

test.describe('one shared look (LIN-4009)', () => {
  test('a page title is left-aligned on Home, Settings and Live Console', async ({ page }) => {
    await seedTasks(page);
    const titles = {
      home: `/workspace/${URL_KEY}/`,
      settings: `/workspace/${URL_KEY}/settings`,
      liveConsole: `/workspace/${URL_KEY}/live-console`,
    };
    for (const [name, path] of Object.entries(titles)) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      // The selector must match something first, so an absent title cannot pass by being empty.
      const locator = name === 'settings' ? page.locator('.settings-area-title') : page.locator('header h1').first();
      await expect(locator, `${name} has a title`).toHaveCount(1);
      const align = await locator.evaluate((el) => getComputedStyle(el).textAlign);
      expect(['left', 'start'], `${name} title text-align`).toContain(align);
    }
  });

  test('needs you, failed and running rows read differently on Home; a never-run row says nothing (LIN-4103)', async ({ page }) => {
    await seedTasks(page);
    await seedStates(page);
    await page.goto(`/workspace/${URL_KEY}/`);
    await page.waitForLoadState('networkidle');

    const styleOf = (state) => state.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { tone: el.dataset.tone, color: cs.color, weight: cs.fontWeight, background: cs.backgroundColor };
    });
    const style = async (identifier) => styleOf(rowState(page, identifier));
    // LIN-4114: a task with an open question is a Waiting on you card, not a row. LIN-4552: the card's line carries no state words
    // under the header that says "Waiting on you", so the needs-you tone is read off a row-state drawn as a row draws it.
    await expect(page.locator('[data-testid="question-record-card-task"]', { hasText: TASKS.needsYou })).toHaveCount(1);
    const needsYou = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.className = 'row-state';
      probe.dataset.tone = 'needs-you';
      probe.textContent = 'needs you';
      document.querySelector('.running-section .line, main').appendChild(probe);
      const cs = getComputedStyle(probe);
      const out = { tone: probe.dataset.tone, color: cs.color, weight: cs.fontWeight, background: cs.backgroundColor };
      probe.remove();
      return out;
    });
    const failed = await style(TASKS.failed);
    const running = await style(TASKS.running);
    // LIN-4103: a never-run row has no state at all (the guessed "ready" tone is gone), so it has no state element.
    await expect(rowState(page, TASKS.ready)).toHaveCount(0);

    expect(needsYou.tone).toBe('needs-you');
    expect(failed.tone).toBe('failed');
    expect(running.tone).toBe('running');

    // Running is the warm hue; the red states are not it.
    expect(running.color).not.toBe(needsYou.color);
    expect(running.color).not.toBe(failed.color);
    // Needs you and failed share the red, and read apart by weight and a soft tint (the decision in the PR).
    expect(needsYou.color).toBe(failed.color);
    expect(Number(needsYou.weight)).toBeGreaterThan(Number(failed.weight));
    expect(needsYou.background).not.toBe(failed.background);
  });

  test('the count line is the page summary, with its waiting part toned', async ({ page }) => {
    await seedTasks(page);
    await seedStates(page);
    await page.goto(`/workspace/${URL_KEY}/`);
    await page.waitForLoadState('networkidle');

    const count = page.locator('[data-testid="in-progress-count"]');
    // LIN-4024: the count line counts open questions (LIN-4552: "N questions"), failed tasks as failed, running tasks as running.
    // One question is open here (the blocked task), so the failed task is not counted as a question.
    await expect(count).toContainText('1 question');
    await expect(count).toContainText('1 failed');
    await expect(count).toContainText('1 running');
    await expect(count.locator('[data-tone="needs-you"]')).toHaveCount(1);
    // It sits under the workspace title, in the page header, not under the In Progress heading.
    const inHeader = await count.evaluate((el) => !!el.closest('header'));
    expect(inHeader).toBe(true);
  });

  for (const theme of ['light', 'dark']) {
    test(`the task page's open-run link is the brand colour in ${theme}, not the browser's blue`, async ({ page }) => {
      await seedTasks(page);
      await seedSession(page, await runnerToken(page), TASKS.running, { kind: 'implementation', feedback: ['[done] built it'] });
      if (theme === 'dark') await page.context().addCookies([{ name: 'theme', value: 'dark', url: 'http://localhost:3001' }]);
      await page.goto(`/workspace/${URL_KEY}/task/${TASKS.running}`);
      // A stage's attempts are drawn when its row opens (a click on its head).
      await page.locator('[data-testid="task-page-stage-head"]').first().click();
      const link = page.locator('[data-testid="task-page-attempt-run"]').first();
      await expect(link).toHaveCount(1);
      const { color, brand } = await link.evaluate((el) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--brand-dim)';
        document.body.appendChild(probe);
        const brandDim = getComputedStyle(probe).color;
        probe.remove();
        return { color: getComputedStyle(el).color, brand: brandDim };
      });
      expect(color).toBe(brand);
      expect(['rgb(0, 0, 238)', 'rgb(158, 158, 255)']).not.toContain(color);
    });
  }

  for (const { name, path } of [
    { name: 'Home', path: '/' },
    { name: 'Settings', path: '/settings' },
    { name: 'Live Console', path: '/live-console' },
    { name: 'Observation', path: '/observation' },
    { name: 'a task page', path: `/task/${TASKS.needsYou}` },
  ]) {
    for (const theme of ['light', 'dark']) {
      test(`${name} at 390px in ${theme}: no sideways scroll`, async ({ page }) => {
        await seedTasks(page);
        await seedStates(page);
        if (theme === 'dark') await page.context().addCookies([{ name: 'theme', value: 'dark', url: 'http://localhost:3001' }]);
        await page.setViewportSize(PHONE);
        await page.goto(`/workspace/${URL_KEY}${path === '/' ? '/' : path}`);
        await page.waitForLoadState('networkidle');
        const overflow = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          client: document.documentElement.clientWidth,
        }));
        expect(overflow.scroll, `${name} is wider than the 390px viewport`).toBeLessThanOrEqual(overflow.client);
      });
    }
  }
});
