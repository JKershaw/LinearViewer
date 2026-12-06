// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4616 — a parent's subtasks in plain view, with a done-of-total line, on the task page and Home's opened task.
 *
 * Pinned here:
 *   - the one counting rule (`subtaskProgress`, lib/task-state.js): a subtask closed without being done (canceled,
 *     duplicate) is left out of the list and the count, and the rows come out in identifier order; "all done" agrees with `hasOpenSubtask`;
 *   - the one renderer (`renderTaskSubtasks`, lib/render-task-page.js): its words, its cap ("of 100+"), nothing for a
 *     task with no subtasks, and the SAME HTML for one parent read two ways (the tracker read keeps a cancelled child, the
 *     held set drops it and keeps a duplicate one);
 *   - the task page: the section sits outside the closed details fold, after the run area and before Records, once;
 *   - the loader: the tracker's `childrenCapped` reaches the model, and the state read hands back the held node's
 *     full list of direct children;
 *   - the task page's poll repaints the section from `subtasksHtml`, and an incomplete or empty reply keeps the paint.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4616-subtask-progress.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { subtaskProgress, hasOpenSubtask } from '../../lib/task-state.js';
import { renderTaskSubtasks, renderTaskPage } from '../../lib/render-task-page.js';
import { buildTaskPageModel, createTaskPageLoader } from '../../lib/task-page-loader.js';
import { enrichLoop, deriveRunWaiting } from '../../routes/dashboard.js';
import { heldTaskFacts, heldLoaderDeps } from '../fixtures/held-task-facts.js';
import { fireDOMContentLoaded } from './helpers/client-world.js';
import { pageWorld } from './helpers/task-page-world.js';
import { bodyOf } from './helpers/task-page-body.js';
import { NOW, PAGE_OPTIONS } from './helpers/task-page-loop.js';

const UUID = '11111111-2222-3333-4444-555555555555';
const sub = (n, type, name = type) => ({ identifier: `LIN-${n}`, title: `Child ${n}`, state: { name, type } });

describe('subtaskProgress: the one counting rule', () => {
  test('mixed children: done counts completed; canceled and duplicate are left out', () => {
    const children = [sub(1, 'completed'), sub(2, 'started'), sub(3, 'unstarted'), sub(4, 'canceled'), sub(5, 'duplicate'), sub(6, 'completed'), sub(7, 'backlog')];
    const p = subtaskProgress(children);
    assert.deepEqual(p.shown.map((c) => c.identifier), ['LIN-1', 'LIN-2', 'LIN-3', 'LIN-6', 'LIN-7']);
    assert.equal(p.done, 2);
    assert.equal(p.total, 5);
  });

  test('shown is a sorted copy: identifier order whatever order the reader hands the children over in', () => {
    const input = [sub(10, 'started'), sub(2, 'completed'), sub(1, 'unstarted')];
    const before = input.map((c) => c.identifier);
    assert.deepEqual(subtaskProgress(input).shown.map((c) => c.identifier), ['LIN-1', 'LIN-2', 'LIN-10'], 'numeric, not lexical');
    assert.deepEqual(input.map((c) => c.identifier), before, 'the input list is not reordered');
  });

  test('a Swipe summary\'s `stateType` reads the same as a tracker issue\'s `state.type`', () => {
    const p = subtaskProgress([{ identifier: 'A', stateType: 'completed' }, { identifier: 'B', stateType: 'canceled' }, { identifier: 'C', stateType: 'started' }]);
    assert.deepEqual({ done: p.done, total: p.total }, { done: 1, total: 2 });
  });

  test('an empty, null or undefined list counts nothing', () => {
    for (const list of [[], null, undefined]) {
      assert.deepEqual(subtaskProgress(list), { shown: [], done: 0, total: 0 });
    }
  });

  test('property: "all done" (done === total > 0) exactly when hasOpenSubtask(shown) is false and something is shown', () => {
    const TYPES = ['completed', 'started', 'unstarted', 'backlog', 'triage', 'canceled', 'duplicate', undefined];
    // A small deterministic generator (no Math.random: the run is the same every time).
    let seed = 4616;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 2000; i++) {
      const list = Array.from({ length: next() % 7 }, (_, j) => ({ identifier: `X-${j}`, state: { type: TYPES[next() % TYPES.length] } }));
      const p = subtaskProgress(list);
      const allDone = p.total > 0 && p.done === p.total;
      assert.equal(allDone, p.shown.length > 0 && !hasOpenSubtask(p.shown), JSON.stringify(list));
    }
  });
});

describe('renderTaskSubtasks: the one renderer', () => {
  const words = (html) => (html.match(/data-testid="task-subtasks-progress">([^<]*)</) || [])[1];

  test('the line says done of total; a cancelled subtask is in neither the line nor the list', () => {
    const html = renderTaskSubtasks([sub(1, 'completed', 'Done'), sub(2, 'started', 'In Progress'), sub(3, 'canceled', 'Canceled')], { urlKey: 'acme', source: 'linear' });
    assert.equal(words(html), '1 of 2 subtasks done');
    assert.match(html, /data-done="1" data-total="2"/);
    assert.doesNotMatch(html, /LIN-3/);
    // Each row: the state glyph, the identifier linked to its own task page (with the source), the title, the state word.
    assert.match(html, /<span class="task-ref-glyph" aria-hidden="true">✓<\/span> <a class="task-ref-ident" data-testid="task-page-subtasks-link" href="\/workspace\/acme\/task\/LIN-1\?source=linear">LIN-1<\/a> <span class="task-ref-title">Child 1<\/span> <span class="task-ref-state">Done<\/span>/);
  });

  test('every live subtask completed reads "M of M"; one subtask is singular', () => {
    assert.equal(words(renderTaskSubtasks([sub(1, 'completed'), sub(2, 'completed')])), '2 of 2 subtasks done');
    assert.equal(words(renderTaskSubtasks([sub(1, 'unstarted')])), '0 of 1 subtask done');
  });

  test('every subtask cancelled draws nothing, as the held set (which never holds a cancelled issue) would', () => {
    assert.equal(renderTaskSubtasks([sub(1, 'canceled'), sub(2, 'duplicate')]), '');
  });

  test('no subtasks at all draws nothing (a GitHub task has none)', () => {
    assert.equal(renderTaskSubtasks([]), '');
    assert.equal(renderTaskSubtasks(null), '');
    assert.equal(renderTaskSubtasks(undefined), '');
  });

  test('a capped tracker read says the total is a floor: "of 100+"', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => sub(1000 + i, i < 40 ? 'completed' : 'started'));
    assert.equal(words(renderTaskSubtasks(hundred, { capped: true })), '40 of 100+ subtasks done');
    assert.equal(words(renderTaskSubtasks(hundred, { capped: false })), '40 of 100 subtasks done');
  });

  test('agreement: one parent read as a tracker read and as a held node draws the same HTML', () => {
    const live = [sub(1, 'completed', 'Done'), sub(2, 'started', 'In Progress'), sub(3, 'unstarted', 'Todo')];
    const duplicate = { id: 'x', identifier: 'LIN-5', title: 'Child 5', state: { name: 'Duplicate', type: 'duplicate' }, parent: { id: UUID } };
    // The tracker read keeps cancelled and duplicate children; the held set drops `canceled` (LIN-769) but keeps
    // `duplicate`. Found by this ticket's E2E: a line naming the cancelled count read differently on Home.
    const trackerRead = [...live, sub(4, 'canceled', 'Canceled'), duplicate];
    const heldNode = [...live, duplicate];
    const opts = { urlKey: 'acme', source: 'linear' };
    assert.equal(renderTaskSubtasks(trackerRead, opts), renderTaskSubtasks(heldNode, opts));
    assert.equal(renderTaskSubtasks(trackerRead, opts), renderTaskSubtasks(live, opts));
  });

  test('agreement on order: a tracker read in state order and a held node in identifier order draw the same rows', () => {
    const [c1, c2, c3] = [sub(1, 'completed', 'Done'), sub(2, 'started', 'In Progress'), sub(3, 'unstarted', 'Todo')];
    const opts = { urlKey: 'acme', source: 'linear' };
    const byState = renderTaskSubtasks([c2, c3, c1], opts); // the tracker read: started first, completed last
    const byIdentifier = renderTaskSubtasks([c1, c2, c3], opts); // the held set: identifier order
    assert.equal(byState, byIdentifier);
    const order = [...byState.matchAll(/data-testid="task-page-subtasks-link"[^>]*>(LIN-\d+)</g)].map((m) => m[1]);
    assert.deepEqual(order, ['LIN-1', 'LIN-2', 'LIN-3']);
  });

  test('titles are escaped', () => {
    const html = renderTaskSubtasks([{ identifier: 'LIN-9', title: '<img src=x onerror=alert(1)>', state: { name: 'Todo', type: 'unstarted' } }]);
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
  });
});

/** A page model with a tracker read whose children are `children` (the page load's own read). */
function modelWith(children, { childrenCapped = false } = {}) {
  const ctx = {
    issue: { id: UUID, identifier: 'LIN-50', title: 'Parent', url: null, state: { name: 'In Progress', type: 'started' }, labels: [], blockedBy: [] },
    parent: null, children, comments: [], childrenCapped,
  };
  return buildTaskPageModel({ identifier: 'LIN-50', loops: [], ctx, issueId: UUID, enrichLoop, deriveRunWaiting, now: NOW });
}

const page = (m, viewer = 'owner') => bodyOf(renderTaskPage(m, { viewer, urlKey: 'acme', binding: { source: 'linear' }, stateUrl: '/workspace/acme/api/task/LIN-50/state', now: NOW, pageOptions: PAGE_OPTIONS }));

describe('the task page: subtasks in plain view', () => {
  test('the section is outside the closed details fold, drawn once, with the line and a row per live subtask', () => {
    const body = page(modelWith([sub(51, 'completed', 'Done'), sub(52, 'started', 'In Progress')]));
    const section = body.match(/<section class="section sess-section task-subtasks-section" data-testid="task-page-subtasks-section">.*?<\/section>/s);
    assert.ok(section, 'the subtasks section is drawn');
    assert.match(section[0], /1 of 2 subtasks done/);
    assert.equal((body.match(/data-testid="task-page-subtasks"/g) || []).length, 1, 'one list, not a second copy in the fold');
    const details = body.match(/<details[^>]*data-testid="task-page-details".*?<\/details>/s)[0];
    assert.doesNotMatch(details, /task-page-subtasks/, 'the details fold no longer lists subtasks');
    assert.doesNotMatch(details, /subtasks/, 'nor names them in its summary');
  });

  test('it sits after the run area and before the stages; a guest sees it too', () => {
    const m = modelWith([sub(51, 'unstarted', 'Todo')]);
    for (const viewer of ['owner', 'guest']) {
      const body = page(m, viewer);
      const at = (testid) => body.indexOf(`data-testid="${testid}"`);
      assert.ok(at('task-page-next') >= 0 && at('task-page-next') < at('task-page-subtasks-section'), `${viewer}: after the next line`);
      assert.ok(at('task-page-subtasks-section') < body.indexOf('task-stages'), `${viewer}: before the stages`);
    }
  });

  test('a task with no subtasks draws no section', () => {
    assert.doesNotMatch(page(modelWith([])), /task-subtasks/);
  });

  test('the tracker\'s cap reaches the line', () => {
    const many = Array.from({ length: 100 }, (_, i) => sub(2000 + i, 'started'));
    assert.match(page(modelWith(many, { childrenCapped: true })), /0 of 100\+ subtasks done/);
  });
});

describe('the loader carries what the section reads', () => {
  test('the page load: `childrenCapped` becomes `tracker.subtasksCapped`', () => {
    assert.equal(modelWith([sub(1, 'started')], { childrenCapped: true }).tracker.subtasksCapped, true);
    assert.equal(modelWith([sub(1, 'started')]).tracker.subtasksCapped, false);
  });

  test('the state read hands back the held node\'s full list of direct children, completed and duplicate included', async () => {
    const parent = { id: UUID, identifier: 'LIN-50', title: 'Parent', state: { name: 'In Progress', type: 'started' } };
    const child = (n, type) => ({ id: `c-${n}`, identifier: `LIN-${n}`, title: `Child ${n}`, state: { name: type, type }, parent: { id: UUID } });
    const grandchild = { id: 'g-1', identifier: 'LIN-90', title: 'Grandchild', state: { name: 'Todo', type: 'unstarted' }, parent: { id: 'c-61' } };
    const issues = [parent, child(61, 'completed'), child(62, 'started'), child(63, 'duplicate'), grandchild];
    const loader = createTaskPageLoader({
      dispatchStore: {}, agentStatusStore: {}, enrichLoop, deriveRunWaiting,
      getLoopsForIssue: async () => [], getLoopsForIssues: async () => [], now: () => NOW,
      ...heldLoaderDeps(heldTaskFacts({ issues, now: NOW })),
    });
    const complete = await loader.loadTaskState({ urlKey: 'acme', identifier: 'LIN-50', issueId: UUID });
    assert.deepEqual(complete.subtasks.map((c) => c.identifier), ['LIN-61', 'LIN-62', 'LIN-63'], 'direct children only, every state');
    const missing = await loader.loadTaskState({ urlKey: 'acme', identifier: 'LIN-77', issueId: null });
    assert.equal(missing.incomplete, 'task-missing');
    assert.equal(missing.subtasks, null, 'an incomplete read carries no list');
  });
});

describe('the task page\'s poll repaints the section (public/task-page.js)', () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const STATE_URL = '/workspace/acme/api/task/LIN-50/state?issueId=abc';

  async function loadPage(t, replies) {
    const timers = [];
    const queue = [...replies];
    const { document: doc } = await pageWorld(t, {
      timers,
      window: { api: async (url) => { if (url === STATE_URL) return queue.shift(); throw new Error('unexpected url ' + url); } },
    });
    const m = modelWith([sub(51, 'started', 'In Progress'), sub(52, 'unstarted', 'Todo')]);
    doc.body.innerHTML = bodyOf(renderTaskPage(m, { viewer: 'owner', urlKey: 'acme', binding: { source: 'linear' }, stateUrl: STATE_URL, now: NOW, pageOptions: PAGE_OPTIONS }));
    await fireDOMContentLoaded(doc);
    const mount = doc.querySelector('[data-testid="task-page-subtasks-mount"]');
    return { mount, async pollOnce() { timers.shift().fn(); await settle(); await settle(); } };
  }

  const moved = renderTaskSubtasks([sub(51, 'completed', 'Done'), sub(52, 'unstarted', 'Todo')], { urlKey: 'acme', source: 'linear' });

  test('a complete reply whose subtask finished moves the count without a reload', async (t) => {
    const p = await loadPage(t, [{ status: 'idle', live: false, headerHtml: '', trackHtml: '', subtasksHtml: moved }]);
    assert.match(p.mount.innerHTML, /0 of 2 subtasks done/);
    await p.pollOnce();
    assert.match(p.mount.innerHTML, /1 of 2 subtasks done/);
  });

  test('an incomplete reply, or one with no subtasks block, keeps what was painted', async (t) => {
    const p = await loadPage(t, [
      { incomplete: 'cold', trackHtml: '' },
      { status: 'idle', live: false, headerHtml: '', trackHtml: '', subtasksHtml: '' },
      { status: 'idle', live: false, headerHtml: '', trackHtml: '' },
    ]);
    const before = p.mount.innerHTML;
    for (let i = 0; i < 3; i++) {
      await p.pollOnce();
      assert.equal(p.mount.innerHTML, before, `reply ${i + 1} keeps the first paint`);
    }
  });
});
