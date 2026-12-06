// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4690 (LIN-4675 piece C), the page witness: Settings › Agent access lists each copied
 * token under "Copied prompts · N" (LIN-4699; it was "Run keys · N"), one row per lineage, and its Revoke ends the lineage.
 *
 * Driven end to end on a REAL MangoDB engine (tests/fixtures/mango-tmpdir.js): copies are
 * minted by the real Copy route, picked up and replayed through the real exchange, the
 * page is the real Settings router (routes/settings.js) reading the real token and event
 * stores, and Revoke is the DELETE route the row's Confirm names. The signed-in account
 * comes from a test header, so one store is read by the copy's creator and by another
 * member.
 *
 * Witnesses (the plan's page test):
 *  1. The row: its plain name, copied at, picked up at, last used, Revoke, under "Copied prompts · N"
 *     (the summary row stays, LIN-3890).
 *  2. The address: on the creator's page, absent from another member's page.
 *  3. Not picked up yet: a copy nobody exchanged says so.
 *  4. Tried again: the flag on a replayed copy, not on its neighbour.
 *  5. Revoke: the row's Confirm route deletes the copy and its working token; the row is
 *     gone from the page and the working token no longer validates.
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSettingsRouter } from '../../routes/settings.js';
import { createTokensAdminRoutes } from '../../routes/proxy-tokens-admin.js';
import { createTokenExchangeRoutes } from '../../routes/proxy-token-exchange.js';
import { ProxyTokenStore, PROMPT_PROXY_LABEL } from '../../lib/proxy-tokens.js';
import { ProxyEventStore } from '../../lib/proxy-events.js';
import { hashHarbourToken } from '../../lib/harbour-token-format.js';
import { WorkspaceChangeLogStore } from '../../lib/workspace-change-log.js';
import { WorkspaceHaltStore } from '../../lib/workspace-halt.js';
import { getWorkspaceFeatures, setWorkspaceFeature, resolveWorkspaceModel } from '../../lib/workspace-preferences.js';
import { projectLegacy } from '../../lib/model-routing.js';
import { getProvider, getProviderForWorkspace } from '../../lib/providers/registry.js';
import '../../lib/providers/index.js';
import { memoryCollection, routingFixture } from './helpers/routing-fakes.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';

const OWNER = 'acct-owner';
const MEMBER = 'acct-member';
const WS = { urlKey: 'alpha', id: 'ws-alpha', name: 'Alpha', provider: 'local', bindings: [] };
const REJECTED_EXTRA = { code: 'PROXY_TOKEN_INVALID', category: 'auth', retryable: false, stage: 'proxy-token' };
const PAGE = `/workspace/${WS.urlKey}/settings/agent-access`;
const TOKENS = `/workspace/${WS.urlKey}/api/proxy/tokens`;

const harness = createMangoTmpdir('lin-4690-page-');
before(() => harness.connect());
after(() => harness.close());

function newCtx() {
  const db = harness.freshDb();
  const tokens = db.collection('proxy-tokens');
  const proxyTokenStore = new ProxyTokenStore({ collection: tokens });
  proxyTokenStore.setOwnerCheck(async ({ accountId }) => ({ status: accountId === OWNER ? 'owner' : 'not-owner' }));
  const proxyEventStore = new ProxyEventStore({ collection: db.collection('proxy-events') });
  const fx = routingFixture();
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  const pass = (req, res, next) => next();
  const workspaceFromUrl = (req, _res, next) => {
    req.workspace = WS;
    req.session = { accountId: req.get('x-test-account') || OWNER, workspaces: [] };
    next();
  };
  app.use(createTokensAdminRoutes({
    proxyTokenStore, proxyEventStore, workspaceFromUrl,
    proxyTokenCreationLimiter: pass, defaultCopyTokenCreationLimiter: pass
  }));
  app.use(createTokenExchangeRoutes({
    proxyTokenStore, proxyEventStore, proxyLimiter: pass,
    PROXY_TOKEN_REJECTED_EXTRA: REJECTED_EXTRA,
    PROXY_TOKEN_STORE_UNAVAILABLE_EXTRA: { code: 'PROXY_TOKEN_STORE_UNAVAILABLE', retryable: true }
  }));
  app.use(createSettingsRouter({
    workspaceFromUrl,
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({}),
    userPreferencesStore: { getOpenRouterConsent: async () => null },
    workspacePreferencesStore: fx.preferencesStore,
    llmCallLogStore: { listInHorizon: async () => [] },
    promptTraceStore: { summarizeProviderContext: async () => ({}) },
    accountStore: { listEmailIdentities: async () => [] },
    requestFeatureFlags: async () => ({}),
    resolveWorkspaceModel, getWorkspaceFeatures, setWorkspaceFeature, projectLegacy,
    getModelCatalog: async () => [],
    shouldMockAi: () => true,
    suggestedModels: () => [],
    getProvider, getProviderForWorkspace,
    getBindingsForWorkspace: () => [],
    getBindingCredentials: () => ({}),
    isActiveBinding: () => false,
    dispatchPresetsStore: null,
    proxyTokenStore,
    dispatchTokenStore: { listTokens: async () => [] },
    proxyEventStore,
    workspaceHaltStore: new WorkspaceHaltStore({ collection: memoryCollection() }),
    workspaceChangeLogStore: new WorkspaceChangeLogStore({ collection: memoryCollection(), resolveActorName: async () => null }),
    modelRoutingStore: fx.routingStore,
    workspaceOwnerCheck: async ({ accountId }) => ({ status: accountId === OWNER ? 'owner' : 'not-owner' })
  }));
  return { app, tokens, proxyTokenStore };
}

async function call(app, method, path, { bearer, body, account } = {}) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const headers = { 'content-type': 'application/json' };
    if (bearer !== undefined) headers.Authorization = `Bearer ${bearer}`;
    if (account) headers['x-test-account'] = account;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, text };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function copy(ctx, account = OWNER) {
  const res = await call(ctx.app, 'POST', TOKENS, { account, body: { label: PROMPT_PROXY_LABEL, scope: 'readWrite', bootstrap: true } });
  assert.equal(res.status, 201, `mint failed: ${res.text}`);
  return { tokenId: res.body.tokenId, token: res.body.token };
}

async function pickUp(ctx, bootstrap) {
  const res = await call(ctx.app, 'POST', '/api/proxy/token', { bearer: bootstrap });
  assert.equal(res.status, 200, `exchange failed: ${res.text}`);
  const row = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(res.body.token) });
  return { token: res.body.token, tokenId: row._id };
}

async function page(ctx, account = OWNER) {
  const res = await call(ctx.app, 'GET', PAGE, { account });
  assert.equal(res.status, 200, `page failed: ${res.text.slice(0, 300)}`);
  return res.text;
}

/**
 * One run-key row's markup, found by the key id it carries: the copy's until it is picked up,
 * then the working token's (the row stands for the lineage either way). The row carries only its
 * own id, which its Revoke route already shows: a spent copy's id never reaches the page (LIN-3890).
 */
function runKeyRow(html, keyId) {
  const start = html.indexOf(`data-key-id="${keyId}"`);
  if (start === -1) return null;
  const open = html.lastIndexOf('<details', start);
  let depth = 0;
  const re = /<(\/?)details\b/g;
  re.lastIndex = open;
  let m;
  while ((m = re.exec(html))) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return html.slice(open, html.indexOf('>', re.lastIndex) + 1);
  }
  return html.slice(open);
}

describe('LIN-4690 — Settings › Agent access lists each copied token under "Copied prompts · N"', () => {
  let ctx;
  beforeEach(() => { ctx = newCtx(); });

  test('the row: name, copied, picked up, last used and a Revoke, inside the Copied prompts summary row', async () => {
    const c = await copy(ctx);
    const w = await pickUp(ctx, c.token);
    const html = await page(ctx);
    assert.match(html, /Copied prompts · 1/, 'the summary row stays (LIN-3890), named for who made the key (LIN-4699)');
    const copyList = html.slice(html.indexOf('data-testid="settings-keys-copies"'), html.indexOf('data-testid="settings-keys-runs"'));
    assert.ok(copyList.includes(`data-key-id="${w.tokenId}"`), 'the row sits inside the Copied prompts row');
    assert.equal(html.split('data-testid="settings-run-key"').length - 1, 1, 'one row for the lineage');
    assert.equal(html.includes(c.tokenId), false, 'the spent copy is not listed');
    const row = runKeyRow(html, w.tokenId);
    assert.ok(row, 'one row for the lineage');
    assert.match(row, /data-testid="settings-run-key"/);
    assert.match(row, /Prompt copied from a task/, 'the plain name (LIN-4699)');
    assert.doesNotMatch(row, new RegExp(PROMPT_PROXY_LABEL), 'never the raw label');
    assert.match(row, /data-testid="settings-run-key-can"[^>]*>Reads and updates tasks</, 'what it can do');
    assert.match(row, /data-testid="settings-run-key-copied"[^>]*>copied (?:just now|[^<]* ago)/);
    assert.match(row, /data-testid="settings-run-key-pickup"[^>]*>picked up (?:just now|[^<]* ago)/);
    assert.match(row, /data-testid="settings-run-key-used"[^>]*>last used (?:just now|[^<]* ago)/);
    assert.match(row, /data-testid="settings-run-key-revoke"/, 'the creator can revoke a grant-less lineage');
  });

  test('the address shows on the creator\'s page and is absent from another member\'s', async () => {
    const c = await copy(ctx, OWNER);
    const w = await pickUp(ctx, c.token);
    const address = (await ctx.tokens.findOne({ _id: c.tokenId })).exchangedFrom;
    assert.ok(address, 'setup: the address is stored');

    const mine = runKeyRow(await page(ctx, OWNER), w.tokenId);
    assert.match(mine, /data-testid="settings-run-key-address"/);
    assert.ok(mine.includes(address), 'the creator sees where it was picked up from');

    const theirs = await page(ctx, MEMBER);
    const row = runKeyRow(theirs, w.tokenId);
    assert.ok(row, 'the member sees the row');
    assert.match(row, /picked up (?:just now|[^<]* ago)/, 'and the pick-up time');
    assert.doesNotMatch(row, /settings-run-key-address/);
    assert.equal(theirs.includes(address), false, 'the address is nowhere on the member\'s page');
  });

  test('a copy nobody picked up says "not picked up yet"', async () => {
    const c = await copy(ctx);
    const row = runKeyRow(await page(ctx), c.tokenId);
    assert.match(row, /data-testid="settings-run-key-pickup"[^>]*>not picked up yet</);
    assert.doesNotMatch(row, /settings-run-key-address/);
    assert.doesNotMatch(row, /settings-run-key-tried-again/);
  });

  test('a replayed copy is flagged "tried again"; its neighbour is not', async () => {
    const replayed = await copy(ctx);
    const quiet = await copy(ctx);
    const rw = await pickUp(ctx, replayed.token);
    const qw = await pickUp(ctx, quiet.token);
    assert.equal((await call(ctx.app, 'POST', '/api/proxy/token', { bearer: replayed.token })).status, 401, 'setup: replay refused');
    const html = await page(ctx);
    assert.match(runKeyRow(html, rw.tokenId), /data-testid="settings-run-key-tried-again"[^>]*>tried again</);
    assert.doesNotMatch(runKeyRow(html, qw.tokenId), /settings-run-key-tried-again/);
  });

  test('Revoke ends the lineage: the Confirm\'s route deletes copy and working token, and the row is gone', async () => {
    const c = await copy(ctx);
    const w = await pickUp(ctx, c.token);
    const row = runKeyRow(await page(ctx), w.tokenId);
    const route = /data-settings-ask-route="([^"]+)"/.exec(row)?.[1];
    const method = /data-settings-ask-method="([^"]+)"/.exec(row)?.[1];
    assert.ok(route, 'the row carries a Confirm route');
    assert.equal(method, 'DELETE');
    const res = await call(ctx.app, method, route.replace(/&amp;/g, '&'));
    assert.equal(res.status, 200, `revoke failed: ${res.text}`);
    assert.deepEqual(await ctx.tokens.find({ $or: [{ _id: c.tokenId }, { parentTokenId: c.tokenId }] }).toArray(), []);
    assert.equal(await ctx.proxyTokenStore.validateToken(w.token), null, 'the working token no longer validates');
    const after = await page(ctx);
    assert.equal(runKeyRow(after, w.tokenId), null, 'the row is gone');
    assert.match(after, /Copied prompts · 0/);
  });
});
