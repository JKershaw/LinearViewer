// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4637 — the Jira sign-in cloud's own fake (routes/test.js `/test/seed-jira-sign-in`).
 *
 * The Jira fake behind `provider.configure` is process-level, and Playwright runs spec files in parallel on one
 * server, so a default reseed from one file could swap the data under another file's signed-in walk mid-flight
 * (finding-915f5fe5). The real OAuth sign-in lands on its own cloud (`test-oauth-cloud-id`, the in-process Atlassian
 * stand-in's), which no other seed's credential uses, so that cloud gets a fake only `/test/seed-jira-sign-in`
 * replaces. These pin that a later `/test/set-jira-session` leaves it alone, and that every other credential still
 * reads the latest default seed.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { createTestRoutes } from '../../routes/test.js';
import { getProvider } from '../../lib/providers/index.js';
import { LocalStore } from '../../lib/local-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { defaultJiraSeed } from '../fixtures/jira-harness.js';

function getHandler(router, method, path) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function reqRes(body = {}) {
  const req = { query: {}, body, session: { save(cb) { if (cb) cb(); } } };
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(b) { this.body = b; return this; },
  };
  return { req, res };
}

const SIGN_IN = { authType: 'oauth', accessToken: 'fake-oauth-access-token', cloudId: 'test-oauth-cloud-id' };
const SEEDED_OAUTH = { authType: 'oauth', accessToken: 'fake_jira_oauth_access_token', cloudId: '11111111-2222-3333-4444-555555555555' };
const SEEDED_BASIC = { email: 'test-jira-user@example.com', apiToken: 'fake_jira_api_token' };

/** A seed holding one extra task only the sign-in fake should know. */
function signInSeed(summary) {
  const base = defaultJiraSeed.issues.find((i) => i.key === 'ENG-1');
  return { ...defaultJiraSeed, issues: [...defaultJiraSeed.issues, { ...base, id: '29999', key: 'ENG-99', fields: { ...base.fields, summary } }] };
}

describe('LIN-4637 — the Jira sign-in cloud has its own fake', () => {
  let dbClient;
  let dbDir;
  let router;

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'jira-sign-in-fake-'));
    dbClient = new MangoClient(dbDir);
    await dbClient.connect();
    const db = dbClient.db('jira_sign_in_fake');
    router = createTestRoutes({
      accountStore: new AccountStore({ collection: db.collection('accounts') }),
      accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
      localStore: new LocalStore({ collection: db.collection('local-issues') }),
    });
  });

  after(async () => {
    if (dbClient?.close) await dbClient.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });

  const fakeFor = (credential) => getProvider('jira').clientFactory(credential);
  const summaryOf = async (credential, key) => (await fakeFor(credential).getIssue(key))?.fields?.summary ?? null;

  test('a later default reseed leaves the sign-in fake alone; other credentials read the default seed', async () => {
    const seeded = reqRes({ seed: signInSeed('Only the sign-in cloud has this') });
    await getHandler(router, 'post', '/test/seed-jira-sign-in')(seeded.req, seeded.res);
    assert.equal(seeded.res.statusCode, 200, JSON.stringify(seeded.res.body));
    assert.equal(seeded.req.session.workspaces, undefined, 'seeding the sign-in fake sets no session');

    // Another spec file's seed, landing mid-walk.
    const other = reqRes({ authType: 'oauth' });
    await getHandler(router, 'post', '/test/set-jira-session')(other.req, other.res);
    assert.equal(other.res.statusCode, 200, JSON.stringify(other.res.body));

    assert.equal(await summaryOf(SIGN_IN, 'ENG-99'), 'Only the sign-in cloud has this');
    assert.equal(await summaryOf(SEEDED_OAUTH, 'ENG-99'), null, 'a seeded OAuth workspace reads the default seed');
    assert.equal(await summaryOf(SEEDED_BASIC, 'ENG-99'), null, 'a seeded Basic workspace reads the default seed');
    assert.equal(await summaryOf(SEEDED_BASIC, 'ENG-1'), 'Jira task to do');
  });

  test('only a new sign-in seed replaces it, and the credential checks still hold', async () => {
    const again = reqRes({ seed: signInSeed('A second sign-in seed') });
    await getHandler(router, 'post', '/test/seed-jira-sign-in')(again.req, again.res);
    assert.equal(await summaryOf(SIGN_IN, 'ENG-99'), 'A second sign-in seed');

    assert.throws(() => fakeFor({ authType: 'oauth', cloudId: 'test-oauth-cloud-id' }), /must carry accessToken \+ cloudId/);
    assert.throws(() => fakeFor({ ...SIGN_IN, apiToken: 'x' }), /must NOT carry Basic fields/);
    assert.throws(() => fakeFor({ email: 'a@b.c' }), /must carry email \+ apiToken/);
  });
});
