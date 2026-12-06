// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { seedJiraWorkspace, defaultJiraSeed } from '../fixtures/jira-harness.js';

// LIN-4688 (piece A of LIN-4675): after the owner signs out, a Copy token reaches a Jira workspace exactly as it reaches
// a Linear one, through the durable Connection. The real path end to end: a Jira workspace (Basic, so connection-backed,
// LIN-4663) whose sign-in recorded its urlKey registry row; a Copy token (a grant-less bootstrap exchanged at the real
// POST /api/proxy/token); the real POST /logout; then a read with the working token. Before LIN-4688 the signed-out read
// looked for a Linear Connection only and failed WORKSPACE_OWNER_SIGNED_OUT.
//
// `own: true` gives the spec its own workspace, urlKey, account and fake, so no other spec's session row for the same
// account can keep the owner "signed in" (lib/workspace-token-resolver.js detectOwnerSignedOut looks at every row).

async function copyToken(page, urlKey) {
  const mint = await page.request.get(`/test/create-proxy-token?kind=bootstrap&scope=read&label=lin-4688&urlKey=${urlKey}`);
  expect(mint.ok()).toBeTruthy();
  const { token: bootstrap, kind } = await mint.json();
  expect(kind).toBe('bootstrap');
  const exchange = await page.request.post('/api/proxy/token', { headers: { Authorization: `Bearer ${bootstrap}` } });
  expect(exchange.status()).toBe(200);
  return (await exchange.json()).token;
}

const read = (page, token) => page.request.get('/api/proxy/stack?limit=3', { headers: { Authorization: `Bearer ${token}` } });

async function signOut(page) {
  const res = await page.request.post('/logout', { maxRedirects: 0 });
  expect(res.status()).toBe(302);
}

test.describe('LIN-4688: a Copy token reaches a Jira workspace after its owner signs out', () => {
  test('signed out, the Copy token reads the Jira workspace through its Connection, as it did signed in', async ({ page }) => {
    const { urlKey } = await seedJiraWorkspace(page, defaultJiraSeed, { own: true, registry: true });
    const token = await copyToken(page, urlKey);

    const signedIn = await read(page, token);
    expect(signedIn.status()).toBe(200);
    const signedInBody = await signedIn.json();
    expect(signedInBody.tasks.length).toBeGreaterThan(0);

    await signOut(page);

    const signedOut = await read(page, token);
    expect(signedOut.status(), await signedOut.text()).toBe(200);
    expect(await signedOut.json()).toEqual(signedInBody);

    // Served from the durable Connection, not a session row (there is none).
    const trail = await page.request.get('/api/proxy/credential-trail?limit=1', { headers: { Authorization: `Bearer ${token}` } });
    expect(trail.ok()).toBeTruthy();
    const [latest] = (await trail.json()).items;
    expect(latest.credentialSource).toBe('connection');
  });

  test('without a registry row the signed-out read keeps the Linear fallback and ends owner_signed_out', async ({ page }) => {
    const { urlKey } = await seedJiraWorkspace(page, defaultJiraSeed, { own: true });
    const token = await copyToken(page, urlKey);
    expect((await read(page, token)).status()).toBe(200);

    await signOut(page);

    const signedOut = await read(page, token);
    expect(signedOut.status()).toBe(503);
    expect(JSON.stringify(await signedOut.json())).toContain('WORKSPACE_OWNER_SIGNED_OUT');
  });
});
