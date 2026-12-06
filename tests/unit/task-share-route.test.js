// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3330 — routes/task-share.js.
 *
 * The full guest request matrix (rows 1-8), the headers on every response, the
 * owner mint/list/revoke surface, and the "cache must not outlive revoke" rule.
 *
 * Run with: node --test tests/unit/task-share-route.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { createTaskShareRoutes } from '../../routes/task-share.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { TaskShareStore } from '../../lib/task-share-store.js';
import { FIXTURE_SECRETS as F } from '../fixtures/secret-scan-fixtures.js';
import { renderTaskPage } from '../../lib/render-task-page.js';
import { escapeHtml } from '../../lib/utils/html.js';
import { mintHarbourToken } from '../../lib/harbour-token-format.js';

const NOW = new Date('2026-10-08T12:00:00.000Z');
const TOKEN = 'A'.repeat(43);
const UUID = '11111111-2222-3333-4444-555555555555';

function guestModel() {
  return {
    identifier: 'LIN-50',
    title: 'Build the task page',
    issueId: UUID,
    tracker: null,
    status: 'running',
    sentence: 'Build running.',
    live: true,
    attempts: [],
    guesses: ['review'],
    brief: null,
    recap: null,
    evidence: null,
    details: null,
  };
}

function fakeStore(overrides = {}) {
  const calls = [];
  return {
    calls,
    async getByToken(token) { calls.push(['getByToken', token]); return overrides.getByToken ? overrides.getByToken(token) : null; },
    async listForTask(urlKey, identifier) { calls.push(['listForTask', urlKey, identifier]); return overrides.listForTask ? overrides.listForTask(urlKey, identifier) : []; },
    async revoke(id, scope) { calls.push(['revoke', id, scope]); return overrides.revoke ? overrides.revoke(id, scope) : null; },
    async create(args) { calls.push(['create', args]); return overrides.create ? overrides.create(args) : { token: 'T', record: { _id: 'S', createdAt: NOW } }; },
  };
}

function fakeLoader(overrides = {}) {
  const calls = { loadTaskPage: [], loadTaskState: [] };
  return {
    calls,
    async loadTaskPage(args) {
      calls.loadTaskPage.push(args);
      if (typeof overrides.loadTaskPage === 'function') return overrides.loadTaskPage(args);
      return { model: guestModel() };
    },
    async loadTaskState(args) {
      calls.loadTaskState.push(args);
      if (typeof overrides.loadTaskState === 'function') return overrides.loadTaskState(args);
      return { model: guestModel() };
    },
  };
}

const RECORD = {
  _id: 'share-1',
  tokenHash: 'hash',
  urlKey: 'acme',
  workspaceId: 'ws-1',
  ownerAccountId: 'acct-1',
  issueIdentifier: 'LIN-50',
  issueId: UUID,
  source: 'linear',
  createdAt: NOW,
  revokedAt: null,
};

async function build({ store, loader, owner = async () => ({ status: 'owner' }), access, workspaceFromUrl, maskHtml } = {}) {
  const app = express();
  app.use(express.json());
  const taskShareStore = store || fakeStore();
  const pageLoader = loader || fakeLoader();
  app.use(createTaskShareRoutes({
    taskShareStore,
    loader: pageLoader,
    workspaceFromUrl: workspaceFromUrl || ((req, res, next) => { req.workspace = { id: 'ws-1', urlKey: 'acme' }; req.session = { accountId: 'acct-1' }; next(); }),
    workspaceOwnerCheck: owner,
    guestAccess: access || (async () => ({ provider: {}, callScope: 'tok' })),
    getDeployInfo: () => ({}),
    now: () => NOW,
    ...(maskHtml ? { maskHtml } : {}),
  }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)), store: taskShareStore, loader: pageLoader };
}

async function get(base, path) {
  const res = await fetch(`${base}${path}`, { redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}

/** The one Harbour error page, with nothing of the token or refusal kind in it. */
function assertGuestNotFoundPage(text, token = TOKEN) {
  // LIN-4567: the error page sits in the public frame; its subject is the page's one h1.
  assert.match(text, /<h1>Not Found<\/h1>/);
  assert.equal((text.match(/<h1\b/g) || []).length, 1);
  assert.match(text, /class="login-button">Go back<\/a>/);
  assert.ok(!text.includes(token), 'the 404 never echoes the token');
}

describe('GET /t/:token — guest page matrix', () => {
  test('row 1: malformed token 404s with zero store and owner reads', async () => {
    const store = fakeStore();
    let ownerCalls = 0;
    const { base, close } = await build({ store, owner: async () => { ownerCalls++; return { status: 'owner' }; } });
    try {
      for (const token of ['short', '!'.repeat(43), 'A'.repeat(42), 'A'.repeat(44)]) {
        const res = await get(base, `/t/${token}`);
        assert.equal(res.status, 404);
        assertGuestNotFoundPage(res.text, token);
      }
      assert.equal(store.calls.length, 0, 'no store read for a malformed token');
      assert.equal(ownerCalls, 0);
    } finally { await close(); }
  });

  test('row 2: unknown and revoked are byte-identical 404', async () => {
    const unknown = await build({ store: fakeStore({ getByToken: async () => null }) });
    const revoked = await build({
      store: fakeStore({ getByToken: async () => ({ ...RECORD, revokedAt: NOW }) }),
    });
    try {
      const a = await get(unknown.base, `/t/${TOKEN}`);
      const b = await get(revoked.base, `/t/${TOKEN}`);
      assert.equal(a.status, 404);
      assert.equal(b.status, 404);
      assert.equal(a.text, b.text);
      assertGuestNotFoundPage(a.text);
    } finally { await unknown.close(); await revoked.close(); }
  });

  test('row 3: owner-changed is the same 404, byte-identical to malformed and unknown', async () => {
    const { base, close } = await build({
      store: fakeStore({ getByToken: async () => RECORD }),
      owner: async () => ({ status: 'not-owner' }),
    });
    const unknown = await build({ store: fakeStore({ getByToken: async () => null }) });
    try {
      const res = await get(base, `/t/${TOKEN}`);
      assert.equal(res.status, 404);
      assertGuestNotFoundPage(res.text);
      const malformed = await get(unknown.base, '/t/short');
      const other = await get(unknown.base, `/t/${TOKEN}`);
      assert.equal(res.text, malformed.text);
      assert.equal(res.text, other.text);
    } finally { await close(); await unknown.close(); }
  });

  test('row 4: a store or owner-check throw is a 503', async () => {
    const storeThrow = await build({ store: fakeStore({ getByToken: async () => { throw new Error('db down'); } }) });
    const ownerThrow = await build({ store: fakeStore({ getByToken: async () => RECORD }), owner: async () => { throw new Error('check down'); } });
    try {
      for (const { base, close } of [storeThrow, ownerThrow]) {
        const res = await get(base, `/t/${TOKEN}`);
        assert.equal(res.status, 503);
        assert.match(res.text, /available right now/);
        await close();
      }
    } catch (e) { await storeThrow.close(); await ownerThrow.close(); throw e; }
  });

  test('LIN-3648: a function-shaped owner answer fails closed to the 404, on both entry points', async () => {
    const throwing = Object.defineProperty(() => {}, 'status', { get() { throw new Error('getter'); } });
    for (const answer of [Object.assign(() => {}, { status: 'owner' }), throwing]) {
      const { base, close } = await build({ store: fakeStore({ getByToken: async () => RECORD }), owner: async () => answer });
      try {
        for (const path of [`/t/${TOKEN}`, `/t/${TOKEN}/state`]) {
          const res = await get(base, path);
          assert.equal(res.status, 404, path);
        }
      } finally { await close(); }
    }
  });

  test('LIN-3655: an object owner answer with a throwing status getter is a 503 on both entry points; a non-owner answer stays 404', async () => {
    const throwing = { get status() { throw new Error('boom'); } };
    const unavailable = await build({ store: fakeStore({ getByToken: async () => RECORD }), owner: async () => throwing });
    try {
      for (const path of [`/t/${TOKEN}`, `/t/${TOKEN}/state`]) {
        const res = await get(unavailable.base, path);
        assert.equal(res.status, 503, path);
        assert.match(res.text, /available right now/);
      }
      assert.equal(unavailable.loader.calls.loadTaskPage.length, 0, 'no page is rendered');
    } finally { await unavailable.close(); }

    const notOwner = await build({ store: fakeStore({ getByToken: async () => RECORD }), owner: async () => ({ status: 'not-owner' }) });
    try {
      assert.equal((await get(notOwner.base, `/t/${TOKEN}`)).status, 404);
    } finally { await notOwner.close(); }
  });

  test('row 5: no usable owner credential is a 503, never a stored-only page', async () => {
    const loader = fakeLoader();
    const { base, close } = await build({ store: fakeStore({ getByToken: async () => RECORD }), loader, access: async () => null });
    try {
      const res = await get(base, `/t/${TOKEN}`);
      assert.equal(res.status, 503);
      assert.equal(loader.calls.loadTaskPage.length, 0, 'the loader is never reached without a credential');
    } finally { await close(); }
  });

  test('row 6: loader unavailable is a 503', async () => {
    const { base, close } = await build({ store: fakeStore({ getByToken: async () => RECORD }), loader: fakeLoader({ loadTaskPage: async () => ({ unavailable: true }) }) });
    try {
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 503);
    } finally { await close(); }
  });

  test('row 7: loader notFound is the 404', async () => {
    const { base, close } = await build({ store: fakeStore({ getByToken: async () => RECORD }), loader: fakeLoader({ loadTaskPage: async () => ({ notFound: true }) }) });
    try {
      const res = await get(base, `/t/${TOKEN}`);
      assert.equal(res.status, 404);
      assertGuestNotFoundPage(res.text);
    } finally { await close(); }
  });

  test('row 8: ok renders the guest page — controls omitted, public frame and way back kept, state URL set', async () => {
    const { base, close, loader } = await build({ store: fakeStore({ getByToken: async () => RECORD }) });
    try {
      const res = await get(base, `/t/${TOKEN}`);
      assert.equal(res.status, 200);
      assert.match(res.text, /data-testid="task-page"/);
      // LIN-4563: a guest's page sits in the public frame: the task's title is the h1 and the tab, and no rail is drawn.
      assert.match(res.text, /<h1>Build the task page<\/h1>/);
      assert.match(res.text, /<title>Build the task page · Harbour<\/title>/);
      assert.doesNotMatch(res.text, /data-testid="frame-rail"/, 'a guest gets no rail');
      assert.match(res.text, /data-state-url="\/t\/AAAA/);
      assert.doesNotMatch(res.text, /data-testid="task-page-owner-marker"/, 'a guest gets no owner widgets');
      assert.doesNotMatch(res.text, /data-testid="task-share-create"/, 'no owner share controls');
      assert.doesNotMatch(res.text, /data-testid="run-evidence-closeout"/, 'a guest gets no close-out box');
      assert.match(res.text, /data-testid="frame-back"/, 'a way back stays for a guest');
      assert.match(res.text, /data-testid="frame-sign-in"/, 'a signed-out guest is offered Sign in');
      assert.equal(loader.calls.loadTaskPage.length, 1);
      const args = loader.calls.loadTaskPage[0];
      assert.equal(args.urlKey, 'acme');
      assert.equal(args.identifier, 'LIN-50');
    } finally { await close(); }
  });

  test('security headers are on every response, including 404 and 503', async () => {
    const cases = [
      await build({ store: fakeStore({ getByToken: async () => null }) }),
      await build({ store: fakeStore({ getByToken: async () => RECORD }), access: async () => null }),
    ];
    try {
      for (const { base, close } of cases) {
        const res = await get(base, `/t/${TOKEN}`);
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(res.headers.get('cache-control'), 'private, no-store');
        assert.equal(res.headers.get('x-robots-tag'), 'noindex');
        await close();
      }
    } catch (e) { for (const c of cases) await c.close(); throw e; }
  });
});

describe('GET /t/:token/state', () => {
  test('serves stored data only — no guestAccess, no provider; rows 1-4 identical', async () => {
    let accessCalls = 0;
    const loader = fakeLoader();
    const { base, close } = await build({ store: fakeStore({ getByToken: async () => RECORD }), loader, access: async () => { accessCalls++; return { provider: {}, callScope: 'tok' }; } });
    try {
      const res = await get(base, `/t/${TOKEN}/state`);
      assert.equal(res.status, 200);
      const body = JSON.parse(res.text);
      assert.deepEqual(Object.keys(body).sort(), ['headerHtml', 'live', 'status', 'trackHtml'], 'no verified brief/recap on a state read: no context sent (LIN-3373)');
      assert.equal(accessCalls, 0, 'the state endpoint resolves no credential');
      assert.equal(loader.calls.loadTaskState.length, 1);
      assert.equal(loader.calls.loadTaskPage.length, 0);
      // owner-changed → 404
      const changed = await build({ store: fakeStore({ getByToken: async () => RECORD }), owner: async () => ({ status: 'not-owner' }) });
      assert.equal((await get(changed.base, `/t/${TOKEN}/state`)).status, 404);
      await changed.close();
      // malformed → 404
      assert.equal((await get(base, '/t/short/state')).status, 404);
    } finally { await close(); }
  });
});

describe('owner management surface', () => {
  test('create returns a path (not a hash) and 201', async () => {
    const store = fakeStore({ create: async () => ({ token: 'NEWTOKEN', record: { _id: 'S9', createdAt: NOW } }) });
    const { base, close } = await build({ store });
    try {
      const res = await fetch(`${base}/workspace/acme/api/task/LIN-50/share`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ issueId: UUID, source: 'linear' }),
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.path, '/t/NEWTOKEN');
      assert.equal(body.id, 'S9');
      assert.ok(!JSON.stringify(body).includes('hash'));
      assert.equal(store.calls.find(c => c[0] === 'create')[1].issueIdentifier, 'LIN-50');
    } finally { await close(); }
  });

  test('signed-out is refused (no accountId) without a store call', async () => {
    const store = fakeStore();
    const { base, close } = await build({
      store,
      workspaceFromUrl: (req, res, next) => { req.workspace = { id: 'ws-1', urlKey: 'acme' }; req.session = {}; next(); },
    });
    try {
      const res = await fetch(`${base}/workspace/acme/api/task/LIN-50/share`, { method: 'POST' });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'GRANT_OWNERLESS');
      assert.equal(store.calls.length, 0);
    } finally { await close(); }
  });

  test('non-owner is refused 403', async () => {
    const { base, close } = await build({ owner: async () => ({ status: 'not-owner' }) });
    try {
      const res = await fetch(`${base}/workspace/acme/api/task/LIN-50/shares`);
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'GRANT_OWNER_ONLY');
    } finally { await close(); }
  });

  test('list returns the projection only', async () => {
    // LIN-4676: the list goes through the route's one projection (shareItem): a stray field never leaves, and
    // `expired` is the guest gate's verdict at the route's clock.
    const store = fakeStore({ listForTask: async () => ([{ id: 'a', createdAt: NOW, revokedAt: null, tokenHash: 'leak' }]) });
    const { base, close } = await build({ store });
    try {
      const res = await fetch(`${base}/workspace/acme/api/task/LIN-50/shares`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { shares: [{ id: 'a', createdAt: NOW.toISOString(), revokedAt: null, expiresAt: null, expired: false }] });
    } finally { await close(); }
  });

  test('revoke: unknown 404, repeat 200 unchanged', async () => {
    const revoked = { _id: 's1', createdAt: NOW, revokedAt: NOW };
    const store = fakeStore({ revoke: async (id) => (id === 's1' ? revoked : null) });
    const { base, close } = await build({ store });
    try {
      const ok = await fetch(`${base}/workspace/acme/api/task/LIN-50/shares/s1/revoke`, { method: 'POST' });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { success: true, share: { id: 's1', createdAt: NOW.toISOString(), revokedAt: NOW.toISOString(), expiresAt: null, expired: false } });
      const missing = await fetch(`${base}/workspace/acme/api/task/LIN-50/shares/nope/revoke`, { method: 'POST' });
      assert.equal(missing.status, 404);
    } finally { await close(); }
  });

  test('a malformed identifier is a 404 with no store call', async () => {
    const store = fakeStore();
    const { base, close } = await build({ store });
    try {
      const res = await fetch(`${base}/workspace/acme/api/task/${encodeURIComponent('bad id!')}/shares`);
      assert.equal(res.status, 404);
      assert.equal(store.calls.length, 0);
    } finally { await close(); }
  });
});

describe('the loader cache', () => {
  test('serves a second guest from cache within the window (one tracker read)', async () => {
    const loader = fakeLoader();
    const { base, close } = await build({ store: fakeStore({ getByToken: async () => RECORD }), loader });
    try {
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 200);
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 200);
      assert.equal(loader.calls.loadTaskPage.length, 1, 'the second request was served from cache');
    } finally { await close(); }
  });

  test('a revoke between two requests still 404s — the cache is only reached after the auth checks', async () => {
    // The store returns the record on the first call, then a revoked record.
    let n = 0;
    const store = fakeStore({ getByToken: async () => (n++ === 0 ? RECORD : { ...RECORD, revokedAt: NOW }) });
    const loader = fakeLoader();
    const { base, close } = await build({ store, loader });
    try {
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 200);
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 404);
      assert.equal(loader.calls.loadTaskPage.length, 1, 'no cache entry outlived the revoke');
    } finally { await close(); }
  });

  test('failures are never cached', async () => {
    let calls = 0;
    const loader = fakeLoader({ loadTaskPage: async () => { calls++; return calls === 1 ? { unavailable: true } : { model: guestModel() }; } });
    const { base, close } = await build({ store: fakeStore({ getByToken: async () => RECORD }), loader });
    try {
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 503);
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 200);
      assert.equal(calls, 2, 'the failed load was not cached');
    } finally { await close(); }
  });
});

describe('TaskShareStore integration on the owner surface', () => {
  test('create → list → revoke → list over a real store', async () => {
    const collection = createMockCollection();
    const store = new TaskShareStore({ collection, now: () => NOW });
    const { base, close } = await build({ store });
    try {
      const created = await fetch(`${base}/workspace/acme/api/task/LIN-50/share`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      const { id, path } = await created.json();
      assert.match(path, /^\/t\/[A-Za-z0-9_-]{43}$/);
      const list = await (await fetch(`${base}/workspace/acme/api/task/LIN-50/shares`)).json();
      assert.equal(list.shares.length, 1);
      assert.ok(!JSON.stringify(list).includes(path.slice(3)));
      const revoke = await fetch(`${base}/workspace/acme/api/task/LIN-50/shares/${id}/revoke`, { method: 'POST' });
      assert.equal(revoke.status, 200);
      const after = await (await fetch(`${base}/workspace/acme/api/task/LIN-50/shares`)).json();
      assert.ok(after.shares[0].revokedAt);
    } finally { await close(); }
  });
});

describe('render-time secret masking (LIN-3389)', () => {
  const ASSIGN = `api_key = "${F.genericSecretValue}"`;
  const withRecord = () => fakeStore({ getByToken: async () => ({ ...RECORD, tokenHash: 'abcdef0123456789'.repeat(4) }) });

  function secretModel(secret) {
    return {
      ...guestModel(),
      description: `desc ${secret}`,
      comments: [{ author: 'a', body: `comment ${secret}`, createdAt: NOW.toISOString() }],
    };
  }

  async function withLogs(fn) {
    const lines = [];
    const orig = console.warn;
    console.warn = (...a) => lines.push(a.join(' '));
    try { await fn(lines); } finally { console.warn = orig; }
  }

  test('secrets planted in description and comment are masked; entity-encoded too', async () => {
    for (const secret of [F.githubPat, ASSIGN, F.awsAccessKey]) {
      const { base, close } = await build({
        store: withRecord(),
        loader: fakeLoader({ loadTaskPage: async () => ({ model: secretModel(secret) }) }),
      });
      try {
        await withLogs(async () => {
          const res = await get(base, `/t/${TOKEN}`);
          assert.equal(res.status, 200);
          assert.ok(res.text.includes('[redacted]'));
          assert.ok(!res.text.includes(F.githubPat) && !res.text.includes(F.genericSecretValue) && !res.text.includes(F.awsAccessKey.slice(4)));
          assert.equal((res.text.match(/\[redacted\]/g) || []).length >= 2, true, 'description and comment');
        });
      } finally { await close(); }
    }
  });

  test('Railway-incident types (Resend key, Mongo URI) are masked and logged by rule id only (LIN-3780)', async () => {
    const { base, close } = await build({
      store: withRecord(),
      loader: fakeLoader({ loadTaskPage: async () => ({ model: secretModel(`${F.resendApiKey} ${F.mongodbUri}`) }) }),
    });
    try {
      await withLogs(async (lines) => {
        const res = await get(base, `/t/${TOKEN}`);
        assert.equal(res.status, 200);
        assert.ok(res.text.includes('[redacted]'));
        assert.ok(!res.text.includes(F.resendApiKey) && !res.text.includes('Zx9Qm4Tk7Wp2Rv8Bn5'));
        const log = lines.join('\n');
        assert.ok(log.includes('resend-api-key') && log.includes('mongodb-uri-credentials'), log);
        assert.ok(!log.includes(F.resendApiKey) && !log.includes('Zx9Qm4Tk7Wp2Rv8Bn5'));
      });
    } finally { await close(); }
  });

  test('secrets in an agent (stage-session) message and an evidence row are masked', async () => {
    const startedAt = NOW.toISOString();
    const model = {
      ...guestModel(),
      stages: [{
        id: 'l1', kind: 'review', label: 'review', state: 'done', open: true, attempts: 1,
        startedAt, durationMs: 1000,
        attempts: [{ state: 'done', message: `agent ${F.githubPat}`, endedAt: startedAt, links: [], loopId: 'l1' }],
        checkIns: [],
      }],
      // LIN-4527: the review ledger's raw section is no longer shown on the box; the evidence row that still carries free
      // text (the blind read's reason, LIN-4520 finding-ba76decd retired the review's CI line) carries the second secret.
      evidence: {
        state: { pr: null },
        ledger: { ledger: { present: false, empty: false, raw: null } },
        evidence: { checked: { blindRead: { verdict: 'same', reason: `ci ${F.awsAccessKey}`, at: null } } },
      },
    };
    const { base, close } = await build({
      store: withRecord(),
      loader: fakeLoader({ loadTaskPage: async () => ({ model }) }),
    });
    try {
      await withLogs(async () => {
        const res = await get(base, `/t/${TOKEN}`);
        assert.equal(res.status, 200);
        assert.ok((res.text.match(/\[redacted\]/g) || []).length >= 2, 'agent message and blind-read reason both redacted');
        assert.ok(!res.text.includes(F.githubPat), 'agent message secret reached the body');
        assert.ok(!res.text.includes(F.awsAccessKey), 'CI line secret reached the body');
      });
    } finally { await close(); }
  });

  test('a minted Harbour token planted bare in description and comment is masked on the rendered page (LIN-3795)', async () => {
    for (const kind of ['proxy', 'dispatch', 'feedback']) {
      // The token keeps its prefix and 43-char base64url shape, so the redaction matches it as a real one. Its last 4
      // characters are fixed, not random: a random 4-char tail can occur in page text by chance, which made this check
      // flaky (LIN-3795). The page is fixed too, so the 4-char tail check below is deterministic.
      const minted = mintHarbourToken(kind).slice(0, -4) + 'Tq7w';
      const { base, close } = await build({
        store: withRecord(),
        loader: fakeLoader({ loadTaskPage: async () => ({ model: secretModel(minted) }) }),
      });
      try {
        await withLogs(async () => {
          const res = await get(base, `/t/${TOKEN}`);
          assert.equal(res.status, 200);
          assert.ok(!res.text.includes(minted), `${kind} token reached the body`);
          assert.ok(!res.text.includes(minted.slice(-4)), `${kind} token tail reached the body`);
          assert.ok((res.text.match(/\[redacted\]/g) || []).length >= 2, 'description and comment');
        });
      } finally { await close(); }
    }
  });

  test('a share token that starts hb?_ keeps its own data-state-url (LIN-3795)', async () => {
    const shareToken = 'hbd_' + randomBytes(32).toString('base64url').slice(0, 39);
    assert.equal(shareToken.length, 43);
    const { base, close } = await build({ store: withRecord() });
    try {
      await withLogs(async () => {
        const res = await get(base, `/t/${shareToken}`);
        assert.equal(res.status, 200);
        assert.ok(res.text.includes(`data-state-url="/t/${shareToken}/state"`),
          'masking the share token would break the page polling its own state');
      });
    } finally { await close(); }
  });

  test('the guest page has exactly one inline <script> (masker skips script bodies)', () => {
    const html = renderTaskPage(guestModel(), {
      viewer: 'guest', urlKey: 'acme', binding: {}, stateUrl: '/s', now: NOW,
      pageOptions: { deployInfo: {}, workspaces: [], featureFlags: {}, openRouterSource: null },
    });
    const inline = (html.match(/<script\b(?![^>]*\bsrc=)[^>]*>/gi) || []);
    // LIN-3855: a page that loads /common.js also carries the static harness list (`__HARNESS_MODELS__`)
    // and the one data loader it reads through. None of the three carries runtime text, so the masker still
    // skips them all; a new inline script or embeddedData with runtime text would force a masking decision.
    assert.equal(inline.length, 3,
      'maskSecretsInHtml skips <script> bodies because the inline scripts are the static theme pre-paint, the static data loader and the static harness list (lib/model-routing-harnesses.js); a new inline script or embeddedData carrying runtime text forces a masking decision');
    assert.equal(inline.filter(t => /type="application\/json"/.test(t)).length, 1, 'the one data block is the static harness list');
  });

  test('a clean page is byte-identical to the unmasked render', async () => {
    const model = { ...guestModel(), description: 'plain text &amp; api_key = "short"', brief: { body: 'hello', generatedAt: NOW.toISOString() } };
    const { base, close } = await build({
      store: withRecord(),
      loader: fakeLoader({ loadTaskPage: async () => ({ model }) }),
    });
    try {
      const res = await get(base, `/t/${TOKEN}`);
      const expected = renderTaskPage(model, {
        viewer: 'guest', urlKey: 'acme', binding: { source: 'linear' }, stateUrl: `/t/${TOKEN}/state`, now: NOW,
        pageOptions: { deployInfo: {}, workspaces: [], featureFlags: {}, openRouterSource: null },
      });
      assert.equal(res.text, expected);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('x-robots-tag'), 'noindex');
    } finally { await close(); }
  });

  test('LIN-3975: /state carries no context fragment, so a secret in the description reaches the page only; the page masks it', async () => {
    // LIN-4537: the brief this once planted the secret in is retired; the description is the page-only text now.
    const model = {
      ...guestModel(),
      description: `desc ${F.githubPat}`,
      attempts: [],
    };
    const { base, close } = await build({
      store: withRecord(),
      loader: fakeLoader({
        loadTaskPage: async () => ({ model }),
        loadTaskState: async () => ({ model }),
      }),
    });
    try {
      await withLogs(async () => {
        const stateRes = await get(base, `/t/${TOKEN}/state`);
        const state = JSON.parse(stateRes.text);
        assert.ok(!stateRes.text.includes(F.githubPat));
        assert.equal('contextHtml' in state, false, 'a poll never repaints a context fragment');
        assert.equal('contextSig' in state, false);
        const page = await get(base, `/t/${TOKEN}`);
        assert.ok(!page.text.includes(F.githubPat), 'the guest page masks the description it renders');
        assert.ok(page.text.includes('[redacted]'));
      });
    } finally { await close(); }
  });

  test('/state masks trackHtml and headerHtml via the injected masker', async () => {
    const seen = [];
    const { base, close } = await build({
      store: withRecord(),
      maskHtml: (html) => { seen.push(html); return { html: html + '<!--m-->', hits: [] }; },
    });
    try {
      const state = JSON.parse((await get(base, `/t/${TOKEN}/state`)).text);
      assert.ok(state.headerHtml.endsWith('<!--m-->'));
      assert.ok(state.trackHtml.endsWith('<!--m-->'));
      assert.equal(seen.length, 2);
    } finally { await close(); }
  });

  test('log line has rule ids and an 8-hex hash prefix only, throttled per surface', async () => {
    const hash = 'abcdef0123456789'.repeat(4);
    const { base, close } = await build({
      store: withRecord(),
      loader: fakeLoader({ loadTaskPage: async () => ({ model: secretModel(F.githubPat) }) }),
    });
    try {
      await withLogs(async (lines) => {
        await get(base, `/t/${TOKEN}`);
        await get(base, `/t/${TOKEN}`);
        const masked = lines.filter(l => l.startsWith('Task share masked:'));
        assert.equal(masked.length, 1, 'throttled to one line per window');
        assert.match(masked[0], /patterns=github-pat tokenHash=abcdef01 surface=page$/);
        const all = lines.join('\n');
        assert.ok(!all.includes(F.githubPat) && !all.includes(hash) && !all.includes(TOKEN));
      });
    } finally { await close(); }
  });

  test('a masker throw fails closed: 503 on the page and on /state', async () => {
    const { base, close } = await build({
      store: withRecord(),
      maskHtml: () => { throw new Error('boom'); },
    });
    const orig = console.error;
    console.error = () => {};
    try {
      const page = await get(base, `/t/${TOKEN}`);
      assert.equal(page.status, 503);
      assert.ok(!page.text.includes('Build the task page'));
      const state = await get(base, `/t/${TOKEN}/state`);
      assert.equal(state.status, 503);
    } finally { console.error = orig; await close(); }
  });
});
