/**
 * LIN-3826: a secondary source that didn't load (a legacy binding whose token expired, which nothing renews while it
 * is not active, LIN-3790) gets advice that names a control Settings › Sources really has, and that advice works.
 *
 * The old notice said "reconnect <source> in Settings", and Settings has no reconnect: a source row offers Make
 * active, Test connection and Remove, and Add refuses a second source of a kind (LIN-3334). The witnesses:
 *   1. the copy, per provider, on Home and Backlog: no "reconnect"; remove-and-add for GitHub, GitHub Projects and
 *      Jira, make-active for Linear;
 *   2. the words name real controls: the Settings › Sources page the notice links to renders the control the notice
 *      names, for that very (provider, scope);
 *   3. the remedy works: Remove (the route's `unlinkProvider`) then Add leaves a connection-backed binding with the
 *      workspace's urlKey unchanged, for github, github-projects and Jira OAuth (through the staged path); with
 *      CONNECTION_BACKED_WRITES off it stays legacy, which the copy cannot see (named in the test);
 *   4. no second renewal path: a legacy secondary is still never renewable, and the converted one is renewed by the
 *      one seam (`refreshConnectionForWorkspace`).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-3826-legacy-secondary-remedy.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MangoClient } from '@jkershaw/mangodb';
import '../../lib/providers/index.js';
import { renderPage, sourceNoticeRemedy } from '../../lib/render.js';
import { renderSettingsPage } from '../../lib/render-settings.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { convertToConnectionBacked, bindingShapeAt } from '../../lib/connection-credential.js';
import { createSecondaryBindingRemint } from '../../lib/connection-secondary-remint.js';
import { linkProvider, unlinkProvider, sameKindSourceBound } from '../../lib/workspace.js';

const SCOPES = { github: 'o/r', 'github-projects': 'o/5', jira: 'https://a.atlassian.net', linear: 'org-2' };
const NAMES = { github: 'GitHub Issues', 'github-projects': 'GitHub Projects', jira: 'Jira', linear: 'Linear' };
const EXPECTED = { github: 'remove-and-add', 'github-projects': 'remove-and-add', jira: 'remove-and-add', linear: 'make-active' };

const notice = (html) => {
  const at = html.indexOf('data-testid="dashboard-source-notice"');
  return at < 0 ? '' : html.slice(html.lastIndexOf('<p', at), html.indexOf('</p>', at) + 4);
};
const page = (provider, pageMode) => renderPage([], [], [], 'Test', {
  isLanding: false, urlKey: 'acme', pageMode,
  workspaces: [{ id: 'w1', name: 'Acme', urlKey: 'acme' }],
  degradedSources: [{ provider, scope: SCOPES[provider] }],
});

describe('LIN-3826 witness 1: the notice names an action that exists, per provider', () => {
  for (const provider of Object.keys(EXPECTED)) {
    for (const pageMode of ['home', 'backlog']) {
      test(`${provider} on ${pageMode}: no "reconnect"; ${EXPECTED[provider]}`, () => {
        const line = notice(page(provider, pageMode));
        assert.ok(line, 'the notice renders');
        assert.doesNotMatch(line, /reconnect/i, 'Settings has no reconnect for a source');
        assert.match(line, /didn't load, so its tasks are missing; the rest is up to date\. Reload, or /, 'what happened, what still works');
        assert.match(line, /href="\/workspace\/acme\/settings\/sources"/, 'links to the page holding the controls');
        assert.match(line, new RegExp(`data-remedy="${EXPECTED[provider]}"`));
        if (EXPECTED[provider] === 'remove-and-add') {
          assert.match(line, new RegExp(`>remove ${NAMES[provider]}</a> in Settings and add it again\\.`));
        } else {
          assert.match(line, new RegExp(`>make ${NAMES[provider]} the active source</a> in Settings, which renews it while it is active\\.`));
          assert.doesNotMatch(line, /add it again/, 'a Linear add makes a separate workspace, so it is never advised');
        }
      });
    }
  }

  test('a provider Settings cannot add is never told to add it again', () => {
    assert.equal(sourceNoticeRemedy('local', 'Local', '/x').kind, 'make-active');
    assert.equal(sourceNoticeRemedy('no-such-provider', 'X', '/x').kind, 'make-active');
  });

  test('a provider whose add is blocked is never told to add it again (the add row is not listed, as addSourceRow)', async () => {
    const { getProvider } = await import('../../lib/providers/registry.js');
    const github = getProvider('github');
    const real = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(github), 'addProvider')
      || Object.getOwnPropertyDescriptor(github, 'addProvider');
    const declared = github.addProvider;
    Object.defineProperty(github, 'addProvider', { configurable: true, get: () => ({ ...declared, blockedBy: 'test' }) });
    try {
      assert.equal(sourceNoticeRemedy('github', 'GitHub Issues', '/x').kind, 'make-active');
      const html = renderSettingsPage('Acme', { urlKey: 'acme', area: 'sources', providerBindings: [] });
      assert.doesNotMatch(html, /data-testid="settings-provider-add-github"/, 'Settings lists no add row for it either');
    } finally {
      delete github.addProvider;
      if (real && Object.prototype.hasOwnProperty.call(github, 'addProvider')) Object.defineProperty(github, 'addProvider', real);
    }
    assert.equal(sourceNoticeRemedy('github', 'GitHub Issues', '/x').kind, 'remove-and-add', 'restored');
  });
});

describe('LIN-3826 witness 2: the control the notice names is on the Settings page it links to', () => {
  for (const provider of Object.keys(EXPECTED)) {
    test(`${provider} as a non-active source: Settings › Sources renders the ${EXPECTED[provider]} controls for it`, () => {
      const scope = SCOPES[provider];
      const active = provider === 'linear'
        ? { provider: 'github', scope: 'o/r', displayName: 'GitHub Issues', token: 'ghs_x', active: true }
        : { provider: 'linear', scope: 'org-1', displayName: 'Linear', token: 'lin_api_x', active: true };
      const secondary = { provider, scope, displayName: NAMES[provider], token: 'tok_secondary', active: false };
      const html = renderSettingsPage('Acme', { urlKey: 'acme', area: 'sources', providerBindings: [active, secondary] });
      const rowAt = html.indexOf(`data-provider="${provider}" data-scope="${scope}"`);
      assert.ok(rowAt > 0, 'the secondary has its own row');
      const row = html.slice(html.lastIndexOf('<details', rowAt), html.indexOf('</details>', html.indexOf('</details>', rowAt) + 1));
      const kind = sourceNoticeRemedy(provider, NAMES[provider], '/x').kind;
      assert.equal(kind, EXPECTED[provider]);
      if (kind === 'make-active') {
        assert.match(row, /action="\/workspace\/acme\/settings\/providers\/switch"/);
        assert.match(row, /data-testid="settings-provider-activate"/);
        assert.match(row, new RegExp(`name="provider" value="${provider}"`));
      } else if (kind === 'remove-and-add') {
        assert.match(row, /action="\/workspace\/acme\/settings\/providers\/remove"/);
        assert.match(row, /data-testid="settings-provider-remove"/);
        assert.match(row, new RegExp(`name="provider" value="${provider}"`));
        assert.match(html, new RegExp(`data-testid="settings-provider-add-${provider}"`), 'and it can be added again here');
      } else {
        assert.fail(`the notice names "${kind}", a control Settings › Sources does not have`);
      }
    });
  }
});

describe('LIN-3826 witness 3: Remove then Add yields a connection-backed binding, urlKey unchanged', () => {
  let dbDir;
  let client;
  let n = 0;
  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'lin3826-'));
    client = new MangoClient(dbDir);
    await client.connect();
  });
  after(async () => {
    if (client?.close) await client.close();
    if (dbDir) rmSync(dbDir, { recursive: true, force: true });
  });
  const stores = () => {
    const db = client.db(`lin3826_${n++}`);
    return {
      connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
      ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    };
  };

  /** A Linear-primary workspace carrying a legacy (no connectionId) secondary of `provider`. */
  const legacyWorkspace = (provider, credentials) => ({
    id: 'ws-1', urlKey: 'acme', provider: 'linear', accessToken: 'lin-mirror',
    bindings: [
      { provider: 'linear', scope: 'org-1', credentials: { token: 'lin-mirror' } },
      { provider, scope: SCOPES[provider], credentials },
    ],
  });

  /** What the Settings remove route does to the session and the store (server.js providers/remove). */
  async function removeSource(s, workspace, provider) {
    const before = workspace.bindings;
    unlinkProvider(workspace, provider, SCOPES[provider]);
    assert.notEqual(workspace.bindings, before, 'removed');
    await s.ownerCredentialStore.delete('acct-1', workspace.urlKey, provider);
  }

  const REMINT = [
    ['github', { installationId: '9', token: 'ghs_old', tokenExpiresAt: 1 }, { installationId: '9', token: 'ghs_new', tokenExpiresAt: Date.now() + 3600_000 }],
    ['github-projects', { installationId: '77', token: 'g_old', tokenExpiresAt: 1 }, { installationId: '77', token: 'g_new', tokenExpiresAt: Date.now() + 3600_000 }],
  ];
  for (const [provider, oldCreds, newCreds] of REMINT) {
    test(`${provider}: before remove, Add is refused and a re-link stays legacy; after, the add converts`, async () => {
      const s = stores();
      const workspace = legacyWorkspace(provider, oldCreds);
      const session = { accountId: 'acct-1', workspaces: [workspace] };
      assert.equal(bindingShapeAt(workspace, provider, SCOPES[provider]), 'legacy');
      assert.ok(sameKindSourceBound(workspace, provider), 'Add is refused while the legacy source is there (409)');
      // A re-link over the legacy binding (the only "reconnect" there is, the provider's own auth flow) stays legacy (D2a).
      const relinked = structuredClone(workspace);
      linkProvider(relinked, provider, SCOPES[provider], newCreds);
      const kept = await convertToConnectionBacked({
        ...s, session: { accountId: 'acct-1', workspaces: [relinked] }, accountId: 'acct-1', workspaceId: 'ws-1', provider,
        scope: SCOPES[provider], credentials: newCreds, prior: 'legacy', writesEnabled: true,
      });
      assert.equal(kept.connectionBacked, false, 'a re-link of a legacy binding stays legacy');

      await removeSource(s, workspace, provider);
      assert.equal(sameKindSourceBound(workspace, provider), null, 'Add is offered again');
      const prior = bindingShapeAt(workspace, provider, SCOPES[provider]);
      assert.equal(prior, 'none');

      linkProvider(workspace, provider, SCOPES[provider], newCreds);
      const out = await convertToConnectionBacked({
        ...s, session, accountId: 'acct-1', workspaceId: 'ws-1', provider, scope: SCOPES[provider],
        credentials: newCreds, prior, writesEnabled: true,
      });
      assert.equal(out.connectionBacked, true);
      assert.equal(workspace.urlKey, 'acme', 'urlKey unchanged');
      assert.equal(workspace.provider, 'linear', 'the primary is untouched');
      assert.deepEqual(workspace.bindings[0], { provider: 'linear', scope: 'org-1', credentials: { token: 'lin-mirror' } });
      assert.equal(workspace.bindings[1].connectionId, `acct-1::${provider}::${newCreds.installationId}`);
      const row = await s.connectionStore.readConnectionById(out.connectionId);
      assert.deepEqual(row.referents, [{ urlKey: 'acme', provider, scope: SCOPES[provider] }]);
    });
  }

  test('jira OAuth: Remove then the staged OAuth add converts, and the staged record is finalized', async () => {
    const s = stores();
    const scope = SCOPES.jira;
    const workspace = legacyWorkspace('jira', { token: 'j_old', authType: 'oauth', cloudId: 'c', tokenExpiresAt: 1 });
    const session = { accountId: 'acct-1', workspaces: [workspace] };
    // The legacy OAuth site reads its rotating refresh token from the (account, urlKey) record.
    await s.ownerCredentialStore.put('acct-1', 'acme', { provider: 'jira', scope, token: 'j_old', refreshToken: 'R_old', tokenExpiresAt: 1 });
    assert.ok(sameKindSourceBound(workspace, 'jira'), 'Add is refused while the legacy source is there (409)');

    await removeSource(s, workspace, 'jira');
    assert.equal(await s.ownerCredentialStore.get('acct-1', 'acme', 'jira'), null, 'the remove route deleted the old record');
    assert.equal(sameKindSourceBound(workspace, 'jira'), null);
    const prior = bindingShapeAt(workspace, 'jira', scope);
    assert.equal(prior, 'none');

    // The OAuth add-source pick: stage the grant, phase A, then phase B with `staged` (routes/jira-auth.js).
    await s.ownerCredentialStore.put('acct-1', 'acme', { provider: 'jira', scope, token: 'j_new', refreshToken: 'R_new', tokenExpiresAt: Date.now() + 3600_000 });
    const creds = { token: 'j_new', authType: 'oauth', cloudId: 'c', tokenExpiresAt: Date.now() + 3600_000 };
    linkProvider(workspace, 'jira', scope, creds);
    const out = await convertToConnectionBacked({
      ...s, session, accountId: 'acct-1', workspaceId: 'ws-1', provider: 'jira', scope,
      credentials: creds, prior, staged: { accountId: 'acct-1', urlKey: 'acme' }, writesEnabled: true,
    });
    assert.equal(out.connectionBacked, true, 'no co-resident legacy OAuth reader once the old site is removed');
    assert.equal(out.connectionId, `acct-1::jira::${scope}`);
    assert.equal(workspace.urlKey, 'acme');
    assert.equal(workspace.provider, 'linear');
    assert.equal(await out.finalize(), true, 'the staged record is promoted');
    assert.equal((await s.ownerCredentialStore.getByConnection(out.connectionId)).refreshToken, 'R_new');
    assert.equal(await s.ownerCredentialStore.get('acct-1', 'acme', 'jira'), null);
  });

  test('flag off: Remove then Add re-creates a LEGACY binding, so the advice only resets the clock (the copy cannot see the flag)', async () => {
    const s = stores();
    const [provider, oldCreds, newCreds] = REMINT[0];
    const workspace = legacyWorkspace(provider, oldCreds);
    const session = { accountId: 'acct-1', workspaces: [workspace] };
    await removeSource(s, workspace, provider);
    const prior = bindingShapeAt(workspace, provider, SCOPES[provider]);
    linkProvider(workspace, provider, SCOPES[provider], newCreds);
    const out = await convertToConnectionBacked({
      ...s, session, accountId: 'acct-1', workspaceId: 'ws-1', provider, scope: SCOPES[provider],
      credentials: newCreds, prior, writesEnabled: false,
    });
    assert.equal(out.connectionBacked, false);
    assert.equal(bindingShapeAt(workspace, provider, SCOPES[provider]), 'legacy');
  });

  test('witness 4: no second renewal path: the legacy secondary is never renewable; the converted one goes through refreshConnectionForWorkspace', async () => {
    const calls = [];
    const seam = createSecondaryBindingRemint({
      refreshConnectionForWorkspace: async (conn) => { calls.push(conn._id); return { token: 'fresh', expiresAt: Date.now() + 3600_000 }; },
      applyRefreshed: () => true,
      logger: { error() {} },
    });
    const s = stores();
    const [provider, oldCreds, newCreds] = REMINT[0];
    const workspace = legacyWorkspace(provider, oldCreds);
    const session = { accountId: 'acct-1', workspaces: [workspace] };
    assert.equal(seam.isSecondaryBinding(workspace, workspace.bindings[1]), true, 'legacy is a secondary');
    assert.equal(seam.isSecondaryRenewable(workspace, workspace.bindings[1]), false, 'legacy is never renewed');
    assert.equal(await seam.remint(workspace, workspace.bindings[1], 'acct-1'), false);
    assert.deepEqual(calls, [], 'nothing renews a legacy secondary');

    await removeSource(s, workspace, provider);
    const prior = bindingShapeAt(workspace, provider, SCOPES[provider]);
    linkProvider(workspace, provider, SCOPES[provider], newCreds);
    await convertToConnectionBacked({ ...s, session, accountId: 'acct-1', workspaceId: 'ws-1', provider, scope: SCOPES[provider], credentials: newCreds, prior, writesEnabled: true });
    const converted = workspace.bindings[1];
    assert.equal(seam.isSecondaryRenewable(workspace, converted), true, 'the re-added source renews itself');
    assert.equal(await seam.remint(workspace, converted, 'acct-1'), true);
    assert.deepEqual(calls, [converted.connectionId], 'through the one seam');
  });
});
