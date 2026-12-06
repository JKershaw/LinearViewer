// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3833 step 2: Home's In Progress rows say their state, and the section is ordered by it.
 *
 * Witnesses: the words a row says come from the task page's own model (`buildRowStates` over
 * `buildTaskPageModel`); a copy-first viewer (no sessions) gets the tracker words alone; the order is
 * needs you, running, the rest, with project order breaking ties (LIN-4103: no ready rank); the count
 * line; and the rendered row carries the words only where it has some, and only In Progress rows.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildRowStates } from '../../lib/task-page-loader.js';
import { standingOfLoops } from './helpers/question-records.js';
import { orderInProgress, buildInProgressCountParts } from '../../lib/task-board-view.js';

// The count line's text, one entry per part (the parts are joined with ' · ' where the line is shown).
const countTexts = (...args) => buildInProgressCountParts(...args).map((p) => p.text);
import { enrichLoop, deriveRunWaiting } from '../../routes/dashboard.js';
import { renderPage } from '../../lib/render.js';
import { needsAPerson } from '../../lib/task-state.js';
import { withStep } from '../fixtures/legacy-loop-step.js'; // LIN-4623: legacy per-row fixture words → the step view a run read gives

const NOW = new Date('2026-10-25T10:06:00.000Z');

function loop(over = {}) {
  return withStep({
    loopId: 'l1', lineageId: 'l1', issueIdentifier: 'LIN-50', kind: 'implementation', iteration: 1,
    source: 'history', historyStatus: 'taken', agentState: 'running',
    dispatchedAt: '2026-10-25T10:00:00.000Z', takenAt: '2026-10-25T10:01:00.000Z', resolvedAt: '2026-10-25T10:01:00.000Z',
    terminalStatus: null, terminalCompletedAt: null, wakeMarker: 'pending', waitingMessage: null,
    feedback: [], telemetry: { runtime: { ms: 1 }, metrics: [], producedArtifacts: [] }, followUpTo: null, bookkeeping: null,
    ...over
  });
}
// A waiting session whose question is an open ruling (LIN-4010: a structured decision, not a bare park).
const blocked = (over = {}) => loop({
  wakeMarker: 'blocked', waitingMessage: '[blocked] which way?',
  feedback: [{ message: '[blocked] which way?', timestamp: '2026-10-25T10:05:00.000Z' }],
  decision: { decision_id: 'd-1', question: 'Which way?' }, decisionCase: [], withdrawal: null, ...over
});
// A waiting session with no structured question: a park (LIN-4010), not a ruling.
const parkedLoop = (over = {}) => loop({
  wakeMarker: 'blocked', waitingMessage: '[blocked] waiting on the vendor',
  feedback: [{ message: '[blocked] waiting on the vendor', timestamp: '2026-10-25T10:05:00.000Z' }], ...over
});

const node = (identifier, state = 'started', children = []) => ({
  issue: { id: `id-${identifier}`, identifier, title: identifier, state: { name: state, type: state } },
  children,
  depth: 0,
});

// LIN-4538: a ruling is an open question its run asked (the loop's decision), read as the question standing.
function states({ roots, loops = {}, attemptsVisible = true }) {
  const all = Object.values(loops).flat();
  return buildRowStates({
    roots,
    loopsByIdentifier: new Map(Object.entries(loops)),
    enrichLoop,
    deriveRunWaiting,
    now: NOW,
    attemptsVisible,
    ruling: standingOfLoops(all),
  });
}

describe('LIN-3833 — the words a row says, from the task page\'s own model', () => {
  test('a running session says what runs and for how long', () => {
    const s = states({ roots: [node('LIN-50')], loops: { 'LIN-50': [loop()] } });
    assert.equal(s.get('LIN-50').words, 'Build running · 5m');
    assert.equal(s.get('LIN-50').running, true);
  });

  test('a session waiting on a person says needs you', () => {
    const s = states({ roots: [node('LIN-51')], loops: { 'LIN-51': [blocked({ issueIdentifier: 'LIN-51' })] } });
    assert.equal(s.get('LIN-51').words, 'needs you');
    assert.equal(needsAPerson(s.get('LIN-51').state), true);
  });

  test('a bare park reads parked, is not needs you, and does not count toward the count line', () => {
    const s = states({ roots: [node('LIN-57')], loops: { 'LIN-57': [parkedLoop({ issueIdentifier: 'LIN-57' })] } });
    assert.equal(s.get('LIN-57').words, 'parked');
    assert.equal(needsAPerson(s.get('LIN-57').state), false);
    assert.equal(s.get('LIN-57').tone, 'parked');
    assert.equal(s.get('LIN-57').rank, 3, 'parked ranks with the quiet rows');
  });

  test('a parent whose subtask is only parked does not say it needs you', () => {
    const child = node('LIN-59');
    const parent = node('LIN-58', 'started', [child]);
    const s = states({ roots: [parent], loops: { 'LIN-59': [parkedLoop({ issueIdentifier: 'LIN-59' })] } });
    assert.equal(needsAPerson(s.get('LIN-58').state), false);
    assert.notEqual(s.get('LIN-58').words, 'subtask needs you · Research next');
  });

  test('a parent whose subtask needs you says so, and lists that subtask (LIN-4024: one state word, the subtask named once)', () => {
    const child = node('LIN-53');
    const parent = node('LIN-52', 'started', [child]);
    const s = states({
      roots: [parent],
      loops: { 'LIN-53': [blocked({ issueIdentifier: 'LIN-53' })] },
    });
    assert.equal(s.get('LIN-53').words, 'needs you');
    // LIN-4024: the row says its state once, in the words; the subtask that needs you is not named in them.
    assert.equal(s.get('LIN-52').words, 'needs you');
    assert.equal(needsAPerson(s.get('LIN-52').state), true, 'the parent is ranked as needing you');
  });

  test('a backlog task says backlog, and a finished one says done', () => {
    const s = states({ roots: [node('LIN-54', 'backlog'), node('LIN-55', 'completed')] });
    assert.equal(s.get('LIN-54').words, 'backlog');
    assert.equal(s.get('LIN-55').words, 'done');
  });

  // LIN-4103: the guessed "Research next" is gone. A never-run task says nothing on its row (no words, no ready tone).
  test('a started task with no session says nothing: no guessed next step (LIN-4103)', () => {
    const s = states({ roots: [node('LIN-56')] });
    assert.equal(s.get('LIN-56').words, null);
    assert.equal(s.get('LIN-56').state, 'todo');
    assert.equal(s.get('LIN-56').next, undefined, 'no next field is carried on the row state');
    assert.equal(s.get('LIN-56').running, false);
  });

  test('a copy-first viewer (no sessions) gets the tracker words alone: never running, waiting or next', () => {
    const s = states({
      roots: [node('LIN-57'), node('LIN-58', 'backlog')],
      loops: { 'LIN-57': [loop({ issueIdentifier: 'LIN-57' })] },
      attemptsVisible: false,
    });
    assert.equal(s.get('LIN-57').words, null, 'a started task with a running session says nothing to a copy-first viewer');
    assert.equal(s.get('LIN-58').words, 'backlog');
  });
});

describe('LIN-4009 — each row state has its own tone', () => {
  const queuedLoop = loop({ agentState: 'queued', historyStatus: 'dispatched', takenAt: null, resolvedAt: null });
  const failedLoop = loop({
    agentState: 'failed', terminalStatus: 'failed', terminalCompletedAt: '2026-10-25T10:02:00.000Z',
    resolvedAt: '2026-10-25T10:02:00.000Z', historyStatus: 'resolved',
  });

  test('needs you, failed, running, queued and quiet are five different tones (LIN-4103: no ready tone)', () => {
    const s = states({
      roots: [node('LIN-90'), node('LIN-91'), node('LIN-92'), node('LIN-93'), node('LIN-94'), node('LIN-95', 'backlog')],
      loops: {
        'LIN-90': [blocked({ issueIdentifier: 'LIN-90' })],
        'LIN-91': [failedLoop],
        'LIN-92': [loop({ issueIdentifier: 'LIN-92' })],
        'LIN-93': [queuedLoop],
      },
    });
    assert.equal(s.get('LIN-90').tone, 'needs-you');
    assert.equal(s.get('LIN-91').tone, 'failed', 'a failed stage is failed, not needs-you');
    assert.equal(s.get('LIN-92').tone, 'running');
    assert.equal(s.get('LIN-93').tone, 'queued', 'a queued session is not running');
    assert.equal(s.get('LIN-94').tone, 'quiet', 'a never-run task is quiet: nothing is guessed as ready');
    assert.equal(s.get('LIN-95').tone, 'quiet');
  });

  test('a queued session says queued, not running (LIN-4024: running never includes queued)', () => {
    const s = states({ roots: [node('LIN-96')], loops: { 'LIN-96': [queuedLoop] } });
    assert.equal(s.get('LIN-96').words, 'Build queued');
    assert.equal(s.get('LIN-96').state, 'queued');
    assert.equal(s.get('LIN-96').running, false);
    assert.equal(s.get('LIN-96').queued, true);
  });

  test('the count line counts a running task and says nothing about a queued one (LIN-4024)', () => {
    const trees = [{ projectName: 'Alpha', roots: [node('LIN-101'), node('LIN-102')] }];
    const rowStates = states({
      roots: trees[0].roots,
      loops: { 'LIN-101': [loop({ issueIdentifier: 'LIN-101' })], 'LIN-102': [queuedLoop] },
    });
    assert.deepEqual(countTexts(trees, rowStates), ['1 running']);
    const parts = buildInProgressCountParts(trees, rowStates);
    assert.deepEqual(parts.map((p) => p.tone), ['running']);
    const html = renderPage([], trees, [], 'Test', { urlKey: 'acme', workspace: { urlKey: 'acme', provider: 'linear' }, rowStates });
    assert.match(html, /<span class="row-state" data-tone="queued" data-testid="issue-row-state">Build queued</);
    assert.doesNotMatch(html, /in-progress-count__part" data-tone="queued"/);
  });

  test('only queued sessions: the count line has no part (a queued row says queued on its own)', () => {
    const trees = [{ projectName: 'Alpha', roots: [node('LIN-103')] }];
    const rowStates = states({ roots: trees[0].roots, loops: { 'LIN-103': [queuedLoop] } });
    assert.deepEqual(countTexts(trees, rowStates), []);
  });

  test('a parent whose subtask needs you is needs-you, the same tone as its own', () => {
    const parent = node('LIN-97', 'started', [node('LIN-98')]);
    const s = states({ roots: [parent], loops: { 'LIN-98': [blocked({ issueIdentifier: 'LIN-98' })] } });
    assert.equal(s.get('LIN-97').tone, 'needs-you');
  });

  test('the rendered row carries its tone, and the count line parts carry theirs', () => {
    const trees = [{ projectName: 'Alpha', roots: [node('LIN-99'), node('LIN-100')] }];
    const rowStates = states({ roots: trees[0].roots, loops: { 'LIN-99': [blocked({ issueIdentifier: 'LIN-99' })] } });
    const html = renderPage([], trees, [], 'Test', { urlKey: 'acme', workspace: { urlKey: 'acme', provider: 'linear' }, rowStates, rulingCount: 1 });
    assert.match(html, /<span class="row-state" data-tone="needs-you" data-testid="issue-row-state">needs you</);
    assert.match(html, /<span class="in-progress-count__part" data-tone="needs-you">1 question</);
    assert.doesNotMatch(html, /in progress<\/span>/);
  });
});

describe('LIN-3833 — In Progress order and its count line', () => {
  const tree = (projectName, ...nodes) => ({ projectName, roots: nodes });

  test('needs you, then running, then the rest (LIN-4103: no ready rank); project order breaks ties', () => {
    const trees = [
      tree('Alpha', node('A-running'), node('A-idle'), node('A-blocked')),
      tree('Beta', node('B-rest', 'backlog'), node('B-idle')),
    ];
    const rowStates = states({
      roots: trees.flatMap((t) => t.roots),
      loops: {
        'A-running': [loop({ issueIdentifier: 'A-running' })],
        'A-blocked': [blocked({ issueIdentifier: 'A-blocked' })],
      },
    });
    const order = orderInProgress(trees, rowStates).map(({ node: n }) => n.issue.identifier);
    assert.deepEqual(order, ['A-blocked', 'A-running', 'A-idle', 'B-rest', 'B-idle']);
  });

  test('without row states the order is the project order, unchanged', () => {
    const trees = [tree('Alpha', node('A1'), node('A2')), tree('Beta', node('B1'))];
    assert.deepEqual(orderInProgress(trees, null).map(({ node: n }) => n.issue.identifier), ['A1', 'A2', 'B1']);
  });

  test('the count line counts the top-level rows and leaves zero parts out', () => {
    const trees = [tree('Alpha', node('A-running'), node('A-blocked'), node('A-idle'))];
    const rowStates = states({
      roots: trees[0].roots,
      loops: {
        'A-running': [loop({ issueIdentifier: 'A-running' })],
        'A-blocked': [blocked({ issueIdentifier: 'A-blocked' })],
      },
    });
    // LIN-4024: waiting on you counts rulings (passed in), running counts tasks; an idle task adds no part.
    assert.deepEqual(countTexts(trees, rowStates, { rulingCount: 1 }), ['1 question', '1 running']);
    assert.deepEqual(countTexts(trees, rowStates), ['1 running']);
    assert.deepEqual(countTexts([tree('Alpha', node('A-idle'))], states({ roots: [node('A-idle')] })), []);
    assert.deepEqual(countTexts([], new Map()), [], 'no tasks, no line');
  });
});

describe('LIN-3833 — the rendered Home In Progress section', () => {
  function homeWith(inProgressTrees, rowStates) {
    return renderPage([], inProgressTrees, [], 'Test', {
      urlKey: 'acme', workspace: { urlKey: 'acme', provider: 'linear' }, rowStates,
    });
  }

  test('a row with words renders them, and the section renders the count line', () => {
    const trees = [{ projectName: 'Alpha', roots: [node('LIN-70'), node('LIN-71')] }];
    const rowStates = states({
      roots: trees[0].roots,
      loops: { 'LIN-70': [loop({ issueIdentifier: 'LIN-70' })] },
    });
    const html = homeWith(trees, rowStates);
    // LIN-4009: the row's words carry their state tone, and the count line is the page header's summary (above
    // the In Progress section), its parts toned. Assert the text, not the markup around it.
    assert.match(html, /<span class="row-state" data-tone="running" data-testid="issue-row-state">Build running · 5m</);
    const countAt = html.indexOf('data-testid="in-progress-count"');
    assert.ok(countAt > 0 && countAt < html.indexOf('aria-label="Running and recently moved"'), 'the count line sits in the page header');
    const countText = html.slice(html.indexOf('>', countAt) + 1).split('</header>')[0].replace(/<[^>]+>/g, '').trim();
    assert.equal(countText, '1 running');
    assert.match(html, /class="in-progress-count__part" data-tone="running">1 running</);
  });

  test('a row with nothing to say renders no words span', () => {
    const trees = [{ projectName: 'Alpha', roots: [node('LIN-72', 'started')] }];
    const rowStates = new Map([['LIN-72', { words: null, rank: 3, running: false, next: null }]]);
    const html = homeWith(trees, rowStates);
    assert.equal(/data-testid="issue-row-state"/.test(html), false);
  });

  test('without row states the page carries no words and no count line (other callers unchanged)', () => {
    const html = homeWith([{ projectName: 'Alpha', roots: [node('LIN-73')] }], null);
    assert.equal(/issue-row-state|in-progress-count/.test(html), false);
  });
});
