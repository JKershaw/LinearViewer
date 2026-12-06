// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3311 — owner golden pin for the run page.
 *
 * Byte-parity characterisation of `renderRunPage` over the existing
 * render-run fixtures (plus every close-out-box state and the PR-line
 * branches). The golden file was captured at the PRE-change commit
 * (`b35d1d8c`), before any renderer parameter existed, so every later change
 * must keep the owner page identical to it. If a case legitimately changes,
 * regenerate deliberately with
 * `UPDATE_RENDER_RUN_GOLDEN=1 node --test tests/unit/render-run-golden.test.js`
 * and say why in the commit — never by widening an assertion.
 *
 * LIN-4564 (LIN-4342 piece 3): the run page moved onto the frame (lib/components/frame.js). The golden was regenerated
 * and changed only in its chrome: the rail, the "← Runs" way back (the old "← back to feed" link), the h1 (the run's
 * title alone; "Run <id>" is the line under it), the footer and the tab title. Its body, everything inside the page's
 * container from the question cards to the close-out box, was compared byte for byte with the golden before the move and
 * is identical in all 25 cases.
 *
 * LIN-4622 (P3 of LIN-4617): a step's summary word is the step-state rule's, from `STATE_WORDS` (lib/step-state.js
 * STEP_STATE_WORDS), no longer `statusWords`. Re-recorded; exactly three lines moved, each a step summary:
 *   - running-no-pr-state, stepped-with-proposals: "in progress" → "working" (the rule's word for a step picked up and
 *     not ended);
 *   - waiting-with-question-card: "in progress" → "needs you" (the step's last event is `[blocked]`, the rule's waiting
 *     state; `statusWords` had no word for it).
 * The fixtures' hand-built loops carry no step view, so the page reads them through the rule's single-delivery form
 * (`stepStateOfLoop`, lib/step-state.js); nothing else in any case moved.
 * Then (beat 3) each run row's status pill reads its step's state from the rule too (lib/render-run-steps.js
 * `runStatusMeta`, shared with the task page), worded from STATE_WORDS. Exactly three more lines moved, each a row's pill
 * word, its colour unchanged: running-no-pr-state and stepped-with-proposals "running" → "working"; the `[blocked]` row of
 * waiting-with-question-card "running" → "needs you" (its "waiting for input" flag stays).
 *
 * Determinism: every case pins `options.now` (the only clock the renderer
 * reads, via `buildRunView`) and passes a fixed `deployInfo`.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderRunPage as renderSessionPage__unplumbed, renderPrLine } from '../../lib/render-run.js';
import { prStateCopy } from '../../lib/pr-state-copy.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
import { renderSessionPageOf } from '../fixtures/cost-read-cores.js';
import { sessionWithSteps } from '../fixtures/legacy-loop-step.js';
import { normaliseFormNonces } from '../fixtures/form-nonce-normalise.js';
// LIN-4201: these tests read snapshot-only lineages, so they pass "no request records" explicitly (plumbing only).
const renderRunPage = renderSessionPageOf;


const __dirname = dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = join(__dirname, '../fixtures/render-run-golden.json');
const UPDATE = process.env.UPDATE_RENDER_RUN_GOLDEN === '1';

const NOW = '2026-07-04T10:10:00.000Z';
const OPTIONS = { now: NOW, deployInfo: { version: 'golden', commit: 'golden' }, featureFlags: {} };

// ── Fixtures (copied from tests/unit/render-run.test.js, test lines only) ─

function fixtureSession(overrides = {}) {
  return {
    runId: 'sess-abc',
    seedIssue: 'LIN-900',
    tasksTouched: ['LIN-900', 'LIN-901'],
    dispatchedAt: '2026-07-04T10:00:00.000Z',
    completedAt: '2026-07-04T10:05:00.000Z',
    telemetry: { runtime: { ms: 300000 }, metrics: [], producedArtifacts: [] },
    loops: [
      {
        loopId: 'loop-1',
        issueIdentifier: 'LIN-900',
        issueId: 'uuid-900',
        issueTitle: 'Seed task',
        iteration: 1,
        kind: 'autopilot',
        target: 'cli',
        dispatchedAt: '2026-07-04T10:00:00.000Z',
        terminalStatus: 'done',
        terminalCompletedAt: '2026-07-04T10:02:00.000Z',
        feedback: [
          { message: '[started] session', url: null, urlLabel: null, timestamp: '2026-07-04T10:00:01.000Z' },
          { message: '[evidence] opened PR', url: 'https://example.com/pr/1', urlLabel: 'PR #1', timestamp: '2026-07-04T10:01:00.000Z' }
        ],
        telemetry: { runtime: { ms: 120000 }, metrics: [{ toolCount: 3 }], producedArtifacts: [{ url: 'https://example.com/pr/1' }] }
      },
      {
        loopId: 'loop-2',
        issueIdentifier: 'LIN-901',
        issueId: 'uuid-901',
        issueTitle: 'Child task',
        iteration: 2,
        kind: 'implementation',
        target: 'cli',
        dispatchedAt: '2026-07-04T10:02:00.000Z',
        terminalStatus: 'done',
        terminalCompletedAt: '2026-07-04T10:05:00.000Z',
        feedback: [
          { message: '[done] landed', url: null, urlLabel: null, timestamp: '2026-07-04T10:05:00.000Z' }
        ],
        telemetry: { runtime: { ms: 180000 }, metrics: [], producedArtifacts: [] }
      }
    ],
    ...overrides
  };
}

function costLoop(overrides = {}) {
  const id = overrides.loopId || 'loop';
  return withUsageFeedback({
    loopId: id,
    lineageId: overrides.lineageId ?? id,
    kind: overrides.kind || 'implementation',
    issueIdentifier: 'LIN-900',
    issueId: 'uuid-900',
    issueTitle: 'Task title',
    iteration: overrides.iteration ?? 1,
    reportsTo: 'sess-abc',
    dispatchedAt: '2026-07-04T10:00:00.000Z',
    terminalStatus: 'done',
    feedback: [],
    telemetry: { runtime: { ms: 1000 }, metrics: [], producedArtifacts: [] },
    ...overrides,
  });
}

// A run's usage is read from its own `[usage]` feedback entry (LIN-4136), so a loop given
// `telemetry.usage` here carries that entry instead, and no `telemetry.usage` of its own.
function withUsageFeedback(loop) {
  const { usage, ...telemetry } = loop.telemetry || {};
  if (!usage) return loop;
  return { ...loop, telemetry, feedback: [...(loop.feedback || []), usageEntry(usage)] };
}

function usageEntry(usage) {
  // A null cost is an unpriced run: name a model with no rate, so the parser derives no price.
  const payload = usage.costUsd === null ? { ...usage, model: 'unpriceable-model-zz', costUsd: undefined } : usage;
  return { kind: 'usage', message: `[usage] ${JSON.stringify(payload)}`, timestamp: '2026-07-04T10:02:00.000Z' };
}

const PR_URL = 'https://github.com/acme/widget/pull/12';

function runEvidenceFixture(overrides = {}) {
  return {
    state: { status: 'ready', pr: { url: PR_URL, repo: 'acme/widget', number: 12, headSha: 'deadbeef', checksUrl: `${PR_URL}/checks` }, message: null },
    evidence: {
      asked: 'Do the thing', done: 'PR #12',
      checked: {
        review: { verdict: 'approve', at: '2026-07-02T00:00:00.000Z', sha: 'abc1234' },
        now: { state: 'passing', checks: [], headSha: 'deadbeef', prUrl: PR_URL, checksUrl: `${PR_URL}/checks`, headMoved: false },
      },
    },
    ledger: {
      verdict: 'approve', at: '2026-07-02T00:00:00.000Z', sha: 'abc1234',
      ledger: {
        present: true, empty: false, unparsed: false,
        items: [
          { id: 'L1', claim: 'a claim', scope: 'inside', discharge: 'check it', dischargedBy: null, discharged: false, followUp: null, raw: '' },
          { id: 'L2', claim: 'b claim', scope: 'outside', discharge: 'file it', dischargedBy: null, discharged: false, followUp: 'LIN-999', raw: '' },
          { id: 'L3', claim: 'c claim', scope: 'inside', discharge: 'done it', dischargedBy: 'abc1234', discharged: true, followUp: null, raw: '' }
        ],
        raw: ''
      }
    },
    closeOut: { owner: true, status: 'ready', variant: 'standard', stopAt: 'pr', pr: { url: PR_URL, number: 12 }, message: null },
    ...overrides,
  };
}

function closeOut(status, extra = {}) {
  return { owner: true, status, variant: 'standard', stopAt: 'pr', pr: { url: PR_URL, number: 12 }, message: null, ...extra };
}

function decisionRow({ loopId = 'loop-1', decisionId = 'd-1', question = 'Proceed with the migration?', options = [], ifUnanswered = null, disposition = 'resumable', canReply = true, decisionCase = [], effect = 'resume' } = {}) {
  const decision = { decision_id: decisionId };
  if (question != null) decision.question = question;
  if (options.length) decision.options = options;
  if (ifUnanswered) decision.if_unanswered = ifUnanswered;
  return {
    decision, decisionCase,
    anchor: { loopId, issueId: 'uuid-900', issueIdentifier: 'LIN-900', workspaceUrlKey: 'ws-a', target: 'cli', followUpTo: null },
    stampLoopId: loopId, disposition, canReply, effect
  };
}

function waitingSession() {
  const session = fixtureSession({ completedAt: null });
  session.loops[1].terminalStatus = null;
  session.loops[1].terminalCompletedAt = null;
  session.loops[1].feedback = [
    { message: 'made some progress', url: null, urlLabel: null, timestamp: '2026-07-04T10:03:00.000Z' },
    { message: '[blocked] need a decision', url: null, urlLabel: null, timestamp: '2026-07-04T10:04:00.000Z' }
  ];
  return session;
}

// ── Cases ─────────────────────────────────────────────────────────────────────

const base = { urlKey: 'ws-a' };

const CASES = {
  'not-found': () => ({ run: null, runId: 'nope', urlKey: 'ws-a' }),
  'plain-terminal': () => ({ ...base, run: fixtureSession(), runTerminal: true }),
  'can-reply-terminal': () => ({ ...base, run: fixtureSession(), canReply: true, runTerminal: true }),
  // LIN-4537: was 'anchor-title-and-context'; the brief/recap context it also pinned is retired.
  'anchor-title': () => ({
    ...base,
    run: fixtureSession(),
    anchorIssueTitle: 'A distinct <title> & more',
    runTerminal: true,
  }),
  'credential-dead-token': () => {
    const session = fixtureSession();
    session.loops[0].agentTokenId = 'tok-1';
    session.loops[0].agentTokenLabel = 'dispatch-<bootstrap>';
    return { ...base, run: session, runTerminal: true, credentialByToken: { 'tok-1': 'credential_dead' } };
  },
  // LIN-4538 (P7a): the waiting session's open question is its record card (the decision rows are retired from the run page).
  'waiting-with-question-card': () => {
    const session = waitingSession();
    return {
      ...base,
      run: session,
      canReply: true,
      waiting: true,
      waitingMessage: 'need a decision',
      producerLoopId: 'loop-2',
      questionRecords: [{ questionId: 'q-902', asks: 'Which way?', options: ['yes', 'no'], recommended: 'yes', ifUnanswered: 'I will wait', taskId: 'task-901', ticket: 'LIN-901', runId: 'loop-2', askedAt: '2026-10-06T09:00:00.000Z', state: 'resumable', reason: null, interactive: true }],
      producer: { loopId: 'loop-2', target: 'cli', issueId: 'uuid-901', issueIdentifier: 'LIN-901', case: ['last words'] }
    };
  },
  // LIN-4532 (P2b): an open question record this run asked the person, pinned as its card beside the Steps (answerable: the run is parked).
  'question-records-pinned': () => ({
    ...base, run: fixtureSession({ runId: 'sess-abc' }), runTerminal: true,
    questionRecords: [{
      questionId: 'q-7', asks: 'Keep the old route?', options: ['keep', 'drop'], recommended: 'drop', ifUnanswered: 'keep it',
      taskId: 'task-901', ticket: 'LIN-901', runId: 'sess-abc', askedAt: '2026-10-06T09:00:00.000Z', state: 'resumable', reason: null, interactive: true,
    }],
  }),
  'running-no-pr-state': () => ({ ...base, run: fixtureSession({ completedAt: null, loops: [costLoop({ loopId: 'r1', terminalStatus: null })] }) }),
  'pr-state-open': () => ({ ...base, run: fixtureSession(), runTerminal: true, prState: { state: 'open', number: 12, checks: 'passing' } }),
  'pr-state-merged': () => ({ ...base, run: fixtureSession(), runTerminal: true, prState: { state: 'merged', number: 12, checks: null } }),
  'pr-state-unknown': () => ({ ...base, run: fixtureSession(), runTerminal: true, prState: { state: 'unknown', number: null, checks: null } }),
  'pr-state-none': () => ({ ...base, run: fixtureSession(), runTerminal: true, prState: { state: 'none', number: null, checks: null } }),
  'pr-line-hostile-ids': () => ({ ...base, urlKey: 'ws "a"&<b>', run: fixtureSession({ runId: 'sess/<x>&"y"' }) }),
  'paragraph-and-evidence-ready': () => ({ ...base, run: fixtureSession(), runTerminal: true, runParagraph: '  The run <did> a thing & finished.  ', runEvidence: runEvidenceFixture() }),
  'evidence-guest-closeout': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: { ...closeOut('ready'), owner: false } }) }),
  'closeout-not-ready': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: closeOut('not-ready', { message: 'no runner is set up for this workspace yet' }) }) }),
  'closeout-merged-elsewhere': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: closeOut('merged', { message: 'the pull request is already merged' }) }) }),
  'closeout-partial': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: closeOut('partial', { message: 'PR #12 merged · 1 more PR open' }) }) }),
  'closeout-closed': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: closeOut('closed', { message: 'the pull request was closed without merging' }) }) }),
  'closeout-unknown': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: closeOut('unknown', { message: 'the pull request could not be read — not checked' }) }) }),
  'closeout-multiple-prs': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: { owner: true, status: 'multiple-prs', pr: null, message: 'more than one PR: close each out on GitHub or with run this step' } }) }),
  'closeout-no-pr': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: { owner: true, status: 'no-pr', pr: null, message: null } }) }),
  'closeout-stepped-variant': () => ({ ...base, run: fixtureSession(), runTerminal: true, runEvidence: runEvidenceFixture({ closeOut: closeOut('ready', { variant: 'stepped', stopAt: null }) }) }),
  'priced-lineage': () => ({
    ...base,
    runTerminal: true,
    run: fixtureSession({
      loops: [
        costLoop({ loopId: 'r1', lineageId: 'R', iteration: 1, telemetry: { runtime: { ms: 1000 }, model: 'claude-opus-4-8', usage: { harness: 'claude-code', model: 'claude-opus-4-8', costUsd: 5 } } }),
        costLoop({ loopId: 'r2', lineageId: 'R', iteration: 2, followUpTo: 'r1', telemetry: { runtime: { ms: 1000 }, model: 'claude-opus-4-8', usage: { harness: 'claude-code', model: 'claude-opus-4-8', costUsd: 7 }, resources: { peakRssBytes: 512 * 1024 * 1024 } } }),
      ],
    })
  }),
  'stepped-with-proposals': () => ({
    ...base,
    canReply: true,
    run: fixtureSession({
      runId: 'stepped-1',
      completedAt: null,
      loops: [
        costLoop({ loopId: 'l1', lineageId: 'L', kind: 'plan', iteration: 1, target: 'cli' }),
        costLoop({ loopId: 'l2', lineageId: 'L', kind: 'implementation', iteration: 2, followUpTo: 'l1', target: 'cli', feedback: [{ message: '[ticket] LIN-901 Done — landed', url: null, urlLabel: null, timestamp: '2026-07-04T10:03:00.000Z' }] }),
        costLoop({ loopId: 'l3', lineageId: 'L', kind: 'close-out', iteration: 3, followUpTo: 'l2', target: 'cli', terminalStatus: null }),
      ],
    }),
    proposals: [
      { id: 'p1', runId: 'stepped-1', stepLoopId: 'l2', prompt: 'add a test', status: 'proposed' },
      { id: 'p2', runId: 'stepped-1', stepLoopId: 'no-such-loop', prompt: 'drop <it>', status: 'declined' }
    ]
  }),
};

// LIN-4623: the fixtures are written in the legacy per-row words; each loop is read as a run read gives it (its step
// view, tests/fixtures/legacy-loop-step.js), since the page reads only the step.
function renderCase(name) {
  const input = CASES[name]();
  const session = sessionWithSteps(input.run);
  // LIN-4687: the rail's local-workspace form carries a nonce minted at render time; every other byte is pinned.
  return normaliseFormNonces(renderRunPage({ ...input, run: session }, OPTIONS));
}

if (UPDATE) {
  const out = {};
  for (const name of Object.keys(CASES)) out[name] = renderCase(name);
  writeFileSync(GOLDEN_PATH, JSON.stringify(out, null, 2) + '\n');
}

describe('render-run golden pin (LIN-3311, owner page byte-identity)', () => {
  const golden = existsSync(GOLDEN_PATH) ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) : {};

  test('the case set matches the golden file exactly (no silent add/drop)', () => {
    assert.deepEqual(Object.keys(golden).sort(), Object.keys(CASES).sort());
  });

  for (const name of Object.keys(CASES)) {
    test(`owner render is byte-identical: ${name}`, () => {
      assert.ok(golden[name], `no golden entry for ${name}`);
      assert.equal(renderCase(name), golden[name]);
    });
  }

  test('rendering is deterministic (same input twice → same bytes)', () => {
    for (const name of Object.keys(CASES)) assert.equal(renderCase(name), renderCase(name), name);
  });

  // LIN-4553 (LIN-4546 piece 5): nothing a person reads on the run page is raw. A moment (a step dispatched, completed or parked,
  // a review's claim) reads in words through the shared moment piece (lib/components/time.js); the exact time stays in its
  // `datetime` and its hover title, never in the text.
  test('no ISO time in any case\'s visible text', () => {
    for (const name of Object.keys(CASES)) {
      const text = renderCase(name)
        .replace(/<script[\s\S]*?<\/script>/g, '')
        .replace(/<style[\s\S]*?<\/style>/g, '')
        .replace(/<[^>]*>/g, ' ');
      const iso = text.match(/\S{0,24}\s?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}\S*/g) || [];
      assert.deepEqual([...new Set(iso)], [], `${name}: an ISO time in the page's text`);
    }
  });
});

// The extracted `renderPrLine` must reproduce the PR line the pre-change page
// emitted inline, for every branch the golden cases cover: the neutral
// "checking" copy (live and ended), each known state's copy, and hostile ids.
describe('renderPrLine owner identity (LIN-3311)', () => {
  const golden = existsSync(GOLDEN_PATH) ? JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) : {};
  const prLineOf = html => {
    const m = /<div class="sess-pr-state"[\s\S]*?<\/div>/.exec(html);
    return m ? m[0] : null;
  };
  const pollUrl = (urlKey, sessionId) => `/workspace/${encodeURIComponent(urlKey)}/api/run/${encodeURIComponent(sessionId)}/pr-state`;

  const ROWS = [
    ['running-no-pr-state', { text: 'Checking for a pull request…', pollUrl: pollUrl('ws-a', 'sess-abc'), live: true }],
    ['plain-terminal', { text: 'Checking for a pull request…', pollUrl: pollUrl('ws-a', 'sess-abc'), live: false }],
    ['pr-state-open', { text: prStateCopy({ state: 'open', number: 12, checks: 'passing' }), pollUrl: pollUrl('ws-a', 'sess-abc'), live: false }],
    ['pr-state-merged', { text: prStateCopy({ state: 'merged', number: 12, checks: null }), pollUrl: pollUrl('ws-a', 'sess-abc'), live: false }],
    ['pr-state-unknown', { text: prStateCopy({ state: 'unknown', number: null, checks: null }), pollUrl: pollUrl('ws-a', 'sess-abc'), live: false }],
    ['pr-state-none', { text: prStateCopy({ state: 'none', number: null, checks: null }), pollUrl: pollUrl('ws-a', 'sess-abc'), live: false }],
    ['pr-line-hostile-ids', { text: 'Checking for a pull request…', pollUrl: pollUrl('ws "a"&<b>', 'sess/<x>&"y"'), live: true }],
  ];

  for (const [name, args] of ROWS) {
    test(`renderPrLine reproduces the golden PR line: ${name}`, () => {
      const expected = prLineOf(golden[name]);
      assert.ok(expected, `golden ${name} has a PR line`);
      assert.equal(renderPrLine(args), expected);
    });
  }

  test('the not-found body has no PR line', () => {
    assert.equal(prLineOf(golden['not-found']), null);
  });
});
