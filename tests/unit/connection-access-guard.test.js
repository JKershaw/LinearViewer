// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3124 PR1 (G) — D6 connection-access guard suite (T4).
 *
 * Replaces `tests/unit/connection-store-no-read-switch.test.js` (retired) by
 * SUBSUMING all four of its arms and adding the D6 additions. Every arm is a
 * pure `check(sources) -> offenders` with a registered planted offender that
 * MUST fail it, plus a meta-test that fails if any arm lacks one.
 *
 * Mapping to the retired file's assertions:
 *   (a) only allow-listed modules import the store   -> arm a1 (exact)
 *   (b) no non-test source calls connectionStore.get -> arm b′ (LEGACY_CONNECTION_GET)
 *   (c) protected modules import nothing             -> arm c
 *   (d) no provider index.js imports the store       -> arm d
 *
 * Run with: node --test tests/unit/connection-access-guard.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionStore } from '../../lib/connection-store.js';
import { workspaceApiUnitFiles } from './lib/workspace-api-unit.js';
import {
  REPO_ROOT,
  loadRawSources,
  loadStrippedSources,
  stripComments,
  importerOffenders,
  readUsageOffenders,
  protectedImportOffenders,
  providerIndexImportOffenders,
  wiringOffenders,
  siblingCallOffenders,
  namedCallOffenders,
  byConnectionWriteOffenders,
  registryOffenders,
  refresherInstanceOffenders,
  DECOY_LANES,
} from '../fixtures/connection-access-guards.js';

// ---------------------------------------------------------------------------
// Allow-lists / protected set (the D6 declarations)
// ---------------------------------------------------------------------------

const STORE_ALLOWED_IMPORTERS = [
  'server.js',
  'routes/auth.js',
  'routes/account-merge.js',
  'lib/github-install-flow.js',
  'routes/jira-auth.js',
  // LIN-3124 PR2 (S6): the lifecycle module imports `CONNECTION_ORIGIN`; the
  // store INSTANCE is otherwise injected.
  'lib/connection-lifecycle.js',
];
// LIN-3124 PR2 (S2/S8): the seam, imported by the server (hydration wiring).
// LIN-4660: the session store no longer imports it — the persist sanitizer moved
// to the store-free session codec (lib/session-codec.js), its one home.
// LIN-3124 PR3 checkpoint E (F1):
// extended by EXACTLY the four modules holding the 10 `writeConnection`
// conversion seams (auth ×2, GitHub install flow ×3, Jira ×4, merge ×1).
const CREDENTIAL_ALLOWED_IMPORTERS = [
  'server.js',
  'routes/auth.js',
  'lib/github-install-flow.js',
  'routes/jira-auth.js',
  'routes/account-merge.js',
  // LIN-3124 PR3 checkpoint F (T27): the test-only fixture writers' opt-in
  // connection-backed variants (routes/test.js is mounted only under NODE_ENV=test).
  'routes/test.js',
];
// LIN-3124 PR2 (S6): the release functions, called at the census sites plus the
// account merge. LIN-3124 PR3 checkpoint E: + the converter's D18 step-1/2
// orphan release (`releaseOrphanOwnerRecord`, arm f6). Exact at this tree.
// LIN-4701: + routes/email-auth.js (Dismiss on a Reconnect line ends the workspace's last-referent Connection, as the remove route does).
const LIFECYCLE_ALLOWED_IMPORTERS = ['server.js', 'routes/workspace.js', 'routes/account-merge.js', 'routes/email-auth.js', 'lib/connection-credential.js'];
// LIN-3124 PR3 (C): `lib/connection-access.js` is the arm's pure selection
// helpers. It imports none of the three connection modules and is imported only
// by the single credential seam. Exact at this tree.
const ACCESS_ALLOWED_IMPORTERS = ['lib/connection-credential.js'];
const READ_ALLOWED_MODULES = ['lib/connection-store.js', 'lib/connection-credential.js', 'lib/connection-lifecycle.js'];

// LIN-3910: the workspace-API routes are derived from the unit helper, not named
// file by file, so a LIN-2246 split (routes/workspace-api-<name>.js) is protected
// the moment it lands. No unit member is omitted; an intentional omission would
// be filtered out here with its reason recorded beside the filter.
const PROTECTED_MODULES = [
  'lib/workspace-token-resolver.js',
  'lib/workspace-token-refresh.js',
  'lib/credential-invariant-sweep.js',
  ...workspaceApiUnitFiles(REPO_ROOT),
  'lib/workspace.js',
  'lib/workspace-title-resolver.js',
  'lib/suspect-credential-refresh.js',
  'lib/refresh-on-resolve-gate.js',
];

// D6(f): the connection-keyed OwnerCredentialStore writes are reachable only
// from the single credential seam (lib/connection-credential.js, PR2's S2).
// Arm f3 enforces this with the `\.\w+ByConnection\s*\(` wildcard, excluding
// the read `getByConnection` (arm f5) and lifecycle-only `deleteByConnection`
// (arm f2); the deleted `promoteToConnection` name is pinned absent (arm f4).
const BY_CONNECTION_SEAM = ['lib/connection-credential.js'];

const REAL = loadStrippedSources();
const RAW = loadRawSources();

// ---------------------------------------------------------------------------
// Synthetic-source helpers
// ---------------------------------------------------------------------------

function withFile(sources, rel, src) {
  const m = new Map(sources);
  m.set(rel, src);
  return m;
}

const STORE_IMPORT = "import { writeConnection } from '../lib/connection-store.js';\n";
const CRED_IMPORT = "import { x } from '../lib/connection-credential.js';\n";
const LIFECYCLE_IMPORT = "import { x } from '../lib/connection-lifecycle.js';\n";
const ACCESS_IMPORT = "import { x } from '../lib/connection-access.js';\n";

// ---------------------------------------------------------------------------
// Source arms (pure `check(sources) -> offenders` + planted offender)
// ---------------------------------------------------------------------------

const SOURCE_ARMS = [
  {
    id: 'a1',
    name: 'connection-store.js importers are EXACTLY the allow-list',
    check: (s) => importerOffenders(s, 'lib/connection-store.js', STORE_ALLOWED_IMPORTERS, { exact: true }),
    planted: withFile(REAL, 'lib/evil-importer.js', STORE_IMPORT),
    plantedNote: 'an extra importer (also fails for a dropped allow-listed importer)',
  },
  {
    id: 'a2',
    name: 'connection-credential.js importers are EXACTLY the allow-list',
    check: (s) => importerOffenders(s, 'lib/connection-credential.js', CREDENTIAL_ALLOWED_IMPORTERS, { exact: true }),
    planted: withFile(REAL, 'lib/evil-importer.js', CRED_IMPORT),
    plantedNote: 'an extra importer (also fails for a dropped allow-listed importer)',
  },
  {
    id: 'a3',
    name: 'connection-lifecycle.js importers are EXACTLY the allow-list',
    check: (s) => importerOffenders(s, 'lib/connection-lifecycle.js', LIFECYCLE_ALLOWED_IMPORTERS, { exact: true }),
    planted: withFile(REAL, 'lib/evil-importer.js', LIFECYCLE_IMPORT),
    plantedNote: 'an extra importer (also fails for a dropped allow-listed importer)',
  },
  {
    id: 'a4',
    name: 'connection-access.js importers are EXACTLY the allow-list',
    check: (s) => importerOffenders(s, 'lib/connection-access.js', ACCESS_ALLOWED_IMPORTERS, { exact: true }),
    planted: withFile(REAL, 'lib/evil-importer.js', ACCESS_IMPORT),
    plantedNote: 'an extra importer (also fails for a dropped allow-listed importer)',
  },
  {
    id: 'b1',
    name: 'readConnection* identifiers live only in the reader modules',
    check: (s) => readUsageOffenders(s, READ_ALLOWED_MODULES),
    planted: withFile(REAL, 'routes/workspace-api.js', `${REAL.get('routes/workspace-api.js')}\nconnectionStore.readConnectionById('x');\n`),
    plantedNote: 'a read call in a protected route module',
  },
  {
    id: 'b2',
    name: 'no legacy connectionStore.get( anywhere (the retired arm b)',
    check: (s) => readUsageOffenders(s, READ_ALLOWED_MODULES),
    planted: withFile(REAL, 'server.js', `${REAL.get('server.js')}\nconnectionStore.get('a', 'b', 'c');\n`),
    plantedNote: 'a legacy .get( call',
  },
  {
    id: 'c',
    name: 'the protected modules import none of the three modules',
    check: (s) => protectedImportOffenders(s, PROTECTED_MODULES),
    planted: withFile(REAL, 'lib/workspace.js', `${REAL.get('lib/workspace.js')}\n${CRED_IMPORT}`),
    plantedNote: 'a protected module importing connection-credential.js',
  },
  {
    id: 'd',
    name: 'no provider index.js imports any of the three modules (LIN-675)',
    check: (s) => providerIndexImportOffenders(s),
    planted: withFile(REAL, 'lib/providers/github/index.js', `${REAL.get('lib/providers/github/index.js')}\n${STORE_IMPORT}`),
    plantedNote: 'a provider index importing connection-store.js',
  },
  {
    id: 'e1',
    name: 'connection wiring appears only in server.js',
    check: (s) => wiringOffenders(s),
    planted: withFile(REAL, 'lib/evil-wiring.js', "const c = db.collection('connections');\n"),
    plantedNote: 'connection wiring in another module',
  },
  {
    id: 'e2',
    name: 'new ConnectionStore( is constructed exactly once, in server.js',
    check: (s) => wiringOffenders(s),
    planted: withFile(REAL, 'server.js', `${REAL.get('server.js')}\nconst second = new ConnectionStore({ collection: connectionsCollection });\n`),
    plantedNote: 'a second ConnectionStore construction',
  },
  {
    id: 'f1',
    name: 'copyToConnection / finalizePromotion only from connection-credential.js',
    check: (s) => siblingCallOffenders(s, ['copyToConnection', 'finalizePromotion'], ['lib/connection-credential.js']),
    planted: withFile(REAL, 'server.js', `${REAL.get('server.js')}\nownerCredentialStore.copyToConnection('a', 'b', 'jira', 'c');\n`),
    plantedNote: 'a copyToConnection call outside its single caller',
  },
  {
    id: 'f2',
    name: 'deleteByConnection only from connection-lifecycle.js',
    check: (s) => siblingCallOffenders(s, ['deleteByConnection'], ['lib/connection-lifecycle.js']),
    planted: withFile(REAL, 'server.js', `${REAL.get('server.js')}\nownerCredentialStore.deleteByConnection('c');\n`),
    plantedNote: 'a deleteByConnection call outside lifecycle',
  },
  {
    id: 'f3',
    name: '*ByConnection writes live only in connection-credential.js (wildcard)',
    check: (s) => byConnectionWriteOffenders(s, BY_CONNECTION_SEAM),
    planted: withFile(REAL, 'routes/proxy.js', `${REAL.get('routes/proxy.js')}\nownerCredentialStore.rotateByConnection('c', {});\n`),
    plantedNote: 'a new-named *ByConnection write outside the seam',
  },
  {
    id: 'f4',
    name: 'the deleted promoteToConnection name appears nowhere',
    check: (s) => siblingCallOffenders(s, ['promoteToConnection'], []),
    planted: withFile(REAL, 'lib/connection-credential.js', '\nstore.promoteToConnection();\n'),
    plantedNote: 'the deleted method name reappearing',
  },
  {
    id: 'f5',
    name: 'getByConnection reads live only in connection-credential.js',
    check: (s) => siblingCallOffenders(s, ['getByConnection'], BY_CONNECTION_SEAM),
    planted: withFile(REAL, 'server.js', `${REAL.get('server.js')}\nownerCredentialStore.getByConnection('c');\n`),
    plantedNote: 'a getByConnection read outside the seam',
  },
  {
    id: 'f6',
    name: 'releaseOrphanOwnerRecord is called only from connection-credential.js',
    check: (s) => namedCallOffenders(s, ['releaseOrphanOwnerRecord'], BY_CONNECTION_SEAM),
    planted: withFile(REAL, 'server.js', `${REAL.get('server.js')}\nawait releaseOrphanOwnerRecord({ connectionId: 'c' });\n`),
    plantedNote: 'a releaseOrphanOwnerRecord call outside the seam',
  },
];

describe('LIN-3124 PR2 — connection-release census (D6 sibling pin)', () => {
  // The lifecycle release is called at exactly the 7 durable-delete census
  // sites (D4): definitive-revocation ×3 in server.js (ensureValidToken's two
  // catches and the handleUnauthorizedError connection arm PR3 C3 added — each
  // scoped to the ACTIVE connection-backed binding, review blocker 3), unlink ×1
  // in server.js, whole-workspace removal ×1 in server.js + ×2 in
  // routes/workspace.js. PR3 review blocker 3 removed the legacy 401 arm's
  // release (8 -> 7): that arm is reached only when the active binding is legacy,
  // and an unscoped revoke there deleted connection-backed siblings. Note
  // `releaseOrphanOwnerRecord` is NOT part of this count — it is the converter's
  // failure-path release (arm f6), not one of these sites.
  const KNOWN_CONNECTION_RELEASE_COUNT = 7;
  const RELEASE_CALL = /releaseConnectionCredential\s*\(/g;

  function releaseCallCount(sources) {
    const files = ['server.js', 'routes/workspace.js'];
    return files.reduce((n, rel) => n + ((sources.get(rel) || '').match(RELEASE_CALL) || []).length, 0);
  }

  test('releaseConnectionCredential is called at exactly the 7 census sites', () => {
    assert.strictEqual(releaseCallCount(REAL), KNOWN_CONNECTION_RELEASE_COUNT);
  });

  test('planted: a dropped site fails the census', () => {
    const dropped = new Map(REAL);
    dropped.set('server.js', REAL.get('server.js').replace(
      "if (connectionId) await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace, provider, scope: workspace.activeBinding.scope, mode: 'revoke', evict: evictReferentFor(accountId) })",
      'await noop()'
    ));
    assert.ok(releaseCallCount(dropped) < KNOWN_CONNECTION_RELEASE_COUNT);
  });
});

describe('LIN-3124 PR1 T4 — D6 source arms', () => {
  for (const arm of SOURCE_ARMS) {
    test(`arm ${arm.id}: ${arm.name}`, () => {
      assert.deepEqual(arm.check(REAL), [], `arm ${arm.id} must be clean on the real corpus`);
      const offenders = arm.check(arm.planted);
      assert.ok(offenders.length > 0,
        `arm ${arm.id} must flag its planted offender (${arm.plantedNote}); got ${JSON.stringify(offenders)}`);
    });
  }

  test('meta: every source arm declares a planted offender that fails it', () => {
    for (const arm of SOURCE_ARMS) {
      assert.ok(arm.planted, `arm ${arm.id} is missing a planted case`);
      assert.ok(arm.check(arm.planted).length > 0, `arm ${arm.id}'s planted case does not fail it`);
    }
  });
});

// ---------------------------------------------------------------------------
// G3b (PR2 verdict b39d8121): exactly one production createConnectionRefresher
// ---------------------------------------------------------------------------

describe('LIN-3124 PR2 G3b — single connection refresher instance', () => {
  test('exactly one createConnectionRefresher( instance, in server.js', () => {
    assert.deepEqual(refresherInstanceOffenders(REAL), []);
  });

  test('planted: a dropped instance fails the pin', () => {
    const dropped = new Map(REAL);
    dropped.set('server.js', REAL.get('server.js').replace(
      '= createConnectionRefresher({',
      '= buildRefresher({'
    ));
    assert.ok(refresherInstanceOffenders(dropped).length > 0);
  });

  test('planted: a second instance outside server.js fails the pin', () => {
    const planted = withFile(REAL, 'lib/workspace.js', `${REAL.get('lib/workspace.js')}\nconst second = createConnectionRefresher({});\n`);
    assert.ok(refresherInstanceOffenders(planted).length > 0);
  });
});

// ---------------------------------------------------------------------------
// B3: the f3 wildcard must catch every *ByConnection call shape
// ---------------------------------------------------------------------------

describe('LIN-3124 PR2 B3 — f3 wildcard call shapes', () => {
  const SHAPES = [
    ['optional-chaining receiver', "ownerCredentialStore?.putByConnection('c', {});"],
    ['call-chain receiver', "getStore().putByConnection('c', {});"],
    ['indexed receiver', "stores[0].rotateByConnection('c', {});"],
    ['this receiver outside the defining module', "this.putByConnection('c', {});"],
  ];

  for (const [name, call] of SHAPES) {
    test(`planted: ${name} is flagged`, () => {
      const planted = withFile(REAL, 'routes/proxy.js', `${REAL.get('routes/proxy.js')}\n${call}\n`);
      assert.ok(byConnectionWriteOffenders(planted, BY_CONNECTION_SEAM).length > 0, `${name} must be flagged`);
    });
  }

  test('the real tree stays clean — the defining module self-call is exempt', () => {
    assert.deepEqual(byConnectionWriteOffenders(REAL, BY_CONNECTION_SEAM), []);
    assert.ok(REAL.get('lib/owner-credential-store.js').includes('this.putByConnection('),
      'the only allowed self-call in the tree');
  });
});

// ---------------------------------------------------------------------------
// Prototype-reflection registry (every ConnectionStore method classified)
// ---------------------------------------------------------------------------

const METHOD_CLASSES = {
  _id: 'INTERNAL',
  put: 'WRITE',
  readConnectionByParts: 'READ',
  // LIN-3124 PR2 (S1): the connection-first read/delete lifecycle.
  link: 'WRITE',
  readConnectionById: 'READ',
  // LIN-3124 PR3 checkpoint E: the D18 ambiguous-acknowledgement re-read.
  readConnectionOutcome: 'READ',
  readConnectionsByIds: 'READ',
  readConnectionsByReferent: 'READ',
  readReferencedConnections: 'READ',
  // LIN-3381: the urlKey-holder projection (referents only, no credentials).
  readConnectionReferents: 'READ',
  readConnectionsByAccountPrefix: 'READ',
  updateCredentials: 'WRITE',
  // LIN-3278: the CAS mirror repair (best-effort heal of a stale Connection
  // mirror from the authoritative owner record).
  mirrorCredentialIfUnchanged: 'WRITE',
  removeReferent: 'WRITE',
  // LIN-3125 Phase 1 (C1): the held-mode referent-only write.
  addReferent: 'WRITE',
  deleteIfUnreferenced: 'WRITE',
  deleteConnection: 'WRITE',
  deleteEmptyByAccountPrefix: 'WRITE',
};

describe('LIN-3124 PR1 T4 — ConnectionStore method registry', () => {
  const methods = Object.getOwnPropertyNames(ConnectionStore.prototype).filter(n => n !== 'constructor');

  test('every own method is classified READ or WRITE, and the naming law holds', () => {
    assert.deepEqual(registryOffenders(methods, METHOD_CLASSES), []);
  });

  test('the test-only read is renamed to readConnectionByParts and `get` is gone', () => {
    assert.ok(methods.includes('readConnectionByParts'), 'expected the renamed read');
    assert.ok(!methods.includes('get'), 'the ConnectionStore get() must be renamed to the readConnection* law');
  });

  test('planted: an unclassified / misnamed method fails the registry', () => {
    assert.ok(registryOffenders([...methods, 'mysteryMethod'], METHOD_CLASSES).length > 0);
    assert.ok(registryOffenders(['readSomethingElse'], { readSomethingElse: 'READ' }).length > 0);
    assert.ok(registryOffenders(['readMislabeled'], { readMislabeled: 'WRITE' }).length > 0);
  });
});

// ---------------------------------------------------------------------------
// String-aware comment stripper (the "a//b" hole) + independent import count
// ---------------------------------------------------------------------------

// The retired stripper: strips `//` after any non-`:` char, INCLUDING inside a
// string literal — so it hid a real offender that followed `"a//b"` on the line.
const badStrip = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

function stripperOffenders(stripFn) {
  const offenders = [];
  const commentOnly = '// connectionStore.readConnectionById(\nconst s = "a//b";\n';
  if (stripFn(commentOnly).includes('readConnectionById')) offenders.push('a comment mention survived stripping');
  const hole = 'const s = "a//b"; connectionStore.readConnectionById("x");\n';
  if (!stripFn(hole).includes('readConnectionById')) offenders.push('a real offender after "a//b" was hidden');
  return offenders;
}

describe('LIN-3124 PR1 T4 — string-aware comment stripper', () => {
  test('strips comment-only mentions and keeps a real offender after "a//b"', () => {
    assert.deepEqual(stripperOffenders(stripComments), []);
  });

  test('planted: the retired stripper hides the offender after "a//b"', () => {
    assert.ok(stripperOffenders(badStrip).length > 0,
      'the old stripper must be caught hiding an offender after a string containing //');
  });

  test('corpus self-check: import detection is unchanged by stripping, and matches the known 5', () => {
    const importLine = /^import\b[^\n]*connection-store\.js/m;
    const rawImporters = [...RAW].filter(([, s]) => importLine.test(s)).map(([r]) => r).sort();
    const strippedImporters = [...REAL].filter(([, s]) => importLine.test(s)).map(([r]) => r).sort();
    assert.deepEqual(rawImporters, strippedImporters, 'stripping must not change which files import the store');
    assert.deepEqual(rawImporters, [...STORE_ALLOWED_IMPORTERS].sort(), 'the independent count is the 5 known importers');
  });
});

// ---------------------------------------------------------------------------
// Retired guard's four assertions, subsumed (each old offender still fails)
// ---------------------------------------------------------------------------

describe('LIN-3124 PR1 T4 — retired no-read-switch assertions are subsumed', () => {
  test('(a) a non-allow-listed importer still fails', () => {
    assert.ok(importerOffenders(withFile(REAL, 'lib/evil.js', STORE_IMPORT), 'lib/connection-store.js', STORE_ALLOWED_IMPORTERS, { exact: true }).length > 0);
  });
  test('(b) a connectionStore.get( call still fails', () => {
    assert.ok(readUsageOffenders(withFile(REAL, 'server.js', `${REAL.get('server.js')}\nconnectionStore.get('a','b','c');\n`), READ_ALLOWED_MODULES).length > 0);
  });
  test('(c) a protected module importing the store still fails', () => {
    assert.ok(protectedImportOffenders(withFile(REAL, 'lib/workspace.js', `${REAL.get('lib/workspace.js')}\n${STORE_IMPORT}`), PROTECTED_MODULES).length > 0);
  });
  test('(c) a connection import in a split workspace-API module fails (LIN-3910)', () => {
    for (const rel of ['routes/workspace-api-feedback.js', 'routes/workspace-api-issue-write.js']) {
      assert.ok(PROTECTED_MODULES.includes(rel), `${rel} is outside arm c`);
      const mutant = withFile(REAL, rel, `${REAL.get(rel)}\n${CRED_IMPORT}`);
      assert.deepEqual(protectedImportOffenders(mutant, PROTECTED_MODULES), [rel]);
    }
  });
  test('(d) a provider index importing the store still fails', () => {
    assert.ok(providerIndexImportOffenders(withFile(REAL, 'lib/providers/linear/index.js', `${REAL.get('lib/providers/linear/index.js')}\n${STORE_IMPORT}`)).length > 0);
  });
});

// ---------------------------------------------------------------------------
// Decoy lane registry (PR1 static stand-in)
// ---------------------------------------------------------------------------
//
// D6's session-credential rule has a static half (the 5 off-session raw readers,
// pinned in T5) and a behavioural half — a decoy-token test where the raw
// session row carries a decoy accessToken/credentials.token, the Connection
// holds the real one, and every lane must return the real one. In PR1 there is
// no connection-backed read yet, so the behavioural half lands with the read
// cutover (PR3, T18). This registry pins the LANE SET now, so a lane cannot be
// silently dropped before the behavioural test is written.
// LIN-3124 PR3 checkpoint F: the registry now lives in the shared fixture so the
// behavioural half (tests/unit/lin-3124-pr3-t18-decoy.test.js) iterates the SAME
// lane set and its coverage meta-check fails if a lane has no probe.

function decoyLaneOffenders(sources) {
  const workspaceSrc = sources.get('lib/workspace.js') || '';
  const serverSrc = sources.get('server.js') || '';
  const offenders = [];
  for (const { lane, accessor } of DECOY_LANES) {
    const re = new RegExp(`\\bfunction\\s+${accessor}\\s*\\(`);
    const present = re.test(workspaceSrc) || re.test(serverSrc);
    if (!present) offenders.push(`${lane}: accessor ${accessor} is missing`);
  }
  return offenders;
}

describe('LIN-3124 PR1 T4 — decoy lane registry (static)', () => {
  test('every decoy lane accessor exists (the lane set is intact)', () => {
    assert.deepEqual(decoyLaneOffenders(REAL), []);
  });

  test('planted: dropping a lane accessor fails the registry', () => {
    const dropped = new Map(REAL);
    dropped.set('lib/workspace.js', REAL.get('lib/workspace.js').replace('export function getWorkspaceCallScope(', 'function removedCallScope('));
    assert.ok(decoyLaneOffenders(dropped).length > 0);
  });

  test('planted: dropping getWorkspaceToken fails even though getWorkspaceTokenExpiry exists', () => {
    const dropped = new Map(REAL);
    dropped.set('lib/workspace.js', REAL.get('lib/workspace.js').replace('export function getWorkspaceToken(', 'function removedWsTok('));
    assert.ok(decoyLaneOffenders(dropped).length > 0);
  });
});
