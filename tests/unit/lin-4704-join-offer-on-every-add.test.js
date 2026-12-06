// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4704: adding a Jira (or GitHub) account that belongs to another of your Harbour accounts offers to join them,
 * and the join can be accepted by someone who signed in more than ten minutes ago.
 *
 * Through the REAL routes over real express-session and real MangoDB stores (the email-auth harness, `restore: true`
 * as server.js mounts it), with the real Jira and GitHub routers mounted beside the email and merge routers:
 *
 *   1. The ticket's own scenario, for the Jira add-source arm and the GitHub add-source arm: a live account with an
 *      email AND a provider identity (John's), signed in more than ten minutes ago, adds a source whose identity
 *      belongs to another account. The page offers the EMAIL re-proof (not the arriving provider's login, which
 *      cannot re-prove the live account, so the page looped); the person re-proves in the same browser, adds the
 *      source again, is offered the join, accepts it, and a second browser (the phone) signing in by email sees the
 *      joined workspace with the new source, and the other account's workspace.
 *   2. Nothing is written before confirm: the live container gets no binding and no credential, neither account
 *      changes, and declining leaves both accounts byte-identical.
 *   3. The confirm stores the arriving refresh token under the ARRIVING provider (the legacy fallback, with
 *      connection-backed writes off): Jira added onto a Linear workspace stores Jira's token, and Linear's is untouched.
 *   4. The census: no hand-copied "Account Conflict" page outside lib/account-conflict.js, so a new add arm that
 *      skips the shared responder fails here.
 *
 * The returning-container arms (Jira and GitHub) are pinned in their own files beside the existing conflict tests:
 * tests/unit/lin-1890-jira-entry-layer.test.js, tests/unit/github-auth.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4704-join-offer-on-every-add.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEmailAuthHarness, tokenFromOutbox, hiddenField } from '../fixtures/email-auth-harness.js';
import { createJiraAuthRoutes } from '../../routes/jira-auth.js';
import { createGitHubAuthRoutes } from '../../routes/github-auth.js';
import { EMAIL_REPROOF_URL } from '../../lib/account-conflict.js';
import { withResolver } from './lin-3382-resolver-harness.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SAME_ORIGIN = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
const HOUR = 3600_000;

const ENV = ['JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'JIRA_REDIRECT_URI', 'EMAIL_TRANSPORT', 'NODE_ENV', 'CONNECTION_BACKED_WRITES', 'HARBOUR_SIGN_IN'];
let savedEnv;
const realFetch = globalThis.fetch;

function setEnv() {
  savedEnv = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    JIRA_CLIENT_ID: 'jira-cid', JIRA_CLIENT_SECRET: 'jira-secret', JIRA_REDIRECT_URI: 'https://harbour.example/auth/jira/oauth/callback',
    // The server can send sign-in email (the capture transport, test mode), as harbour.cat can.
    EMAIL_TRANSPORT: 'capture', NODE_ENV: 'test',
  });
  delete process.env.CONNECTION_BACKED_WRITES;
  delete process.env.HARBOUR_SIGN_IN;
}
function restoreEnv() {
  globalThis.fetch = realFetch;
  for (const k of ENV) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
}

const MYSELF = { accountId: '557058:john-older-account', emailAddress: 'john@example.com', displayName: 'John' };
const SITE = { id: 'cid-1', url: 'https://acme.atlassian.net', name: 'Acme' };
const TOKEN_BAG = { access_token: 'jira-access-1', refresh_token: 'atlassian-refresh-ROTATING', expires_in: 3600 };

/** Atlassian, stubbed: the token exchange and the accessible sites. The harness speaks node:http, so this stub only meets the Jira router. */
function stubAtlassian() {
  globalThis.fetch = async (url) => {
    // accessible-resources first: its URL also contains /oauth/token.
    if (String(url).includes('accessible-resources')) return { ok: true, status: 200, json: async () => [SITE] };
    if (String(url).includes('/oauth/token')) return { ok: true, status: 200, json: async () => TOKEN_BAG };
    throw new Error(`unstubbed fetch: ${url}`);
  };
}

function fakeGitHubProvider() {
  return {
    name: 'github',
    ui: { displayName: 'GitHub Issues' },
    beginAuth: ({ state }) => `https://github.com/login/oauth/authorize?state=${state}`,
    beginInstall: ({ state }) => `https://github.com/apps/app/installations/new?state=${state}`,
    completeInstallation: async () => { throw new Error('not reached: the pick carries its installation token'); },
  };
}

/** Mount the real Jira and GitHub routers, plus a seam that parks a GitHub pick as the callback would (its network is not the subject). */
function mountAddRouters(app, stores) {
  const deps = {
    accountStore: stores.accountStore,
    accountWorkspaceStore: stores.accountWorkspaceStore,
    ownerCredentialStore: stores.ownerCredentialStore,
    userPreferencesStore: stores.userPreferencesStore,
    connectionStore: stores.connectionStore,
    workspaceStore: stores.workspaceStore,
  };
  app.use(createJiraAuthRoutes({ ...withResolver(), ...deps, provider: { validateCredential: async () => MYSELF } }));
  app.post('/__test/github-pick', (req, res) => {
    req.session.githubHumanId = 'human-42';
    req.session.githubPending = {
      token: 'ghs_inst', mode: 'add-source', workspaceUrlKey: req.body.workspace, login: 'octocat', userId: '42',
      installationId: '99', tokenExpiresAt: new Date(Date.now() + HOUR).toISOString(),
    };
    req.session.save(() => res.json({ ok: true }));
  });
  app.use(createGitHubAuthRoutes({ ...withResolver(), ...deps, provider: fakeGitHubProvider() }));
}

/** The session as JSON, read WITHOUT an HTML Accept so the read itself never reconciles. */
async function sessionOf(browser) {
  const res = await browser.get('/__test/session', { headers: { Accept: 'application/json' } });
  return JSON.parse(res.text);
}

/** A connection-backed workspace the account holds (a live edge, its registry row, a Connection naming it), as lin-4701 seeds them. */
async function seedConnectionWorkspace(stores, accountId, { provider, urlKey, scope = `scope-${urlKey}` }) {
  const workspaceId = `ws-${urlKey}`;
  await stores.accountWorkspaceStore.bindAccountToWorkspace(accountId, workspaceId);
  await stores.workspaceStore.registerWorkspace({ id: workspaceId, urlKey, provider });
  assert.ok(await stores.connectionStore.link(accountId, provider, scope, { token: `tok-${urlKey}`, tokenExpiresAt: Date.now() + HOUR }, { urlKey, provider, scope }));
  return workspaceId;
}

async function signInByEmail(harness, browser, email) {
  await browser.requestLink(email);
  const t = tokenFromOutbox(harness.transport, email);
  const { nonce } = await browser.openConfirm(t);
  const res = await browser.confirm(t, nonce);
  assert.equal(res.status, 302, `email confirm redirects: ${res.text.slice(0, 200)}`);
}

/** John's world: P (email + Linear, holding the Linear workspace `urlKey`) and E (the older account holding `identity`, plus a workspace of its own). */
async function johnsAccounts(harness, { email, urlKey, otherUrlKey, identity }) {
  const { stores } = harness;
  const P = await stores.accountStore.createAccount();
  await stores.accountStore.linkIdentity(P._id, 'email', email);
  await stores.accountStore.linkIdentity(P._id, 'linear', `viewer-${urlKey}`);
  await seedConnectionWorkspace(stores, P._id, { provider: 'linear', urlKey });
  const E = await stores.accountStore.createAccount();
  await stores.accountStore.linkIdentity(E._id, identity.provider, identity.scope);
  await seedConnectionWorkspace(stores, E._id, { provider: 'linear', urlKey: otherUrlKey });
  return { P: P._id, E: E._id };
}

/** The laptop: signed in by email, its workspace list restored, and then more than ten minutes pass. */
async function staleLaptop(harness, email, urlKey) {
  const laptop = harness.browser();
  await signInByEmail(harness, laptop, email);
  await laptop.get('/account');
  assert.ok((await sessionOf(laptop)).workspaces.some(w => w.urlKey === urlKey), 'premise: the Linear workspace is in the laptop session');
  await laptop.post('/__test/sign-in', { provider: 'email', scope: email, staleAuth: '1' });
  assert.equal((await sessionOf(laptop)).identityAuthenticatedAt, 0, 'premise: signed in more than ten minutes ago');
  return laptop;
}

async function reproveByEmail(harness, browser, email) {
  const page = await browser.get(EMAIL_REPROOF_URL);
  assert.equal(page.status, 200);
  const sent = await browser.post('/auth/email/send', { email, nonce: hiddenField(page.text, 'nonce'), mode: 'reproof' }, SAME_ORIGIN);
  assert.equal(sent.status, 200);
  const t = tokenFromOutbox(harness.transport, email);
  const { nonce } = await browser.openConfirm(t);
  assert.equal((await browser.confirm(t, nonce)).status, 302);
  assert.ok((await sessionOf(browser)).identityAuthenticatedAt > 0, 'the email re-proof re-stamped the live account');
}

async function addJira(browser, urlKey) {
  stubAtlassian();
  const begin = await browser.post(`/auth/jira/oauth?mode=add-source&workspace=${urlKey}`, {}, SAME_ORIGIN);
  assert.equal(begin.status, 302, `the Jira begin redirects to Atlassian: ${begin.text.slice(0, 200)}`);
  const state = new URL(begin.location).searchParams.get('state');
  return browser.get(`/auth/jira/oauth/callback?code=c&state=${encodeURIComponent(state)}`);
}

async function addGitHub(browser, urlKey) {
  await browser.post('/__test/github-pick', { workspace: urlKey });
  return browser.post('/auth/github/link', { repo: 'octocat/hello-world' }, SAME_ORIGIN);
}

const bindingsOf = (session, urlKey) => (session.workspaces || []).find(w => w.urlKey === urlKey)?.bindings || [];

const ARMS = [
  { name: 'Jira add-source', identity: { provider: 'jira', scope: MYSELF.accountId }, add: addJira, provider: 'jira', label: /This Jira account/ },
  { name: 'GitHub add-source', identity: { provider: 'github', scope: 'human-42' }, add: addGitHub, provider: 'github', label: /This GitHub account/ },
];

describe('LIN-4704: a stale, email-signed-in account adds a source owned by its other account, and joins them', () => {
  let harness;
  before(async () => {
    setEnv();
    harness = await startEmailAuthHarness({ restore: true, mount: mountAddRouters });
  });
  after(async () => { await harness?.close(); restoreEnv(); });

  for (const [i, arm] of ARMS.entries()) {
    test(`${arm.name}: re-proof by email, retry, join, and the source shows on the phone and the laptop`, async () => {
      const { stores } = harness;
      const email = `john-${i}-${Date.now()}@example.com`;
      const urlKey = `acme-${i}`;
      const otherUrlKey = `older-${i}`;
      const { P, E } = await johnsAccounts(harness, { email, urlKey, otherUrlKey, identity: arm.identity });
      const laptop = await staleLaptop(harness, email, urlKey);

      // The first add: the join's re-auth step, offering the EMAIL re-proof, never the arriving provider's login.
      const first = await arm.add(laptop, urlKey);
      assert.equal(first.status, 409);
      assert.match(first.text, /data-testid="merge-reauth-required-page"/, 'the join, not the dead-end "Account Conflict" page');
      assert.match(first.text, new RegExp(`href="${EMAIL_REPROOF_URL}"`), 'the email re-proof: the arriving provider cannot re-prove the live account');
      assert.equal((await sessionOf(laptop)).pendingMerge, undefined, 'no offer while the live account is stale (the freshness gate is unchanged)');

      await reproveByEmail(harness, laptop, email);

      // The retry: the join is offered, and nothing is written yet.
      const accountsBefore = JSON.stringify([await stores.accountStore.getAccount(P), await stores.accountStore.getAccount(E)]);
      const second = await arm.add(laptop, urlKey);
      assert.equal(second.status, 409);
      assert.match(second.text, /data-testid="merge-confirm-page"/, 'the retry reaches the join offer');
      assert.match(second.text, arm.label);
      const offered = await sessionOf(laptop);
      assert.equal(offered.pendingMerge.canonicalAccountId, P);
      assert.equal(offered.pendingMerge.mergedAccountId, E);
      assert.equal(offered.pendingMerge.provider, arm.provider);
      assert.equal(offered.pendingMerge.mode, 'add-source');
      assert.equal(offered.pendingMerge.returnUrlKey, urlKey);
      assert.ok(offered.pendingMerge.workspace.bindings.some(b => b.provider === 'linear'), 'the offer carries the container with its Linear binding');
      assert.ok(offered.pendingMerge.workspace.bindings.some(b => b.provider === arm.provider), 'and the arriving binding');
      assert.deepEqual(bindingsOf(offered, urlKey).map(b => b.provider), ['linear'], 'the live container gets no arriving binding before confirm');
      assert.equal(JSON.stringify(offered.workspaces).includes(arm.provider === 'jira' ? 'jira-access-1' : 'ghs_inst'), false, 'nor its credential');
      assert.equal(JSON.stringify([await stores.accountStore.getAccount(P), await stores.accountStore.getAccount(E)]), accountsBefore, 'neither account changed before confirm');
      if (arm.provider === 'jira') {
        assert.equal(offered.pendingMerge.refreshToken, 'atlassian-refresh-ROTATING', 'the Jira refresh token waits in the offer');
        assert.equal(await stores.ownerCredentialStore.get(P, urlKey, 'jira'), null, 'and is not staged before the accepted pick (LIN-4692)');
      }

      // Accept.
      const confirmed = await laptop.post('/auth/merge/confirm', {}, SAME_ORIGIN);
      assert.equal(confirmed.status, 302, confirmed.text.slice(0, 300));
      assert.equal(confirmed.location, `/workspace/${urlKey}/settings/sources?provider_ok=${arm.provider}`);
      assert.equal((await stores.accountStore.getAccount(E)).mergedInto, P, 'the accounts are joined');
      const joined = await sessionOf(laptop);
      assert.deepEqual(bindingsOf(joined, urlKey).map(b => b.provider).sort(), ['linear', arm.provider].sort(), 'the laptop: the Linear binding kept, the new source added');
      assert.ok(joined.workspaces.some(w => w.urlKey === otherUrlKey), 'the laptop: the other account\'s workspace came with the join');

      // The phone: a fresh browser signing in by email.
      const phone = harness.browser();
      await signInByEmail(harness, phone, email);
      await phone.get('/account');
      const onPhone = await sessionOf(phone);
      assert.equal(onPhone.accountId, P);
      assert.deepEqual(bindingsOf(onPhone, urlKey).map(b => b.provider).sort(), ['linear', arm.provider].sort(), 'the phone: the new source shows on the joined workspace');
      assert.ok(onPhone.workspaces.some(w => w.urlKey === otherUrlKey), 'the phone: the other account\'s workspace shows');
    });
  }

  test('declining the join leaves both accounts byte-identical and the live container without the source', async () => {
    const { stores } = harness;
    const email = `john-decline-${Date.now()}@example.com`;
    const { P, E } = await johnsAccounts(harness, { email, urlKey: 'acme-decline', otherUrlKey: 'older-decline', identity: { provider: 'jira', scope: MYSELF.accountId } });
    const laptop = harness.browser();
    await signInByEmail(harness, laptop, email);
    await laptop.get('/account');
    const before = JSON.stringify([await stores.accountStore.getAccount(P), await stores.accountStore.getAccount(E)]);

    const offer = await addJira(laptop, 'acme-decline');
    assert.match(offer.text, /data-testid="merge-confirm-page"/, 'a freshly signed-in account is offered the join straight away');
    const declined = await laptop.post('/auth/merge/decline', {}, SAME_ORIGIN);
    assert.equal(declined.status, 302);

    assert.equal(JSON.stringify([await stores.accountStore.getAccount(P), await stores.accountStore.getAccount(E)]), before);
    const after = await sessionOf(laptop);
    assert.equal(after.pendingMerge, undefined);
    assert.deepEqual(bindingsOf(after, 'acme-decline').map(b => b.provider), ['linear']);
    assert.equal(await stores.ownerCredentialStore.get(P, 'acme-decline', 'jira'), null);
  });
});

describe('LIN-4704: the confirm stores the arriving refresh token under the arriving provider', () => {
  let harness;
  before(async () => {
    setEnv();
    // The legacy fallback: the conversion does not take, so the confirm writes the owner credential itself.
    process.env.CONNECTION_BACKED_WRITES = 'off';
    harness = await startEmailAuthHarness({ mount: mountAddRouters });
  });
  after(async () => { await harness?.close(); restoreEnv(); });

  test('Jira added onto a Linear workspace: the Jira record holds Jira\'s tokens, and Linear\'s record is untouched', async () => {
    const { stores } = harness;
    const email = `john-cred-${Date.now()}@example.com`;
    const laptop = harness.browser();
    await signInByEmail(harness, laptop, email);
    const P = (await sessionOf(laptop)).accountId;
    // A legacy Linear workspace, active provider linear, with its own durable record.
    await laptop.post('/__test/sign-in', { provider: 'linear', scope: 'viewer-cred', workspaceId: 'ws-cred', urlKey: 'acme-cred' });
    await stores.ownerCredentialStore.put(P, 'acme-cred', { provider: 'linear', token: 'lin-access', refreshToken: 'lin-refresh', tokenExpiresAt: Date.now() + HOUR });
    const linearBefore = await stores.ownerCredentialStore.get(P, 'acme-cred', 'linear');
    const E = await stores.accountStore.createAccount();
    await stores.accountStore.linkIdentity(E._id, 'jira', MYSELF.accountId);

    const offer = await addJira(laptop, 'acme-cred');
    assert.match(offer.text, /data-testid="merge-confirm-page"/);
    const confirmed = await laptop.post('/auth/merge/confirm', {}, SAME_ORIGIN);
    assert.equal(confirmed.status, 302, confirmed.text.slice(0, 300));

    const jira = await stores.ownerCredentialStore.get(P, 'acme-cred', 'jira');
    assert.ok(jira, 'a Jira record was written');
    assert.equal(jira.provider, 'jira');
    assert.equal(jira.refreshToken, 'atlassian-refresh-ROTATING');
    assert.equal(jira.token, 'jira-access-1', 'Jira\'s access token, never the Linear scalar mirror');
    assert.equal(jira.scope, SITE.url);
    assert.deepEqual(await stores.ownerCredentialStore.get(P, 'acme-cred', 'linear'), linearBefore, 'Linear\'s record is untouched');
  });
});

describe('LIN-4704 census: every add arm answers a conflict through the shared responder', () => {
  const walk = dir => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []);

  test('no "Account Conflict" page is rendered outside lib/account-conflict.js', () => {
    const offenders = [...walk('lib'), ...walk('routes'), 'server.js']
      .filter(file => file !== path.join('lib', 'account-conflict.js'))
      .filter(file => /renderErrorPage\(\s*['"`]Account Conflict/.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(offenders, [], 'a conflict answered by hand dead-ends instead of offering the join: use respondToAccountConflict');
  });
});
