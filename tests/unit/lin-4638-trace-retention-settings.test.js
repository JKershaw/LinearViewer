// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4638: the trace-retention setting on Settings › Health is owner-only, asks
 * why, writes one preference key and lands in the change log; its Undo is
 * owner-only too, since undoing to a shorter time deletes traces. A member sees
 * the value and that only the owner can change it.
 *
 * The preferences store is real MangoDB (tests/fixtures/mango-tmpdir.js), so the
 * one-key `$set` is exercised for real (LIN-4643 lesson).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4638-trace-retention-settings.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSettingsRouter as createSettingsRouter__unplumbed } from '../../routes/settings.js';
import { WorkspaceChangeLogStore, mergeChangeLog, summarizeWorkspaceEntry } from '../../lib/workspace-change-log.js';
import { WorkspacePreferencesStore, getWorkspaceFeatures, setWorkspaceFeature, resolveWorkspaceModel } from '../../lib/workspace-preferences.js';
import { projectLegacy } from '../../lib/model-routing.js';
import { getProvider, getProviderForWorkspace } from '../../lib/providers/registry.js';
import '../../lib/providers/index.js';
import { memoryCollection, routingFixture } from './helpers/routing-fakes.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
import { renderSettingsPage, traceRetentionGroup } from '../../lib/render-settings.js';
import { changeLogBody } from '../../lib/render-settings-workspace.js';

const createSettingsRouter = withDefaults(createSettingsRouter__unplumbed, 0, { requestUsageLoader: NO_REQUEST_RECORDS });

const OWNER = 'acct-owner';
const MEMBER = 'acct-member';
const ownerCheck = async ({ workspaceId, accountId }) => {
  assert.equal(workspaceId, 'ws-alpha');
  return { status: accountId === OWNER ? 'owner' : 'not-owner' };
};

const harness = createMangoTmpdir('lin-4638-settings-');
let server, base, prefs, logStore, state;

before(async () => {
  await harness.connect();
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  const workspaceFromUrl = (req, _res, next) => {
    req.workspace = { urlKey: 'alpha', id: 'ws-alpha', name: 'Alpha', provider: 'local', bindings: [] };
    req.session = { accountId: state.accountId, workspaces: [] };
    next();
  };
  app.use((req, res, next) => {
    const fx = state.fx;
    createSettingsRouter({
      workspaceFromUrl,
      getOpenRouterSource: () => null,
      getDeployInfo: () => ({}),
      userPreferencesStore: { getOpenRouterConsent: async () => null },
      workspacePreferencesStore: prefs,
      llmCallLogStore: { listInHorizon: async () => [] },
      dispatchStore: null,
      promptTraceStore: { summarizeProviderContext: async () => ({}) },
      accountStore: { listEmailIdentities: async () => [] },
      requestFeatureFlags: async () => ({}),
      resolveWorkspaceModel,
      getWorkspaceFeatures,
      setWorkspaceFeature,
      projectLegacy,
      getModelCatalog: async () => [],
      shouldMockAi: () => true,
      suggestedModels: () => [],
      getProvider,
      getProviderForWorkspace,
      getBindingsForWorkspace: () => [],
      getBindingCredentials: () => ({}),
      isActiveBinding: () => false,
      dispatchPresetsStore: null,
      proxyTokenStore: { listTokens: async () => [] },
      dispatchTokenStore: { listTokens: async () => [] },
      proxyEventStore: null,
      workspaceHaltStore: null,
      workspaceChangeLogStore: logStore,
      modelRoutingStore: fx.routingStore,
      workspaceOwnerCheck: state.ownerCheck
    })(req, res, next);
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await harness.close();
});

beforeEach(() => {
  prefs = new WorkspacePreferencesStore({ collection: harness.freshDb().collection('workspace-preferences') });
  logStore = new WorkspaceChangeLogStore({ collection: memoryCollection() });
  state = { accountId: OWNER, ownerCheck, fx: routingFixture() };
});

const post = (path, body) => fetch(`${base}/workspace/alpha/settings/${path}`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body).toString()
});
const stored = async () => (await prefs.getWorkspacePreferences('alpha')).traceRetentionDays;

describe('saving: owner-only, asks why, one key, logged', () => {
  test('the owner sets 30 days: the key is stored, other preferences kept, one log row with the reason', async () => {
    await prefs.saveWorkspacePreferences('alpha', { modelId: 'm', features: { periodicals: true } });
    const res = await post('health/trace-retention', { days: '30', reason: 'Work Jira: keep a month' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/health?changed=1');
    const p = await prefs.getWorkspacePreferences('alpha');
    assert.equal(p.traceRetentionDays, 30);
    assert.equal(p.modelId, 'm');
    assert.deepEqual(p.features, { periodicals: true });
    const log = await logStore.getLog('alpha');
    assert.equal(log.length, 1);
    assert.deepEqual([log[0].setting, log[0].from, log[0].to, log[0].reason], ['traceRetention', null, 30, 'Work Jira: keep a month']);
    assert.equal(log[0].actor.id, OWNER);
  });

  test('a member is refused 403 before anything is read or written: no key, no log row', async () => {
    state.accountId = MEMBER;
    const res = await post('health/trace-retention', { days: '7', reason: 'shorter please' });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, 'TRACE_RETENTION_OWNER_ONLY');
    assert.equal(await stored(), undefined);
    assert.equal((await logStore.getLog('alpha')).length, 0);
  });

  test('an absent owner seam fails closed (503), nothing written', async () => {
    state.ownerCheck = null;
    const res = await post('health/trace-retention', { days: '7', reason: 'x' });
    assert.equal(res.status, 503);
    assert.equal(await stored(), undefined);
  });

  test('a value not on the list is refused with nothing written', async () => {
    for (const days of ['0', '31', '-7', 'abc', '']) {
      const res = await post('health/trace-retention', { days, reason: 'x' });
      assert.equal(res.headers.get('location'), '/workspace/alpha/settings/health?error=retention_invalid', days);
    }
    assert.equal(await stored(), undefined);
    assert.equal((await logStore.getLog('alpha')).length, 0);
  });

  test('no reason is refused with nothing written', async () => {
    const res = await post('health/trace-retention', { days: '30' });
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/health?error=reason');
    assert.equal(await stored(), undefined);
  });

  test('"forever" stores null and logs from the old value; saving the same value again logs nothing', async () => {
    await post('health/trace-retention', { days: '90', reason: 'a' });
    await post('health/trace-retention', { days: 'forever', reason: 'b' });
    assert.equal(await stored(), null);
    await post('health/trace-retention', { days: 'forever', reason: 'c' });
    const log = await logStore.getLog('alpha');
    assert.deepEqual(log.map(r => [r.from, r.to]), [[90, null], [null, 90]]);
  });
});

describe('undo: owner-only, puts the old value back', () => {
  test('a member is refused and nothing changes; the owner can undo', async () => {
    await post('health/trace-retention', { days: '365', reason: 'a year' });
    await post('health/trace-retention', { days: '7', reason: 'a week' });
    const [latest] = await logStore.getLog('alpha');
    assert.equal(latest.to, 7);

    state.accountId = MEMBER;
    const refused = await post(`change-log/workspace/${latest._id}/undo`, { reason: 'too short' });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).code, 'TRACE_RETENTION_OWNER_ONLY');
    assert.equal(await stored(), 7);
    assert.equal((await logStore.getLog('alpha')).length, 2);

    state.accountId = OWNER;
    const ok = await post(`change-log/workspace/${latest._id}/undo`, { reason: 'too short' });
    assert.equal(ok.headers.get('location'), '/workspace/alpha/settings/change-log?undone=1');
    assert.equal(await stored(), 365);
    const log = await logStore.getLog('alpha');
    assert.equal(log[0].kind, 'undo');
    assert.deepEqual([log[0].from, log[0].to], [7, 365]);
  });
});

describe('what the page offers', () => {
  test('the owner sees the value and one ask per other choice; a shorter one warns it deletes and cannot be undone', () => {
    const html = traceRetentionGroup({ urlKey: 'alpha', days: 90, isOwner: true });
    assert.match(html, /data-testid="settings-trace-retention"/);
    assert.match(html, /Keep prompt traces/);
    assert.match(html, />90 days</);
    for (const d of ['7', '30', '365', 'forever']) assert.match(html, new RegExp(`data-testid="settings-trace-retention-${d}"`));
    assert.doesNotMatch(html, /data-testid="settings-trace-retention-90"/);
    assert.match(html, /older than 30 days are deleted within the hour[^<]*cannot be brought back/);
    assert.match(html, /action="\/workspace\/alpha\/settings\/health\/trace-retention"/);
    assert.match(html, /name="reason"/);
  });

  test('a member sees the value and that only the owner can read or change traces, with no form', () => {
    const html = traceRetentionGroup({ urlKey: 'alpha', days: null, isOwner: false });
    assert.match(html, />Forever</);
    assert.match(html, /data-testid="settings-trace-retention-owner-only"/);
    assert.match(html, /only the workspace owner/);
    assert.doesNotMatch(html, /<form/);
  });

  test('the Health page carries the group, and an unset retention reads Forever', () => {
    const html = renderSettingsPage('Alpha', { urlKey: 'alpha', area: 'health', isOwner: false, health: {} });
    assert.match(html, /data-testid="settings-section-trace-retention"/);
    assert.match(html, /Forever/);
  });

  test('the change log words the row and hides a member\'s Undo', () => {
    const entry = { _id: 'e1', urlKey: 'alpha', at: new Date(), actor: { via: 'page', id: OWNER, name: 'a member' }, setting: 'traceRetention', kind: 'change', reason: 'r', from: null, to: 30 };
    assert.equal(summarizeWorkspaceEntry(entry), 'Prompt traces kept: 30 days (was forever)');
    const rows = mergeChangeLog([entry], []);
    assert.equal(rows[0].undoable, true);
    assert.match(changeLogBody({ urlKey: 'alpha', rows, isOwner: false }), /Only the owner can undo this/);
    assert.match(changeLogBody({ urlKey: 'alpha', rows, isOwner: true }), /data-testid="settings-undo-e1"/);
  });
});
