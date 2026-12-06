// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4114 witness 16 (the part the unit layer can see): Waiting on you is drawn for the owner only. A member's (or a
 * keyless owner's) Home page carries no section and no ruling text. The leak through /api/home-rows is covered by the
 * rows being empty when run controls are off (lin-4114-home-waiting: the GUARD for no sessions).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import '../../lib/providers/linear/index.js';
import { renderPage } from '../../lib/render.js';

const WAITING_ROW = {
  decision: { decision_id: 'd-LIN-1', question: 'Which for LIN-1 — a ruling a member must not see?' },
  decisionCase: [],
  anchor: { loopId: null, issueId: 'id-LIN-1', issueIdentifier: 'LIN-1', issueTitle: 'Ruled task', workspaceUrlKey: 'ws', taskDecisionId: 'td-LIN-1' },
  disposition: 'task-bound',
  effect: 'record',
  canReply: true,
};
// LIN-4538: the owner's open question is the card the section draws (lib/open-questions.js row); the standing rows are the same question.
const OPEN_QUESTION = {
  questionId: 'q-LIN-1', asks: 'Which for LIN-1 — a ruling a member must not see?', options: ['a', 'b'], recommended: 'a', ifUnanswered: null,
  taskId: 'task-LIN-1', ticket: 'LIN-1', runId: 'r-LIN-1', askedAt: '2026-10-30T10:05:00.000Z', state: 'gone', reason: 'no-session', interactive: true,
};
const homeView = {
  inProgressTrees: [], trees: [], upNext: [], recent: { nodes: [], remaining: 0 },
  waiting: { rows: [WAITING_ROW], ids: ['LIN-1'], contextIds: [], questions: [OPEN_QUESTION] },
};

function homeHtml(featureFlags) {
  return renderPage([], [], [], 'Org', { urlKey: 'ws', workspaces: [], featureFlags, homeView, rulingCount: 1 });
}

describe('LIN-4114 witness 16: Waiting on you is owner only', () => {
  test('the owner (run controls on) gets the section, with the card and its task line', () => {
    const html = homeHtml({ owner: true, runControls: true });
    assert.match(html, /data-testid="waiting-on-you"/);
    // LIN-4549: the card draws its own task line (Home's waitingTaskLine is gone).
    assert.match(html, /data-testid="question-record-card-task"/);
    assert.match(html, /data-testid="question-record-card"/);
    assert.match(html, /Which for LIN-1/);
  });

  test('a member (no run controls) gets no section, no card and no ruling text', () => {
    const html = homeHtml({});
    assert.doesNotMatch(html, /data-testid="waiting-on-you"/);
    assert.doesNotMatch(html, /data-testid="question-record-card"/);
    assert.doesNotMatch(html, /Which for LIN-1/, 'the ruling text does not reach a member');
  });

  test('a viewer with run controls explicitly off and no owner bit gets no section either', () => {
    const html = homeHtml({ runControls: false });
    assert.doesNotMatch(html, /data-testid="waiting-on-you"/);
  });

  // LIN-4735: Waiting on you is the owner's whatever their keys, as the rail's questions count that links to it is.
  test('a keyless owner (owner, run controls off) gets the section, with the card', () => {
    const html = homeHtml({ owner: true, runControls: false, runSetup: true });
    assert.match(html, /data-testid="waiting-on-you"/);
    assert.match(html, /Which for LIN-1/);
  });
});

// LIN-4242: an owner with zero rulings gets the section drawn hidden and empty, and the count line's wrapper drawn hidden,
// so a ruling raised after load has both to land in. The live refresh (public/app.js) un-hides them; nothing is removed.
describe('LIN-4242 / LIN-4709: the owner with zero rulings gets an empty, minimised section and a hidden count-line wrapper', () => {
  const emptyView = {
    inProgressTrees: [], trees: [], upNext: [], recent: { nodes: [], remaining: 0 },
    waiting: { rows: [], ids: [], contextIds: [] },
  };
  const emptyHtml = (owner) => renderPage([], [], [], 'Org', { urlKey: 'ws', workspaces: [], featureFlags: { owner, runControls: owner }, homeView: emptyView, rulingCount: 0 });

  // LIN-4709 reverses LIN-4242's empty hide on purpose: the owner's empty section is drawn, black (`data-state="clear"`) and minimised.
  test('the owner: the section is present, minimised, and has no card; the count-line wrapper is present and hidden', () => {
    // Witness: hide the section at zero again, or drop the `keepWrapper` argument, and one of these fails.
    const html = emptyHtml(true);
    assert.match(html, /<div class="waiting-section" role="region" aria-label="Waiting on you" data-testid="waiting-on-you"[^>]*data-state="clear"/);
    assert.match(html, /class="waiting-body hidden"/);
    assert.match(html, /data-testid="waiting-body"/);
    assert.doesNotMatch(html, /session-question-card/);
    assert.match(html, /<span data-testid="in-progress-count" class="hidden"><\/span>/);
  });

  test('a member gets neither the section nor the count-line wrapper', () => {
    const html = emptyHtml(false);
    assert.doesNotMatch(html, /data-testid="waiting-on-you"/);
    assert.doesNotMatch(html, /data-testid="in-progress-count"/);
  });
});
