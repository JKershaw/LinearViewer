// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4763 (LIN-4608 P3): each test file split between the public tree and the workshop keeps every test it had, once.
 *
 * Six files lost the cases that read held material (the Survey notebook, the recorded eval corpus) to
 * tests/unit/workshop/. For each, NAMES is the file's test names as they stood before the split (origin/main at 8e083a806,
 * frozen here because CI checks out one commit), and this test holds that each appears in exactly one of the two files.
 * Where one test checked both a shipped thing and a held file, it was cut in two along its own clauses: `halves` names
 * both, each in exactly one file, and the joined name in neither. `added` names the tests the split wrote new (the
 * sample-based cases and the corpus pins), each once. No name is in both files of a pair.
 *
 * Names are read from the source as written (a template name such as `${doc} ...` is one name), with escapes undone.
 * A workshop test: it reads the workshop halves, which the public tree does not have. A later rename of one of these
 * tests updates its entry here.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lin-4763-split-names.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../../../', import.meta.url);
const NAME = /\btest\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g;

/** The test names a file declares, in order, as written in its source with escapes undone. */
export function testNamesIn(source) {
  return [...source.matchAll(NAME)].map((m) => m[2].replace(/\\(.)/g, '$1'));
}

const namesOf = (rel) => testNamesIn(readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8'));
const count = (list, name) => list.filter((n) => n === name).length;

export const SPLITS = [
  {
    shipped: 'tests/unit/lin-4248-survey-stages.test.js',
    workshop: 'tests/unit/workshop/lin-4248-survey-notebook.test.js',
    names: [
      'both Surveys are templates with a lead, a completion signal, scope lines and a bucket',
      'neither Survey has a route (route null: never offered), so the stage selector never lists it',
      'both Surveys are excluded from recommendation, and the router refuses them',
      'the "Another step" summary lists both Surveys as excluded',
      'both Surveys are dispatch kinds a person or the look-first route can send, not derived from anything else',
      'each renders its report at the base, in its final message and no comment, and the ticket text as it reads now (LIN-4520, LIN-4533)',
      'the base is resolved by the session from origin/main, not by the server',
      'the hard-coded record ticket and the {RECORD} brace are gone',
      'each has the Goal/Process frame, and the lead is the first paragraph of its prompt',
      'neither prompt tells the session to change code, open a PR, or end with a PR link',
      'the place prompt keeps its three questions and its reading list, verbatim',
      'the notebook paths landed on main, and the two prompt docs point at the templates',
      'no long line of either rendered Survey body is repeated in the two prompt docs',
    ],
    halves: {},
    added: [],
  },
  {
    shipped: 'tests/unit/lin-4382-precedence-written-once.test.js',
    workshop: 'tests/unit/workshop/lin-4382-survey-notes-pointer.test.js',
    names: [
      'the leaf carries the four ranks in order, `landed` under the stack',
      'every pattern the census uses matches the leaf (so the census can see a copy)',
      'the leaf imports nothing',
      'no other file in lib/ or routes/ spells out the ranks',
      'the census fails on a restatement (mutation witness)',
      '${doc} names the constant and spells out no ranks',
      'the Stage B draft keeps its old order only as marked history, with the pointer',
      '${name}: the policy appears exactly once, in the Orient step',
      'neither mode carries a second order, the supersedes clause or P3\'s interim `landed` line',
      'the policy names no gate marker and no tail',
      'a gate-marked review task: no review-specific line and no tail; the run stops',
      'an ordinary task: no tail; the run stops',
      'a goal that asks for a Periodical rides on the scoped run, with rank 1 and the mint instruction',
      'no JavaScript in lib/ or routes/, and no live doc, carries the retired wording',
      'the census sees the retired wording, and spares isPeriodicalReview (mutation witness)',
      'the live-doc set covers the docs the tail was written into',
    ],
    halves: {},
    added: ['docs/plans/survey.md names the constant and spells out no ranks'],
  },
  {
    shipped: 'tests/unit/lin-4437-blind-read.test.js',
    workshop: 'tests/unit/workshop/lin-4437-blind-read-pilot-file.test.js',
    names: [
      'no review: every change on the task is the landing',
      'the anchor is the latest close-out before the latest review: the merged earlier PR leaves the landing',
      'a close-out after the latest review never resets scope',
      'a not-ready close-out before a re-review keeps the PR re-named by the fix round',
      'a blind read and a Survey report never carry the landing (the LIN-4396 note-1 decision)',
      'kept on purpose: a change for a foreign-repository PR before the first review joins the landing (narrowing by repo needs a repo no caller holds)',
      'the newest read is the one on record',
      'a read before the latest review stands for it while it names the landing: one read per change (LIN-4544)',
      'the close-out opening, firstHeading and firstLineOf are defined nowhere in the readers\' files',
      'workAfterReview is false and the latest person\'s comment is not acted on',
      'the plan-review landed fact is unchanged by a read',
      'the selector\'s rendered facts, with runs known, show no blind-read line and no run after the person',
      'the selector slice keeps the newest five stage runs after the read is dropped',
      'no ticket text, comment, leftover, parent, project or attachment title reaches the prompt or preamble',
      'no brief or issue-read hint, and the scope line asks for no ticket read',
      'the ticket appears only as where the comment goes',
      'the skip is the blind read\'s alone: another stage still renders the attachments',
      'the render keeps every paragraph of the frozen pilot but the ones LIN-4495 changed (the finds are records now)',
      'where each find goes is the records routing (LIN-4495), and the unmapped-path find is worded by the consequence test',
      'with no PR on the landing the prompt says so and the run ends [skipped]',
      'the landing\'s repository names the Repository line; the pilot file is a pointer now',
      'the records review carries its blind read; with no read on record it carries none',
      'buildRunEvidence carries it, and the fragment shows the verdict, or none on record',
      'a live blind read holds the live-stage wait',
      'a blind read sent by hand between a Request Changes review and the fix round does not flip the review\'s verdict',
      'churn: one blind read per change is the stage path, a second (even after a review) is a repeat; a Survey is a first pass',
      'one naming no PR, or a PR other than the landing, posts (these were 422 before LIN-4543), reading no trail',
      'an edit to one is ordinary too',
      'the proxy catalogue no longer documents a blind-read refusal, and no source keeps its codes',
    ],
    halves: {
      'the landing\'s repository names the Repository line; the pilot file is a pointer now': ['the landing\'s repository names the Repository line', 'the pilot file is a pointer now'],
    },
    added: [],
  },
  {
    shipped: 'tests/unit/lin-4531-asking-kinds.test.js',
    workshop: 'tests/unit/workshop/lin-4531-asking-kinds-design.test.js',
    names: [
      'the census covers the kinds the ask counts name, and no kind is left unplaced',
      'every stage kind that asks starts its own run when fresh',
      'a fresh autopilot kickoff starts its run, and its follow-up does not',
      'a wake row and a custom follow-up continue the run they resume, and start none',
      'a question resume (a custom follow-up with no kind) continues the asking run, so the answer lands on the run that asked',
      'a kind listed as having no run is refused a run when fresh, and has a §11 line in the design',
    ],
    halves: {
      'a kind listed as having no run is refused a run when fresh, and has a §11 line in the design': ['a kind listed as having no run is refused a run when fresh', 'a kind listed as having no run has a §11 line in the design'],
    },
    added: [],
  },
  {
    shipped: 'tests/unit/lin-4518-eval-records.test.js',
    workshop: 'tests/unit/workshop/lin-4518-eval-records-corpus.test.js',
    names: [
      'every sidecar bundle carries its authored events, and each is seeded',
      'the frozen comment side covers every authored bundle, and no other',
      'a review of a task with no PR is on record as a review of its plan, not "not read" (LIN-4518 finding-d3b5b9de)',
      'the trail gate facts (review, landing, close-out after the review) agree with the comment side',
      'the plan-review run agrees with the comment side: the same verdicts since the latest Approve',
      'a stated blocking count is recorded as that many findings: LIN-3124 (1), LIN-2882 (3), LIN-3059 (3)',
    ],
    halves: {},
    added: ['the sample\'s sidecar bundles are the two FIX-812 approvals, each with its events and a records context'],
  },
  {
    shipped: 'scripts/eval/eval-dense.test.mjs',
    workshop: 'tests/unit/workshop/eval-dense-corpus.test.js',
    names: [
      'STUB runs with OPENROUTER_API_KEY unset (reaches the stub transport)',
      'the sweep reads its trail, landing and plan-review loop from records, never from a comment',
      'cost of a failed attempt that is then retried is counted',
      'cost of an error run is counted (not 0)',
      'MAX_USD is checked before each run and a steady sweep halts below the cap',
    ],
    halves: {},
    added: ['the stub sweep over the recorded corpus hits 250 of its 280 runs', 'the stub sweep over the recorded corpus seeds 29 targets from their authored records'],
  },
];

/** Every way a pair of files breaks the split's promise, as strings; empty is a pass. */
export function splitProblems({ names, halves, added }, shipped, workshop) {
  const both = [...shipped, ...workshop];
  const problems = [];
  for (const name of names) {
    if (halves[name]) {
      if (count(both, name) !== 0) problems.push(`"${name}" was cut in two but is still declared`);
      for (const half of halves[name]) if (count(both, half) !== 1) problems.push(`half "${half}" is declared ${count(both, half)} times`);
    } else if (count(both, name) !== 1) {
      problems.push(`"${name}" is declared ${count(both, name)} times`);
    }
  }
  for (const name of added) if (count(both, name) !== 1) problems.push(`added "${name}" is declared ${count(both, name)} times`);
  for (const name of new Set(shipped)) if (workshop.includes(name)) problems.push(`"${name}" is in both files`);
  return problems;
}

describe('every split test name appears in exactly one file (LIN-4763)', () => {
  for (const split of SPLITS) {
    test(`${split.shipped} and ${split.workshop}`, () => {
      assert.deepEqual(splitProblems(split, namesOf(split.shipped), namesOf(split.workshop)), []);
    });
  }

  test('the check fails on a test kept in both files, a lost test and an uncut joined name (mutation witness)', () => {
    const split = { names: ['a', 'b; c', 'd'], halves: { 'b; c': ['b', 'c'] }, added: ['e'] };
    assert.deepEqual(splitProblems(split, ['a', 'b', 'e'], ['c', 'd']), []);
    assert.deepEqual(splitProblems(split, ['a', 'b', 'e', 'd'], ['c', 'd']), ['"d" is declared 2 times', '"d" is in both files']);
    assert.deepEqual(splitProblems(split, ['b', 'e'], ['c', 'd']), ['"a" is declared 0 times']);
    assert.deepEqual(splitProblems(split, ['a', 'b; c', 'e'], ['d']), ['"b; c" was cut in two but is still declared', 'half "b" is declared 0 times', 'half "c" is declared 0 times']);
    assert.deepEqual(splitProblems(split, ['a', 'b'], ['c', 'd']), ['added "e" is declared 0 times']);
    assert.deepEqual(testNamesIn("test('it\\'s one', () => {});\ntest(`${x} two`, () => {});"), ["it's one", '${x} two']);
  });
});
