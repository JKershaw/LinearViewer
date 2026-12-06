// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3124 PR3 — checkpoint C3: handleUnauthorizedError connection arm, the
 * adopt entrant's connection-keyed read + side-table hydration, and the
 * connection-release census. Dark: no connection-backed binding exists until
 * the write flip.
 *
 * Run: node --test tests/unit/lin-3124-pr3-checkpoint-c3.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createConnectionAccess } from '../../lib/connection-credential.js';
import { fingerprintCredential } from '../../lib/credential-diagnostics.js';
import { workspaceApiUnitFiles } from './lib/workspace-api-unit.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(__dirname, '../../server.js'), 'utf8');
const CREDENTIAL_SRC = readFileSync(join(__dirname, '../../lib/connection-credential.js'), 'utf8');

const BUFFER = 5 * 60 * 1000;
const future = () => Date.now() + 3_600_000;
const conn = (id, provider, unitId, credentials) => ({ _id: id, accountId: id.split('::')[0], provider, unitId, credentials, referents: [] });

function accessWith(overrides = {}) {
  return createConnectionAccess({
    connectionStore: {
      readConnectionsByReferent: async () => overrides.connections ?? [],
      readConnectionById: async (id) => (overrides.byId ?? {})[id] ?? null,
    },
    ownerCredentialStore: { getByConnection: async () => overrides.record ?? null },
    refreshConnection: async () => null,
    resolveCanonicalAccountId: async (id) => id,
    selectOwnerSessionRow: () => null,
    normalizeProvider: (ws) => ws?.provider || 'linear',
    fingerprintCredential,
    gate: { shouldAttempt: () => true },
    lifecycleEventStore: { recordEvent: async () => {} },
    bufferMs: BUFFER,
    now: () => Date.now(),
  });
}

function connectionBackedWorkspace(overrides = {}) {
  const binding = { provider: 'linear', scope: 'org', connectionId: 'acct::linear::org', ...overrides.binding };
  return { id: 'w', urlKey: 'u', provider: 'linear', activeBinding: { provider: 'linear', scope: 'org' }, bindings: [binding] };
}

describe('LIN-3124 PR3 checkpoint C3 — adoptConnectionCredential (D7 adopt entrant)', () => {
  test('adopts a differing connection-keyed credential', async () => {
    const access = accessWith({ byId: { 'acct::linear::org': conn('acct::linear::org', 'linear', 'org', { token: 'conn-new', tokenExpiresAt: future() }) } });
    const out = await access.adoptConnectionCredential({ workspace: connectionBackedWorkspace(), ownerAccountId: 'acct', fingerprint: fingerprintCredential('stale') });
    assert.strictEqual(out.token, 'conn-new');
    assert.strictEqual(out.credentialBag.token, 'conn-new');
    assert.strictEqual(out.binding.connectionId, 'acct::linear::org');
  });

  test('never adopts a byte-identical credential', async () => {
    const access = accessWith({ byId: { 'acct::linear::org': conn('acct::linear::org', 'linear', 'org', { token: 'same', tokenExpiresAt: future() }) } });
    assert.strictEqual(await access.adoptConnectionCredential({ workspace: connectionBackedWorkspace(), ownerAccountId: 'acct', fingerprint: fingerprintCredential('same') }), null);
  });

  test('returns null for a legacy (non-connection-backed) workspace', async () => {
    const access = accessWith({});
    const legacy = { id: 'w', urlKey: 'u', provider: 'linear', bindings: [{ provider: 'linear', scope: 'org', credentials: { token: 'x' } }] };
    assert.strictEqual(await access.adoptConnectionCredential({ workspace: legacy, ownerAccountId: 'acct', fingerprint: 'f' }), null);
  });

  test('never adopts another account connection', async () => {
    const access = accessWith({ byId: { 'acct::linear::org': conn('other::linear::org', 'linear', 'org', { token: 'other', tokenExpiresAt: future() }) } });
    assert.strictEqual(await access.adoptConnectionCredential({ workspace: connectionBackedWorkspace(), ownerAccountId: 'acct', fingerprint: 'f' }), null);
  });

  test('returns null when the connection is missing', async () => {
    const access = accessWith({ byId: {} });
    assert.strictEqual(await access.adoptConnectionCredential({ workspace: connectionBackedWorkspace(), ownerAccountId: 'acct', fingerprint: 'f' }), null);
  });
});

describe('LIN-3124 PR3 checkpoint C3 — source-text pins', () => {
  test('handleUnauthorizedError connection arm PRECEDES the legacy durable read', () => {
    const start = SERVER_SRC.indexOf('async function handleUnauthorizedError(');
    const body = SERVER_SRC.slice(start, SERVER_SRC.indexOf('\n}\n', start));
    const armIdx = body.indexOf('if (connectionId) {');
    const legacyReadIdx = body.indexOf('const durableRecord = await ownerCredentialStore.get(session.accountId');
    assert.notEqual(armIdx, -1, 'expected the connection arm in handleUnauthorizedError');
    assert.notEqual(legacyReadIdx, -1, 'expected the legacy durable read');
    assert.ok(armIdx < legacyReadIdx, 'the connection arm must precede the legacy-key durable read (the :1717-class hazard)');
  });

  // PR3 review blocker 4: the source-regex pin that stood here is replaced by the
  // behavioural test in lin-3124-pr3-review-fixes.test.js (a refresher throwing
  // invalid_grant deletes the Connection and its record and takes the removal /
  // re-link path).

  // LIN-3861: the four source regexes that stood here (the injected connection read
  // `activeConnectionBackedBinding(workspace)?.connectionId`, the `adoptConnectionCredential({` call, and
  // `setBindingCredential` / `setWorkspaceCredential` hydrating the binding and the workspace) pinned WHERE
  // that code sits in routes/workspace-api.js. They are replaced by behaviour: the describe 'POST
  // /workspace/:urlKey/api/comments/:issueId — connection-backed adopt entrant (LIN-3861 ...)' in
  // comment-write-route.test.js drives the entrant over HTTP (positive control: the first write is
  // refused 401 first). Each construct was shown failing it in a scratch copy (PR evidence): the adopt call
  // replaced by null, the setBindingCredential line deleted, the setWorkspaceCredential line deleted, and
  // `activeConnectionBackedBinding(workspace)?.connectionId` replaced by null.

  test('the seam exposes adoptConnectionCredential', () => {
    assert.match(CREDENTIAL_SRC, /async function adoptConnectionCredential\(/);
  });

  // LIN-3861: the workspace-API half of the old `no connection seam` pin, judged over the whole unit
  // (routes/workspace-api.js and routes/workspace-api-*.js) instead of one file name,
  // so the route groups can move. A pure check over a `{rel: src}` map: the live
  // test reads the unit through workspaceApiUnitFiles, the witnesses plant violations in a
  // synthetic map (never in live text).
  const CONNECTION_SEAM_IMPORT = /from '\.\.\/lib\/connection-(?:credential|store|lifecycle|access)\.js'/;
  const CONNECTION_BINDING_IMPORT = /from '\.\.\/lib\/connection-binding\.js'/;
  function workspaceApiConnectionImportProblems(unit) {
    const problems = [];
    for (const [rel, src] of Object.entries(unit)) {
      if (CONNECTION_SEAM_IMPORT.test(src)) problems.push(`${rel} imports a connection seam`);
    }
    if (!Object.values(unit).some(src => CONNECTION_BINDING_IMPORT.test(src))) {
      problems.push('no workspace-API unit file imports ../lib/connection-binding.js');
    }
    return problems;
  }

  test('LIN-3861 W rule: no workspace-API unit file imports a connection seam, and one imports connection-binding', () => {
    const root = join(__dirname, '../..');
    const unit = Object.fromEntries(workspaceApiUnitFiles(root).map(rel => [rel, readFileSync(join(root, rel), 'utf8')]));
    assert.ok(Object.keys(unit).length >= 4, 'the unit is listed');
    assert.deepEqual(workspaceApiConnectionImportProblems(unit), []);
  });

  describe('LIN-3861 W rule witnesses (synthetic unit files)', () => {
    const binding = "import { activeConnectionBackedBinding } from '../lib/connection-binding.js';\n";
    test('a clean unit passes, with the binding import in any one file', () => {
      assert.deepEqual(workspaceApiConnectionImportProblems({ 'routes/workspace-api.js': 'export {};\n', 'routes/workspace-api-x.js': binding }), []);
      assert.deepEqual(workspaceApiConnectionImportProblems({ 'routes/workspace-api.js': binding }), []);
    });
    for (const seam of ['credential', 'store', 'lifecycle', 'access']) {
      test(`a connection-${seam} import planted in routes/workspace-api-x.js fails`, () => {
        const problems = workspaceApiConnectionImportProblems({
          'routes/workspace-api.js': binding,
          'routes/workspace-api-x.js': `import { y } from '../lib/connection-${seam}.js';\n`,
        });
        assert.deepEqual(problems, ['routes/workspace-api-x.js imports a connection seam']);
      });
    }
    test('the connection-binding import removed from every unit file fails', () => {
      assert.deepEqual(workspaceApiConnectionImportProblems({ 'routes/workspace-api.js': 'export {};\n', 'routes/workspace-api-x.js': 'export {};\n' }),
        ['no workspace-API unit file imports ../lib/connection-binding.js']);
    });
  });

  test('N1: the Linear reuse-grace constant is defined once (shared via token-refresh.js)', () => {
    const files = ['lib/token-refresh.js', 'lib/workspace-token-refresh.js', 'lib/connection-credential.js'];
    let defs = 0;
    for (const rel of files) defs += (readFileSync(join(__dirname, '../..', rel), 'utf8').match(/LINEAR_REFRESH_TOKEN_REUSE_GRACE_MS\s*=/g) || []).length;
    assert.equal(defs, 1, 'exactly one definition');
    assert.match(readFileSync(join(__dirname, '../../lib/token-refresh.js'), 'utf8'), /export const LINEAR_REFRESH_TOKEN_REUSE_GRACE_MS = 30 \* 60 \* 1000/);
    assert.match(readFileSync(join(__dirname, '../../lib/workspace-token-refresh.js'), 'utf8'), /LINEAR_REFRESH_TOKEN_REUSE_GRACE_MS \} from '\.\/token-refresh\.js'/);
    assert.match(CREDENTIAL_SRC, /LINEAR_REFRESH_TOKEN_REUSE_GRACE_MS \} from '\.\/token-refresh\.js'/);
  });
});