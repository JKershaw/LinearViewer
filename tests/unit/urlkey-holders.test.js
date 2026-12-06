// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/urlkey-holders.js and its store projections (LIN-3381 S1.1).
 *
 * Run with: node --test tests/unit/urlkey-holders.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import { holdersFromRows, createUrlKeyHolderFinder } from '../../lib/urlkey-holders.js';
import { createReferentHolderReader } from '../../lib/connection-credential.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { DispatchTokenStore } from '../../lib/dispatch-tokens.js';
import { URLKEY_SOURCES, ACTOR_SOURCES, UNENUMERATED_SOURCES } from '../../scripts/dry-run-urlkey-duplicates.mjs';
import { collectionNames, unnamedOpenings, knownConstantNames } from '../helpers/collection-names.js';

const T1 = new Date('2026-08-01T00:00:00.000Z');
const T2 = new Date('2026-09-01T00:00:00.000Z');
const ROOT = new URL('../../', import.meta.url).pathname;
const identity = id => id;

describe('holdersFromRows (pure)', () => {
  test('one definition: four stores, canonical ids, ownerless tokens counted not held', () => {
    const merged = { 'acct-old': 'acct-new' };
    const { holdersByKey, ownerlessTokens, unresolvableHolders } = holdersFromRows({
      ownerCredentials: [
        { accountId: 'acct-a', urlKey: 'k', provider: 'linear' },
        { accountId: 'acct-k1', connectionId: 'c1', provider: 'jira' }
      ],
      connectionReferents: [{ _id: 'c1', accountId: 'acct-k1', referents: [{ urlKey: 'k', provider: 'linear', scope: 'org-1' }] }],
      proxyTokens: [{ urlKey: 'k', createdBy: 'acct-old', createdAt: T2, workspaceId: 'W1' }, { urlKey: 'k', createdBy: null }],
      dispatchTokens: [{ urlKey: 'k', createdBy: 'acct-new', createdAt: T1 }, { urlKey: 'k', createdBy: 'acct-bad' }]
    }, id => (id === 'acct-bad' ? null : merged[id] || id));
    const holders = holdersByKey.get('k');
    assert.deepStrictEqual(holders.map(h => h.accountId), ['acct-a', 'acct-k1', 'acct-new']);
    const merged1 = holders.find(h => h.accountId === 'acct-new');
    assert.deepStrictEqual(merged1.sources.sort(), ['dispatch-tokens', 'proxy-tokens']);
    assert.strictEqual(merged1.earliestTokenAt.dispatch, T1.toISOString());
    assert.strictEqual(merged1.earliestTokenAt.proxy, T2.toISOString());
    assert.deepStrictEqual(merged1.linkedWorkspaceIds, ['W1']);
    const viaConnection = holders.find(h => h.accountId === 'acct-k1');
    assert.strictEqual(viaConnection.ownerCredential, true, 'connection-keyed record is evidence through the referent');
    assert.deepStrictEqual(viaConnection.linkedWorkspaceIds, ['org-1'], 'a Linear referent scope is a workspace link');
    assert.strictEqual(ownerlessTokens, 1);
    assert.strictEqual(unresolvableHolders, 1);
  });

  test('a connection-keyed record with no matching connection is no holder', () => {
    const { holdersByKey } = holdersFromRows({ ownerCredentials: [{ accountId: 'a', connectionId: 'gone' }] }, identity);
    assert.strictEqual(holdersByKey.size, 0);
  });
});

describe('createUrlKeyHolderFinder over a seeded store', () => {
  let dir; let client; let finder; let stores;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'urlkey-holders-'));
    client = new MangoClient(dir);
    await client.connect();
    const db = client.db('t');
    stores = {
      connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
      ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
      proxyTokenStore: new ProxyTokenStore({ collection: db.collection('proxy-tokens') }),
      dispatchTokenStore: new DispatchTokenStore({ collection: db.collection('dispatch-tokens') })
    };
    finder = createUrlKeyHolderFinder({
      readReferents: createReferentHolderReader({ connectionStore: stores.connectionStore }),
      ownerCredentialStore: stores.ownerCredentialStore,
      proxyTokenStore: stores.proxyTokenStore,
      dispatchTokenStore: stores.dispatchTokenStore,
      resolveCanonicalAccountId: async id => (id === 'acct-old' ? 'acct-new' : id)
    });
    await db.collection('proxy-tokens').insertOne({ _id: 'p1', urlKey: 'k1', createdBy: 'acct-a', createdAt: T1, tokenHash: 'SECRET-HASH' });
    await db.collection('dispatch-tokens').insertMany([
      { _id: 'd1', urlKey: 'k1', createdBy: 'acct-old', createdAt: T1, tokenHash: 'SECRET-HASH' },
      { _id: 'd2', urlKey: 'k2', createdBy: 'acct-z', createdAt: T1, tokenHash: 'SECRET-HASH' }
    ]);
    await db.collection('owner-credentials').insertMany([
      { _id: 'acct-b::k1::linear', accountId: 'acct-b', urlKey: 'k1', provider: 'linear', token: 'SECRET-TOKEN', refreshToken: 'SECRET-RT' },
      { _id: 'c1', connectionId: 'c1', accountId: 'acct-c', provider: 'jira', token: 'SECRET-TOKEN' },
      { _id: 'c2', connectionId: 'c2', accountId: 'acct-q', provider: 'jira', token: 'SECRET-TOKEN' }
    ]);
    await db.collection('connections').insertMany([
      { _id: 'c1', accountId: 'acct-c', provider: 'jira', credentials: { accessToken: 'SECRET-CRED' }, referents: [{ urlKey: 'k1', provider: 'jira' }], createdAt: T1 },
      { _id: 'c2', accountId: 'acct-q', provider: 'jira', credentials: { accessToken: 'SECRET-CRED' }, referents: [{ urlKey: 'k2', provider: 'jira' }], createdAt: T1 },
      { _id: 'c3', accountId: 'acct-n', provider: 'jira', credentials: { accessToken: 'SECRET-CRED' } }
    ]);
  });
  after(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });

  test('findUrlKeyHolders covers all four stores for one key, per-key', async () => {
    const holders = await finder.findUrlKeyHolders('k1');
    assert.deepStrictEqual(holders.map(h => h.accountId), ['acct-a', 'acct-b', 'acct-c', 'acct-new']);
    assert.ok(holders.find(h => h.accountId === 'acct-c').ownerCredential);
    assert.deepStrictEqual((await finder.findUrlKeyHolders('k2')).map(h => h.accountId), ['acct-q', 'acct-z']);
    assert.deepStrictEqual(await finder.findUrlKeyHolders('nope'), []);
  });

  test('loadAllHolders agrees with the per-key lookup', async () => {
    const { holdersByKey } = await finder.loadAllHolders();
    assert.deepStrictEqual([...holdersByKey.keys()].sort(), ['k1', 'k2']);
    for (const [key, holders] of holdersByKey) assert.deepStrictEqual(holders, await finder.findUrlKeyHolders(key));
  });

  test('projections never return a hash, credential or token', async () => {
    const all = JSON.stringify([
      await stores.proxyTokenStore.listHolderRows(),
      await stores.dispatchTokenStore.listHolderRows(),
      await stores.ownerCredentialStore.listUrlKeyRecords({ includeConnectionKeyed: true }),
      await stores.connectionStore.readConnectionReferents()
    ]);
    assert.ok(!/SECRET/.test(all), all);
    assert.ok(!('workspaceId' in (await stores.dispatchTokenStore.listHolderRows('k1'))[0]), 'dispatch-tokens has no workspaceId');
    const rows = await stores.connectionStore.readConnectionReferents();
    assert.deepStrictEqual(rows.map(r => r._id).sort(), ['c1', 'c2'], 'rows with no referents field are skipped');
    assert.deepStrictEqual((await stores.connectionStore.readConnectionReferents('k2')).map(r => r._id), ['c2']);
  });

  test('without includeConnectionKeyed only the two key-bearing shapes come back', async () => {
    const rows = await stores.ownerCredentialStore.listUrlKeyRecords();
    assert.deepStrictEqual(rows.map(r => r.accountId), ['acct-b']);
  });
});

describe('source constraints (D6 and the source-scanning censuses)', () => {
  const read = p => readFileSync(join(ROOT, p), 'utf8');
  test('the module opens no collection and imports no connection store', () => {
    const src = read('lib/urlkey-holders.js');
    assert.ok(!/connection-store|connection-credential/.test(src.replace(/^\s*\*.*$/gm, '').replace(/\/\/.*$/gm, '')), 'no import of the seam or store');
    assert.ok(!/readConnection[A-Z]\w*\s*\(/.test(src));
    assert.ok(!/\bcollection\s*\(/.test(src));
  });
  test('no grantDeclaration/grantRefusal token in the three census-scanned files', () => {
    for (const f of ['lib/urlkey-holders.js', 'lib/dispatch-tokens.js', 'lib/owner-credential-store.js']) {
      assert.ok(!/grantDeclaration|grantRefusal/.test(read(f)), f);
    }
  });
  test('no .credentials text in the new module (the D15 census counts any such line)', () => {
    assert.ok(!/\.credentials([^a-zA-Z_]|$)/m.test(read('lib/urlkey-holders.js')));
  });
});

// ---------------------------------------------------------------------------
// Class guard: every collection the app opens is classified. Names come from the one shared
// helper (tests/helpers/collection-names.js, LIN-4234), not a list maintained here.
// ---------------------------------------------------------------------------
// H holder store; B actor store; C urlKey-bearing (read by the dry-run's no-holder
// count); N carries no urlKey (reason given).
const COLLECTION_CLASSES = {
  'owner-credentials': 'H', 'connections': 'H', 'proxy-tokens': 'H', 'dispatch-tokens': 'H',
  'dispatch-queue': 'B', 'dispatch-history': 'B', 'saved-chats': 'B', 'task-mode-events': 'B',
  'credential-lifecycle-events': 'B', 'task_share_links': 'B', 'user-preferences': 'B',
  'sessions': 'B',
  'close-out-events': 'BC', 'foreman-status': 'C', 'llm-call-log': 'C', 'prompt-traces': 'C', 'proxy-events': 'C',
  'observation-sessions': 'C', 'observer-shadow-log': 'C', 'wake_shadow': 'C', 'liveness-alarms': 'C',
  'custom-prompts': 'C', 'report-history': 'C', 'task-snapshots': 'C', 'task-decisions': 'C', 'run-paragraph': 'C',
  'workspaces': 'C', 'workspace-halt': 'C',
  // Key inside `_id` or a non-`urlKey` field: read by the no-holder count through URLKEY_SOURCES.
  // LIN-4537: brief-cache and recap-cache are retired; they stay until scripts/drop-brief-recap-caches.mjs drops them.
  'brief-cache': 'C', 'recap-cache': 'C', 'workspace-preferences': 'C', 'harbour-comments': 'C',
  'observer-state': 'C', 'local-issues': 'C',
  'consumer-heartbeats': 'C', 'kpi-daily-rollup': 'C', 'dismissal-suggestions': 'C', 'dispatch-presets': 'C', 'run-proposals': 'C',
  // LIN-4540: shelving retired and no code reads it; its old rows are history and still carry a urlKey.
  'shelved-rulings': 'C',
  'ship-biscuit-editions': 'C', 'collective-characters': 'C', 'collective-presets': 'C',
  // LIN-3853: the table (key in `_id`), the log (urlKey; actor.id may be a token label so not an actor source), the presets (urlKey and createdBy).
  'model-routing': 'C', 'model-routing-log': 'C', 'model-routing-presets': 'BC',
  // LIN-3846: urlKey field; actor.id may be a token label, so not an actor source.
  'workspace-change-log': 'C',
  // LIN-4493: records (lib/records-store.js) and its ticket claims and query log, each keyed by urlKey. Class C, not B:
  // `by`/`to` hold stage names as well as person refs.
  'records': 'C', 'records-refs': 'C', 'records-query-log': 'C',
  // LIN-4234: both carry a top-level urlKey and were in neither this table nor URLKEY_SOURCES before, so the
  // no-holder count could not see them. request-usage: one document per model request (lib/request-usage-store.js).
  // usage-snapshot-intake: one counter document per workspace per UTC day (lib/usage-snapshot-intake.js).
  'request-usage': 'C', 'usage-snapshot-intake': 'C',
  // The only C members NOT read; the report names them (UNENUMERATED_SOURCES) so the count is never read as complete.
  'run-summary-cache': 'C-named', 'session-summary-cache': 'C-named',
  // No urlKey at all.
  'account-merge-events': 'N', 'account-workspaces': 'N', 'accounts': 'N', 'free-tier-usage': 'N',
  'harbour-feedback-tokens': 'N', 'scheduler-locks': 'N', 'email-magic-links': 'N', 'shares': 'N',
  // LIN-4661: the credential key canary, one key-check document.
  'credential-key-check': 'N',
  // LIN-4687: the shared rate-limit count, keyed by an HMAC of an address (lib/rate-limit-store.js).
  'rate-limit-hits': 'N'
};

describe('class guard: every collection is classified', () => {
  // LIN-4234: the universe is read from the one shared helper (tests/helpers/collection-names.js): literals in
  // server.js, lib/** and routes/**, plus the value of every `*_COLLECTION` constant under lib/**. Nothing is
  // hand-added here, so a constant-named collection cannot be missed by this table and seen by the erasure guard.
  const { names: universe } = collectionNames();

  test('no collection the app opens is missing from the table', () => {
    const missing = [...universe].filter(c => !(c in COLLECTION_CLASSES));
    assert.deepStrictEqual(missing, [], `unclassified collection(s): ${missing}. Classify each as holder (H), actor (B), urlKey-bearing (C) or key-less (N), and wire H/B/C into the dry-run.`);
  });

  test('the planted unclassified collection is caught', () => {
    assert.ok(['mystery-store'].filter(c => !(c in COLLECTION_CLASSES)).length > 0);
  });

  // LIN-4234 census: the literal scan above reads `collection('name')` only. A `db.collection(<identifier>)` in
  // server.js is read only when the identifier is an imported *_COLLECTION constant; anything else is a hole.
  test('census (LIN-4234): every non-literal collection(...) in server.js is an imported *_COLLECTION constant', () => {
    const server = readFileSync(join(ROOT, 'server.js'), 'utf8');
    assert.deepStrictEqual(unnamedOpenings(server, knownConstantNames()), []);
  });

  test('the census is not vacuous (LIN-4234): a local const, or an inline expression, opened by identifier is caught', () => {
    const planted = "const name = 'x';\nconst store = db.collection(name);\nconst other = db.collection('a' + b);\n"
      + "import { USAGE_SNAPSHOT_INTAKE_COLLECTION } from './lib/usage-snapshot-intake.js';\n"
      + 'db.collection(USAGE_SNAPSHOT_INTAKE_COLLECTION);\n';
    assert.deepStrictEqual(unnamedOpenings(planted, knownConstantNames()), ['name', "'a' + b"]);
  });

  test('the dry-run sources agree with the table, and every C/B entry is actually wired', () => {
    // 'sessions' (B) is read by its own walker, 'connections' (H) through the seam.
    const SEPARATE = new Set(['sessions', 'connections']);
    const urlKeyCollections = new Set(URLKEY_SOURCES.map(s => s.collection));
    const actorCollections = new Set(ACTOR_SOURCES.map(s => s.collection));
    const named = new Set(UNENUMERATED_SOURCES.map(s => s.collection));
    for (const [collection, cls] of Object.entries(COLLECTION_CLASSES)) {
      if (SEPARATE.has(collection)) continue;
      if (cls.includes('C') && cls !== 'C-named') assert.ok(urlKeyCollections.has(collection), `${collection} is class C but not in URLKEY_SOURCES`);
      if (cls === 'C-named') assert.ok(named.has(collection) && !urlKeyCollections.has(collection), `${collection} must be named in UNENUMERATED_SOURCES`);
      if (cls.includes('B')) assert.ok(actorCollections.has(collection), `${collection} is class B but not in ACTOR_SOURCES`);
      assert.ok(/^(H|B|C|BC|C-named|N)$/.test(cls), `${collection}: no escape tags (got ${cls})`);
    }
    for (const s of URLKEY_SOURCES) assert.ok(COLLECTION_CLASSES[s.collection] && !['N', 'C-named'].includes(COLLECTION_CLASSES[s.collection]), s.collection);
    for (const s of ACTOR_SOURCES) assert.ok(/B/.test(COLLECTION_CLASSES[s.collection]) || COLLECTION_CLASSES[s.collection] === 'H', s.collection);
    for (const u of UNENUMERATED_SOURCES) assert.ok(u.reason.length > 0, u.collection);
  });
});
