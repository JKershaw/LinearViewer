// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/prompts/autopilot-manual.js
 *
 * Run with: node --test tests/unit/autopilot-manual.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { buildAutopilotManual, extractPrincipleZeroSection, extractPrincipleZeroTest } from '../../lib/prompts/autopilot-manual.js';

const PRINCIPLE_ZERO_TEST_SENTENCE =
  'Does this genuinely require the human, right now — or is it just something the human might like to see?';

describe('buildAutopilotManual (unchanged)', () => {
  test('still returns the whole manual, starting with the handbook title', () => {
    const manual = buildAutopilotManual();
    assert.ok(manual.startsWith('# The Autopilot Handbook'));
  });

  test('still contains the Principle 0 section inline (the extractor slices this same text)', () => {
    const manual = buildAutopilotManual();
    assert.ok(manual.includes("## The human's edge, and how to hand back"));
  });
});

describe('extractPrincipleZeroSection', () => {
  test('starts with the anchor heading, byte-identical', () => {
    const section = extractPrincipleZeroSection();
    assert.ok(section.startsWith("## The human's edge, and how to hand back"));
  });

  test('carries the Principle 0 gate, the self-sufficient ruling format, and the sibling-merge rule, in order', () => {
    const section = extractPrincipleZeroSection();
    const gateAt = section.indexOf('Gate on Principle 0 first');
    const rulingAt = section.indexOf('make the question self-sufficient');
    const mergeAt = section.indexOf('Merge sibling blockers before you bubble up');
    assert.ok(gateAt > -1, 'the Principle 0 gate anchor is present');
    assert.ok(rulingAt > gateAt, 'the self-sufficient question anchor follows the gate');
    assert.ok(mergeAt > rulingAt, 'the sibling-merge anchor follows the ruling format');
  });

  test('stops before the next section — excludes "Knowing when to stop"', () => {
    const section = extractPrincipleZeroSection();
    assert.ok(!section.includes('## Knowing when to stop'));
  });

  test('excludes prose from the preceding section', () => {
    const section = extractPrincipleZeroSection();
    assert.ok(!section.includes('An issue-bearing child autopilot counts as one task'));
  });

  // LIN-2991/LIN-3022 §5: the two idempotency clauses sit immediately after
  // LIN-3006's "offer file only for a finding outside every bounded class"
  // eligibility sentence, before the sibling-merge rule — LIN-3006's own
  // boundary is unchanged, this only adds an existence/re-raise check on top.
  test('§5: carries the existing-ticket-check and no-re-raise clauses, immediately after the file-eligibility sentence and before sibling-merge', () => {
    const section = extractPrincipleZeroSection();
    const eligibilityAt = section.indexOf('offer **file** only for');
    const existingTicketAt = section.indexOf('Before offering file, check the ticket');
    const noReRaiseAt = section.indexOf('Before asking a question, check it isn');
    const mergeAt = section.indexOf('Merge sibling blockers before you bubble up');
    assert.ok(eligibilityAt > -1, 'sanity: the LIN-3006 eligibility sentence is present');
    assert.ok(existingTicketAt > -1, 'the existing-ticket-check clause is present');
    assert.ok(noReRaiseAt > -1, 'the no-re-raise clause is present');
    assert.ok(eligibilityAt < existingTicketAt && existingTicketAt < noReRaiseAt && noReRaiseAt < mergeAt,
      'both new clauses sit after the eligibility sentence and before sibling-merge, in order');
    // LIN-3903: the check covers any DECISION:, and one ruling asks for every fact.
    assert.ok(section.includes("Don't re-ask a question an open or answered record already covers"), 'the check covers the open questions, not only a finding');
    assert.ok(section.includes('Ask for every fact the question needs in the one question record.'), 'one question record asks for every fact');
  });

  test('the close-out hold is the 12 Oct standing ruling, not the asked/unasked split (LIN-3903)', () => {
    const manual = buildAutopilotManual();
    assert.ok(!/did not ask for/.test(manual), 'the asked/unasked parenthetical is gone');
    assert.ok(/LIN-3903: once the deploy has landed, a post-deploy check close-out cannot run is recorded as not run/.test(manual),
      'the standing ruling is stated');
  });

  test('is an exact substring of the full manual (a pure slice, not a rewrite)', () => {
    const manual = buildAutopilotManual();
    const section = extractPrincipleZeroSection();
    assert.ok(manual.includes(section));
  });

  // LIN-2973 acceptance: "the slice it returns now contains the test sentence" —
  // the anchor-heading-present half is already pinned above; this is the second half.
  test('now contains the one-sentence Principle 0 test (LIN-2973)', () => {
    const section = extractPrincipleZeroSection();
    const flat = section.replace(/^>\s?/gm, '').replace(/\s+/g, ' ').trim();
    assert.ok(
      flat.includes(PRINCIPLE_ZERO_TEST_SENTENCE),
      'the hand-back section must state the Principle 0 acceptance test inline, not just point at it'
    );
  });
});

describe('extractPrincipleZeroTest (LIN-2973)', () => {
  test('returns the one-sentence test, non-null', () => {
    const result = extractPrincipleZeroTest();
    assert.ok(result !== null, 'the test anchor must be found inside the hand-back section');
    const flat = result.replace(/^>\s?/gm, '').replace(/\s+/g, ' ').trim();
    assert.ok(flat.startsWith(PRINCIPLE_ZERO_TEST_SENTENCE));
  });

  test('carries the positive-half tie-break alongside the test', () => {
    const flat = extractPrincipleZeroTest().replace(/\s+/g, ' ');
    assert.ok(
      flat.includes("it's yours — answer it and record the reasoning"),
      'the positive tie-break (answerable questions are the worker\'s to answer) must be present'
    );
    assert.ok(
      flat.includes('Escalate only what a person\'s preference alone can settle, or what\'s irreversible'),
      'the escalate-only clause must be present'
    );
  });

  test('is a substring of extractPrincipleZeroSection() — composed, not hand-duplicated', () => {
    const section = extractPrincipleZeroSection();
    const test = extractPrincipleZeroTest();
    assert.ok(section.includes(test), 'the test text must be an exact slice of the section, so it cannot drift from it');
  });

  test('does NOT carry the orchestrator-only ruling/close-out mechanics from the rest of the section', () => {
    const test = extractPrincipleZeroTest();
    assert.ok(!test.includes('DECISION:'), 'must not pull in the DECISION: block shape');
    assert.ok(!test.includes('Merge sibling blockers before you bubble up'), 'must not pull in sibling-merge mechanics');
    assert.ok(!test.includes('close-out'), 'must not pull in close-out dispatch mechanics');
  });
});

/**
 * LIN-2334 — the `blocked` carve-out on the coordinator's PER-CHILD liveness
 * clock.
 *
 * This is not documentation: `lib/prompts/autopilot-manual.js` reads this file
 * as its single source of truth and it is inlined verbatim into every autopilot
 * kickoff, so prose here reaches the model on every run. Before this ticket the
 * per-child clock stated the ~30-minute rule with no carve-out, which told the
 * coordinator to nudge and re-dispatch a child that is silent *because a human
 * is parked on it* — out from under that human.
 *
 * Pinned the way the four `lib/prompts/autopilot-kickoff.js` statements of the
 * same rule are pinned (tests/unit/autopilot-kickoff.test.js), and asserted on
 * the BUILT manual rather than on the file, because the built string is what
 * actually reaches the model.
 */
describe('LIN-2334: the blocked carve-out on the per-child liveness clock', () => {
  // The manual is hard-wrapped Markdown, so every assertion below runs against
  // the whitespace-flattened text — the same idiom the sibling kickoff pins use
  // (tests/unit/autopilot-kickoff.test.js), and the right one here because a
  // re-wrap of the paragraph is not a prompt change and must not fail the suite.
  const flat = () => buildAutopilotManual().replace(/\s+/g, ' ');

  test('the manual carries the adjudicated carve-out sentence', () => {
    assert.ok(
      flat().includes("don't nudge or re-dispatch it on this rule, surface it to the human so they can unblock it"),
      'the carve-out must be present in the manual the kickoff inlines'
    );
  });

  test('it names a human parked on the child, and does not promise silence (LIN-2332)', () => {
    assert.ok(flat().includes('a child already woken to you as `blocked` has a human parked on it'));
    assert.ok(flat().includes('so that silence is not a wedge'));
    // LIN-2332: the "expected to stay silent" premise is false since LIN-2297
    // made the wake guard class-aware, so a later outcome on the child does now
    // reach the coordinator. The carve-out must not reinstate it — and must not
    // over-correct into telling the coordinator to wait for that outcome, which
    // LIN-2297's research disproved as reliable.
    assert.ok(!flat().includes('expected to stay silent'));
    assert.ok(flat().includes('That exemption lasts only while it stays blocked'));
    assert.ok(flat().includes('the ~30-min clock restarts from it'));
    assert.ok(flat().includes('Never sit waiting on a wake that may never come'));
  });

  test('it uses "surface it to the human", never LIN-2269\'s rejected "keep waiting for the unblock"', () => {
    // LIN-2269 adjudicated this correction: a `blocked` step consumes the
    // once-only terminal-wake slot, so "keep waiting" waits on a wake that
    // (at the time) could never arrive. The rejected phrasing must not
    // reappear here by way of a later well-meaning edit.
    //
    // Asserts BOTH halves: the negative alone stays green if the carve-out is
    // deleted wholesale, which would make this test's name a lie.
    assert.ok(flat().includes('surface it to the human'));
    assert.ok(!flat().includes('keep waiting for the unblock'));
  });

  test('the carve-out sits INSIDE the per-child liveness clock, not merely somewhere in the file', () => {
    // The defect was location-specific: the rule at the per-child clock had no
    // carve-out even though the kickoff's statements of the same rule did. A
    // carve-out elsewhere in the manual would not fix it, so assert adjacency
    // rather than mere presence.
    const text = flat();
    const clockAt = text.indexOf('each outstanding child carries its own ~30-minute liveness clock');
    const carveAt = text.indexOf("don't nudge or re-dispatch it on this rule, surface it to the human so they can unblock it");
    const nextBulletAt = text.indexOf('**Judge its report on evidence and advance.**');
    assert.ok(clockAt > -1, 'the per-child liveness clock is present');
    assert.ok(carveAt > clockAt, 'the carve-out follows the clock it qualifies');
    assert.ok(nextBulletAt > carveAt, 'the carve-out is still inside that bullet, before the next one');
  });

  test('the per-child probe is still forbidden from becoming a standing poll', () => {
    // Regression guard: the carve-out was spliced mid-bullet, so the sentence
    // it was inserted ahead of must survive.
    assert.ok(flat().includes('Never promote that per-child probe into a standing poll'));
  });
});
