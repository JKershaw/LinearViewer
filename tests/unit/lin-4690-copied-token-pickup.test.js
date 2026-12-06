// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4690 (LIN-4675 piece C), the data layer: each copied token's lineage entry on the
 * one key list carries when it was copied, when and from which address it was first
 * picked up (or that it was not), its last use, and whether it was tried again.
 *
 * Everything runs on a REAL MangoDB engine (tests/fixtures/mango-tmpdir.js), through
 * the real routes: the Copy mint and the tokens list (routes/proxy-tokens-admin.js)
 * and the exchange (routes/proxy-token-exchange.js). Piece B (LIN-4689) stores the
 * stamp and the refused-exchange events; this file pins how they are read back.
 *
 * Witnesses:
 *  1. Creator-only address, enforced at the store read: GET .../api/proxy/tokens gives
 *     the creator `exchangedFrom` on their own rows; another member, even the owner,
 *     gets no such field at all (absent from the payload, not blanked), and the
 *     address appears nowhere in their response. Times go to everyone.
 *  2. The key list: one entry per lineage. Not picked up: the copy's entry says so,
 *     with no pick-up time. Picked up: the working token's entry carries the copy's
 *     copied-at, the pick-up time and, for the creator, the address; last used is the
 *     lineage's latest use.
 *  3. Tried again: a replay of a spent copy (a 401 exchange event naming the copy) sets
 *     `triedAgain`; a lineage with no replay, a 200 event, or another workspace's
 *     event does not.
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ProxyTokenStore, PROMPT_PROXY_LABEL } from '../../lib/proxy-tokens.js';
import { ProxyEventStore } from '../../lib/proxy-events.js';
import { hashHarbourToken } from '../../lib/harbour-token-format.js';
import { buildKeyList, copyLineageQuery } from '../../lib/settings-keys.js';
import { runKeyRow } from '../../lib/components/settings-key-row.js';
import { createTokensAdminRoutes } from '../../routes/proxy-tokens-admin.js';
import { createTokenExchangeRoutes } from '../../routes/proxy-token-exchange.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';

const OWNER_ID = 'account-owner';
const MEMBER_ID = 'account-member';
const WS = { urlKey: 'acme', id: 'ws-acme', provider: 'linear' };
const REJECTED_EXTRA = { code: 'PROXY_TOKEN_INVALID', category: 'auth', retryable: false, stage: 'proxy-token' };

const harness = createMangoTmpdir('lin-4690-');
before(() => harness.connect());
after(() => harness.close());

function newCtx() {
  const db = harness.freshDb();
  const tokens = db.collection('proxy-tokens');
  const events = db.collection('proxy-events');
  const proxyTokenStore = new ProxyTokenStore({ collection: tokens });
  proxyTokenStore.setOwnerCheck(async ({ accountId }) => ({ status: accountId === OWNER_ID ? 'owner' : 'not-owner' }));
  const proxyEventStore = new ProxyEventStore({ collection: events });
  const app = express();
  app.use(express.json());
  const pass = (req, res, next) => next();
  const workspaceFromUrl = (req, res, next) => {
    req.workspace = WS;
    req.session = { accountId: req.get('x-test-account') || OWNER_ID };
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
  return { proxyTokenStore, proxyEventStore, tokens, events, app };
}

async function call(app, method, path, { bearer, body, account } = {}) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const headers = { 'content-type': 'application/json' };
    if (bearer !== undefined) headers.Authorization = `Bearer ${bearer}`;
    if (account) headers['x-test-account'] = account;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers, ...(body ? { body: JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, text };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const tokensPath = `/workspace/${WS.urlKey}/api/proxy/tokens`;

/** A Copy (the +proxy toggle's prompt-proxy bootstrap), minted by `account` through the real route. */
async function copy(ctx, account = OWNER_ID) {
  const res = await call(ctx.app, 'POST', tokensPath, {
    account, body: { label: PROMPT_PROXY_LABEL, scope: 'readWrite', bootstrap: true }
  });
  assert.equal(res.status, 201, `mint failed: ${res.text}`);
  return { tokenId: res.body.tokenId, token: res.body.token };
}

async function pickUp(ctx, bootstrap) {
  const res = await call(ctx.app, 'POST', '/api/proxy/token', { bearer: bootstrap });
  assert.equal(res.status, 200, `exchange failed: ${res.text}`);
  const working = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(res.body.token) });
  return { token: res.body.token, tokenId: working._id };
}

/** The key list exactly as the Settings route reads it (routes/settings.js). */
async function keyListFor(ctx, viewerAccountId) {
  const proxyRows = await ctx.proxyTokenStore.listTokens(WS.urlKey, { viewerAccountId });
  const lineages = copyLineageQuery(proxyRows);
  const triedAgainIds = lineages.ids.length
    ? await ctx.proxyEventStore.listTriedAgainCopyIds(WS.urlKey, lineages)
    : [];
  return buildKeyList({ proxyRows, isOwner: viewerAccountId === OWNER_ID, urlKey: WS.urlKey, triedAgainIds });
}

describe('LIN-4690 — the first pick-up address goes only to the copy\'s creator (GET .../api/proxy/tokens)', () => {
  let ctx;
  beforeEach(() => { ctx = newCtx(); });

  test('the creator receives the address on both rows of their lineage', async () => {
    const c = await copy(ctx, OWNER_ID);
    const w = await pickUp(ctx, c.token);
    const res = await call(ctx.app, 'GET', tokensPath, { account: OWNER_ID });
    assert.equal(res.status, 200);
    for (const id of [c.tokenId, w.tokenId]) {
      const row = res.body.tokens.find(t => t.tokenId === id);
      assert.match(String(row.exchangedFrom), /127\.0\.0\.1/, `creator sees the address on ${id}`);
      assert.ok(row.exchangedAt, 'and the time');
    }
  });

  test('another member gets the times but no address field at all, and the address is nowhere in the payload', async () => {
    const c = await copy(ctx, OWNER_ID);
    const w = await pickUp(ctx, c.token);
    const stored = await ctx.tokens.findOne({ _id: c.tokenId });
    assert.ok(stored.exchangedFrom, 'setup: the address is stored');
    const res = await call(ctx.app, 'GET', tokensPath, { account: MEMBER_ID });
    assert.equal(res.status, 200);
    for (const id of [c.tokenId, w.tokenId]) {
      const row = res.body.tokens.find(t => t.tokenId === id);
      assert.equal('exchangedFrom' in row, false, `no address field for a non-creator on ${id}`);
      assert.ok(row.exchangedAt, 'the pick-up time is for everyone');
    }
    assert.equal(res.text.includes(stored.exchangedFrom), false, 'the address appears nowhere in the response');
  });

  test('creator-only, not owner-privileged: a member\'s own copy shows the member its address, never the owner', async () => {
    const c = await copy(ctx, MEMBER_ID);
    await pickUp(ctx, c.token);
    const mine = await call(ctx.app, 'GET', tokensPath, { account: MEMBER_ID });
    assert.ok(mine.body.tokens.find(t => t.tokenId === c.tokenId).exchangedFrom, 'the member created it');
    const owner = await call(ctx.app, 'GET', tokensPath, { account: OWNER_ID });
    assert.equal('exchangedFrom' in owner.body.tokens.find(t => t.tokenId === c.tokenId), false, 'the owner did not');
  });

  test('a read that names no viewer never carries an address (the safe default for every other caller)', async () => {
    const c = await copy(ctx, OWNER_ID);
    await pickUp(ctx, c.token);
    const rows = await ctx.proxyTokenStore.listTokens(WS.urlKey);
    assert.ok(rows.length >= 2);
    assert.ok(rows.every(r => !('exchangedFrom' in r)));
  });
});

describe('LIN-4690 — one key-list entry per copied lineage, with copied, picked-up and last-used times', () => {
  let ctx;
  beforeEach(() => { ctx = newCtx(); });

  test('not picked up yet: the copy\'s own entry, no pick-up time, no address', async () => {
    const c = await copy(ctx, OWNER_ID);
    const keys = await keyListFor(ctx, OWNER_ID);
    const entry = keys.find(k => k.id === c.tokenId);
    assert.ok(entry, 'the un-exchanged copy is listed');
    const stored = await ctx.tokens.findOne({ _id: c.tokenId });
    assert.equal(entry.copy.lineageId, c.tokenId);
    assert.equal(entry.copy.copiedAt, stored.createdAt.toISOString());
    assert.equal(entry.copy.pickedUp, false);
    assert.equal(entry.copy.pickedUpAt, null);
    assert.equal('pickedUpFrom' in entry.copy, false);
    assert.equal(entry.copy.lastUsedAt, null);
    assert.equal(entry.copy.triedAgain, false);
  });

  test('picked up: one entry for the lineage (the working token), carrying the copy\'s times and, for its creator, the address', async () => {
    const c = await copy(ctx, OWNER_ID);
    const w = await pickUp(ctx, c.token);
    const keys = await keyListFor(ctx, OWNER_ID);
    const ofLineage = keys.filter(k => k.copy?.lineageId === c.tokenId);
    assert.equal(ofLineage.length, 1, 'one entry per lineage');
    const entry = ofLineage[0];
    assert.equal(entry.id, w.tokenId);
    const stored = await ctx.tokens.findOne({ _id: c.tokenId });
    assert.equal(entry.copy.copiedAt, stored.createdAt.toISOString());
    assert.equal(entry.copy.pickedUp, true);
    assert.equal(entry.copy.pickedUpAt, stored.exchangedAt.toISOString());
    assert.equal(entry.copy.pickedUpFrom, stored.exchangedFrom);
    assert.ok(entry.copy.lastUsedAt, 'the exchange is the lineage\'s first use');
  });

  test('another member\'s key list has the same entry without the address', async () => {
    const c = await copy(ctx, OWNER_ID);
    await pickUp(ctx, c.token);
    const entry = (await keyListFor(ctx, MEMBER_ID)).find(k => k.copy?.lineageId === c.tokenId);
    assert.equal(entry.copy.pickedUp, true);
    assert.ok(entry.copy.pickedUpAt);
    assert.equal('pickedUpFrom' in entry.copy, false);
    assert.equal(JSON.stringify(entry).includes('127.0.0.1'), false);
  });

  test('last used is the lineage\'s latest use: a later call on the working token moves it', async () => {
    const c = await copy(ctx, OWNER_ID);
    const w = await pickUp(ctx, c.token);
    const later = new Date(Date.now() + 60_000);
    await ctx.tokens.updateOne({ _id: w.tokenId }, { $set: { lastUsedAt: later } });
    const entry = (await keyListFor(ctx, OWNER_ID)).find(k => k.copy?.lineageId === c.tokenId);
    assert.equal(entry.copy.lastUsedAt, later.toISOString());
  });

  test('a key a person made in Settings (no lineage) carries no copy entry', async () => {
    const res = await call(ctx.app, 'POST', tokensPath, { body: { label: 'my key', scope: 'read' } });
    assert.equal(res.status, 201);
    const entry = (await keyListFor(ctx, OWNER_ID)).find(k => k.id === res.body.tokenId);
    assert.equal(entry.copy, null);
  });
});

describe('LIN-4690 — tried again: any refused (401) exchange naming the copy', () => {
  let ctx;
  beforeEach(() => { ctx = newCtx(); });

  test('a replay of a spent copy sets triedAgain; its neighbour stays false', async () => {
    const replayed = await copy(ctx);
    const quiet = await copy(ctx);
    await pickUp(ctx, replayed.token);
    await pickUp(ctx, quiet.token);
    const replay = await call(ctx.app, 'POST', '/api/proxy/token', { bearer: replayed.token });
    assert.equal(replay.status, 401, 'setup: the replay is refused');
    const keys = await keyListFor(ctx, OWNER_ID);
    assert.equal(keys.find(k => k.copy?.lineageId === replayed.tokenId).copy.triedAgain, true);
    assert.equal(keys.find(k => k.copy?.lineageId === quiet.tokenId).copy.triedAgain, false);
  });

  test('a successful exchange event (200) is not a replay', async () => {
    const c = await copy(ctx);
    await pickUp(ctx, c.token);
    // The route records the success event without awaiting it (fire-and-forget), so wait for it.
    let ev = [];
    for (let i = 0; i < 50 && ev.length === 0; i++) {
      ev = await ctx.events.find({ copyTokenId: c.tokenId }).toArray();
      if (ev.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(ev.map(e => e.status), [200], 'setup: only the success event exists');
    const entry = (await keyListFor(ctx, OWNER_ID)).find(k => k.copy?.lineageId === c.tokenId);
    assert.equal(entry.copy.triedAgain, false);
  });

  test('the event read is scoped: another workspace\'s 401 naming the same id, or one before the copy existed, does not count', async () => {
    const c = await copy(ctx);
    await pickUp(ctx, c.token);
    const copiedAt = (await ctx.tokens.findOne({ _id: c.tokenId })).createdAt;
    await ctx.events.insertOne({ _id: 'x1', urlKey: 'other', copyTokenId: c.tokenId, status: 401, endpoint: '/api/proxy/token', timestamp: new Date() });
    await ctx.events.insertOne({ _id: 'x2', urlKey: WS.urlKey, copyTokenId: c.tokenId, status: 401, endpoint: '/api/proxy/token', timestamp: new Date(copiedAt.getTime() - 1000) });
    const entry = (await keyListFor(ctx, OWNER_ID)).find(k => k.copy?.lineageId === c.tokenId);
    assert.equal(entry.copy.triedAgain, false);
  });
});

describe('LIN-4690 — a lineage picked up before the exchange stamp existed (LIN-4689) is never "not picked up yet"', () => {
  const now = Date.parse('2026-12-05T12:00:00.000Z');
  const copiedAt = '2026-12-05T10:00:00.000Z';
  const rows = (extra = {}) => ([
    { tokenId: 'copy-1', kind: 'bootstrap', label: PROMPT_PROXY_LABEL, consumed: true, createdAt: copiedAt, expiresAt: '2026-12-06T10:00:00.000Z', hasOwner: true, ...extra.root },
    { tokenId: 'work-1', kind: 'access', label: PROMPT_PROXY_LABEL, parentTokenId: 'copy-1', createdAt: '2026-12-05T10:30:00.000Z', expiresAt: '2026-12-07T10:00:00.000Z', hasOwner: true, ...extra.working }
  ]);

  test('consumed copy and its working token, neither stamped: picked up, with no pick-up time', () => {
    const keys = buildKeyList({ proxyRows: rows(), isOwner: true, urlKey: WS.urlKey, now });
    const entry = keys.find(k => k.id === 'work-1');
    assert.ok(entry, 'the working token is the lineage\'s entry');
    assert.equal(entry.copy.pickedUp, true);
    assert.equal(entry.copy.pickedUpAt, null);
    assert.equal('pickedUpFrom' in entry.copy, false);
    const html = runKeyRow(entry, { now, cancelHref: '#' });
    assert.match(html, /picked up/);
    assert.doesNotMatch(html, /not picked up yet/);
  });

  test('working token only (the copy row gone), unstamped: still picked up', () => {
    const keys = buildKeyList({ proxyRows: [rows()[1]], isOwner: true, urlKey: WS.urlKey, now });
    const entry = keys.find(k => k.id === 'work-1');
    assert.equal(entry.copy.pickedUp, true);
    assert.equal(entry.copy.pickedUpAt, null);
  });
});
