// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4638: how long prompt traces are kept. Retention is an optional workspace
 * preference (`traceRetentionDays`), forever by default, and the hourly sweep
 * deletes only for a workspace whose owner set it, only that workspace's traces,
 * and only for a value on the fixed list. Everything here runs on real MangoDB
 * (tests/fixtures/mango-tmpdir.js): an inline double that does
 * `Object.assign(doc, update.$set)` would store the dotted key literally (the
 * LIN-4643 lesson, docs/areas/auth-accounts-and-workspaces.md).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4638-trace-retention.test.js
 */
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { PromptTraceStore } from '../../lib/prompt-trace-store.js';
import { WorkspacePreferencesStore, setWorkspaceFeature, getWorkspaceFeatures } from '../../lib/workspace-preferences.js';
import {
  TRACE_RETENTION_DAYS, readTraceRetentionDays, parseTraceRetentionChoice, traceRetentionWords, sweepTraceRetention
} from '../../lib/prompt-trace-retention.js';
import { createHourlyCleanupRun } from '../../lib/hourly-cleanup.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-03T12:00:00Z');
const ago = (days) => new Date(NOW.getTime() - days * DAY);

const harness = createMangoTmpdir('lin-4638-');
let traces, traceStore, prefs, prefsCollection;

before(() => harness.connect());
after(() => harness.close());
beforeEach(() => {
  const db = harness.freshDb();
  traces = db.collection('prompt-traces');
  prefsCollection = db.collection('workspace-preferences');
  traceStore = new PromptTraceStore({ collection: traces });
  prefs = new WorkspacePreferencesStore({ collection: prefsCollection });
});

let seq = 0;
async function seedTrace(urlKey, ageDays) {
  await traces.insertOne({ _id: `t-${seq}`, _seq: seq++, urlKey, timestamp: ago(ageDays), metaPrompt: 'ticket text' });
}
const countFor = (urlKey) => traces.countDocuments({ urlKey });
const sweep = () => sweepTraceRetention({ workspacePreferencesStore: prefs, promptTraceStore: traceStore, now: NOW, logger: { error() {} } });

describe('the value: only a listed day count deletes anything', () => {
  test('the list', () => {
    assert.deepEqual([...TRACE_RETENTION_DAYS], [7, 30, 90, 365]);
  });

  test('readTraceRetentionDays: listed numbers only, everything else is forever (null)', () => {
    for (const d of TRACE_RETENTION_DAYS) assert.equal(readTraceRetentionDays(d), d);
    for (const bad of [undefined, null, 0, -30, 1, 31, 30.5, '30', NaN, Infinity, {}, [30], true]) {
      assert.equal(readTraceRetentionDays(bad), null, `${String(bad)} must read as forever`);
    }
  });

  test('parseTraceRetentionChoice: the form values, anything else refused (undefined)', () => {
    assert.equal(parseTraceRetentionChoice('forever'), null);
    assert.equal(parseTraceRetentionChoice('30'), 30);
    assert.equal(parseTraceRetentionChoice(7), 7);
    for (const bad of [undefined, '', '0', '-7', '31', '30.0', ' 30', '1e1', 'Forever', null, {}]) {
      assert.equal(parseTraceRetentionChoice(bad), undefined, `${JSON.stringify(bad)} must be refused`);
    }
  });

  test('words', () => {
    assert.equal(traceRetentionWords(null), 'Forever');
    assert.equal(traceRetentionWords(30), '30 days');
    assert.equal(traceRetentionWords(365), '1 year');
    assert.equal(traceRetentionWords('30'), 'Forever');
  });
});

describe('the sweep deletes only what a workspace owner asked to stop keeping', () => {
  test('(a) a workspace with no setting keeps a year-old trace: the default is forever', async () => {
    await seedTrace('harbour', 400);
    await seedTrace('harbour', 1);
    await prefs.saveWorkspacePreferences('harbour', { features: { periodicals: true } });
    const result = await sweep();
    assert.deepEqual(result, { workspaces: 0, removed: 0 });
    assert.equal(await countFor('harbour'), 2);
  });

  test('(b) a workspace set to 30 days loses only its own traces older than 30 days; another workspace\'s old traces survive', async () => {
    await seedTrace('jira-co', 31);
    await seedTrace('jira-co', 45);
    await seedTrace('jira-co', 29);
    await seedTrace('jira-co', 0);
    await seedTrace('harbour', 400);
    await seedTrace('other', 45);
    await prefs.setTraceRetentionDays('jira-co', 30);
    await prefs.setTraceRetentionDays('other', null);

    const result = await sweep();
    assert.deepEqual(result, { workspaces: 1, removed: 2 });
    const left = await traces.find({ urlKey: 'jira-co' }).toArray();
    assert.deepEqual(left.map(t => Math.round((NOW - t.timestamp) / DAY)).sort((x, y) => x - y), [0, 29]);
    assert.equal(await countFor('harbour'), 1);
    assert.equal(await countFor('other'), 1);
  });

  test('(c) a stored value of 0, a negative, a string, 1 or one not on the list deletes nothing', async () => {
    const bad = { zero: 0, negative: -30, string: '30', one: 1, unlisted: 31 };
    for (const [urlKey, value] of Object.entries(bad)) {
      await seedTrace(urlKey, 400);
      await seedTrace(urlKey, 2);
      await prefsCollection.insertOne({ _id: urlKey, preferences: { traceRetentionDays: value } });
    }
    const result = await sweep();
    assert.deepEqual(result, { workspaces: 0, removed: 0 });
    for (const urlKey of Object.keys(bad)) assert.equal(await countFor(urlKey), 2, `${urlKey} must keep its traces`);
  });

  test('(d) a failing preference read deletes nothing, and the failure reaches the caller', async () => {
    await seedTrace('jira-co', 45);
    await prefs.setTraceRetentionDays('jira-co', 7);
    const failing = { listTraceRetentionSettings: async () => { throw new Error('store down'); } };
    await assert.rejects(
      sweepTraceRetention({ workspacePreferencesStore: failing, promptTraceStore: traceStore, now: NOW }),
      /store down/
    );
    assert.equal(await countFor('jira-co'), 1);
  });

  test('one workspace\'s delete failing does not stop the others', async () => {
    await seedTrace('a', 45);
    await seedTrace('b', 45);
    await prefs.setTraceRetentionDays('a', 7);
    await prefs.setTraceRetentionDays('b', 7);
    const errors = [];
    const flaky = {
      deleteOlderThan: async (urlKey, cutoff) => {
        if (urlKey === 'a') throw new Error('boom');
        return traceStore.deleteOlderThan(urlKey, cutoff);
      }
    };
    const result = await sweepTraceRetention({ workspacePreferencesStore: prefs, promptTraceStore: flaky, now: NOW, logger: { error: (...a) => errors.push(a) } });
    assert.deepEqual(result, { workspaces: 1, removed: 1 });
    assert.equal(await countFor('a'), 1);
    assert.equal(await countFor('b'), 0);
    assert.equal(errors.length, 1);
  });
});

describe('PromptTraceStore.deleteOlderThan is scoped: it deletes nothing without a workspace and a cutoff', () => {
  test('no urlKey, a non-string urlKey, no cutoff or an invalid cutoff deletes nothing', async () => {
    await seedTrace('a', 400);
    await seedTrace('b', 400);
    for (const [urlKey, cutoff] of [[undefined, NOW], ['', NOW], [null, NOW], [{ $ne: 'x' }, NOW], ['a', undefined], ['a', 'now'], ['a', new Date('nope')], ['a', NOW.getTime()]]) {
      assert.equal(await traceStore.deleteOlderThan(urlKey, cutoff), 0);
    }
    assert.equal(await traces.countDocuments({}), 2);
  });

  test('deletes strictly older than the cutoff, for that workspace only', async () => {
    await seedTrace('a', 10);
    await traces.insertOne({ _id: 'edge', _seq: seq++, urlKey: 'a', timestamp: ago(7) });
    await seedTrace('b', 10);
    assert.equal(await traceStore.deleteOlderThan('a', ago(7)), 1);
    assert.deepEqual((await traces.find({}).toArray()).map(t => t._id).sort(), ['edge', `t-${seq - 1}`].sort());
  });
});

describe('WorkspacePreferencesStore.setTraceRetentionDays writes one key', () => {
  test('keeps every other preference, including a features write made between', async () => {
    await prefs.saveWorkspacePreferences('w', { modelId: 'm', features: { periodicals: true } });
    await prefs.setTraceRetentionDays('w', 30);
    await setWorkspaceFeature({ urlKey: 'w', featureKey: 'modelRoutingProxyWrites', enabled: true, store: prefs });
    await prefs.setTraceRetentionDays('w', 90);
    const p = await prefs.getWorkspacePreferences('w');
    assert.equal(p.traceRetentionDays, 90);
    assert.equal(p.modelId, 'm');
    const features = await getWorkspaceFeatures({ urlKey: 'w', store: prefs });
    assert.equal(features.periodicals, true);
    assert.equal(features.modelRoutingProxyWrites, true);
  });

  // Witness for the one-key write (finding-d317c8f5). A whole-document
  // setTraceRetentionDays (read, merge, save) fails this: the feature write that lands
  // right after its read is overwritten by the stale document it then saves.
  test('a features write landing between a stale read and the retention write is kept', async () => {
    await prefs.saveWorkspacePreferences('w', { modelId: 'm', features: { periodicals: true } });
    const racing = new WorkspacePreferencesStore({ collection: prefsCollection });
    const realGet = racing.getWorkspacePreferences.bind(racing);
    let raced = false;
    const toggle = () => setWorkspaceFeature({ urlKey: 'w', featureKey: 'modelRoutingProxyWrites', enabled: true, store: prefs });
    racing.getWorkspacePreferences = async (urlKey) => {
      const stale = await realGet(urlKey);
      raced = true;
      await toggle();
      return stale;
    };
    await racing.setTraceRetentionDays('w', 90);
    // A one-key write never reads, so nothing interleaves; the toggle then simply lands after.
    if (!raced) await toggle();
    const p = await prefs.getWorkspacePreferences('w');
    assert.equal(p.traceRetentionDays, 90);
    assert.equal(p.modelId, 'm');
    assert.equal(p.features.modelRoutingProxyWrites, true);
    assert.equal(p.features.periodicals, true);
  });

  // The other direction (finding-bb4cd702): a feature toggle must not put back the
  // retention it read. Putting back a longer time is harmless; putting back a shorter one
  // makes the next sweep delete by it.
  test('a retention save landing between a feature toggle\'s read and write is kept', async () => {
    await prefs.setTraceRetentionDays('w', 30);
    const racing = new WorkspacePreferencesStore({ collection: prefsCollection });
    const realGet = racing.getWorkspacePreferences.bind(racing);
    let raced = false;
    racing.getWorkspacePreferences = async (urlKey) => {
      const stale = await realGet(urlKey);
      raced = true;
      await prefs.setTraceRetentionDays('w', 365);
      return stale;
    };
    assert.equal(await setWorkspaceFeature({ urlKey: 'w', featureKey: 'periodicals', enabled: true, store: racing }), true);
    if (!raced) await prefs.setTraceRetentionDays('w', 365);
    const p = await prefs.getWorkspacePreferences('w');
    assert.equal(p.traceRetentionDays, 365);
    assert.equal(p.features.periodicals, true);
  });

  test('each writer sets exactly its own key', async () => {
    const calls = [];
    const spy = { updateOne: (...a) => { calls.push(a[1]); return prefsCollection.updateOne(...a); } };
    const store = new WorkspacePreferencesStore({ collection: Object.assign(Object.create(prefsCollection), spy) });
    await store.setTraceRetentionDays('w', 90);
    await setWorkspaceFeature({ urlKey: 'w', featureKey: 'periodicals', enabled: true, store });
    assert.deepEqual(Object.keys(calls[0].$set), ['preferences.traceRetentionDays', 'updatedAt']);
    assert.deepEqual(Object.keys(calls[1].$set), ['preferences.features.periodicals', 'updatedAt']);
  });

  test('a feature key that is not a plain name is refused, with no write', async () => {
    for (const bad of ['', 'a.b', '$x', undefined, 7]) {
      assert.equal(await setWorkspaceFeature({ urlKey: 'w', featureKey: bad, enabled: true, store: prefs }), false);
    }
    assert.equal(await prefsCollection.countDocuments({}), 0);
  });

  test('null is forever, and a forever workspace is not listed for the sweep', async () => {
    await prefs.setTraceRetentionDays('w', 30);
    assert.deepEqual(await prefs.listTraceRetentionSettings(), [{ urlKey: 'w', days: 30 }]);
    await prefs.setTraceRetentionDays('w', null);
    assert.equal((await prefs.getWorkspacePreferences('w')).traceRetentionDays, null);
    assert.deepEqual(await prefs.listTraceRetentionSettings(), []);
  });

  test('refuses a missing urlKey', async () => {
    await assert.rejects(prefs.setTraceRetentionDays('', 30), /urlKey/);
  });
});

describe('the hourly loop runs the sweep as its own block', () => {
  const stubs = () => {
    const s = {};
    for (const k of ['dispatchQueueStore', 'freeTierStore', 'proxyTokenStore', 'observationSessionsStore', 'harbourFeedbackTokenStore', 'observerStateStore', 'observerShadowLogStore', 'sessionStore', 'consumerHeartbeatStore']) {
      s[k] = { cleanup: async () => 0 };
    }
    return s;
  };

  test('logs a count above 0, is silent for 0, and logs a throw without stopping the tick', async () => {
    for (const [result, logs, errors] of [
      [{ removed: 3, workspaces: 2 }, [['Prompt trace retention: removed 3 traces across 2 workspace(s)']], 0],
      [{ removed: 0, workspaces: 0 }, [], 0],
      [new Error('boom'), [], 1]
    ]) {
      const got = { logs: [], errors: [] };
      const run = createHourlyCleanupRun({
        ...stubs(),
        sweepTraceRetention: async () => { if (result instanceof Error) throw result; return result; },
        logger: { log: (...a) => got.logs.push(a), error: (...a) => got.errors.push(a) }
      });
      await run();
      assert.deepEqual(got.logs, logs);
      assert.equal(got.errors.length, errors);
      if (errors) assert.equal(got.errors[0][0], 'Prompt trace retention error:');
    }
  });

  test('end to end over real stores: a workspace without a setting keeps its traces through a tick', async () => {
    await seedTrace('harbour', 400);
    await seedTrace('jira-co', 400);
    await prefs.setTraceRetentionDays('jira-co', 365);
    const run = createHourlyCleanupRun({
      ...stubs(),
      sweepTraceRetention: () => sweepTraceRetention({ workspacePreferencesStore: prefs, promptTraceStore: traceStore }),
      logger: { log() {}, error() {} }
    });
    await run();
    assert.equal(await countFor('harbour'), 1);
    assert.equal(await countFor('jira-co'), 0);
  });
});
