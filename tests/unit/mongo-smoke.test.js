// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Real-MongoDB smoke + concurrency coverage (LIN-1337).
 *
 * Every other store test (workspace-store.test.js, account-workspace-store.test.js)
 * runs against a REAL MangoDB tmpdir instance, not a mock — but MangoDB itself
 * cannot prove what this file exists to prove: it never throws on a duplicate
 * `_id` (only real MongoDB does), and its in-process mutex makes concurrent
 * writers serialize for free, so races that are live in production MongoDB pass
 * trivially there. This suite runs against a real `mongod` instead.
 *
 * Uses a DEDICATED `MONGODB_TEST_URI`, never `MONGODB_URI` — reusing the runtime
 * var would mean a developer with a production URI in their `.env` runs the
 * 400-way concurrency probes below against production.
 *
 * Guard is hard-fail-in-CI, never silent-skip: a `CI`-set run with no
 * `MONGODB_TEST_URI` throws instead of quietly passing with zero real-Mongo
 * coverage (precedent for the paranoia: `c455f59`, a LIN-1327 test that "claimed
 * to guard ... but couldn't"). Local dev with no URI set explicitly skips.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { INDEX_SPECS, ensureIndexes } from '../../lib/db-indexes.js';
import {
  loadDispatchHistory, collectKpiStats,
  __internal as KPI_INTERNAL
} from '../../lib/kpi-stats.js';
import { usageOf, evidenceCountOf, ticketMarkerEntriesOf, groupDispatchLineages } from '../../lib/step-groups.js';
import { digestFeedback, isFreshDigest } from '../../lib/digest-feedback.js';
import { __internal as TERMINAL_INTERNAL } from '../../lib/dispatch-terminal.js';
import { __internal as SESSION_TELEMETRY_INTERNAL } from '../../lib/session-telemetry.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { AccountStore } from '../../lib/account-store.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { ObserverStateStore } from '../../lib/observer-state-store.js';
import { LINEAGE_QUERY_LIMIT } from '../../lib/task-cost-read.js';
import { establishAccount } from '../../lib/account-session.js';
import { MagicLinkStore } from '../../lib/email-auth.js';
import { __internal as pipelineInternal } from '../../lib/pipeline-loops.js';
import { stepsForAccountGroup, STEP_STATES } from '../../lib/milestone-funnel.js';
import { computeOwnershipReport } from '../../scripts/dry-run-workspace-ownership.mjs';
import { computeUrlKeyDuplicateReport } from '../../scripts/dry-run-urlkey-duplicates.mjs';
import { NO_REQUEST_RECORDS } from '../fixtures/request-usage-loader.js';
import { stepValuesOf, statusWordOf } from '../../lib/step-state.js';

// LIN-4178: no founder lookup: the fetched rows stand in for it (the pre-LIN-4178 behaviour).
const NO_FOUNDERS = async () => [];
// LIN-4201: the twins are snapshot rows with no request records, so the records function answers none, on purpose.

const uri = process.env.MONGODB_TEST_URI;
if (!uri && process.env.CI) {
  throw new Error(
    'MONGODB_TEST_URI must be set in CI: the Mongo smoke test must never silently skip'
  );
}

// Matches the research's own probe scale (354/400 concurrent binds threw
// E11000 against unpatched code) so this suite is measured at the scale the
// severity claim was made at, not a smaller one that might not reproduce it.
const CONCURRENCY = 400;

describe(
  'mongo-smoke (real MongoDB)',
  { skip: uri ? false : 'MONGODB_TEST_URI not set; skipping real-Mongo smoke tests (local dev)' },
  () => {
    let client;
    let db;
    let counter = 0;

    before(async () => {
      client = new MongoClient(uri);
      await client.connect();
      db = client.db(`mongo_smoke_${randomUUID().slice(0, 8)}`);
    });

    after(async () => {
      if (db) await db.dropDatabase();
      if (client) await client.close();
    });

    function freshCollection(name) {
      return db.collection(`${name}_${counter++}`);
    }

    // Engine witness: true on real MongoDB, false on MangoDB (which never
    // throws on a duplicate _id). If this suite is ever pointed at the wrong
    // engine, this is the assertion that fails and says so.
    test('engine witness: a bare duplicate _id insert throws on real MongoDB', async () => {
      const collection = freshCollection('engine-witness');
      const id = randomUUID();
      await collection.insertOne({ _id: id, v: 1 });

      await assert.rejects(
        () => collection.insertOne({ _id: id, v: 2 }),
        /E11000|duplicate key/i
      );
    });

    test('the LIN-1328 + LIN-1892 account-workspaces/workspaces indexes from db-indexes.js build on real MongoDB', async () => {
      const lin1328Specs = INDEX_SPECS.filter(
        (s) => s.collection === 'workspaces' || s.collection === 'account-workspaces'
      );
      assert.strictEqual(
        lin1328Specs.length,
        5,
        'expected exactly 5 index specs in db-indexes.js: the 4 LIN-1328 specs plus LIN-1892\'s account_workspaces_one_owner (asserted here, not redesigned)'
      );

      const { failed } = await ensureIndexes(db);
      const lin1328Failures = failed.filter(
        (f) => f.collection === 'workspaces' || f.collection === 'account-workspaces'
      );
      assert.deepStrictEqual(
        lin1328Failures,
        [],
        'none of the 5 index builds should fail against a clean real-Mongo db'
      );

      for (const spec of lin1328Specs) {
        const indexes = await db.collection(spec.collection).listIndexes().toArray();
        const match = indexes.find((ix) => JSON.stringify(ix.key) === JSON.stringify(spec.keySpec));
        assert.ok(match, `${spec.collection} is missing index ${JSON.stringify(spec.keySpec)}`);
        assert.strictEqual(
          !!match.unique,
          !!spec.options.unique,
          `${spec.collection} index ${JSON.stringify(spec.keySpec)} unique flag mismatch`
        );
        if (spec.options.name) {
          assert.strictEqual(match.name, spec.options.name, `${spec.collection} index ${JSON.stringify(spec.keySpec)} name mismatch`);
        }
        if (spec.options.partialFilterExpression) {
          assert.deepStrictEqual(
            match.partialFilterExpression,
            spec.options.partialFilterExpression,
            `${spec.collection} index ${JSON.stringify(spec.keySpec)} partialFilterExpression mismatch`
          );
        }
      }
    });

    // Builds every account-workspaces spec from INDEX_SPECS on a fresh
    // collection, the owner index included, as production has them.
    async function indexedAccountWorkspaces() {
      const collection = freshCollection('account-workspaces');
      for (const spec of INDEX_SPECS.filter((s) => s.collection === 'account-workspaces')) {
        await collection.createIndex(spec.keySpec, spec.options);
      }
      return collection;
    }

    test('clean unique {accountId, workspaceId} creation succeeds against a real unique index', async () => {
      // Stated setup changes (LIN-1892 N5), not a softened assertion: under S1
      // a workspace's first bind becomes its owner edge, which also carries
      // `role`, so a prior binder takes that slot and the pinned edge is a
      // plain member. The collection carries every account-workspaces index
      // (the {accountId, workspaceId} unique one included), because a
      // same-millisecond tie could otherwise mark the pinned edge owner too.
      const collection = await indexedAccountWorkspaces();
      const store = new AccountWorkspaceStore({ collection });
      const workspaceId = randomUUID();
      await store.bindAccountToWorkspace(randomUUID(), workspaceId);

      const edge = await store.bindAccountToWorkspace(randomUUID(), workspaceId);
      assert.deepStrictEqual(
        new Set(Object.keys(edge)),
        new Set(['_id', 'accountId', 'workspaceId', 'createdAt'])
      );
    });

    test('the owner edge carries no credentials: its key set is exactly {_id, accountId, workspaceId, createdAt, role} (LIN-1892)', async () => {
      const collection = await indexedAccountWorkspaces();
      const store = new AccountWorkspaceStore({ collection });
      const accountId = randomUUID();
      const workspaceId = randomUUID();

      const edge = await store.bindAccountToWorkspace(accountId, workspaceId);
      const stored = await collection.findOne({ accountId, workspaceId });

      const ownerKeys = new Set(['_id', 'accountId', 'workspaceId', 'createdAt', 'role']);
      assert.deepStrictEqual(new Set(Object.keys(edge)), ownerKeys, 'returned owner edge');
      assert.deepStrictEqual(new Set(Object.keys(stored)), ownerKeys, 're-read owner edge');
      assert.strictEqual(edge.role, 'owner');
      assert.strictEqual(stored.role, 'owner');
    });

    test('the owner index enforces one owner per workspace on real MongoDB, alongside the plain {workspaceId:1} index (LIN-1892)', async () => {
      const collection = await indexedAccountWorkspaces();
      const indexes = await collection.listIndexes().toArray();
      assert.ok(
        indexes.some((ix) => JSON.stringify(ix.key) === JSON.stringify({ workspaceId: 1 })),
        'the plain {workspaceId:1} index is present'
      );
      assert.ok(indexes.some((ix) => ix.name === 'account_workspaces_one_owner'), 'the owner index is present');

      const workspaceId = randomUUID();
      const a = { _id: randomUUID(), accountId: randomUUID(), workspaceId, createdAt: new Date() };
      const b = { _id: randomUUID(), accountId: randomUUID(), workspaceId, createdAt: new Date() };
      await collection.insertMany([a, b]);

      await collection.updateOne({ _id: a._id }, { $set: { role: 'owner' } });
      await assert.rejects(
        () => collection.updateOne({ _id: b._id }, { $set: { role: 'owner' } }),
        /E11000|duplicate key/i
      );
    });

    test('bindAccountToWorkspace: concurrent first binds by distinct accounts produce exactly one owner edge, no unhandled throw (LIN-1892 N4)', async () => {
      const collection = await indexedAccountWorkspaces();
      const store = new AccountWorkspaceStore({ collection });
      const workspaceId = randomUUID();
      const BINDERS = 10;

      const results = await Promise.allSettled(
        Array.from({ length: BINDERS }, () => store.bindAccountToWorkspace(randomUUID(), workspaceId))
      );

      const rejected = results.filter((r) => r.status === 'rejected');
      assert.deepStrictEqual(
        rejected,
        [],
        `bindAccountToWorkspace must never throw under a first-binder race, got ${rejected.length} rejection(s): ${rejected[0]?.reason}`
      );
      assert.strictEqual(await collection.countDocuments({ workspaceId }), BINDERS, 'one edge per binder');
      assert.strictEqual(await collection.countDocuments({ workspaceId, role: 'owner' }), 1, 'exactly one owner edge');
      const owners = results.filter((r) => r.value.role === 'owner');
      assert.strictEqual(owners.length, 1, 'exactly one bind reports itself as the owner');
    });

    test('createWorkspace: parallel duplicate creates produce exactly one record, no unhandled throw', async () => {
      const collection = freshCollection('workspaces');
      const store = new WorkspaceStore({ collection });
      const id = randomUUID();

      const results = await Promise.allSettled(
        Array.from({ length: CONCURRENCY }, (_, i) =>
          store.createWorkspace({ id, name: `Attempt ${i}`, urlKey: `dup-${id}` })
        )
      );

      const rejected = results.filter((r) => r.status === 'rejected');
      assert.deepStrictEqual(
        rejected,
        [],
        `createWorkspace must never throw under concurrency, got ${rejected.length} rejection(s): ${rejected[0]?.reason}`
      );

      const successes = results.filter((r) => r.status === 'fulfilled' && r.value.ok === true);
      assert.strictEqual(successes.length, 1, 'exactly one concurrent createWorkspace call should win');

      const all = await collection.find({ _id: id }).toArray();
      assert.strictEqual(all.length, 1, 'exactly one document should exist under this _id');
    });

    test('bindAccountToWorkspace: parallel duplicate binds produce exactly one edge, no unhandled throw', async () => {
      const collection = freshCollection('account-workspaces');
      // The unique index must exist BEFORE the concurrency probe, or the test
      // is not production-equivalent (and SERVER-18784 isn't reachable at all).
      await collection.createIndex({ accountId: 1, workspaceId: 1 }, { unique: true });
      const store = new AccountWorkspaceStore({ collection });
      const accountId = randomUUID();
      const workspaceId = randomUUID();

      const results = await Promise.allSettled(
        Array.from({ length: CONCURRENCY }, () => store.bindAccountToWorkspace(accountId, workspaceId))
      );

      const rejected = results.filter((r) => r.status === 'rejected');
      assert.deepStrictEqual(
        rejected,
        [],
        `bindAccountToWorkspace must never throw under concurrency, got ${rejected.length} rejection(s): ${rejected[0]?.reason}`
      );

      const edges = await collection.find({ accountId, workspaceId }).toArray();
      assert.strictEqual(edges.length, 1, 'exactly one edge should exist for this pair');
    });

    test('the ownership dry-run counts every workspace of a multi-workspace session and returns no identity on real MongoDB (LIN-1892 S1-1, S1-2)', async () => {
      // Its own db: the dry-run reads the bare `sessions`/`accounts`/
      // `account-workspaces` collections, not this suite's suffixed ones.
      const dryRunDb = client.db(`${db.databaseName}_dryrun`);
      try {
        await dryRunDb.collection('accounts').insertMany([
          { _id: 'acct-local', identities: [{ provider: 'local', scope: 'l', credentials: { token: 'SECRET-CRED-1' } }] },
          { _id: 'acct-mixed', identities: [{ provider: 'local', scope: 'm' }, { provider: 'linear', scope: 'm', credentials: { token: 'SECRET-CRED-2' } }] }
        ]);
        await dryRunDb.collection('account-workspaces').insertOne({ _id: 'e1', accountId: 'acct-mixed', workspaceId: 'org-a', createdAt: new Date() });
        await dryRunDb.collection('sessions').insertOne({
          _id: 'sid-SECRET',
          expires: new Date(Date.now() + 60_000),
          session: {
            workspaces: [
              { id: 'org-a', urlKey: 'a', accessToken: 'SECRET-AT-1' },
              { id: 'org-b', urlKey: 'b', accessToken: 'SECRET-AT-2' },
              { id: 'org-c', urlKey: 'c', refreshToken: 'SECRET-RT-3' }
            ]
          }
        });

        const report = await computeOwnershipReport({ db: dryRunDb });

        assert.strictEqual(report.totals.sessionWorkspaceEntries, 3, 'all three workspaces of the session are counted');
        assert.deepStrictEqual(report.c_sessionOnlyNoEdge.rows.map((r) => r.workspaceId), ['org-b', 'org-c']);
        assert.strictEqual(report.d_localOnlyAccounts.count, 1, 'only acct-local; acct-mixed also has linear');
        const json = JSON.stringify(report);
        for (const value of ['sid-SECRET', 'SECRET-AT-1', 'SECRET-AT-2', 'SECRET-RT-3', 'SECRET-CRED-1', 'SECRET-CRED-2']) {
          assert.ok(!json.includes(value), `the report must not contain ${value}`);
        }
      } finally {
        await dryRunDb.dropDatabase();
      }
    });

    test('the urlKey duplicate dry-run finds a collision across all holder stores and keeps secrets out on real MongoDB (LIN-3381 S1.1)', async () => {
      const dryRunDb = client.db(`${db.databaseName}_urlkeydup`);
      try {
        const t = new Date('2026-09-01T00:00:00.000Z');
        await dryRunDb.collection('proxy-tokens').insertOne({ _id: 'p1', urlKey: 'k', createdBy: 'acct-aaaaaaaa-1', createdAt: t, tokenHash: 'SECRET-HASH' });
        await dryRunDb.collection('dispatch-tokens').insertOne({ _id: 'd1', urlKey: 'k', createdBy: 'acct-bbbbbbbb-2', createdAt: t, tokenHash: 'SECRET-HASH' });
        await dryRunDb.collection('connections').insertOne({
          _id: 'acct-cccccccc-3::jira::u', accountId: 'acct-cccccccc-3', provider: 'jira',
          credentials: { accessToken: 'SECRET-CRED' }, referents: [{ urlKey: 'k', provider: 'jira' }], createdAt: t
        });
        await dryRunDb.collection('sessions').insertOne({
          _id: 'sid-SECRET', expires: new Date(Date.now() + 60_000),
          session: { workspaces: [{ id: 'org-a', urlKey: 'k', accessToken: 'SECRET-AT' }, { id: 'org-b', urlKey: 'other', accessToken: 'SECRET-AT' }] }
        });

        const report = await computeUrlKeyDuplicateReport({ db: dryRunDb });

        assert.strictEqual(report.collisions.count, 1);
        assert.strictEqual(report.collisions.rows[0].holders.length, 3);
        assert.strictEqual(report.liveSessionHolders.liveKeys, 2, 'both workspaces of the session are counted');
        const json = JSON.stringify(report);
        for (const value of ['SECRET-HASH', 'SECRET-CRED', 'SECRET-AT', 'sid-SECRET', 'acct-aaaaaaaa-1']) {
          assert.ok(!json.includes(value), `the report must not contain ${value}`);
        }
      } finally {
        await dryRunDb.dropDatabase();
      }
    });

    // --- LIN-3142: the owner backfill under real interleaving (plan G11) ---
    // MangoDB serialises writers, so only real MongoDB can show the backfill's
    // one-owner guarantee under contention. `runOwnerBackfill` reads the bare
    // `accounts`/`account-workspaces` collections, which this suite's suffixed
    // `freshCollection` names can't provide, so every case gets its OWN
    // database (never reused: a leftover owner edge would change the next
    // case's targets) and drops it in `finally`. The module is loaded lazily
    // so a load failure fails only these cases, not the whole real-Mongo suite.
    const OB_PIN_ACCOUNT = 'e7e948a4-2951-4af4-b60e-572a473a491e';
    const OB_PIN_LINEAR_SCOPE = 'beb9398c-83b5-4d06-b65e-78d19bb0d2f7';
    const OB_PRE = new Date('2026-09-01T00:00:00.000Z');
    const obSilent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
    let obCounter = 0;

    async function withOwnerBackfillDb(fn) {
      const { runOwnerBackfill, planOwnerBackfill, executeOwnerBackfill } = await import('../../lib/owner-backfill.js');
      const caseDb = client.db(`${db.databaseName}_ownerbackfill_${obCounter++}`);
      try {
        await ensureIndexes(caseDb, { logger: { warn() {} } });
        await caseDb.collection('accounts').insertOne({
          _id: OB_PIN_ACCOUNT,
          identities: [{ provider: 'linear', scope: OB_PIN_LINEAR_SCOPE }]
        });
        await fn({ caseDb, edges: caseDb.collection('account-workspaces'), runOwnerBackfill, planOwnerBackfill, executeOwnerBackfill });
      } finally {
        await caseDb.dropDatabase();
      }
    }

    function obEdge(accountId, workspaceId, extra = {}) {
      return { _id: randomUUID(), accountId, workspaceId, createdAt: OB_PRE, ...extra };
    }

    function assertRunsClean(results, label) {
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.deepStrictEqual(rejected, [], `${label}: runOwnerBackfill must never reject, got ${rejected.length}: ${rejected[0]?.reason}`);
      for (const { value } of results) {
        assert.strictEqual(value.skipped, null, `${label}: no gate skipped`);
        assert.strictEqual(value.counts.failed, 0, `${label}: no failed write under contention`);
        assert.strictEqual(
          value.counts.assigned + value.counts.raced + value.counts.failed,
          value.counts.targets,
          `${label}: every target a run saw is assigned, raced or failed`
        );
      }
    }

    const sum = (results, key) => results.reduce((n, r) => n + r.value.counts[key], 0);

    test('owner backfill: 8 concurrent runs over 20 ownerless workspaces give each exactly one owner and one John edge (LIN-3142 G11a)', async () => {
      await withOwnerBackfillDb(async ({ caseDb, edges, runOwnerBackfill }) => {
        const workspaceIds = Array.from({ length: 20 }, (_, i) => `ob-ws-${String(i).padStart(2, '0')}`);
        // Even: John already a plain member (promote path). Odd: John absent (insert path).
        await edges.insertMany(workspaceIds.flatMap((workspaceId, i) => [
          obEdge(randomUUID(), workspaceId),
          ...(i % 2 === 0 ? [obEdge(OB_PIN_ACCOUNT, workspaceId)] : [])
        ]));

        const results = await Promise.allSettled(
          Array.from({ length: 8 }, () => runOwnerBackfill({ db: caseDb, write: true, logger: obSilent }))
        );

        assertRunsClean(results, 'G11a');
        assert.strictEqual(sum(results, 'assigned'), 20, 'each workspace assigned exactly once across all runs');
        for (const workspaceId of workspaceIds) {
          assert.strictEqual(await edges.countDocuments({ workspaceId, role: 'owner' }), 1, `${workspaceId}: one owner`);
          assert.strictEqual(await edges.countDocuments({ workspaceId, accountId: OB_PIN_ACCOUNT }), 1, `${workspaceId}: one John edge`);
          assert.strictEqual(
            (await edges.findOne({ workspaceId, role: 'owner' })).accountId,
            OB_PIN_ACCOUNT,
            `${workspaceId}: the owner is John`
          );
        }
      });
    });

    // Its `raced` counts come from the upsert-found-John's-edge and
    // modifiedCount-0 paths, not from a pair-index E11000: MongoDB 8 retries a
    // same-key upsert collision on the server, so that branch is not reliably
    // reachable here. G11c is the case that drives E11000 → raced.
    test('owner backfill: 12 concurrent runs on one insert-path workspace leave one John edge and one owner, with no failed write (LIN-3142 G11b)', async () => {
      await withOwnerBackfillDb(async ({ caseDb, edges, runOwnerBackfill }) => {
        const workspaceId = 'ob-ws-single';
        await edges.insertOne(obEdge(randomUUID(), workspaceId));

        const results = await Promise.allSettled(
          Array.from({ length: 12 }, () => runOwnerBackfill({ db: caseDb, write: true, logger: obSilent }))
        );

        assertRunsClean(results, 'G11b');
        assert.strictEqual(sum(results, 'assigned'), 1);
        assert.strictEqual(await edges.countDocuments({ workspaceId, accountId: OB_PIN_ACCOUNT }), 1, 'one John edge');
        assert.strictEqual(await edges.countDocuments({ workspaceId, role: 'owner' }), 1, 'one owner');
      });
    });

    // The acceptance instrument for flag F2. The plan is computed BEFORE any
    // rival moves, then the writer races 20 rival promotes, so the writer's
    // insert-as-owner genuinely contends with a rival's owner mark. (Racing
    // `runOwnerBackfill` itself is vacuous: its gate reads let every rival
    // finish before the edge read, so it plans `targets=0`.) A lost
    // insert-as-owner must be E11000 → `raced` and leave no John edge at all.
    test('owner backfill: a precomputed plan raced against rival owner promotes on 20 workspaces gives one owner each, at least one raced, and no stray John edge where the rival won (LIN-3142 G11c)', async () => {
      await withOwnerBackfillDb(async ({ edges, planOwnerBackfill, executeOwnerBackfill }) => {
        const rivals = Array.from({ length: 20 }, (_, i) => obEdge(randomUUID(), `ob-ws-rival-${String(i).padStart(2, '0')}`));
        await edges.insertMany(rivals);
        const plan = planOwnerBackfill({ edges: await edges.find({}).toArray(), mergedInto: new Map(), johnAccountId: OB_PIN_ACCOUNT });
        assert.strictEqual(plan.targets.length, 20, 'every workspace is a target');
        assert.ok(plan.targets.every((t) => t.promoteEdgeId === null), 'all on the insert path: John has no edge');

        const promoteRival = async (rival) => {
          try {
            await edges.updateOne({ _id: rival._id, role: { $ne: 'owner' } }, { $set: { role: 'owner' } });
          } catch (err) {
            if (err.code !== 11000) throw err;
          }
        };
        const settled = await Promise.allSettled([
          executeOwnerBackfill({ edgesCollection: edges, plan, johnAccountId: OB_PIN_ACCOUNT, logger: obSilent }),
          ...rivals.map(promoteRival)
        ]);

        assert.deepStrictEqual(settled.filter((r) => r.status === 'rejected'), [], 'no rejection from either side');
        const result = settled[0].value;
        assert.strictEqual(result.failed, 0, 'a lost insert-as-owner is raced, never failed');
        assert.strictEqual(result.assigned + result.raced, 20, 'every target is assigned or raced');
        assert.ok(result.raced >= 1, `the race must actually contend: at least one target raced, got raced=${result.raced}`);
        for (const rival of rivals) {
          const { workspaceId } = rival;
          const owners = await edges.find({ workspaceId, role: 'owner' }).toArray();
          assert.strictEqual(owners.length, 1, `${workspaceId}: exactly one owner`);
          assert.strictEqual(
            await edges.countDocuments({ workspaceId, accountId: OB_PIN_ACCOUNT }),
            owners[0].accountId === OB_PIN_ACCOUNT ? 1 : 0,
            owners[0].accountId === OB_PIN_ACCOUNT
              ? `${workspaceId}: John won, with exactly one John edge`
              : `${workspaceId}: the rival won, so no stray plain John edge`
          );
        }
      });
    });

    test('owner backfill: a John edge with role:null is promoted on real MongoDB ($ne:\'owner\' matches null) (LIN-3142 G11d)', async () => {
      await withOwnerBackfillDb(async ({ caseDb, edges, runOwnerBackfill }) => {
        const workspaceId = 'ob-ws-null-role';
        const john = obEdge(OB_PIN_ACCOUNT, workspaceId, { role: null });
        await edges.insertMany([john, obEdge(randomUUID(), workspaceId)]);

        const report = await runOwnerBackfill({ db: caseDb, write: true, logger: obSilent });

        assert.strictEqual(report.counts.assigned, 1);
        assert.strictEqual(report.counts.alreadyMember, 1);
        assert.strictEqual(report.counts.raced, 0);
        assert.strictEqual((await edges.findOne({ _id: john._id })).role, 'owner');
        assert.strictEqual(await edges.countDocuments({ workspaceId }), 2, 'promoted in place, no edge added');
      });
    });

    // --- LIN-1338: linkIdentity cross-document race + unique backstop ---

    test('the accounts_identity_unique index (LIN-1338) builds on real MongoDB with unique and sparse set', async () => {
      const accountsSpec = INDEX_SPECS.find(
        (s) => s.collection === 'accounts' && s.options.name === 'accounts_identity_unique'
      );
      assert.ok(accountsSpec, 'expected an accounts_identity_unique spec in db-indexes.js');

      const { failed } = await ensureIndexes(db);
      const accountsFailure = failed.find((f) => f.collection === 'accounts');
      assert.strictEqual(
        accountsFailure,
        undefined,
        'the accounts index build should not fail against a clean real-Mongo db'
      );

      const indexes = await db.collection('accounts').listIndexes().toArray();
      const match = indexes.find((ix) => ix.name === 'accounts_identity_unique');
      assert.ok(match, 'accounts_identity_unique index should exist');
      assert.strictEqual(match.unique, true, 'accounts_identity_unique should be unique');
      assert.strictEqual(match.sparse, true, 'accounts_identity_unique should be sparse');
    });

    test('linkIdentity: 400 parallel links of the same identity to different accounts produce exactly one winner', async () => {
      const collection = freshCollection('accounts');
      await collection.createIndex(
        { 'identities.provider': 1, 'identities.scope': 1 },
        { unique: true, sparse: true, name: 'accounts_identity_unique' }
      );
      const store = new AccountStore({ collection });

      const accounts = await Promise.all(
        Array.from({ length: CONCURRENCY }, () => store.createAccount())
      );

      const results = await Promise.allSettled(
        accounts.map((account) => store.linkIdentity(account._id, 'github', 'shared/repo', {}))
      );

      const rejected = results.filter((r) => r.status === 'rejected');
      assert.deepStrictEqual(
        rejected,
        [],
        `linkIdentity must never throw under concurrency, got ${rejected.length} rejection(s): ${rejected[0]?.reason}`
      );

      const fulfilled = results.map((r) => r.value);
      const winners = fulfilled.filter((r) => r.ok === true);
      const conflicts = fulfilled.filter((r) => r.ok === false && r.conflict);

      assert.strictEqual(winners.length, 1, 'exactly one concurrent linkIdentity call should win');
      assert.strictEqual(
        conflicts.length,
        CONCURRENCY - 1,
        'every other call should get an explicit conflict signal'
      );

      const winnerAccountId = winners[0].account._id;
      for (const conflict of conflicts) {
        assert.strictEqual(
          conflict.conflict.accountId,
          winnerAccountId,
          'every conflict should name the actual winning account'
        );
      }

      const holders = await collection
        .find({ identities: { $elemMatch: { provider: 'github', scope: 'shared/repo' } } })
        .toArray();
      assert.strictEqual(holders.length, 1, 'exactly one account should hold the identity');
      assert.strictEqual(holders[0]._id, winnerAccountId);
    });

    test('linkIdentity: conflict signal is correct for a non-first-element identity', async () => {
      // MangoDB's unique index is not multikey-aware (only checks the first
      // array element); real Mongo is. This pins the `$elemMatch` pre-check
      // path, which is what covers that gap, on the engine that can actually
      // prove it.
      const collection = freshCollection('accounts');
      await collection.createIndex(
        { 'identities.provider': 1, 'identities.scope': 1 },
        { unique: true, sparse: true, name: 'accounts_identity_unique' }
      );
      const store = new AccountStore({ collection });

      const accountA = await store.createAccount();
      const accountB = await store.createAccount();

      await store.linkIdentity(accountA._id, 'linear', 'org-1', {});
      await store.linkIdentity(accountA._id, 'github', 'owner/repo', {});

      const result = await store.linkIdentity(accountB._id, 'github', 'owner/repo', {});

      assert.strictEqual(result.ok, false);
      assert.deepStrictEqual(result.conflict, { accountId: accountA._id });
    });

    test('linkIdentity: two identity-less accounts can be created with the unique sparse index present', async () => {
      const collection = freshCollection('accounts');
      await collection.createIndex(
        { 'identities.provider': 1, 'identities.scope': 1 },
        { unique: true, sparse: true, name: 'accounts_identity_unique' }
      );
      const store = new AccountStore({ collection });

      const accountA = await store.createAccount();
      const accountB = await store.createAccount();

      assert.deepStrictEqual(accountA.identities, []);
      assert.deepStrictEqual(accountB.identities, []);

      assert.ok(await store.getAccount(accountA._id), 'account A should be retrievable');
      assert.ok(await store.getAccount(accountB._id), 'account B should be retrievable');
    });

    test('linkIdentity: concurrent different identities on the same account all survive (no clobber)', async () => {
      const collection = freshCollection('accounts');
      await collection.createIndex(
        { 'identities.provider': 1, 'identities.scope': 1 },
        { unique: true, sparse: true, name: 'accounts_identity_unique' }
      );
      const store = new AccountStore({ collection });
      const account = await store.createAccount();

      const identities = [
        ['linear', 'org-1'],
        ['github', 'owner/repo-a'],
        ['github', 'owner/repo-b']
      ];

      const results = await Promise.allSettled(
        identities.map(([provider, scope]) => store.linkIdentity(account._id, provider, scope, {}))
      );

      const rejected = results.filter((r) => r.status === 'rejected');
      assert.deepStrictEqual(
        rejected,
        [],
        `linkIdentity must never throw under concurrency, got ${rejected.length} rejection(s): ${rejected[0]?.reason}`
      );

      const fulfilled = results.map((r) => r.value);
      assert.ok(
        fulfilled.every((r) => r.ok === true),
        'every concurrent link to the same account should succeed'
      );

      const fetched = await store.getAccount(account._id);
      assert.strictEqual(fetched.identities.length, identities.length, 'all identities should survive');
      for (const [provider, scope] of identities) {
        assert.ok(
          fetched.identities.some((i) => i.provider === provider && i.scope === scope),
          `expected (${provider}, ${scope}) to survive concurrent linking`
        );
      }
    });

    // --- LIN-1348: establishAccount mint-race orchestration (real MongoDB) ---
    //
    // linkIdentity's own cross-document race is already proven above
    // (:195-243). This proves the ORCHESTRATION layered on top in
    // lib/account-session.js: mint (:55-59) -> linkIdentity (:63) -> E11000
    // conflict (:64-76) -> deleteAccount orphan (:77) -> adopt winner (:78).
    // A naive witness (all ok:true, one holder, zero orphans) can false-green
    // on a schedule that happens to serialize into the existingOwner-reuse
    // branch and never actually reaches the E11000/adopt path at all — so
    // this also spies createAccount/deleteAccount call counts:
    // createAccountCalls>1 proves a genuine mint collision occurred, and
    // deleteAccountCalls===createAccountCalls-1 proves every losing minter's
    // orphan was cleaned up. A serialized schedule can't satisfy both (later
    // calls would see existingOwner and skip minting entirely, collapsing
    // createAccountCalls toward 1 and deleteAccountCalls toward 0).

    test('establishAccount: 400 concurrent first sign-ins for the SAME identity mint-race, conflict, and adopt on real MongoDB (LIN-1348)', async () => {
      const collection = freshCollection('accounts');
      await collection.createIndex(
        { 'identities.provider': 1, 'identities.scope': 1 },
        { unique: true, sparse: true, name: 'accounts_identity_unique' }
      );
      const accountStore = new AccountStore({ collection });
      const accountWorkspaceStore = new AccountWorkspaceStore({
        collection: freshCollection('account-workspaces')
      });

      let createAccountCalls = 0;
      let deleteAccountCalls = 0;
      const spiedStore = {
        createAccount: (...args) => {
          createAccountCalls++;
          return accountStore.createAccount(...args);
        },
        deleteAccount: (...args) => {
          deleteAccountCalls++;
          return accountStore.deleteAccount(...args);
        },
        findAccountByIdentity: (...args) => accountStore.findAccountByIdentity(...args),
        linkIdentity: (...args) => accountStore.linkIdentity(...args)
      };

      const results = await Promise.allSettled(
        Array.from({ length: CONCURRENCY }, () =>
          establishAccount({}, spiedStore, accountWorkspaceStore, 'github', 'race-identity', {}, 'ws-race')
        )
      );

      const rejected = results.filter((r) => r.status === 'rejected');
      assert.deepStrictEqual(
        rejected,
        [],
        `establishAccount must never throw under concurrency, got ${rejected.length} rejection(s): ${rejected[0]?.reason}`
      );

      const fulfilled = results.map((r) => r.value);
      assert.ok(
        fulfilled.every((r) => r.ok === true),
        'every concurrent first sign-in for the same identity must succeed, no false conflict for a loser'
      );

      const winnerAccountId = fulfilled[0].accountId;
      assert.ok(
        fulfilled.every((r) => r.accountId === winnerAccountId),
        'every caller must land on the SAME winning account'
      );

      const holders = await collection
        .find({ identities: { $elemMatch: { provider: 'github', scope: 'race-identity' } } })
        .toArray();
      assert.strictEqual(holders.length, 1, 'exactly one account should hold the identity');
      assert.strictEqual(holders[0]._id, winnerAccountId);

      const allAccounts = await collection.find({}).toArray();
      assert.strictEqual(
        allAccounts.length,
        1,
        'no zero-identity orphan account should remain from a losing mint'
      );

      assert.ok(
        createAccountCalls > 1,
        `expected a genuine mint collision (multiple concurrent createAccount calls), got ${createAccountCalls}`
      );
      assert.strictEqual(
        deleteAccountCalls,
        createAccountCalls - 1,
        'every losing minter must clean up its own orphan (adoption path), and only the losers'
      );
    });

    // --- LIN-2285 close-out ledger item 1: merged-identity establishAccount
    // path on real MongoDB ---
    //
    // The primary LIN-2285 fix canonicalizes the merged side of an
    // account-merge decision inside `establishAccount`. The LIN-1348 test
    // above only drives the MINT-race path (`minted && conflict`); it never
    // touches `linkIdentity`'s duplicate-key (`err.code === 11000`) arm on an
    // EXISTING (non-minted) account, nor `_mergeIdentity`'s `arrayFilters`
    // write — both directly upstream of the ids this fix canonicalizes, and
    // both unexercised against real MongoDB per the implementation review's
    // "What CI Did Not Prove" ledger (item 1).

    test('establishAccount: same-account no-op re-link of an already-merged identity exercises _mergeIdentity\'s arrayFilters write on real MongoDB (LIN-2285)', async () => {
      const collection = freshCollection('accounts');
      await collection.createIndex(
        { 'identities.provider': 1, 'identities.scope': 1 },
        { unique: true, sparse: true, name: 'accounts_identity_unique' }
      );
      const accountStore = new AccountStore({ collection });
      const accountWorkspaceStore = new AccountWorkspaceStore({
        collection: freshCollection('account-workspaces')
      });

      const a = await accountStore.createAccount();
      await accountStore.linkIdentity(a._id, 'linear', 'viewer-a-real', { token: 'a-token' });
      const b = await accountStore.createAccount();
      await accountStore.linkIdentity(b._id, 'linear', 'viewer-b-real', { token: 'b-token-stale' });
      const merged = await accountStore.mergeAccounts(a._id, b._id, { accountWorkspaceStore });
      assert.strictEqual(merged.ok, true);

      // Session already on the canonical absorber A signs in with B's
      // (now merged-away) identity. Step 1(b)'s equality fallthrough
      // applies: resolvedOwnerId (A) === session.accountId (A), so this is a
      // same-account no-op — no conflict raised — and `accountId` stays raw
      // (B, the identity's real current owner) for the `linkIdentity` call
      // two lines later. B already owns this identity, so `linkIdentity`
      // routes to `_mergeIdentity`'s `arrayFilters` update, not the $push
      // branch.
      const session = { accountId: a._id };
      const result = await establishAccount(session, accountStore, accountWorkspaceStore, 'linear', 'viewer-b-real', { token: 'b-token-fresh' }, 'ws-real-noop');

      assert.strictEqual(result.ok, true, 'no conflict for the same-account no-op case');
      assert.strictEqual(result.accountId, a._id, 'canonicalized before the session write');
      assert.strictEqual(session.accountId, a._id);

      const bDoc = await accountStore.getAccount(b._id);
      const identity = bDoc.identities.find(i => i.provider === 'linear' && i.scope === 'viewer-b-real');
      assert.ok(identity, 'the identity is still registered on B — mergeAccounts never migrates identities[]');
      assert.strictEqual(identity.credentials.token, 'b-token-fresh', 'arrayFilters credentials merge actually wrote through on real MongoDB, not just MangoDB');
    });

    test('establishAccount: many pre-existing accounts racing to link the SAME new identity exercise linkIdentity\'s E11000 arm through the (c) race-sibling branch on real MongoDB (LIN-2285)', async () => {
      const collection = freshCollection('accounts');
      await collection.createIndex(
        { 'identities.provider': 1, 'identities.scope': 1 },
        { unique: true, sparse: true, name: 'accounts_identity_unique' }
      );
      const accountStore = new AccountStore({ collection });
      const accountWorkspaceStore = new AccountWorkspaceStore({
        collection: freshCollection('account-workspaces')
      });

      // Many DISTINCT, already-established accounts (none minted by this
      // call — every establishAccount call below takes the `!minted` branch)
      // race to link the same brand-new identity. Each sees no owner at its
      // own pre-check, so each attempts the guarded $push; the
      // `accounts_identity_unique` index lets only one through, and every
      // loser's push throws E11000. `linkIdentity: 400 parallel links`
      // (above) exercises the E11000 catch directly on `accountStore.linkIdentity`;
      // this exercises it through `establishAccount`'s (c) `!minted &&
      // linked.conflict` branch instead — what LIN-2285 changed — which a
      // 2-way race could dodge by resolving via the plain sequential
      // owner-check instead of the write-time catch, so this uses the same
      // order of magnitude as the file's other race tests to make a genuine
      // E11000 collision as close to certain as a real-Mongo race gets.
      const RACERS = 20;
      const contenders = await Promise.all(Array.from({ length: RACERS }, () => accountStore.createAccount()));

      const results = await Promise.allSettled(
        contenders.map((account, i) =>
          establishAccount({ accountId: account._id }, accountStore, accountWorkspaceStore, 'linear', 'race-real-id', {}, `ws-race-${i}`)
        )
      );

      assert.ok(results.every(r => r.status === 'fulfilled'), 'establishAccount must never throw under a real duplicate-key race');
      const outcomes = results.map(r => r.value);

      const winners = outcomes.filter(r => r.ok === true);
      const losers = outcomes.filter(r => r.ok === false);
      assert.strictEqual(winners.length, 1, 'exactly one racer wins the identity outright');
      assert.strictEqual(losers.length, RACERS - 1, 'every other racer observes a conflict rather than a silent double-link');
      assert.ok(losers.every(r => r.conflict), 'every loser gets a conflict, not a bare unhandled failure');
      assert.ok(losers.every(r => r.conflict.accountId === winners[0].accountId),
        'every loser\'s propagated conflict names the real winner, resolved via resolveCanonicalDegraded against real MongoDB');

      const holders = await collection
        .find({ identities: { $elemMatch: { provider: 'linear', scope: 'race-real-id' } } })
        .toArray();
      assert.strictEqual(holders.length, 1, 'exactly one account holds the identity after the race');
      assert.strictEqual(holders[0]._id, winners[0].accountId);
    });

    // --- LIN-1343/LIN-1357: addFeedback atomic $push + terminal-wake CAS ---
    //
    // account-store.test.js's concurrency pins run only against MangoDB (a
    // mock's findOneAndUpdate is atomic by construction there, so it never
    // vacuously "proves" real-engine correctness). Things unproven against
    // production MongoDB specifically: (1) the $push + findOneAndUpdate/
    // returnDocument:'after' shape actually appends under concurrency there,
    // (2) $ne:true matches an ABSENT field there too (terminalWakeEnqueued was
    // absent-or-true, never false), and (3, LIN-1357) the re-keyed witness —
    // `terminalWakeItems: { $ne: docId }` / `$addToSet` — CASes correctly per
    // producing item on real MongoDB, including two DISTINCT beat items on one
    // edge each winning their own slot under concurrent writers.

    function freshDispatchStore(name) {
      const collection = freshCollection(`${name}-queue`);
      const historyCollection = freshCollection(`${name}-history`);
      return new DispatchQueueStore({ collection, historyCollection });
    }

    test('addFeedback: 20 concurrent calls on one item all persist on real MongoDB (LIN-1343)', async () => {
      const store = freshDispatchStore('feedback-append');
      const item = await store.addItem('acme', {
        prompt: 'do the thing',
        kind: 'implementation',
        issueIdentifier: 'LIN-42'
      });
      await store.takeItem(item._id, 'acme', 'token-a');

      const N = 20;
      const results = await Promise.all(
        Array.from({ length: N }, (_, i) =>
          store.addFeedback(item._id, 'acme', { message: `heartbeat ${i}` }, 'token-a')
        )
      );

      assert.ok(results.every((r) => r && r.success), 'every concurrent caller still reports success');
      const stored = await store.historyCollection.findOne({ _id: item._id });
      assert.strictEqual(
        stored.feedback.length,
        N,
        `all ${N} concurrent entries must be stored on real MongoDB, not just the last writer`
      );
    });

    test('addFeedback: terminalWakeItems $ne CAS matches an absent field and enqueues exactly one wake on real MongoDB (LIN-1343/LIN-1357)', async () => {
      const store = freshDispatchStore('feedback-wake');
      const child = await store.addItem('acme', {
        prompt: 'do the thing',
        kind: 'implementation',
        issueIdentifier: 'LIN-42',
        reportsTo: 'parent-S1',
        subscription: 'everything'
      });
      await store.takeItem(child._id, 'acme', 'token-a');

      // child.terminalWakeItems is ABSENT at this point (never initialised —
      // the ticket forbids a migration). If array-$ne failed to match an absent
      // field on real MongoDB, every one of these CAS attempts would report
      // matchedCount 0 and silently suppress the wake (LIN-1355's live failure
      // mode) instead of racing to exactly one winner.
      const N = 20;
      await Promise.all(
        Array.from({ length: N }, () =>
          store.addFeedback(child._id, 'acme', { message: '[done] shipped' }, 'token-a')
        )
      );

      const queued = await store.collection.find({ urlKey: 'acme', kind: 'wake' }).toArray();
      assert.strictEqual(
        queued.length,
        1,
        `exactly one wake must be enqueued for ${N} concurrent duplicate terminals on real MongoDB`
      );

      const edge = await store.historyCollection.findOne({ _id: child._id });
      assert.ok(
        (edge.terminalWakeItems || []).includes(child._id),
        'the witness set durably records the producing item on the edge'
      );
      assert.strictEqual(edge.terminalWakeItems.length, 1, 'one producing item, one slot — no duplicates from the N racers');

      // LIN-1698 Phase 1 (review ledger item 1): the witness SHAPE, read back
      // off real MongoDB. Every other shape assertion for wakeWitnessMeta runs
      // against the mock whose dot-path `$set` support this same change
      // authored — the mock proving itself. This is the one read-back that is
      // not circular: real Mongo applied the combined `$addToSet` + dot-path
      // `$set`, and the document it produced is asserted here.
      const witness = edge.wakeWitnessMeta?.[child._id];
      assert.ok(witness, 'real MongoDB seeded wakeWitnessMeta, keyed by the producing item id');

      // feedbackIndex is the CAS WINNER's own append position, and under N
      // concurrent racers the winner is not necessarily the first appender —
      // so this asserts the contract (a valid index pointing at a terminal
      // entry), never a fixed number. An earlier revision of this test pinned
      // it to 0; that passed locally and on the PR run and failed on main with
      // actual 3, because which racer wins the CAS is genuinely nondeterministic.
      assert.ok(
        Number.isInteger(witness.feedbackIndex) &&
          witness.feedbackIndex >= 0 &&
          witness.feedbackIndex < edge.feedback.length,
        `feedbackIndex ${witness.feedbackIndex} must index into the stored feedback array (length ${edge.feedback.length})`
      );
      assert.match(
        edge.feedback[witness.feedbackIndex].message,
        /^\[done\]/,
        'it indexes the terminal feedback entry that won the CAS'
      );
      assert.strictEqual(witness.attempt, 0, 'the implicit live-path slot');
      assert.strictEqual(
        witness.mintedWakeId,
        queued[0]._id,
        'stamped with the id of the wake row real MongoDB actually minted'
      );
      assert.ok(witness.lastAttemptAt instanceof Date, 'round-trips as a BSON date, not a string');

      // The row fields the archive hop must carry, present pre-claim on the
      // real engine (the mock covers the post-archive half).
      assert.strictEqual(queued[0].producingItemId, child._id);
      assert.strictEqual(queued[0].producingItemAttempt, 0);
    });

    // --- LIN-1470 (review ledger L2): the lineage `$in` query's real plan ---
    //
    // The task cost read's sibling query (lib/task-cost-read.js since LIN-4404; first the list endpoint's lineage
    // join) issues, via listHistory:
    //   find({urlKey, stepId: {$in: anchors}}, {projection: {prompt: 0}})
    //     .sort({resolvedAt: -1}).skip(0).limit(LINEAGE_QUERY_LIMIT)
    // The review flagged that {urlKey, stepId} covers the PREDICATE but not
    // the {resolvedAt: -1} SORT, and predicted the real failure mode was "the
    // 32MB sort-memory limit erroring". Only real Mongo can answer that —
    // MangoDB has no query planner and no explain() — so it is answered here.

    // The exact query the read issues, with the cap imported from its owner
    // (LIN-1494 F2 tidy — no hand-mirrored constant; LIN-4404 moved it).
    const lineageCursor = (collection, anchors) =>
      collection
        .find({ urlKey: 'acme', stepId: { $in: anchors } }, { projection: { prompt: 0 } })
        .sort({ resolvedAt: -1 })
        .skip(0)
        .limit(LINEAGE_QUERY_LIMIT);

    function findStage(stage, name) {
      if (!stage) return null;
      if (stage.stage === name) return stage;
      return findStage(stage.inputStage, name);
    }

    async function seedLineages(collection, { lineages, perLineage, noise }) {
      const anchors = [];
      const docs = [];
      for (let a = 0; a < lineages; a++) {
        const anchor = randomUUID();
        anchors.push(anchor);
        for (let m = 0; m < perLineage; m++) {
          docs.push({
            _id: randomUUID(), urlKey: 'acme', stepId: anchor, status: 'taken',
            dispatchedAt: new Date(Date.now() - m * 1000),
            resolvedAt: new Date(Date.now() - m * 500),
            // The multi-KB field `projection: {prompt: 0}` exists to keep out
            // (the H12/503 incidents f5a94a53/15ca7b47).
            prompt: 'x'.repeat(5000),
            feedback: [{ message: '[done] ok', timestamp: new Date(), stepId: anchor }]
          });
        }
      }
      for (let n = 0; n < noise; n++) {
        docs.push({
          _id: randomUUID(), urlKey: 'acme', stepId: randomUUID(), status: 'taken',
          resolvedAt: new Date(), prompt: 'x'.repeat(5000), feedback: []
        });
      }
      await collection.insertMany(docs);
      return anchors;
    }

    test('lineage $in query is served by the {urlKey, stepId} index, not a collection scan (LIN-1470 L2)', async () => {
      const collection = freshCollection('lineage-explain');
      // Build the index from the SHIPPED spec, so this can't drift from
      // db-indexes.js and quietly explain a different shape than production.
      const spec = INDEX_SPECS.find(
        (s) => s.collection === 'dispatch-history' &&
          JSON.stringify(s.keySpec) === JSON.stringify({ urlKey: 1, stepId: 1 })
      );
      assert.ok(spec, 'expected the {urlKey, stepId} dispatch-history spec (LIN-1468) in db-indexes.js');
      await collection.createIndex(spec.keySpec, spec.options);

      // 25 anchors x 8 rows = 200 lineage rows among 3000 unrelated rows —
      // a full page's worth of anchors fanned out in ONE $in, which is the
      // shape only the list endpoint produces (`_collectGroupFeedback` on the
      // `:id` seam sends a single anchor).
      const anchors = await seedLineages(collection, { lineages: 25, perLineage: 8, noise: 3000 });

      const explained = await lineageCursor(collection, anchors).explain('executionStats');
      const stats = explained.executionStats;

      const ixscan = findStage(stats.executionStages, 'IXSCAN');
      assert.ok(ixscan, 'the lineage query must be served by an index scan, not a COLLSCAN');
      assert.strictEqual(
        ixscan.indexName,
        'urlKey_1_stepId_1',
        'the lineage query must use the LIN-1468 {urlKey, stepId} index'
      );
      assert.strictEqual(
        findStage(stats.executionStages, 'COLLSCAN'),
        null,
        'no collection scan may appear in the winning plan'
      );

      // Cost is bounded by the MATCHED lineage, not by history size: 200 of
      // 3200 docs touched. This is the property the H12/503 incidents care about.
      assert.strictEqual(stats.nReturned, 200, 'exactly the seeded lineage rows come back');
      assert.strictEqual(stats.totalDocsExamined, 200, 'only matched lineage docs are fetched');
      assert.ok(
        stats.totalKeysExamined < 400,
        `index keys examined should track the matched set, got ${stats.totalKeysExamined}`
      );
    });

    test('the lineage sort is blocking but spills to disk rather than erroring (LIN-1470 L2 risk model)', async () => {
      const collection = freshCollection('lineage-sort');
      await collection.createIndex({ urlKey: 1, stepId: 1 });
      const anchors = await seedLineages(collection, { lineages: 25, perLineage: 8, noise: 0 });

      const sortStage = findStage(
        (await lineageCursor(collection, anchors).explain('executionStats')).executionStats.executionStages,
        'SORT'
      );

      // Confirms the review's structural read: {urlKey, stepId} does not
      // cover {resolvedAt: -1}, so Mongo sorts the matched set in memory. If a
      // future index ever covers the sort, this assertion should fail and be
      // removed DELIBERATELY rather than silently drifting.
      assert.ok(sortStage, 'the {resolvedAt: -1} sort is not index-covered, so a blocking SORT is expected');
      assert.strictEqual(sortStage.usedDisk, false, 'a realistic lineage sorts well within memory');

      // The review assumed a 32MB ceiling. Measured on the engine CI actually
      // runs (mongo:8.0), the blocking-sort budget is 100MB — and the `>=` is
      // deliberately loose so this pins the CLAIM (materially more headroom
      // than 32MB) rather than one server build's exact default.
      assert.ok(
        sortStage.memLimit >= 32 * 1024 * 1024,
        `blocking-sort budget should exceed the 32MB assumed in review, got ${sortStage.memLimit}`
      );
    });

    test('an OVER-budget lineage sort degrades to a disk spill, it does not throw (LIN-1470 L2)', async () => {
      // The review's stated worst case was the sort-memory limit ERRORING. That
      // is not this query's failure mode: `find()` blocking sorts have used
      // allowDiskUse-by-default since MongoDB 4.4, so exceeding the budget
      // degrades to a disk spill and still returns a complete result. Proven
      // by squeezing the budget rather than seeding 100MB of documents.
      const collection = freshCollection('lineage-sort-overflow');
      await collection.createIndex({ urlKey: 1, stepId: 1 });
      // 2001 rows — ONE over the cap — so the rows.length assertion below
      // proves `.limit(LINEAGE_QUERY_LIMIT)` actually clamps an over-cap
      // lineage, not merely that an at-cap lineage comes back whole (LIN-1492).
      const anchors = await seedLineages(collection, { lineages: 1, perLineage: 2001, noise: 0 });

      const paramName = 'internalQueryMaxBlockingSortMemoryUsageBytes';
      const original = (await db.admin().command({ getParameter: 1, [paramName]: 1 }))[paramName];
      try {
        await db.admin().command({ setParameter: 1, [paramName]: 200 * 1024 });

        const sortStage = findStage(
          (await lineageCursor(collection, anchors).explain('executionStats')).executionStats.executionStages,
          'SORT'
        );
        assert.strictEqual(sortStage.usedDisk, true, 'an over-budget sort should spill to disk');

        // The load-bearing half: the over-cap lineage is clamped to exactly
        // the cap — no throw, no over-cap rows leaking through.
        const rows = await lineageCursor(collection, anchors).toArray();
        assert.strictEqual(
          rows.length,
          LINEAGE_QUERY_LIMIT,
          'the spilled sort still returns the full capped result set rather than erroring'
        );
      } finally {
        // Restore before any later test observes a squeezed budget.
        await db.admin().command({ setParameter: 1, [paramName]: original });
      }
    });

    // --- LIN-2664 (F1): harbour-comments' _id-based lookup uses the
    // AUTOMATIC _id_ index, never a shipped INDEX_SPECS entry ---
    //
    // Unlike the lineage query above (which builds its index from a shipped
    // db-indexes.js spec, so it can't drift from production), harbour-comments
    // has NO spec to look up — lib/db-indexes.js's "Deliberately NOT indexed"
    // list documents it as relying on the automatic _id_ index every MongoDB
    // collection gets for free. This test asserts that reliance directly:
    // no createIndex call here at all.
    test('harbour-comments _id $in lookup (wereRecordedByHarbour) is served by the automatic _id_ index, not a collection scan (LIN-2664 F1)', async () => {
      const collection = freshCollection('harbour-comments');

      const urlKey = 'acme';
      const docs = [];
      const idKeys = [];
      for (let i = 0; i < 25; i++) {
        const commentId = randomUUID();
        const _id = `${urlKey}::${commentId}`;
        docs.push({ _id, urlKey, commentId, recordedAt: new Date() });
        idKeys.push(_id);
      }
      // Noise: a large unrelated population in the SAME collection, so an
      // accidental COLLSCAN would show up as touching far more docs than the
      // matched set.
      for (let n = 0; n < 3000; n++) {
        const commentId = randomUUID();
        docs.push({ _id: `other-workspace::${commentId}`, urlKey: 'other-workspace', commentId, recordedAt: new Date() });
      }
      await collection.insertMany(docs);

      // The exact query shape wereRecordedByHarbour issues (lib/harbour-comments-store.js).
      const explained = await collection.find({ _id: { $in: idKeys } }).explain('executionStats');
      const stats = explained.executionStats;

      const ixscan = findStage(stats.executionStages, 'IXSCAN');
      assert.ok(ixscan, 'the harbour-comments _id lookup must be served by an index scan, not a COLLSCAN');
      assert.strictEqual(
        ixscan.indexName,
        '_id_',
        'the lookup must use the automatic _id_ index — there is no shipped INDEX_SPECS entry to build one from'
      );
      assert.strictEqual(
        findStage(stats.executionStages, 'COLLSCAN'),
        null,
        'no collection scan may appear in the winning plan'
      );
      assert.strictEqual(stats.nReturned, 25, 'exactly the seeded ledger rows come back');
    });

    test('addFeedback: TWO DISTINCT beat items sharing one edge each win their own terminalWakeItems CAS slot on real MongoDB (LIN-1357)', async () => {
      // The regression this ticket fixes, proven against real MongoDB: a
      // multi-beat stepper's beat 1 and beat 2 are distinct dispatch ids that
      // both resolve to the SAME edge. Under the old per-edge boolean, beat 1's
      // terminal would burn the witness and beat 2's terminal would be silently
      // dropped before ever reaching the CAS. Each must now enqueue its own wake.
      const store = freshDispatchStore('feedback-wake-multibeat');
      const beat1 = await store.addItem('acme', {
        prompt: 'stepper beat 1', kind: 'research', issueIdentifier: 'LIN-1357',
        reportsTo: 'parent-S1', subscription: 'everything'
      });
      await store.takeItem(beat1._id, 'acme', 'token-1');
      const beat2 = await store.addItem('acme', {
        prompt: 'stepper beat 2', kind: 'research', issueIdentifier: 'LIN-1357',
        followUpTo: beat1._id, reportsTo: 'parent-S1', subscription: 'everything', force: true
      });
      await store.takeItem(beat2._id, 'acme', 'token-2');

      const N = 10;
      await Promise.all([
        ...Array.from({ length: N }, () =>
          store.addFeedback(beat1._id, 'acme', { message: '[done] beat 1 complete' }, 'token-1')),
        ...Array.from({ length: N }, () =>
          store.addFeedback(beat2._id, 'acme', { message: '[done] beat 2 complete' }, 'token-2'))
      ]);

      const queued = await store.collection.find({ urlKey: 'acme', kind: 'wake' }).toArray();
      assert.strictEqual(queued.length, 2, 'beat 1 and beat 2 each enqueue exactly one wake on real MongoDB');

      const edge = await store.historyCollection.findOne({ _id: beat1._id });
      assert.ok(edge.terminalWakeItems.includes(beat1._id) && edge.terminalWakeItems.includes(beat2._id));
      assert.strictEqual(edge.terminalWakeItems.length, 2, 'exactly the two distinct producing items');

      // LIN-1698 Phase 1 (review ledger item 1): the dot-path `$set` keeps
      // SIBLING witness entries on one shared edge doc — the specific way a
      // whole-field `$set` would silently destroy the earlier beat's witness.
      // Only a real engine can answer this; the mock's dot-path handling was
      // written by this same change.
      assert.deepStrictEqual(
        Object.keys(edge.wakeWitnessMeta).sort(),
        [beat1._id, beat2._id].sort(),
        'both beats hold their own witness entry — no sibling clobber on real MongoDB'
      );
      assert.strictEqual(edge.wakeWitnessMeta[beat1._id].attempt, 0);
      assert.strictEqual(edge.wakeWitnessMeta[beat2._id].attempt, 0);
    });

    // LIN-2297: the once-only guard/witness key becomes class-aware — bare
    // `doc._id` for a genuine terminal, `${doc._id}#blocked` for a blocked
    // wake. Confirmatory, not load-bearing: the underlying primitive (array
    // `$ne` against a string) is unchanged and already pinned above on real
    // Mongo; this closes the loop for the new composite-string value.
    test('addFeedback: [blocked] then [done] on ONE item mints two wakes and two distinct terminalWakeItems entries on real MongoDB (LIN-2297)', async () => {
      const store = freshDispatchStore('feedback-wake-blocked-then-done');
      const child = await store.addItem('acme', {
        prompt: 'do the thing', kind: 'implementation', issueIdentifier: 'LIN-2297',
        reportsTo: 'parent-S1', subscription: 'everything'
      });
      await store.takeItem(child._id, 'acme', 'token-a');

      await store.addFeedback(child._id, 'acme', { message: '[blocked] need a human' }, 'token-a');
      await store.addFeedback(child._id, 'acme', { message: '[done] finished after unblock' }, 'token-a');

      const queued = await store.collection.find({ urlKey: 'acme', kind: 'wake' }).toArray();
      assert.strictEqual(queued.length, 2, '[blocked] then [done] on the same row each mint their own wake on real MongoDB');

      const edge = await store.historyCollection.findOne({ _id: child._id });
      assert.deepStrictEqual(
        [...edge.terminalWakeItems].sort(),
        [child._id, `${child._id}#blocked`].sort(),
        'terminalWakeItems holds both the bare id (the genuine terminal) and the #blocked-suffixed id — the composite key CASes correctly as a distinct array member on real MongoDB'
      );
      assert.deepStrictEqual(
        Object.keys(edge.wakeWitnessMeta).sort(),
        [child._id, `${child._id}#blocked`].sort(),
        'wakeWitnessMeta holds both keys too — re-keyed together with terminalWakeItems, not left behind'
      );
    });

    // -----------------------------------------------------------------------
    // LIN-2079 (PR #1145 review ledger item 2): the `listHistory({status,
    // silentSince})` predicate on the engine production actually runs.
    //
    // The predicate shipped asserted only against MangoDB 0.1.2. Two of its
    // three load-bearing properties are ENGINE semantics that a mock proves
    // nothing about, and both were named in review as unpinned:
    //   (1) `$nor: [{'feedback.timestamp': {$gte: cutoff}}]` — dotted-path
    //       ARRAY traversal. The inner predicate matches a doc when ANY element
    //       matches, so `$nor` must exclude a row holding one old beat AND one
    //       fresh beat. Get this wrong and a live lineage reads as a tombstone.
    //   (2) an empty/absent `feedback` array has no element at or after any
    //       cutoff, so it must be SELECTED — that is the silent hard-stop
    //       zombie the ticket is named after.
    //   (3) BSON type fidelity: `feedback[].timestamp` must round-trip as a
    //       real Date, or `$gte: Date` compares across BSON types and silently
    //       over-selects. Written through the production write path here
    //       (`addItem` -> `takeItem` -> `addFeedback`), never hand-inserted.
    // `$nor` is the repo's first use of that operator, which is why the plan
    // demanded engine verification. Ten lines, as the review costed it.
    // -----------------------------------------------------------------------
    test('listHistory({status, silentSince}) selects silent rows and excludes live lineages on real MongoDB (LIN-2079)', async () => {
      const store = freshDispatchStore('silence-predicate');
      const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

      const claim = async (prompt) => {
        const item = await store.addItem('acme', { prompt, kind: 'implementation', issueIdentifier: 'LIN-2079' });
        await store.takeItem(item._id, 'acme', 'token-a');
        return item._id;
      };

      // Four claimed rows. `zombie` never posts anything; `oldBeat` and
      // `liveMixed` post before the cutoff; `live` and `liveMixed` post after.
      const zombie = await claim('hard-stopped, never reported');
      const oldBeat = await claim('reported once, then went silent');
      const live = await claim('reporting now');
      const liveMixed = await claim('reported before AND after the cutoff');

      await store.addFeedback(oldBeat, 'acme', { message: '[working] one beat, long ago' }, 'token-a');
      await store.addFeedback(liveMixed, 'acme', { message: '[working] an early beat' }, 'token-a');

      await tick();
      const cutoff = new Date();
      await tick();

      await store.addFeedback(live, 'acme', { message: '[working] still going' }, 'token-a');
      await store.addFeedback(liveMixed, 'acme', { message: '[working] and still going' }, 'token-a');

      // A silent row that is NOT `taken` — proves the status clause discriminates
      // independently. Hand-inserted deliberately: only its status matters, and
      // no store API archives straight to `cancelled` without a claim.
      await store.historyCollection.insertOne({
        _id: randomUUID(), urlKey: 'acme', status: 'cancelled',
        dispatchedAt: new Date(), resolvedAt: new Date(), feedback: []
      });

      // (3) type fidelity, asserted on a fresh read back OUT of real MongoDB.
      const storedLive = await store.historyCollection.findOne({ _id: live });
      assert.ok(
        storedLive.feedback[0].timestamp instanceof Date,
        'feedback[].timestamp must round-trip as a BSON date, or $gte compares across types'
      );

      const silent = await store.listHistory('acme', { status: 'taken', silentSince: cutoff, limit: 50 });
      const ids = silent.items.map((i) => i.id).sort();

      assert.deepStrictEqual(
        ids,
        [zombie, oldBeat].sort(),
        'exactly the never-reported row and the gone-silent row are selected on real MongoDB'
      );
      // `total` is a separate countDocuments over the SAME query, so this is
      // what proves both clauses executed in the ENGINE rather than as a JS
      // filter over an already-materialised page.
      assert.strictEqual(silent.total, 2, 'total reflects the predicate, so it was pushed into the query');

      // (1) the discriminating case, stated as its own assertion so a failure
      // names the property rather than just a set mismatch.
      assert.ok(
        !ids.includes(liveMixed),
        'a row holding one PRE-cutoff and one POST-cutoff beat is live: $nor array traversal must exclude it'
      );
      assert.ok(!ids.includes(live), 'a row beating after the cutoff is live');

      // The status clause: the cancelled row is silent by every measure and is
      // still excluded, and dropping `silentSince` widens to all three taken rows
      // — so silence, not status, is what narrowed the set above.
      const allTaken = await store.listHistory('acme', { status: 'taken', limit: 50 });
      assert.strictEqual(allTaken.total, 4, 'status alone returns every claimed row, including the live ones');
      assert.ok(
        allTaken.items.every((i) => i.id !== undefined) && !allTaken.items.some((i) => i.status === 'cancelled'),
        'the cancelled row never appears under status=taken, though it is silent'
      );
    });

    // -----------------------------------------------------------------------
    // LIN-1546: OwnerCredentialStore.putIfUnchanged optimistic CAS on REAL
    // MongoDB. The owner-credential unit suite proves this on MangoDB; this
    // pins the load-bearing MangoDB-vs-Mongo-divergent behaviours on the engine
    // production actually runs: a field-filter CAS that MISSES yields
    // matchedCount 0 (not a thrown error, not a silent match), and a CAS on a
    // missing record NEVER upserts. Same class of divergence the dispatch-store
    // terminal-wake CAS smoke above guards.
    // -----------------------------------------------------------------------
    test('owner-credential CAS: win rotates in place, lose leaves the winner untouched, missing never upserts (real MongoDB)', async () => {
      const store = new OwnerCredentialStore({ collection: freshCollection('owner-credentials') });
      const accountId = randomUUID();
      const urlKey = `acme-${randomUUID().slice(0, 8)}`;

      // CAS on a MISSING record: false, and NO record is created (no upsert).
      const missWon = await store.putIfUnchanged(accountId, urlKey, { stamp: 'never-written' }, {
        provider: 'linear', scope: 'org-1', token: 'a', refreshToken: 'R1', tokenExpiresAt: Date.now() + 3600_000,
      });
      assert.strictEqual(missWon, false, 'CAS on a missing record must miss on real MongoDB');
      assert.strictEqual(await store.get(accountId, urlKey), null, 'a CAS miss must not upsert on real MongoDB');

      // Seed R0, then a matching-witness CAS WINS and rotates in place.
      await store.put(accountId, urlKey, { provider: 'linear', scope: 'org-1', token: 'access-0', refreshToken: 'R0', tokenExpiresAt: Date.now() + 3600_000 });
      const read = await store.get(accountId, urlKey);
      const won = await store.putIfUnchanged(accountId, urlKey, read, {
        provider: 'linear', scope: 'org-1', token: 'access-1', refreshToken: 'R1', tokenExpiresAt: Date.now() + 3600_000,
      });
      assert.strictEqual(won, true);
      assert.strictEqual((await store.get(accountId, urlKey)).refreshToken, 'R1');

      // A stale-witness CAS (loser still holding the R0 read, but the record is
      // now R1 under a new stamp) LOSES and leaves the winner's record intact.
      const lost = await store.putIfUnchanged(accountId, urlKey, read, {
        provider: 'linear', scope: 'org-1', token: 'access-loser', refreshToken: 'R_loser', tokenExpiresAt: Date.now() + 3600_000,
      });
      assert.strictEqual(lost, false, 'a stale-witness CAS must miss on real MongoDB');
      assert.strictEqual((await store.get(accountId, urlKey)).refreshToken, 'R1', 'the winner\'s credential is untouched by the loser');

      // LIN-4661 deleted piece 1's unstamped-row branch: a record read with no
      // stamp builds no expectation, so the CAS refuses it as a safe miss and
      // never writes (an unstamped production row is plaintext and reads as
      // absent anyway).
      await store.collection.updateOne({ _id: `${accountId}::${urlKey}::linear` }, { $unset: { stamp: '' } });
      const unstamped = await store.get(accountId, urlKey);
      assert.strictEqual(unstamped.stamp, undefined);
      assert.strictEqual(await store.putIfUnchanged(accountId, urlKey, unstamped, {
        provider: 'linear', scope: 'org-1', token: 'access-2', refreshToken: 'R2', tokenExpiresAt: Date.now() + 3600_000,
      }), false, 'an unstamped owner record is never matched on real MongoDB');
      assert.strictEqual((await store.get(accountId, urlKey)).refreshToken, 'R1', 'and is left as it was');

      // Exactly one record exists throughout — no CAS ever forked a duplicate.
      const all = await store.collection.find({ accountId, urlKey }).toArray();
      assert.strictEqual(all.length, 1);
    });

    // LIN-4661: the Connection mirror repair on a row written before LIN-4659
    // matches `{stamp: null}` alone (no token compare), so `null` must match the
    // absent field on the engine production runs, and the repair mints a stamp.
    test('connection mirror repair: a stampless row matches {stamp: null}, the repair stamps it, a second repair from the same read misses (real MongoDB)', async () => {
      const store = new ConnectionStore({ collection: freshCollection('connections') });
      const id = `${randomUUID()}::linear::org-1`;
      await store.collection.insertOne({ _id: id, accountId: 'a', provider: 'linear', unitId: 'org-1', credentials: { tokenExpiresAt: 1000 } });
      const observed = await store.readConnectionById(id);
      assert.strictEqual(observed.stamp, undefined);
      assert.strictEqual(await store.mirrorCredentialIfUnchanged(id, observed, { token: 'FRESH', tokenExpiresAt: 3000 }), true, '{stamp: null} matches an absent stamp on real MongoDB');
      const repaired = await store.readConnectionById(id);
      assert.strictEqual(repaired.credentials.token, 'FRESH');
      assert.ok(repaired.stamp, 'the repair mints a stamp');
      assert.strictEqual(await store.mirrorCredentialIfUnchanged(id, observed, { token: 'OLDER', tokenExpiresAt: 2000 }), false);
    });

    // -----------------------------------------------------------------------
    // LIN-1892 (N4): MagicLinkStore.consume is single use under GENUINE
    // concurrency. MangoDB's per-collection mutex serialises the consumes in
    // tests/unit/email-auth.test.js, so only this engine proves the atomic
    // findOneAndUpdate claim. Also pins the TTL cleanup index building on
    // the engine that actually runs it.
    // -----------------------------------------------------------------------
    test('MagicLinkStore.consume: concurrent consumes of one token yield exactly one winner, consumedAt set once (real MongoDB)', async () => {
      const collection = freshCollection('email-magic-links');
      const store = new MagicLinkStore({ collection });
      const { token } = await store.issue({ emailNorm: 'race@x.io' });

      const results = await Promise.all(Array.from({ length: CONCURRENCY }, () => store.consume(token)));

      const winners = results.filter(Boolean);
      assert.strictEqual(winners.length, 1, 'exactly one consume wins');
      const docs = await collection.find({}).toArray();
      assert.strictEqual(docs.length, 1);
      assert.ok(docs[0].consumedAt instanceof Date, 'consumedAt is set');
      assert.deepStrictEqual(docs[0].consumedAt, winners[0].consumedAt, 'set once, by the winner');
      assert.strictEqual(await store.consume(token), null, 'a later replay is refused');
    });

    test('the email-magic-links TTL index builds on real MongoDB with expireAfterSeconds (LIN-1892)', async () => {
      const spec = INDEX_SPECS.find(s => s.collection === 'email-magic-links' && s.options.expireAfterSeconds !== undefined);
      const collection = freshCollection('email-magic-links');
      await collection.createIndex(spec.keySpec, spec.options);
      const built = (await collection.indexes()).find(idx => JSON.stringify(idx.key) === JSON.stringify(spec.keySpec));
      assert.ok(built, 'the TTL index exists');
      assert.strictEqual(built.expireAfterSeconds, 86400);
    });

    // -----------------------------------------------------------------------
    // LIN-2129: ObserverStateStore.advance() CAS on REAL MongoDB. The full unit
    // suite (tests/unit/observer-state-store.test.js) proves the CAS mechanics
    // and the three-way matchedCount===0 disambiguation on a real MangoDB
    // tmpdir; that file's own negative control proves a naive read-modify-write
    // loses concurrent writes even there. This pins the one property only a
    // real, multi-connection engine can answer: does the stale-writer-loses
    // outcome hold under GENUINE interleaving (not MangoDB's in-process mutex),
    // and does an N-way race still land on exactly one winner.
    // -----------------------------------------------------------------------
    test('ObserverStateStore.advance: stale writer loses and the winner\'s document is intact on real MongoDB', async () => {
      const store = new ObserverStateStore({ collection: freshCollection('observer-state') });
      const key = randomUUID();
      await store.ensureSeeded(key, { phase: 'idle' });

      const won = await store.advance(key, 1, { phase: 'winner' }, { source: 'writer-A' });
      assert.strictEqual(won, true);

      const lost = await store.advance(key, 1, { phase: 'loser' }, { source: 'writer-B' });
      assert.strictEqual(lost, false, 'a stale-witness CAS must miss on real MongoDB');

      const current = await store.readCurrent(key);
      assert.strictEqual(current.rev, 2);
      assert.deepStrictEqual(current.state, { phase: 'winner' }, 'the winner\'s payload must be untouched by the loser');
      assert.strictEqual(current.ledger.length, 1);
      assert.strictEqual(current.ledger[0].source, 'writer-A');
    });

    test('ObserverStateStore.advance: N-way concurrent race lands exactly one winner on real MongoDB', async () => {
      const store = new ObserverStateStore({ collection: freshCollection('observer-state') });
      const key = randomUUID();
      await store.ensureSeeded(key, { phase: 'idle' });

      const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, (_, i) => store.advance(key, 1, { phase: `racer-${i}` }))
      );

      const winners = results.filter((r) => r === true);
      assert.strictEqual(winners.length, 1, `exactly one of ${CONCURRENCY} concurrent advance() calls must win on real MongoDB`);

      const current = await store.readCurrent(key);
      assert.strictEqual(current.rev, 2, 'rev must land at expectedRev + 1, never expectedRev + N, under real concurrent writers');
      assert.strictEqual(current.ledger.length, 1);
    });

    // -----------------------------------------------------------------------
    // LIN-3012 (LIN-2996 Phase 4): loadDispatchHistory digest-read witnesses.
    // Beat 2 (TDD): written and run against the UNFIXED loadDispatchHistory
    // first. The fresh-row assertions below are expected to FAIL today —
    // current code always recomputes from raw feedback and never looks at
    // feedbackDigest. The legacy/seeded-empty/stale/digest-without-version/
    // null-normalization rows are expected to PASS already, since for those
    // rows the (eventual) FRESH_DIGEST fallback must reproduce exactly what
    // today's un-digest-aware code already does. See the beat-2 report for
    // the captured pre-fix run.
    //
    // `legacyHistoryProject()` is a standalone copy of kpi-stats.js's CURRENT
    // (pre-Phase-4) `$project` stage (`loadDispatchHistory`, :308-409), run
    // for real against this real mongod to compute "what today's expression
    // yields" independently of the function under test, rather than
    // hand-copying expected values. It reuses the exact same shared regex
    // sources kpi-stats.js's own pipeline does (TERMINAL_FEEDBACK_REGEX,
    // TICKET_PREFIX), so it can never silently drift into testing a
    // different terminal/ticket-marker definition than production uses.
    // -----------------------------------------------------------------------
    function legacyHistoryProject() {
      return {
        feedbackCount: { $size: { $ifNull: ['$feedback', []] } },
        terminalEntry: {
          $last: {
            $filter: {
              input: {
                $map: {
                  input: { $ifNull: ['$feedback', []] },
                  as: 'f',
                  in: { message: '$$f.message', timestamp: '$$f.timestamp' }
                }
              },
              as: 'entry',
              cond: {
                $regexMatch: {
                  input: { $ifNull: ['$$entry.message', ''] },
                  regex: TERMINAL_INTERNAL.TERMINAL_FEEDBACK_REGEX.source,
                  options: 'i'
                }
              }
            }
          }
        },
        usageEntry: {
          $last: {
            $filter: {
              input: {
                $map: {
                  input: { $ifNull: ['$feedback', []] },
                  as: 'f',
                  in: { message: '$$f.message', timestamp: '$$f.timestamp', kind: '$$f.kind' }
                }
              },
              as: 'entry',
              cond: { $eq: ['$$entry.kind', 'usage'] }
            }
          }
        },
        evidenceCount: {
          $size: {
            $filter: {
              input: {
                $map: {
                  input: { $ifNull: ['$feedback', []] },
                  as: 'f',
                  in: { message: '$$f.message', timestamp: '$$f.timestamp', kind: '$$f.kind' }
                }
              },
              as: 'entry',
              cond: { $eq: ['$$entry.kind', 'evidence'] }
            }
          }
        },
        ticketMarkerEntries: {
          $filter: {
            input: {
              $map: {
                input: { $ifNull: ['$feedback', []] },
                as: 'f',
                in: { message: '$$f.message', timestamp: '$$f.timestamp' }
              }
            },
            as: 'entry',
            cond: {
              $regexMatch: {
                input: { $ifNull: ['$$entry.message', ''] },
                regex: SESSION_TELEMETRY_INTERNAL.TICKET_PREFIX.source,
                options: 'i'
              }
            }
          }
        }
      };
    }

    async function expectedTodayOutput(collection, id) {
      const [row] = await collection.aggregate([
        { $match: { _id: id } },
        { $project: legacyHistoryProject() }
      ]).toArray();
      return row;
    }

    function feedbackEntry(kind, message, timestamp) {
      return { kind, message, timestamp };
    }

    describe('loadDispatchHistory digest read (LIN-3012, LIN-2996 Phase 4)', () => {
      test('fresh row: digest kpi* values are read verbatim, even though they deliberately differ from raw feedback', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('assistant-text', 'working', new Date('2026-06-01T10:00:00.000Z')),
          feedbackEntry('usage', '[usage] {"costUsd":1}', new Date('2026-06-01T10:01:00.000Z')),
          feedbackEntry('done', '[done] finished', new Date('2026-06-01T10:02:00.000Z'))
        ];
        // Deliberately different from what deriving over rawFeedback above
        // would produce, so a passing assertion below can only mean the
        // digest branch was actually read, not coincidentally re-derived.
        const digestTerminal = { message: '[done] DIGEST-SAYS-THIS-ONE', timestamp: new Date('2026-06-01T11:00:00.000Z') };
        const digestUsage = { message: '[usage] {"costUsd":999}', timestamp: new Date('2026-06-01T11:01:00.000Z'), kind: 'usage' };
        const digestTicketMarkers = [{ message: '[ticket] LIN-9999 started', timestamp: new Date('2026-06-01T11:02:00.000Z') }];

        await collection.insertOne({
          _id: id,
          feedback: rawFeedback,
          feedbackVersion: 4,
          feedbackDigest: {
            version: 4,
            count: 42,
            kpiTerminalEntry: digestTerminal,
            kpiUsageEntry: digestUsage,
            kpiEvidenceCount: 7,
            kpiTicketMarkerEntries: digestTicketMarkers
          }
        });

        const [actual] = await loadDispatchHistory(collection);
        assert.strictEqual(actual._id, id);
        assert.deepStrictEqual(actual.terminalEntry, digestTerminal, 'fresh row must read feedbackDigest.kpiTerminalEntry, not re-derive from feedback');
        assert.deepStrictEqual(actual.usageEntry, digestUsage, 'fresh row must read feedbackDigest.kpiUsageEntry');
        assert.strictEqual(actual.evidenceCount, 7, 'fresh row must read feedbackDigest.kpiEvidenceCount');
        assert.deepStrictEqual(actual.ticketMarkerEntries, digestTicketMarkers, 'fresh row must read feedbackDigest.kpiTicketMarkerEntries');
        assert.strictEqual(actual.feedbackCount, 42, 'fresh row must read feedbackDigest.count');
        assert.ok(actual.terminalEntry.timestamp instanceof Date, 'digest-sourced timestamps must stay raw Date, never coerced to string');
      });

      test('legacy row (no feedbackVersion/feedbackDigest at all) falls back to exactly today\'s expression', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('assistant-text', 'working', new Date('2026-06-02T10:00:00.000Z')),
          feedbackEntry('usage', '[usage] {"costUsd":1}', new Date('2026-06-02T10:01:00.000Z')),
          feedbackEntry('evidence', 'proof A', new Date('2026-06-02T10:02:00.000Z')),
          feedbackEntry('custom', '[ticket] LIN-1 started', new Date('2026-06-02T10:03:00.000Z')),
          // LIN-2805: GitHub and Jira identifiers go through the same Mongo $regexMatch (PCRE).
          feedbackEntry('custom', '[ticket] #55 started', new Date('2026-06-02T10:03:10.000Z')),
          feedbackEntry('custom', '[ticket] ABC-12 done — shipped', new Date('2026-06-02T10:03:20.000Z')),
          feedbackEntry('custom', '[ticket] LIN-XXXX done', new Date('2026-06-02T10:03:30.000Z')),
          feedbackEntry('failed', '[failed] boom', new Date('2026-06-02T10:04:00.000Z'))
        ];
        await collection.insertOne({ _id: id, feedback: rawFeedback });

        const expected = await expectedTodayOutput(collection, id);
        const [actual] = await loadDispatchHistory(collection);
        assert.strictEqual(actual._id, id);
        assert.deepStrictEqual(actual.terminalEntry, expected.terminalEntry);
        assert.deepStrictEqual(actual.usageEntry, expected.usageEntry);
        assert.strictEqual(actual.evidenceCount, expected.evidenceCount);
        assert.deepStrictEqual(actual.ticketMarkerEntries, expected.ticketMarkerEntries);
        // The PCRE side takes the widened group and still leaves the placeholder out (LIN-2805).
        assert.deepStrictEqual(
          actual.ticketMarkerEntries.map((e) => e.message),
          ['[ticket] LIN-1 started', '[ticket] #55 started', '[ticket] ABC-12 done — shipped']
        );
        assert.strictEqual(actual.feedbackCount, expected.feedbackCount);
      });

      test('seeded-empty row (feedbackVersion: 0, feedbackDigest: null) falls back to today\'s expression', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('done', '[done] ok', new Date('2026-06-03T10:00:00.000Z'))
        ];
        await collection.insertOne({ _id: id, feedback: rawFeedback, feedbackVersion: 0, feedbackDigest: null });

        const expected = await expectedTodayOutput(collection, id);
        const [actual] = await loadDispatchHistory(collection);
        assert.deepStrictEqual(actual.terminalEntry, expected.terminalEntry);
        assert.strictEqual(actual.feedbackCount, expected.feedbackCount);
      });

      test('stale row (feedbackDigest.version !== feedbackVersion) falls back to today\'s expression, not the stale digest', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('done', '[done] real answer', new Date('2026-06-04T10:00:00.000Z'))
        ];
        const staleTerminal = { message: '[done] STALE-SHOULD-NOT-APPEAR', timestamp: new Date('2026-06-04T09:00:00.000Z') };
        await collection.insertOne({
          _id: id,
          feedback: rawFeedback,
          feedbackVersion: 5,
          feedbackDigest: {
            version: 3,
            count: 999,
            kpiTerminalEntry: staleTerminal,
            kpiUsageEntry: null,
            kpiEvidenceCount: 999,
            kpiTicketMarkerEntries: []
          }
        });

        const expected = await expectedTodayOutput(collection, id);
        const [actual] = await loadDispatchHistory(collection);
        assert.deepStrictEqual(actual.terminalEntry, expected.terminalEntry);
        assert.notDeepStrictEqual(actual.terminalEntry, staleTerminal);
        assert.strictEqual(actual.feedbackCount, expected.feedbackCount);
      });

      test('digest-without-version row (feedbackDigest present but missing .version) falls back to today\'s expression', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('done', '[done] answer', new Date('2026-06-05T10:00:00.000Z'))
        ];
        await collection.insertOne({
          _id: id,
          feedback: rawFeedback,
          feedbackVersion: 2,
          feedbackDigest: {
            // no `version` key at all — a hand-inserted or historical row.
            count: 999,
            kpiTerminalEntry: { message: '[done] SHOULD-NOT-APPEAR', timestamp: new Date('2026-06-05T09:00:00.000Z') },
            kpiUsageEntry: null,
            kpiEvidenceCount: 999,
            kpiTicketMarkerEntries: []
          }
        });

        const expected = await expectedTodayOutput(collection, id);
        const [actual] = await loadDispatchHistory(collection);
        assert.deepStrictEqual(actual.terminalEntry, expected.terminalEntry);
        assert.strictEqual(actual.feedbackCount, expected.feedbackCount);
      });

      test('N4 missing-vs-null: feedbackDigest.version explicitly null + feedbackVersion MISSING must not compare fresh', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('done', '[done] answer', new Date('2026-06-06T10:00:00.000Z'))
        ];
        await collection.insertOne({
          _id: id,
          feedback: rawFeedback,
          // feedbackVersion intentionally OMITTED entirely (normalizes to 0
          // via $ifNull, same as if it were explicitly null).
          feedbackDigest: {
            version: null, // present, explicitly null -> normalizes to -1, NOT 0
            count: 999,
            kpiTerminalEntry: { message: '[done] SHOULD-NOT-APPEAR', timestamp: new Date('2026-06-06T09:00:00.000Z') },
            kpiUsageEntry: null,
            kpiEvidenceCount: 999,
            kpiTicketMarkerEntries: []
          }
        });

        const expected = await expectedTodayOutput(collection, id);
        const [actual] = await loadDispatchHistory(collection);
        assert.deepStrictEqual(actual.terminalEntry, expected.terminalEntry, '-1 (null digest.version) vs 0 (missing feedbackVersion) must never compare fresh');
      });

      test('N4 missing-vs-null: feedbackVersion explicitly null normalizes the SAME as missing (0), so digest.version:0 IS fresh', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('done', '[done] real (should not appear, digest wins)', new Date('2026-06-07T10:00:00.000Z'))
        ];
        const digestTerminal = { message: '[done] DIGEST-WINS-HERE', timestamp: new Date('2026-06-07T11:00:00.000Z') };
        await collection.insertOne({
          _id: id,
          feedback: rawFeedback,
          feedbackVersion: null, // present, explicitly null -> $ifNull normalizes to 0, same as missing
          feedbackDigest: {
            version: 0,
            count: 1,
            kpiTerminalEntry: digestTerminal,
            kpiUsageEntry: null,
            kpiEvidenceCount: 0,
            kpiTicketMarkerEntries: []
          }
        });

        const [actual] = await loadDispatchHistory(collection);
        assert.deepStrictEqual(actual.terminalEntry, digestTerminal, 'a null feedbackVersion must normalize like a missing one (both -> 0), matching digest.version:0 as fresh');
      });

      // LIN-3012 beat 4: closes the $type:'object' guard's coverage gap
      // flagged in beat 3's mutation table. Dropping that guard is only
      // BEHAVIOURALLY reachable when a non-object feedbackDigest could
      // otherwise compare fresh on the version check alone: feedbackVersion
      // is -1 (so $ifNull(feedbackVersion,0) normalizes to -1, since -1 is
      // neither missing nor null) and feedbackDigest is a scalar (here the
      // string 'x') whose dotted `.version` path resolves to missing, which
      // $ifNull also normalizes to -1. -1 === -1, so WITHOUT the $type guard
      // this row would be misread as fresh; WITH it, $type('$feedbackDigest')
      // is 'string', not 'object', so FRESH_DIGEST is false and the row
      // falls back to today's expression, same as every other non-fresh row.
      test('$type guard: a non-object feedbackDigest whose version-only comparison would otherwise read fresh must still fall back', async () => {
        const collection = freshCollection('lin3012-history');
        const id = randomUUID();
        const rawFeedback = [
          feedbackEntry('done', '[done] real answer (scalar digest must not shadow this)', new Date('2026-06-08T10:00:00.000Z'))
        ];
        await collection.insertOne({
          _id: id,
          feedback: rawFeedback,
          feedbackVersion: -1, // normalizes to -1 via $ifNull (present, not null)
          feedbackDigest: 'x' // scalar, not an object; .version path resolves missing -> -1 via $ifNull
        });

        const expected = await expectedTodayOutput(collection, id);
        const [actual] = await loadDispatchHistory(collection);
        assert.deepStrictEqual(
          actual.terminalEntry,
          expected.terminalEntry,
          'a scalar feedbackDigest must never be read as fresh just because its (missing) .version happens to normalize equal to feedbackVersion'
        );
        assert.strictEqual(actual.feedbackCount, expected.feedbackCount);
      });
    });

    // -----------------------------------------------------------------------
    // LIN-3012 close-out ledger L1/L2 (review comment `92446c4b`, close-out
    // `99939471`): the digest-read tests above hand-build fresh-digest
    // fixtures with non-null kpi* values. None of them exercises Phase 0's
    // OWN absence convention — a REAL `digestFeedback()` output, whose kpi*
    // fields are `null` (or carry `timestamp: null`) when a row has no
    // matching entry. Literal `$project` equality can't hold for those rows
    // (a fresh row legitimately yields `terminalEntry: null` where the
    // fallback omits the field entirely) — the invariant that DOES hold, and
    // that this test proves, is DOWNSTREAM equivalence: the accessors,
    // `groupDispatchLineages`, and the full `/kpis` `collectKpiStats` output
    // must agree between a fresh twin (real `digestFeedback()` digest,
    // `version` stamped to `feedbackVersion`) and a legacy twin (same raw
    // feedback, no digest at all) across each of the review's five N4
    // shapes. This also discharges L2 (a fixture `/kpis` identity check),
    // now proven on a real engine rather than beat 4's MangoDB-only fixture.
    // -----------------------------------------------------------------------
    function buildKpiStatsCollections(dispatchHistoryCollection) {
      return {
        sessions: freshCollection('l1-sessions'),
        userPreferences: freshCollection('l1-user-prefs'),
        workspacePreferences: freshCollection('l1-workspace-prefs'),
        customPrompts: freshCollection('l1-custom-prompts'),
        localIssues: freshCollection('l1-local-issues'),
        dispatchQueue: freshCollection('l1-dispatch-queue'),
        dispatchHistory: dispatchHistoryCollection,
        dispatchTokens: freshCollection('l1-dispatch-tokens'),
        proxyTokens: freshCollection('l1-proxy-tokens'),
        proxyEvents: freshCollection('l1-proxy-events'),
        agentStatus: freshCollection('l1-agent-status'),
        freeTier: freshCollection('l1-free-tier'),
        reportHistory: freshCollection('l1-report-history'),
        kpiDailyRollup: freshCollection('l1-kpi-daily-rollup')
      };
    }

    // The ONLY reviewed exception: a fresh digest's ticket-marker entry
    // carries an explicit `timestamp: null` (Phase 0's absence convention),
    // while the fallback's $map, applied to a raw entry with no `timestamp`
    // key, omits the key entirely from its projected output. Everything else
    // — message, entry count and order — must match exactly.
    function assertTicketMarkerEquivalence(freshEntries, legacyEntries, label) {
      assert.strictEqual(freshEntries.length, legacyEntries.length, `${label}: same number of ticket-marker entries`);
      for (let i = 0; i < freshEntries.length; i++) {
        const fresh = freshEntries[i];
        const legacy = legacyEntries[i];
        assert.strictEqual(fresh.message, legacy.message, `${label}[${i}]: message must match`);
        if ('timestamp' in legacy) {
          assert.deepStrictEqual(fresh.timestamp, legacy.timestamp, `${label}[${i}]: timestamp must match when the fallback carries one`);
        } else {
          assert.strictEqual(fresh.timestamp, null, `${label}[${i}]: the ONLY allowed divergence is fresh:null vs fallback:absent`);
        }
      }
    }

    describe('LIN-3012 close-out L1/L2: real digestFeedback() fresh vs legacy twins (N4 downstream equivalence)', () => {
      const NOW = new Date('2026-07-01T12:00:00.000Z');
      const DISPATCHED_AT = new Date('2026-06-28T09:00:00.000Z');

      const SHAPES = [
        {
          name: 'empty feedback',
          feedback: []
        },
        {
          name: 'no markers',
          feedback: [
            { kind: 'assistant-text', message: 'thinking about the approach', timestamp: new Date('2026-06-28T09:01:00.000Z') },
            { kind: 'heartbeat', message: '[heartbeat] still going', timestamp: new Date('2026-06-28T09:02:00.000Z') }
          ]
        },
        {
          name: 'timestamp-less terminal entry',
          feedback: [
            { kind: 'assistant-text', message: 'wrapping up', timestamp: new Date('2026-06-28T09:01:00.000Z') },
            { kind: 'done', message: '[done] all set' } // deliberately no `timestamp` key
          ]
        },
        {
          name: 'timestamp-less ticket marker',
          feedback: [
            { kind: 'custom', message: '[ticket] LIN-4242 started' }, // deliberately no `timestamp` key
            { kind: 'done', message: '[done] all set', timestamp: new Date('2026-06-28T09:03:00.000Z') }
          ]
        },
        {
          name: 'full mix',
          feedback: [
            { kind: 'assistant-text', message: 'working', timestamp: new Date('2026-06-28T09:01:00.000Z') },
            { kind: 'usage', message: '[usage] {"costUsd":2}', timestamp: new Date('2026-06-28T09:02:00.000Z') },
            { kind: 'evidence', message: 'proof A', timestamp: new Date('2026-06-28T09:03:00.000Z') },
            { kind: 'evidence', message: 'proof B', timestamp: new Date('2026-06-28T09:04:00.000Z') },
            { kind: 'custom', message: '[ticket] LIN-4243 started', timestamp: new Date('2026-06-28T09:05:00.000Z') },
            { kind: 'done', message: '[done] shipped', timestamp: new Date('2026-06-28T09:06:00.000Z') }
          ]
        }
      ];

      for (const shape of SHAPES) {
        test(`N4 shape "${shape.name}": fresh (real digestFeedback()) and legacy twins agree downstream`, async () => {
          const stepId = `l1-root-${randomUUID()}`;
          const baseDoc = {
            urlKey: 'l1-workspace',
            status: 'done',
            dispatchedAt: DISPATCHED_AT,
            resolvedAt: new Date(DISPATCHED_AT.getTime() + 10 * 60 * 1000),
            kind: 'implementation',
            stepId: stepId,
            followUpTo: null,
            abort: false,
            abortTo: null,
            issueIdentifier: 'LIN-9000',
            harness: 'claude-code',
            feedback: shape.feedback
          };

          // Real Phase 0 extraction — not a hand-built stand-in — so the
          // fresh twin's digest carries Phase 0's actual null convention.
          const digest = digestFeedback(baseDoc, { now: NOW.getTime() });
          digest.version = 1; // Phase 1's write path stamps this from feedbackVersion

          const freshDoc = { ...baseDoc, _id: `l1-fresh-${randomUUID()}`, feedbackVersion: 1, feedbackDigest: digest };
          const legacyDoc = { ...baseDoc, _id: `l1-legacy-${randomUUID()}` }; // no feedbackVersion/feedbackDigest at all

          // --- accessor + lineage equivalence: both rows through one real aggregation ---
          const pairCollection = freshCollection('lin3012-l1-pair');
          await pairCollection.insertMany([freshDoc, legacyDoc]);
          const rows = await loadDispatchHistory(pairCollection);
          const freshRow = rows.find(r => r._id === freshDoc._id);
          const legacyRow = rows.find(r => r._id === legacyDoc._id);
          assert.ok(freshRow && legacyRow, `${shape.name}: both rows must be present in the aggregation output`);

          assert.deepStrictEqual(usageOf(freshRow), usageOf(legacyRow), `${shape.name}: usageOf must agree`);
          assert.strictEqual(evidenceCountOf(freshRow), evidenceCountOf(legacyRow), `${shape.name}: evidenceCountOf must agree`);
          assertTicketMarkerEquivalence(ticketMarkerEntriesOf(freshRow), ticketMarkerEntriesOf(legacyRow), `${shape.name} ticketMarkerEntriesOf`);

          const freshLineage = [...groupDispatchLineages([freshRow]).values()][0];
          const legacyLineage = [...groupDispatchLineages([legacyRow]).values()][0];
          assert.deepStrictEqual(freshLineage, legacyLineage, `${shape.name}: groupDispatchLineages output must agree`);

          // --- full /kpis output, ONE row per side, so the equality below is non-vacuous ---
          const freshOnlyCollection = freshCollection('lin3012-l1-fresh-only');
          await freshOnlyCollection.insertOne(freshDoc);
          const freshStats = await collectKpiStats(buildKpiStatsCollections(freshOnlyCollection), { lineageIdentity: NO_FOUNDERS, requestSource: NO_REQUEST_RECORDS, now: NOW, milestoneFunnelDeps: {} });

          const legacyOnlyCollection = freshCollection('lin3012-l1-legacy-only');
          await legacyOnlyCollection.insertOne(legacyDoc);
          const legacyStats = await collectKpiStats(buildKpiStatsCollections(legacyOnlyCollection), { lineageIdentity: NO_FOUNDERS, requestSource: NO_REQUEST_RECORDS, now: NOW, milestoneFunnelDeps: {} });

          assert.strictEqual(freshStats.totals.dispatches, 1, `${shape.name}: fresh-only run must be non-vacuous (1 dispatch)`);
          assert.strictEqual(legacyStats.totals.dispatches, 1, `${shape.name}: legacy-only run must be non-vacuous (1 dispatch)`);
          assert.deepStrictEqual(freshStats, legacyStats, `${shape.name}: full collectKpiStats output must be identical between the fresh and legacy twin`);
        });
      }
    });
    // -------------------------------------------------------------------------
    // LIN-3011 (LIN-2996 Phase 3): freshness agreement + W1 persist-and-read
    // deep equality, the two real-mongod witnesses this phase's plan names.
    // -------------------------------------------------------------------------

    // Ledger L3 (carried from the LIN-3012 review, comment `92446c4b`, to this
    // ticket — see the LIN-3011 comment thread): proves Phase 3's JS
    // `isFreshDigest` and Phase 4's real, IMPORTED `FRESH_DIGEST` `$cond`
    // (lib/kpi-stats.js, via its `__internal` export — not a hand-copied
    // approximation) agree on real mongod, over the SAME 7 row shapes the
    // `loadDispatchHistory digest read` suite above already exercises: fresh,
    // legacy, seeded-empty, stale, digest-without-version, null-feedbackVersion,
    // and non-object digest (the scalar-string shape the `$type` guard test
    // above needs — see its own comment for why that shape is the one that
    // could reveal a real divergence: a non-object `feedbackDigest` whose
    // missing `.version` happens to normalize equal to `feedbackVersion`).
    test('LIN-3011 ledger L3: isFreshDigest (JS) and the real, imported FRESH_DIGEST $cond agree on all 8 row shapes', async () => {
      const collection = freshCollection('lin3011-freshness-l3');
      const shapes = [
        { _id: 'fresh', label: 'fresh (digest.version === feedbackVersion)', doc: { feedbackVersion: 3, feedbackDigest: { version: 3 } } },
        { _id: 'legacy', label: 'legacy (both fields absent)', doc: {} },
        { _id: 'seeded-empty', label: 'seeded-empty (feedbackVersion:0, feedbackDigest:null)', doc: { feedbackVersion: 0, feedbackDigest: null } },
        { _id: 'stale', label: 'stale (digest.version !== feedbackVersion)', doc: { feedbackVersion: 5, feedbackDigest: { version: 3 } } },
        // Review ledger L7 (PR #1560): `feedbackVersion: 0` here (not 2, as
        // the rebase had it) is load-bearing — it's what makes THIS test
        // itself catch a `$ifNull` sentinel regression (M29: the Mongo
        // sentinel for a missing `.version` flipped from -1 to 0). At
        // feedbackVersion 2, both the correct sentinel (-1) and a mutated
        // one (0) already differ from 2, so the mutation would silently
        // survive; only at feedbackVersion 0 does the mutated sentinel (0)
        // collide with the (also 0) feedbackVersion side and read wrongly
        // fresh, which this test must catch.
        { _id: 'digest-no-version', label: 'digest-without-version (present but missing .version) at feedbackVersion:0', doc: { feedbackVersion: 0, feedbackDigest: { count: 999 } } },
        { _id: 'null-feedback-version', label: 'null-feedbackVersion (normalizes like missing -> 0, digest.version:0 IS fresh)', doc: { feedbackVersion: null, feedbackDigest: { version: 0 } } },
        { _id: 'non-object-digest', label: 'non-object digest (scalar string; $type guard case)', doc: { feedbackVersion: -1, feedbackDigest: 'x' } },
        // Restored (review ledger L7): dropped by the rebase that introduced
        // the 7-shape array — a legacy row healed exactly once, converging
        // to version 0 on both sides via the SAME `feedbackVersion` absence
        // (not an explicit 0), the shape self-heal's write-back actually
        // produces in production.
        { _id: 'healed-legacy', label: 'healed-legacy (feedbackVersion absent, digest {version:0})', doc: { feedbackDigest: { version: 0 } } }
      ];
      await collection.insertMany(shapes.map((s) => ({ _id: s._id, ...s.doc })));

      const mongoResults = await collection.aggregate([{ $project: { isFresh: KPI_INTERNAL.FRESH_DIGEST } }]).toArray();
      const mongoById = new Map(mongoResults.map((r) => [r._id, r.isFresh]));

      for (const s of shapes) {
        const jsResult = isFreshDigest(s.doc);
        const mongoResult = mongoById.get(s._id);
        assert.strictEqual(jsResult, mongoResult,
          `isFreshDigest (JS) and the real FRESH_DIGEST $cond disagree on the "${s.label}" shape: JS=${jsResult}, Mongo=${mongoResult}`);
      }
    });

    // Extracts only the loop-facing facts the digest is responsible for
    // (terminal/wake/decision/decisionCase/
    // withdrawal (LIN-2891/LIN-3034)/telemetry's
    // parkedWait+runtime+model+resources+ticketWalk) — never raw
    // `feedback`/`promptText`, which legitimately differ between the lean and
    // non-lean shapes for reasons unrelated to this equivalence (LIN-622).
    // Review ledger L6 (PR #1560): the original version of this helper
    // coalesced every telemetry sub-field with `?? null`/`?? []`, so an
    // omitted-vs-explicitly-absent divergence between the lean (digest-
    // backed) and non-lean (baseline) paths could never surface here — both
    // sides normalize to the SAME coalesced value regardless of whether the
    // key was genuinely present. N4 (omitted vs null must be preserved,
    // never normalized) is exactly the class this witness exists to guard.
    // Compares `loop.telemetry` AS-IS, destructuring out only the two declared
    // exemptions: `metrics` (R4's accepted exemption — retention-trimmed on
    // lean, full on non-lean, a real and intended difference) and `usage`
    // (LIN-4130: lean loops carry none; non-lean prices it at read). So a missing
    // key on one side and a present key on the other is a genuine mismatch,
    // and adds `producedArtifacts`, which the original version omitted
    // entirely.
    function pickLoopFacingFacts(loop) {
      const { metrics, usage, ...telemetryRest } = loop.telemetry || {};
      return {
        // LIN-4623: the delivery's own end, an event (`ownEnd`); the per-row terminalStatus/terminalCompletedAt are deleted.
        ownEnd: loop.ownEnd,
        wakeMarker: loop.wakeMarker,
        waitingMessage: loop.waitingMessage,
        decision: loop.decision,
        decisionCase: loop.decisionCase,
        withdrawal: loop.withdrawal,
        telemetry: telemetryRest
      };
    }

    test('LIN-3011 (W1): a persisted-and-read row builds identically via the digest-backed lean path and the N2 formatted-history baseline (deep equality, no JSON normalization)', async () => {
      const historyCollection = freshCollection('lin3011-w1-history');
      const store = new DispatchQueueStore({ collection: freshCollection('lin3011-w1-queue'), historyCollection });
      const urlKey = 'w1-ws';
      const targetId = randomUUID();
      const abortId = randomUUID();
      const dispatchedAt = new Date(Date.now() - 60 * 60 * 1000);
      const t0 = dispatchedAt.getTime();

      const baseDoc = (id, overrides = {}) => ({
        _id: id, urlKey, issueIdentifier: 'LIN-100', issueId: 'uuid-100', issueTitle: 'Issue A',
        issueUrl: 'https://linear.app/x/issue/LIN-100', promptName: 'implementation', dispatchedAt,
        dispatchedBy: 'user-1', target: 'cli', repo: null, status: 'taken', takenByTokenLabel: 'consumer-1',
        resolvedAt: new Date(t0 + 2000), feedback: [], feedbackVersion: 0, feedbackDigest: null,
        ...overrides
      });
      await historyCollection.insertOne(baseDoc(targetId));
      await historyCollection.insertOne(baseDoc(abortId, { abort: true, abortTo: targetId, issueIdentifier: null }));

      // Write through the REAL Phase 1 path so feedbackDigest is computed and
      // persisted exactly as production would (LIN-3009). addFeedback stamps
      // its own `timestamp: new Date()`; the sub-second ordering this case
      // needs (target's genuine terminal at T+200ms, superseded by an abort
      // 700ms LATER at T+900ms — the plan's W1 reproduction) is pinned by
      // patching each entry's timestamp immediately after, then recomputing +
      // persisting the digest against the corrected timestamps.
      await store.addFeedback(targetId, urlKey, { message: '[failed] step one in 3m', kind: 'status' }, 'consumer-1');
      await historyCollection.updateOne({ _id: targetId }, { $set: { 'feedback.0.timestamp': new Date(t0 + 200) } });
      await store.addFeedback(abortId, urlKey, { message: '[aborted] cancelled', kind: 'status' }, 'consumer-1');
      await historyCollection.updateOne({ _id: abortId }, { $set: { 'feedback.0.timestamp': new Date(t0 + 900) } });

      for (const id of [targetId, abortId]) {
        const raw = await historyCollection.findOne({ _id: id });
        const feedbackDigest = digestFeedback(raw, { now: Date.now() });
        feedbackDigest.version = raw.feedbackVersion;
        await historyCollection.updateOne({ _id: id }, { $set: { feedbackDigest } });
      }

      // N2 baseline: the FORMATTED history path — {prompt:0} projection, then
      // listHistory -> _formatHistoryItem, then today's _buildLoops derivation
      // over the un-digested feedback plus the harvested abort. NOT a raw
      // Date-typed array; _buildLoops drops raw docs that lack `id` anyway.
      const { items: baselineItems } = await store.listHistory(urlKey, { limit: 100, projection: { prompt: 0 } });
      const baselineLoops = pipelineInternal._buildLoops({ historyItems: baselineItems, lean: false });
      const baseline = pickLoopFacingFacts(baselineLoops.find((l) => l.loopId === targetId));

      // Digest-backed (LIN-3011): a lean read that ALSO excludes feedback,
      // forcing derivation off feedbackDigest (with self-heal) alone.
      const { items: leanItems } = await store.listHistory(urlKey, { limit: 100, projection: { prompt: 0, feedback: 0 } });
      const digestBackedLoops = pipelineInternal._buildLoops({ historyItems: leanItems, lean: true });
      const digestBacked = pickLoopFacingFacts(digestBackedLoops.find((l) => l.loopId === targetId));

      // Absolute anchors on BOTH sides, asserted as strings (N2) — two sides
      // fed the same wrong input could still agree without these. LIN-4623: the Loop no longer folds the abort row's
      // [aborted] onto its target (the abort harvest is deleted), so each side's own end is the target's own [failed].
      assert.deepStrictEqual(baseline.ownEnd, { status: 'failed', at: new Date(t0 + 200).toISOString() }, 'baseline: the target\'s own end');
      assert.deepStrictEqual(digestBacked.ownEnd, { status: 'failed', at: new Date(t0 + 200).toISOString() }, 'digest-backed: the same, sourced from feedbackDigest');
      // The F1 anchor, now the step-state rule's over the same persisted rows: the abort, 700ms after the target's own
      // [failed], is the later event, so the target's STEP is stopped by it at the abort's time.
      const persisted = [await historyCollection.findOne({ _id: targetId }), await historyCollection.findOne({ _id: abortId })];
      const step = stepValuesOf(persisted).get(targetId);
      assert.strictEqual(step.stepState, 'stopped', 'the later abort wins the F1 guard: the step is stopped');
      assert.strictEqual(statusWordOf({ status: 'taken', stepState: step.stepState, stepStatus: step.stepStatus }), 'aborted');
      assert.strictEqual(new Date(step.stepCompletedAt).toISOString(), new Date(t0 + 900).toISOString());

      assert.deepStrictEqual(digestBacked, baseline,
        'no JSON normalization: a lingering Date-vs-ISO-string divergence must fail this, not be silently coerced to matching strings');
    });

    // LIN-3501 close-out L1: the milestone-funnel reader projects `feedback.kind/url/timestamp`
    // (DISPATCH_PROJECTION) and scans EVERY feedback entry for PR evidence. MangoDB collapses a
    // dotted projection into one object (first element's fields), so only a real mongod proves
    // the within-row scan: on MangoDB both rows below read not-reached.
    test('LIN-3501 (L1): PR opened scans every feedback entry of a row through the real dotted projection', async () => {
      const history = freshCollection('lin3501-history');
      const dispatchedBy = randomUUID();
      const dispatchedAt = new Date(Date.now() - 60 * 60 * 1000);
      const t1 = new Date(dispatchedAt.getTime() + 1000);
      const t2 = new Date(dispatchedAt.getTime() + 2000);
      const t3 = new Date(dispatchedAt.getTime() + 3000);
      const t4 = new Date(dispatchedAt.getTime() + 4000);
      const row = (feedback) => ({ _id: randomUUID(), dispatchedBy, dispatchedAt, target: 'cli', status: 'taken', feedback });

      // Only the LAST entry is PR evidence; the earlier two are a non-PR evidence url and a PR url that is only a status.
      const first = row([
        { kind: 'evidence', url: 'https://github.com/o/r/issues/5', timestamp: t1 },
        { kind: 'status', url: 'https://github.com/o/r/pull/7', timestamp: t2 },
        { kind: 'evidence', url: 'https://github.com/o/r/pull/7', timestamp: t3 }
      ]);
      await history.insertOne(first);
      const readFor = async () => (await stepsForAccountGroup({ accountIds: [dispatchedBy], dispatchHistory: history })).steps;

      let steps = await readFor();
      assert.strictEqual(steps.prOpened.state, STEP_STATES.REACHED, 'evidence that is not the first feedback entry is still found');
      assert.strictEqual(steps.prOpened.at, t3.toISOString());

      // A second row shaped [status, PR evidence] reaches too; the earliest evidence across rows wins.
      await history.insertOne(row([
        { kind: 'status', url: 'https://github.com/o/r/pull/8', timestamp: t1 },
        { kind: 'evidence', url: 'https://github.com/o/r/pull/8', timestamp: t4 }
      ]));
      steps = await readFor();
      assert.strictEqual(steps.prOpened.state, STEP_STATES.REACHED);
      assert.strictEqual(steps.prOpened.at, t3.toISOString());

      // The second row alone also reaches (at t4), so it is not riding on the first.
      const alone = freshCollection('lin3501-history-alone');
      await alone.insertOne(row([
        { kind: 'status', url: 'https://github.com/o/r/pull/8', timestamp: t1 },
        { kind: 'evidence', url: 'https://github.com/o/r/pull/8', timestamp: t4 }
      ]));
      const aloneSteps = (await stepsForAccountGroup({ accountIds: [dispatchedBy], dispatchHistory: alone })).steps;
      assert.strictEqual(aloneSteps.prOpened.state, STEP_STATES.REACHED);
      assert.strictEqual(aloneSteps.prOpened.at, t4.toISOString());
    });
  }
);
