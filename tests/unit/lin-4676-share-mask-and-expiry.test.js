// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4676 — Jira text gets past the /t/ secret masker, and share links never expire.
 *
 * 1. The masker core (`secretRangesIn`, lib/mask-secrets.js) also scans the text the way a reader sees it once markdown is
 *    rendered (backslash escapes dropped), and maps each hit back over the original, backslashes included.
 * 2. The three guest responses (`/t/:token`, `/state`, `/timeline`) mask a secret that went through the real Jira reader
 *    (`adfToMarkdown`, which escapes every `_`).
 * 3. Every share link, whatever the provider, is stamped `expiresAt` 30 days after it is made (John's answer to
 *    question-0faaca68, decision-c559db80) and from then on answers the revoked link's 404 byte for byte on all three
 *    surfaces; a row made before LIN-4676 has no stamp and keeps serving until the backfill.
 * 4. The owner's list words an expired row and offers no Revoke on it (the client helpers; the e2e row is in
 *    tests/e2e/task-share.spec.js).
 * 5. The one-off backfill stamps every unrevoked, unstamped row, writes nothing on a dry run, and is idempotent.
 *
 * Synthetic secrets only (tests/fixtures/secret-scan-fixtures.js), built at run time.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { secretRangesIn, maskSecretsInText, MASK } from '../../lib/mask-secrets.js';
import { maskSecretsInHtml } from '../../lib/mask-secrets-in-html.js';
import { findSecretMatches } from '../../lib/secret-scan.js';
import { adfToMarkdown } from '../../lib/providers/jira/adf.js';
import { markdownEscapeRegex } from '../../lib/utils/markdown-escapes.js';
import { createTaskShareRoutes } from '../../routes/task-share.js';
import { TaskShareStore, TASK_SHARE_TTL_MS, isTaskShareExpired } from '../../lib/task-share-store.js';
import { taskTimeline } from '../../lib/task-timeline.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { FIXTURE_SECRETS as F } from '../fixtures/secret-scan-fixtures.js';
import { shareRowState, shareExpiryWords } from '../../public/task-page.js';
import { backfillTaskShareExpiry } from '../../scripts/backfill-task-share-expiry-lin4676.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-04T12:00:00.000Z');
const TOKEN = 'A'.repeat(43);
const UUID = '11111111-2222-3333-4444-555555555555';

// The ticket's shapes, plus the env-style and Stripe shapes the research also reproduced.
const SHAPES = {
  'ghp_': F.githubPat,
  'github_pat_': F.githubFineGrainedPat,
  're_': F.resendApiKey,
  'hbp_': F.bootstrapToken,
  'lin_api_': F.linearApiKey,
  'DB_PASSWORD=': ['DB_PASSWORD=', 'aB3dE5gH7jK9mN1pQ3sT'].join(''),
  'sk_live_': F.stripeKey,
};

/** A one-paragraph ADF document, as Jira returns a description or a comment body. */
function adf(text) {
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

/** `secret` as Jira's reader hands it to Harbour. */
const jira = (secret) => adfToMarkdown(adf(secret));

/** The characters of `secret` with no markup: what a reader of the rendered markdown would read. */
const visible = (s) => s.replace(markdownEscapeRegex(), '$1');

describe('1. the masker core scans the text as a reader sees it', () => {
  test('the premise: Jira escapes each shape and the raw scan alone misses it', () => {
    for (const [shape, secret] of Object.entries(SHAPES)) {
      const md = jira(secret);
      assert.notEqual(md, secret, `${shape}: Jira escapes it`);
      assert.ok(md.includes('\\_'), `${shape}: an escaped underscore`);
      assert.equal(findSecretMatches(md).length, 0, `${shape}: the raw scan does not match the escaped form`);
    }
  });

  test('each shape, escaped by the real adfToMarkdown, is masked in full in text and in HTML', () => {
    for (const [shape, secret] of Object.entries(SHAPES)) {
      const md = jira(`before ${secret} after`);
      const text = maskSecretsInText(md);
      assert.equal(text.text, `before ${MASK} after`, `${shape}: plain text`);
      assert.ok(text.hits.length > 0, shape);
      const html = maskSecretsInHtml(`<div data-md="1">${md}</div>`);
      assert.equal(html.html, `<div data-md="1">before ${MASK} after</div>`, `${shape}: HTML`);
    }
  });

  test('the span covers the backslashes exactly: at the start, at the end, two secrets, escaped beside plain', () => {
    const a = jira(F.githubPat);
    assert.deepEqual(maskSecretsInText(a).text, MASK, 'a secret that is the whole text');
    const atEnd = jira(`x ${F.linearApiKey}`);
    assert.equal(maskSecretsInText(atEnd).text, `x ${MASK}`, 'nothing of the tail is left');
    const two = jira(`${F.githubPat} and ${F.resendApiKey}.`);
    assert.equal(maskSecretsInText(two).text, `${MASK} and ${MASK}.`);
    const mixed = `${F.linearApiKey} then ${jira(F.githubPat)} end`;
    assert.equal(maskSecretsInText(mixed).text, `${MASK} then ${MASK} end`, 'a plain secret beside an escaped one');
    const ranges = secretRangesIn(jira(`ok ${F.githubPat}`));
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].start, 3, 'starts on the secret, not a character before');
    assert.equal(ranges[0].end, jira(`ok ${F.githubPat}`).length, 'ends on its last character, not one short');
  });

  test('an escaped backslash is not an escape of what follows (\\\\_ reads as \\ then a plain _)', () => {
    // `ghp\\_…`: a renderer shows `ghp\_…`, which is not a token shape; the masker must not invent one.
    const text = `ghp\\\\_${F.githubPat.slice(4)}`;
    assert.equal(visible(text), `ghp\\_${F.githubPat.slice(4)}`);
    assert.deepEqual(findSecretMatches(visible(text)), [], 'what the reader sees holds no token');
    assert.deepEqual(secretRangesIn(text), []);
  });

  test('a text with no backslash returns exactly the raw scan (the clean-page golden stays byte-identical)', () => {
    for (const text of [`plain ${F.githubPat} text`, 'nothing here at all', `${F.awsAccessKey} and api_key = "${F.genericSecretValue}"`]) {
      const raw = findSecretMatches(text).filter(m => m.length > 0).map(m => ({ start: m.index, end: m.index + m.length, ruleId: m.ruleId }));
      assert.deepEqual(secretRangesIn(text), raw, text);
    }
  });

  test('ordinary markdown escapes with no secret come back as the same string', () => {
    const text = jira('a_b_c *not bold* [not a link] `tick` ~tilde~ back\\slash snake_case_name');
    assert.ok(text.includes('\\'), 'the text is full of escapes');
    const out = maskSecretsInText(text);
    assert.equal(out.text, text);
    assert.deepEqual(out.hits, []);
    const html = `<p>${text}</p>`;
    assert.equal(maskSecretsInHtml(html).html, html);
  });

  test('a secret already found by the raw scan is listed once, not twice', () => {
    const text = `${F.linearApiKey} plus a\\_b`;
    assert.deepEqual(secretRangesIn(text), secretRangesIn(F.linearApiKey));
  });
});

// ── The guest routes ──────────────────────────────────────────────────────────────────────────────────────────────

function guestModel(extra = {}) {
  return {
    identifier: 'JIRA-50', title: 'A Jira task', issueId: UUID, tracker: null, status: 'running', sentence: 'Build running.',
    live: true, attempts: [], stages: [], guesses: [], brief: null, recap: null, evidence: null, details: null, ...extra,
  };
}

const RECORD = {
  _id: 'share-1', tokenHash: 'abcdef0123456789'.repeat(4), urlKey: 'acme', workspaceId: 'jira:acct', ownerAccountId: 'acct-1',
  issueIdentifier: 'JIRA-50', issueId: UUID, source: 'jira', createdAt: NOW, revokedAt: null,
};

async function serve({ store, loader, timelineFragment = null, workspace = { id: 'ws-1', urlKey: 'acme' }, now = () => NOW }) {
  const app = express();
  app.use(express.json());
  app.use(createTaskShareRoutes({
    taskShareStore: store,
    loader: loader || { async loadTaskPage() { return { model: guestModel() }; }, async loadTaskState() { return { model: guestModel() }; } },
    workspaceFromUrl: (req, res, next) => { req.workspace = workspace; req.session = { accountId: 'acct-1' }; next(); },
    workspaceOwnerCheck: async () => ({ status: 'owner' }),
    guestAccess: async () => ({ provider: {}, callScope: 'tok' }),
    getDeployInfo: () => ({}),
    now,
    timelineFragment,
  }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) };
}

async function get(base, path) {
  const res = await fetch(`${base}${path}`, { redirect: 'manual' });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

async function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

/** A timeline whose one step name carries `text` (a step kind the renderer writes as its words). */
function timelineWith(text) {
  const at = (m) => new Date(NOW.getTime() - 60 * 60 * 1000 + m * 60 * 1000).toISOString();
  return taskTimeline({
    steps: [{
      stepId: 's1', kind: `note ${text}`, dispatchedAt: at(0), harness: 'claude-code', model: 'm', effort: 'high', costUsd: null,
      durationMs: 5 * 60 * 1000, telemetry: false, incomplete: false,
      dispatches: [{ itemId: 's1', kind: 'note', dispatchedAt: at(0), followUpTo: null, byModel: [], requests: 0, costUsd: null, firstRequestAt: null, lastRequestAt: null, model: 'm' }],
    }],
    now: NOW.toISOString(),
  });
}

describe('2. the three guest responses mask a Jira-escaped secret', () => {
  test('/t/:token (description and comment), /state (sentence) and /timeline (a step name): no secret in any response', async () => {
    for (const [shape, secret] of Object.entries(SHAPES)) {
      const md = jira(secret);
      const model = guestModel({
        description: adfToMarkdown(adf(`Pasted from a colleague: ${secret}`)),
        comments: [{ author: 'a', body: adfToMarkdown(adf(`try ${secret}`)), createdAt: NOW.toISOString() }],
        sentence: `Waiting on ${md}`,
      });
      const loader = { async loadTaskPage() { return { model }; }, async loadTaskState() { return { model, taskState: { state: 'running' } }; } };
      const timelineFragment = { async read() { return timelineWith(md); } };
      const { base, close } = await serve({ store: { async getByToken() { return RECORD; } }, loader, timelineFragment });
      try {
        await quietly(async () => {
          const page = await get(base, `/t/${TOKEN}`);
          const state = await get(base, `/t/${TOKEN}/state`);
          const timeline = await get(base, `/t/${TOKEN}/timeline`);
          for (const [where, res] of [['page', page], ['state', state], ['timeline', timeline]]) {
            assert.equal(res.status, 200, `${shape} ${where}`);
            const body = where === 'page' ? res.text : JSON.stringify(JSON.parse(res.text));
            const tail = secret.slice(-12);
            assert.ok(!body.includes(tail), `${shape}: the secret's tail reached ${where}`);
            assert.ok(!res.text.includes(md) && !res.text.includes(secret), `${shape}: the secret reached ${where}`);
            assert.ok(res.text.includes(MASK), `${shape}: ${where} carries the mask`);
          }
          assert.ok((page.text.match(/\[redacted\]/g) || []).length >= 2, `${shape}: description and comment`);
        });
      } finally { await close(); }
    }
  });
});

// ── Expiry ────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('3a. the store stamps every link with the one lifetime', () => {
  test('create stores createdAt + 30 days, and the caller cannot choose otherwise; the list returns expiresAt, null on an old row', async () => {
    const collection = createMockCollection();
    let clock = NOW;
    const store = new TaskShareStore({ collection, now: () => clock });
    assert.equal(TASK_SHARE_TTL_MS, 30 * DAY_MS);
    const stamped = await store.create({ urlKey: 'acme', ownerAccountId: 'a', issueIdentifier: 'JIRA-1' });
    assert.equal(stamped.record.expiresAt.getTime(), NOW.getTime() + 30 * DAY_MS);
    clock = new Date(NOW.getTime() + 1000);
    const asked = await store.create({ urlKey: 'acme', ownerAccountId: 'a', issueIdentifier: 'JIRA-1', ttlMs: null, expiresAt: null });
    assert.equal(asked.record.expiresAt.getTime(), clock.getTime() + 30 * DAY_MS, 'extra input is ignored');
    // A row made before LIN-4676: no `expiresAt` key at all.
    await collection.insertOne({ _id: 'old', tokenHash: 'h', urlKey: 'acme', issueIdentifier: 'JIRA-1', createdAt: new Date(NOW.getTime() + 2000), revokedAt: null });
    const list = await store.listForTask('acme', 'JIRA-1');
    for (const r of list) assert.deepEqual(Object.keys(r).sort(), ['createdAt', 'expiresAt', 'id', 'revokedAt']);
    assert.deepEqual(list.map(r => r.id), ['old', asked.record._id, stamped.record._id]);
    assert.equal(list[0].expiresAt, null);
    assert.equal(list[2].expiresAt.getTime(), NOW.getTime() + 30 * DAY_MS);
  });

  test('isTaskShareExpired: at the instant is expired, before is not, absent never, unreadable fails closed', () => {
    const at = new Date(NOW.getTime() + DAY_MS);
    assert.equal(isTaskShareExpired({ expiresAt: at }, new Date(at.getTime() - 1)), false);
    assert.equal(isTaskShareExpired({ expiresAt: at }, at), true);
    assert.equal(isTaskShareExpired({ expiresAt: at.toISOString() }, new Date(at.getTime() + 1)), true);
    assert.equal(isTaskShareExpired({}, NOW), false);
    assert.equal(isTaskShareExpired({ expiresAt: null }, NOW), false);
    assert.equal(isTaskShareExpired({ expiresAt: 'not a date' }, NOW), true);
  });
});

describe('3b. every link expires through the real route, whatever the provider', () => {
  const WORKSPACES = {
    jira: { id: 'jira:acct', urlKey: 'acme', provider: 'jira' },
    linear: { id: UUID, urlKey: 'acme', provider: 'linear' },
    github: { id: 'github:org', urlKey: 'acme', provider: 'github' },
    local: { id: UUID, urlKey: 'acme', provider: 'local' },
    legacy: { id: UUID, urlKey: 'acme' },
  };

  async function mint({ workspace, query = '', body = {} }) {
    const collection = createMockCollection();
    let clock = NOW;
    const now = () => clock;
    const store = new TaskShareStore({ collection, now });
    const timelineFragment = { async read() { return timelineWith('quiet'); } };
    const app = await serve({ store, workspace, now, timelineFragment });
    const res = await fetch(`${app.base}/workspace/acme/api/task/JIRA-50/share${query}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 201);
    const created = await res.json();
    return { ...app, created, collection, setClock: (d) => { clock = d; } };
  }

  /** Each guest surface's status and exact body. */
  async function surfaces(base, token) {
    const out = {};
    for (const path of ['', '/state', '/timeline']) {
      const r = await get(base, `${token}${path}`);
      out[path || 'page'] = { status: r.status, text: r.text };
    }
    return out;
  }

  test('each provider\'s link: 200 before expiresAt, then the revoked link\'s exact 404 on all three surfaces', async () => {
    // The revoked twin: the same row, revoked, read at the same moment.
    const revokedStore = { async getByToken() { return { ...RECORD, revokedAt: NOW }; } };
    const revoked = await serve({ store: revokedStore, timelineFragment: { async read() { return timelineWith('quiet'); } } });
    try {
      const gone = await surfaces(revoked.base, `/t/${TOKEN}`);
      for (const [name, workspace] of Object.entries(WORKSPACES)) {
        const app = await mint({ workspace, query: '?source=linear' });
        try {
          const expiresAt = new Date(app.created.expiresAt);
          assert.equal(expiresAt.getTime(), NOW.getTime() + TASK_SHARE_TTL_MS, `${name}: the create response says when`);
          app.setClock(new Date(expiresAt.getTime() - 1));
          const before = await surfaces(app.base, app.created.path);
          for (const [k, v] of Object.entries(before)) assert.equal(v.status, 200, `${name} before: ${k}`);
          const listedLive = await (await fetch(`${app.base}/workspace/acme/api/task/JIRA-50/shares`)).json();
          assert.equal(listedLive.shares[0].expired, false, `${name}: the list says live while the gate serves`);
          for (const at of [expiresAt, new Date(expiresAt.getTime() + DAY_MS)]) {
            app.setClock(at);
            const after = await surfaces(app.base, app.created.path);
            for (const k of ['page', '/state', '/timeline']) {
              assert.equal(after[k].status, 404, `${name} ${at.toISOString()} ${k}`);
              assert.equal(after[k].text, gone[k].text, `${name} ${k}: byte-identical to a revoked link`);
            }
          }
          // The row is kept, and the owner's list reads its expiry.
          assert.equal((await app.collection.find({}).toArray()).length, 1, `${name}: no delete`);
          const list = await (await fetch(`${app.base}/workspace/acme/api/task/JIRA-50/shares`)).json();
          assert.equal(new Date(list.shares[0].expiresAt).getTime(), expiresAt.getTime());
          assert.equal(list.shares[0].revokedAt, null, 'an expired link is not a revoked one');
          assert.equal(list.shares[0].expired, true, `${name}: the list says expired once the gate 404s`);
        } finally { await app.close(); }
      }
    } finally { await revoked.close(); }
  });

  test('nothing a client sends changes the lifetime', async () => {
    for (const opts of [{ query: '?source=jira' }, { body: { source: 'linear', ttlMs: 10 * 365 * DAY_MS, expiresAt: null } }, {}]) {
      const app = await mint({ workspace: WORKSPACES.linear, ...opts });
      try {
        assert.equal(new Date(app.created.expiresAt).getTime(), NOW.getTime() + TASK_SHARE_TTL_MS, JSON.stringify(opts));
      } finally { await app.close(); }
    }
  });

  test('a row made before LIN-4676, with no expiresAt, still serves (until the backfill stamps it)', async () => {
    const { base, close } = await serve({ store: { async getByToken() { return { ...RECORD }; } }, now: () => new Date(NOW.getTime() + 400 * DAY_MS) });
    try {
      assert.equal((await get(base, `/t/${TOKEN}`)).status, 200);
    } finally { await close(); }
  });
});

describe('4. the owner list words an expired row', () => {
  const live = { id: 'a', createdAt: NOW.toISOString(), revokedAt: null, expiresAt: new Date(NOW.getTime() + DAY_MS).toISOString() };
  test('shareRowState: revoked wins, then the server\'s expired verdict, else live; the browser\'s clock is never read', () => {
    assert.equal(shareRowState({ ...live, expired: false }), 'live');
    assert.equal(shareRowState({ ...live, expiresAt: null, expired: false }), 'live');
    assert.equal(shareRowState({ ...live, expired: true }), 'expired');
    assert.equal(shareRowState({ ...live, revokedAt: NOW.toISOString(), expired: true }), 'revoked');
    const pastButLive = { ...live, expiresAt: new Date(NOW.getTime() - 10 * DAY_MS).toISOString(), expired: false };
    assert.equal(shareRowState(pastButLive), 'live', 'a skewed browser clock cannot word a link the gate still serves');
  });
  test('shareExpiryWords: the date for a link that expires, nothing for one that does not', () => {
    assert.equal(shareExpiryWords(live), ' · expires 2026-12-05');
    assert.equal(shareExpiryWords({ ...live, expiresAt: null }), '');
  });
});

// ── The backfill ──────────────────────────────────────────────────────────────────────────────────────────────────

describe('5. the backfill stamps every unrevoked, unstamped row', () => {
  const harness = createMangoTmpdir('lin-4676-backfill-');
  before(() => harness.connect());
  after(() => harness.close());
  const silent = { log() {} };

  async function seed() {
    const db = harness.freshDb();
    const shares = db.collection('task_share_links');
    const base = { tokenHash: 'h', ownerAccountId: 'a', issueIdentifier: 'X-1', issueId: null, createdAt: new Date('2026-01-01') };
    const rows = [
      { _id: 'jira', urlKey: 'j1', workspaceId: 'jira:acct', source: 'jira', revokedAt: null },
      { _id: 'linear', urlKey: 'lin', workspaceId: UUID, source: 'linear', revokedAt: null },
      { _id: 'github', urlKey: 'gh', workspaceId: 'github:org', source: 'github', revokedAt: null },
      { _id: 'no-source', urlKey: 'lin', workspaceId: UUID, source: null, revokedAt: null },
      { _id: 'no-revoked-key', urlKey: 'j1', workspaceId: 'jira:acct', source: 'jira' },
      { _id: 'revoked', urlKey: 'j1', workspaceId: 'jira:acct', source: 'jira', revokedAt: new Date('2026-02-01') },
      { _id: 'stamped', urlKey: 'j1', workspaceId: 'jira:acct', source: 'jira', revokedAt: null, expiresAt: new Date('2026-12-10') },
    ];
    for (const r of rows) await shares.insertOne({ ...base, ...r });
    return shares;
  }

  const STAMPED = ['github', 'jira', 'linear', 'no-revoked-key', 'no-source'];

  test('dry run writes nothing and counts what it would stamp', async () => {
    const shares = await seed();
    const before = await shares.find({}).toArray();
    const report = await backfillTaskShareExpiry({ collection: shares, now: () => NOW, dryRun: true, logger: silent });
    assert.equal(report.toStamp, STAMPED.length);
    assert.equal(report.stamped, 0);
    assert.equal(report.revoked, 1);
    assert.equal(report.alreadyStamped, 1);
    assert.deepEqual(await shares.find({}).toArray(), before);
  });

  test('--execute stamps exactly the unrevoked, unstamped rows with now + 30 days; a second run changes nothing', async () => {
    const shares = await seed();
    const lines = [];
    const report = await backfillTaskShareExpiry({ collection: shares, now: () => NOW, dryRun: false, logger: { log: (l) => lines.push(l) } });
    assert.equal(report.stamped, STAMPED.length);
    const byId = Object.fromEntries((await shares.find({}).toArray()).map(r => [r._id, r]));
    for (const id of STAMPED) assert.equal(new Date(byId[id].expiresAt).getTime(), NOW.getTime() + 30 * DAY_MS, id);
    assert.equal(new Date(byId.stamped.expiresAt).toISOString(), '2026-12-10T00:00:00.000Z', 'an existing stamp is kept');
    assert.equal(byId.revoked.expiresAt, undefined, 'a revoked row is left alone');
    assert.ok(!lines.join('\n').match(/jira:acct|github:org|\bh\b|j1|lin\b/), 'counts only in the log');

    const snapshot = await shares.find({}).toArray();
    const again = await backfillTaskShareExpiry({ collection: shares, now: () => new Date(NOW.getTime() + DAY_MS), dryRun: false, logger: silent });
    assert.equal(again.toStamp, 0);
    assert.equal(again.stamped, 0);
    assert.deepEqual(await shares.find({}).toArray(), snapshot);
  });
});
