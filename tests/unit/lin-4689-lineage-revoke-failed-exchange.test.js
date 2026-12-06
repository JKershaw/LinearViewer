// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4689 (LIN-4675 piece B): revoking a copied token ends its whole lineage for its
 * whole life; a failed exchange is logged; each exchange stores its time and address.
 *
 * Everything runs on a REAL MangoDB engine (tests/fixtures/mango-tmpdir.js): the
 * inline collection doubles ignore unknown operators, so a lineage or collapse query
 * would pass vacuously against them. The routes are the real ones: the tokens page
 * and Copy mint (routes/proxy-tokens-admin.js), the exchange
 * (routes/proxy-token-exchange.js) and the revoke (the same admin file's DELETE).
 *
 * Witnesses:
 *  1. Lineage: every mint route's copy, exchanged, then revoked by the copy's id or by
 *     the working token's id, leaves nothing of that lineage and the working token no
 *     longer validates. Neighbouring lineages and other workspaces are untouched. A
 *     lineage with grants still refuses a non-owner.
 *  2. Retention: past 24h (and cleanup), revoking by the copy's id still kills the
 *     working token; the spent copy is not a live key ("Copied prompts · N", LIN-4699).
 *  3. Stamp: copy and working token both carry `exchangedAt` and `exchangedFrom`.
 *  4. Failed exchange: a spent copy, an expired copy, a working token and an unknown
 *     token each answer the same 401 body. A known row leaves one 401 event in its
 *     workspace log, collapsed on repeat, with no address; an unknown token leaves no
 *     event and one server log line with the address and a hash prefix. No event or
 *     log line carries the token or its full hash.
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ProxyTokenStore, PROMPT_PROXY_LABEL, exchangeRefusalOf } from '../../lib/proxy-tokens.js';
import { ProxyEventStore, EXCHANGE_REFUSAL_COLLAPSE_MS } from '../../lib/proxy-events.js';
import { hashHarbourToken } from '../../lib/harbour-token-format.js';
import { buildKeyList } from '../../lib/settings-keys.js';
import { provisionBootstrapToken } from '../../lib/proxy-preamble.js';
import { personMint } from '../../lib/stage-writes.js';
import { createTokensAdminRoutes } from '../../routes/proxy-tokens-admin.js';
import { createTokenExchangeRoutes, createRateLimitedLog } from '../../routes/proxy-token-exchange.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';

const OWNER_ID = 'account-owner';
const MEMBER_ID = 'account-member';
const WS = { urlKey: 'acme', id: 'ws-acme', provider: 'linear' };
const OTHER_WS = { urlKey: 'other', id: 'ws-other', provider: 'linear' };
const HOUR = 60 * 60 * 1000;
const REJECTED_EXTRA = { code: 'PROXY_TOKEN_INVALID', category: 'auth', retryable: false, stage: 'proxy-token' };

const harness = createMangoTmpdir('lin-4689-');
before(() => harness.connect());
after(() => harness.close());

function newStores() {
  const db = harness.freshDb();
  const tokens = db.collection('proxy-tokens');
  const events = db.collection('proxy-events');
  const proxyTokenStore = new ProxyTokenStore({ collection: tokens });
  // The workspace owner is OWNER_ID in every workspace here.
  proxyTokenStore.setOwnerCheck(async ({ accountId }) => ({ status: accountId === OWNER_ID ? 'owner' : 'not-owner' }));
  const proxyEventStore = new ProxyEventStore({ collection: events });
  return { proxyTokenStore, proxyEventStore, tokens, events };
}

/** The real admin and exchange routes; `as` picks the signed-in account per request (header). */
function buildApp({ proxyTokenStore, proxyEventStore, unknownExchangeLog }) {
  const app = express();
  app.use(express.json());
  const pass = (req, res, next) => next();
  const workspaceFromUrl = (req, res, next) => {
    req.workspace = req.params.urlKey === OTHER_WS.urlKey ? OTHER_WS : WS;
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
    PROXY_TOKEN_STORE_UNAVAILABLE_EXTRA: { code: 'PROXY_TOKEN_STORE_UNAVAILABLE', retryable: true },
    ...(unknownExchangeLog ? { unknownExchangeLog } : {})
  }));
  return app;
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

const mintPath = (ws = WS) => `/workspace/${ws.urlKey}/api/proxy/tokens`;

/**
 * Every mint that hands a person or a session a copy, each returning `{tokenId, token}` of the bootstrap.
 * The route ones go through the real POST; the dispatch one through `provisionBootstrapToken`
 * (lib/proxy-preamble.js), which every dispatched mint in the census reaches.
 */
const MINTS = {
  'Copy (+proxy toggle, prompt-proxy)': async (ctx) => routeMint(ctx, { label: PROMPT_PROXY_LABEL, scope: 'readWrite', bootstrap: true }),
  'Copy bound to its ticket (LIN-4673)': async (ctx) => routeMint(ctx, { label: PROMPT_PROXY_LABEL, scope: 'readWrite', bootstrap: true, ticket: 'LIN-1', kind: 'plan' }),
  'Settings bootstrap': async (ctx) => routeMint(ctx, { label: 'my agent', scope: 'read', bootstrap: true }),
  'driver copy (dispatch grant)': async (ctx) => routeMint(ctx, { purpose: 'driver' }),
  'runner copy (take + dispatch)': async (ctx) => routeMint(ctx, { runner: true }),
  'dispatch preamble bootstrap': async (ctx) => {
    const token = await provisionBootstrapToken({
      proxyTokenStore: ctx.proxyTokenStore, urlKey: WS.urlKey, baseUrl: 'https://harbour.test', createdBy: OWNER_ID
    });
    const row = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(token) });
    return { tokenId: row._id, token };
  },
  'person seam (routes/test.js createToken)': async (ctx) => {
    const r = await ctx.proxyTokenStore.createToken(WS.urlKey, { ...personMint(), kind: 'bootstrap', createdBy: OWNER_ID, workspaceId: WS.id });
    return { tokenId: r.tokenId, token: r.token };
  }
};

async function routeMint(ctx, body) {
  const res = await call(ctx.app, 'POST', mintPath(), { body });
  assert.equal(res.status, 201, `mint failed: ${res.text}`);
  return { tokenId: res.body.tokenId, token: res.body.token };
}

async function exchange(ctx, bootstrap) {
  const res = await call(ctx.app, 'POST', '/api/proxy/token', { bearer: bootstrap });
  return res;
}

async function lineageOf(ctx, copyId) {
  return ctx.tokens.find({ $or: [{ _id: copyId }, { parentTokenId: copyId }] }).toArray();
}

describe('LIN-4689 — revoking a copy ends its whole lineage, for every mint route', () => {
  let ctx;
  beforeEach(() => {
    const stores = newStores();
    ctx = { ...stores, app: buildApp(stores) };
  });

  for (const [name, mint] of Object.entries(MINTS)) {
    for (const by of ['copy', 'working']) {
      test(`${name}: revoked by the ${by} token's id, nothing of the lineage remains and the working token is dead`, async () => {
        const copy = await mint(ctx);
        const neighbour = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
        const ex = await exchange(ctx, copy.token);
        assert.equal(ex.status, 200, `exchange failed: ${ex.text}`);
        const nEx = await exchange(ctx, neighbour.token);
        assert.equal(nEx.status, 200);
        const working = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(ex.body.token) });
        assert.equal(working.parentTokenId, copy.tokenId, 'setup: lineage recorded');
        assert.ok(await ctx.proxyTokenStore.validateToken(ex.body.token), 'setup: working token is live');

        const id = by === 'copy' ? copy.tokenId : working._id;
        const res = await call(ctx.app, 'DELETE', `${mintPath()}/${id}`);
        assert.equal(res.status, 200, `revoke failed: ${res.text}`);

        assert.deepEqual(await lineageOf(ctx, copy.tokenId), [], 'copy and working token are both gone');
        assert.equal(await ctx.proxyTokenStore.validateToken(ex.body.token), null, 'the working token no longer validates');
        assert.equal((await lineageOf(ctx, neighbour.tokenId)).length, 2, 'a neighbouring lineage is untouched');
        assert.ok(await ctx.proxyTokenStore.validateToken(nEx.body.token), 'and its working token still works');
      });
    }
  }

  test('an un-exchanged copy revokes alone (a lineage of one)', async () => {
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    const res = await call(ctx.app, 'DELETE', `${mintPath()}/${copy.tokenId}`);
    assert.equal(res.status, 200);
    assert.equal(await ctx.tokens.findOne({ _id: copy.tokenId }), null);
    assert.equal((await exchange(ctx, copy.token)).status, 401, 'a revoked copy cannot be exchanged');
  });

  test('a member revokes a grant-less lineage; a lineage with grants still refuses a non-owner', async () => {
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    await exchange(ctx, copy.token);
    const memberRevoke = await call(ctx.app, 'DELETE', `${mintPath()}/${copy.tokenId}`, { account: MEMBER_ID });
    assert.equal(memberRevoke.status, 200, 'grant-less: member-open, as before');
    assert.deepEqual(await lineageOf(ctx, copy.tokenId), []);

    const driver = await MINTS['driver copy (dispatch grant)'](ctx);
    await exchange(ctx, driver.token);
    const refused = await call(ctx.app, 'DELETE', `${mintPath()}/${driver.tokenId}`, { account: MEMBER_ID });
    assert.equal(refused.status, 403, `non-owner refused: ${refused.text}`);
    assert.equal((await lineageOf(ctx, driver.tokenId)).length, 2, 'nothing of the grant lineage was deleted');
  });

  test('lineage never crosses workspaces: the same id under another workspace revokes nothing', async () => {
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    await exchange(ctx, copy.token);
    const res = await call(ctx.app, 'DELETE', `${mintPath(OTHER_WS)}/${copy.tokenId}`);
    assert.equal(res.status, 404);
    assert.equal((await lineageOf(ctx, copy.tokenId)).length, 2);
  });

  test('absent root: grant-less children go (true); no children is still false (404)', async () => {
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    const ex = await exchange(ctx, copy.token);
    await ctx.tokens.deleteOne({ _id: copy.tokenId }); // as a pre-LIN-4689 cleanup would have
    assert.equal(await ctx.proxyTokenStore.revokeToken(WS.urlKey, copy.tokenId), true);
    assert.equal(await ctx.proxyTokenStore.validateToken(ex.body.token), null);
    assert.equal(await ctx.proxyTokenStore.revokeToken(WS.urlKey, copy.tokenId), false, 'nothing left: false');
  });
});

describe('LIN-4689 — the spent copy lives as long as its working token', () => {
  let ctx;
  beforeEach(() => {
    const stores = newStores();
    ctx = { ...stores, app: buildApp(stores) };
  });

  test('past 24h and after cleanup, revoking by the copy id still kills the working token', async (t) => {
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    const ex = await exchange(ctx, copy.token);
    assert.equal(ex.status, 200);

    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start + 25 * HOUR });
    try {
      await ctx.proxyTokenStore.cleanup();
      assert.ok(await ctx.tokens.findOne({ _id: copy.tokenId }), 'the spent copy survives the 24h consumed pass');
      assert.ok(await ctx.proxyTokenStore.validateToken(ex.body.token), 'setup: the working token is still live at 25h');

      assert.equal(await ctx.proxyTokenStore.revokeToken(WS.urlKey, copy.tokenId), true);
      assert.equal(await ctx.proxyTokenStore.validateToken(ex.body.token), null, 'revoked at 25h by the copy id');
      assert.deepEqual(await lineageOf(ctx, copy.tokenId), []);
    } finally {
      t.mock.timers.reset();
    }
  });

  test('the copy expires with its working token, and cleanup removes both then', async (t) => {
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    const ex = await exchange(ctx, copy.token);
    const spent = await ctx.tokens.findOne({ _id: copy.tokenId });
    const working = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(ex.body.token) });
    assert.equal(new Date(spent.expiresAt).getTime(), new Date(working.expiresAt).getTime(), 'one expiry for the lineage');

    t.mock.timers.enable({ apis: ['Date'], now: new Date(working.expiresAt).getTime() + 60 * 1000 });
    try {
      await ctx.proxyTokenStore.cleanup();
      assert.deepEqual(await lineageOf(ctx, copy.tokenId), [], 'both go at the lineage expiry');
    } finally {
      t.mock.timers.reset();
    }
  });

  test('a consumed single-use STANDARD token keeps the 24h cleanup rule', async (t) => {
    const r = await ctx.proxyTokenStore.createToken(WS.urlKey, { singleUse: true });
    assert.ok(await ctx.proxyTokenStore.validateToken(r.token), 'consumed by its one use');
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 25 * HOUR });
    try {
      await ctx.proxyTokenStore.cleanup();
      assert.equal(await ctx.tokens.findOne({ _id: r.tokenId }), null);
    } finally {
      t.mock.timers.reset();
    }
  });

  test('"Copied prompts · N": the spent copy is not a live key; the working token is', async () => {
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    const ex = await exchange(ctx, copy.token);
    const rows = await ctx.proxyTokenStore.listTokens(WS.urlKey);
    const keys = buildKeyList({ proxyRows: rows, urlKey: WS.urlKey, isOwner: true });
    const working = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(ex.body.token) });
    assert.deepEqual(keys.map(k => k.id), [working._id], 'one live key: the working token, not the spent copy');
  });
});

describe('LIN-4689 — each exchange stores its time and address on copy and working token', () => {
  test('exchangedAt and exchangedFrom on both rows, equal', async () => {
    const stores = newStores();
    const ctx = { ...stores, app: buildApp(stores) };
    const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
    const before = Date.now();
    const ex = await exchange(ctx, copy.token);
    const spent = await ctx.tokens.findOne({ _id: copy.tokenId });
    const working = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(ex.body.token) });
    for (const row of [spent, working]) {
      assert.match(String(row.exchangedFrom), /127\.0\.0\.1/, 'the caller address (req.ip)');
      assert.ok(new Date(row.exchangedAt).getTime() >= before - 1000, 'the exchange time');
    }
    assert.equal(spent.exchangedFrom, working.exchangedFrom);
    assert.equal(new Date(spent.exchangedAt).getTime(), new Date(working.exchangedAt).getTime());
  });

  test('a mint that is not an exchange carries no stamp', async () => {
    const { proxyTokenStore, tokens } = newStores();
    const r = await proxyTokenStore.createToken(WS.urlKey, { label: 'plain' });
    const row = await tokens.findOne({ _id: r.tokenId });
    assert.equal('exchangedAt' in row, false);
    assert.equal('exchangedFrom' in row, false);
  });
});

describe('LIN-4689 — a failed exchange is logged where it belongs, with one 401 body', () => {
  let ctx, warnLines, restoreWarn;
  beforeEach(() => {
    const stores = newStores();
    warnLines = [];
    const log = createRateLimitedLog({ warn: (line) => warnLines.push(line) });
    ctx = { ...stores, app: buildApp({ ...stores, unknownExchangeLog: log }) };
    // The store's own breadcrumbs (owner re-check etc.) stay out of the assertions.
    const real = console.warn; console.warn = (...a) => warnLines.push(a.join(' ')); restoreWarn = () => { console.warn = real; };
  });

  const exchangeEvents = async () => (await ctx.events.find({ endpoint: '/api/proxy/token' }).toArray());
  // The success event stays fire-and-forget (as before LIN-4689); wait until it has landed.
  const successLanded = async (n = 1) => {
    for (let i = 0; i < 100; i++) {
      if ((await exchangeEvents()).filter(e => e.status === 200).length >= n) return;
      await new Promise(r => setTimeout(r, 10));
    }
    assert.fail('the success event never landed');
  };

  test('spent, expired, not-a-bootstrap and unknown each answer the identical 401 body', async () => {
    try {
      const spent = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
      const first = await exchange(ctx, spent.token);
      assert.equal(first.status, 200);
      const expired = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
      await ctx.tokens.updateOne({ _id: expired.tokenId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const unknown = 'hbp_' + 'x'.repeat(43);

      const bodies = [];
      for (const bearer of [spent.token, expired.token, first.body.token, unknown]) {
        const res = await exchange(ctx, bearer);
        assert.equal(res.status, 401);
        bodies.push(res.text);
      }
      assert.equal(new Set(bodies).size, 1, `one body for every reason: ${bodies.join(' | ')}`);
    } finally { restoreWarn(); }
  });

  test('a known copy\'s replay is one 401 event in its workspace, collapsed on repeat, with no address', async () => {
    try {
      const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
      assert.equal((await exchange(ctx, copy.token)).status, 200);
      for (let i = 0; i < 4; i++) assert.equal((await exchange(ctx, copy.token)).status, 401);
      await successLanded();

      const events = await exchangeEvents();
      const ok = events.filter(e => e.status === 200);
      const refused = events.filter(e => e.status === 401);
      assert.equal(ok.length, 1, 'the successful exchange');
      assert.equal(ok[0].copyTokenId, copy.tokenId, 'the success event names the copy it spent');
      assert.equal(refused.length, 1, `four replays collapse to one event: ${JSON.stringify(refused)}`);
      assert.equal(refused[0].urlKey, WS.urlKey);
      assert.equal(refused[0].tokenId, copy.tokenId);
      assert.equal(refused[0].copyTokenId, copy.tokenId);
      assert.equal(refused[0].note, 'already_exchanged');
      for (const e of events) {
        assert.doesNotMatch(JSON.stringify(e), /127\.0\.0\.1|::1/, 'no address in the member-read log');
      }

      // The workspace's event list (what every member reads) shows it.
      const { items } = await ctx.proxyEventStore.listEvents(WS.urlKey);
      assert.ok(items.some(i => i.status === 401 && i.copyTokenId === copy.tokenId && i.note === 'already_exchanged'));
    } finally { restoreWarn(); }
  });

  test('a replay after the collapse window leaves a second event', async (t) => {
    try {
      const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
      await exchange(ctx, copy.token);
      await exchange(ctx, copy.token);
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() + EXCHANGE_REFUSAL_COLLAPSE_MS + 1000 });
      try {
        await exchange(ctx, copy.token);
      } finally { t.mock.timers.reset(); }
      assert.equal((await exchangeEvents()).filter(e => e.status === 401).length, 2);
    } finally { restoreWarn(); }
  });

  test('an expired copy and a working token sent to the exchange each leave a 401 event naming the reason', async () => {
    try {
      const expired = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
      await ctx.tokens.updateOne({ _id: expired.tokenId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      await exchange(ctx, expired.token);
      const other = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
      const ex = await exchange(ctx, other.token);
      await exchange(ctx, ex.body.token);

      const refused = (await exchangeEvents()).filter(e => e.status === 401);
      const byNote = Object.fromEntries(refused.map(e => [e.note, e]));
      assert.equal(byNote.expired?.tokenId, expired.tokenId);
      assert.ok(byNote.not_bootstrap, 'a working token presented to the exchange');
    } finally { restoreWarn(); }
  });

  test('an unknown token leaves no event, and one server log line with address and hash prefix only', async () => {
    try {
      const unknown = 'hbp_' + 'u'.repeat(43);
      const fullHash = hashHarbourToken(unknown);
      const res = await exchange(ctx, unknown);
      assert.equal(res.status, 401);
      assert.deepEqual(await exchangeEvents(), [], 'no workspace event for an unknown token');
      const lines = warnLines.filter(l => /unknown token/.test(l));
      assert.equal(lines.length, 1, `one line: ${JSON.stringify(warnLines)}`);
      assert.match(lines[0], /address=\S*127\.0\.0\.1/);
      assert.ok(lines[0].includes(`hash=${fullHash.slice(0, 8)}`), 'an 8-character hash prefix');
    } finally { restoreWarn(); }
  });

  test('no event or log line carries the token or its full hash', async () => {
    try {
      const copy = await MINTS['Copy (+proxy toggle, prompt-proxy)'](ctx);
      const ex = await exchange(ctx, copy.token);
      await exchange(ctx, copy.token);
      const unknown = 'hbp_' + 'z'.repeat(43);
      await exchange(ctx, unknown);
      await successLanded();
      const secrets = [copy.token, ex.body.token, unknown, hashHarbourToken(copy.token), hashHarbourToken(unknown)];
      const haystack = JSON.stringify(await ctx.events.find({}).toArray()) + '\n' + warnLines.join('\n');
      for (const s of secrets) assert.equal(haystack.includes(s), false, 'a token or full hash leaked');
    } finally { restoreWarn(); }
  });
});

describe('LIN-4689 — the unknown-token log is rate-limited', () => {
  test('at most `max` lines per window, then one count of what was held back', () => {
    let now = 0;
    const lines = [];
    const log = createRateLimitedLog({ windowMs: 1000, max: 3, now: () => now, warn: (l) => lines.push(l) });
    for (let i = 0; i < 10; i++) log(`line ${i}`);
    assert.deepEqual(lines, ['line 0', 'line 1', 'line 2']);
    now = 1000;
    log('line 10');
    assert.equal(lines.length, 5);
    assert.match(lines[3], /7 more unknown-token line\(s\) held back/);
    assert.equal(lines[4], 'line 10');
  });
});

describe('LIN-4689 — exchangeRefusalOf, the exchange\'s rule beside rejectionOf', () => {
  const now = new Date('2026-12-05T00:00:00Z');
  test('reasons in order', () => {
    assert.equal(exchangeRefusalOf(null, now), 'unknown');
    assert.equal(exchangeRefusalOf({ kind: 'standard' }, now), 'not_bootstrap');
    assert.equal(exchangeRefusalOf({ kind: 'bootstrap', consumed: true, expiresAt: new Date(now.getTime() - 1) }, now), 'expired');
    assert.equal(exchangeRefusalOf({ kind: 'bootstrap', consumed: true, expiresAt: null }, now), 'already_exchanged');
    assert.equal(exchangeRefusalOf({ kind: 'bootstrap', consumed: false, expiresAt: null }, now), null);
  });
});
