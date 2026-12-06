// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4686 (piece 1 of LIN-4677, plan-e5467b43): the hourly cleanup sweeps abandoned local-only accounts.
 *
 * `POST /workspace/new` (routes/workspace.js) makes a durable account, an account-workspace edge, a registry row,
 * starter data and a session for anyone. This sweep removes the ones nobody can reach any more, and keeps every one
 * something still reaches. Real MangoDB over a tmpdir (tests/fixtures/mango-tmpdir.js), never an inline double: the
 * area note's lesson from LIN-4643 and LIN-4659 (`docs/areas/auth-accounts-and-workspaces.md`).
 *
 * Accounts are made the way the route makes them (establishAccount, recordWorkspace, LocalStore#seed with
 * starterSeed, a session written through the codec), so the witness sees the real row shapes.
 *
 * The API under test:
 *   sweepAbandonedLocalAccounts({ db, now, batchSize, graceMs }) -> { swept: string[] (account ids), more: boolean }
 *     lib/abandoned-local-accounts.js; ABANDONED_LOCAL_GRACE_MS, ABANDONED_LOCAL_BATCH_SIZE beside it.
 *   liveSessionAccountIds(collection, { now }) -> Set<string>
 *     lib/session-codec.js (LIN-4660: the sweep reads `sessions` only through the codec).
 *   createHourlyCleanupRun({ ..., sweepAbandonedLocalAccounts })   lib/hourly-cleanup.js, its own try/catch block.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4686-abandoned-local-accounts.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { INVENTORY } from '../../lib/account-erasure.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { AccountMergeLogStore } from '../../lib/account-merge-log.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { LocalStore } from '../../lib/local-store.js';
import { establishAccount } from '../../lib/account-session.js';
import { recordWorkspace } from '../../lib/workspace-registry.js';
import { starterSeed } from '../../lib/starter-seed.js';
import { upsertWorkspace, linkProvider } from '../../lib/workspace.js';
import { writeSessionRow, liveSessionAccountIds } from '../../lib/session-codec.js';
import { createHourlyCleanupRun } from '../../lib/hourly-cleanup.js';
import {
  sweepAbandonedLocalAccounts,
  ABANDONED_LOCAL_GRACE_MS,
  ABANDONED_LOCAL_BATCH_SIZE,
  CANDIDATE_PAGE
} from '../../lib/abandoned-local-accounts.js';

const harness = createMangoTmpdir('lin-4686-');
before(() => harness.connect());
after(() => harness.close());

const DAY_MS = 24 * 60 * 60 * 1000;
const FUTURE = new Date('2099-01-01T00:00:00Z');
const PAST = new Date('2001-01-01T00:00:00Z');
const quiet = { log() {}, warn() {}, error() {}, info() {} };

/** A sweep time past the grace period for every account made in this run. */
const later = () => new Date(Date.now() + ABANDONED_LOCAL_GRACE_MS + 60 * 60 * 1000);

function storesOf(db) {
  return {
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces'), logger: quiet }),
    mergeLogStore: new AccountMergeLogStore({ collection: db.collection('account-merge-events') }),
    workspaceStore: new WorkspaceStore({ collection: db.collection('workspaces') }),
    localStore: new LocalStore({ collection: db.collection('local-issues') })
  };
}

/**
 * What `POST /workspace/new` writes, through the same seams: a local workspace in a fresh session, the durable
 * account and its edge (establishAccount), the registry row (recordWorkspace), the starter seed, and the session row
 * (through the codec's writer, so its local credentials are sealed as production stores them).
 *
 * @param {Object} db
 * @param {{expires?: Date|null, name?: string}} [options] - `expires: null` writes no session row at all
 */
async function makeLocalAccount(db, { expires = new Date(Date.now() - 1000), name = 'local' } = {}) {
  const stores = storesOf(db);
  const urlKey = `${name}-${randomBytes(4).toString('hex')}`;
  const workspace = { id: randomUUID(), name, urlKey, addedAt: Date.now() };
  linkProvider(workspace, 'local', urlKey, { token: urlKey, tokenExpiresAt: Number.MAX_SAFE_INTEGER });
  const session = {};
  upsertWorkspace(session, workspace);
  session.activeWorkspaceId = workspace.id;
  const established = await establishAccount(session, stores.accountStore, stores.accountWorkspaceStore, 'local', urlKey, {}, workspace.id);
  assert.ok(established.ok, 'establishAccount made the account');
  await recordWorkspace(stores.workspaceStore, workspace, { logger: quiet });
  await stores.localStore.seed(urlKey, starterSeed(urlKey));
  const sid = `sid-${randomUUID()}`;
  if (expires !== null) await writeSessionRow(db.collection('sessions'), sid, session, { expires });
  return { accountId: session.accountId, urlKey, workspaceId: workspace.id, sid, session };
}

/** Every row a made account owns in the collections the route writes. Used to prove a kept account is untouched. */
async function footprint(db, { accountId, urlKey, sid }) {
  const rows = async (c, filter) => (await db.collection(c).find(filter).toArray()).map((r) => JSON.stringify(r)).sort();
  return {
    accounts: await rows('accounts', { _id: accountId }),
    edges: await rows('account-workspaces', { accountId }),
    registry: await rows('workspaces', { urlKey }),
    local: await rows('local-issues', { scope: urlKey }),
    sessions: await rows('sessions', { _id: sid })
  };
}

async function accountExists(db, accountId) {
  return (await db.collection('accounts').countDocuments({ _id: accountId })) === 1;
}

// ---------------------------------------------------------------------------
// A row in every INVENTORY collection that can hold one, generated FROM INVENTORY (as tests/fixtures/erasure-seed.js
// does), so a collection added later is seeded with no edit here and the witness goes red if the sweep misses it.
// ---------------------------------------------------------------------------

/** The `_id` shapes the stores use for a regex scope; the first one the row's own regex accepts. */
function idForRegexScope(spec, urlKey) {
  const re = new RegExp(spec.build(urlKey));
  const candidates = [`${urlKey}:item-1`, `${urlKey}::item-1`, `sweep:v1:${urlKey}`, `companion:v1:${urlKey}`, `companion:v1:${urlKey}:proxy`];
  return candidates.find((c) => re.test(c)) || null;
}

function setPath(doc, path, value) {
  const parts = path.split('.');
  let cur = doc;
  for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]] = cur[parts[i]] || {};
  cur[parts[parts.length - 1]] = value;
}

/**
 * Collections the route already wrote a row to for this account (the real shapes), and the one a row in which is
 * itself a keep case (merge history), so no generated row goes there.
 */
const WRITTEN_BY_ROUTE = new Set(['accounts', 'account-workspaces', 'sessions', 'workspaces', 'local-issues']);
const KEEP_CASE_COLLECTIONS = new Set(['account-merge-events']);

/**
 * One row per INVENTORY collection that can hold one for this account or its urlKey, each shaped so nothing in it
 * still reaches the workspace: tokens expired, the share link revoked, the queue row expired (not queued).
 *
 * @returns {{collection: string, _id: string}[]} what was planted
 */
async function plantInventoryRows(db, { accountId, urlKey, tag }) {
  const planted = [];
  let n = 0;
  const id = (c) => `${tag}-${c}-${++n}`;
  for (const row of INVENTORY) {
    const c = row.collection;
    if (row.kind === 'leave' || WRITTEN_BY_ROUTE.has(c) || KEEP_CASE_COLLECTIONS.has(c)) continue;
    const doc = { _id: id(c) };
    if (row.kind === 'group') {
      for (const spec of row.find) {
        if (spec.by === 'field') setPath(doc, spec.field, accountId);
        else if (spec.by === 'id') doc._id = accountId;
        else if (spec.by === 'idPrefix') doc._id = `${accountId}::local::${urlKey}`;
      }
      if (c === 'user-preferences') doc.preferences = { selectedTeamByWorkspace: { [urlKey]: 'team-1' } };
      if (c === 'email-magic-links') { doc.emailNorm = null; doc.mode = 'link'; }
      if (c === 'proxy-tokens' || c === 'dispatch-tokens') {
        doc.urlKey = urlKey;
        doc.tokenHash = `hash-${doc._id}`;
        doc.createdAt = PAST;
        doc.expiresAt = PAST;
      }
      if (c === 'task_share_links') {
        doc.urlKey = urlKey;
        doc.tokenHash = `hash-${doc._id}`;
        doc.createdAt = PAST;
        doc.revokedAt = PAST;
      }
      if (c === 'owner-credentials' || c === 'saved-chats') doc.urlKey = urlKey;
    } else {
      // history and workspace rows: addressed by the urlKey, history rows also name the account.
      for (const spec of row.scope) {
        if (spec.by === 'field') doc[spec.field] = urlKey;
        else if (spec.by === 'id') doc._id = urlKey;
        else if (spec.by === 'idRegex') doc._id = idForRegexScope(spec, urlKey) || doc._id;
      }
      for (const f of row.accountFields || []) {
        if (f.kind === 'array') {
          const [head, ...rest] = f.path.split('.');
          doc[head] = [{ [rest.join('.')]: accountId }];
        } else if (f.kind === 'person-ref') {
          setPath(doc, f.path, `person:${accountId}`);
        } else if (f.kind !== 'prefsMap') {
          setPath(doc, f.path, accountId);
        }
      }
      if (c === 'dispatch-queue') { doc.status = 'pending'; doc.dispatchedAt = PAST; doc.expiresAt = PAST; }
      if (c === 'dispatch-history') { doc.status = 'done'; doc.resolvedAt = PAST; }
    }
    await db.collection(c).insertOne(doc);
    planted.push({ collection: c, _id: doc._id });
  }
  return planted;
}

/** INVENTORY rows (group by account, history/workspace by urlKey) still present for this account, per collection. */
async function inventoryRowsLeft(db, { accountId, urlKey }) {
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const left = {};
  for (const row of INVENTORY) {
    if (row.kind === 'leave') continue;
    const ors = [];
    if (row.kind === 'group') {
      for (const spec of row.find) {
        if (spec.by === 'field') ors.push({ [spec.field]: accountId });
        else if (spec.by === 'id') ors.push({ _id: accountId });
        else if (spec.by === 'idPrefix') ors.push({ _id: { $regex: new RegExp(`^${esc(accountId)}::`) } });
      }
    } else {
      for (const spec of row.scope) {
        if (spec.by === 'field') ors.push({ [spec.field]: urlKey });
        else if (spec.by === 'id') ors.push({ _id: urlKey });
        else if (spec.by === 'idRegex') ors.push({ _id: { $regex: new RegExp(spec.build(urlKey)) } });
      }
    }
    if (ors.length === 0) continue;
    const n = await db.collection(row.collection).countDocuments(ors.length === 1 ? ors[0] : { $or: ors });
    if (n > 0) left[row.collection] = n;
  }
  return left;
}

// ---------------------------------------------------------------------------
// Witness 1: full erasure
// ---------------------------------------------------------------------------

describe('LIN-4686 witness: an abandoned local-only account goes, with every INVENTORY row for it and its urlKey', () => {
  test('one sweep leaves no row in any INVENTORY collection for the account or its urlKey', async () => {
    const db = harness.freshDb();
    const gone = await makeLocalAccount(db, { name: 'abandoned' });
    const planted = await plantInventoryRows(db, { ...gone, tag: 'gone' });
    // The seed reaches every collection that can hold a row, so a collection added to INVENTORY later is covered.
    const reachable = INVENTORY.filter((r) => r.kind !== 'leave' && !KEEP_CASE_COLLECTIONS.has(r.collection)).map((r) => r.collection).sort();
    const seeded = [...new Set([...planted.map((p) => p.collection), ...WRITTEN_BY_ROUTE])].sort();
    assert.deepEqual(seeded, reachable, 'the witness seeds every INVENTORY collection that can hold a row');
    assert.ok(Object.keys(await inventoryRowsLeft(db, gone)).length >= reachable.length - 1, 'rows are there before the sweep');

    const result = await sweepAbandonedLocalAccounts({ db, now: later() });

    assert.deepEqual(result.swept, [gone.accountId]);
    assert.deepEqual(await inventoryRowsLeft(db, gone), {}, 'no INVENTORY row is left for the account or its urlKey');
    for (const p of planted) {
      assert.equal(await db.collection(p.collection).countDocuments({ _id: p._id }), 0, `${p.collection} row ${p._id} is gone`);
    }
  });

  test('a bystander\'s rows in every collection are untouched by the sweep', async () => {
    const db = harness.freshDb();
    const gone = await makeLocalAccount(db, { name: 'abandoned' });
    await plantInventoryRows(db, { ...gone, tag: 'gone' });
    // A live local account beside it, with its own row in every collection: the sweep must not reach any of them.
    const bystander = await makeLocalAccount(db, { name: 'bystander', expires: FUTURE });
    await plantInventoryRows(db, { ...bystander, tag: 'bystander' });
    const before = await inventoryRowsLeft(db, bystander);

    await sweepAbandonedLocalAccounts({ db, now: later() });

    assert.equal(await accountExists(db, gone.accountId), false, 'the abandoned account went');
    assert.deepEqual(await inventoryRowsLeft(db, bystander), before, 'every bystander row is still there');
  });
});

// ---------------------------------------------------------------------------
// Witness 2: the keep cases. Each runs beside an eligible control account, so a sweep that did nothing at all
// cannot pass: the control must go, the kept account must stay byte for byte.
// ---------------------------------------------------------------------------

const KEEP_CASES = [
  {
    name: 'a live session names it',
    make: (db) => makeLocalAccount(db, { expires: FUTURE })
  },
  {
    name: 'an unexpired proxy token for its urlKey',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('proxy-tokens').insertOne({ _id: `pt-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, label: 'agent', scope: 'readWrite', kind: 'standard', createdBy: a.accountId, createdAt: new Date(), expiresAt: FUTURE, consumed: false });
      return a;
    }
  },
  {
    // plan-review note (verdict-8e9f455e): token checks key by urlKey, and a null createdBy counts as live.
    name: 'an unexpired proxy token for its urlKey with a null createdBy',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('proxy-tokens').insertOne({ _id: `pt-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, label: 'legacy', scope: 'read', createdBy: null, createdAt: new Date(), expiresAt: FUTURE, consumed: false });
      return a;
    }
  },
  {
    name: 'an unexpired dispatch token for its urlKey',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('dispatch-tokens').insertOne({ _id: `dt-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, label: 'runner', createdBy: a.accountId, createdAt: new Date(), expiresAt: FUTURE });
      return a;
    }
  },
  {
    // Live means not revoked and not expired; a link with no expiresAt (made before LIN-4676) is live.
    name: 'an unrevoked task share link for its urlKey with no expiresAt',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('task_share_links').insertOne({ _id: `sl-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, workspaceId: a.workspaceId, ownerAccountId: a.accountId, issueIdentifier: 'LOCAL-1', createdAt: new Date(), revokedAt: null });
      return a;
    }
  },
  {
    name: 'an unrevoked task share link for its urlKey that expires in the future',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('task_share_links').insertOne({ _id: `sl-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, workspaceId: a.workspaceId, ownerAccountId: a.accountId, issueIdentifier: 'LOCAL-1', createdAt: new Date(), revokedAt: null, expiresAt: FUTURE });
      return a;
    }
  },
  {
    // LIN-4638: an unreadable date counts as live. lib/task-share-store.js isTaskShareExpired would call it expired, so
    // reusing that predicate here would delete the account silently (finding-46a96299).
    name: 'an unrevoked task share link for its urlKey with an unreadable expiresAt',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('task_share_links').insertOne({ _id: `sl-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, workspaceId: a.workspaceId, ownerAccountId: a.accountId, issueIdentifier: 'LOCAL-1', createdAt: new Date(), revokedAt: null, expiresAt: 'not-a-date' });
      return a;
    }
  },
  {
    name: 'a proxy token for its urlKey with a null expiresAt',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('proxy-tokens').insertOne({ _id: `pt-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, label: 'forever', scope: 'readWrite', kind: 'standard', createdBy: a.accountId, createdAt: new Date(), expiresAt: null, consumed: false });
      return a;
    }
  },
  {
    // Most dispatch tokens have no expiry (LIN-3618 expires only new ones, lib/dispatch-tokens.js).
    name: 'a dispatch token for its urlKey with a null expiresAt and a null createdBy',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('dispatch-tokens').insertOne({ _id: `dt-${a.accountId}`, tokenHash: `h-${a.accountId}`, urlKey: a.urlKey, label: 'old', createdBy: null, createdAt: new Date() });
      return a;
    }
  },
  {
    name: 'a queued dispatch row for its urlKey',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      await db.collection('dispatch-queue').insertOne({ _id: `dq-${a.accountId}`, urlKey: a.urlKey, status: 'pending', dispatchedBy: a.accountId, dispatchedAt: new Date(), expiresAt: FUTURE, prompt: 'x' });
      return a;
    }
  },
  {
    name: 'it is inside the grace period',
    sweepAt: () => new Date(Date.now() + ABANDONED_LOCAL_GRACE_MS - 60 * 60 * 1000),
    // The control must be past the grace at that time, so it is backdated.
    backdateControlMs: ABANDONED_LOCAL_GRACE_MS + 2 * 60 * 60 * 1000,
    make: (db) => makeLocalAccount(db)
  },
  {
    name: 'a mixed account (local plus email) with an expired session',
    make: async (db) => {
      const a = await makeLocalAccount(db);
      const linked = await storesOf(db).accountStore.linkIdentity(a.accountId, 'email', `mixed-${a.accountId}@example.test`, {});
      assert.ok(linked.ok !== false, 'email identity linked');
      return a;
    }
  },
  {
    name: 'merge history: an alias, and the local account merged into',
    make: async (db) => {
      const canonical = await makeLocalAccount(db, { name: 'canonical' });
      const alias = await makeLocalAccount(db, { name: 'alias' });
      const { accountStore, accountWorkspaceStore, mergeLogStore } = storesOf(db);
      const merged = await accountStore.mergeAccounts(canonical.accountId, alias.accountId, { accountWorkspaceStore, mergeLogStore });
      assert.ok(merged.ok, 'merge recorded');
      await mergeLogStore.recordMerge({ canonicalId: canonical.accountId, mergedId: alias.accountId, workspaceIds: [alias.workspaceId] });
      return { ...canonical, also: alias };
    }
  }
];

describe('LIN-4686 witness: every keep case survives a sweep', () => {
  for (const kc of KEEP_CASES) {
    test(`kept: ${kc.name}`, async () => {
      const db = harness.freshDb();
      const kept = await kc.make(db);
      const control = await makeLocalAccount(db, { name: 'control' });
      if (kc.backdateControlMs) {
        await db.collection('accounts').updateOne({ _id: control.accountId }, { $set: { createdAt: new Date(Date.now() - kc.backdateControlMs) } });
      }
      const keptAccounts = [kept, ...(kept.also ? [kept.also] : [])];
      const before = await Promise.all(keptAccounts.map((k) => footprint(db, k)));

      const result = await sweepAbandonedLocalAccounts({ db, now: kc.sweepAt ? kc.sweepAt() : later() });

      assert.deepEqual(result.swept, [control.accountId], 'only the control account is swept');
      assert.equal(await accountExists(db, control.accountId), false, 'the control went, so the sweep ran');
      for (const [i, k] of keptAccounts.entries()) {
        assert.equal(await accountExists(db, k.accountId), true, 'the kept account is still there');
        assert.deepEqual(await footprint(db, k), before[i], 'its account, edge, registry row, starter data and session are untouched');
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Witness 3: the batch bound
// ---------------------------------------------------------------------------

describe('LIN-4686 witness: bounded batches', () => {
  test('the grace period is at least a day, and the default batch is a positive bound', () => {
    assert.ok(ABANDONED_LOCAL_GRACE_MS >= DAY_MS, `grace ${ABANDONED_LOCAL_GRACE_MS}ms is under a day`);
    assert.ok(Number.isInteger(ABANDONED_LOCAL_BATCH_SIZE) && ABANDONED_LOCAL_BATCH_SIZE > 0);
  });

  test('more eligible accounts than the batch size take more than one tick', async () => {
    const db = harness.freshDb();
    const made = [];
    for (let i = 0; i < 5; i++) made.push(await makeLocalAccount(db, { name: `batch${i}` }));
    const now = later();
    const ticks = [];
    for (let i = 0; i < 4; i++) ticks.push(await sweepAbandonedLocalAccounts({ db, now, batchSize: 2 }));

    assert.deepEqual(ticks.map((t) => t.swept.length), [2, 2, 1, 0], 'two per tick, three ticks to clear five');
    assert.equal(ticks[0].more, true, 'the first tick says more are waiting');
    assert.equal(ticks[2].more, false, 'the last sweeping tick says none are left');
    for (const a of made) assert.equal(await accountExists(db, a.accountId), false);
  });

  test('kept accounts never use up the batch: an eligible account behind them is swept on the first tick', async () => {
    const db = harness.freshDb();
    const kept = [];
    for (let i = 0; i < 3; i++) {
      const a = await makeLocalAccount(db, { name: `old-live${i}`, expires: FUTURE });
      // Older than the eligible one, so an oldest-first read meets them first.
      await db.collection('accounts').updateOne({ _id: a.accountId }, { $set: { createdAt: new Date(Date.now() - 30 * DAY_MS) } });
      kept.push(a);
    }
    const eligible = await makeLocalAccount(db, { name: 'eligible' });

    const tick = await sweepAbandonedLocalAccounts({ db, now: later(), batchSize: 2 });

    assert.deepEqual(tick.swept, [eligible.accountId]);
    for (const a of kept) assert.equal(await accountExists(db, a.accountId), true);
  });

  test('the read pages past a first page that is all kept: an eligible account on the next page is swept on the first tick', async () => {
    const db = harness.freshDb();
    const kept = [];
    for (let i = 0; i < 2; i++) {
      const a = await makeLocalAccount(db, { name: `page-live${i}`, expires: FUTURE });
      await db.collection('accounts').updateOne({ _id: a.accountId }, { $set: { createdAt: new Date(Date.now() - (30 - i) * DAY_MS) } });
      kept.push(a);
    }
    // Older than the grace period, newer than the kept ones, so it sits on the second page of two.
    const eligible = await makeLocalAccount(db, { name: 'page-eligible' });
    await db.collection('accounts').updateOne({ _id: eligible.accountId }, { $set: { createdAt: new Date(Date.now() - 5 * DAY_MS) } });

    const tick = await sweepAbandonedLocalAccounts({ db, now: later(), batchSize: 5, pageSize: 2 });

    assert.deepEqual(tick.swept, [eligible.accountId], 'the account past the first full page is swept');
    for (const a of kept) assert.equal(await accountExists(db, a.accountId), true);
    assert.equal(CANDIDATE_PAGE, 200, 'the default page is the one the sweep documents');
  });
});

// ---------------------------------------------------------------------------
// The codec read (LIN-4660) and the hourly wiring
// ---------------------------------------------------------------------------

describe('LIN-4686: the live-session read goes through the session codec', () => {
  test('liveSessionAccountIds names the account of a live session and not of an expired one', async () => {
    const db = harness.freshDb();
    const live = await makeLocalAccount(db, { name: 'live', expires: FUTURE });
    const dead = await makeLocalAccount(db, { name: 'dead' });
    const ids = await liveSessionAccountIds(db.collection('sessions'), { now: Date.now() });
    assert.ok(ids.has(live.accountId), 'a live session names its account');
    assert.ok(!ids.has(dead.accountId), 'an expired session names none');
  });
});

describe('LIN-4686: the sweep runs in the hourly cleanup', () => {
  const noopStore = () => ({ cleanup: async () => 0 });
  const stores = () => ({
    dispatchQueueStore: noopStore(),
    freeTierStore: noopStore(),
    proxyTokenStore: noopStore(),
    observationSessionsStore: noopStore(),
    harbourFeedbackTokenStore: noopStore(),
    observerStateStore: noopStore(),
    observerShadowLogStore: noopStore(),
    sessionStore: noopStore(),
    consumerHeartbeatStore: noopStore()
  });
  const logger = () => {
    const logs = [];
    const errors = [];
    return { logs, errors, log: (...a) => logs.push(a.join(' ')), error: (...a) => errors.push(a.join(' ')) };
  };

  test('one hourly tick sweeps an abandoned local account and logs the count', async () => {
    const db = harness.freshDb();
    const gone = await makeLocalAccount(db, { name: 'hourly' });
    const log = logger();
    const now = later();
    const run = createHourlyCleanupRun({ ...stores(), sweepAbandonedLocalAccounts: () => sweepAbandonedLocalAccounts({ db, now }), logger: log });
    await run();
    assert.equal(await accountExists(db, gone.accountId), false);
    assert.ok(log.logs.some((l) => /abandoned local/i.test(l) && /\b1\b/.test(l)), `logged: ${JSON.stringify(log.logs)}`);
    assert.deepEqual(log.errors, []);
  });

  test('a failing sweep is logged in its own block and does not stop the tick', async () => {
    let traceSwept = false;
    const log = logger();
    const run = createHourlyCleanupRun({
      ...stores(),
      sweepAbandonedLocalAccounts: async () => { throw new Error('store down'); },
      sweepTraceRetention: async () => { traceSwept = true; return { removed: 0, workspaces: 0 }; },
      logger: log
    });
    await run();
    assert.ok(log.errors.some((e) => /abandoned local/i.test(e)), `errors: ${JSON.stringify(log.errors)}`);
    assert.equal(traceSwept, true, 'the block after it still ran');
  });
});

// ---------------------------------------------------------------------------
// Beat 3: fail safe toward keeping, and resume a delete that stopped part-way
// (docs/areas/platform-and-plumbing.md, the LIN-4638 lesson)
// ---------------------------------------------------------------------------

/** The real db, with one collection method failing like a driver (`MongoServerError`), every other call real. */
function failingDb(db, { collection, method }) {
  const driverError = () => Object.assign(new Error('planted driver failure'), { name: 'MongoServerError', code: 11600 });
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== 'collection') {
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (name) => {
        const real = target.collection(name);
        if (name !== collection) return real;
        return new Proxy(real, {
          get(c, p) {
            const value = c[p];
            if (p !== method) return typeof value === 'function' ? value.bind(c) : value;
            if (method === 'find') return () => ({ toArray: () => Promise.reject(driverError()), sort() { return this; }, skip() { return this; }, limit() { return this; } });
            return () => Promise.reject(driverError());
          }
        });
      };
    }
  });
}

/** The real db, with `before()` run once ahead of the first call of one collection method; everything else real. */
function hookedDb(db, { collection, method, before }) {
  let fired = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== 'collection') {
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (name) => {
        const real = target.collection(name);
        if (name !== collection) return real;
        return new Proxy(real, {
          get(c, p) {
            const value = c[p];
            if (p !== method) return typeof value === 'function' ? value.bind(c) : value;
            return async (...args) => {
              if (!fired) { fired = true; await before(); }
              return c[p](...args);
            };
          }
        });
      };
    }
  });
}

describe('LIN-4686: a failure keeps accounts, and a stopped delete is finished on the next tick', () => {
  test('a driver failure part-way through one account\'s delete stops the tick, touches no other account, and the next tick finishes it', async () => {
    const db = harness.freshDb();
    const first = await makeLocalAccount(db, { name: 'first' });
    await plantInventoryRows(db, { ...first, tag: 'first' });
    await db.collection('accounts').updateOne({ _id: first.accountId }, { $set: { createdAt: new Date(Date.now() - 3 * DAY_MS) } });
    const second = await makeLocalAccount(db, { name: 'second' });
    await plantInventoryRows(db, { ...second, tag: 'second' });
    const secondBefore = await inventoryRowsLeft(db, second);
    const now = later();

    // proxy-tokens is in the group-rows step: after the sessions and workspace data went, before the edges and account.
    const broken = await sweepAbandonedLocalAccounts({ db: failingDb(db, { collection: 'proxy-tokens', method: 'deleteMany' }), now });

    assert.deepEqual(broken.swept, []);
    assert.equal(broken.failed?.accountId, first.accountId, 'the failure names the account it stopped on');
    assert.equal(broken.failed.error.code, 'DRIVER_ERROR');
    assert.equal(broken.more, true);
    assert.equal(await accountExists(db, first.accountId), true, 'the account row, deleted last, is still there');
    assert.equal(await db.collection('account-workspaces').countDocuments({ accountId: first.accountId }), 1, 'its edge, deleted after the tokens, is still there');
    assert.equal(await db.collection('local-issues').countDocuments({ scope: first.urlKey }), 0, 'the steps before the failure did run');
    assert.deepEqual(await inventoryRowsLeft(db, second), secondBefore, 'the next account was not started');

    const resumed = await sweepAbandonedLocalAccounts({ db, now });

    assert.deepEqual(resumed.swept, [first.accountId, second.accountId], 'the stopped account is still eligible and goes first');
    assert.equal(resumed.failed, null);
    assert.deepEqual(await inventoryRowsLeft(db, first), {});
    assert.deepEqual(await inventoryRowsLeft(db, second), {});
  });

  for (const fail of [
    { collection: 'task_share_links', method: 'find' },
    { collection: 'account-merge-events', method: 'find' },
    { collection: 'sessions', method: 'find' }
  ]) {
    test(`a read that fails (${fail.collection}) deletes nothing`, async () => {
      const db = harness.freshDb();
      const a = await makeLocalAccount(db);
      const before = await footprint(db, a);
      await assert.rejects(sweepAbandonedLocalAccounts({ db: failingDb(db, fail), now: later() }), /planted driver failure/);
      assert.deepEqual(await footprint(db, a), before);
    });
  }

  test('ambiguity keeps: no createdAt, a non-date createdAt, an identity whose scope is not a urlKey, no identities', async () => {
    const db = harness.freshDb();
    const kept = [];
    for (const [name, change] of [
      ['no-created', { $unset: { createdAt: '' } }],
      ['string-created', { $set: { createdAt: '2001-01-01T00:00:00Z' } }],
      ['bad-scope', { $set: { 'identities.0.scope': 'not:a/urlkey' } }],
      ['no-identities', { $set: { identities: [] } }]
    ]) {
      const a = await makeLocalAccount(db, { name });
      await db.collection('accounts').updateOne({ _id: a.accountId }, change);
      kept.push(a);
    }
    const control = await makeLocalAccount(db, { name: 'control' });

    const result = await sweepAbandonedLocalAccounts({ db, now: later() });

    assert.deepEqual(result.swept, [control.accountId]);
    for (const a of kept) assert.equal(await accountExists(db, a.accountId), true);
  });

  test('kept: another account has an edge to its workspace', async () => {
    const db = harness.freshDb();
    const a = await makeLocalAccount(db);
    await db.collection('account-workspaces').insertOne({ _id: 'edge-other', accountId: 'someone-else', workspaceId: a.workspaceId, role: 'member', createdAt: new Date() });
    const control = await makeLocalAccount(db, { name: 'control' });
    const result = await sweepAbandonedLocalAccounts({ db, now: later() });
    assert.deepEqual(result.swept, [control.accountId]);
    assert.equal(await accountExists(db, a.accountId), true);
  });

  // Merge history, each rule alone. The canonical account shares no edge with anything else in these two, so the
  // "another account has an edge" rule cannot be what keeps it (finding-5f7f5212).
  test('kept: an alias row names it in mergedInto, and no edge is shared', async () => {
    const db = harness.freshDb();
    const canonical = await makeLocalAccount(db, { name: 'canonical' });
    const alias = await makeLocalAccount(db, { name: 'alias' });
    await db.collection('accounts').updateOne({ _id: alias.accountId }, { $set: { mergedInto: canonical.accountId } });
    await db.collection('account-workspaces').deleteMany({ accountId: alias.accountId });
    const control = await makeLocalAccount(db, { name: 'control' });
    const before = await footprint(db, canonical);

    const result = await sweepAbandonedLocalAccounts({ db, now: later() });

    assert.deepEqual(result.swept, [control.accountId], 'only the control is swept');
    assert.equal(await accountExists(db, canonical.accountId), true);
    assert.deepEqual(await footprint(db, canonical), before);
  });

  test('kept: only an account-merge-events row names it as the canonical account (no alias row, no shared edge)', async () => {
    const db = harness.freshDb();
    const canonical = await makeLocalAccount(db, { name: 'canonical' });
    await storesOf(db).mergeLogStore.recordMerge({ canonicalId: canonical.accountId, mergedId: `gone-${randomUUID()}`, workspaceIds: [] });
    const control = await makeLocalAccount(db, { name: 'control' });
    const before = await footprint(db, canonical);

    const result = await sweepAbandonedLocalAccounts({ db, now: later() });

    assert.deepEqual(result.swept, [control.accountId], 'only the control is swept');
    assert.equal(await accountExists(db, canonical.accountId), true);
    assert.deepEqual(await footprint(db, canonical), before);
  });

  test('the re-read before each delete: a token made for the second account while the first is deleted keeps the second', async () => {
    const db = harness.freshDb();
    const a = await makeLocalAccount(db, { name: 'recheck-a' });
    const b = await makeLocalAccount(db, { name: 'recheck-b' });
    // A is older, so it is chosen and deleted first.
    await db.collection('accounts').updateOne({ _id: a.accountId }, { $set: { createdAt: new Date(Date.now() - 4 * DAY_MS) } });
    await db.collection('accounts').updateOne({ _id: b.accountId }, { $set: { createdAt: new Date(Date.now() - 3 * DAY_MS) } });
    const bBefore = await footprint(db, b);
    // While A's sessions are deleted (after both were chosen from the page read), a live token for B appears.
    const racing = hookedDb(db, {
      collection: 'sessions',
      method: 'deleteMany',
      before: () => db.collection('proxy-tokens').insertOne({ _id: 'pt-late', tokenHash: 'h-late', urlKey: b.urlKey, label: 'late', scope: 'readWrite', kind: 'standard', createdBy: b.accountId, createdAt: new Date(), expiresAt: FUTURE, consumed: false })
    });

    const result = await sweepAbandonedLocalAccounts({ db: racing, now: later(), batchSize: 2 });

    assert.deepEqual(result.swept, [a.accountId], 'A is swept and B is not');
    assert.equal(await accountExists(db, a.accountId), false);
    assert.equal(await accountExists(db, b.accountId), true);
    assert.deepEqual(await footprint(db, b), bBefore, 'B is untouched');
  });

  test('swept: an expired session, an expired dispatch token, a spent single-use proxy token and a revoked link reach nothing', async () => {
    const db = harness.freshDb();
    const a = await makeLocalAccount(db);
    await db.collection('dispatch-tokens').insertOne({ _id: 'dt-x', tokenHash: 'h1', urlKey: a.urlKey, createdBy: a.accountId, createdAt: PAST, expiresAt: PAST });
    await db.collection('proxy-tokens').insertOne({ _id: 'pt-x', tokenHash: 'h2', urlKey: a.urlKey, createdBy: a.accountId, createdAt: PAST, expiresAt: FUTURE, singleUse: true, consumed: true });
    await db.collection('task_share_links').insertOne({ _id: 'sl-x', tokenHash: 'h3', urlKey: a.urlKey, ownerAccountId: a.accountId, createdAt: PAST, revokedAt: PAST });
    const result = await sweepAbandonedLocalAccounts({ db, now: later() });
    assert.deepEqual(result.swept, [a.accountId]);
    assert.deepEqual(await inventoryRowsLeft(db, a), {});
  });

  test('swept: an unrevoked share link whose expiresAt is in the past reaches nothing (LIN-4676)', async () => {
    const db = harness.freshDb();
    const a = await makeLocalAccount(db);
    await db.collection('task_share_links').insertOne({ _id: 'sl-exp', tokenHash: 'h4', urlKey: a.urlKey, ownerAccountId: a.accountId, createdAt: PAST, revokedAt: null, expiresAt: PAST });
    const result = await sweepAbandonedLocalAccounts({ db, now: later() });
    assert.deepEqual(result.swept, [a.accountId]);
    assert.deepEqual(await inventoryRowsLeft(db, a), {});
  });

  test('the hourly block logs a returned failure as an error and keeps going', async () => {
    const errors = [];
    let traceSwept = false;
    const noopStore = () => ({ cleanup: async () => 0 });
    const run = createHourlyCleanupRun({
      dispatchQueueStore: noopStore(), freeTierStore: noopStore(), proxyTokenStore: noopStore(), observationSessionsStore: noopStore(),
      harbourFeedbackTokenStore: noopStore(), observerStateStore: noopStore(), observerShadowLogStore: noopStore(), sessionStore: noopStore(),
      consumerHeartbeatStore: noopStore(),
      sweepAbandonedLocalAccounts: async () => ({ swept: ['a'], more: true, failed: { accountId: 'b', error: new Error('driver') } }),
      sweepTraceRetention: async () => { traceSwept = true; return {}; },
      logger: { log() {}, error: (...a) => errors.push(a.map(String).join(' ')) }
    });
    await run();
    assert.ok(errors.some((e) => /abandoned local/i.test(e) && /next tick/.test(e)), JSON.stringify(errors));
    assert.equal(traceSwept, true);
  });
});
