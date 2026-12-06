// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3846: everyone-changes on Settings ask why, land in the change log, and can be undone.
 * Also the owner gate on the two halt writers (running/halt and the Undo of a halt entry),
 * in the style of tests/unit/lin-3398-session-runner-gates.test.js:
 *   a member is refused 403 RUNNER_OWNER_ONLY and the halt document is untouched;
 *   the owner is allowed; an absent owner seam fails closed.
 * And: a model-routing-log entry shows in the merged Change log and is undone through the
 * real ModelRoutingStore.
 *
 * Run with: node --test tests/unit/settings-change-log-routes.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSettingsRouter as createSettingsRouter__unplumbed } from '../../routes/settings.js';
import { WorkspaceChangeLogStore } from '../../lib/workspace-change-log.js';
import { WorkspaceHaltStore } from '../../lib/workspace-halt.js';
import { getWorkspaceFeatures, setWorkspaceFeature, resolveWorkspaceModel } from '../../lib/workspace-preferences.js';
import { projectLegacy, currentValue } from '../../lib/model-routing.js';
import { getProvider, getProviderForWorkspace } from '../../lib/providers/registry.js';
import '../../lib/providers/index.js';
import { memoryCollection, routingFixture } from './helpers/routing-fakes.js';
import { stubLineageIdentity } from '../fixtures/lineage-identity.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
// LIN-4201: these tests read snapshot-only lineages, so they pass "no request records" explicitly (plumbing only).
const createSettingsRouter = withDefaults(createSettingsRouter__unplumbed, 0, { requestUsageLoader: NO_REQUEST_RECORDS });


const COPY = "Only this workspace's owner can act on its runner.";
const OWNER = 'acct-owner';
const MEMBER = 'acct-member';
const ownerCheck = async ({ accountId }) => ({ status: accountId === OWNER ? 'owner' : 'not-owner' });

let server, base, fx, haltCollection, haltStore, logStore, state;

before(async () => {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  const workspaceFromUrl = (req, _res, next) => {
    req.workspace = { urlKey: 'alpha', id: 'ws-alpha', name: 'Alpha', provider: 'local', bindings: [] };
    req.session = { accountId: state.accountId, workspaces: [] };
    next();
  };
  app.use((req, res, next) => {
    const deps = {
      workspaceFromUrl,
      getOpenRouterSource: () => null,
      getDeployInfo: () => ({}),
      userPreferencesStore: { getOpenRouterConsent: async () => null },
      workspacePreferencesStore: fx.preferencesStore,
      llmCallLogStore: { summarize: async () => ({}), listInHorizon: async () => state.callDocs },
      dispatchStore: { listHistoryWithBodies: async (urlKey, opts) => { state.historyReads.push({ urlKey, opts }); return state.history; }, lineageIdentityRows: stubLineageIdentity(() => [...(state.history.items || []), ...state.identityOnly]) },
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
      proxyTokenStore: { listTokens: async () => state.proxyRows },
      dispatchTokenStore: { listTokens: async () => state.dispatchRows },
      proxyEventStore: null,
      workspaceHaltStore: haltStore,
      workspaceChangeLogStore: logStore,
      modelRoutingStore: fx.routingStore,
      workspaceOwnerCheck: state.ownerCheck
    };
    createSettingsRouter(deps)(req, res, next);
  });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  fx = routingFixture();
  haltCollection = memoryCollection();
  haltStore = new WorkspaceHaltStore({ collection: haltCollection });
  logStore = new WorkspaceChangeLogStore({ collection: memoryCollection() });
  // The same wiring as server.js: every halt writer lands in the log through the store's hook.
  haltStore.setOnChange(({ urlKey, from, to, via, setBy, reason }) =>
    logStore.record({ urlKey, setting: 'halt', from, to, reason: reason || 'Changed outside Settings (Dispatch page or API)', actor: { via, ...(setBy ? { id: setBy } : {}) } }));
  state = { accountId: OWNER, ownerCheck, proxyRows: [], dispatchRows: [], history: { items: [], total: 0 }, identityOnly: [], historyReads: [], callDocs: [] };
});

const post = (path, body) => fetch(`${base}/workspace/alpha/settings/${path}`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body).toString()
});
const haltMode = async () => (await haltCollection.findOne({ _id: 'alpha' }))?.mode || 'none';
const periodicals = async () => !!(await getWorkspaceFeatures({ urlKey: 'alpha', store: fx.preferencesStore })).periodicals;

describe('periodic reviews: for everyone, so it asks why and is logged', () => {
  test('without a reason it is a 400 and nothing changes (a tightening of the old route)', async () => {
    const res = await post('workspace-features', { feature: 'periodicals', enabled: 'true' });
    assert.equal(res.status, 400);
    assert.equal(await periodicals(), false);
    assert.equal((await logStore.getLog('alpha')).length, 0);
  });

  test('with a reason it changes the setting and logs one entry, any member may do it', async () => {
    state.accountId = MEMBER;
    const res = await post('workspace-features', { feature: 'periodicals', enabled: 'true', reason: 'We want the weekly reviews' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/running?changed=1');
    assert.equal(await periodicals(), true);
    const [entry] = await logStore.getLog('alpha');
    assert.equal(entry.setting, 'periodicals');
    assert.deepEqual([entry.from, entry.to, entry.reason], [false, true, 'We want the weekly reviews']);
    assert.deepEqual(entry.actor, { via: 'page', id: MEMBER, name: 'former member' });
  });

  test('a reason over 500 characters is refused', async () => {
    const res = await post('workspace-features', { feature: 'periodicals', enabled: 'true', reason: 'x'.repeat(501) });
    assert.equal(res.status, 400);
    assert.equal(await periodicals(), false);
  });

  test('Undo puts it back, logs an undo, and a member may do it', async () => {
    await post('workspace-features', { feature: 'periodicals', enabled: 'true', reason: 'on' });
    const [entry] = await logStore.getLog('alpha');
    state.accountId = MEMBER;
    const res = await post(`change-log/workspace/${entry._id}/undo`, { reason: 'changed my mind' });
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/change-log?undone=1');
    assert.equal(await periodicals(), false);
    const log = await logStore.getLog('alpha');
    assert.deepEqual(log.map(r => r.kind).sort(), ['change', 'undo']);
  });

  test('Undo refuses when the value has changed since, and a second Undo is refused', async () => {
    await post('workspace-features', { feature: 'periodicals', enabled: 'true', reason: 'on' });
    const [first] = await logStore.getLog('alpha');
    // The log orders by `at` (milliseconds): a second change in the same millisecond ties the first, and the
    // newest-first read then keeps insertion order. Let the clock move so "newest" means the second change.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await post('workspace-features', { feature: 'periodicals', enabled: 'false', reason: 'off again' });
    const conflict = await post(`change-log/workspace/${first._id}/undo`, { reason: 'undo the first' });
    assert.equal(conflict.headers.get('location'), '/workspace/alpha/settings/change-log?error=conflict');
    assert.equal(await periodicals(), false, 'nothing was overwritten');

    const [latest] = await logStore.getLog('alpha');
    assert.equal((await post(`change-log/workspace/${latest._id}/undo`, { reason: 'ok' })).headers.get('location'), '/workspace/alpha/settings/change-log?undone=1');
    const again = await post(`change-log/workspace/${latest._id}/undo`, { reason: 'twice' });
    assert.match(again.headers.get('location'), /error=already_undone/);
  });
});

describe('pause / stop / resume from Settings: owner-only', () => {
  const haltBody = (mode, reason = 'Deploy in progress') => ({ mode, reason });

  test('owner: pause writes the halt and logs it with the typed reason', async () => {
    const res = await post('running/halt', haltBody('pause'));
    assert.equal(res.status, 302);
    assert.equal(await haltMode(), 'pause');
    const [entry] = await logStore.getLog('alpha');
    assert.deepEqual([entry.setting, entry.from, entry.to, entry.reason], ['halt', 'none', 'pause', 'Deploy in progress']);
  });

  for (const mode of ['pause', 'stop', 'resume']) {
    test(`member: ${mode} is refused 403 RUNNER_OWNER_ONLY and the halt document is untouched`, async () => {
      state.accountId = MEMBER;
      await haltStore.setWorkspaceHalt('alpha', { mode: 'stop', setBy: OWNER, now: new Date() });
      const before = structuredClone(await haltCollection.findOne({ _id: 'alpha' }));
      const res = await post('running/halt', haltBody(mode));
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.code, 'RUNNER_OWNER_ONLY');
      assert.equal(body.error, COPY);
      assert.deepEqual(await haltCollection.findOne({ _id: 'alpha' }), before, 'untouched');
      assert.equal((await logStore.getLog('alpha')).length, 0, 'nothing logged');
    });
  }

  test('member: a halt with no reason is refused at the gate (403), not sent back to ask for a reason', async () => {
    state.accountId = MEMBER;
    await haltStore.setWorkspaceHalt('alpha', { mode: 'stop', setBy: OWNER, now: new Date() });
    const before = structuredClone(await haltCollection.findOne({ _id: 'alpha' }));
    const res = await post('running/halt', { mode: 'pause' });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('location'), null, 'no ?error=reason redirect: the gate comes before the reason is looked at');
    assert.equal((await res.json()).code, 'RUNNER_OWNER_ONLY');
    assert.deepEqual(await haltCollection.findOne({ _id: 'alpha' }), before, 'the halt is unchanged');
  });

  test('FAIL-CLOSED: no owner seam refuses the owner too, and writes nothing', async () => {
    state.ownerCheck = null;
    const res = await post('running/halt', haltBody('stop'));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'OWNER_CHECK_UNAVAILABLE');
    assert.equal(await haltMode(), 'none');
  });

  test('an invalid mode is a 400 for anyone (validation precedes the gate), and a missing reason is refused after the gate', async () => {
    state.accountId = MEMBER;
    assert.equal((await post('running/halt', haltBody('bogus'))).status, 400);
    state.accountId = OWNER;
    const noReason = await post('running/halt', { mode: 'pause' });
    assert.equal(noReason.headers.get('location'), '/workspace/alpha/settings/running?error=reason');
    assert.equal(await haltMode(), 'none');
  });

  test('a halt made from the Dispatch page or the proxy lands in the log as "Changed outside Settings"', async () => {
    await haltStore.setWorkspaceHalt('alpha', { mode: 'stop', setBy: OWNER, now: new Date(), via: 'page' });
    const [entry] = await logStore.getLog('alpha');
    assert.equal(entry.reason, 'Changed outside Settings (Dispatch page or API)');
    assert.deepEqual([entry.from, entry.to], ['none', 'stop']);
  });
});

describe('Undo of a halt entry: owner-only, before the conflict check and any write', () => {
  async function stoppedByOwner() {
    await post('running/halt', { mode: 'stop', reason: 'Runaway session' });
    const [entry] = await logStore.getLog('alpha');
    return entry;
  }

  test('member: refused 403, the stop stands, nothing logged, even with a conflicting value', async () => {
    const entry = await stoppedByOwner();
    state.accountId = MEMBER;
    const res = await post(`change-log/workspace/${entry._id}/undo`, { reason: 'let it run' });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'RUNNER_OWNER_ONLY');
    assert.equal(await haltMode(), 'stop');
    assert.equal((await logStore.getLog('alpha')).length, 1);
  });

  test('owner: undoing a stop resumes, writes ONE undo entry (no "Changed outside Settings" extra)', async () => {
    const entry = await stoppedByOwner();
    const res = await post(`change-log/workspace/${entry._id}/undo`, { reason: 'false alarm' });
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/change-log?undone=1');
    assert.equal(await haltMode(), 'none');
    const log = await logStore.getLog('alpha');
    assert.equal(log.length, 2);
    assert.deepEqual(log.map(r => r.kind).sort(), ['change', 'undo']);
    assert.ok(!log.some(r => r.reason.startsWith('Changed outside Settings')));
  });

  test('owner: refuses (conflict) when the halt changed since, and when the previous value is unknown', async () => {
    const entry = await stoppedByOwner();
    await haltStore.setWorkspaceHalt('alpha', { mode: 'pause', setBy: OWNER, now: new Date() });
    assert.match((await post(`change-log/workspace/${entry._id}/undo`, { reason: 'x' })).headers.get('location'), /error=conflict/);

    // A halt whose prior read failed has nothing to restore: undo refuses rather than guess a resume.
    await logStore.collection.insertOne({ _id: 'unk', urlKey: 'alpha', at: new Date(), actor: { via: 'page' }, setting: 'halt', kind: 'change', reason: 'r', from: 'unknown', to: 'pause' });
    assert.match((await post('change-log/workspace/unk/undo', { reason: 'x' })).headers.get('location'), /error=not_undoable/);
    assert.equal(await haltMode(), 'pause');
  });

  test('FAIL-CLOSED on the undo too: no owner seam refuses', async () => {
    const entry = await stoppedByOwner();
    state.ownerCheck = null;
    const res = await post(`change-log/workspace/${entry._id}/undo`, { reason: 'x' });
    assert.equal(res.status, 503);
    assert.equal(await haltMode(), 'stop');
  });
});

describe('the Change log shows model-routing-log beside the others and undoes it through the store', () => {
  test('a model entry is listed and Undo calls ModelRoutingStore.undo', async () => {
    await fx.routingStore.changeJob('recommend', { model: 'anthropic/claude-sonnet-4' }, { urlKey: 'alpha', reason: 'try sonnet', actor: { via: 'page', id: OWNER } });
    await post('workspace-features', { feature: 'periodicals', enabled: 'true', reason: 'on' });

    const html = await (await fetch(`${base}/workspace/alpha/settings/change-log`)).text();
    assert.match(html, /data-testid="settings-change-model"/);
    assert.match(html, /data-testid="settings-change-workspace"/);
    assert.match(html, /try sonnet/);

    const modelEntry = (await fx.routingStore.getLog('alpha')).find(r => r.reason === 'try sonnet');
    const res = await post(`change-log/model/${modelEntry._id}/undo`, { reason: 'back to default' });
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/change-log?undone=1');
    const log = await fx.routingStore.getLog('alpha');
    assert.ok(log.some(r => r.kind === 'undo' && r.undoes === modelEntry._id), 'the store wrote its own undo entry');
    const jobs = (await fx.routingStore.getEffectiveTable('alpha', { defaultModel: 'x/default' })).jobs;
    assert.notEqual(jobs.find(j => j.id === 'recommend').model, 'anthropic/claude-sonnet-4');
  });

  test('a model undo that conflicts is refused by the store and the page says so', async () => {
    await fx.routingStore.changeJob('recommend', { model: 'a/one' }, { urlKey: 'alpha', reason: 'one', actor: { via: 'page' } });
    const first = (await fx.routingStore.getLog('alpha'))[0];
    await fx.routingStore.changeJob('recommend', { model: 'a/two' }, { urlKey: 'alpha', reason: 'two', actor: { via: 'page' } });
    const res = await post(`change-log/model/${first._id}/undo`, { reason: 'undo one' });
    assert.match(res.headers.get('location'), /error=conflict/);
  });
});

describe('a model undo is judged by the runnable check (LIN-3855)', () => {
  // A and B go through the store with no guard, as the proxy writes them. A moves Make to OpenCode; B moves
  // Make to a model only OpenCode runs. Undoing A would leave Make on the default harness with that model,
  // so the undo is refused, and the refusal writes nothing.
  const ctx = (reason) => ({ urlKey: 'alpha', reason, actor: { via: 'proxy' } });
  const entry = async (reason) => (await fx.routingStore.getLog('alpha')).find((r) => r.reason === reason);
  const undoEntry = async (reason) => post(`change-log/model/${(await entry(reason))._id}/undo`, { reason: `undo ${reason}` });
  const snapshot = () => JSON.stringify([fx.collections.routing._docs, fx.collections.log._docs]);

  test('undoing A is refused INVALID when B leaves Make unable to run its model: nothing is written', async () => {
    await fx.routingStore.changeGroup('agent-session', 'make', { harness: 'opencode' }, ctx('A'));
    await fx.routingStore.changeGroup('agent-session', 'make', { model: 'openai/gpt-6.1-sol' }, ctx('B'));
    const before = snapshot();
    const res = await undoEntry('A');
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/change-log?error=invalid');
    assert.equal(snapshot(), before, 'the table, its version and the log are untouched');
  });

  test('the same undo with no B is allowed: the guard refuses only what would not run', async () => {
    await fx.routingStore.changeGroup('agent-session', 'make', { harness: 'opencode' }, ctx('A'));
    const res = await undoEntry('A');
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/change-log?undone=1');
    const table = await fx.routingStore.getTable('alpha');
    assert.equal(currentValue(table, { scope: 'group', surface: 'agent-session', key: 'make', field: 'harness' }), null);
  });
});

describe('the Models page is fed spend by the route (LIN-3855: jobs are ordered by spend)', () => {
  // The same reads the page makes in production: the dispatch history and the call log, through the real router.
  // `implementation` sorts after `review` in the registry, so only the spend can put it first.
  const usageRow = (id, kind, costUsd) => ({
    id, status: 'taken', kind, dispatchedAt: '2026-10-20T10:00:00Z', stepId: id,
    feedback: [{ kind: 'usage', timestamp: '2026-10-20T10:01:00Z', message: `[usage] ${JSON.stringify({ model: 'anthropic/claude-sonnet-5', harness: 'claude-code', costUsd })}` }]
  });
  const jobIds = (html) => [...new Set([...html.matchAll(/data-testid="models-job-([a-z-]+)"/g)].map((m) => m[1]))];
  const row = (html, id) => html.split(`data-testid="models-job-${id}"`)[1]?.split('data-testid="models-job-')[0] || '';
  const models = async () => (await fetch(`${base}/workspace/alpha/settings/models`)).text();

  test('the dispatch history and the call log reach the page: spend orders the jobs, no priced job reads "no runs"', async () => {
    state.history = { items: [usageRow('r1', 'review', 1), usageRow('i1', 'implementation', 5)], total: 2 };
    state.callDocs = [{ feature: 'run-summary', model: 'openai/gpt-5.4-mini', cost: 0.4 }];
    const html = await models();

    const ids = jobIds(html);
    assert.ok(ids.indexOf('implementation') < ids.indexOf('review'), 'implementation ($5) lists before review ($1), against the registry order');
    assert.ok(ids.indexOf('review') < ids.indexOf('bug'), 'a job with spend lists before one with no runs');
    assert.ok(ids.indexOf('run-summary') < ids.indexOf('recommend'), 'the priced Harbour call lists before the one the registry puts first');
    assert.deepEqual(state.historyReads.map((r) => r.urlKey), ['alpha'], 'one history read, for this workspace');

    for (const id of ['implementation', 'review', 'run-summary']) assert.doesNotMatch(row(html, id), /no runs/, `${id} has runs`);
    assert.match(row(html, 'bug'), /no runs/, 'a job with no runs still says so');
    assert.match(row(html, 'implementation'), /\$5\.00/);
    assert.match(row(html, 'review'), /\$1\.00/);
    assert.match(row(html, 'run-summary'), /\$0\.40/);
  });

  test('the coverage line comes from the same read: it appears when the history read hit its cap, not otherwise', async () => {
    const items = [usageRow('r1', 'review', 1), usageRow('i1', 'implementation', 5)];
    state.history = { items, total: 2 };
    assert.doesNotMatch(await models(), /Spend covers the newest/);
    state.history = { items, total: 9 };
    assert.match(await models(), /Spend covers the newest 2 runs in the last 30 days/);
  });

  test('a straddler is spent under its true job: its founder, outside the 30-day read, names the job (LIN-4177)', async () => {
    // The in-window follow-up is a review; its founder (40 days old, outside the read) is the implementation the
    // lineage belongs to. Only the founder lookup carries the founder, so only the wired route can say so.
    const founder = { id: 'st', status: 'taken', kind: 'implementation', dispatchedAt: '2026-09-20T10:00:00Z', stepId: 'st', issueIdentifier: 'LIN-42', feedback: [{ kind: 'usage', timestamp: '2026-09-20T10:01:00Z', message: `[usage] ${JSON.stringify({ model: 'anthropic/claude-sonnet-5', harness: 'claude-code', costUsd: 3 })}` }] };
    const followUp = { id: 'st-2', status: 'taken', kind: 'review', dispatchedAt: '2026-10-30T10:00:00Z', stepId: 'st', issueIdentifier: 'LIN-99', feedback: [{ kind: 'usage', timestamp: '2026-10-30T10:01:00Z', message: `[usage] ${JSON.stringify({ model: 'anthropic/claude-sonnet-5', harness: 'claude-code', costUsd: 4 })}` }] };
    state.history = { items: [followUp], total: 1 };
    state.identityOnly = [founder];
    const html = await models();
    assert.doesNotMatch(row(html, 'implementation'), /no runs/, 'the straddler is an implementation run');
    assert.match(row(html, 'implementation'), /\$4\.00/, 'its whole running total is on the implementation job');
    assert.match(row(html, 'review'), /no runs/, 'the review job does not keep the straddler');
  });
});

describe('the index and the areas', () => {
  test('the index renders the list; every area renders; an unknown area is not a page', async () => {
    const index = await fetch(`${base}/workspace/alpha/settings`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /data-view="index"/);
    for (const id of ['sources', 'models', 'running', 'taking-work', 'agent-access', 'health', 'change-log', 'features', 'account']) {
      const res = await fetch(`${base}/workspace/alpha/settings/${id}`);
      assert.equal(res.status, 200, id);
      assert.match(await res.text(), new RegExp(`data-view="area" data-area="${id}"`));
    }
    const unknown = await fetch(`${base}/workspace/alpha/settings/nope`);
    assert.equal(unknown.status, 404);
  });

  // LIN-4698: Simple Dispatcher and the Claude Code runner are two facts. Run controls still open for either
  // (tests/unit/run-controls.test.js); Settings says which one is set up, through the route's own wiring.
  const state1m = () => new Date(Date.now() - 6e4).toISOString();
  const liveDispatchRow = () => ({ tokenId: 'q', label: 'Simple Dispatcher', hasOwner: true, createdAt: new Date(Date.now() - 864e5).toISOString(), lastUsedAt: state1m(), expiresAt: new Date(Date.now() + 864e5).toISOString() });
  const liveRunnerRow = () => ({ tokenId: 'r', label: 'default', scope: 'readWrite', kind: 'standard', consumed: false, hasOwner: true, grants: ['take', 'dispatch'], parentTokenId: null, createdAt: new Date(Date.now() - 864e5).toISOString(), lastUsedAt: null, expiresAt: new Date(Date.now() + 864e5).toISOString() });
  const stateOf = (html, id) => (html.match(new RegExp(`data-testid="settings-state-${id}"[^>]*>\\s*([^<]*)<`)) || [])[1]?.trim();

  test('only a live Simple Dispatcher key: Taking work says the dispatcher works and the runner is not set up; Running never says "Runner ready"', async () => {
    state.proxyRows = [];
    state.dispatchRows = [liveDispatchRow()];
    const index = await (await fetch(`${base}/workspace/alpha/settings`)).text();
    assert.equal(stateOf(index, 'running'), 'Running');
    assert.equal(stateOf(index, 'taking-work'), 'Dispatcher key');
    assert.equal(stateOf(index, 'agent-access'), '0 live keys', 'the Simple Dispatcher key is not an agent key');
    const taking = await (await fetch(`${base}/workspace/alpha/settings/taking-work`)).text();
    assert.match(taking, /data-testid="settings-dispatcher-status" data-tone="ok">Last used 1m ago</);
    assert.match(taking, /data-testid="settings-runner-status">No key yet</);
    assert.match(taking, /data-testid="settings-dispatcher-key"/);
    const agent = await (await fetch(`${base}/workspace/alpha/settings/agent-access`)).text();
    assert.doesNotMatch(agent, /data-testid="settings-key-dispatch"/);
    const running = await (await fetch(`${base}/workspace/alpha/settings/running`)).text();
    assert.doesNotMatch(running, /Runner ready|settings-runner-last-poll|queue token/);
    for (const html of [index, taking, agent, running]) assert.doesNotMatch(html, /queue token|Queue token|\(legacy\)/);
  });

  test('only a live runner key: the runner is set up and the dispatcher is not', async () => {
    state.proxyRows = [liveRunnerRow()];
    state.dispatchRows = [];
    const index = await (await fetch(`${base}/workspace/alpha/settings`)).text();
    assert.equal(stateOf(index, 'taking-work'), 'Runner key');
    assert.equal(stateOf(index, 'running'), 'Running');
    const taking = await (await fetch(`${base}/workspace/alpha/settings/taking-work`)).text();
    assert.match(taking, /data-testid="settings-runner-status">Key made, not used yet</);
    assert.match(taking, /data-testid="settings-dispatcher-status">No key yet</);
    assert.match(taking, /data-testid="settings-runner-key"/);
  });

  test('with no keys at all Taking work reads "Not set up", and Running reads "Running"', async () => {
    state.proxyRows = [];
    state.dispatchRows = [];
    const index = await (await fetch(`${base}/workspace/alpha/settings`)).text();
    assert.equal(stateOf(index, 'taking-work'), 'Not set up');
    assert.equal(stateOf(index, 'running'), 'Running');
  });

  test('a provider return on the bare index goes to Sources with its query intact', async () => {
    const res = await fetch(`${base}/workspace/alpha/settings?provider_ok=jira`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/workspace/alpha/settings/sources?provider_ok=jira');
  });
});

// LIN-4393: the size-of-the-move setting (LIN-4368) is removed. Settings no longer offers it, its
// route is gone, and a change row already in the log (John's "err larger" of 7 Nov) still reads but
// cannot be undone: a change to a setting that no longer exists is history. The stored preference
// is left as it was, unread.
describe('the retired size-of-the-move setting', () => {
  const JOHNS = { sizePolicy: { value: 'err-larger', setBy: { via: 'page', id: OWNER }, setAt: '2026-11-07T22:18:14.300Z' } };
  const storedPrefs = () => fx.preferencesStore.getWorkspacePreferences('alpha');
  const seedJohnsRow = async () => {
    await fx.preferencesStore.saveWorkspacePreferences('alpha', { ...(await storedPrefs()), ...JOHNS });
    await logStore.collection.insertOne({
      _id: 'size-1', urlKey: 'alpha', at: new Date(Date.now() - 864e5), actor: { via: 'page', id: OWNER },
      setting: 'sizePolicy', kind: 'change', reason: 'John\'s standing answer', from: 'ask', to: 'err-larger'
    });
  };

  test('Running no longer offers it: no row, no "set" row, and the state is whether runs go ahead alone', async () => {
    await seedJohnsRow();
    const running = await (await fetch(`${base}/workspace/alpha/settings/running`)).text();
    for (const id of ['settings-toggle-sizePolicy', 'settings-size-policy-state', 'settings-size-policy-set']) {
      assert.doesNotMatch(running, new RegExp(`data-testid="${id}`), id);
    }
    assert.doesNotMatch(running, /Size of the move/);
    const index = await (await fetch(`${base}/workspace/alpha/settings`)).text();
    assert.match(index, /data-testid="settings-state-running"[^>]*>\s*Running</);
  });

  test('its route is gone: a POST is a 404 and the stored preference is unchanged', async () => {
    await fx.preferencesStore.saveWorkspacePreferences('alpha', JOHNS);
    const res = await post('running/size-policy', { value: 'ask', reason: 'try the old route' });
    assert.equal(res.status, 404);
    assert.deepEqual((await storedPrefs()).sizePolicy, JOHNS.sizePolicy);
    assert.equal((await logStore.getLog('alpha')).length, 0);
  });

  test('John\'s old change row still reads, with no Undo on the Change log or on Running', async () => {
    await seedJohnsRow();
    const log = await (await fetch(`${base}/workspace/alpha/settings/change-log`)).text();
    assert.match(log, /Size of the move: err larger/);
    assert.match(log, /data-change-id="size-1"/);
    assert.doesNotMatch(log, /data-testid="settings-undo-size-1"/);
    assert.doesNotMatch(log, /change-log\/workspace\/size-1\/undo/);
    const running = await (await fetch(`${base}/workspace/alpha/settings/running`)).text();
    assert.doesNotMatch(running, /settings-undo-size-1/);
  });

  test('a forged Undo of the old row is refused not_undoable: no undo entry, preference and features unchanged', async () => {
    await seedJohnsRow();
    const before = await storedPrefs();
    const res = await post('change-log/workspace/size-1/undo', { reason: 'forged' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /error=not_undoable/);
    const rows = await logStore.getLog('alpha');
    assert.deepEqual(rows.map(r => r.kind), ['change'], 'no undo entry was written');
    const after = await storedPrefs();
    assert.deepEqual(after.sizePolicy, JOHNS.sizePolicy, 'the stored preference is untouched');
    assert.deepEqual(after.features, before.features, 'no feature flag was written');
    assert.equal('sizePolicy' in (await getWorkspaceFeatures({ urlKey: 'alpha', store: fx.preferencesStore })), false);
  });
});

// LIN-3589: `?error=` is read from CHANGE_ERRORS by an own-property lookup. A code that names an
// Object.prototype member (`constructor`, `__proto__`, `toString`) is an unknown code like any other:
// no error line, never the inherited member (a function's source, or `[object Object]`).
describe('an ?error= code that names a prototype member shows no error line (LIN-3589)', () => {
  const page = async (area, code) => (await fetch(`${base}/workspace/alpha/settings/${area}?error=${encodeURIComponent(code)}`)).text();
  // The text of the area's error line (statusLine's <span>), or null when the page draws none.
  const errorLine = (html, testid) => new RegExp(`data-testid="${testid}"><span>([^<]*)</span>`).exec(html)?.[1] ?? null;
  const AREAS = [['change-log', 'settings-flash'], ['running', 'settings-flash'], ['agent-access', 'settings-flash'], ['models', 'models-error']];
  const PROTO_CODES = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'];

  test('a known code still shows its message on every area that reads it (the control)', async () => {
    for (const [area, testid] of AREAS) {
      assert.match(errorLine(await page(area, 'conflict'), testid) || '', /undo would overwrite it/, area);
    }
  });

  test('?error=constructor on the Change log renders no error line, as an unknown code does', async () => {
    assert.equal(errorLine(await page('change-log', 'nope'), 'settings-flash'), null, 'an unknown code draws none');
    assert.equal(errorLine(await page('change-log', 'constructor'), 'settings-flash'), null);
  });

  test('every prototype key, on every area that reads ?error=, renders no error line', async () => {
    for (const code of PROTO_CODES) {
      for (const [area, testid] of AREAS) {
        assert.equal(errorLine(await page(area, code), testid), null, `${area}?error=${code}`);
      }
    }
  });
});
