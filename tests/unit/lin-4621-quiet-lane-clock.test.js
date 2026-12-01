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

// ─── The step decides, not the row (finding-c35b61bd) ───────────────────────────────────────────────────────
//
// Each witness below hands the Live console a loop whose OWN row facts (agentState, terminalStatus, wakeMarker) and
// whose step (`loop.step`, as `getLoopsForWorkspace`'s step read carries it) disagree, so the per-row answer and the
// step-state rule give different results. Each names the mutation of verdict-e8cb4199 it was observed to catch.

const T0 = Date.parse('2026-11-30T18:00:00.000Z');
const at = (min) => new Date(T0 + min * 60_000).toISOString();

/**
 * A loop as the Live console's read builds it, with its step's view: the one Loop step shape (the flat keys a `steps`
 * read puts on a loop, lib/pipeline-loops.js `_loopRecord`), the step being the loop's `lineageId`. `step` names the
 * view's parts: `id`, `state`, `status`, `runState`, `completedAt`, `lastActivityAt`. Row facts default to a running row.
 */
function stepLoop(id, { task = 'LIN-U', dispatched = -60, taken = dispatched + 0.5, step, ...row }) {
  return {
    loopId: id,
    workspaceUrlKey: 'acme',
    workspaceName: 'Acme',
    issueIdentifier: task,
    kind: 'implementation',
    promptName: 'implementation',
    dispatchedAt: at(dispatched),
    takenAt: at(taken),
    agentState: 'running',
    terminalStatus: null,
    terminalCompletedAt: null,
    wakeMarker: null,
    ...row,
    lineageId: step.id ?? id,
    stepState: step.state,
    stepStatus: step.status ?? null,
    runState: step.runState ?? step.state,
    stepCompletedAt: step.completedAt ?? null,
    stepLastActivityAt: step.lastActivityAt ?? null,
  };
}

test('lanes follow the step, not the row: a row still running whose step is done is not a lane; a row that ended whose step is working is (M7)', () => {
  // The row reads running by its own markers; its step ended (a later delivery posted [done]) 2 minutes ago.
  const rowRunsStepDone = stepLoop('run-but-done', { task: 'LIN-DONE', step: { state: 'done', status: 'done', completedAt: at(-2), lastActivityAt: at(-2) } });
  // The row's own [done] ended it; a rework taken into its step is working, active a minute ago.
  const rowDoneStepWorks = stepLoop('done-but-working', { task: 'LIN-WORK', agentState: 'complete', terminalStatus: 'done', terminalCompletedAt: at(-30), step: { state: 'working', lastActivityAt: at(-1) } });
  assert.deepEqual(
    { rowRunsStepDone: liveConsole.isLoopActive(rowRunsStepDone), rowDoneStepWorks: liveConsole.isLoopActive(rowDoneStepWorks) },
    { rowRunsStepDone: false, rowDoneStepWorks: true }
  );
  const feed = liveConsole.buildConsoleFeed({ statusItems: [], loops: [rowRunsStepDone, rowDoneStepWorks] }, { now: T0 });
  assert.deepEqual(feed.lanes.map(l => l.task), ['LIN-WORK'], 'one lane, for the task whose step is working');
});

test('waiting reads the step: a step waiting on a person makes a waiting lane whatever the row says; a row\'s own [blocked] under a working step does not (M9)', () => {
  const superseded = new Set();
  // The row's own markers say nothing about a wait; its step is waiting on a person.
  const stepWaits = stepLoop('step-waits', { task: 'LIN-WAIT', step: { state: 'waiting', lastActivityAt: at(-1) } });
  // The row carries its own [blocked] and an agent-status wait; its step took the answer and is working.
  const rowWaits = stepLoop('row-waits', { task: 'LIN-ANSWERED', agentState: 'waiting', wakeMarker: '[blocked]', step: { state: 'working', lastActivityAt: at(-1) } });
  assert.deepEqual(
    { stepWaits: liveConsole.memberWaiting(stepWaits, superseded), rowWaits: liveConsole.memberWaiting(rowWaits, superseded) },
    { stepWaits: true, rowWaits: false }
  );
  const feed = liveConsole.buildConsoleFeed({ statusItems: [], loops: [stepWaits, rowWaits] }, { now: T0 });
  const lanes = Object.fromEntries(feed.lanes.map(l => [l.task, l.waiting]));
  assert.deepEqual(lanes, { 'LIN-WAIT': true, 'LIN-ANSWERED': false });
});

test('a step\'s end is announced once, on its newest delivery; a rework\'s earlier [done] announces no end (M5)', () => {
  // Step s-a: the build posted its own [done] at -40, a rework was taken into the step at -30 and the step ended at -5.
  const build = stepLoop('s-a-build', { task: 'LIN-ONCE', dispatched: -60, terminalStatus: 'done', terminalCompletedAt: at(-40), agentState: 'complete', step: { id: 's-a', state: 'done', status: 'done', completedAt: at(-5), lastActivityAt: at(-5) } });
  const rework = stepLoop('s-a-rework', { task: 'LIN-ONCE', dispatched: -31, terminalStatus: 'done', terminalCompletedAt: at(-5), agentState: 'complete', step: { id: 's-a', state: 'done', status: 'done', completedAt: at(-5), lastActivityAt: at(-5) } });
  // Step s-b: the build's own [done] at -40, a rework taken at -20 is still working, so the step has not ended.
  const doneBuild = stepLoop('s-b-build', { task: 'LIN-AGAIN', dispatched: -60, terminalStatus: 'done', terminalCompletedAt: at(-40), agentState: 'complete', step: { id: 's-b', state: 'working', lastActivityAt: at(-2) } });
  const working = stepLoop('s-b-rework', { task: 'LIN-AGAIN', dispatched: -21, step: { id: 's-b', state: 'working', lastActivityAt: at(-2) } });
  const feed = liveConsole.buildConsoleFeed({ statusItems: [], loops: [build, rework, doneBuild, working] }, { now: T0 });
  const ends = feed.events.filter(e => e.derived && ['finished', 'failed', 'stopped'].includes(e.moment)).map(e => `${e.loopId} ${e.moment} ${new Date(e.ts).toISOString()}`);
  assert.deepEqual(ends, [`s-a-rework finished ${at(-5)}`]);
});

test('a bar ends at its step\'s end when that comes first: a delivery stopped by an abort ends at the abort, not at its last activity (M2)', () => {
  // No own end marker and no later pickup in its step: only the step's end (the abort, at -10) can end the bar. Its
  // last activity was at -20, before the abort.
  const aborted = stepLoop('aborted-1', { task: 'LIN-ABORT', step: { state: 'stopped', status: 'aborted', completedAt: at(-10), lastActivityAt: at(-20) } });
  const { runs } = liveConsole.buildTimeline([aborted], { now: T0 });
  assert.deepEqual(runs.map(r => ({ id: r.id, end: new Date(r.end).toISOString(), stillRunning: r.stillRunning, colour: r.outcomeKind })), [
    { id: 'aborted-1', end: at(-10), stillRunning: false, colour: 'failed' }
  ]);
});

test('the failed dot reads the step: a row that failed under a step a rework finished is not failed; a step that failed with no own end on its row is (M8)', () => {
  const rowFailedStepDone = stepLoop('rf', { task: 'LIN-RECOVERED', agentState: 'error', terminalStatus: 'failed', terminalCompletedAt: at(-30), step: { state: 'done', status: 'done', completedAt: at(-10), lastActivityAt: at(-10) } });
  const stepFailed = stepLoop('sf', { task: 'LIN-BROKEN', step: { state: 'failed', status: 'failed', completedAt: at(-10), lastActivityAt: at(-10) } });
  assert.equal(liveConsole.countFailedNow([rowFailedStepDone, stepFailed], [], T0), 1);
  assert.equal(liveConsole.countFailedNow([stepFailed], [], T0), 1, 'the failed step counts');
  assert.equal(liveConsole.countFailedNow([rowFailedStepDone], [], T0), 0, 'the row\'s own [failed] does not, once its step finished');
});

/** An agent-status "working" entry for `task`, posted at `min`. */
const statusWorking = (task, min) => ({ id: `st-${task}-${min}`, workspaceUrlKey: 'acme', workspaceName: 'Acme', taskIdentifier: task, status: 'working', action: 'implementation', summary: 'on it', timestamp: at(min) });

test('a finished run shows no agent-status lane: a working status posted before the step ended adds none (M1)', () => {
  // The step ended at T (0); the status row's "working" was posted at T-5min and now is T+6min, so it is fresh.
  const done = stepLoop('fin-1', { task: 'LIN-FIN', dispatched: -60, step: { state: 'done', status: 'done', completedAt: at(0), lastActivityAt: at(0) } });
  const feed = liveConsole.buildConsoleFeed({ statusItems: [statusWorking('LIN-FIN', -5)], loops: [done] }, { now: T0 + 6 * 60_000 });
  assert.deepEqual(feed.lanes.map(l => l.task), []);
});

test('an agent-status session that starts after the task\'s run ended still shows its lane (finding-0bb4ce00)', () => {
  // The step ended at T (0); a fresh agent-status session posted "working" at T+5min; now is T+6min.
  const done = stepLoop('fin-2', { task: 'LIN-AFTER', dispatched: -60, step: { state: 'done', status: 'done', completedAt: at(0), lastActivityAt: at(0) } });
  const feed = liveConsole.buildConsoleFeed({ statusItems: [statusWorking('LIN-AFTER', 5)], loops: [done] }, { now: T0 + 6 * 60_000 });
  assert.deepEqual(feed.lanes.map(l => ({ task: l.task, sessionId: l.sessionId })), [{ task: 'LIN-AFTER', sessionId: null }], 'one status lane');
});

test('a task whose run is unfinished answers for itself: a newer agent-status "working" adds no lane beside its loop (finding-0bb4ce00)', () => {
  // The step is working but quiet (last heard 20 minutes ago), so its loop lane has dropped on the 15-minute clock.
  // A status row posted a minute ago does not bring a lane back for it: the step-state rule answers for the task.
  const quiet = stepLoop('quiet-2', { task: 'LIN-RULED', dispatched: -60, step: { state: 'working', lastActivityAt: at(-20) } });
  const feed = liveConsole.buildConsoleFeed({ statusItems: [statusWorking('LIN-RULED', -1)], loops: [quiet] }, { now: T0 });
  assert.deepEqual(feed.lanes.map(l => l.task), []);
});

test('a delivery still in the queue is not a pickup: a queued wake in a working step does not end the step\'s running bar', () => {
  // The step's delivery is working (active a minute ago). A wake was queued into the same step (its `lineageId`, by
  // `membership`) two minutes ago and has not been taken: it reads `queued` and must not cut the running bar short.
  const working = stepLoop('w-1', { task: 'LIN-QUEUED', dispatched: -30, step: { id: 'w-1', state: 'working', lastActivityAt: at(-1) } });
  const queuedWake = { ...stepLoop('w-wake', { task: 'LIN-QUEUED', kind: 'wake', followUpTo: 'w-1', dispatched: -2, step: { id: 'w-1', state: 'queued', runState: null } }), source: 'live', takenAt: null, agentState: 'queued' };
  const { runs } = liveConsole.buildTimeline([working, queuedWake], { now: T0 });
  const bar = runs.find(r => r.id === 'w-1');
  assert.deepEqual({ end: bar.end, stillRunning: bar.stillRunning }, { end: null, stillRunning: true });
  const feed = liveConsole.buildConsoleFeed({ statusItems: [], loops: [working, queuedWake] }, { now: T0 });
  assert.deepEqual(feed.lanes.map(l => l.task), ['LIN-QUEUED'], 'the working step keeps its lane');
});
