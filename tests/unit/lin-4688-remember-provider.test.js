/**
 * LIN-4688 (piece A of LIN-4675): after the owner signs out, a Copy token reaches a Jira workspace exactly as it reaches
 * a Linear one, through the durable Connection. With no owner session row, the connection-first arm
 * (`resolveConnectionBackedAccess`, lib/connection-credential.js) used to look only for Linear Connections, so a Jira
 * workspace fell through to the session scan and failed `owner_signed_out`. The arm now asks the urlKey registry which
 * provider the workspace was bound with (`rememberedProvider`, read from the registry row by `_id` = urlKey).
 *
 * Run: node scripts/run-unit-tests.mjs tests/unit/lin-4688-remember-provider.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import '../../lib/providers/index.js';
import { fingerprintCredential } from '../../lib/credential-diagnostics.js';
import { classifyWorkspaceFailure } from '../../lib/workspace-token-resolver.js';
import { createConnectionAccess } from '../../lib/connection-credential.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { TokenRefreshError } from '../../lib/token-refresh.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUFFER = 5 * 60 * 1000;
const OWNER = 'acct-owner';
const URL_KEY = 'acme-jira';
const SITE = 'https://acme.atlassian.net';
const JIRA_CONNECTION_ID = `${OWNER}::jira::${SITE}`;
// One fixed expiry, so the signed-in and signed-out reads compare the same Connection field for field.
const EXPIRES_AT = Date.now() + 3_600_000;

function jiraConnection(overrides = {}) {
  return {
    _id: JIRA_CONNECTION_ID,
    accountId: OWNER,
    provider: 'jira',
    unitId: SITE,
    credentials: { token: 'jira-access', authType: 'oauth', cloudId: 'cloud-1', tokenExpiresAt: EXPIRES_AT },
    referents: [{ urlKey: URL_KEY, provider: 'jira' }],
    ...overrides,
  };
}

/** The owner's session-row workspace while signed in: Jira-active, its binding on the Connection. */
function signedInJiraWorkspace() {
  return {
    id: 'ws-jira',
    urlKey: URL_KEY,
    provider: 'jira',
    activeBinding: { provider: 'jira', scope: SITE },
    bindings: [{ provider: 'jira', scope: SITE, connectionId: JIRA_CONNECTION_ID }],
  };
}

/**
 * The arm over fakes. `ownerRow` null is the signed-out owner (no session row anywhere). The Connection store answers
 * only for the provider it is asked about, as the real `readConnectionsByReferent(urlKey, provider)` filters.
 */
function accessWith({ ownerRow = null, connections = [jiraConnection()], deps = {} } = {}) {
  const calls = { reads: [], remembered: [] };
  const access = createConnectionAccess({
    connectionStore: {
      readConnectionsByReferent: async (urlKey, provider) => {
        calls.reads.push({ urlKey, provider });
        return connections.filter((c) => c.provider === provider && c.referents.some((r) => r.urlKey === urlKey));
      },
    },
    ownerCredentialStore: { getByConnection: async () => null },
    refreshConnection: async () => null,
    resolveCanonicalAccountId: async (id) => id,
    selectOwnerSessionRow: () => ownerRow,
    normalizeProvider: (ws) => ws?.provider || 'linear',
    fingerprintCredential,
    gate: { shouldAttempt: () => true },
    lifecycleEventStore: { recordEvent: async () => {} },
    bufferMs: BUFFER,
    ...deps,
  });
  return { access, calls };
}

/** What server.js `resolveWorkspaceAccess` answers when the arm serves nothing and the session scan finds no row. */
function signedOutOutcome(arm) {
  if (arm?.result?.token) return `served ${arm.result.provider}`;
  return classifyWorkspaceFailure({ sessions: [], urlKey: URL_KEY, ownerAccountId: OWNER, selectedReason: 'not_connected', connectionSummary: arm?.connectionSummary || null });
}

describe('LIN-4688 witness: a signed-out owner\'s Copy token reaches the Jira workspace through its Connection', () => {
  test('registry row jira, live Jira Connection, no owner session row: served with the signed-in call scope', async () => {
    const signedIn = await accessWith({ ownerRow: { session: { workspaces: [signedInJiraWorkspace()] }, workspaceIndex: 0 } })
      .access.resolveConnectionBackedAccess({ urlKey: URL_KEY, ownerAccountId: OWNER, sessions: [] });
    assert.equal(signedIn?.result?.provider, 'jira', 'precondition: the signed-in owner is served from the Jira Connection');

    const { access, calls } = accessWith({ deps: { rememberedProvider: async (urlKey) => { calls.remembered.push(urlKey); return 'jira'; } } });
    const signedOut = await access.resolveConnectionBackedAccess({ urlKey: URL_KEY, ownerAccountId: OWNER, sessions: [] });

    assert.equal(signedOutOutcome(signedOut), 'served jira', `signed-out Jira read: arm read ${JSON.stringify(calls.reads)}`);
    assert.deepEqual(calls.remembered, [URL_KEY], 'the remembered provider is asked for this workspace only');
    assert.deepEqual(calls.reads, [{ urlKey: URL_KEY, provider: 'jira' }]);
    // The same call scope, token, source and fingerprint the signed-in path builds: nothing differs but the session row.
    assert.deepEqual(signedOut.result, signedIn.result);
    assert.deepEqual(signedOut.result.scope, { authType: 'oauth', accessToken: 'jira-access', cloudId: 'cloud-1', site: SITE });
  });
});

describe('LIN-4688 reader: the remembered provider comes from the registry row, never the durable record', () => {
  const harness = createMangoTmpdir('lin-4688-registry-');
  before(() => harness.connect());
  after(() => harness.close());

  // `getWorkspaceByUrlKey` is `findOne({ urlKey })` over a collection holding both the registry row (`_id` = urlKey) and
  // the durable workspace record (`_id` = workspace.id). With the durable record written first it answers that record,
  // whose `provider` is whatever the session workspace carried then (here a stale `linear`).
  test('durable record written first: the registry row (provider jira) is read, by _id = urlKey', async () => {
    const store = new WorkspaceStore({ collection: harness.freshDb().collection('workspaces') });
    const id = '0b1e2c3d-0000-4000-8000-000000000001';
    await store.createWorkspace({ id, urlKey: URL_KEY, name: 'Acme', provider: 'linear', bindings: [] });
    await store.registerWorkspace({ id, urlKey: URL_KEY, provider: 'jira' });

    assert.equal((await store.getWorkspaceByUrlKey(URL_KEY))._id, id, 'characterization: findOne({urlKey}) answers the first-written row');
    const entry = await store.getRegistryEntry(URL_KEY);
    assert.equal(entry?._id, URL_KEY);
    assert.equal(entry?.provider, 'jira');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Edge and isolation tests (beat 3). Each pairs the signed-out read with the signed-in read where the plan asks for "the
// same as the signed-in path", and pins what the old behaviour stopped.
// ---------------------------------------------------------------------------------------------------------------------

const LINEAR_CONNECTION_ID = `${OWNER}::linear::org-1`;
function linearConnection(overrides = {}) {
  return {
    _id: LINEAR_CONNECTION_ID,
    accountId: OWNER,
    provider: 'linear',
    unitId: 'org-1',
    credentials: { token: 'linear-access', tokenExpiresAt: EXPIRES_AT },
    referents: [{ urlKey: URL_KEY, provider: 'linear' }],
    ...overrides,
  };
}

/** A signed-in owner row whose Jira-active workspace binds `connectionId`. */
function jiraOwnerRow(connectionId = JIRA_CONNECTION_ID, scope = SITE) {
  const ws = { ...signedInJiraWorkspace(), activeBinding: { provider: 'jira', scope }, bindings: [{ provider: 'jira', scope, connectionId }] };
  return { session: { workspaces: [ws] }, workspaceIndex: 0 };
}
function linearOwnerRow(connectionId = LINEAR_CONNECTION_ID, scope = 'org-1') {
  const ws = { id: 'ws-linear', urlKey: URL_KEY, provider: 'linear', activeBinding: { provider: 'linear', scope }, bindings: [{ provider: 'linear', scope, connectionId }] };
  return { session: { workspaces: [ws] }, workspaceIndex: 0 };
}

const resolve = (access) => access.resolveConnectionBackedAccess({ urlKey: URL_KEY, ownerAccountId: OWNER, sessions: [] });

describe('LIN-4688 fallback: only linear and jira are honoured; anything else reads Linear, without throwing', () => {
  const cases = [
    ['no registry row (null)', async () => null],
    ['undefined', async () => undefined],
    ['a github row', async () => 'github'],
    ['a github-projects row', async () => 'github-projects'],
    ['a local row', async () => 'local'],
    ['a garbage value', async () => 'JIRA'],
    ['a non-string value', async () => ({ provider: 'jira' })],
    ['a rejecting store', async () => { throw new Error('store down'); }],
    ['a synchronously throwing reader', () => { throw new Error('boom'); }],
  ];
  for (const [name, rememberedProvider] of cases) {
    test(`${name}: reads Linear Connections only, and a Linear Connection still serves`, async () => {
      const { access, calls } = accessWith({ connections: [jiraConnection(), linearConnection()], deps: { rememberedProvider } });
      const out = await resolve(access);
      assert.deepEqual(calls.reads, [{ urlKey: URL_KEY, provider: 'linear' }]);
      assert.equal(out?.result?.provider, 'linear');
      assert.equal(out.result.token, 'linear-access');
    });
  }

  test('no rememberedProvider injected at all: today\'s Linear fallback', async () => {
    const { access, calls } = accessWith({ connections: [jiraConnection(), linearConnection()] });
    const out = await resolve(access);
    assert.deepEqual(calls.reads, [{ urlKey: URL_KEY, provider: 'linear' }]);
    assert.equal(out?.result?.provider, 'linear');
  });

  test('a linear row serves the Linear Connection exactly as before', async () => {
    const before = await resolve(accessWith({ connections: [linearConnection()] }).access);
    const after = await resolve(accessWith({ connections: [linearConnection()], deps: { rememberedProvider: async () => 'linear' } }).access);
    assert.deepEqual(after, before);
  });
});

describe('LIN-4688 parity: a signed-out Jira read fails, refreshes and maps errors as the signed-in read does', () => {
  const jira = { rememberedProvider: async () => 'jira' };

  // A Linear Connection on the same urlKey stays in the store: a signed-out read that fell back to Linear would serve
  // it, where the signed-in Jira read never does.
  test('Jira Connection removed: no read either way, and the signed-out call ends owner_signed_out', async () => {
    const signedIn = await resolve(accessWith({ ownerRow: jiraOwnerRow(), connections: [linearConnection()] }).access);
    const signedOut = await resolve(accessWith({ connections: [linearConnection()], deps: jira }).access);
    assert.equal(signedOut, null);
    assert.deepEqual(signedOut, signedIn);
    assert.equal(signedOutOutcome(signedOut), 'owner_signed_out');
  });

  test('Jira Connection revoked (expired, refresh refused EXPIRED): the same counts-only summary either way, nothing served', async () => {
    const revoked = jiraConnection({ credentials: { ...jiraConnection().credentials, tokenExpiresAt: Date.now() - 1_000 } });
    const refreshConnection = async () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); };
    const signedIn = await resolve(accessWith({ ownerRow: jiraOwnerRow(), connections: [revoked, linearConnection()], deps: { refreshConnection } }).access);
    const signedOut = await resolve(accessWith({ connections: [revoked, linearConnection()], deps: { ...jira, refreshConnection } }).access);
    assert.equal(signedOut?.result, undefined);
    assert.deepEqual(signedOut, signedIn);
    assert.deepEqual(signedOut.connectionSummary, { ownerCount: 1, ownerLive: false, otherLive: false, storeError: false });
    assert.equal(signedOutOutcome(signedOut), 'owner_signed_out');
  });

  test('Jira Connection expired and refreshable: one gated refresh, served refresh-on-resolve, identical to signed in', async () => {
    const expired = jiraConnection({ credentials: { ...jiraConnection().credentials, tokenExpiresAt: Date.now() - 1_000 } });
    const refreshed = { token: 'jira-rotated', expiresAt: EXPIRES_AT };
    const run = async (ownerRow, deps) => {
      const refreshes = [];
      const { access } = accessWith({ ownerRow, connections: [expired], deps: { refreshConnection: async (id, owner) => { refreshes.push({ id, owner }); return refreshed; }, ...deps } });
      return { out: await resolve(access), refreshes };
    };
    const signedIn = await run(jiraOwnerRow(), {});
    const signedOut = await run(null, jira);
    assert.deepEqual(signedOut.refreshes, [{ id: JIRA_CONNECTION_ID, owner: OWNER }]);
    assert.deepEqual(signedOut.refreshes, signedIn.refreshes);
    assert.equal(signedOut.out.result.source, 'refresh-on-resolve');
    assert.deepEqual(signedOut.out, signedIn.out);
  });

  test('a store error reading Connections: the same storeError summary either way', async () => {
    const failing = { readConnectionsByReferent: async () => { throw new Error('down'); } };
    const signedIn = await resolve(accessWith({ ownerRow: jiraOwnerRow(), deps: { connectionStore: failing } }).access);
    const signedOut = await resolve(accessWith({ deps: { ...jira, connectionStore: failing } }).access);
    assert.deepEqual(signedOut, signedIn);
    assert.equal(signedOut.connectionSummary.storeError, true);
  });
});

describe('LIN-4688 ambiguity (decision-fa404b11, decision-8a9f3612): signed out, owner Connections on two units of one urlKey fail closed', () => {
  const stale = (provider) => provider === 'jira'
    ? jiraConnection({ _id: `${OWNER}::jira::https://stale.atlassian.net`, unitId: 'https://stale.atlassian.net', credentials: { token: 'stale-access', authType: 'oauth', cloudId: 'cloud-stale', tokenExpiresAt: EXPIRES_AT + 3_600_000 } })
    : linearConnection({ _id: `${OWNER}::linear::org-stale`, unitId: 'org-stale', credentials: { token: 'stale-access', tokenExpiresAt: EXPIRES_AT + 3_600_000 } });

  for (const provider of ['jira', 'linear']) {
    const bound = provider === 'jira' ? jiraConnection() : linearConnection();
    const ownerRow = provider === 'jira' ? jiraOwnerRow() : linearOwnerRow();

    test(`${provider}: signed out serves neither Connection, refreshes nothing, and the call ends owner_signed_out`, async () => {
      const refreshes = [];
      const { access } = accessWith({ connections: [bound, stale(provider)], deps: { rememberedProvider: async () => provider, refreshConnection: async (id) => { refreshes.push(id); return null; } } });
      const out = await resolve(access);
      assert.equal(out?.result, undefined, 'no token for either tenant');
      assert.deepEqual(out.connectionSummary, { ownerCount: 2, ownerLive: false, otherLive: false, storeError: false, ambiguous: true });
      assert.deepEqual(refreshes, []);
      assert.equal(signedOutOutcome(out), 'owner_signed_out');
    });

    test(`${provider}: signed in, the binding's own Connection is still served (unchanged)`, async () => {
      const out = await resolve(accessWith({ ownerRow, connections: [bound, stale(provider)] }).access);
      assert.equal(out.result.token, bound.credentials.token);
      assert.equal(out.result.source, 'connection');
    });
  }

  // finding-75b9e166 / decision-8a9f3612: ambiguity is across tenants (distinct unitIds), not Connections. After an
  // ordinary account merge the merged account's Connection keeps its referent beside the canonical owner's own, same
  // org/site, both authorizing to the owner. Main served that workspace signed out; it still does.
  const MERGED = 'acct-merged';
  const mergedTwin = (provider) => provider === 'jira'
    ? jiraConnection({ _id: `${MERGED}::jira::${SITE}`, accountId: MERGED, credentials: { token: 'merged-access', authType: 'oauth', cloudId: 'cloud-1', tokenExpiresAt: EXPIRES_AT + 3_600_000 } })
    : linearConnection({ _id: `${MERGED}::linear::org-1`, accountId: MERGED, credentials: { token: 'merged-access', tokenExpiresAt: EXPIRES_AT + 3_600_000 } });
  const canonical = async (id) => (id === MERGED ? OWNER : id);

  for (const provider of ['jira', 'linear']) {
    const own = provider === 'jira' ? jiraConnection() : linearConnection();

    test(`${provider}: two owner Connections on the SAME unit (merged accounts), signed out, are served as on main`, async () => {
      const { access } = accessWith({ connections: [own, mergedTwin(provider)], deps: { rememberedProvider: async () => provider, resolveCanonicalAccountId: canonical } });
      const out = await resolve(access);
      // selectBestConnection: the later expiry wins, exactly as before the guard existed.
      assert.equal(out?.result?.provider, provider);
      assert.equal(out.result.token, 'merged-access');
      assert.equal(out.result.source, 'connection');
      assert.deepEqual(out.connectionSummary, { ownerCount: 2, ownerLive: true, otherLive: false, storeError: false });
      assert.equal(signedOutOutcome(out), `served ${provider}`);
    });

    test(`${provider}: same-unit merged twins plus a stale other-unit Connection still fail closed`, async () => {
      const staleOther = provider === 'jira'
        ? jiraConnection({ _id: `${OWNER}::jira::https://stale.atlassian.net`, unitId: 'https://stale.atlassian.net', credentials: { token: 'stale-access', authType: 'oauth', cloudId: 'cloud-stale', tokenExpiresAt: EXPIRES_AT } })
        : linearConnection({ _id: `${OWNER}::linear::org-stale`, unitId: 'org-stale', credentials: { token: 'stale-access', tokenExpiresAt: EXPIRES_AT } });
      const { access } = accessWith({ connections: [own, mergedTwin(provider), staleOther], deps: { rememberedProvider: async () => provider, resolveCanonicalAccountId: canonical } });
      const out = await resolve(access);
      assert.equal(out?.result, undefined);
      assert.equal(out.connectionSummary.ambiguous, true);
      assert.equal(signedOutOutcome(out), 'owner_signed_out');
    });
  }

  test('one owner Connection beside another account\'s Connection is not ambiguous: the owner\'s is served', async () => {
    const foreign = jiraConnection({ _id: `acct-other::jira::${SITE}`, accountId: 'acct-other', credentials: { ...jiraConnection().credentials, token: 'other-access' } });
    const out = await resolve(accessWith({ connections: [jiraConnection(), foreign], deps: { rememberedProvider: async () => 'jira' } }).access);
    assert.equal(out.result.token, 'jira-access');
    assert.equal(out.connectionSummary.otherLive, true);
  });
});

describe('LIN-4688 isolation: a token reads only its own workspace\'s row', () => {
  test('the arm asks the reader for the request\'s own urlKey, once, and nothing else', async () => {
    const asked = [];
    const { access } = accessWith({ deps: { rememberedProvider: async (urlKey) => { asked.push(urlKey); return urlKey === URL_KEY ? 'jira' : 'linear'; } } });
    await access.resolveConnectionBackedAccess({ urlKey: URL_KEY, ownerAccountId: OWNER, sessions: [] });
    await access.resolveConnectionBackedAccess({ urlKey: 'other-workspace', ownerAccountId: OWNER, sessions: [] });
    assert.deepEqual(asked, [URL_KEY, 'other-workspace']);
  });

  test('signed in, the reader is never consulted: connection-backed target and legacy fallback alike', async () => {
    const asked = [];
    const deps = { rememberedProvider: async (urlKey) => { asked.push(urlKey); return 'linear'; } };
    await resolve(accessWith({ ownerRow: jiraOwnerRow(), deps }).access);
    const legacyRow = { session: { workspaces: [{ id: 'ws', urlKey: URL_KEY, provider: 'jira', bindings: [{ provider: 'jira', scope: SITE, credentials: { token: 't' } }] }] }, workspaceIndex: 0 };
    await resolve(accessWith({ ownerRow: legacyRow, deps }).access);
    assert.deepEqual(asked, []);
  });

  test('server.js wires the reader to the registry row of the urlKey it is given', async () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../server.js'), 'utf8');
    const match = source.match(/const connectionAccess = createConnectionAccess\(\{[\s\S]*?\n\s*rememberedProvider: (async \(urlKey\) => [^\n]*?),\n\}\);/);
    assert.ok(match, 'rememberedProvider is wired in the createConnectionAccess call');
    const asked = [];
    const rows = { [URL_KEY]: { _id: URL_KEY, urlKey: URL_KEY, provider: 'jira' } };
    const workspaceStore = { getRegistryEntry: async (urlKey) => { asked.push(urlKey); return rows[urlKey] ?? null; } };
    const wired = new Function('workspaceStore', `return ${match[1]}`)(workspaceStore);
    assert.equal(await wired(URL_KEY), 'jira');
    assert.equal(await wired('no-such-key'), null);
    assert.deepEqual(asked, [URL_KEY, 'no-such-key']);
  });

  describe('on real MangoDB', () => {
    const harness = createMangoTmpdir('lin-4688-isolation-');
    before(() => harness.connect());
    after(() => harness.close());

    test('workspace X never reads workspace Y\'s registry row', async () => {
      const store = new WorkspaceStore({ collection: harness.freshDb().collection('workspaces') });
      await store.registerWorkspace({ id: 'ws-x', urlKey: 'ws-x-key', provider: 'linear' });
      await store.registerWorkspace({ id: 'ws-y', urlKey: 'ws-y-key', provider: 'jira' });
      assert.equal((await store.getRegistryEntry('ws-x-key')).provider, 'linear');
      assert.equal((await store.getRegistryEntry('ws-y-key')).provider, 'jira');
      assert.equal(await store.getRegistryEntry('ws-z-key'), null);
    });

    test('a urlKey equal to another workspace\'s UUID id never reads that workspace\'s durable record', async () => {
      const store = new WorkspaceStore({ collection: harness.freshDb().collection('workspaces') });
      const uuid = '0b1e2c3d-0000-4000-8000-0000000000aa';
      await store.createWorkspace({ id: uuid, urlKey: 'workspace-y', name: 'Y', provider: 'jira', bindings: [] });
      assert.equal(await store.getRegistryEntry(uuid), null, 'no registry row for this urlKey: no provider, so the Linear fallback');
      await store.registerWorkspace({ id: 'ws-x', urlKey: uuid, provider: 'linear' });
      const entry = await store.getRegistryEntry(uuid);
      assert.equal(entry.id, 'ws-x');
      assert.equal(entry.provider, 'linear');
    });

    test('a non-string or empty urlKey reads nothing', async () => {
      const store = new WorkspaceStore({ collection: harness.freshDb().collection('workspaces') });
      await store.registerWorkspace({ id: 'ws-x', urlKey: 'ws-x-key', provider: 'jira' });
      for (const bad of [undefined, null, '', { $ne: null }, ['ws-x-key']]) assert.equal(await store.getRegistryEntry(bad), null);
    });
  });
});
