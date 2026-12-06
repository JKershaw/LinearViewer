// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3300: the stage selector reads the task's recent runs from Harbour's dispatch
 * record, as plain facts, instead of reconstructing them from the ticket's prose.
 *
 * Run with: node --test tests/unit/recent-runs.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { recentRuns, loadRecentRuns, formatRecentRuns, RECENT_RUNS } from '../../lib/recent-runs.js';
import { buildRouterPrompt } from '../../lib/stage-router.js';
import { buildSelectorArgs } from '../../lib/openrouter.js';
import { planReviewRunOf } from '../../lib/records/plan-review-run.js';
import { withPersonFindings } from './helpers/person-findings.js';

const fb = (message, timestamp) => ({ message, timestamp });
const row = (kind, over = {}) => ({ kind, status: 'taken', dispatchedAt: '2026-10-04T14:00:00.000Z', feedback: [], ...over });
// LIN-4623: dispatched a minute before its own [done]: each run reads its step by the rule, which reads a delivery's
// entries from its take on (a take after an end is the newer event, LIN-1470 F7), and this helper dated every run's
// dispatch at 14:00 on the 4th whatever its [done] said.
const minuteBefore = (at) => new Date(Date.parse(at) - 60 * 1000).toISOString();
const done = (kind, at) => row(kind, { dispatchedAt: minuteBefore(at), feedback: [fb('[working] started', at), fb('[done] finished', at)] });

describe('recentRuns (LIN-3300)', () => {
  test('each stage run reads as its stage, outcome and time, oldest first', () => {
    const runs = recentRuns([
      done('plan', '2026-10-04T14:51:34.000Z'),
      done('plan-review', '2026-10-04T14:46:34.000Z'),
      row('implementation', { feedback: [fb('[failed] the runner gave up', '2026-10-04T15:10:00.000Z')] }),
      row('review', { feedback: [fb('[blocked] needs a decision', '2026-10-04T15:20:00.000Z')] }),
      row('close-out', { dispatchedAt: '2026-10-04T15:30:00.000Z', feedback: [fb('[working] on it', '2026-10-04T15:31:00.000Z')] })
    ]);
    assert.deepEqual(runs, [
      { stage: 'plan-review', at: '2026-10-04T14:46:34.000Z', outcome: 'done' },
      { stage: 'plan', at: '2026-10-04T14:51:34.000Z', outcome: 'done' },
      { stage: 'implementation', at: '2026-10-04T15:10:00.000Z', outcome: 'failed' },
      { stage: 'review', at: '2026-10-04T15:20:00.000Z', outcome: 'waiting on a person' },
      { stage: 'close-out', at: '2026-10-04T15:30:00.000Z', outcome: 'running' }
    ]);
  });

  // A killed run never posts its own terminal marker: the [aborted] lands on the abort
  // row, linked by abortTo (LIN-1257). Without the harvest it would read running forever.
  test('a run an abort stopped reads as aborted; a run with no time sorts last', () => {
    const killed = row('implementation', { id: 'run-1', feedback: [fb('[working] on it', '2026-10-04T15:00:00.000Z')] });
    const abort = row('implementation', { id: 'abort-1', abort: true, abortTo: 'run-1', feedback: [fb('[aborted] stopped by the operator', '2026-10-04T15:05:00.000Z')] });
    const undated = row('review', { dispatchedAt: null });
    assert.deepEqual(recentRuns([undated, abort, killed, done('plan', '2026-10-04T14:00:00.000Z')]), [
      { stage: 'plan', at: '2026-10-04T14:00:00.000Z', outcome: 'done' },
      { stage: 'implementation', at: '2026-10-04T15:05:00.000Z', outcome: 'aborted' },
      { stage: 'review', at: null, outcome: 'running' }
    ]);
    assert.equal(recentRuns([killed])[0].outcome, 'running', 'no abort on record: the store says running');
  });

  test('only stage runs that ran count, and only the newest few', () => {
    const notStages = [row('custom'), row('autopilot'), row('wake'), row('plan', { abort: true }),
      row('plan', { status: 'cancelled' }), row('plan', { status: 'expired' })];
    assert.deepEqual(recentRuns(notStages), []);
    const many = Array.from({ length: 8 }, (_, i) => done('plan', `2026-10-0${i + 1}T00:00:00.000Z`));
    const kept = recentRuns(many);
    assert.equal(kept.length, RECENT_RUNS);
    assert.equal(kept[0].at, '2026-10-04T00:00:00.000Z', 'the oldest kept is the fifth newest');
  });

  test('loadRecentRuns reads the queue and the history, and never throws', async () => {
    const store = {
      listItems: async (urlKey, { issueIdentifier }) => (issueIdentifier === 'LIN-1' ? [row('implementation', { id: 'disp-7', dispatchedAt: '2026-10-05T00:00:00.000Z', status: undefined })] : []),
      listHistory: async () => ({ items: [done('plan', '2026-10-04T00:00:00.000Z')] })
    };
    // LIN-4370: one read, two lists. `runs` is the selector's slice; `allRuns` adds each run's dispatch time and
    // dispatch id (a live run the live-stage wait holds on is named by it; a row with no id reads null).
    assert.deepEqual(await loadRecentRuns(store, 'acme', 'LIN-1'), {
      runs: [
        { stage: 'plan', at: '2026-10-04T00:00:00.000Z', outcome: 'done' },
        { stage: 'implementation', at: '2026-10-05T00:00:00.000Z', outcome: 'queued' }
      ],
      allRuns: [
        { stage: 'plan', at: '2026-10-04T00:00:00.000Z', outcome: 'done', dispatchedAt: '2026-10-03T23:59:00.000Z', id: null },
        { stage: 'implementation', at: '2026-10-05T00:00:00.000Z', outcome: 'queued', dispatchedAt: '2026-10-05T00:00:00.000Z', id: 'disp-7' }
      ]
    });
    // No store, or a failed read: no runs for the selector, and attempts unknown (null) for the look-first route.
    assert.deepEqual(await loadRecentRuns(null, 'acme', 'LIN-1'), { runs: [], allRuns: null });
    assert.deepEqual(await loadRecentRuns({ listItems: async () => { throw new Error('down'); } }, 'acme', 'LIN-1'), { runs: [], allRuns: null });
    const asked = [];
    const projecting = { listItems: async (u, q) => { asked.push(q.projection); return []; }, listHistory: async (u, q) => { asked.push(q.projection); return { items: [] }; } };
    await loadRecentRuns(projecting, 'acme', 'LIN-1');
    assert.deepEqual(asked, [{ prompt: 0 }, { prompt: 0 }], 'prompt bodies are projected out of both reads');
  });

  test('LIN-4370: allRuns is unsliced from the same single read; runs stays the selector\'s five, byte for byte', async () => {
    const many = Array.from({ length: 8 }, (_, i) => done(i === 0 ? 'survey-task' : 'plan', `2026-10-0${i + 1}T00:00:00.000Z`));
    let reads = 0;
    const asked = [];
    const store = {
      listItems: async () => { reads++; return []; },
      listHistory: async (u, q) => { reads++; asked.push(q.limit); return { items: many }; }
    };
    const { runs, allRuns } = await loadRecentRuns(store, 'acme', 'LIN-1');
    assert.equal(reads, 2, 'one queue read and one history read, as before');
    assert.deepEqual(asked, [20], 'the history read is 20 rows, counted before non-stage rows are dropped');
    assert.equal(allRuns.length, 8);
    assert.equal(allRuns[0].stage, 'survey-task', 'an attempt older than the selector\'s five is still seen');
    assert.deepEqual(runs, recentRuns(many));
    assert.equal(formatRecentRuns(runs), formatRecentRuns(recentRuns(many)), 'the selector lines are unchanged');
  });

  test('no runs, no lines', () => {
    assert.equal(formatRecentRuns([]), '');
    assert.equal(formatRecentRuns(undefined), '');
  });
});

describe('the selector sees a revised plan from the runs alone (LIN-3300)', () => {
  const issue = { identifier: 'LIN-3309', title: 'A planned leaf', description: 'Goal.\n\n## Implementation Plan\n\nThe plan.', state: { name: 'In Progress', type: 'started' }, labels: [] };
  // LIN-4520: the plan-review verdict is a records verdict (the plan-review run, folded as lib/records/plan-review-run.js
  // folds it), not a comment; the person's comment is still read from the ticket. No review and no landing on record.
  const planReviewRun = planReviewRunOf({ verdicts: [{ id: 'verdict-1', at: '2026-10-04T14:46:17.000Z', run: 'run-plan-review', fields: { judgement: 'plan-review', outcome: 'request-changes' } }] });
  const trail = { review: null, landing: [], workAfterReview: false, closeOutAfterReview: false, closeOutOnTrail: false, landingHasNotesPr: false, notesPrs: [], auditAfterCloseOut: false };
  const person = { user: 'John', person: true, createdAt: '2026-10-04T14:48:05.000Z', body: 'F3 is right; take the narrow revision.' };
  const runs = recentRuns([done('plan', '2026-10-04T14:34:25.000Z'), done('plan-review', '2026-10-04T14:46:34.000Z'), done('plan', '2026-10-04T14:51:34.000Z')]);
  // LIN-4535: the person's comment is read as its finding (tests/unit/helpers/person-findings.js).
  const prompt = (context) => {
    const { comments, personFindings } = withPersonFindings([person]);
    return buildRouterPrompt(buildSelectorArgs(issue, { comments, personFindings, trail, planReviewRun, ...context }));
  };

  test('a plan run after the verdict, with nothing in the comments, is a visible fact', () => {
    const p = prompt({ runs });
    const list = p.slice(p.indexOf('- Recent runs on this task'));
    assert.match(list, /^- Recent runs on this task, from Harbour's dispatch record \(oldest first\):\n  - plan: done, 2026-10-04 14:34\n  - plan-review: done, 2026-10-04 14:46\n  - plan: done, 2026-10-04 14:51\n/);
    assert.match(p, /latest: request changes \(2026-10-04 14:46\)/, 'the verdict time is comparable with the runs');
    assert.doesNotMatch(p, /an agent acted after it \(a note/, 'with runs, the comment-derived reading is left out');
    assert.match(p, /- Latest person's comment[^\n]*2026-10-04 14:48 \(shown with the comments\)\n/);
  });

  test('with no runs the selector decides from the ticket, as before', () => {
    const p = prompt({});
    assert.doesNotMatch(p, /Recent runs/);
    assert.match(p, /a run was dispatched after it, or landed work followed: no/);
  });
});
