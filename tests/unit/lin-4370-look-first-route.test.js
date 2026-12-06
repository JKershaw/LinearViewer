// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4370 (LIN-4346 piece 4): code runs the look-first sequence (survey-task, then
 * survey-place, then scoping) at both recommendation seams.
 *
 * LIN-4520: an attempt is a dispatched run of its stage. A Survey's report comment is advice, never a step: a
 * comment with no run of its stage does not move the sequence (the comment-only cases are the runs-only expectation).
 *
 * Witnesses, in the ticket's order:
 *   - the step choice: empty trail → survey-task; with its run → survey-place; with both runs →
 *     scoping; a "Before you start" filing comment and no runs → survey-task;
 *   - each step attempted once: an ended Survey run with no comment moves on; a scoping run on
 *     record (ended with no record, queued, running, waiting) → the route returns nothing;
 *   - the hold: a person's comment after a Survey run holds until a run DISPATCHED after it; a
 *     comment posted mid-run still holds once that run ends; a Survey's own headed comment and a
 *     headed size ruling never hold;
 *   - every off-switch, and a resolved blocker that is not one; a run that ended `done` with an
 *     open `DECISION:` does not hold the route (verdict note 1: the engineering choice);
 *   - opposite Survey verdicts give the same route (advice, not a gate);
 *   - an answered question with no size decision yet: the facts line and scoping's `when` (LIN-4542);
 *   - a "## Size of the move" section in a description is ordinary text: nothing reads it (LIN-4542);
 *   - the LIN-4348 shape gets scoping once nothing holds it;
 *   - parity across both seams, recommend-and-dispatch dispatching the code-routed step with no
 *     model call, the Survey reading by kind in GET /issues/{id}/cost, and the trace naming the
 *     route;
 *   - the LIN-4369 handoff: a scoping run's final message with builder notes never reaches the
 *     prompt of the stage after it, while its size decision does (LIN-4542: a decision record);
 *   - waiting on a live run (close-out ledger item 2, since LIN-4392 the general live-stage
 *     wait in lib/run-live-wait.js): while a look-first step is queued or running,
 *     nothing else is sent, scoping included, and the ticket is not handed to the selector;
 *     recommend-and-dispatch refuses 409 STAGE_IN_FLIGHT naming the live dispatch, the UI
 *     stream says the same, and aborting a wedged step moves the sequence on.
 *   - LIN-4398: a gate-marked Periodical review's sequence is scoping alone (the Surveys are
 *     skipped, never described as attempted); its unmarked twin and the manual `kind` override
 *     are unchanged.
 *   - LIN-4497: the PR gate reads this ticket's own done implementation run (`pr`), not comment
 *     URLs: a sibling's PR quoted on a fresh leaf leaves survey-task; the terminal bound holds.
 *
 * Run with: node --test tests/unit/lin-4370-look-first-route.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { lookFirstStep, lookFirstOff, lookFirstSteps, holdingFinding, LOOK_FIRST_STEPS } from '../../lib/recommendation-look-first.js';
import { buildPeriodicalGateMarker, isPeriodicalReview } from '../../lib/periodicals.js';
import { liveWaitOf, STAGE_IN_FLIGHT_CODE } from '../../lib/run-live-wait.js';
import { getRecommendation, getRecommendationStream, setFetchImpl, setPromptTraceRecorder, buildSelectorArgs } from '../../lib/openrouter.js';
import { generatePrompt, PROMPT_TEMPLATES, deriveDispatchKind } from '../../lib/prompt-templates.js';
import { SURVEY_HEADINGS } from '../../lib/prompts/survey-words.js';
import { sealedDescription } from '../helpers/sealed-description.js';
import { stageRuns, recentRuns } from '../../lib/recent-runs.js';
import { BLIND_READ_KIND } from '../../lib/prompts/blind-read-words.js';
import { buildRouterPrompt } from '../../lib/stage-router.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { createWorkspaceApiRoutes } from '../../routes/workspace-api.js';
import { registerProvider } from '../../lib/providers/registry.js';
import { stubLineageIdentity } from '../fixtures/lineage-identity.js';
import { PromptTraceStore } from '../../lib/prompt-trace-store.js';
import { NO_REQUEST_RECORDS, withDefaults } from '../fixtures/request-usage-loader.js';
import { planFactsOf, planFactsNotMeasured } from '../../lib/records/plan-facts.js';
import { planRound, loopFactsFor } from '../helpers/plan-review-loop.js';

afterEach(() => { setFetchImpl(null); setPromptTraceRecorder(null); });

const OPEN = { name: 'Todo', type: 'unstarted' };
const ASKED = sealedDescription('Make the export button download a CSV.');
// LIN-4542: the retired size section, now ordinary text that nothing reads, and the size as it is recorded now: a standing
// decision by scoping on the task (prepareRecommendationInput's sizeDecisions).
const RECORD = (decidedBy = 'the standing policy') => `\n\n## Size of the move\n\n**Size:** just the task\n**Why:** the export only needs the download, and nothing nearby binds on it.\n**Cuts:** none\n**Decided by:** ${decidedBy}`;
const SIZED = [{ id: 'decision-s1', answer: 'just the task', why: 'the export only needs the download, and nothing nearby binds on it.', at: '2026-11-08T11:30:00.000Z' }];
const leaf = (over = {}) => ({ identifier: 'T-1', title: 'Export CSV', description: ASKED, state: OPEN, labels: [], ...over });

const T = (hm) => `2026-11-08T${hm}:00.000Z`;
const comment = (at, body) => ({ user: 'John', createdAt: T(at), body });
const surveyTask = (at, verdict = 'Just drill: the change is small.') => comment(at, `${SURVEY_HEADINGS['survey-task']}: T-1 @ abc123def\n\n${verdict}`);
const surveyPlace = (at, verdict = 'The place is fine.') => comment(at, `${SURVEY_HEADINGS['survey-place']}: T-1 @ abc123def\n\n${verdict}`);
// LIN-4535: a person's comment is its finding (lib/comment-ingest.js). A test comment made by `person` carries the flag the
// ctx helper reads as its finding; no comment's words decide it.
const person = (at, body = 'Hold this until the auth change lands.') => ({ ...comment(at, body), __person: true });
const findingsOf = (comments) => comments.filter(c => c.__person).map(c => ({ id: `finding-${c.createdAt}`, at: c.createdAt, accountId: 'john', says: c.body, ruling: c.body.trimEnd().endsWith('— Ruling recorded via Harbour') }));
const sizeRuling = (at) => comment(at, "## Size of the move (the person's call)\n\nJust the task, please.");
// A run fact as loadRecentRuns' allRuns carries it.
const run = (stage, dispatched, outcome = 'done', ended = dispatched) => ({ stage, at: T(outcome === 'queued' || outcome === 'running' ? dispatched : ended), outcome, dispatchedAt: T(dispatched) });
// LIN-4501: the person's words are the task's `asked` (prepareRecommendationInput reads them from the records store).
const WORDS = 'Make the export button download a CSV.';
// LIN-4504: "has a plan" is the records' (prepareRecommendationInput's planFacts, lib/records/plan-facts.js).
const NO_PLAN = planFactsOf({ task: { id: 'task-t1', kind: 'task', state: 'open' } });
const A_PLAN = planFactsOf({ task: { id: 'task-t1', kind: 'task', state: 'open' }, inside: [{ id: 'plan-t1', v: 1, kind: 'plan', state: 'kept', in: 'task-t1', to: 'implementation', at: T('09:00') }] });
const A_PIECE = planFactsOf({ task: { id: 'task-t1', kind: 'task', state: 'open', links: { piece: 'plan-t0' } }, piece: { id: 'plan-t0', v: 1, kind: 'plan', state: 'kept', in: 'task-t0', to: 'implementation', at: T('09:00') } });
// The loop's facts are records (LIN-4518 finding-527b8237): no plan-review verdict on record here, so the run is empty.
const ctx = (comments = [], allRuns = [], over = {}) => ({ parent: null, siblings: [], project: null, children: [], comments, personFindings: findingsOf(comments), planReviewLoop: loopFactsFor([], findingsOf(comments)), focusedChild: null, attachments: [], runs: [], allRuns, asked: WORDS, planFacts: NO_PLAN, sizeDecisions: [], ...over });
const stepOf = (issue, context) => lookFirstStep(issue, context)?.step ?? null;

describe('step choice: survey-task, then survey-place, then scoping, each once', () => {
  test('an unsized leaf with an empty trail gets survey-task; with that Survey run, survey-place; with both, scoping', () => {
    assert.deepEqual(LOOK_FIRST_STEPS, ['survey-task', 'survey-place', 'scoping']);
    assert.equal(stepOf(leaf(), ctx()), 'survey-task');
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00')], [run('survey-task', '09:50', 'done', '10:00')])), 'survey-place');
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00'), surveyPlace('10:30')], [run('survey-task', '09:50', 'done', '10:00'), run('survey-place', '10:20', 'done', '10:30')])), 'scoping');
  });

  // LIN-4520 (was: a Survey comment alone gave survey-place): the attempt is the run, so a report with no run of its
  // stage is not an attempt and the sequence has not moved past survey-task.
  test('a Survey report comment with no run of its stage is not an attempt: the route stays on survey-task', () => {
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00')])), 'survey-task');
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00'), surveyPlace('10:30')])), 'survey-task');
  });

  test('a "Before you start" comment and no runs gets survey-task (the LIN-4347/4350 shape)', () => {
    const filing = person('09:00', 'Before you start: read the area notes and LIN-4252 first.');
    assert.equal(stepOf(leaf(), ctx([filing])), 'survey-task');
    // Filing comments stay filing context once the sequence has started.
    assert.equal(stepOf(leaf(), ctx([filing, surveyTask('10:00')], [run('survey-task', '09:30')])), 'survey-place');
  });

  test('an ended survey-task run with no comment moves on, and is not sent again', () => {
    for (const outcome of ['done', 'failed', 'aborted', 'closed']) {
      assert.equal(stepOf(leaf(), ctx([], [run('survey-task', '10:00', outcome, '10:20')])), 'survey-place', outcome);
    }
  });

  test('a scoping run on record, whatever its outcome, and no record: the route returns nothing (falls through once)', () => {
    const surveys = [surveyTask('10:00'), surveyPlace('10:30')];
    for (const outcome of ['done', 'failed', 'queued', 'running']) {
      const runs = [run('survey-task', '09:50'), run('survey-place', '10:20'), run('scoping', '11:00', outcome, '11:20')];
      assert.equal(lookFirstStep(leaf(), ctx(surveys, runs)), null, outcome);
      assert.equal(lookFirstOff(leaf(), ctx(surveys, runs)), null, `${outcome}: the route applies, every step is attempted`);
    }
    // Waiting: the route is off before the step choice (the newest run waits on a person).
    const waiting = [run('survey-task', '09:50'), run('scoping', '11:00', 'waiting on a person', '11:20')];
    assert.equal(lookFirstStep(leaf(), ctx(surveys, waiting)), null);
  });

  test('Survey comments that say opposite things give the same route (advice, not a gate)', () => {
    const runs = [run('survey-task', '09:50', 'done', '10:00'), run('survey-place', '10:20', 'done', '10:30')];
    const wrong = [surveyTask('10:00', 'This is the wrong work: the export belongs elsewhere.'), surveyPlace('10:30', 'Rebuild the whole area first.')];
    const drill = [surveyTask('10:00', 'Just drill.'), surveyPlace('10:30', 'Nothing to tidy.')];
    assert.equal(stepOf(leaf(), ctx(wrong, runs)), 'scoping');
    assert.equal(stepOf(leaf(), ctx(drill, runs)), 'scoping');
  });
});

describe('waiting on a live run: the live-stage wait holds the sequence (LIN-4392 folded it in)', () => {
  const live = (stage, dispatched, outcome = 'running') => ({ ...run(stage, dispatched, outcome), id: `${stage}-${dispatched}` });
  const waitOf = (context) => liveWaitOf(context.allRuns)?.wait ?? null;

  test('survey-task running and survey-place queued: wait on survey-place, never scoping (review\'s repro)', () => {
    const context = ctx([], [live('survey-task', '10:00'), live('survey-place', '10:05', 'queued')]);
    assert.deepEqual(waitOf(context), { kind: 'survey-place', id: 'survey-place-10:05', dispatchedAt: T('10:05'), outcome: 'queued' });
  });

  test('survey-task taken and silent: wait on survey-task (close-out shape a)', () => {
    const context = ctx([], [live('survey-task', '10:00')]);
    assert.equal(waitOf(context).kind, 'survey-task');
    assert.match(liveWaitOf(context.allRuns).why, /survey-task is still running .*the next step is chosen once it ends/);
  });

  test('survey-task done with its comment, survey-place taken and silent: wait, not scoping (close-out shape b)', () => {
    const context = ctx([surveyTask('10:20')], [run('survey-task', '10:00', 'done', '10:20'), live('survey-place', '10:30')]);
    assert.equal(waitOf(context).kind, 'survey-place');
  });

  test('scoping queued or running after both Surveys: wait on it', () => {
    const surveys = [surveyTask('10:00'), surveyPlace('10:30')];
    for (const outcome of ['queued', 'running']) {
      const context = ctx(surveys, [run('survey-task', '09:50'), run('survey-place', '10:20'), live('scoping', '11:00', outcome)]);
      assert.equal(waitOf(context).kind, 'scoping', outcome);
    }
  });

  test('another stage live: wait on it, whether or not a step is still to come (the general rule)', () => {
    assert.equal(waitOf(ctx([], [live('research', '10:00')])).kind, 'research');
    const finished = [run('survey-task', '09:50'), run('survey-place', '10:20'), run('scoping', '11:00', 'failed', '11:20'), live('implementation', '12:00')];
    assert.equal(waitOf(ctx([], finished)).kind, 'implementation', 'LIN-4370 left this to the selector; LIN-4392 waits');
  });

  test('when the wait is skipped (force/followUpTo), a live step counts as attempted and the next step is picked', () => {
    assert.equal(stepOf(leaf(), ctx([], [live('survey-task', '10:00')])), 'survey-place');
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:20')], [run('survey-task', '10:00', 'done', '10:20'), live('survey-place', '10:30')])), 'scoping');
  });

  test('an ended run waits on nothing; a run waiting on a person is not live', () => {
    assert.equal(waitOf(ctx([], [run('survey-task', '10:00', 'failed', '10:10')])), null);
    assert.equal(waitOf(ctx([], [run('survey-task', '10:00', 'waiting on a person', '10:10')])), null);
  });
});

describe('the hold: a person\'s word after work started outranks the sequence', () => {
  test('a person\'s comment after a Survey run, with no later run, turns the route off; a later dispatched run releases it', () => {
    const comments = [surveyTask('10:00'), person('10:30')];
    const before = [run('survey-task', '09:40', 'done', '10:00')];
    assert.equal(stepOf(leaf(), ctx(comments, before)), null);
    assert.equal(lookFirstOff(leaf(), ctx(comments, before)), "a person's comment holds it");
    const after = [...before, run('research', '11:00', 'done', '11:30')];
    assert.equal(stepOf(leaf(), ctx(comments, after)), 'survey-place', 'resumes once a later run is dispatched');
  });

  test('a comment posted mid-run, then that run ends: still held (dispatch time, not end time)', () => {
    const comments = [person('10:10')];
    const midRun = [run('survey-task', '10:00', 'done', '10:30')];
    assert.equal(stepOf(leaf(), ctx(comments, midRun)), null);
    assert.ok(holdingFinding(findingsOf(comments), midRun));
  });

  test('a Survey\'s own headed comment never holds, and neither does a headed size ruling', () => {
    const runs = [run('survey-task', '09:40', 'done', '10:00')];
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00')], runs)), 'survey-place');
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00'), sizeRuling('10:40')], runs)), 'survey-place');
  });

  test('the sequence starts at the ticket\'s first run: a person\'s comment after it holds, one before it is filing context', () => {
    const survey = [run('survey-task', '09:40', 'done', '10:00')];
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00'), person('10:30')], survey)), null);
    // Before the first run, a person's comment is filing context.
    assert.equal(stepOf(leaf(), ctx([person('09:30'), surveyTask('10:00')], [run('survey-task', '09:50', 'done', '10:00')])), 'survey-place');
  });

  // LIN-4520 (was: a hand-run Survey comment with no run started the sequence, so a later person's comment held it,
  // null). Runs decide the start: with no run there is no sequence, so the comment is filing context and nothing holds.
  test('with no run on record a Survey comment does not start the sequence, so a later person\'s comment does not hold it', () => {
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:00'), person('10:30')])), 'survey-task');
  });
});

describe('when the route is off', () => {
  const asOff = (issue, context, reason) => {
    assert.equal(lookFirstStep(issue, context), null, reason);
    assert.equal(lookFirstOff(issue, context), reason);
  };

  test('a plan, a PR, a size decision, children, no asked words on its task, completed or canceled, an open blocker, a waiting run, unknown runs', () => {
    asOff(leaf(), ctx([], [], { planFacts: A_PLAN }), 'has a plan');
    asOff(leaf(), ctx([], [], { planFacts: A_PIECE }), 'has a plan');
    asOff(leaf(), ctx([], [], { planFacts: planFactsNotMeasured('no records store') }), 'plan facts not measured');
    asOff(leaf(), ctx([], [], { planFacts: undefined }), 'plan facts not measured');
    // LIN-4497: the gate reads the implementation run's own PR, not a comment's URL (see the LIN-4497 block).
    asOff(leaf(), ctx([], stageRuns([{ id: 'im0', kind: 'implementation', status: 'taken', dispatchedAt: T('10:00'), feedback: [{ message: '[done] Built.', url: 'https://github.com/o/r/pull/7', timestamp: T('10:20') }] }])), 'has its own PR');
    // LIN-4542: the size is a standing decision by scoping on the task; decisions not read turn the route off, as plan facts do.
    asOff(leaf(), ctx([], [], { sizeDecisions: SIZED }), 'size decided');
    asOff(leaf(), ctx([], [], { sizeDecisions: null }), 'size decisions not measured');
    asOff(leaf(), ctx([], [], { sizeDecisions: undefined }), 'size decisions not measured');
    asOff(leaf(), ctx([], [], { children: [{ identifier: 'T-2', state: OPEN }] }), 'not a leaf');
    // LIN-4501: a task with no `asked` is off, whatever the description holds (a sealed block included).
    asOff(leaf(), ctx([], [], { asked: null }), 'no asked words on its task');
    asOff(leaf({ state: { name: 'Done', type: 'completed' } }), ctx(), 'completed or canceled');
    asOff(leaf({ state: { name: 'Canceled', type: 'canceled' } }), ctx(), 'completed or canceled');
    asOff(leaf({ blockedBy: [{ identifier: 'T-9', state: { name: 'In Progress', type: 'started' } }] }), ctx(), 'open blocker');
    asOff(leaf(), ctx([], [run('survey-task', '10:00', 'waiting on a person', '10:20')]), 'newest run waiting on a person');
    asOff(leaf(), ctx([], null), 'runs unknown');
  });

  test('a resolved blocker does not turn it off', () => {
    const issue = leaf({ blockedBy: [{ identifier: 'T-9', state: { name: 'Done', type: 'completed' } }, { identifier: 'T-8', state: { name: 'Canceled', type: 'canceled' } }] });
    assert.equal(stepOf(issue, ctx()), 'survey-task');
  });

  test('LIN-4504 poisoned description: plan text in the description or a comment is not a plan, and records win both ways', () => {
    // The text says a plan; the records say none: the sequence runs.
    const planText = leaf({ description: `${ASKED}\n\n## Implementation Plan\n\nThe plan.\n\nfits one session\n\nplan-review due: no` });
    assert.equal(stepOf(planText, ctx([comment('10:00', '## Plan\n\nThe plan in a comment.')])), 'survey-task');
    // A parent's description plan is not the child's plan either.
    const parent = { identifier: 'T-0', description: '## Implementation Plan\n\nThe parent plan.' };
    assert.equal(stepOf(leaf(), ctx([], [], { parent })), 'survey-task');
    // The text says nothing; the records hold a plan: off.
    assert.equal(lookFirstOff(leaf(), ctx([], [], { planFacts: A_PLAN })), 'has a plan');
  });

  test('verdict note 1: a run that ended done with an open DECISION: does not hold the route (the remaining steps proceed once each)', () => {
    const rows = [{ kind: 'research', status: 'taken', dispatchedAt: T('10:00'), feedback: [
      { message: '[working] started', timestamp: T('10:01') },
      { message: '[done] Research posted. DECISION: {"decision_id":"d1","question":"Export to S3 too?","options":[{"id":"y","label":"Yes"},{"id":"n","label":"No"}]}', timestamp: T('10:30') }
    ] }];
    const allRuns = stageRuns(rows);
    assert.equal(allRuns.at(-1).outcome, 'done', 'a DECISION: on the way to done does not read as waiting on a person');
    assert.equal(stepOf(leaf(), ctx([comment('10:30', '## Research\n\nFindings. DECISION: {"decision_id":"d1"}')], allRuns)), 'survey-task');
  });
});

describe('an answered question with no size decision yet, and the in-flight shapes', () => {
  // LIN-4542 (was: a "pending a ruling" size section plus an answered ruling). Scoping asked about a cut and wrote no
  // decision; the person answered. The facts line reads "not decided", and scoping's `when` covers it (the answer resumes
  // the scoping run that asked; when that run was stopped, the selector can still send scoping).
  test('the facts line reads "not decided" and scoping\'s `when` covers the answered question', () => {
    const comments = [surveyTask('10:00'), surveyPlace('10:30')];
    const runs = [run('survey-task', '09:40', 'done', '10:00'), run('survey-place', '10:20', 'done', '10:30'), run('scoping', '11:00', 'done', '11:20')];
    const answered = { answeredQuestions: [{ questionId: 'question-q1', at: T('12:00') }] };
    const prompt = buildRouterPrompt(buildSelectorArgs(leaf(), ctx(comments, runs, answered)));
    assert.match(prompt, /- Size of the move: not decided\n/);
    assert.match(PROMPT_TEMPLATES.scoping.route.when, /a person has answered scoping's question on the size and the size of the move still reads not decided/);
    assert.match(prompt, /- `scoping`: [^\n]*\n  When: [^\n]*has answered scoping's question on the size and the size of the move still reads not decided/);
    assert.equal(lookFirstStep(leaf(), ctx(comments, runs, answered)), null, 'scoping was attempted, so the route stands aside and scoping\'s `when` carries it');
  });

  test('a decision the records could not read is "not measured", never "not decided"', () => {
    const prompt = buildRouterPrompt(buildSelectorArgs(leaf(), ctx([], [], { sizeDecisions: null })));
    assert.match(prompt, /- Size of the move: not measured \(the records could not be read\)\n/);
  });

  // LIN-4542: the guard and the reader are gone, so a size section in a description is no longer special.
  test('a "## Size of the move" section in a description is ordinary text: it neither turns the route off nor sizes the ticket', () => {
    const issue = leaf({ description: ASKED + RECORD() });
    assert.equal(lookFirstOff(issue, ctx()), null);
    assert.equal(stepOf(issue, ctx()), 'survey-task');
    assert.match(buildRouterPrompt(buildSelectorArgs(issue, ctx())), /- Size of the move: not decided\n/);
  });

  test('the LIN-4348 shape (Survey comments, a headed size comment, no record) is unsized and gets scoping once nothing holds it', () => {
    const runs = [run('survey-task', '09:00', 'done', '09:20'), run('survey-place', '09:30', 'done', '09:50')];
    const comments = [surveyTask('09:20'), surveyPlace('09:50'), sizeRuling('10:00')];
    assert.equal(stepOf(leaf(), ctx(comments, runs)), 'scoping');
    // A later plain person's comment (LIN-4348 had one at 10:15) holds it until another run is dispatched.
    const held = [...comments, person('10:15', 'Also cover the PDF export.')];
    assert.equal(stepOf(leaf(), ctx(held, runs)), null);
    assert.equal(stepOf(leaf(), ctx(held, [...runs, run('research', '11:00', 'done', '11:40')])), 'scoping');
  });
});

describe('both seams take the same code route, with no model call', () => {
  const noModel = () => setFetchImpl(async () => { throw new Error('the model must not be called on the look-first route'); });
  const cases = [
    ['survey-task', ctx()],
    ['survey-place', ctx([surveyTask('10:00')], [run('survey-task', '09:40', 'done', '10:00')])],
    ['scoping', ctx([surveyTask('10:00'), surveyPlace('10:30')], [run('survey-task', '09:40'), run('survey-place', '10:10')])]
  ];

  for (const [step, context] of cases) {
    test(`${step}: getRecommendation and getRecommendationStream give the same step and the generated stage prompt`, async () => {
      noModel();
      const traces = [];
      setPromptTraceRecorder((t) => { traces.push(t); });
      const buffered = await getRecommendation(leaf(), context, { apiKey: 'stub', model: 'x' });
      const events = [];
      const streamed = await getRecommendationStream(leaf(), context, { apiKey: 'stub', model: 'x' }, (type, data) => events.push([type, data]));
      for (const rec of [buffered, streamed]) {
        assert.equal(rec.codeRoute, 'look-first');
        assert.equal(rec.recommendedAction, step);
        assert.equal(deriveDispatchKind(rec.recommendedAction), step);
        assert.equal(rec.prompt, generatePrompt(step, leaf(), context).prompt);
      }
      assert.deepEqual(events.filter(([t]) => t === 'delta').map(([, d]) => d.section), ['reasoning', 'prompt']);
      assert.equal(events.filter(([t]) => t === 'delta').map(([, d]) => d.content)[1], buffered.prompt, 'the stream emits the whole prompt');
      assert.equal(events.at(-1)[0], 'done');
      assert.deepEqual(traces.map(t => [t.codeRoute, t.finishReason]), [['look-first', 'code-route'], ['look-first', 'code-route']], 'the trace names which route fired');
    });
  }

  test('a live-stage wait on a look-first ticket: both seams return no step and no prompt, ask no model, and trace it apart', async () => {
    noModel();
    const traces = [];
    setPromptTraceRecorder((t) => { traces.push(t); });
    const context = ctx([surveyTask('10:20')], [run('survey-task', '10:00', 'done', '10:20'), { ...run('survey-place', '10:30', 'running'), id: 'sp-1' }]);
    const buffered = await getRecommendation(leaf(), context, { apiKey: 'stub', model: 'x' });
    const events = [];
    const streamed = await getRecommendationStream(leaf(), context, { apiKey: 'stub', model: 'x' }, (type, data) => events.push([type, data]));
    for (const rec of [buffered, streamed]) {
      assert.equal(rec.codeRoute, 'live-wait');
      assert.equal(rec.recommendedAction, null);
      assert.equal(rec.prompt, null);
      assert.deepEqual(rec.liveWait, { kind: 'survey-place', id: 'sp-1', dispatchedAt: T('10:30'), outcome: 'running' });
    }
    assert.deepEqual(events.filter(([t]) => t === 'delta').map(([, d]) => d.section), ['reasoning'], 'no prompt is streamed');
    assert.equal(events.at(-1)[0], 'done');
    assert.deepEqual(traces.map(t => [t.codeRoute, t.finalPrompt]), [['live-wait', null], ['live-wait', null]], 'never counted as a look-first step sent');
  });

  test('the trace store keeps which code route fired (it used to drop the field)', async () => {
    const store = new PromptTraceStore();
    assert.equal((await store.record({ finishReason: 'code-route', codeRoute: 'look-first' })).codeRoute, 'look-first');
    assert.equal((await store.record({ finishReason: 'stop' })).codeRoute, null, 'a model-routed call names no code route');
  });

  test('the review loop bound still comes first, and keeps its own trace name', async () => {
    noModel();
    const rc = (at) => comment(at, '### Plan Review Verdict\n\nFinding.\n\n**Verdict: Request Changes.**');
    // Three plan-review verdicts on record (no findings counted): the loop's facts are the records, not the comments above.
    const rounds = ['10:00', '11:00', '12:00'].map((hm) => planRound(T(hm), 'request-changes'));
    const rec = await getRecommendation(leaf(), ctx([rc('10:00'), rc('11:00'), rc('12:00')], [], { planReviewLoop: loopFactsFor(rounds) }), { apiKey: 'stub', model: 'x' });
    assert.equal(rec.codeRoute, 'blocked');
  });

  test('with the route off, the model is asked as before', async () => {
    const calls = [];
    setFetchImpl(async (url, opts = {}) => {
      calls.push(1);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '## Reasoning\n→ **plan**' }, finish_reason: 'stop' }], usage: { completion_tokens: 3 } }) };
    });
    const rec = await getRecommendation(leaf(), ctx([], [], { sizeDecisions: SIZED }), { apiKey: 'stub', model: 'x' });
    assert.equal(calls.length, 1);
    assert.equal(rec.codeRoute, undefined);
    assert.equal(rec.recommendedAction, 'plan');
  });
});

// ── Wired: recommend-and-dispatch, the UI stream and the cost read ─────────────

const PROVIDER = 'lin4370-look-first-fake';
const ISSUES = {};
registerProvider({
  name: PROVIDER,
  ui: { write: true, comments: true, estimates: false, subtasks: true, displayName: 'Linear' },
  supports: () => true,
  async fetchRecommendationContext(_scope, id) { return ISSUES[id]; },
  async fetchIssueContext(_scope, id) { return ISSUES[id]; }
});
const setIssue = (issue, comments = []) => {
  const c = { issue: { id: `id-${issue.identifier}`, url: `https://example.test/${issue.identifier}`, createdAt: T('08:00'), ...issue }, parent: null, siblings: [], project: null, children: [], comments, focusedChild: null, attachments: [] };
  ISSUES[issue.identifier] = c;
  ISSUES[c.issue.id] = c;
};

const runStore = (rows, live = []) => ({
  listItems: async (urlKey, { issueIdentifier } = {}) => live.filter(r => r.issueIdentifier === issueIdentifier),
  listHistory: async (urlKey, { issueIdentifier } = {}) => ({ items: rows.filter(r => r.issueIdentifier === issueIdentifier), total: rows.length })
});

// LIN-4501: the ticket's task holds the person's words, read by prepareRecommendationInput (askedForTicket). Only the
// words: every other records read fails inside its own guard, so the open findings stay "not read", as before records.
const askedRecords = (words = WORDS, { decisions = [] } = {}) => ({
  askedForTicket: async () => words,
  // LIN-4535: the ticket's task and its person findings (none here: the harness's comments are not ingested).
  taskForTicket: async (_urlKey, ticket) => `task-${ticket}`,
  // LIN-4542: the task's standing decisions (the size of the move, when scoping wrote one); no other record here.
  find: async (_urlKey, { kind, state, inRef } = {}) => (kind === 'decision' && state === 'stands' ? decisions.filter((d) => d.in === inRef) : []),
  askedForTickets: async (_urlKey, tickets) => new Map(tickets.filter(Boolean).map((t) => [t, words])),
  // LIN-4504: the ticket's plan facts, read by the same entrance; no plan record here.
  planFactsForTickets: async (_urlKey, tickets) => new Map(tickets.filter(Boolean).map((t) => [t, NO_PLAN]))
});

function proxyApp({ rows = [], items = [], live = [], decisions = [] } = {}) {
  const app = express();
  app.use(express.json());
  app.use(withDefaults(createProxyRoutes, 0, { requestUsageLoader: NO_REQUEST_RECORDS })({
    proxyTokenStore: { createToken: async () => ({ token: 'test-bootstrap', kind: 'bootstrap', scope: 'readWrite' }), validateToken: async () => ({ grants: ['dispatch'], workspaceId: 'ws-acme', tokenId: 't1', urlKey: 'acme', label: 'test', scope: 'readWrite', createdBy: 'u1' }) },
    proxyEventStore: { recordEvent: async () => {} },
    resolveWorkspaceAccess: async () => ({ token: 'live-access-token', reason: 'ok', provider: PROVIDER }),
    getWorkspaceAccessToken: async () => 'live-access-token',
    getWorkspaceOpenRouterKey: async () => 'sk-test-key',
    agentStatusStore: {},
    dispatchQueueStore: {
      addItem: async (urlKey, item) => { const row = { _id: `disp-${items.length + 1}`, id: `disp-${items.length + 1}`, dispatchedAt: T('13:00'), ...item }; items.push(row); return row; },
      lineageIdentityRows: stubLineageIdentity(() => rows),
      ...runStore(rows, live)
    },
    workspaceFromUrl: (req, res, next) => next(),
    workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
    freeTierStore: { tryUse: async () => ({ allowed: true }), checkRun: async () => ({ allowed: true, runsUsed: 0, limit: 10, remaining: 10, resetsAt: null }) },
    recordsStore: askedRecords(WORDS, { decisions })
  }));
  return app;
}

function uiApp({ rows = [], live = [] } = {}) {
  const app = express();
  app.use(express.json());
  app.use(createWorkspaceApiRoutes({
    workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: req.params.urlKey, provider: PROVIDER, accessToken: 'ws-token' }; req.session = { openRouterApiKey: 'sk-test', features: {} }; next(); },
    freeTierStore: { tryUse: async () => ({ allowed: true }) },
    workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
    getOpenRouterSource: () => null,
    userPreferencesStore: {}, customPromptsStore: {}, reportHistoryStore: {}, agentStatusStore: {}, promptTraceStore: {},
    dispatchQueueStore: runStore(rows, live),
    recordsStore: askedRecords()
  }));
  return app;
}

async function request(app, path, { method = 'GET', body } = {}) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const opts = { method, headers: { Authorization: 'Bearer anything' } };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const res = await fetch(`http://127.0.0.1:${port}${path}`, opts);
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, text };
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

const streamedPrompt = (text) => text.split('\n\n').filter(Boolean).map(block => {
  const data = block.split('\n').find(l => l.startsWith('data: '));
  return data ? JSON.parse(data.slice(6)) : null;
}).filter(d => d?.section === 'prompt').map(d => d.content).join('');

const doneRow = (kind, dispatched, ended, message = '[done] finished', over = {}) => ({
  id: `${kind}-${dispatched}`, kind, status: 'taken', issueIdentifier: 'LF-1', dispatchedAt: T(dispatched), stepId: `${kind}-${dispatched}`,
  feedback: [{ kind: 'progress', message: '[working] started', timestamp: T(dispatched) }, { kind: 'progress', message, timestamp: T(ended) }], ...over
});

describe('wired: recommend-and-dispatch dispatches the code-routed step, the UI stream shows the same one', () => {
  const noModel = () => setFetchImpl(async () => { throw new Error('the model must not be called on the look-first route'); });

  test('a fresh ticket: survey-task is dispatched with no model call, and the UI stream streams the same prompt', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }));
    const items = [];
    const { status, body } = await request(proxyApp({ items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-1' } });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.kind, 'survey-task');
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'survey-task');
    const expected = generatePrompt('survey-task', ISSUES['LF-1'].issue, ISSUES['LF-1']).prompt;
    assert.ok(items[0].prompt.startsWith(expected.slice(0, 200)), 'the dispatched body is the survey-task prompt');

    const ui = await request(uiApp(), '/workspace/acme/api/recommend/LF-1/stream');
    assert.equal(ui.status, 200);
    assert.equal(streamedPrompt(ui.text), expected);
  });

  test('after an ended survey-task run with no comment, survey-place is dispatched; after both Surveys, scoping', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }));
    let items = [];
    let res = await request(proxyApp({ rows: [doneRow('survey-task', '10:00', '10:20')], items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-1' } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(items[0].kind, 'survey-place');

    setIssue(leaf({ identifier: 'LF-1' }), [surveyTask('10:20'), surveyPlace('10:50')]);
    items = [];
    res = await request(proxyApp({ rows: [doneRow('survey-task', '10:00', '10:20'), doneRow('survey-place', '10:30', '10:50')], items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-1' } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(items[0].kind, 'scoping');
  });

  test('a code-routed Survey dispatch shows by kind in GET /issues/{id}/cost', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }));
    const items = [];
    await request(proxyApp({ items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-1' } });
    const [dispatched] = items;
    const ran = { ...dispatched, status: 'taken', stepId: dispatched.id, dispatchedAt: new Date(Date.now() - 3600000).toISOString(),
      feedback: [{ kind: 'usage', timestamp: new Date(Date.now() - 1800000).toISOString(), message: '[usage] {"model":"anthropic/claude-sonnet-5","costUsd":0.8}' }] };
    const { status, body } = await request(proxyApp({ rows: [ran] }), '/api/proxy/issues/LF-1/cost');
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.workerSessions.map(s => s.kind), ['survey-task']);
  });
});

describe('wired: while a look-first step is live, recommend-and-dispatch sends nothing (close-out ledger item 2)', () => {
  const noModel = () => setFetchImpl(async () => { throw new Error('neither the model nor the selector may be asked while a look-first step is live'); });
  const silentRow = (kind, dispatched) => ({ id: `${kind}-${dispatched}`, kind, status: 'taken', issueIdentifier: 'LF-1', dispatchedAt: T(dispatched), stepId: `${kind}-${dispatched}`,
    feedback: [{ kind: 'progress', message: '[working] started', timestamp: T(dispatched) }] });
  const queuedRow = (kind, dispatched) => ({ id: `${kind}-${dispatched}`, kind, issueIdentifier: 'LF-1', dispatchedAt: T(dispatched) });
  const recommendAndDispatch = (opts, body = { issueIdentifier: 'LF-1' }) => request(proxyApp(opts), '/api/proxy/recommend-and-dispatch', { method: 'POST', body });

  test('(a) survey-task taken and silent, survey-place pending: 409 STAGE_IN_FLIGHT, nothing enqueued', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }));
    const items = [];
    const res = await recommendAndDispatch({ rows: [silentRow('survey-task', '10:00')], live: [queuedRow('survey-place', '10:05')], items });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, STAGE_IN_FLIGHT_CODE);
    assert.equal(res.body.kind, 'survey-place');
    assert.equal(res.body.id, 'survey-place-10:05', 'names the live dispatch to adopt');
    assert.equal(res.body.issueIdentifier, 'LF-1');
    assert.match(res.body.error, /abort it/);
    assert.equal(items.length, 0, 'no scoping row beside the live Surveys');
  });

  test('(b) survey-task done with its comment, survey-place taken and silent: 409, no scoping; the UI stream says the same', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }), [surveyTask('10:20')]);
    const rows = [doneRow('survey-task', '10:00', '10:20'), silentRow('survey-place', '10:30')];
    const items = [];
    const res = await recommendAndDispatch({ rows, items });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, STAGE_IN_FLIGHT_CODE);
    assert.equal(res.body.kind, 'survey-place');
    assert.equal(res.body.id, 'survey-place-10:30');
    assert.equal(items.length, 0);

    const ui = await request(uiApp({ rows }), '/workspace/acme/api/recommend/LF-1/stream');
    assert.equal(ui.status, 200);
    assert.equal(streamedPrompt(ui.text), '', 'no prompt is streamed');
    assert.match(ui.text, /event: error/);
    assert.match(ui.text, /STAGE_IN_FLIGHT/);
  });

  test('scoping live after both Surveys: 409 on scoping, and the selector is not asked', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }), [surveyTask('10:20'), surveyPlace('10:50')]);
    const items = [];
    const res = await recommendAndDispatch({ rows: [doneRow('survey-task', '10:00', '10:20'), doneRow('survey-place', '10:30', '10:50'), silentRow('scoping', '11:00')], items });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.kind, 'scoping');
    assert.equal(items.length, 0);
  });

  test('wedge recovery: once the silent survey-place is aborted, the next recommend-and-dispatch sends scoping', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }), [surveyTask('10:20')]);
    const abort = { id: 'abort-1', kind: 'custom', abort: true, abortTo: 'survey-place-10:30', status: 'taken', issueIdentifier: 'LF-1', dispatchedAt: T('11:05'),
      feedback: [{ kind: 'progress', message: '[aborted] cancelled by the orchestrator', timestamp: T('11:06') }] };
    const items = [];
    const res = await recommendAndDispatch({ rows: [doneRow('survey-task', '10:00', '10:20'), silentRow('survey-place', '10:30'), abort], items });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(items[0].kind, 'scoping', 'the aborted survey-place counts as attempted');
  });

  test('re-sending the live step by hand stays possible: the "kind" override is not the route', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }), [surveyTask('10:20')]);
    const items = [];
    const res = await recommendAndDispatch({ rows: [doneRow('survey-task', '10:00', '10:20'), silentRow('survey-place', '10:30')], items }, { issueIdentifier: 'LF-1', kind: 'survey-place' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(items[0].kind, 'survey-place');
  });
});

describe('wired: the read surfaces carry the wait too (review fix 1: the proxy GET, the buffered GET, a parent\'s stream)', () => {
  const noModel = () => setFetchImpl(async () => { throw new Error('the model must not be asked on a live-stage wait'); });
  const silentRow = (kind, dispatched) => ({ id: `${kind}-${dispatched}`, kind, status: 'taken', issueIdentifier: 'LF-1', dispatchedAt: T(dispatched), stepId: `${kind}-${dispatched}`,
    feedback: [{ kind: 'progress', message: '[working] started', timestamp: T(dispatched) }] });
  const queuedRow = (kind, dispatched) => ({ id: `${kind}-${dispatched}`, kind, issueIdentifier: 'LF-1', dispatchedAt: T(dispatched) });
  // Close-out shape (a): survey-task taken and silent, survey-place queued.
  const shapeA = () => ({ rows: [silentRow('survey-task', '10:00')], live: [queuedRow('survey-place', '10:05')] });
  const WAIT = { kind: 'survey-place', id: 'survey-place-10:05', dispatchedAt: T('10:05'), outcome: 'queued' };

  test('(a) GET /api/proxy/issues/:id/recommend: 200, prompt and kind null, liveWait naming the live dispatch', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }));
    const res = await request(proxyApp(shapeA()), '/api/proxy/issues/LF-1/recommend');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.prompt, null);
    assert.equal(res.body.recommendedAction, null);
    assert.equal(res.body.kind, null, JSON.stringify(res.body));
    assert.deepEqual(res.body.liveWait, WAIT);
  });

  test('(b) the workspace buffered recommendation GET carries liveWait, with no prompt', async () => {
    noModel();
    setIssue(leaf({ identifier: 'LF-1' }));
    const res = await request(uiApp(shapeA()), '/workspace/acme/api/recommend/LF-1');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.prompt, null);
    assert.deepEqual(res.body.liveWait, WAIT);
  });

  test('(c) a parent\'s task-page stream that descends to the waiting child emits STAGE_IN_FLIGHT, not the generic unresolved error', async () => {
    setIssue(leaf({ identifier: 'LF-1' }));
    const childRef = { id: 'id-LF-1', identifier: 'LF-1', title: 'Export CSV', state: OPEN };
    setIssue({ identifier: 'LF-P', title: 'Export container', description: 'Container body.', state: OPEN, labels: [] });
    Object.assign(ISSUES['LF-P'], { children: [childRef], focusedChild: childRef });
    const enc = new TextEncoder();
    const DEFER = '## Reasoning\nLF-P is a container.\n→ **defer**\n**DeferTo:** LF-1';
    const calls = [];
    setFetchImpl(async (url, opts = {}) => {
      const content = JSON.parse(opts.body).messages[0].content;
      calls.push(content);
      if (!content.includes('Container body.')) throw new Error('only the parent hop may ask the model');
      const blocks = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: DEFER }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 3 } })}\n\n`,
        'data: [DONE]\n\n'
      ];
      return { ok: true, body: (async function* () { for (const b of blocks) yield enc.encode(b); })(),
        json: async () => ({ choices: [{ message: { content: DEFER }, finish_reason: 'stop' }], usage: { completion_tokens: 3 } }) };
    });
    const ui = await request(uiApp(shapeA()), '/workspace/acme/api/recommend/LF-P/stream');
    assert.equal(ui.status, 200);
    assert.equal(calls.length, 1, 'the parent hop asked the model once; the child hop did not');
    assert.match(ui.text, /↳ LF-P is a container → routing to LF-1/);
    assert.equal(streamedPrompt(ui.text), '', 'no prompt is streamed');
    assert.match(ui.text, /event: error/);
    assert.match(ui.text, /STAGE_IN_FLIGHT/);
    assert.match(ui.text, /survey-place-10:05/, 'the refusal names the live dispatch');
    assert.doesNotMatch(ui.text, /did not resolve/);
  });
});

describe('LIN-4369 handoff: scoping\'s final message never reaches the stage after it; its size decision does (LIN-4542)', () => {
  const NOTES = 'NOTES FOR THE BUILDER: sweep these names in lib/export.js line 42, rename exportCsv to downloadCsv, and pin this test rule';

  test('the routing prompt and the dispatched prompt after scoping carry the decision, not the final report', async () => {
    setIssue(leaf({ identifier: 'LF-1' }), [surveyTask('10:20'), surveyPlace('10:50')]);
    // The scoping run's decision on the task: `by` is the run's stage, filled from the run the write names.
    const decisions = [{ id: 'decision-s1', v: 1, kind: 'decision', by: 'scoping', state: 'stands', in: 'task-LF-1', at: T('11:25'), fields: { answer: 'just the task', why: 'the export only needs the download, and nothing nearby binds on it.', scope: 'task-LF-1' } },
      // A person's decision on the same task (an answer to some question) is not the size.
      { id: 'decision-p1', v: 1, kind: 'decision', by: 'person:john', state: 'stands', in: 'task-LF-1', at: T('11:40'), fields: { answer: 'Yes', words: 'Go ahead.' } }];
    const rows = [
      doneRow('survey-task', '10:00', '10:20'),
      doneRow('survey-place', '10:30', '10:50'),
      doneRow('scoping', '11:00', '11:30', `[done] Recorded the size. ${NOTES}`)
    ];
    const seen = [];
    setFetchImpl(async (url, opts = {}) => {
      seen.push(JSON.parse(opts.body).messages[0].content);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '## Reasoning\n→ **plan**\n**Why now:** sized.' }, finish_reason: 'stop' }], usage: { completion_tokens: 3 } }) };
    });
    const items = [];
    const res = await request(proxyApp({ rows, items, decisions }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-1' } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(seen.length, 1, 'sized: the route stands aside and the selector decides');
    assert.equal(items[0].kind, 'plan');
    for (const [where, text] of [['routing prompt', seen[0]], ['dispatched prompt', items[0].prompt]]) {
      assert.ok(!text.includes('NOTES FOR THE BUILDER'), `${where} excludes scoping's final message`);
      assert.ok(!text.includes('exportCsv'), `${where} excludes its code names`);
    }
    // The next recommendation reads the decision, as a fact computed in code.
    assert.match(seen[0], /- Size of the move: decided by scoping \(2026-11-08 11:25\): just the task\n/);
    assert.match(seen[0], /- scoping: done, 2026-11-08 11:30/, 'the selector sees that scoping ran, as a fact, not what it said');
    // A stage prompt never copies the description; it points at the records brief, which no model writes and which
    // carries no run's message (LIN-4537 retired the model-written brief that read the ticket and its comments).
    assert.match(items[0].prompt, /Start from your brief: GET [^\n]*\/api\/proxy\/brief\/LF-1/);
  });

  test('a scoping run that wrote no decision falls through to the selector once, and its notes stay out too', async () => {
    setIssue(leaf({ identifier: 'LF-1' }), [surveyTask('10:20'), surveyPlace('10:50')]);
    const rows = [doneRow('survey-task', '10:00', '10:20'), doneRow('survey-place', '10:30', '10:50'), doneRow('scoping', '11:00', '11:30', `[done] Every write refused. ${NOTES}`)];
    const seen = [];
    setFetchImpl(async (url, opts = {}) => {
      seen.push(JSON.parse(opts.body).messages[0].content);
      return { ok: true, json: async () => ({ choices: [{ message: { content: '## Reasoning\n→ **research**\n**Why now:** unsized.' }, finish_reason: 'stop' }], usage: { completion_tokens: 3 } }) };
    });
    const items = [];
    await request(proxyApp({ rows, items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-1' } });
    assert.equal(seen.length, 1, 'no second scoping: the selector is asked');
    assert.equal(items[0].kind, 'research');
    assert.ok(!seen[0].includes('NOTES FOR THE BUILDER') && !items[0].prompt.includes('NOTES FOR THE BUILDER'));
  });
});

// ── LIN-4398: a Periodical's review ticket starts at scoping; every other ticket keeps both Surveys ──

describe('LIN-4398: a gate-marked Periodical review skips the two Surveys and starts at scoping', () => {
  const MARKED = sealedDescription(`${buildPeriodicalGateMarker('Documentation Review')}\n\nRun the documentation review.`);
  const marked = (over = {}) => leaf({ description: MARKED, ...over });
  const twin = (over = {}) => leaf(over);
  const mentions = leaf({ description: `${ASKED}\n\nThis ticket is not a Periodical review; it only mentions Periodicals in passing.` });

  test('isPeriodicalReview: true for the marker, false for plain, empty, null and a mere mention', () => {
    assert.equal(isPeriodicalReview(MARKED), true);
    assert.equal(isPeriodicalReview(ASKED), false);
    assert.equal(isPeriodicalReview(''), false);
    assert.equal(isPeriodicalReview(null), false);
    assert.equal(isPeriodicalReview(undefined), false);
    assert.equal(isPeriodicalReview(mentions.description), false);
  });

  test('lookFirstSteps: the marked review gets [scoping]; every other ticket gets the default three', () => {
    assert.deepEqual(lookFirstSteps(MARKED), ['scoping']);
    assert.deepEqual(lookFirstSteps(ASKED), ['survey-task', 'survey-place', 'scoping']);
    assert.deepEqual(lookFirstSteps(mentions.description), ['survey-task', 'survey-place', 'scoping']);
    assert.deepEqual(lookFirstSteps(''), ['survey-task', 'survey-place', 'scoping']);
    assert.deepEqual(lookFirstSteps(null), ['survey-task', 'survey-place', 'scoping']);
    assert.deepEqual(LOOK_FIRST_STEPS, ['survey-task', 'survey-place', 'scoping'], 'the exported default is unchanged');
  });

  test('empty trail: the marked review is sent scoping, and its reason claims no Survey was attempted', () => {
    const step = lookFirstStep(marked(), ctx());
    assert.equal(step.step, 'scoping');
    assert.doesNotMatch(step.why, /attempted/, 'skipped Surveys are not described as attempted');
    assert.match(step.why, /survey-task and survey-place are skipped/);
    assert.match(step.why, /Periodical review lands no code/);
  });

  test('its unmarked twin keeps both Surveys: survey-task first, scoping only after both comments', () => {
    assert.equal(stepOf(twin(), ctx()), 'survey-task');
    assert.equal(stepOf(twin(), ctx([surveyTask('10:00'), surveyPlace('10:30')], [run('survey-task', '09:50', 'done', '10:00'), run('survey-place', '10:20', 'done', '10:30')])), 'scoping');
    assert.equal(lookFirstStep(twin(), ctx()).why, 'the look-first sequence: no size of the move is decided, so survey-task is next; code sends each step once, whatever an earlier step said.', 'the ordinary reason text is unchanged');
  });

  test('a hand-sent Survey or an earlier Survey run on the marked review does not stop, repeat, or re-route scoping', () => {
    assert.equal(stepOf(marked(), ctx([surveyTask('10:00')], [run('survey-task', '09:50', 'done', '10:00')])), 'scoping');
    assert.equal(stepOf(marked(), ctx([surveyTask('10:00'), surveyPlace('10:30')], [run('survey-task', '09:50'), run('survey-place', '10:20')])), 'scoping');
    // Once scoping has a run on record the route stands aside: the sequence sends scoping once, never again.
    assert.equal(stepOf(marked(), ctx([], [run('scoping', '11:00', 'failed', '11:20')])), null);
    assert.equal(stepOf(marked(), ctx([], [run('scoping', '11:00', 'queued', '11:00')])), null);
  });

  test('the other off-switches still hold on a marked review (a size decision, a person\'s hold, a plan)', () => {
    assert.equal(lookFirstOff(marked(), ctx([], [], { sizeDecisions: SIZED })), 'size decided');
    assert.equal(lookFirstOff(marked(), ctx([surveyTask('10:00'), person('10:30')], [run('survey-task', '09:40', 'done', '10:00')])), "a person's comment holds it");
    assert.equal(lookFirstOff(marked(), ctx([], [], { planFacts: A_PLAN })), 'has a plan');
  });

  test('wired: recommend-and-dispatch sends the marked review scoping with no model call, and the route is look-first', async () => {
    setFetchImpl(async () => { throw new Error('the model must not be called for a marked Periodical review'); });
    setIssue(marked({ identifier: 'LF-P1' }));
    const items = [];
    const { status, body } = await request(proxyApp({ items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-P1' } });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.kind, 'scoping');
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'scoping');
    assert.equal(items.some(i => i.kind === 'survey-task' || i.kind === 'survey-place'), false);
    // The buffered seam on the same ticket: the same route, step and prompt, and no model call.
    const rec = await getRecommendation(marked({ identifier: 'LF-P1' }), ctx(), { apiKey: 'stub', model: 'x' });
    assert.equal(rec.codeRoute, 'look-first');
    assert.equal(rec.recommendedAction, 'scoping');
    assert.equal(rec.prompt, generatePrompt('scoping', marked({ identifier: 'LF-P1' }), ctx()).prompt);
  });

  test('wired: the twin on the same harness still dispatches survey-task first', async () => {
    setFetchImpl(async () => { throw new Error('the model must not be called on the look-first route'); });
    setIssue(twin({ identifier: 'LF-P3' }));
    const items = [];
    const { status, body } = await request(proxyApp({ items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-P3' } });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.kind, 'survey-task');
  });

  test('wired: the manual kind override still pins survey-task on a marked review (the override never reads the route)', async () => {
    setFetchImpl(async () => { throw new Error('the override skips the model entirely'); });
    setIssue(marked({ identifier: 'LF-P2' }));
    const items = [];
    const { status, body } = await request(proxyApp({ items }), '/api/proxy/recommend-and-dispatch', { method: 'POST', body: { issueIdentifier: 'LF-P2', kind: 'survey-task' } });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(items[0].kind, 'survey-task');
  });
});

// LIN-4497: the PR gate reads this ticket's own implementation run, not the PR URLs in its comments.
// Fixtures: the sibling PRs are the incident's (LIN-4492 #2464, LIN-4438's #2413, LIN-4467's #2444);
// the note texts are the incident's headings with the bodies shortened, as the check notes quote them.
describe('LIN-4497: the PR gate reads this ticket\'s own implementation run, not comment URLs', () => {
  const PR = (n) => `https://github.com/JKershaw/LinearViewer/pull/${n}`;
  const TS = (hm, ss = '00') => `2026-11-19T${hm}:${ss}.000Z`;
  const impl = (id, dispatched, feedback, extra = {}) => ({ id, kind: 'implementation', status: 'taken', dispatchedAt: dispatched, feedback, ...extra });
  const entry = (hm, message, extra = {}) => ({ message, timestamp: TS(hm), ...extra });
  const implFact = (runs) => runs.find(r => r.stage === 'implementation');

  // The three incident notes, each on a fresh leaf (LIN-4493 13:37, LIN-4439 21:16, LIN-4469 21:49).
  const INCIDENT_NOTES = [
    ['LIN-4493', T('13:37'), '## Rule from LIN-4492 close-out: which run a follow-up belongs to\n\nA follow-up goes to the run that owns its PR, ' + PR(2464) + '.'],
    ['LIN-4439', T('21:16'), `**Unblocked: LIN-4438 is Done.** The close-out gate is live: ${PR(2413)}`],
    ['LIN-4469', T('21:49'), `## Condition on LIN-4467's budget raise, for piece 5 (PR ${PR(2444)})`]
  ];

  test('the 19 Nov shape, and the two earlier ones: a fresh leaf whose comment quotes another ticket\'s PR gets survey-task', () => {
    for (const [who, at, body] of INCIDENT_NOTES) {
      const context = ctx([comment(at.slice(11, 16), body)], stageRuns([]));
      assert.equal(lookFirstOff(leaf(), context), null, `${who}: a sibling's PR in a comment does not stand the route aside`);
      assert.equal(stepOf(leaf(), context), 'survey-task', who);
    }
  });

  test('a sibling close-out note posted after survey-task gives survey-place (the mid-sequence case a time boundary would miss)', () => {
    const runs = stageRuns([{ id: 'st1', kind: 'survey-task', status: 'taken', dispatchedAt: T('10:00'), feedback: [entry('10:20', '[done] Surveyed the task.')] }]);
    const sibling = comment('10:30', INCIDENT_NOTES[0][2]);
    assert.equal(stepOf(leaf(), ctx([surveyTask('10:20'), sibling], runs)), 'survey-place');
  });

  test('a ticket whose own implementation run reported its PR gets no look-first step', () => {
    const runs = stageRuns([impl('im1', TS('10:00'), [
      entry('10:01', '[working] started'),
      entry('10:20', `DONE: built it, PR ${PR(2465)}`),
      entry('10:21', '[done] Built it.', { url: PR(2465) })
    ])]);
    assert.equal(implFact(runs).pr, PR(2465));
    assert.equal(lookFirstOff(leaf(), ctx([], runs)), 'has its own PR');
    assert.equal(lookFirstStep(leaf(), ctx([], runs)), null);
  });

  test('the terminal bound: a DONE line naming only "PR #2465", then trailing foreign evidence, still reads #2465', () => {
    const feedback = [
      entry('10:01', '[working] started'),
      entry('10:10', `[evidence] Read the LIN-4492 close-out ${PR(2464)} and the fixture ${PR(7)}`),
      entry('10:20', 'DONE: built the change; PR #2465'),
      entry('10:21', '[done] Built it and opened the PR.', { url: PR(2465) }),
      entry('10:30', `[evidence] A sibling's note: ${PR(2464)}`),
      entry('10:31', `[evidence] Another sibling: ${PR(2412)}`)
    ];
    assert.equal(implFact(stageRuns([impl('im2', TS('10:00'), feedback)])).pr, PR(2465));
  });

  test('a parked row whose lineage ended done reads its own stored feedback (no terminal entry of its own)', () => {
    const row = impl('im3', TS('10:00'), [
      entry('10:15', `DONE: opened ${PR(2466)}`),
      entry('10:16', '[pending] parked on CI')
    ], { outcome: 'done', storedStepState: 'done', stepState: 'done' }); // LIN-4623: the step view a withLineage read gives
    const fact = implFact(stageRuns([row]));
    assert.equal(fact.outcome, 'done');
    assert.equal(fact.pr, PR(2466));
  });

  test('aborted, failed and running implementation rows acquire no pr, even with a sibling PR in their feedback', () => {
    const foreign = entry('10:10', `[evidence] Sibling close-out ${PR(2464)}`);
    const aborted = stageRuns([impl('ab', TS('10:00'), [foreign, entry('10:20', '[aborted] Stopped by the person.')])]);
    const failed = stageRuns([impl('fa', TS('10:00'), [foreign, entry('10:20', `[failed] Could not build, see ${PR(2464)}`)])]);
    const running = stageRuns([impl('ru', TS('10:00'), [foreign, entry('10:11', '[working] still going')])]);
    assert.equal(implFact(aborted).outcome, 'aborted');
    assert.equal(implFact(failed).outcome, 'failed');
    assert.equal(implFact(running).outcome, 'running');
    for (const runs of [aborted, failed, running]) assert.equal('pr' in implFact(runs), false, implFact(runs).outcome);
    // Aborted and failed, with no other blocking signal, still get survey-task.
    assert.equal(stepOf(leaf(), ctx([], aborted)), 'survey-task');
    assert.equal(stepOf(leaf(), ctx([], failed)), 'survey-task');
  });

  test('only implementation facts carry pr: scoping, blind-read and survey-task rows naming a PR keep their key sets, and the selector slice is unchanged', () => {
    const naming = [entry('10:20', `[done] Result, see ${PR(2464)}`)];
    const rows = [
      { id: 'sc', kind: 'scoping', status: 'taken', dispatchedAt: TS('10:00'), feedback: naming },
      { id: 'br', kind: BLIND_READ_KIND, status: 'taken', dispatchedAt: TS('10:30'), feedback: naming },
      { id: 'st', kind: 'survey-task', status: 'taken', dispatchedAt: TS('10:40'), feedback: naming }
    ];
    for (const fact of stageRuns(rows)) {
      assert.deepEqual(Object.keys(fact).sort(), ['at', 'dispatchedAt', 'id', 'outcome', 'stage'], fact.stage);
    }
    assert.deepEqual(recentRuns(rows).map(r => Object.keys(r).sort()), [['at', 'outcome', 'stage'], ['at', 'outcome', 'stage']]);
  });

  test('the hand-pasted cut (accepted by ruling, LIN-4497 15:39): a comment with a PR URL and no implementation run gets survey-task', () => {
    // A PR opened by hand outside Harbour and pasted into a comment is not this ticket's own by this gate.
    // The Surveys and scoping run on such a ticket; no comment rule can tell a pasted own PR from a sibling's.
    const pasted = comment('10:00', `Landed by hand: ${PR(2470)}`);
    assert.equal(stepOf(leaf(), ctx([pasted], [])), 'survey-task');
  });
});
