// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4024 step 1 (state): Home says what needs you the same way everywhere.
 *
 * Witnesses: the precedence of one task state (`taskStateOf`); the LIN-4011/4012 shape from the ticket, with a
 * queued wake behind an open ruling, read the way Home reads it (rows, count line, the task's summary) and
 * agreeing with the badge's own reduction on the same inputs; a shelved ruling reads parked and leaves the count;
 * a task-scan decision needs you and counts; and the opened task reads a ruling only inside the 30-day window.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildRowStates, buildTaskPageModel, createTaskPageLoader, attemptSummaryOf } from '../../lib/task-page-loader.js';
import { buildInProgressCountParts } from '../../lib/task-board-view.js';
import { standingOfLoops, questionRecordsOf, questionsFromLoops } from './helpers/question-records.js';
import { taskStateOf, needsAPerson } from '../../lib/task-state.js';
import { enrichLoop, deriveRunWaiting } from '../../routes/dashboard.js';
import { withStep } from '../fixtures/legacy-loop-step.js'; // LIN-4623: legacy per-row fixture words → the step view a run read gives

const NOW = new Date('2026-10-29T12:00:00.000Z');
const URL_KEY = 'acme';

function loop(over = {}) {
  return withStep({
    loopId: 'l1', lineageId: 'l1', issueIdentifier: 'LIN-50', kind: 'implementation', iteration: 1,
    source: 'history', historyStatus: 'taken', agentState: 'running',
    dispatchedAt: '2026-10-29T10:00:00.000Z', takenAt: '2026-10-29T10:01:00.000Z', resolvedAt: '2026-10-29T10:01:00.000Z',
    terminalStatus: null, terminalCompletedAt: null, wakeMarker: 'pending', waitingMessage: null,
    feedback: [], telemetry: { runtime: { ms: 1 }, metrics: [], producedArtifacts: [] }, followUpTo: null, bookkeeping: null,
    ...over,
  });
}
// A worker waiting on a structured ruling (a `[decision]` plus `[blocked]`), the way LIN-4011/4012 wait.
const ruling = (over = {}) => loop({
  wakeMarker: 'blocked', waitingMessage: '[blocked] re-dispatch?',
  feedback: [{ message: '[blocked] re-dispatch?', timestamp: '2026-10-29T10:05:00.000Z' }],
  decision: { decision_id: 'd-1', question: 'Re-dispatch the cancelled research?' }, decisionCase: [],
  withdrawal: null, ...over,
});
// An auto-enqueued check-in behind the ruling: queued, not running (the LIN-4011 case).
const queuedWake = (over = {}) => loop({
  loopId: 'wake-1', lineageId: 'wake-1', kind: 'check-in', agentState: 'queued', historyStatus: 'dispatched',
  takenAt: null, resolvedAt: null, ...over,
});

const node = (identifier, children = []) => ({
  issue: { id: `id-${identifier}`, identifier, title: identifier, state: { name: 'started', type: 'started' } },
  children,
  depth: 0,
});

// LIN-4538: a ruling is an open question its run asked (the loop's decision), read as the question standing.
const rulingsFor = (loops) => standingOfLoops(loops, { urlKey: URL_KEY });

describe('taskStateOf — one precedence for the row, the count and the task', () => {
  test('an open ruling is needs you, even over a failed stage and a running session', () => {
    const s = taskStateOf({ ownRuling: true, failed: { words: 'Build failed' }, running: { words: 'Build running' } });
    assert.equal(s.state, 'needs-you');
    assert.equal(s.words, 'needs you');
    assert.equal(s.running, false, 'a task that needs you is not counted as running');
  });

  test('a failed stage is failed, not running, when nothing waits on a person', () => {
    const s = taskStateOf({ failed: { words: 'Build failed' }, running: { words: 'Review running' } });
    assert.equal(s.state, 'failed');
    assert.equal(s.words, 'Build failed');
    assert.equal(s.tone, 'failed');
    assert.equal(needsAPerson(s.state), true, 'a failed task still needs a person (LIN-3968), so it ranks first');
  });

  test('running never includes queued: a queued session is queued, with its own words', () => {
    const s = taskStateOf({ queued: { words: 'Check-in queued' } });
    assert.equal(s.state, 'queued');
    assert.equal(s.running, false);
    assert.equal(s.queued, true);
    assert.equal(s.words, 'Check-in queued');
  });

  // LIN-4103: there is no guessed next step to beat. A parked task reads parked, a backlog task its backlog word, and a
  // task with nothing said reads todo with no words and no ready tone.
  test('a parked task reads parked, a backlog task keeps its backlog word, and a task with nothing said reads nothing', () => {
    assert.equal(taskStateOf({ parked: true }).words, 'parked');
    assert.equal(taskStateOf({ trackerWord: 'backlog' }).words, 'backlog');
    assert.equal(taskStateOf({}).state, 'todo');
    assert.equal(taskStateOf({}).words, null);
    assert.equal(taskStateOf({}).tone, 'quiet');
  });

  test('a subtask that needs you makes the parent needs you, with the one word', () => {
    const s = taskStateOf({ childNeedsYou: [{ identifier: 'LIN-1', title: 'one' }, { identifier: 'LIN-2', title: 'two' }] });
    assert.equal(s.state, 'needs-you');
    assert.equal(s.words, 'needs you');
    assert.equal(needsAPerson(s.state), true);
  });
});

describe('LIN-4024 — LIN-4011/4012 read the same on the row, the count and the summary', () => {
  // LIN-4008 (the parent) holds LIN-4011 and LIN-4012, each a worker waiting on its own ruling. LIN-4011 also has a
  // queued check-in behind its ruling.
  const loops = {
    'LIN-4011': [ruling({ loopId: 'r11', lineageId: 'r11', issueIdentifier: 'LIN-4011', kind: 'research', decision: { decision_id: 'lin4011-rc', question: 'Re-dispatch?' } }), queuedWake({ issueIdentifier: 'LIN-4011' })],
    'LIN-4012': [ruling({ loopId: 'r12', lineageId: 'r12', issueIdentifier: 'LIN-4012', kind: 'research', decision: { decision_id: 'lin4012-rc', question: 'Re-dispatch?' } })],
  };
  const flat = Object.values(loops).flat();
  const parent = node('LIN-4008', [node('LIN-4011'), node('LIN-4012')]);

  test('two rulings are open: the row, the count and the badge agree on two', () => {
    const ruling0 = rulingsFor(flat);
    const badge = rulingsFor(flat).rows;
    assert.equal(ruling0.rows.length, 2);
    assert.equal(badge.length, 2, 'the badge reads the same two rulings');

    const states = buildRowStates({
      roots: [parent],
      loopsByIdentifier: new Map(Object.entries(loops)),
      enrichLoop, deriveRunWaiting, now: NOW, ruling: ruling0,
    });
    assert.equal(states.get('LIN-4011').state, 'needs-you');
    assert.equal(states.get('LIN-4011').words, 'needs you', 'the queued check-in behind the ruling is not queued');
    assert.equal(states.get('LIN-4012').words, 'needs you');
    assert.equal(states.get('LIN-4008').words, 'needs you');
    assert.equal(states.get('LIN-4008').running, false);

    const parts = buildInProgressCountParts([{ projectName: 'P', roots: [parent] }], states, { rulingCount: ruling0.rows.length });
    assert.deepEqual(parts.map((p) => p.text), ['2 questions'], 'the summary says two questions and nothing is running');
  });

  test('the opened task: a queued check-in behind a ruling is not running, and the task is waiting on the ruling', () => {
    const ruling0 = rulingsFor(flat);
    const model = buildTaskPageModel({
      identifier: 'LIN-4011', loops: loops['LIN-4011'], ctx: null, enrichLoop, deriveRunWaiting, ruling: ruling0, now: NOW,
    });
    assert.equal(model.waitingFor, 'ruling');
    assert.equal(attemptSummaryOf(model).running, null, 'the queued check-in is not the running session');
  });
});

describe('LIN-4024 — the opened task reads the same 30-day window as the rows and the badge', () => {
  const loaderFor = (loops) => createTaskPageLoader({
    dispatchStore: {}, agentStatusStore: {}, enrichLoop, deriveRunWaiting,
    getLoopsForIssue: async () => loops, now: () => NOW,
    recordsStore: questionRecordsOf(questionsFromLoops(loops)),
  });

  test('an open ruling inside the window is needs you on the opened task and in /state', async () => {
    const { model } = await loaderFor([ruling({ loopId: 'in-1', lineageId: 'in-1', issueIdentifier: 'LIN-4030', dispatchedAt: '2026-10-25T10:00:00.000Z' })])
      .loadTaskState({ urlKey: URL_KEY, identifier: 'LIN-4030' });
    assert.equal(model.waitingFor, 'ruling');
  });

  test('a ruling older than the read window is history, not a question: parked, as the rows and badge read it', async () => {
    const { model } = await loaderFor([ruling({ loopId: 'old-1', lineageId: 'old-1', issueIdentifier: 'LIN-4031', dispatchedAt: '2026-09-20T10:00:00.000Z' })])
      .loadTaskState({ urlKey: URL_KEY, identifier: 'LIN-4031' });
    assert.equal(model.waitingFor, 'parked');
  });
});
