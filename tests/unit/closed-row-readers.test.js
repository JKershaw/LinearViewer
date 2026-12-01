/**
 * LIN-3364 — every lean-loop reader that asks "is this row live?" honours the
 * `bookkeeping` stamp via `isRowClosed`. One witness per reader on a stamped
 * `[pending]` loop (and a stamped `[blocked]` loop for the waiting readers),
 * plus the lean-loop carries-the-stamp test and the stage-bar render test.
 * Mutation check for each: remove the reader's `isRowClosed` call.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isLoopActive, deriveLoopLanes, buildTimeline, packTimelineRows } from '../../lib/live-console.js';
import { sweepOneWorkspace } from '../../lib/liveness-alarm-sweep.js';
import { buildTaskPageModel } from '../../lib/task-page-loader.js';
import { renderTaskTrack } from '../../lib/render-task-page.js';
import { enrichLoop, isTerminalLoop, deriveSessionWaiting } from '../../routes/dashboard.js';
import { deriveFollowUpDispatch } from '../../lib/follow-up-dispatch.js';
import { runStatusMeta, renderStepFace } from '../../lib/render-run-steps.js';
import { buildRunView as buildRunView__unplumbed } from '../../lib/run-view.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { getLoopsForWorkspace } from '../../lib/pipeline-loops.js';
import { stepStateOfLoop } from '../../lib/step-state.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
import { buildRunViewOf } from '../fixtures/cost-read-cores.js';
import { withStep } from '../fixtures/legacy-loop-step.js'; // LIN-4623: legacy per-row fixture words → the step view a run read gives
// LIN-4201: these tests read snapshot-only lineages, so they pass "no request records" explicitly (plumbing only).
const buildRunView = buildRunViewOf;


const CLOSED_AT = '2026-08-02T00:00:00.000Z';
const STAMP = { at: CLOSED_AT, by: null, reason: 'handed-on' };
const NOW = new Date('2026-10-06T15:00:00.000Z');

function loop(over = {}) {
  return withStep({
    loopId: 'l1', lineageId: 'l1', issueIdentifier: 'LIN-50', kind: 'implementation', iteration: 1,
    source: 'history', historyStatus: 'taken', agentState: 'running',
    dispatchedAt: '2026-10-06T10:00:00.000Z', takenAt: '2026-10-06T10:01:00.000Z', resolvedAt: '2026-10-06T10:01:00.000Z',
    terminalStatus: null, terminalCompletedAt: null, wakeMarker: 'pending', waitingMessage: null,
    feedback: [], telemetry: { runtime: { ms: 1 }, metrics: [], producedArtifacts: [] }, followUpTo: null, bookkeeping: null,
    ...over
  });
}
const closed = (over = {}) => loop({ bookkeeping: STAMP, ...over });
// LIN-4622: a closing stamp (any reason but `handed-on`, which closes nothing under the step-state rule).
const CLOSING = { ...STAMP, reason: 'lineage-terminal' };
const closedBlocked = (over = {}) => closed({ wakeMarker: 'blocked', waitingMessage: '[blocked] x', feedback: [{ message: '[blocked] x', timestamp: '2026-10-06T10:05:00.000Z' }], ...over });

describe('LIN-3364 readers honour the stamp', () => {
  // LIN-4623: the Live console reads the step-state rule for a loop without a step view too (its per-row fallback is
  // deleted), so the stamp that closes is a closer's (`CLOSING`); a `handed-on` one closes nothing.
  test('live-console isLoopActive: a stamped running loop is not a lane', () => {
    assert.equal(isLoopActive(loop()), true);
    assert.equal(isLoopActive(closed({ bookkeeping: CLOSING })), false);
    assert.equal(isLoopActive(closed()), true, 'a handed-on stamp closes nothing: the step is still parked');
  });

  test('liveness-alarm-sweep D2: a lineage whose latest loop is closed is not a waiter', async () => {
    async function waitersRead(l) {
      const read = [];
      await sweepOneWorkspace('acme', NOW.getTime(), {
        dispatchStore: {
          listItemsWithPrompt: async (_u, { rootItemId }) => { read.push(rootItemId); return []; },
          listHistoryWithBodies: async (_u, { rootItemId }) => { read.push(rootItemId); return { items: [] }; }
        },
        agentStatusStore: {}, dispatchTokenStore: {},
        alarmStore: { list: async () => [], open: async () => {}, clear: async () => {} },
        getLoops: async () => [l],
        getLastSeen: async () => new Date(NOW.getTime() - 1000).toISOString()
      });
      return read;
    }
    // LIN-4623: the waiter test reads the step-state rule's stored state on the Loop (`isParkedWaiter`). A closer's stamp
    // stops the step; a `handed-on` stamp (this file's default STAMP) is not an ending, so the stamped case uses a closer's.
    assert.deepEqual([...new Set(await waitersRead(loop({ storedStepState: 'parked' })))], ['l1'], 'unstamped [pending] is a waiter (read set includes it)');
    assert.deepEqual(await waitersRead(closed({ bookkeeping: { ...STAMP, reason: 'ticket-closed' }, storedStepState: 'stopped' })), [], 'stamped lineage is skipped');
  });

  // LIN-4622: the task page reads the step-state rule. A closing stamp (any reason but `handed-on`) with no outcome stops
  // the step: still `closed` here, worded stopped (STATE_WORDS). `handed-on` is not an end (the session went on in a later
  // delivery), so a handed-on row keeps its own state.
  test('task-page: a closed session reads `closed` (not running/waiting) and the stage bar is neutral, not error', () => {
    for (const l of [closed({ bookkeeping: CLOSING }), closedBlocked({ bookkeeping: CLOSING })]) {
      const model = buildTaskPageModel({ identifier: 'LIN-50', loops: [l], enrichLoop, deriveSessionWaiting, now: NOW });
      assert.equal(model.sessions[0].state, 'closed');
      assert.equal(model.live, false);
    }
    const model = buildTaskPageModel({ identifier: 'LIN-50', loops: [closed({ bookkeeping: CLOSING })], enrichLoop, deriveSessionWaiting, now: NOW });
    const html = renderTaskTrack(model, { now: NOW });
    assert.match(html, /data-state="closed" data-tone="neutral"/);
    assert.doesNotMatch(html, /data-state="closed" data-tone="error"/);
    assert.match(html, />stopped</, 'the state is spoken as a word (STATE_WORDS: stopped, was "closed")');
    const handedOn = buildTaskPageModel({ identifier: 'LIN-50', loops: [closedBlocked()], enrichLoop, deriveSessionWaiting, now: NOW });
    assert.equal(handedOn.sessions[0].state, 'waiting', 'a handed-on stamp closes nothing');
  });

  // LIN-4623: terminal is the step's (a closer's stamp stops it, closed); the per-row `effectiveAgentState` is deleted.
  test('dashboard: closed is terminal (its step stopped, closed), completedAt is the stamp time', () => {
    assert.equal(isTerminalLoop(closed({ bookkeeping: CLOSING })), true);
    assert.equal(isTerminalLoop(loop()), false);
    const e = enrichLoop(closed({ bookkeeping: CLOSING }));
    assert.deepEqual(stepStateOfLoop(e), { state: 'stopped', status: 'closed' });
    assert.equal(e.completedAt, CLOSED_AT);
    assert.equal(isTerminalLoop(e), true);
    // LIN-4622: the waiting rollup reads the step-state rule; a closing stamp stops the step (a `handed-on` one closes nothing).
    assert.equal(deriveSessionWaiting([enrichLoop(closedBlocked({ bookkeeping: CLOSING }))]).waiting, false, 'a closed [blocked] loop is not waiting');
    assert.equal(deriveSessionWaiting([enrichLoop(loop({ wakeMarker: 'blocked', waitingMessage: '[blocked] x', feedback: [{ message: '[blocked] x' }] }))]).waiting, true);
  });

  test('dashboard: a real terminal marker still wins over the stamp', () => {
    const e = enrichLoop(closed({ bookkeeping: CLOSING, terminalStatus: 'failed', terminalCompletedAt: '2026-10-06T12:00:00.000Z' }));
    assert.deepEqual(stepStateOfLoop(e), { state: 'failed', status: 'failed' });
    assert.equal(e.completedAt, '2026-10-06T12:00:00.000Z');
  });

  test('follow-up force (via deriveFollowUpDispatch): a closed tail needs force', () => {
    // LIN-4623: `force` reads the step-state rule on the Loop (`stepState`, lib/follow-up-dispatch.js). A closer's stamp
    // on the step's newest delivery stops the step (closed, no outcome of its own), so it forces. A `handed-on` stamp is
    // not an ending (the session moved on to a later delivery of the step), so this file's default STAMP (`handed-on`)
    // no longer forces on its own; the old private rule forced on any stamp.
    const session = (l) => ({ sessionId: 's1', loops: [l] });
    assert.equal(deriveFollowUpDispatch(session(loop({ stepState: 'working' }))).force, false);
    assert.equal(deriveFollowUpDispatch(session(closed({ bookkeeping: { ...STAMP, reason: 'ticket-closed' }, stepState: 'stopped' }))).force, true);
    assert.equal(deriveFollowUpDispatch(session(closed({ stepState: 'working' }))).force, false, 'handed-on is not an ending');
  });

  // LIN-4622: the row says its step's state from the rule, worded from STATE_WORDS: a closed step is stopped (its look
  // unchanged), a running one working (was "running" for both a park and a working row); the times line still says when
  // it was closed.
  test('render-run-steps: closed reads stopped, is not waiting, shows the close time not "in progress"', () => {
    assert.deepEqual(runStatusMeta(closed({ bookkeeping: CLOSING })), { state: 'queued', label: 'stopped' });
    // This file's default loop is parked (`wakeMarker: 'pending'`): the rule's word for it is parked, its look running.
    assert.deepEqual(runStatusMeta(loop()), { state: 'running', label: 'parked' });
    assert.deepEqual(runStatusMeta(loop({ wakeMarker: null })), { state: 'running', label: 'working' });
    const html = renderStepFace(closedBlocked({ bookkeeping: CLOSING }), {});
    assert.doesNotMatch(html, /in progress/);
    assert.match(html, /session-run-completed">closed /);
    assert.doesNotMatch(html, /session-run-waiting/);
  });

  // LIN-4622: the run page reads the step-state rule (lib/step-state.js). A step closed with no outcome is `stopped`, its
  // word STATE_WORDS'; a `handed-on` stamp is not an end (the session went on in a later delivery), so it closes nothing.
  test('run-view: a closed step reads stopped and has no waiting clock; a handed-on one keeps its wait', () => {
    const closing = { ...STAMP, reason: 'lineage-terminal' };
    const view = buildRunView({ sessionId: 's1', seedIssue: { identifier: 'LIN-50' }, loops: [closedBlocked({ bookkeeping: closing })] }, { now: NOW });
    assert.equal(view.steps[0].state, 'stopped');
    assert.equal(view.steps[0].words, 'stopped');
    assert.equal(view.waiting.active, false);
    const handedOn = buildRunView({ sessionId: 's1', seedIssue: { identifier: 'LIN-50' }, loops: [closedBlocked()] }, { now: NOW });
    assert.equal(handedOn.steps[0].state, 'waiting');
    const live = buildRunView({ sessionId: 's1', seedIssue: { identifier: 'LIN-50' }, loops: [closedBlocked({ bookkeeping: null })] }, { now: NOW });
    assert.equal(live.waiting.active, true);
  });

  test('the lean loop carries the stamp (pipeline-loops)', async () => {
    const store = new DispatchQueueStore({ collection: createMockCollection(), historyCollection: createMockCollection() });
    const doc = await store.addItem('acme', { prompt: 'p', issueIdentifier: 'LIN-50' });
    await store.takeItem(doc._id, 'acme', 'tok');
    await store.historyCollection.updateOne({ _id: doc._id, urlKey: 'acme' }, { $set: { bookkeeping: { at: new Date(CLOSED_AT), by: null, reason: 'handed-on' } } });
    const loops = await getLoopsForWorkspace('acme', { lean: true, dispatchStore: store, agentStatusStore: { listStatus: async () => [] } });
    const l = loops.find(x => x.loopId === doc._id);
    assert.ok(l, 'loop present');
    assert.ok(l.bookkeeping, 'lean loop carries bookkeeping');
  });

  // LIN-3368: the two Live Console wake paths are KEPT as presentation (LIN-2905),
  // not as stale-row hides. These pin that they stay correct on closed rows, so
  // nobody re-adds a fold to compensate. Mutation: drop the `isLoopActive`
  // check in deriveLoopLanes, or the freshness check in buildTimeline, and the
  // matching test below goes red.
  describe('LIN-3368 kept wake presentation is correct on closed rows', () => {
    // LIN-4623: the raw fields of each, so a stamp spread over them is read with the rest (`loop` gives the step view);
    // a stamp that closes is a closer's (`CLOSING`), as the rule reads it.
    const WAKE = { loopId: 'w1', lineageId: 'w1', kind: 'wake', followUpTo: 'l1', issueIdentifier: 'LIN-51', agentAction: 'wake-action', agentTokenId: 'wake-tok' };
    const wake = (over = {}) => loop({ ...WAKE, ...over });
    const target = (over = {}) => loop({ agentAction: 'target-action', agentTokenId: 'target-tok', ...over });

    test('a stamped wake produces no lane, and does not surface under its target', () => {
      assert.deepEqual(deriveLoopLanes([target(), closed({ ...WAKE, bookkeeping: CLOSING })]).map(l => l.task), ['LIN-50']);
      assert.deepEqual(deriveLoopLanes([closed({ loopId: 'l1', bookkeeping: CLOSING }), closed({ ...WAKE, bookkeeping: CLOSING })]), []);
    });

    test('a stamped target does not donate its action to a live wake', () => {
      const lanes = deriveLoopLanes([target({ bookkeeping: CLOSING }), wake()]);
      assert.equal(lanes.length, 1);
      assert.equal(lanes[0].task, 'LIN-50', 'grouped under the target, not a mislabeled LIN-51 lane');
      assert.equal(lanes[0].action, 'wake-action', 'action comes from the live wake, not the closed target');
      const live = deriveLoopLanes([target(), wake()]);
      assert.equal(live[0].action, 'target-action', 'control: an active target still donates');
    });

    test('a stamped wake marker folded into its target is not stillRunning', () => {
      const now = Date.parse('2026-10-06T10:30:00.000Z');
      const markerOf = (w) => {
        // LIN-4621: the control's wake is 30 minutes old, fresh under the 1h default this was written
        // against; the default is now 15 minutes, so the window is passed (what is pinned does not move).
        const { runs } = buildTimeline([target(), w], { now, staleMs: 60 * 60 * 1000 });
        const bar = packTimelineRows(runs).rows.flat().find(r => r.id === 'l1');
        assert.ok(bar, 'the target keeps its bar; the wake has none of its own');
        assert.equal(runs.length, 2, 'control: buildTimeline emits both runs');
        return bar.wakeMarkers.find(m => m.id === 'w1');
      };
      assert.equal(markerOf(wake()).stillRunning, true, 'control: a live wake marker is running');
      assert.notEqual(markerOf(closed({ ...WAKE, bookkeeping: CLOSING })).stillRunning, true);
    });
  });
});
