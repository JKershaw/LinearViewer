// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4620 — the Dispatch page's history rows draw the step state (the step as shown in its run) with its STATE_WORDS
 * word, and a finished run shows nothing as working: a quiet worker under a finished run (stepState `stopped`, while
 * its own word still reads `taken`) draws the closed look, says `stopped`, and is not followed live.
 *
 * The page module over the fake DOM (tests/unit/helpers/import-world.js), as lin-2122-history-outcome-pill does. A row
 * without `stepState` (a server that predates it) draws by its outcome word exactly as before; that suite pins it.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4620-dispatch-page-state.test.js
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { importWorld } from './helpers/import-world.js';
import { STEP_STATE_WORDS } from '../../lib/step-state.js';

let world = null;
afterEach(() => { if (world) world.restore(); world = null; });

async function loadPage() {
  world = importWorld({
    window: {
      escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      relativeTime: () => 'just now',
      taskPageHref: () => null,
      addEventListener() {},
    },
  });
  return world.importPage('dispatch.js');
}

async function rowOf(item) {
  const page = await loadPage();
  const container = world.document.createElement('div');
  world.document.body.appendChild(container);
  page.renderDispatchHistoryList(container, [{ id: 'r', status: 'taken', promptName: 'p', issueIdentifier: 'LIN-1', dispatchedAt: '2026-11-30T10:00:00.000Z', ...item }], 1, 0, 'acme');
  return container.innerHTML;
}
const view = (stepState) => ({ stepState, stepWords: STEP_STATE_WORDS[stepState] });

describe('the history row draws the step state with its STATE_WORDS word (LIN-4620)', () => {
  test('a working step: in-progress, says working, followed live', async () => {
    const html = await rowOf({ outcome: 'taken', ...view('working') });
    assert.match(html, /status-pill--in-progress/);
    assert.match(html, /status-pill__label">working</);
    assert.match(html, /data-live="true"/);
    assert.match(html, /data-status="taken"/, 'the outcome hook is unchanged');
  });

  test('a quiet worker under a finished run (stopped, own word taken): the closed look, says stopped, not live', async () => {
    const html = await rowOf({ outcome: 'taken', ...view('stopped') });
    assert.match(html, /status-pill--backlog/);
    assert.doesNotMatch(html, /status-pill--in-progress/);
    assert.match(html, /status-pill__label">stopped</);
    assert.match(html, /data-live="false"/);
  });

  test('a done step is the green pill and says done; waiting on you is held, not live', async () => {
    assert.match(await rowOf({ outcome: 'done', ...view('done') }), /status-pill--done[\s\S]*label">done</);
    const waiting = await rowOf({ outcome: 'blocked', ...view('waiting') });
    assert.match(waiting, /label">needs you</);
    assert.match(waiting, /data-live="false"/);
  });

  test('an aborted step keeps the red look and says stopped', async () => {
    const html = await rowOf({ outcome: 'aborted', ...view('stopped') });
    assert.match(html, /status-pill--failed/);
    assert.match(html, /label">stopped</);
  });

  test('every state has a pill and a word', async () => {
    const page = await loadPage();
    for (const [state, word] of Object.entries(STEP_STATE_WORDS)) {
      assert.ok(page.historyStatePill(state, 'taken').state, `${state} has a look`);
      assert.ok(word, `${state} has a word`);
    }
    assert.equal(page.historyRowLive('taken', 'parked'), true);
    assert.equal(page.historyRowLive('taken', 'stopped'), false);
    assert.equal(page.historyRowLive('taken', undefined), true, 'no step state: the outcome word decides, as before');
  });
});
