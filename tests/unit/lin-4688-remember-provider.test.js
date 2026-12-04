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
