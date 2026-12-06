// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { createSession } from '../helpers.js';
import { defaultJiraSeed, JIRA_WORKSPACE_URL_KEY } from '../fixtures/jira-harness.js';

// LIN-4672: a person whose stored workspace credential is missing or does not open used to land on an error page with
// no sign-out, whose every button led back into the failing workspace, so signing in again could not happen. Typing
// /logout was the only way out. Now the page says the credential cannot be read, offers a re-link that goes to the
// provider's SIGN-IN (not back into the workspace), and the band carries a Sign out.
//
// The credential is made unreadable the way a key or storage fault leaves it (LIN-4661): the secret is sealed for
// another place, so the stores read it as absent (`credentialUnreadable` on the two seeding seams, routes/test.js).
// Both binding shapes are driven, because they fail in different places:
//   - connection-backed (the default since LIN-3124): the workspace is hydrated with NO token on every request, so the
//     request gate in ensureValidToken draws the notice before any page runs, whatever the expiry says;
//   - legacy: the session copy of the token keeps working until it expires, so the failure shows at the refresh.
// The re-link is followed as Harbour's own redirect (Linear and Atlassian are never contacted), and a Jira case goes
// all the way through the fake Atlassian door to prove the sign-in repairs the stored credential.

const NOTICE = '.error-message';
// LIN-4682: a re-link to a sign-in start is a POST form; its action is the re-link URL.
const RELINK = 'form.post-only-form:has(.login-button)';
const SIGN_OUT = '[data-testid="frame-sign-out"]';
const READABLE = /no readable stored credential/;

/** The page says what is wrong, offers a re-link that signs in, and carries a way out. Returns the re-link's href. */
async function expectCredentialNotice(page, response, { relink }) {
  expect(response.status()).toBe(401);
  await expect(page.locator(NOTICE)).toContainText(READABLE);
  const link = page.locator(RELINK);
  await expect(link).toHaveAttribute('action', relink);
  expect(await link.getAttribute('action')).not.toContain('/settings');
  await expect(page.locator(SIGN_OUT)).toBeVisible();
  await expect(page.locator(`form[action="/logout"] ${SIGN_OUT}`)).toHaveCount(1);
  return link.getAttribute('action');
}

/** Sign out from the band: the landing sign-in, and the workspace is no longer reachable. */
async function signOutAndExpectGone(page, workspaceUrl) {
  await page.locator(SIGN_OUT).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('[data-testid="landing-cta-linear"]')).toBeVisible();
  const after = await page.goto(workspaceUrl);
  expect(after.url()).not.toContain('/workspace/');
}

test.describe('LIN-4672 — a workspace whose stored credential cannot be read (Linear)', () => {
  const cases = [
    {
      name: 'connection-backed, the stored credential does not open',
      session: { connectionBacked: true, credentialUnreadable: true },
    },
    {
      name: 'connection-backed, the refresh record is absent and the token has expired',
      session: { connectionBacked: true, tokenExpired: true, noRefreshToken: true },
    },
    {
      name: 'legacy, the owner record does not open and the token has expired',
      session: { credentialUnreadable: true, tokenExpired: true },
    },
    {
      name: 'legacy, the owner record is absent and the token has expired',
      session: { noRefreshToken: true, tokenExpired: true },
    },
  ];

  for (const { name, session } of cases) {
    test(`${name}: the page says so, re-links at Linear's sign-in, and signs out`, async ({ page, workerUrlKey }) => {
      const { urlKey } = await createSession(page, { urlKey: workerUrlKey, ...session });
      // A page that is NOT the dashboard: the gate, not one route, draws the notice.
      const workspaceUrl = `/workspace/${urlKey}/backlog`;
      const response = await page.goto(workspaceUrl);
      const relink = await expectCredentialNotice(page, response, { relink: '/auth/linear' });

      // The re-link goes to Linear's authorize page (Harbour's own redirect), not back into the workspace.
      const begin = await page.request.post(relink, { maxRedirects: 0 });
      expect(begin.status()).toBe(302);
      expect(new URL(begin.headers()['location']).origin).toBe('https://linear.app');

      await signOutAndExpectGone(page, workspaceUrl);
    });
  }

  test('a healthy connection-backed workspace is unaffected: its pages load and draw no credential notice', async ({ page, workerUrlKey }) => {
    const { urlKey } = await createSession(page, { urlKey: workerUrlKey, connectionBacked: true });
    const response = await page.goto(`/workspace/${urlKey}/backlog`);
    expect(response.status()).toBe(200);
    await expect(page.locator(NOTICE)).toHaveCount(0);
  });
});

test.describe('LIN-4672 — a Jira OAuth workspace whose stored credential cannot be read', () => {
  const jiraUrl = `/workspace/${JIRA_WORKSPACE_URL_KEY}/backlog`;
  const relink = `/auth/jira/oauth?mode=add-source&workspace=${JIRA_WORKSPACE_URL_KEY}`;

  async function seedUnreadableJira(page) {
    const seeded = await page.request.post('/test/set-jira-session', {
      data: { seed: defaultJiraSeed, authType: 'oauth', connectionBacked: true, credentialUnreadable: true },
    });
    expect(seeded.ok(), await seeded.text()).toBe(true);
  }

  test('the page says so, offers the Jira re-link and a sign-out, with the expiry still in the future', async ({ page }) => {
    await seedUnreadableJira(page);
    const response = await page.goto(jiraUrl);
    // Before this change Jira failed inside its provider client with a plain error and every page drew the generic
    // upstream page: no credential copy, no re-link.
    await expectCredentialNotice(page, response, { relink });
    await expect(page.locator(NOTICE)).toContainText(/Jira/);

    const begin = await page.request.post(relink, { maxRedirects: 0 });
    expect(begin.status()).toBe(302);
    expect(new URL(begin.headers()['location']).origin).toBe('https://auth.atlassian.com');

    await signOutAndExpectGone(page, jiraUrl);
  });

  test('re-linking through the fake Atlassian door repairs the credential: the person is back in', async ({ page }) => {
    await seedUnreadableJira(page);
    const blocked = await page.goto(jiraUrl);
    expect(blocked.status()).toBe(401);

    // The sign-in cloud's own fake, as the daily-path spec seeds it; no session is set by this.
    const seeded = await page.request.post('/test/seed-jira-sign-in', { data: { seed: defaultJiraSeed } });
    expect(seeded.ok(), await seeded.text()).toBe(true);

    const begin = await page.request.post(relink, { maxRedirects: 0 });
    expect(begin.status()).toBe(302);
    const state = new URL(begin.headers()['location']).searchParams.get('state');
    const callback = await page.request.get(`/auth/jira/oauth/callback?code=fake-code&state=${encodeURIComponent(state)}`, { maxRedirects: 0 });
    expect(callback.status()).toBe(302);
    expect(callback.headers()['location']).toContain(`/workspace/${JIRA_WORKSPACE_URL_KEY}/`);

    const back = await page.goto(jiraUrl);
    expect(back.status()).toBe(200);
    await expect(page.locator(NOTICE)).toHaveCount(0);
    await expect(page.locator('.project-header:has-text("Engineering")')).toBeVisible();
  });
});
