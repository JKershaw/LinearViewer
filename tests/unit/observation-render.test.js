// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-866: Observation activity-log / produced-artifact fidelity (design §6.3/§6.4).
//
// public/observation.js is a native ES module (LIN-4463 piece 4). It is imported through `importWorld`
// (tests/unit/helpers/import-world.js) over the fake DOM, with the browser globals the page reads at call time
// (`escapeHtml`, `relativeTime`, and the common.js pill and bar replicas) installed on the global. The pure
// presentation helpers are read off the module namespace, without a DOM.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { importWorld } from './helpers/import-world.js';
import { loadCommonWindow } from '../fixtures/client-common.js';

// `escapeHtml` is a browser global installed by common.js (`window.escapeHtml`),
// which observation.js references bare. Supply a faithful copy on the global.
const escapeHtml = (str) => {
  if (str === undefined || str === null) return '';
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
};
// `relativeTime` is likewise a browser global (`window.relativeTime`,
// common.js) that observation.js references bare — a faithful-enough stub for
// the seams under test here (LIN-2244): it only needs to be deterministic and
// take a timestamp, never the real "3m ago" formatting.
const relativeTime = (ts) => (ts ? `stub-relative-time(${ts})` : '');
// The page loads common.js before this script, so its shared pill and bar replicas exist on the page.
const commonWindow = loadCommonWindow();
// One world for the file, as the module-level sandbox it replaces: every test reads the same page instance, and the
// world is restored when the file's tests are done.
const world = await importWorld({
  window: { addEventListener() {}, renderStatusPill: commonWindow.renderStatusPill, renderSegmentBar: commonWindow.renderSegmentBar },
  globals: { escapeHtml, relativeTime },
});
after(() => world.restore());
const page = await world.importPage('observation.js');
const { renderActivityLog, renderArtifacts, classifyArtifact, renderObjective } = page;
const { renderSummaryLine, excerptDecisionCase, DECISION_EXCERPT_CHARS } = page;
// The page's open-question set (the rulings response's openLoopIds), a module `let` of observation.js, reached through its setter.
const setOpen = (ids) => page.setOpenLoopIds(ids === null ? null : new Set(ids));
const { laneTicketWalk, ticketProgressText } = page;
const { runParkedWait } = page;
const { fillRunHead } = page;

test.describe('renderActivityLog — §6.3 burst copy', () => {
  test('drops the redundant per-burst total when a breakdown sums it', () => {
    const html = renderActivityLog({ metrics: [{ toolCount: 18, breakdown: { Edit: 13, Bash: 5 }, elapsedSeconds: 142 }] });
    assert.match(html, /Edit×13/);
    assert.match(html, /Bash×5/);
    // The chips already sum to 18 — no separate "18 tools" total chip.
    assert.doesNotMatch(html, /18 tool/);
  });

  test('empty burst reads as a quiet "no tools", never "0 tools"', () => {
    const html = renderActivityLog({ metrics: [{ toolCount: 0, elapsedSeconds: 3 }] });
    assert.match(html, /no tools/);
    assert.doesNotMatch(html, /0 tool/);
    assert.match(html, /obs-act-idle/);
  });

  test('bare count is kept when there is no breakdown to sum it', () => {
    const one = renderActivityLog({ metrics: [{ toolCount: 1 }] });
    assert.match(one, /1 tool<\/span>/);
    const many = renderActivityLog({ metrics: [{ toolCount: 7 }] });
    assert.match(many, /7 tools<\/span>/);
  });

  test('a non-tool metric (no toolCount) still falls back to its raw line', () => {
    const html = renderActivityLog({ metrics: [{ raw: 'thinking' }] });
    assert.match(html, /obs-act-raw/);
    assert.match(html, /thinking/);
    assert.doesNotMatch(html, /no tools/);
  });
});

test.describe('classifyArtifact / renderArtifacts — §6.4 typed rendering', () => {
  test('classifies a GitHub PR url as a pr with a repo #num handle', () => {
    const c = classifyArtifact({ url: 'https://github.com/JKershaw/simple-dispatcher/pull/24' });
    assert.equal(c.pr, true);
    assert.equal(c.handle, 'simple-dispatcher #24');
  });

  test('classifies a GitLab merge request url as a pr', () => {
    const c = classifyArtifact({ url: 'https://gitlab.com/group/repo/-/merge_requests/5' });
    assert.equal(c.pr, true);
    assert.equal(c.handle, 'repo #5');
  });

  test('a non-PR url is a plain link', () => {
    assert.equal(classifyArtifact({ url: 'https://example.com/logs/run-1.txt' }).pr, false);
  });

  test('renders a PR with the branch glyph + mono handle', () => {
    const html = renderArtifacts({ producedArtifacts: [{ url: 'https://github.com/JKershaw/simple-dispatcher/pull/24', label: 'PR #24' }] });
    assert.match(html, /obs-artifact-pr/);
    assert.match(html, /⎇/);
    assert.match(html, /obs-artifact-handle/);
    assert.match(html, /simple-dispatcher #24/);
  });

  test('renders a plain link with the external glyph and its label', () => {
    const html = renderArtifacts({ producedArtifacts: [{ url: 'https://example.com/log.txt', label: 'run log' }] });
    assert.match(html, /↗/);
    assert.match(html, /run log/);
    assert.doesNotMatch(html, /obs-artifact-pr/);
  });

  test('no artifacts → empty string', () => {
    assert.equal(renderArtifacts({ producedArtifacts: [] }), '');
  });
});

test.describe('renderObjective — §4 id-once (LIN-931)', () => {
  test('renders the objective when seedTitle is a real goal', () => {
    const html = renderObjective({ seedTitle: 'Ship the observation page', seedIssue: 'LIN-744' });
    assert.match(html, /obs-objective/);
    assert.match(html, /Ship the observation page/);
    assert.doesNotMatch(html, /LIN-744/);
  });

  test('drops the objective when seedTitle fell back to the seed id', () => {
    // Server-side seedTitle falls back to seedIssue (the identifier) when no
    // title exists anywhere; the objective must NOT reprint the id.
    assert.equal(renderObjective({ seedTitle: 'LIN-744', seedIssue: 'LIN-744' }), '');
  });

  test('id-equality guard is whitespace-tolerant', () => {
    assert.equal(renderObjective({ seedTitle: '  LIN-744 ', seedIssue: 'LIN-744' }), '');
  });

  test('no seedTitle → empty string (unchanged)', () => {
    assert.equal(renderObjective({ seedIssue: 'LIN-744' }), '');
    assert.equal(renderObjective({}), '');
  });

  test('escapes the objective text', () => {
    const html = renderObjective({ seedTitle: '<script>x</script>', seedIssue: 'LIN-1' });
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
  });
});

// LIN-2184 (H5, beat 4): the feed card's waiting line gains a BOUNDED excerpt
// of the case + option labels when a decision is present — never full prose
// (that's the banner's job, beat 3). Beat 2 widened the session-level
// projection so s.decision/s.decisionCase reach this consumer.
test.describe('renderSummaryLine / excerptDecisionCase — waiting card decision excerpt', () => {
  function waitingSession(overrides = {}) {
    return {
      runId: `sess-decision-${Math.random().toString(36).slice(2)}`,
      workspaceUrlKey: 'ws-a',
      stale: false,
      terminal: false,
      waiting: true,
      waitingMessage: 'need your decision',
      decision: null,
      decisionCase: [],
      ...overrides
    };
  }

  test('the excerpt is truncated at DECISION_EXCERPT_CHARS and never exceeds it', () => {
    const longCase = ['A'.repeat(DECISION_EXCERPT_CHARS + 50)];
    const excerpt = excerptDecisionCase(longCase, DECISION_EXCERPT_CHARS);
    assert.ok(excerpt.endsWith('…'), 'truncation is visible (ellipsis)');
    const withoutEllipsis = excerpt.slice(0, -1);
    assert.ok(
      withoutEllipsis.length <= DECISION_EXCERPT_CHARS,
      `excerpt body (${withoutEllipsis.length}) must not exceed the budget (${DECISION_EXCERPT_CHARS})`
    );
  });

  test('a short case under the budget renders whole, with no stray ellipsis', () => {
    const excerpt = excerptDecisionCase(['Proceed with the migration?'], DECISION_EXCERPT_CHARS);
    assert.equal(excerpt, 'Proceed with the migration?');
    assert.ok(!excerpt.includes('…'));
  });

  test('the excerpt spans multiple chunks rather than silently dropping everything after the first', () => {
    const excerpt = excerptDecisionCase(['Part one.', 'Part two.', 'Part three.'], DECISION_EXCERPT_CHARS);
    assert.match(excerpt, /Part one\./);
    assert.match(excerpt, /Part two\./);
    assert.match(excerpt, /Part three\./);
  });

  // LIN-4541: an old run's DECISION: block (history) offers no answer choices on the card, open or not: a question is
  // answered on its question record's card.
  test('an old decision\'s options are never offered as choices, even while its loop is open', () => {
    setOpen(['p']);
    const html = renderSummaryLine(waitingSession({
      producerLoopId: 'p',
      decision: { decision_id: 'd-1', options: [{ id: 'yes', label: 'Yes, proceed' }] }
    }));
    assert.ok(!html.includes('Yes, proceed'), 'an old decision offers no choice');
    assert.ok(!html.includes('obs-summary-decision-options'));
    setOpen(null);
  });

  test('renderSummaryLine: a waiting card says the question once and keeps the reply CTA', () => {
    setOpen(['p']);
    const s = waitingSession({
      producerLoopId: 'p',
      waitingMessage: '[blocked] Proceed with the migration?',
      decision: { decision_id: 'd-1', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] },
      decisionCase: ['Considered the schema diff.']
    });
    const html = renderSummaryLine(s);
    assert.match(html, /obs-summary-waiting/);
    assert.match(html, /Proceed with the migration\?/, 'the question the run asked is the sentence');
    assert.ok(!html.includes('[blocked]'), 'the runner marker is taken out at display time');
    assert.ok(!html.includes('waiting on you'), 'the pill already says waiting; the sentence does not repeat it');
    assert.ok(!html.includes('obs-summary-decision-options'), 'no answer choices (LIN-4541)');
    assert.match(html, /obs-summary-reply/);
    assert.match(html, /reply →/);
    setOpen(null);
  });

  test('renderSummaryLine: a waiting session with NO decision has no excerpt/options scaffolding', () => {
    const html = renderSummaryLine(waitingSession());
    assert.match(html, /obs-summary-waiting/);
    assert.match(html, /need your decision/);
    assert.ok(!html.includes('obs-summary-decision-excerpt'), 'no stray excerpt markup when there is no decision');
    assert.ok(!html.includes('obs-summary-decision-options'), 'no stray options markup when there is no decision');
    assert.match(html, /obs-summary-reply/, 'the existing reply CTA still renders');
  });

  test('the question and the excerpt are HTML-escaped', () => {
    const s = waitingSession({
      waitingMessage: null,
      decision: { decision_id: 'd-1', question: '<script>alert(1)</script>' },
      decisionCase: ['<img src=x onerror=alert(1)>']
    });
    const html = renderSummaryLine(s);
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
    assert.match(html, /&lt;script&gt;/);
  });

  // LIN-2184 (H5, beat 5): the ticket's V1-boundary acceptance test, feed-card
  // half (the banner half lives in render-run.test.js). A completion-path
  // decision on a non-waiting (terminal) session must render on NEITHER
  // surface — this asserts the feed card side. `renderSummaryLine`'s decision
  // summary only runs inside the SAME `if (s.waiting)` branch that already
  // guards the plain "waiting on you" line, so a non-waiting session never
  // reaches that code at all — proving beat 4 did not widen the gate.
  test('LIN-2184 V1 boundary: a completion-path decision on a non-waiting (terminal) session renders NEITHER "waiting on you" NOR any decision markup', () => {
    const s = waitingSession({
      waiting: false,
      terminal: true,
      waitingMessage: null,
      decision: { decision_id: 'd-3', question: 'Ship it?', options: [{ id: 'yes', label: 'Yes' }] },
      decisionCase: ['The migration completed cleanly.']
    });
    const html = renderSummaryLine(s);
    assert.ok(!html.includes('obs-summary-waiting'), 'no "waiting on you" line at all when the session is not waiting');
    assert.ok(!html.includes('obs-summary-decision-excerpt'), 'no excerpt markup');
    assert.ok(!html.includes('obs-summary-decision-options'), 'no options markup');
    assert.ok(!html.includes('The migration completed cleanly.'), 'the case text itself must not leak into the card anywhere');
    assert.ok(!html.includes('Ship it?'), 'the question text itself must not leak into the card anywhere');
  });
});

// LIN-2243: worker-lane ticket-walk seam. Read off `segments[]`, never the
// session-level field, because session-level telemetry is inert on this lean
// feed (same pre-existing gap as resources/model) — see routes/dashboard.js
// and its dashboard-routes.test.js precedent this ticket follows.
test.describe('laneTicketWalk / ticketProgressText (LIN-2243)', () => {
  test('laneTicketWalk finds the first run carrying a non-empty ticketWalk', () => {
    const s = { segments: [{ ticketWalk: null }, { ticketWalk: [{ identifier: 'LIN-1', state: 'done' }] }] };
    assert.deepEqual(laneTicketWalk(s), [{ identifier: 'LIN-1', state: 'done' }]);
  });

  test('laneTicketWalk returns null for a non-lane session (no run carries one)', () => {
    assert.equal(laneTicketWalk({ segments: [{ ticketWalk: null }] }), null);
    assert.equal(laneTicketWalk({ segments: [] }), null);
  });

  test('ticketProgressText says "so far", never "of M" — the wire has no planned total', () => {
    const walk = [
      { identifier: 'LIN-1', state: 'done' },
      { identifier: 'LIN-2', state: 'blocked' },
    ];
    const text = ticketProgressText(walk);
    assert.match(text, /ticket 2 so far/);
    assert.match(text, /LIN-2 blocked/);
    assert.ok(!/of \d/.test(text), 'must never claim a planned total ("of M")');
  });

  test('ticketProgressText returns empty string for an empty/absent walk', () => {
    assert.equal(ticketProgressText(null), '');
    assert.equal(ticketProgressText([]), '');
  });
});

// LIN-2244: parked-wait seam, same read-off-segments[] reasoning as ticketWalk.
test.describe('runParkedWait / renderSummaryLine parked branch (LIN-2244)', () => {
  test('runParkedWait finds the first run carrying a non-null parkedWait', () => {
    const s = { segments: [{ parkedWait: null }, { parkedWait: { since: 't1', latest: 't2' } }] };
    assert.deepEqual(runParkedWait(s), { since: 't1', latest: 't2' });
  });

  test('runParkedWait returns null when no run is currently parked', () => {
    assert.equal(runParkedWait({ segments: [{ parkedWait: null }] }), null);
    assert.equal(runParkedWait({ segments: [] }), null);
  });

  test('LIN-4558: the parked line says what the run waits on, escaped', () => {
    const s = { stale: false, waiting: false, terminal: false, segments: [{ parkedWait: { since: 't1', latest: 't2', what: 'child run LIN-9 "<b>"' } }] };
    assert.match(renderSummaryLine(s), /Waiting on child run LIN-9 &quot;&lt;b&gt;&quot; · since stub-relative-time\(t1\)/);
  });

  test('renderSummaryLine renders the parked line, distinct from "waiting on you" and "working"', () => {
    const s = { stale: false, waiting: false, terminal: false, segments: [{ parkedWait: { since: 't1', latest: 't2' } }] };
    const html = renderSummaryLine(s);
    assert.match(html, /obs-summary-parked/);
    assert.match(html, /Waiting · since stub-relative-time\(t1\)/);
    assert.ok(!html.includes('obs-summary-waiting'));
    assert.ok(!html.includes('working…'));
  });

  test('renderSummaryLine: "waiting on you" (blocked-on-a-human) wins over parked when both could apply', () => {
    const s = { stale: false, waiting: true, waitingMessage: null, terminal: false, decision: null, segments: [{ parkedWait: { since: 't1', latest: 't2' } }] };
    const html = renderSummaryLine(s);
    assert.match(html, /obs-summary-waiting/);
    assert.ok(!html.includes('obs-summary-parked'));
  });

  test('renderSummaryLine: no parked branch at all when no run is currently parked', () => {
    const s = { stale: false, waiting: false, terminal: false, statusLine: null, segments: [] };
    const html = renderSummaryLine(s);
    assert.ok(!html.includes('obs-summary-parked'));
  });
});

// Third-pass review L3 (`0cd1d40f`): the taskPosition "n of N"
// chip had ONLY ever been asserted against the JSON payload feeding it
// (tests/unit/pipeline-sessions.test.js) — no test exercised the actual
// rendered DOM `fillRunHead` produces. Mutation M21 (deleting the chip's
// render branch entirely, public/observation.js:734) passed the full unit
// suite AND CI's E2E shards, because `observation-card-order.test.js:75`
// stubs `fillRunHead` out to a no-op rather than calling the real one.
// This describe block calls the REAL `fillRunHead` against a minimal
// `li` stub (just enough of `.obs-session-head`'s `innerHTML` setter — the
// only DOM surface this function touches) and asserts the rendered markup.
test.describe('fillRunHead — budget "n of N" chip (LIN-2934, L3)', () => {
  function makeLi() {
    const head = { innerHTML: '' };
    return { querySelector: (sel) => (sel === '.obs-session-head' ? head : null), head };
  }

  function budgetSession(overrides = {}) {
    return {
      runId: 'sess-budget-1',
      workspaceUrlKey: 'ws-a',
      seedIssue: 'LIN-2934',
      seedTitle: null,
      status: 'in-progress',
      terminal: false,
      stale: false,
      waiting: false,
      waitingMessage: null,
      decision: null,
      decisionCase: [],
      statusLine: null,
      recentKind: null,
      segments: [],
      tasksTouched: ['LIN-2934'],
      model: null,
      workspaceName: null,
      runtime: null,
      lastActivity: '2026-04-11T12:00:00.000Z',
      taskPosition: null,
      ...overrides
    };
  }

  test('renders the task chip when maxTasks is declared', () => {
    const li = makeLi();
    fillRunHead(li, budgetSession({ taskPosition: { count: 3, maxTasks: 8 } }));
    assert.match(li.head.innerHTML, /<span class="obs-meta obs-meta-budget">task 3 of 8<\/span>/);
  });

  test('renders no budget chip at all when no bound is declared', () => {
    const li = makeLi();
    fillRunHead(li, budgetSession());
    assert.doesNotMatch(li.head.innerHTML, /obs-meta-budget/);
  });
});
