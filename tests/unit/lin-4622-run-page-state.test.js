/**
 * LIN-4622 (P3 of LIN-4617): the run page reads the step-state rule. Pure witnesses over hand-built run reads (loops
 * carrying the step view a run read gives them), for what the agreement fixture does not reach:
 *
 *   - a step's state is its TAKEN deliveries' stored state: a wake still queued in a done step leaves it done, and a step
 *     of queued deliveries only reads queued;
 *   - the step's words come from STATE_WORDS, and the view carries the run's state;
 *   - a step's one reply box targets the delivery its session last picked up, never a queued wake behind it;
 *   - a loop with no stored state (a session built by hand) is read through the rule's single-delivery form
 *     (`stepStateOfLoop`) and the run rule (`deriveRunState`), so a quiet worker under an ended run reads stopped there too.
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
      loop('sup', { kind: 'autopilot', terminalStatus: 'done', feedback: [{ message: '[done] finished', timestamp: iso(20) }] }),
      loop('quiet', { sessionId: 'sup', dispatchedAt: iso(120), resolvedAt: iso(119), feedback: [{ message: 'started', kind: 'progress', timestamp: iso(90) }] }),
      loop('busy', { sessionId: 'sup', dispatchedAt: iso(100), resolvedAt: iso(99), terminalStatus: 'done', feedback: [{ message: '[done] built', timestamp: iso(40) }] }),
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
      loop('sup', { kind: 'autopilot', terminalStatus: 'done', feedback: [{ message: '[done] finished', timestamp: iso(20) }] }),
      loop('active', { sessionId: 'sup', dispatchedAt: iso(30), resolvedAt: iso(29), feedback: [{ message: 'building', kind: 'progress', timestamp: iso(3) }] }),
    ],
  };
  const v = view(session);
  assert.equal(v.steps.find(s => s.lineageId === 'active').state, 'working');
  assert.equal(v.runState, 'working');
});

// The step's end and last activity arrive from the store as stored (Dates). A loop carries every time as an ISO string,
// so the task page's `Date.parse` arithmetic keeps its milliseconds: a stage that ended within a second of its start still
// says how long it took (found by tests/e2e/task-page.spec.js on LIN-4622's first cut).
test('a loop read with steps carries the step\'s times as ISO strings; a sub-second stage still has a duration', async () => {
  const { seededStore } = await import('../fixtures/dispatch-list-store.js');
  const { getLoopsForIssue } = await import('../../lib/pipeline-loops.js');
  const { buildTaskPageModel } = await import('../../lib/task-page-loader.js');
  const { enrichLoop } = await import('../../lib/run-loop-state.js');
  const { deriveSessionWaiting } = await import('../../routes/dashboard-session-state.js');
  const t0 = Date.now() - 60_000;
  const dispatchStore = await seededStore({ urlKey: 'ws', history: [{
    id: 'plan-1', status: 'taken', kind: 'plan', promptName: 'plan', issueIdentifier: 'LIN-1', target: 'cli', rootItemId: 'plan-1',
    dispatchedAt: new Date(t0), resolvedAt: new Date(t0 + 10), feedback: [{ message: '[done] planned', timestamp: new Date(t0 + 400) }],
  }] });
  const loops = await getLoopsForIssue('ws', 'LIN-1', { dispatchStore, agentStatusStore: { listStatus: async () => ({ items: [] }) }, horizon: 'all', noPrompt: true, steps: true });
  assert.equal(loops[0].stepState, 'done');
  assert.equal(typeof loops[0].stepCompletedAt, 'string');
  assert.equal(loops[0].stepCompletedAt, new Date(t0 + 400).toISOString());
  assert.equal(typeof loops[0].stepLastActivityAt, 'string');
  const model = buildTaskPageModel({ identifier: 'LIN-1', loops, enrichLoop, deriveSessionWaiting, now: new Date() });
  assert.equal(model.stages[0].state, 'done');
  assert.equal(model.stages[0].durationMs, 390);
});

// finding-ea12208b: a queued delivery is not working, so its row never says "in progress" with a running clock. It says
// its step state's word (STATE_WORDS.queued); "in progress" stays for a step whose session has taken it.
test('a finished run\'s queued wake row says "queued", never the "in progress" elapsed chip (LIN-4622, finding-ea12208b)', () => {
  const session = {
    sessionId: 'sup', seedIssue: 'LIN-1',
    loops: [
      loop('sup', { kind: 'autopilot', terminalStatus: 'done', terminalCompletedAt: iso(30), stepState: 'done', runState: 'done', stepCompletedAt: iso(30), feedback: [{ message: '[done] all done', timestamp: iso(30) }] }),
      queuedWake('wake-1', 'sup'),
    ],
  };
  const html = renderSessionPage({ session, urlKey: 'ws', canReply: true, runView: view(session) }, { now: NOW, deployInfo: {}, featureFlags: {} });
  const wakeRow = html.slice(html.indexOf('data-loop-id="wake-1"'));
  assert.ok(html.includes('data-loop-id="wake-1"'), 'the queued wake has its row');
  assert.doesNotMatch(html, /data-testid="session-run-elapsed"/, 'no row of a finished run carries the running clock');
  assert.match(wakeRow, new RegExp(`data-testid="session-run-queued"[^>]*>${STATE_WORDS.queued}<`), 'the queued row says its STATE_WORDS word');
});

test('a working row keeps the "in progress" elapsed chip (LIN-4622, finding-ea12208b)', () => {
  const session = { sessionId: 'w', seedIssue: 'LIN-1', loops: [loop('w', { stepState: 'working', runState: 'working', stepLastActivityAt: iso(1) })] };
  const html = renderSessionPage({ session, urlKey: 'ws', runView: view(session) }, { now: NOW, deployInfo: {}, featureFlags: {} });
  assert.match(html, /data-testid="session-run-elapsed"[^>]*>in progress</);
});

// finding-8dfdc4b3 (a3): the run row's pill reads the step view a run read gives the loop, never the per-row facts beside
// it. A loop whose step the run shows stopped (a quiet worker under a finished run) still carries what the loop builder
// read off its own row: an agent state of running and no end marker. The pill says stopped, in STATE_WORDS.
test('a run row whose step reads stopped says "stopped", whatever its own row\'s facts say (LIN-4622, finding-8dfdc4b3 a3)', async () => {
  const { renderRunStatusPill, runStatusMeta } = await import('../../lib/render-run-steps.js');
  const quiet = loop('w', { agentState: 'running', terminalStatus: null, wakeMarker: null, bookkeeping: null, stepState: 'stopped', stepWords: STATE_WORDS.stopped, stepStatus: 'taken', runState: 'done' });
  assert.equal(runStatusMeta(quiet).label, STATE_WORDS.stopped);
  assert.match(renderRunStatusPill(quiet), new RegExp(`data-testid="session-run-status"><span class="status-pill__dot" aria-hidden="true"></span>${STATE_WORDS.stopped}</span>`));
  const session = { sessionId: 'sup', seedIssue: 'LIN-1', loops: [loop('sup', { kind: 'autopilot', terminalStatus: 'done', stepState: 'done', runState: 'done', stepCompletedAt: iso(30) }), { ...quiet, sessionId: 'sup' }] };
  const html = renderSessionPage({ session, urlKey: 'ws', runView: view(session) }, { now: NOW, deployInfo: {}, featureFlags: {} });
  const row = html.slice(html.indexOf('data-loop-id="w"'));
  assert.match(row, new RegExp(`data-testid="session-run-status">[^]*?${STATE_WORDS.stopped}</span>`), 'the row on the page says stopped');
  assert.doesNotMatch(row.slice(0, row.indexOf('</li>')), new RegExp(`data-testid="session-run-status">(?:(?!</span></span>)[^])*${STATE_WORDS.working}`), 'never working');
});
