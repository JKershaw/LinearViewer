// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4701 witness 4 (plan-38a81de8): a second browser that signs in by email can use the account's Linear and Jira
 * workspaces with no new provider sign-in.
 *
 * Real server, real browser. Browser A signs in by email (a fresh account), then connects a connection-backed Linear
 * workspace (`/test/set-session` with its own identity and the registry row the real link writes) and a
 * connection-backed Jira one (`/test/set-jira-session` `own: true`, which counts its own fake's calls). Browser B, an
 * empty context, signs in with the same address: both workspaces are in its list, and each renders its data through the
 * Connection (hydration), with no `/auth/` hop. The Jira fake's call count proves the call was made with the restored
 * credential: browser B drops and refills the workspace's held pages, and the refill reads Jira with B's session.
 */
import { test, expect } from '../fixtures/test-base.js';

async function outboxLink(request, email) {
  const res = await request.get(`/test/email-outbox?to=${encodeURIComponent(email)}`);
  expect(res.status(), `a captured email for ${email}`).toBe(200);
  const message = await res.json();
  const match = message.text.match(/https?:\/\/[^\s]+\/auth\/email\/confirm\?t=[A-Za-z0-9_-]+/);
  expect(match, 'the email carries a confirm link').toBeTruthy();
  return match[0];
}

async function signInByEmail(page, request, email) {
  await page.goto('/auth/email');
  await page.getByTestId('email-signin-address').fill(email);
  await page.getByTestId('email-signin-submit').click();
  await expect(page.getByTestId('email-check-inbox')).toBeVisible();
  await page.goto(await outboxLink(request, email));
  await page.getByTestId('email-confirm-submit').click();
}

async function accountIdOf(page) {
  return (await (await page.request.get('/test/session-account')).json()).accountId;
}

test.describe('LIN-4701 witness 4: the account\'s workspaces on a second browser', () => {
  test('a restored Linear and Jira workspace each read their data, with no new sign-in', async ({ page, browser, request }) => {
    const tag = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const email = `w4-${tag}@example.test`;
    const linearKey = `lin4701-${tag}`;
    const baseURL = test.info().project.use.baseURL;

    // Browser A: the email account, then a Linear and a Jira workspace connected to it.
    await signInByEmail(page, request, email);
    await expect(page).toHaveURL(/\/account$/);
    const accountId = await accountIdOf(page);
    expect(accountId).toBeTruthy();

    const linear = await page.request.get(`/test/set-session?connectionBacked=true&registry=true&urlKey=${linearKey}&linearUser=lin4701-${tag}`);
    expect(linear.ok()).toBeTruthy();
    const jira = await page.request.post('/test/set-jira-session', { data: { own: true, registry: true } });
    expect(jira.ok()).toBeTruthy();
    const { urlKey: jiraKey } = await jira.json();
    expect(await accountIdOf(page), 'both connected onto the email account').toBe(accountId);
    const jiraCalls = async () => (await (await request.get(`/test/jira-requests?urlKey=${jiraKey}`)).json()).count;

    // Browser B: empty, signs in by email only.
    const context2 = await browser.newContext({ baseURL });
    try {
      const page2 = await context2.newPage();
      expect(await accountIdOf(page2)).toBeNull();
      await signInByEmail(page2, request, email);
      await expect(page2).toHaveURL(/\/workspace\//);
      expect(await accountIdOf(page2), 'the same account').toBe(accountId);

      // The account page lists both, and the band names the email.
      await page2.goto('/account');
      await expect(page2.getByTestId(`account-home-workspace-${linearKey}`)).toBeVisible();
      await expect(page2.getByTestId(`account-home-workspace-${jiraKey}`)).toBeVisible();
      await expect(page2.getByTestId('frame-who-email')).toHaveText(email);

      // Linear: the restored binding hydrates the Connection's token, which the test server answers with its mock data.
      const linearPage = await page2.goto(`/workspace/${linearKey}/backlog`);
      expect(linearPage.status()).toBe(200);
      await expect(page2).toHaveURL(new RegExp(`/workspace/${linearKey}/backlog$`));
      await expect(page2.locator('.project-header:has-text("Project Alpha")')).toBeVisible();

      // Jira: the page opens through the restored binding (a connection-backed binding with no hydrated token would be
      // refused by the request gate with the credential notice). Its pages are held per workspace, and the seed filled
      // them, so browser B drops and refills them: the refill reads Jira with B's session workspace, the restored one.
      const seeded = await jiraCalls();
      const refilled = await page2.request.post('/test/reset-session-keys');
      expect(refilled.ok()).toBeTruthy();
      expect((await refilled.json()).urlKeys).toContain(jiraKey);
      expect(await jiraCalls(), 'B\'s restored credential reached Jira').toBeGreaterThan(seeded);
      const jiraPage = await page2.goto(`/workspace/${jiraKey}/backlog`);
      expect(jiraPage.status()).toBe(200);
      await expect(page2).toHaveURL(new RegExp(`/workspace/${jiraKey}/backlog$`));
      await expect(page2.locator('.project-header:has-text("Engineering")')).toBeVisible();
    } finally {
      await context2.close();
    }
  });
});
