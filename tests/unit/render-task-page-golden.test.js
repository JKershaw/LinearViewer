// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3329 — owner golden for the task page (`lib/render-task-page.js`).
 *
 * Byte-parity over fixed models built by the real `buildTaskPageModel` (so the
 * golden covers the model → HTML path, not a hand-written model): a running
 * task with a blocked row, a repeated review and a superseded run; a finished
 * task; and a task with no sessions. There is no stored-only page (John's
 * no-fallback decision): the loader refuses before anything renders. Regenerate deliberately
 * with `UPDATE_RENDER_TASK_PAGE_GOLDEN=1 node --test tests/unit/render-task-page-golden.test.js`
 * and say why in the commit — never by widening an assertion.
 *
 * LIN-4563 (LIN-4342 piece 2): the page moved onto the frame. The golden changed only in its chrome (the rail, the h1,
 * the way back, the footer, `<main>` becoming the frame's); its body, the sections from the answer to the share slot and
 * the container's attributes, was compared byte for byte with the golden before the move and is identical in every case.
 * `bodyOf` is that body: the viewer checks below compare bodies, since an owner's page sits in the rail's frame and a
 * guest's in the public frame.
 *
 * LIN-4622 (P3 of LIN-4617): a session's state is its step's, from the step-state rule (lib/task-page-loader.js
 * `attemptStateOf`; these hand-built loops carry no step view, so `stepStatesOfLoops` reads them as a run read groups
 * them), and every state word comes from STATE_WORDS. Re-recorded; only these lines moved:
 *   - every "running" stage state, session line and details count → "working" (the step's word);
 *   - lin-3351's aborted attempt and its details count: "aborted" → "stopped" (every way of stopping is stopped);
 *   - running-blocked-repeat's impl-2, whose reply (impl-3) took it over: `data-state` "continued" → "done" (it reads its
 *     step's state; the word was already "done"), and its time 13:00 (the reply's dispatch) → 13:30 (the step's end: the
 *     reply's `[done]`).
 *
 * Also pinned here:
 *   - the page order (answer → stages → pull request → docs → details → share; LIN-4537 retired brief/recap);
 *   - `renderOwnerControls` is the ONLY owner/guest difference: owner HTML with
 *     its two fragments removed is byte-identical to the guest HTML;
 *   - every in-Harbour href goes through `harbourHref` (carries the source kind),
 *     the same for every viewer.
 */
import { FINDINGS_NONE } from '../../lib/close-out-findings.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderTaskPage, renderOwnerControls, renderTaskTrack, renderTaskStatus, harbourHref, renderNextLine } from '../../lib/render-task-page.js';
import { buildPromptOpts } from '../../lib/render-prompt-opts.js';
import { renderCloseOutBox } from '../../lib/render-run-evidence.js';
import { buildTaskPageModel } from '../../lib/task-page-loader.js';
import { gatherTaskStates } from '../../lib/home-row-states.js';
import { enrichLoop, deriveRunWaiting } from '../../routes/dashboard.js';
import { standingOfLoops } from './helpers/question-records.js';
import { buildRunEvidence } from '../../lib/run-evidence.js';
import { CLOSE_OUT_STATUS, deriveCloseOutState } from '../../lib/run-closeout-state.js';
import { normaliseFormNonces } from '../fixtures/form-nonce-normalise.js';
import { withStep, oneViewPerStep } from '../fixtures/legacy-loop-step.js'; // LIN-4623: legacy per-row fixture words → the step view a run read gives

const __dirname = dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = join(__dirname, '../fixtures/render-task-page-golden.json');
const UPDATE = process.env.UPDATE_RENDER_TASK_PAGE_GOLDEN === '1';

const NOW = new Date('2026-10-06T15:00:00.000Z');
const PAGE_OPTIONS = { deployInfo: { version: 'golden', commit: 'golden' }, featureFlags: {}, workspaces: [] };
const BINDING = { source: 'linear' };
const UUID = '11111111-2222-3333-4444-555555555555';

function loop(over = {}) {
  return withStep({
    loopId: 'loop-x',
    issueIdentifier: 'LIN-50',
    issueId: UUID,
    issueTitle: 'Build the task page',
    kind: 'implementation',
    iteration: 1,
    source: 'history',
    historyStatus: 'taken',
    agentState: 'running',
    dispatchedAt: '2026-10-06T10:00:00.000Z',
    takenAt: '2026-10-06T10:01:00.000Z',
    resolvedAt: '2026-10-06T10:01:00.000Z',
    terminalStatus: null,
    terminalCompletedAt: null,
    wakeMarker: null,
    waitingMessage: null,
    feedback: [],
    telemetry: { runtime: { ms: 60000 }, metrics: [{ toolCount: 2 }], producedArtifacts: [] },
    followUpTo: null,
    ...over,
  });
}

const done = (over) => loop({
  terminalStatus: 'done',
  terminalCompletedAt: '2026-10-06T11:00:00.000Z',
  feedback: [{ message: '[done] landed the change', timestamp: '2026-10-06T11:00:00.000Z' }],
  ...over,
});

function ctx({ stateType = 'started', stateName = 'In Progress' } = {}) {
  return {
    issue: {
      id: UUID,
      identifier: 'LIN-50',
      title: 'Build the task page',
      url: 'https://linear.app/x/issue/LIN-50',
      state: { name: stateName, type: stateType },
      labels: ['frontend'],
      description: 'A **markdown** description with a list:\n\n- one\n- two',
      blockedBy: [{ identifier: 'LIN-49', title: 'Lift helpers', state: { name: 'Done', type: 'completed' } }],
      createdAt: '2026-10-01T09:00:00.000Z',
      updatedAt: '2026-10-06T10:00:00.000Z',
    },
    parent: { id: 'p', identifier: 'LIN-40', title: 'A page for each task', state: { name: 'In Progress', type: 'started' } },
    children: [{ id: 'c', identifier: 'LIN-51', title: 'Share link', state: { name: 'Todo', type: 'unstarted' } }],
    comments: [
      { body: 'First comment', user: { name: 'Ada' }, createdAt: '2026-10-05T09:00:00.000Z' },
      { body: 'Second comment', user: 'Bob', createdAt: '2026-10-06T09:00:00.000Z' },
    ],
    stateTransitions: [{ createdAt: '2026-10-06T12:00:00.000Z', fromState: 'In Review', toState: stateName }],
  };
}

const EVIDENCE = {
  state: { status: 'ready', pr: { url: 'https://github.com/acme/app/pull/41', number: 41, headSha: 'abc1234' } },
  evidence: { asked: 'Build the task page', done: 'PR #41', checked: { review: null, now: { state: 'passing', checks: [], headSha: 'abc1234', prUrl: 'https://github.com/acme/app/pull/41', checksUrl: 'https://github.com/acme/app/pull/41/checks', headMoved: false } } },
  ledger: null,
  closeOut: { owner: true, status: 'ready', pr: { url: 'https://github.com/acme/app/pull/41', number: 41, headSha: 'abc1234' }, stopAt: 'pr', variant: 'standard', urlKey: 'acme', issueIdentifier: 'LIN-50' },
};

// LIN-3379: merged, not Done yet — a review ledger with two open items and a close-out summary.
const SETTLING_EVIDENCE = {
  state: { status: 'merged', pr: { url: 'https://github.com/acme/app/pull/41', number: 41, headSha: 'abc1234' } },
  evidence: { asked: 'Build the task page', done: 'PR #41', checked: { review: { verdict: 'approve', at: '2026-10-06T11:40:00.000Z' }, now: { state: 'passing', checks: [], headSha: 'abc1234', prUrl: 'https://github.com/acme/app/pull/41', checksUrl: 'https://github.com/acme/app/pull/41/checks', headMoved: false } } },
  ledger: { ledger: { present: true, empty: false, unparsed: false, items: [
    { id: 'F1', scope: 'inside', claim: 'the first claim', discharged: false },
    { id: 'F2', scope: 'inside', claim: 'the second claim', discharged: false },
  ] } },
  closeOut: { owner: true, status: 'merged', pr: { url: 'https://github.com/acme/app/pull/41', number: 41, headSha: 'abc1234' }, stopAt: 'pr', variant: 'standard', urlKey: 'acme', issueIdentifier: 'LIN-50' },
  closeOutSummary: { at: '2026-10-06T14:30:00.000Z', text: '## Close-out\n\nBoth items are discharged; merged at abc1234.' },
};

const RUNNING_LOOPS = [
  done({ loopId: 'plan-1', kind: 'plan', dispatchedAt: '2026-10-06T08:00:00.000Z', terminalCompletedAt: '2026-10-06T08:30:00.000Z' }),
  done({ loopId: 'impl-1', kind: 'implementation', dispatchedAt: '2026-10-06T09:00:00.000Z', telemetry: { runtime: { ms: 90000 }, metrics: [], producedArtifacts: [{ url: 'https://github.com/acme/app/pull/41', label: 'PR #41' }] } }),
  done({ loopId: 'rev-1', kind: 'review', dispatchedAt: '2026-10-06T11:10:00.000Z', terminalCompletedAt: '2026-10-06T11:40:00.000Z' }),
  loop({ loopId: 'impl-2', kind: 'implementation', dispatchedAt: '2026-10-06T12:00:00.000Z', wakeMarker: 'blocked', waitingMessage: '[blocked] which API key?', feedback: [{ message: '[blocked] which API key?' }] }),
  done({ loopId: 'impl-3', kind: 'implementation', followUpTo: 'impl-2', dispatchedAt: '2026-10-06T13:00:00.000Z', terminalCompletedAt: '2026-10-06T13:30:00.000Z' }),
  loop({ loopId: 'rev-2', kind: 'review', dispatchedAt: '2026-10-06T14:00:00.000Z', takenAt: '2026-10-06T14:02:00.000Z' }),
  loop({ loopId: 'wake-1', kind: 'wake', source: 'live', agentState: 'queued', dispatchedAt: '2026-10-06T14:55:00.000Z', takenAt: null }),
];

// LIN-3351's shape (the run John watched): a kick-off, check-ins, an abort row,
// Build x -> aborted -> ok, Review -> Build -> Review, and a trailing check-in.
const T = (hh, mm) => `2026-10-06T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`;
const orch = (loopId, kind, hh, mm) => done({ loopId, kind, dispatchedAt: T(hh, mm), takenAt: T(hh, mm), terminalCompletedAt: T(hh, mm + 1) });
const work = (loopId, kind, hh, mm, endH, endM, over = {}) => done({ loopId, kind, dispatchedAt: T(hh, mm), takenAt: T(hh, mm), terminalCompletedAt: T(endH, endM), ...over });
const LIN3351_LOOPS = [
  orch('kick', 'autopilot', 8, 0),
  work('design', 'design', 8, 1, 8, 9),
  orch('w1', 'wake', 8, 9),
  work('plan', 'plan', 8, 10, 8, 13),
  orch('w2', 'wake', 8, 13),
  work('b1', 'implementation', 8, 14, 8, 30, { terminalStatus: 'failed' }),
  orch('w3', 'wake', 8, 31),
  work('b2', 'implementation', 8, 32, 8, 40, { terminalStatus: 'aborted' }),
  orch('abort', 'custom', 8, 41),
  orch('w4', 'wake', 8, 41),
  work('b3', 'implementation', 8, 42, 9, 50),
  orch('w5', 'wake', 9, 50),
  work('r1', 'review', 9, 51, 9, 56),
  orch('w6', 'wake', 9, 56),
  work('b4', 'implementation', 9, 57, 10, 10),
  orch('w7', 'wake', 10, 10),
  work('r2', 'review', 10, 11, 10, 18),
  orch('w8', 'wake', 10, 18),
  loop({ loopId: 'co', kind: 'close-out', dispatchedAt: T(10, 54), takenAt: T(10, 54) }),
  loop({ loopId: 'w9', kind: 'wake', agentState: 'queued', dispatchedAt: T(10, 58), takenAt: null }),
];

// LIN-4532 (P2b): an open question record the owner is asked on this task (lib/open-questions.js's row shape, as the route reads it).
const QUESTION_ROW = {
  questionId: 'q-1', asks: 'Which way should the migration go?', options: ['in place', 'copy over'], recommended: 'copy over',
  ifUnanswered: 'copy over', taskId: 'task-50', ticket: 'LIN-50', runId: 'impl-2', askedAt: '2026-10-06T09:00:00.000Z', state: 'resumable', reason: null, interactive: true,
};

/** Each case's inputs, shared by its page model and its gathered state (LIN-4071: the page is rendered with the state the
 *  route sends, so the golden pins the same picture production paints). LIN-4623: its loops as a run read gives them,
 *  every delivery of a step reporting the step's state (tests/fixtures/legacy-loop-step.js `oneViewPerStep`). */
function caseOf(name) {
  const inputs = caseInputsOf(name);
  return { ...inputs, loops: oneViewPerStep(inputs.loops) };
}

function caseInputsOf(name) {
  switch (name) {
    case 'running-blocked-repeat':
      return { loops: RUNNING_LOOPS, ctx: ctx(), evidence: EVIDENCE };
    case 'waiting':
      return { loops: [done({ loopId: 'plan-1', kind: 'plan' }), loop({ loopId: 'impl-2', wakeMarker: 'blocked', waitingMessage: '[blocked] which API key?', feedback: [{ message: '[blocked] which API key?' }] })], ctx: ctx() };
    case 'open-ruling-recommended':
      // LIN-4114 / LIN-4538: an open question whose record names a valid `recommended` option. The card shows that option as the one main button.
      return { loops: [done({ loopId: 'plan-1', kind: 'plan' }), loop({ loopId: 'impl-2', wakeMarker: 'blocked', waitingMessage: '[blocked] which path?', feedback: [{ message: '[blocked] which path?' }], decision: { decision_id: 'd-rec', question: 'Which path should Harbour take?' }, decisionCase: ['Two paths were considered.'], withdrawal: null })], ctx: ctx(), questionRecords: [{ questionId: 'q-impl-2', asks: 'Which path should Harbour take?', options: ['Ship it now', 'Wait for review', 'Split the change'], recommended: 'Wait for review', ifUnanswered: null, taskId: 'task-LIN-50', ticket: 'LIN-50', runId: 'impl-2', askedAt: '2026-10-30T10:05:00.000Z', state: 'gone', reason: 'no-session', interactive: true }] };
    case 'done':
      return { loops: [done({ loopId: 'impl-1' }), loop({ loopId: 'rev-stale', kind: 'review' })], ctx: ctx({ stateType: 'completed', stateName: 'Done' }), evidence: EVIDENCE };
    case 'settling':
      return { loops: [done({ loopId: 'impl-1' })], ctx: ctx(), evidence: SETTLING_EVIDENCE };
    case 'lin-3351':
      return { loops: LIN3351_LOOPS, ctx: ctx(), evidence: EVIDENCE };
    case 'no-sessions':
      return { loops: [], ctx: ctx({ stateType: 'unstarted', stateName: 'Todo' }) };
    case 'open-question-records':
      // LIN-4532 (P2b): no ruling, one open question record on the task: the question section carries its card, not a ruling.
      return { loops: [done({ loopId: 'plan-1', kind: 'plan' })], ctx: ctx(), questionRecords: [QUESTION_ROW] };
    default:
      throw new Error(name);
  }
}

function model(name) {
  const { questionRecords = null, ...inputs } = caseOf(name);
  // LIN-4538: a loop's open decision is the question its run asked; the standing reads it, the card reads the question record.
  const built = buildTaskPageModel({ identifier: 'LIN-50', enrichLoop, deriveRunWaiting, ruling: standingOfLoops(inputs.loops), now: NOW, ...inputs });
  // The route attaches the owner's open question records to the model (routes/task-page.js); a case that has some does the same.
  return questionRecords ? { ...built, questionRecords } : built;
}

/**
 * The task's gathered state for a case, as the private route sends it (LIN-4071): the one gatherer (`gatherTaskStates`)
 * over the case's own issue, its direct subtasks and its loops, so the page's pill and status are the decided ones.
 */
function stateOf(name) {
  const { ctx: c, loops } = caseOf(name);
  const root = { issue: c.issue, children: c.children.map((child) => ({ issue: child, children: [] })) };
  return gatherTaskStates({ roots: [root], loops, ruling: standingOfLoops(loops), at: NOW, enrichLoop, deriveRunWaiting }).states.get('LIN-50');
}

const CASES = ['running-blocked-repeat', 'waiting', 'done', 'no-sessions', 'lin-3351', 'settling', 'open-ruling-recommended', 'open-question-records'];

// LIN-3975: the owner's run-control options, as routes/task-page.js builds them (a runner set up, so the run control
// is the shared PromptSection, not the copy-first view; the copy-first view is covered in its own test).
const PROMPT_OPTS = buildPromptOpts({ openRouterSource: 'env', featureFlags: { runControls: true }, isLocalhost: false });

/** The page's own body, inside the frame: its container (`data-testid="task-page"`) and every section in it. */
function bodyOf(html) {
  const start = html.indexOf('<div class="sess-page task-page"');
  assert.ok(start >= 0, 'the page body is drawn');
  const end = html.indexOf('\n  </div>', start);
  return html.slice(start, end);
}

// LIN-4687: the rail's local-workspace form carries a nonce minted at render time; every other byte is pinned.
function render(name, viewer = 'owner') {
  return normaliseFormNonces(renderTaskPage(model(name), {
    viewer,
    urlKey: 'acme',
    binding: BINDING,
    stateUrl: `/workspace/acme/api/task/LIN-50/state?issueId=${UUID}`,
    now: NOW,
    pageOptions: PAGE_OPTIONS,
    promptOpts: viewer === 'owner' ? PROMPT_OPTS : null,
    taskState: stateOf(name),
  }));
}

describe('task page owner golden (LIN-3329)', () => {
  const golden = existsSync(GOLDEN_PATH) ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) : {};
  const out = {};
  for (const name of CASES) {
    test(`byte-parity: ${name}`, () => {
      const html = render(name);
      out[name] = html;
      if (UPDATE) return;
      assert.ok(golden[name], `no golden for ${name} — run with UPDATE_RENDER_TASK_PAGE_GOLDEN=1`);
      assert.equal(html, golden[name]);
    });
  }
  test('write golden (update mode only)', () => {
    if (UPDATE) writeFileSync(GOLDEN_PATH, `${JSON.stringify(out, null, 2)}\n`);
  });
});

describe('task page structure', () => {
  test('page order: answer → stages → pull request → docs → details → share', () => {
    const html = render('running-blocked-repeat');
    const at = (testid) => html.indexOf(`data-testid="${testid}"`);
    const order = ['task-page-answer', 'task-page-track', 'task-page-pr-mount', 'task-page-docs', 'task-page-details', 'task-page-share-slot'].map(at);
    assert.ok(order.every(i => i > 0), JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
  });

  test('stages, oldest-first: same-kind sessions fold into one stage; the running stage starts open', () => {
    const html = renderTaskTrack(model('running-blocked-repeat'), { now: NOW });
    const rows = [...html.matchAll(/<li class="([^"]*)" data-testid="task-page-stage" data-state="([^"]*)" data-tone="[^"]*" data-kind="([^"]*)" data-loop-id="([^"]*)"/g)]
      .map(m => ({ id: m[4], kind: m[3], state: m[2], open: m[1].includes('sess-run--expanded') }));
    assert.deepEqual(rows.map(r => r.id), ['plan-1', 'impl-1', 'rev-1', 'impl-2', 'rev-2'], 'a stage is keyed by its first session');
    assert.deepEqual(rows.map(r => r.state), ['done', 'done', 'done', 'done', 'running']);
    assert.deepEqual(rows.filter(r => r.open).map(r => r.id), ['rev-2'], 'only the running stage is open');
    assert.equal((html.match(/aria-expanded="true"/g) || []).length, 1, 'only the open stage says so');
    assert.match(html, /2 attempts/, 'the replied-to build and its follow-up are one stage');
    assert.doesNotMatch(html, /task-page-step"/, 'no session-by-session feed');
  });

  test('a queued check-in folds into the stage it waits on, closed, not a top-level row', () => {
    const html = renderTaskTrack(model('running-blocked-repeat'), { now: NOW });
    assert.doesNotMatch(html, /data-kind="wake" data-loop-id/, 'a check-in is never a stage row');
    const stage = html.slice(html.indexOf('data-loop-id="rev-2"'));
    assert.match(stage, /<details class="task-checkins" data-testid="task-page-checkins"><summary>1 check-in<\/summary>/, 'folded and closed');
  });

  test('LIN-3351 shape: 19 rows become 7 stages, with no orchestration row on top', () => {
    const m = model('lin-3351');
    const done = m.stages.filter(st => st.state !== 'ahead');
    assert.deepEqual(done.map(st => st.label), ['Design', 'Plan', 'Build', 'Review', 'Build', 'Review', 'Close-out']);
    assert.deepEqual(done.map(st => st.attemptCount), [1, 1, 3, 1, 1, 1, 1]);
    assert.deepEqual(done.map(st => st.checkIns.length), [1, 1, 4, 1, 1, 1, 2]);
    const html = renderTaskTrack(m, { now: NOW });
    assert.equal((html.match(/data-testid="task-page-stage"/g) || []).length, 7);
    assert.doesNotMatch(html, /data-kind="(wake|autopilot|custom|periodical)"[^>]*data-loop-id/);
    assert.match(html, /9 check-ins|2 check-ins/);
  });

  // LIN-4103 beat 2: the track draws the stages that ran; no usual stage is drawn ahead, and a task with no sessions shows
  // the "no runs yet" note alone.
  test('LIN-4103: the track draws no ahead stage, on any tracker state; no sessions shows the note alone', () => {
    const html = renderTaskTrack(model('running-blocked-repeat'), { now: NOW });
    assert.doesNotMatch(html, /task-page-stage-ahead|task-stage-ahead|usually next/);
    assert.doesNotMatch(renderTaskTrack(model('done'), { now: NOW }), /task-page-stage-ahead|usually next/);
    const none = renderTaskTrack(model('no-sessions'), { now: NOW });
    assert.doesNotMatch(none, /task-page-stage-ahead|usually next/);
    assert.match(none, /no runs yet/);
  });

  test('the answer is the pill and its sentence: no summary paragraph (LIN-4537), no brief or recap, no second strip', () => {
    const html = render('running-blocked-repeat');
    assert.doesNotMatch(html, /task-page-summary|task-summary/, 'no summary paragraph');
    assert.doesNotMatch(html, /task-page-context|Brief and recap|\/(?:brief|recap)\.js/, 'no brief or recap section or widget script');
    assert.doesNotMatch(renderTaskStatus(model('waiting'), { taskState: stateOf('waiting') }), /task-page-summary/);
    assert.doesNotMatch(html, /segment-bar|task-strip/, 'one progress picture: the stage bars');
  });

  test('the task evidence renders once, in the Pull request section, after the stages', () => {
    const html = render('running-blocked-repeat');
    assert.equal((html.match(/data-testid="run-evidence"/g) || []).length, 1, 'evidence once');
    assert.equal((html.match(/data-testid="task-page-pr-mount"/g) || []).length, 1, 'one PR section');
    assert.ok(html.indexOf('data-testid="task-page-pr-mount"') > html.indexOf('data-testid="task-page-track-mount"'));
    assert.match(html, /<details class="disclosure task-pr-raw"(?![^>]* open)/, 'the raw evidence is a closed disclosure');
  });

  test('an evidence model with no PR and no ledger renders no Pull request section', () => {
    const m = model('running-blocked-repeat');
    const bare = { ...m, evidence: { state: { status: 'no-pr', pr: null }, evidence: { asked: 'x', done: null, checked: { review: null, now: { state: 'unknown' } } }, ledger: null, closeOut: { owner: true, status: 'no-pr' } } };
    const html = renderTaskPage(bare, { viewer: 'owner', urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS });
    assert.doesNotMatch(html, /task-page-pr-mount/, 'no section');
    assert.doesNotMatch(html, /run-evidence/);
  });

  // LIN-3497: the model comes from the real builder, so a comment-less task
  // cannot paint "A review is on record" or an empty Pull request section.
  test('a built evidence model with no PR and no review comment renders no Pull request section', () => {
    const m = model('running-blocked-repeat');
    // LIN-4520: the trail is the ticket's records trail; no review, no landing on record.
    const trail = { review: null, landing: [], workAfterReview: false, closeOutAfterReview: false, closeOutOnTrail: false, landingHasNotesPr: false, notesPrs: [], auditAfterCloseOut: false };
    const built = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [{ body: 'just a note', createdAt: '2026-07-01T00:00:00.000Z' }], trail, owner: true });
    const html = renderTaskPage({ ...m, evidence: built }, { viewer: 'owner', urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS });
    assert.doesNotMatch(html, /task-page-pr-mount/, 'no section');
    assert.doesNotMatch(html, /A review is on record/);
  });

  test('description and comments render as closed disclosures, outside the repainted mounts', () => {
    const html = render('running-blocked-repeat');
    assert.match(html, /data-testid="task-page-description"/);
    assert.match(html, /data-testid="task-page-comments"/);
    assert.match(html, /Comments \(2\)/);
    assert.match(html, /data-testid="task-page-comment-author">Ada</);
    assert.match(html, /data-testid="task-page-comment-author">Bob</);
    // After the context mount, before Task details.
    const docs = html.indexOf('data-testid="task-page-docs"');
    assert.ok(docs > html.indexOf('data-testid="task-page-context-mount"'));
    assert.ok(docs < html.indexOf('data-testid="task-page-details"'));
  });

  // LIN-3340 F3 (review `388f4246`): every close-out status must render a
  // sensible line on the task page, as it does on the run page. This iterates
  // the enum, so a status that renders nothing fails here.
  test('every close-out status renders a line on the task page (C5)', () => {
    const statuses = Object.values(CLOSE_OUT_STATUS);
    assert.equal(statuses.length, 8, 'the enum has all eight statuses');
    for (const status of statuses) {
      const m = model('running-blocked-repeat');
      const withBox = {
        ...m,
        evidence: {
          ...m.evidence,
          // A review and a ledger, so the review, checks and ledger sentences are
          // rendered under the no-SHA / no-ISO assertion below (review F2). The sha
          // carries digits: the assertion's SHA pattern requires one.
          evidence: {
            ...m.evidence.evidence,
            checked: {
              ...(m.evidence.evidence && m.evidence.evidence.checked),
              review: { verdict: 'approve', at: '2026-10-06T10:00:00.000Z', sha: 'd34db33f'.repeat(5) },
            },
          },
          ledger: { ledger: { present: true, empty: false, items: [
            { id: 'L1', scope: 'inside', claim: 'x', discharged: true },
            { id: 'L2', scope: 'inside', claim: 'y', discharged: false },
          ] } },
          closeOut: {
            owner: true, status, variant: 'standard', urlKey: 'acme', issueIdentifier: 'LIN-50',
            pr: { url: 'https://github.com/acme/app/pull/41', number: 41, headSha: 'abc1234' },
          },
        },
      };
      const html = renderTaskPage(withBox, { viewer: 'owner', urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS });
      assert.match(html, /data-testid="run-evidence-closeout"/, `${status}: the box is present`);
      // LIN-3975: on the task page a ready box's line is its Merge press (the state line moved into the lead sentence).
      assert.match(html, /data-testid="run-evidence-closeout-(ready|merged|neutral|setup|withheld)"|data-testid="run-evidence-closeout-press"/, `${status}: the box renders a line`);
      assert.match(html, new RegExp(`data-state="${status}"`), `${status}: the box carries the status`);
      // The justification is plain words for every status: no SHA, no ISO time, no id.
      const from = html.indexOf('data-testid="task-page-pr-summary"');
      const says = html.slice(from, html.indexOf('</div>', from));
      assert.match(says, /task-page-pr-lead">[^<]{12,}</, `${status}: a plain-words lead`);
      // LIN-3975 (finding 3): the review's time is the tap piece, in its relative words, so the detail is read to its end.
      const detail = (says.match(/task-page-pr-detail">([\s\S]*?)<\/p>/) || [])[1] || '';
      assert.match(detail, /Review approved it, [^<]*<time class="task-time"[^>]*datetime="2026-10-06T10:00:00\.000Z"[^>]*data-local-time="tap"/, `${status}: the review sentence, pinned to the review's moment`);
      // LIN-3379: merged and not Done yet is the one status that doesn't count.
      if (status === 'merged') {
        assert.doesNotMatch(detail, /of 2 checked/, `${status}: no count while the close-out is finishing`);
        assert.match(detail, /close-out is still finishing/, `${status}: the settling sentence`);
      } else {
        // LIN-4495: the sentence is the open findings to close-out, as read; this fixture reads none, so it says so.
        assert.match(detail, /open findings not read — not checked/, `${status}: the findings sentence`);
      }
      // The check reads what a reader sees: a tap time's ISO stamp is its `datetime` attribute, never shown.
      const visible = says.replace(/<[^>]+>/g, ' ');
      assert.doesNotMatch(visible, /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b|\d{4}-\d{2}-\d{2}T\d{2}:/, `${status}: no SHA or ISO time in the justification`);
      // One clear button, and only when the close-out is ready.
      const buttons = html.match(/data-action="closeout-press"/g) || [];
      assert.equal(buttons.length, status === 'ready' ? 1 : 0, `${status}: the merge button iff ready`);
      if (status === 'ready') assert.match(html, /data-action="closeout-press">Merge PR #41<\/button>/);
      const guestHtml = renderTaskPage(withBox, { viewer: 'guest', urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS });
      assert.doesNotMatch(guestHtml, /closeout-press/, `${status}: a guest never gets the button`);
      assert.match(guestHtml, /task-page-pr-lead/, `${status}: a guest still gets the justification`);
    }
  });

  // LIN-3356 review F1: the plain-words lead is viewer-blind. A guest's load has
  // no runner (`runnerReady:false`, `owner:false`), so its close-out reads
  // 'not-ready' / 'runner-not-set-up' for the same approved PR the owner sees as
  // ready. The guest must not be told the PR isn't ready.
  test('a guest is not told an approved, ready PR is not ready (F1)', () => {
    const REPO = 'acme/app';
    const derive = (over) => deriveCloseOutState({
      openFindings: FINDINGS_NONE,
      prs: [{ url: `https://github.com/${REPO}/pull/41`, repo: REPO, number: 41, corroborated: false }],
      // LIN-4458: statuses are keyed by PR URL.
      prStatuses: new Map([[`https://github.com/${REPO}/pull/41`, { repo: REPO, readable: true, number: 41, state: 'open', merged: false, head: { ref: 'x', sha: 'aaaaaaa' }, ref: 'aaaaaaa', checks: [] }]]),
      // LIN-4438: a blind read naming the PR is on record, so the gate is met and the runner decides.
      landingPrs: [`https://github.com/${REPO}/pull/41`],
      review: { verdict: 'approve', sha: 'aaaaaaa', heads: { [`https://github.com/${REPO}/pull/41`]: 'aaaaaaa' }, blindRead: { prs: [`https://github.com/${REPO}/pull/41`] } },
      stopAt: 'pr', variant: 'standard', urlKey: 'acme', issueIdentifier: 'LIN-50',
      ...over,
    });
    const guestState = derive({ owner: false, runnerReady: false });
    assert.equal(guestState.status, CLOSE_OUT_STATUS.NOT_READY, 'the guest inputs do produce not-ready');
    assert.equal(guestState.reason, 'runner-not-set-up');
    const ownerState = derive({ owner: true, runnerReady: true });
    assert.equal(ownerState.status, CLOSE_OUT_STATUS.READY);
    const lead = (closeOut, viewer) => {
      const m = model('running-blocked-repeat');
      const html = renderTaskPage({ ...m, evidence: { ...m.evidence, closeOut } }, { viewer, urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS });
      return (html.match(/data-testid="task-page-pr-lead">([^<]*)</) || [])[1];
    };
    const sentence = 'PR #41 is approved and ready to merge.';
    assert.equal(lead(ownerState, 'owner'), sentence);
    assert.equal(lead(guestState, 'guest'), sentence, 'the guest reads the same sentence as the owner');
    // LIN-3418: a moved head is not ready for the owner, and the guest reads the same.
    const moved = { prStatuses: new Map([[`https://github.com/${REPO}/pull/41`, { repo: REPO, readable: true, number: 41, state: 'open', merged: false, head: { ref: 'x', sha: 'bbbbbbb' }, ref: 'bbbbbbb', checks: [] }]]) };
    const movedOwner = derive({ owner: true, runnerReady: true, ...moved });
    assert.equal(movedOwner.reason, 'head-moved');
    const notReady = 'PR #41 is open, but it isn&#039;t ready to merge yet.';
    assert.equal(lead(movedOwner, 'owner'), notReady);
    assert.equal(lead(derive({ owner: false, runnerReady: false, ...moved }), 'guest'), notReady, 'the guest reads the owner\'s sentence on a moved head');
    // Other not-ready reasons keep their wording.
    assert.match(lead(derive({ owner: false, runnerReady: false, review: { verdict: 'request-changes', sha: 'aaaaaaa' } }), 'guest'), /isn&#039;t ready to merge yet/);
  });

  test('header answers running / waiting / done', () => {
    assert.match(renderTaskStatus(model('running-blocked-repeat'), { taskState: stateOf('running-blocked-repeat') }), /data-status="running"[\s\S]*Review running for 58m\./);
    assert.match(renderTaskStatus(model('waiting'), { taskState: stateOf('waiting') }), /data-status="waiting"[\s\S]*task-page-sentence">which API key\?</, 'the [blocked] marker is not in the sentence');
    // LIN-4071 (D2): live facts outrank the tracker's finished word, so the `done` fixture's stale running review reads
    // running here, not done. Its action is still the no-run decision (LIN-4042), so no run is offered.
    assert.match(renderTaskStatus(model('done'), { now: NOW, taskState: stateOf('done') }), /data-status="running"[\s\S]*Review running for 4h 59m\./);
    assert.equal(stateOf('done').action.kind, 'none', 'a finished task offers no run, whatever still runs');
    // LIN-3991: a finished task with nothing running says so, the sentence relative, the exact time beside it.
    const ended = { ...caseOf('done'), loops: [done({ loopId: 'impl-1' })] };
    const endedModel = buildTaskPageModel({ identifier: 'LIN-50', enrichLoop, deriveRunWaiting, ruling: standingOfLoops(ended.loops), now: NOW, ...ended });
    const endedState = gatherTaskStates({ roots: [{ issue: ended.ctx.issue, children: [] }], loops: ended.loops, at: NOW, enrichLoop, deriveRunWaiting }).states.get('LIN-50');
    assert.match(renderTaskStatus(endedModel, { now: NOW, taskState: endedState }), /data-status="done"[\s\S]*task-page-sentence">Finished 3 hours ago\.<span/);
    assert.match(renderTaskStatus(endedModel, { now: NOW, taskState: endedState }), /data-testid="task-page-sentence-at" datetime="2026-10-06T12:00:00\.000Z" data-local-time="zoned">6 Oct, 12:00 UTC</);
    assert.doesNotMatch(render('running-blocked-repeat'), /Tracker details unavailable|data-tracker=/, 'no stored-only remnant');
  });
});

// LIN-3448: `data-merge-ready` and `data-ready-header` both come from
// `model.readyHeader`, so the header HTML is present exactly when the flag is.
describe('data-ready-header (LIN-3448)', () => {
  const attrs = (html) => ({
    flag: (html.match(/data-merge-ready="(true|false)"/) || [])[1],
    header: (html.match(/data-ready-header="([^"]*)"/) || [])[1],
  });
  const opts = (viewer, name = 'running-blocked-repeat') => ({ viewer, urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS, taskState: stateOf(name) });

  test('a ready close-out renders the flag and the ready header HTML, with no summary', () => {
    const { flag, header } = attrs(renderTaskPage(model('running-blocked-repeat'), opts('owner')));
    assert.equal(flag, 'true');
    assert.match(header, /Approved\. PR #41 is ready to merge\./);
    assert.match(header, /data-status=&quot;waiting&quot;/);
    assert.doesNotMatch(header, /task-summary/, 'no summary paragraph (LIN-4537)');
  });

  test('not ready, no evidence, or a guest load (never ready): no flag, no header', () => {
    const notReady = buildTaskPageModel({ identifier: 'LIN-50', enrichLoop, deriveRunWaiting, now: NOW, loops: RUNNING_LOOPS, ctx: ctx(),
      evidence: { ...EVIDENCE, closeOut: { ...EVIDENCE.closeOut, status: 'not-ready', reason: 'runner-not-set-up', owner: false } } });
    for (const [name, mdl, viewer] of [['not-ready', notReady, 'guest'], ['no evidence', model('no-sessions'), 'owner']]) {
      const a = attrs(renderTaskPage(mdl, opts(viewer)));
      assert.equal(a.flag, 'false', name);
      assert.equal(a.header, undefined, `${name}: no data-ready-header`);
    }
  });

  test('present exactly when data-merge-ready is true, across every fixture', () => {
    for (const name of CASES) {
      const a = attrs(render(name));
      assert.equal(a.header !== undefined, a.flag === 'true', name);
    }
  });
});

describe('viewer isolation', () => {
  for (const name of CASES) {
    test(`${name}: owner minus renderOwnerControls === guest`, () => {
      const owner = bodyOf(render(name, 'owner'));
      const guest = bodyOf(render(name, 'guest'));
      const fragments = renderOwnerControls(model(name), { urlKey: 'acme', binding: BINDING, promptOpts: PROMPT_OPTS });
      // LIN-3975: an attempt's run link (or its plain reason) is for a viewer with a run page to open. A guest has none,
      // so that markup is the one viewer difference outside the owner fragments; strip it before the parity check.
      let stripped = owner.replace(/ <(?:a|span) class="task-stage-run[^"]*"[^>]*>[^<]*<\/(?:a|span)>/g, '');
      for (const f of [fragments.marker, fragments.pullRequest, fragments.share, fragments.question]) {
        if (!f) continue;
        assert.ok(stripped.includes(f), 'the owner page carries the fragment verbatim');
        stripped = stripped.replace(f, '');
      }
      // LIN-3975: the run control holds the slot the next-step line holds for a viewer with none, so the line is
      // present exactly when the run control is absent.
      if (fragments.runControl) {
        assert.ok(stripped.includes(fragments.runControl), 'the owner page carries the run control verbatim');
        // LIN-4554: the owner page with its owner fragments taken out draws no question above, so the line in the slot is the one
        // for a page with no question card (as the guest's is).
        stripped = stripped.replace(fragments.runControl, renderNextLine(model(name), { taskState: stateOf(name), questionShown: false }));
      }
      assert.equal(stripped, guest);
    });
  }

  test('the owner marker and the close-out box are owner-only', () => {
    const owner = render('running-blocked-repeat', 'owner');
    const guest = render('running-blocked-repeat', 'guest');
    assert.match(owner, /data-testid="task-page-owner-marker"/);
    assert.doesNotMatch(guest, /task-page-owner-marker/);
    assert.match(owner, /data-testid="run-evidence-closeout"/);
    assert.match(owner, /data-issue-id="11111111-2222-3333-4444-555555555555"/);
    assert.match(owner, /data-source="linear"/);
    assert.doesNotMatch(guest, /run-evidence-closeout/, 'a guest gets the evidence but no box');
    assert.match(guest, /data-testid="run-evidence"/);
  });

  test('in-Harbour links carry the source through harbourHref, for every viewer', () => {
    const links = (html) => [...html.matchAll(/<a [^>]*href="(\/workspace\/[^"]*)"/g)].map(m => m[1]);
    const ownerPage = render('running-blocked-repeat', 'owner');
    const owner = bodyOf(ownerPage);
    assert.ok(owner.includes(`href="${harbourHref('/workspace/acme/task/LIN-40', BINDING).replace(/&/g, '&amp;')}"`), 'parent link');
    assert.ok(owner.includes('href="/workspace/acme/task/LIN-51?source=linear"'), 'subtask link');
    // LIN-4563: the way back is the frame's, to Home by default.
    assert.ok(ownerPage.includes('<a class="frame-back" href="/workspace/acme/" data-testid="frame-back">← Home</a>'), 'back link');
    assert.deepEqual(links(bodyOf(render('running-blocked-repeat', 'guest'))), links(owner), 'a guest keeps every Harbour link in the body');
    assert.equal(harbourHref('/x', { source: '' }), '/x', 'empty provenance is dropped');
    assert.throws(() => renderTaskPage(model('done'), { viewer: 'stranger' }), /unknown viewer/);
  });
});

describe('shared renderers stay as the run page has them (LIN-3356)', () => {
  const closeOut = { owner: true, status: 'ready', variant: 'standard', pr: { url: 'https://github.com/acme/app/pull/41', number: 41, headSha: 'abc1234' } };

  test('renderCloseOutBox keeps the run page text unless the task page passes pressLabel', () => {
    assert.match(renderCloseOutBox(closeOut), /data-action="closeout-press">\[ close out &amp; merge \]<\/button>/);
    assert.match(renderCloseOutBox(closeOut, { pressLabel: 'Merge PR #41' }), /data-action="closeout-press">Merge PR #41<\/button>/);
    assert.equal(
      renderCloseOutBox(closeOut, { pressLabel: null }),
      renderCloseOutBox(closeOut),
      'an absent label changes nothing',
    );
  });

  test('every close-out hook close-out.js drives survives on the task page', () => {
    const html = render('running-blocked-repeat', 'owner');
    for (const hook of ['data-testid="run-evidence-closeout"', 'data-action="closeout-press"', 'data-pr-url=', 'data-head-sha=', 'data-issue-id=', 'data-source=', 'data-url-key=', 'data-issue-identifier=']) {
      assert.ok(html.includes(hook), hook);
    }
  });
});

// LIN-3674 — the reference lists (blockers, parent, subtasks) take their glyph from
// getStateDisplay, so a closed task reads the same here as on the dashboard.
describe('reference-list state glyph (LIN-3674)', () => {
  const GLYPHS = [
    ['completed', '✓'], ['canceled', '✕'], ['duplicate', '✕'], ['started', '◐'],
    ['unstarted', '○'], ['backlog', '◌'], ['triage', '○'],
  ];

  const refs = [
    ...GLYPHS.map(([type], i) => ({ identifier: `LIN-${100 + i}`, title: type, state: { name: type, type } })),
    { identifier: 'LIN-200', title: 'no state', state: null },
  ];
  const glyphsOf = (html, testid) => {
    const list = html.match(new RegExp(`<ul class="task-ref-list" data-testid="${testid}">.*?</ul>`, 's'))[0];
    return [...list.matchAll(/class="task-ref-glyph" aria-hidden="true">([^<]*)</g)].map(m => m[1]);
  };

  // LIN-4616: the subtasks left the details fold for their own section, which lists no cancelled or duplicate subtask, so
  // the every-type witness reads the blocked-by list (the same `refList`), and the subtasks list is checked for its own rule.
  test('each state type draws the getStateDisplay glyph; an absent state draws ○', () => {
    const mdl = model('no-sessions');
    mdl.tracker = { ...mdl.tracker, blockedBy: refs };
    const html = renderTaskPage(mdl, { viewer: 'owner', urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS });
    assert.deepEqual(glyphsOf(html, 'task-page-blocked-by'), [...GLYPHS.map(([, g]) => g), '○']);
  });

  test('the subtasks list draws the same glyphs, leaving out a cancelled or duplicate subtask (LIN-4616)', () => {
    const mdl = model('no-sessions');
    mdl.tracker = { ...mdl.tracker, subtasks: refs };
    const html = renderTaskPage(mdl, { viewer: 'owner', urlKey: 'acme', binding: BINDING, now: NOW, pageOptions: PAGE_OPTIONS });
    assert.deepEqual(glyphsOf(html, 'task-page-subtasks'), ['✓', '◐', '○', '◌', '○', '○']);
    assert.match(html, /data-testid="task-subtasks-progress">1 of 6 subtasks done</);
  });
});
