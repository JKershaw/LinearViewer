/**
 * LIN-4622 (P3 of LIN-4617): the run page reads the step-state rule. Pure witnesses over hand-built run reads (loops
 * carrying the step view a run read gives them), for what the agreement fixture does not reach:
 *
 *   - a step's state is its TAKEN deliveries' stored state: a wake still queued in a done step leaves it done, and a step
 *     of queued deliveries only reads queued;
 *   - the step's words come from STATE_WORDS, and the view carries the run's state;
 *   - a step's one reply box targets the delivery its session last picked up, never a queued wake behind it;
 *   - a loop with no stored state (a session built by hand) is put through the same rule (`deriveStepState` /
 *     `deriveRunState`), so a quiet worker under an ended run reads stopped there too.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4622-run-page-state.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRunViewOverRecords } from '../../lib/run-view.js';
import { renderSessionPage } from '../../lib/render-session.js';
import { STATE_WORDS } from '../../lib/task-state.js';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const iso = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();

function loop(id, over = {}) {
  return {
    loopId: id, lineageId: id, kind: 'implementation', issueIdentifier: 'LIN-1', issueTitle: 'A task', target: 'cli',
    source: 'history', historyStatus: 'taken', agentState: 'running', dispatchedAt: iso(60), resolvedAt: iso(59),
    terminalStatus: null, terminalCompletedAt: null, wakeMarker: null, bookkeeping: null, feedback: [],
    telemetry: { runtime: { ms: 1 }, metrics: [], producedArtifacts: [] },
    ...over,
  };
}
const queuedWake = (id, target, over = {}) => loop(id, {
  kind: 'wake', lineageId: target, followUpTo: target, source: 'live', historyStatus: null, agentState: 'queued', resolvedAt: null,
  dispatchedAt: iso(1), stepState: 'queued', stepWords: STATE_WORDS.queued, runState: null, ...over,
});
const view = (session) => buildRunViewOverRecords(session, { now: NOW, records: [] });

test('a wake still queued in a done step leaves the step done (it has not reached the session)', () => {
  const session = {
    sessionId: 'sup', seedIssue: 'LIN-1',
    loops: [
      loop('sup', { kind: 'autopilot', stepState: 'done', runState: 'done', stepLastActivityAt: iso(30) }),
      queuedWake('wake-1', 'sup'),
    ],
  };
  const v = view(session);
  assert.equal(v.steps.length, 1, 'the wake is in its target\'s step');
  assert.equal(v.steps[0].state, 'done');
  assert.equal(v.steps[0].words, STATE_WORDS.done);
  assert.equal(v.runState, 'done');
});

test('a step whose every delivery is queued reads queued', () => {
  const v = view({ sessionId: 'q', seedIssue: 'LIN-1', loops: [loop('q', { source: 'live', agentState: 'queued', historyStatus: null, stepState: 'queued', runState: null })] });
  assert.equal(v.steps[0].state, 'queued');
  assert.equal(v.steps[0].words, STATE_WORDS.queued);
});

test('every state the rule gives is worded from STATE_WORDS (waiting on you is "needs you")', () => {
  for (const [state, word] of [['working', STATE_WORDS.working], ['waiting', STATE_WORDS['needs-you']], ['parked', STATE_WORDS.parked], ['failed', STATE_WORDS.failed], ['stopped', STATE_WORDS.stopped]]) {
    const v = view({ sessionId: 's', seedIssue: 'LIN-1', loops: [loop('s', { stepState: state, runState: state })] });
    assert.equal(v.steps[0].words, word, state);
    assert.match(v.steps[0].summary, new RegExp(` · ${word}$`), state);
  }
});

test('the step\'s reply box targets the delivery its session last took, never a queued wake behind it', () => {
  const session = {
    sessionId: 'sup', seedIssue: 'LIN-1',
    loops: [
      loop('sup', { kind: 'autopilot', terminalStatus: 'done', stepState: 'done', runState: 'done', feedback: [{ message: '[done] all done', timestamp: iso(30) }] }),
      queuedWake('wake-1', 'sup'),
    ],
  };
  const html = renderSessionPage({ session, urlKey: 'ws', canReply: true, runView: view(session) }, { now: NOW, deployInfo: {}, featureFlags: {} });
  const boxes = [...html.matchAll(/data-testid="session-inline-reply"[^>]*data-loop-id="([^"]*)"[^>]*data-terminal="([^"]*)"/g)].map(m => ({ loopId: m[1], terminal: m[2] }));
  assert.deepEqual(boxes, [{ loopId: 'sup', terminal: 'true' }]);
});

test('with no stored state, the rule itself decides: a quiet worker under an ended run reads stopped, the run done', () => {
  const session = {
    sessionId: 'sup', seedIssue: 'LIN-1',
    loops: [
      loop('sup', { kind: 'autopilot', feedback: [{ message: '[done] finished', timestamp: iso(20) }] }),
      loop('quiet', { sessionId: 'sup', dispatchedAt: iso(120), resolvedAt: iso(119), feedback: [{ message: 'started', kind: 'progress', timestamp: iso(90) }] }),
      loop('busy', { sessionId: 'sup', dispatchedAt: iso(100), resolvedAt: iso(99), feedback: [{ message: '[done] built', timestamp: iso(40) }] }),
    ],
  };
  const v = view(session);
  const by = Object.fromEntries(v.steps.map(s => [s.lineageId, s.state]));
  assert.deepEqual(by, { sup: 'done', quiet: 'stopped', busy: 'done' });
  assert.equal(v.runState, 'done');
});

test('with no stored state, a worker active in the last 15 minutes keeps an ended run working', () => {
  const session = {
    sessionId: 'sup', seedIssue: 'LIN-1',
    loops: [
      loop('sup', { kind: 'autopilot', feedback: [{ message: '[done] finished', timestamp: iso(20) }] }),
      loop('active', { sessionId: 'sup', dispatchedAt: iso(30), resolvedAt: iso(29), feedback: [{ message: 'building', kind: 'progress', timestamp: iso(3) }] }),
    ],
  };
  const v = view(session);
  assert.equal(v.steps.find(s => s.lineageId === 'active').state, 'working');
  assert.equal(v.runState, 'working');
});
