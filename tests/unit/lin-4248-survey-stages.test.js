// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4248: the Survey as two read-only stage templates (`survey-task`, `survey-place`).
 * These pin what the plan promised: the templates render the hand-tuned wording and nothing
 * that makes a forecast change things; the selector never offers either kind, and the
 * router, the "Another step" list and the stage selector all refuse or hide them; and the
 * notebook keeps one live copy of the text, in the templates. Since LIN-4370 code sends them
 * (the look-first sequence, tests/unit/lin-4370-look-first-route.test.js), not only a person;
 * the selector's refusal below stays true.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  PROMPT_TEMPLATES, STAGE_LEADS, EXCLUDED_FROM_AI_RECOMMENDATION, generatePrompt,
  getSelectableStages, formatStageOptions, isValidDispatchKind, deriveDispatchKind, DISPATCH_KINDS
} from '../../lib/prompt-templates.js';
import { routeStage, parseRouteDecision } from '../../lib/stage-router.js';
import { attemptSummaryOf } from '../../lib/task-page-loader.js';
import { STAGE_INTENT } from '../../lib/prompts/stage-intent.js';
import { COMPLETION_SIGNALS } from '../../lib/completion-signals.js';
import { BUCKET_OF_KIND } from '../../lib/wall-clock-summary.js';

// The two Surveys, by name: this file tests the Survey stages themselves. LIN-4251 gave `context` the
// same `one-comment` write mode, so the value no longer picks out the Surveys. The pin test in
// lin-4253-stage-traits.test.js holds each kind's writes value, with its reason.
// LIN-4277 (why this stays a literal): deriving the set from `writes` plus `route === null` would
// make the "neither Survey has a route" assert below prove itself, since the set would be
// defined by that same `route` check. And a future never-offered one-comment stage would join the set
// silently instead of being named here. The literal is the decision; the test checks it.
const SURVEYS = ['survey-task', 'survey-place'];
const FIXTURE_ISSUE = {
  id: 'issue-4248', identifier: 'LIN-1', title: 'A fixture ticket', description: 'Its description, as it reads now.',
  url: 'https://linear.app/example/issue/LIN-1', state: { name: 'Backlog', type: 'backlog' }, labels: [],
  createdAt: '2026-01-01T00:00:00.000Z'
};
const FIXTURE_CONTEXT = { parent: null, siblings: [], project: { name: 'P' }, children: [], comments: [] };
const ROOT = new URL('../../', import.meta.url);
const read = (rel) => readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8');

describe('LIN-4248 Survey templates: registry and routing', () => {
  test('both Surveys are templates with a lead, a completion signal, scope lines and a bucket', () => {
    for (const kind of SURVEYS) {
      assert.ok(PROMPT_TEMPLATES[kind], `${kind} is a template`);
      assert.ok(STAGE_LEADS[kind], `${kind} has a Goal lead`);
      assert.ok(COMPLETION_SIGNALS[kind], `${kind} has a completion signal`);
      assert.deepEqual(STAGE_INTENT[kind], [STAGE_INTENT.retro[0]], `${kind} has the reading-pass scope line`);
      assert.equal(BUCKET_OF_KIND[kind], 'before', `${kind} runs before work starts`);
      // LIN-4370: code sends them (the look-first route) or a person does; the selector never does.
      assert.ok(PROMPT_TEMPLATES[kind].description.startsWith('Sent by the look-first route or by hand, never by the selector.'), `${kind} says who sends it`);
      assert.ok(!/hand-triggered|never routed/i.test(PROMPT_TEMPLATES[kind].description), `${kind} no longer claims to be hand-only`);
    }
  });

  test('neither Survey has a route (route null: never offered), so the stage selector never lists it', () => {
    for (const kind of SURVEYS) assert.equal(PROMPT_TEMPLATES[kind].route, null, kind);
    const keys = getSelectableStages().map(s => s.key);
    for (const kind of SURVEYS) assert.ok(!keys.includes(kind), `${kind} is not a selectable stage`);
    assert.ok(!formatStageOptions().includes('survey-'), 'the selector options name neither Survey');
  });

  test('both Surveys are excluded from recommendation, and the router refuses them', () => {
    for (const kind of SURVEYS) assert.ok(EXCLUDED_FROM_AI_RECOMMENDATION.has(kind), kind);
    for (const kind of SURVEYS) {
      assert.throws(() => routeStage(`## Reasoning\n→ **${kind}**`, 'stop', 3), /cannot be recommended/, kind);
      assert.throws(() => parseRouteDecision(`## Reasoning\n→ **${kind}**`), /cannot be recommended/, kind);
    }
  });

  test('the "Another step" summary lists both Surveys as excluded', () => {
    const { excluded } = attemptSummaryOf({ sessions: [], guesses: [] });
    for (const kind of SURVEYS) assert.ok(excluded.includes(kind), kind);
  });

  test('both Surveys are dispatch kinds a person or the look-first route can send, not derived from anything else', () => {
    for (const kind of SURVEYS) {
      assert.ok(DISPATCH_KINDS.includes(kind), kind);
      assert.ok(isValidDispatchKind(kind), kind);
      assert.equal(deriveDispatchKind(kind), kind, `${kind} resolves to itself`);
    }
  });
});

describe('LIN-4248 Survey prompts: the hand-tuned wording, with only the fill-ins', () => {
  const task = () => generatePrompt('survey-task', FIXTURE_ISSUE, FIXTURE_CONTEXT).prompt;
  const place = () => generatePrompt('survey-place', FIXTURE_ISSUE, FIXTURE_CONTEXT).prompt;

  test('each renders its report at the base, in its final message and no comment, and the ticket text as it reads now (LIN-4520, LIN-4533)', () => {
    for (const p of [task(), place()]) {
      assert.ok(p.includes('A fixture ticket\n\nIts description, as it reads now.'), 'the ticket title and description');
      assert.ok(p.includes(`Your only output is your final message, your report, which names the base you read at as {BASE}; you post no comment on ${FIXTURE_ISSUE.identifier}.`), 'one report, in the final message, naming the base');
      assert.doesNotMatch(p, /## Survey /, 'no Survey heading is asked for');
    }
  });

  test('the base is resolved by the session from origin/main, not by the server', () => {
    for (const p of [task(), place()]) {
      assert.match(p, /Run `git fetch origin` and resolve `origin\/main` to its commit\./);
      assert.match(p, /first 9 characters as \{BASE\}/);
    }
  });

  test('the hard-coded record ticket and the {RECORD} brace are gone', () => {
    const all = task() + place();
    assert.ok(!all.includes('LIN-4150'), 'no hard-coded LIN-4150');
    assert.ok(!all.includes('{RECORD}'), 'no {RECORD} brace');
    assert.ok(!all.includes('{TICKET}'), 'every {TICKET} is filled');
  });

  test('each has the Goal/Process frame, and the lead is the first paragraph of its prompt', () => {
    for (const kind of SURVEYS) {
      const p = generatePrompt(kind, FIXTURE_ISSUE, FIXTURE_CONTEXT).prompt;
      assert.ok(p.startsWith(`## Goal\n${STAGE_LEADS[kind]}`), `${kind}: the stage's fixed lead opens the Goal`);
      assert.match(p, /## Scope and Authority\n\n- This is a reading pass\./, `${kind}: its scope line`);
      assert.ok(p.includes('## Process\n\n**This is read-only.**'), `${kind}: read-only process opens the Process`);
    }
  });

  test('neither prompt tells the session to change code, open a PR, or end with a PR link', () => {
    const forbidden = /open (a |the )?PRs?\b|\bPR link\b|commit SHA|Re-ground|implement the fix|Task Already Complete|All Subtasks Complete|Prior Investigation|## Workflow|Set status|In Progress/i;
    for (const p of [task(), place()]) assert.doesNotMatch(p, forbidden);
  });

  test('the place prompt keeps its three questions and its reading list, verbatim', () => {
    const p = place();
    assert.match(p, /1\. Where in the codebase will this task land, and what is that part of the place like now\?/);
    assert.match(p, /3\. What would leave the place better than it is now, at a cost this task could carry\?/);
    assert.match(p, /Don't read reviews, audits or other reports written about the codebase's shape/);
  });
});

describe('LIN-4248 notebook: one live copy of the Survey text, in the templates', () => {
  const DOCS = ['docs/plans/survey/prompt.md', 'docs/plans/survey/global-offshoot-prompt-v2-code.md'];

  test('the notebook paths landed on main, and the two prompt docs point at the templates', () => {
    for (const rel of ['docs/plans/survey.md', 'docs/plans/survey/notes-2026-11-05.md', 'experiments/place-change/place-change.mjs']) {
      assert.ok(read(rel).length > 0, `${rel} is on main`);
    }
    for (const rel of DOCS) assert.match(read(rel), /survey-(task|place)` template in `lib\/prompt-template-defs\.js`/, `${rel} points at its template`);
  });

  test('no long line of either rendered Survey body is repeated in the two prompt docs', () => {
    for (const kind of SURVEYS) {
      const body = generatePrompt(kind, FIXTURE_ISSUE, FIXTURE_CONTEXT).prompt.split('\n');
      const longLines = body.filter(l => l.length > 40 && !l.includes('A fixture ticket') && !l.includes('Its description'));
      for (const rel of DOCS) {
        const text = read(rel);
        for (const line of longLines) assert.ok(!text.includes(line), `${kind}: "${line.slice(0, 50)}..." is copied into ${rel}`);
      }
    }
  });
});
