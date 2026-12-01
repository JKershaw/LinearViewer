/**
 * LIN-4621 (P2 of LIN-4617): one notion of "recently active".
 *
 * One `lastActivityAt(step)` and one 15-minute constant (`RECENT_ACTIVITY_MS`, lib/step-state.js) replace the Live
 * console's 1h lane clock (`DEFAULT_LANE_STALE_MS`, lib/live-console.js) and the liveness detectors' 15m
 * (`ACTIVE_FRESH_MS`, lib/liveness-detectors.js). 15 minutes because Simple Dispatcher posts at least every 10
 * (`HEARTBEAT_POST_CAP_MS`). The clock applies to unfinished steps only.
 *
 * Visible change, accepted by the ticket: the Live console drops a quiet unfinished lane after 15 minutes, not an
 * hour. The witness reads the Live console's poll over a real store, so the lane's activity is the step's (its newest
 * pickup or entry), not only the row's dispatch time.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4621-quiet-lane-clock.test.js
 */
process.env.NODE_ENV = 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { createLiveConsoleRoutes } from '../../routes/live-console.js';
import * as stepState from '../../lib/step-state.js';
import * as liveConsole from '../../lib/live-console.js';
import * as liveness from '../../lib/liveness-detectors.js';
import { seededStore } from '../fixtures/dispatch-list-store.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const URL_KEY = 'acme';
const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000);

/** A taken delivery, its own step and its own run, on task `task`, last heard from `quietMin` minutes ago. */
function workingRow(id, task, quietMin) {
  return {
    id,
    status: 'taken',
    kind: 'implementation',
    promptName: 'implementation',
    issueIdentifier: task,
    issueUrl: null,
    target: 'cli',
    dispatchedAt: ago(40),
    takenAt: ago(39.5),
    resolvedAt: ago(39.5),
    rootItemId: id,
    sessionGroupId: id,
    feedback: [
      { message: 'working on it', kind: 'progress', rootItemId: id, timestamp: ago(39) },
      { message: '[working] 12 tools/600s', kind: 'progress', rootItemId: id, timestamp: ago(quietMin) }
    ]
  };
}

async function readLive(history) {
  const store = await seededStore({ history, urlKey: URL_KEY });
  const app = express();
  app.use(createLiveConsoleRoutes({
    workspaceFromUrl: (req, res, next) => {
      req.workspace = { urlKey: URL_KEY, name: 'Acme' };
      req.session = { workspaces: [{ urlKey: URL_KEY, name: 'Acme' }], features: { liveConsole: true } };
      next();
    },
    agentStatusStore: { listStatus: async () => ({ items: [], total: 0 }) },
    dispatchQueueStore: store,
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({})
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/workspace/${URL_KEY}/api/live-console/events`);
    assert.equal(res.status, 200);
    return await res.json();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('a quiet unfinished lane drops at 15 minutes; a working one does not', async () => {
  const feed = await readLive([workingRow('quiet-1', 'LIN-QUIET', 16), workingRow('busy-1', 'LIN-BUSY', 14)]);
  assert.deepEqual(feed.lanes.map(l => l.task).sort(), ['LIN-BUSY'], 'only the lane active in the last 15 minutes shows');
});

test('the timeline shares the clock: the quiet step is not drawn running, the working one is', async () => {
  const feed = await readLive([workingRow('quiet-1', 'LIN-QUIET', 16), workingRow('busy-1', 'LIN-BUSY', 14)]);
  const bars = new Map(feed.timeline.rows.flat().map(b => [b.id, b]));
  assert.deepEqual(
    { quiet: bars.get('quiet-1')?.stillRunning === true, busy: bars.get('busy-1')?.stillRunning === true },
    { quiet: false, busy: true }
  );
});

test('one 15-minute constant: RECENT_ACTIVITY_MS, and the 1h and 15m clocks it replaces are gone', () => {
  assert.equal(stepState.RECENT_ACTIVITY_MS, 15 * 60 * 1000);
  assert.equal('DEFAULT_LANE_STALE_MS' in liveConsole, false, 'lib/live-console.js still exports its own 1h lane clock');
  assert.equal('ACTIVE_FRESH_MS' in liveness, false, 'lib/liveness-detectors.js still exports its own 15m clock');
});

test('no tracked module outside the tests still reads the retired clocks', () => {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8' })
    .split('\n')
    .filter(f => /\.(m?js|cjs)$/.test(f) && !f.startsWith('tests/') && !f.startsWith('experiments/'));
  const readers = [];
  for (const file of files) {
    let src;
    try { src = readFileSync(join(REPO, file), 'utf8'); } catch { continue; }
    if (/\b(DEFAULT_LANE_STALE_MS|ACTIVE_FRESH_MS)\b/.test(src)) readers.push(file);
  }
  assert.deepEqual(readers, [], 'read RECENT_ACTIVITY_MS (lib/step-state.js), the one notion of recently active');
});

test('lastActivityAt(step): the newest pickup or entry across the step\'s deliveries, the value deriveStepState reports', () => {
  const { lastActivityAt, deriveStepState } = stepState;
  assert.equal(typeof lastActivityAt, 'function', 'lib/step-state.js exports lastActivityAt');
  const step = 's-1';
  const deliveries = [
    { id: 's-1', status: 'taken', rootItemId: step, dispatchedAt: ago(60), resolvedAt: ago(59), feedback: [{ message: 'on it', rootItemId: step, timestamp: ago(30) }] },
    // Picked up after the last entry: the pickup is the step's last activity.
    { id: 's-2', status: 'taken', rootItemId: step, followUpTo: 's-1', dispatchedAt: ago(20), resolvedAt: ago(19), feedback: [] },
    // An entry tagged with another step speaks for that step, not this one.
    { id: 's-3', status: 'taken', rootItemId: step, dispatchedAt: ago(50), resolvedAt: ago(49), feedback: [{ message: 'other', rootItemId: 'elsewhere', timestamp: ago(2) }] }
  ];
  assert.equal(lastActivityAt(deliveries, { stepId: step }), ago(19).getTime());
  assert.equal(deriveStepState(deliveries, { stepId: step }).lastActivityAt, lastActivityAt(deliveries, { stepId: step }), 'one definition');
  assert.equal(lastActivityAt([], { stepId: step }), null);
  assert.equal(lastActivityAt([{ id: 'q', status: 'queued', dispatchedAt: ago(1), feedback: [] }], { stepId: 'q' }), null, 'a step nothing has picked up has no activity');
});

test('isRecentlyActive / isQuiet: unfinished steps only; a finished or queued step is neither; no activity reads quiet', () => {
  const { isRecentlyActive, isQuiet, RECENT_ACTIVITY_MS } = stepState;
  const now = NOW;
  const at = (ms) => now - ms;
  for (const state of ['working', 'parked', 'waiting']) {
    assert.equal(isRecentlyActive({ state, lastActivityAt: at(RECENT_ACTIVITY_MS) }, { now }), true, `${state} on the clock's edge is recent`);
    assert.equal(isQuiet({ state, lastActivityAt: at(RECENT_ACTIVITY_MS) }, { now }), false);
    assert.equal(isRecentlyActive({ state, lastActivityAt: at(RECENT_ACTIVITY_MS + 1) }, { now }), false, `${state} one ms past is not`);
    assert.equal(isQuiet({ state, lastActivityAt: at(RECENT_ACTIVITY_MS + 1) }, { now }), true);
  }
  for (const state of ['done', 'failed', 'stopped']) {
    assert.equal(isRecentlyActive({ state, lastActivityAt: at(1000) }, { now }), false, `a ${state} step is never recently active`);
    assert.equal(isQuiet({ state, lastActivityAt: at(10 * RECENT_ACTIVITY_MS) }, { now }), false, `a ${state} step is never quiet`);
  }
  assert.equal(isRecentlyActive({ state: 'queued', lastActivityAt: null }, { now }), false);
  assert.equal(isQuiet({ state: 'queued', lastActivityAt: null }, { now }), false, 'a queued step is not judged');
  assert.equal(isRecentlyActive({ state: 'working', lastActivityAt: null }, { now }), false, 'no activity is not recent');
  assert.equal(isQuiet({ state: 'working' }, { now }), true, 'an unfinished step with no recorded activity is quiet');
  assert.equal(isQuiet({ state: 'working', lastActivityAt: 'not a date' }, { now }), true, 'an unreadable time reads as none');
  assert.equal(isRecentlyActive(null, { now }), false);
  assert.equal(isQuiet({ lastActivityAt: at(1) }, { now }), false, 'a step with no state is not judged');
  assert.equal(isRecentlyActive({ state: 'working', lastActivityAt: new Date(at(60_000)).toISOString() }, { now }), true, 'ISO strings and Dates read too');
});

test('lastActivityAt reads a lean row\'s stored stepLastActivityAt when its entries were not read', () => {
  const { lastActivityAt } = stepState;
  const lean = { id: 'l', status: 'taken', resolvedAt: ago(40), dispatchedAt: ago(41), stepLastActivityAt: ago(3) };
  assert.equal(lastActivityAt([lean], { stepId: 'l' }), ago(3).getTime());
  assert.equal(lastActivityAt([{ ...lean, abort: true }], { stepId: 'l' }), null, 'an abort row is not a delivery of the step');
});

test('lastActivityAt counts only the session\'s activity: a [stalled?] warning or a decision-lifecycle stamp is not', () => {
  const { lastActivityAt, isActivityEntry } = stepState;
  const stall = { kind: 'heartbeat', message: '[stalled?] no tool activity for 30m in implementation', timestamp: ago(1) };
  const stamp = { kind: 'decision-withdrawal-reversed', message: '{"decision_id":"d"}', timestamp: ago(2) };
  const beat = { kind: 'heartbeat', message: '[working] 4 tools/60s', timestamp: ago(25) };
  assert.equal(isActivityEntry(stall), false);
  assert.equal(isActivityEntry(stamp), false);
  assert.equal(isActivityEntry(beat), true);
  assert.equal(isActivityEntry({ kind: 'assistant-text', message: '[stalled?] is what I would call it', timestamp: ago(1) }), true, 'only a heartbeat-kind stall line is a stall warning');
  const row = { id: 'r', status: 'taken', rootItemId: 'r', dispatchedAt: ago(40), resolvedAt: ago(39), feedback: [beat, stamp, stall] };
  assert.equal(lastActivityAt([row], { stepId: 'r' }), ago(25).getTime());
  // A whole row never reads its stored value, so a re-derivation heals one that counted a stall line.
  assert.equal(lastActivityAt([{ ...row, stepLastActivityAt: ago(1) }], { stepId: 'r' }), ago(25).getTime());
});
