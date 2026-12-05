/**
 * Unit tests for lib/prompts/autopilot-kickoff.js
 *
 * Run with: node --test tests/unit/autopilot-kickoff.test.js
 */
import { proxyRateLimitShort } from '../../lib/proxy-rate-limits.js';
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildAutopilotKickoff, AUTOPILOT_MODES, AUTOPILOT_MODE_DEFAULT, AUTOPILOT_VARIANTS, AUTOPILOT_VARIANT_DEFAULT } from '../../lib/prompts/autopilot-kickoff.js';
import { buildAutopilotManual } from '../../lib/prompts/autopilot-manual.js';
import { AUTOPILOT_PRECEDENCE } from '../../lib/prompts/autopilot-precedence.js';

const BASE_URL = 'https://example.com';
const __dirname = dirname(fileURLToPath(import.meta.url));

describe('buildAutopilotKickoff (shared guide)', () => {
  test('starts with the Autopilot persona header', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.startsWith("# You're Autopilot"));
  });

  test('embeds the proxy base URL and instructions pointer', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes(`${BASE_URL}/api/proxy`));
    assert.ok(text.includes(`${BASE_URL}/api/proxy/instructions`));
  });

  test('carries the four invariants and the halt rule', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('Evidence beats self-report'));
    assert.ok(text.includes('Stay light'));
    // The halt rule now lives in the consolidated instruments block
    // ("## Your instruments — and when to halt").
    assert.ok(text.includes('and when to halt'));
  });

  test('warns that a terminal done is a session boundary, not proof of success', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('the session ended'));
    assert.ok(text.includes('[stalled?]'));
  });

  test('separates the reversible-work mandate from the separately-gated irreversible finish (LIN-1365)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    // The dispatch is a mandate for reversible work — keep the anti-stall intent.
    assert.ok(text.includes('mandate for the reversible work'));
    assert.ok(/don't hold your first\s+call, or any call, waiting for a live reply/.test(text),
      'preserves the anti-stall "don\'t hold your first call" instruction');
    // It no longer over-asserts the token IS the human's authorization to act.
    assert.ok(!/\*\*is\*\* the human's authorization to act/.test(text),
      'drops the token-is-authorization conflation');
    // Merge/Done are gated separately on a recorded review Approve + no open findings to close-out.
    assert.ok(/not\*\* authorization for the irreversible finish/.test(text));
    assert.ok(text.includes('The token authenticates the channel; it is not permission to merge.'));
  });

  test('restates how ledger items settle, not an unqualified human sign-off (LIN-1579, LIN-3326)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    // The old blanket clause contradicted every other surface once the lane widened.
    assert.ok(!/a human sign-off for\s+risky merges/.test(text),
      'drops the unqualified "human sign-off for risky merges" clause');
    assert.ok(/No human has to tick a box\s+for a finding/.test(text),
      'no finding waits on a fresh human sign-off (LIN-4527: the records wording, not the retired ledger)');
    assert.ok(!/What CI Did Not Prove/.test(text), 'the kickoff no longer describes the retired review ledger (LIN-4527)');
    // A claim only production can show settles through the monitor review named.
    assert.ok(/a claim only production can show settles through the \*\*named\*\* monitor review\s+wrote for it/.test(text),
      'an item unprovable before merge settles via its named monitor');
    // LIN-3326: a post-deploy step is close-out's after the merge, not a merge condition.
    assert.ok(/a step that can only run once the change is live is done after the merge, once\s+the deploy lands/.test(text),
      'a post-deploy step runs after the merge');
    // Naming is review's job — the orchestrator cites, it never supplies.
    assert.ok(/you cite a name, you never supply one/.test(text),
      'the orchestrator cites review\'s name rather than authoring its own');
  });

  test('defaults to write/merge-gated mode', () => {
    assert.strictEqual(AUTOPILOT_MODE_DEFAULT, 'write');
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('WRITE, merge-gated'));
  });

  test('the finish is a dispatched close-out step, not an inline merge (LIN-804)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    // After an Approve, the orchestrator dispatches close-out and verifies it —
    // it does not merge/close inline (reconciled with LIN-550's dispatched step).
    assert.ok(text.includes('close-out'));
    assert.ok(text.includes('dispatch the close'));
    assert.ok(text.includes('not** to merge yourself'));
  });

  test('frames the finish as having natural give — an extra pass is normal, not a stall', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('natural give'));
    assert.ok(text.includes('not churn or a stall'));
  });

  test('the watch step is a stand-by-for-push contract, not a poll loop (LIN-826)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    // Phase 2 swaps the up-chain poll for the push contract: after dispatching a
    // step the orchestrator stands by and is woken automatically with the outcome.
    assert.ok(text.includes('Stand by for the wake'));
    assert.ok(text.includes('subscribed'));
    assert.ok(text.includes('woken automatically'));
    assert.ok(text.includes('do not poll'));
    // The deleted long-poll loop must be gone — no residual watch-loop machinery.
    assert.ok(!text.includes('do { r = GET .../dispatch/{id}?wait=50 }'));
    assert.ok(!text.includes('Quiet has a ceiling'));
  });

  test('keeps the ~30-min wedged-session liveness nudge (the push can\'t see silence) (LIN-826)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    // The runtime wakes on a terminal *outcome*; a worker that goes silent without
    // terminating still needs the agent's nudge — this judgment must survive the swap.
    assert.ok(text.includes('wedged session'));
    assert.ok(text.includes('silent without ever terminating'));
    assert.ok(text.includes('30 min'));
    assert.ok(text.includes('followUpTo'));
    assert.ok(text.includes('no live session to resume'));
  });

  test('the wedged-session rule carves out an already-blocked step — a human is parked on it, not a wedge (LIN-2124/LIN-2332)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const flat = text.replace(/\s+/g, ' ');
    // Without this, a step already woken to the orchestrator as `blocked` (a human
    // parked on it — the docs/ guide already says so) still matches the ~30-min
    // silence rule as written, with nothing telling the orchestrator the silence is
    // expected — risking a nudge/re-dispatch on a run that is correctly waiting on
    // a human. This is the shipped-prompt residual named by LIN-2124, ported from
    // the already-adjudicated wording in docs/autopilot-orchestrator-prompt.md.
    // LIN-2269: the original port said "keep waiting for the unblock" — but a
    // `blocked` step consumes the once-only terminal-wake slot, so its later
    // genuine done/failed never reaches the orchestrator on the in-place resume
    // path. Waiting on a wake that provably never arrives strands the run; the
    // adjudicated wording keeps the orchestrator active instead ("surface it").
    assert.ok(flat.includes('a step already woken to you as `blocked` has a human parked on it'));
    assert.ok(!flat.includes('expected to stay silent'));
    // LIN-2332, and these three are the load-bearing half. Asserting only the
    // "you may be woken again" clause let a mutant that said "stand by for it
    // and judge the report when it lands" pass the whole suite — i.e. the exact
    // trap the ticket names, since LIN-2297's research disproved the premise
    // that an unblocked step reliably self-completes and reports.
    assert.ok(flat.includes('That exemption lasts only while it stays blocked'));
    assert.ok(flat.includes('the ~30-min clock restarts from it'));
    assert.ok(flat.includes('Never sit waiting on a wake that may never come'));
    assert.ok(flat.includes("don't nudge or re-dispatch it on this rule, surface it to the human so they can unblock it"));
  });

  test('keeps the step-4 "done means go look" cross-check after the swap (LIN-826)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    // The cross-check that earns its keep — fetch [evidence], confirm the deliverable
    // exists, treat done-while-waiting as not-yet — is untouched by the step-3 swap.
    assert.ok(text.includes('the step that earns its keep'));
    assert.ok(text.includes('[evidence]'));
    assert.ok(text.includes('claimed, not verified'));
  });

  test('reads a done-while-waiting (e2e/CI/deploy in flight) as a not-yet, not a finish', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('not-yet'));
    // The blessed confirmatory follow-up is the resolution for a done posted mid-flight.
    assert.ok(text.includes('confirm CI went green and report the run URL'));
  });

  test('the autopilot issues NO end-of-run close --cascade — the completion axis is the runner\'s (LIN-1206)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const flat = text.replace(/\s+/g, ' ');
    // LIN-1100 step 2 / Strategy B: the autopilot closes NOTHING on the completion axis.
    // The end-of-run `close --cascade` is retired now that SD's `closeOnDone` auto-closes
    // DONE windows (LIN-1100 step 1, made reliable by LIN-1219).
    assert.ok(!text.includes('cascade: true'), 'the concrete end-of-run cascade wire flag must be gone');
    assert.ok(!/abortTo: <your own\s+session id>/.test(text),
      'the autopilot no longer roots a cascade on its own session id');
    assert.ok(flat.includes('you close nothing'),
      'the run-end prose states the autopilot closes nothing on completion');
    assert.ok(flat.includes('no end-of-run cascade to issue'),
      'the end-of-run cascade is explicitly retired');
    assert.ok(text.includes('closeOnDone'), 'names the runner-owned DONE auto-close that replaces it');
  });

  test('the autopilot never closes a DONE window itself — the runner does (closeOnDone); non-DONE stays open (LIN-1206)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const flat = text.replace(/\s+/g, ' ');
    // The composed prompt inlines the manual, so both surfaces carry the inversion:
    // the runner closes a session on its DONE sentinel; the autopilot judges + advances
    // but closes no DONE window itself. (Reverses LIN-1071.)
    assert.ok(text.includes('closeOnDone'), 'names the runner-owned DONE auto-close');
    assert.ok(flat.includes("the runner's job now, not yours"),
      'the manual section is titled for the runner owning the close');
    assert.ok(flat.includes('never close a DONE window yourself'),
      'the autopilot is told it never closes a DONE window itself');
    // The child autopilot is no longer closed by the autopilot either — same inversion.
    assert.ok(text.includes('child autopilot'),
      'the child autopilot case is still named');
    assert.ok(flat.includes('do not issue an `abort`/`abortTo` to reap it'),
      'the autopilot no longer aborts/abortTo-reaps a done child');
    // Invariants preserved: no timer/guess close; resume-via-`--resume` (LIN-486) reversibility.
    assert.ok(flat.includes('event-driven off the DONE sentinel'),
      'closing stays event-driven, never timer/guess-based');
    assert.ok(text.includes('LIN-486'),
      'the --resume/LIN-486 reversibility premise is kept');
    // Non-DONE terminal windows stay open deliberately (a feature, not a leak).
    assert.ok(flat.includes('Non-DONE terminal windows are deliberately left open'),
      'non-DONE windows stay open as investigation affordances');
  });

  test('coordinates a child set as PARALLEL fan-out / fan-in with per-child liveness (LIN-874)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    // The inlined manual now describes parallel fan-out, not serial dispatch:
    // independent children go out up front and fan in as each terminal wake arrives.
    assert.ok(/fan the independent children out concurrently/i.test(text),
      'the manual dispatches independent children concurrently, not one after the last');
    assert.ok(text.includes('up front'), 'independent children are dispatched up front');
    // The waits-on join: a dependent child is held until its blocker is judged clean.
    assert.ok(/waits-on/i.test(text), 'a waits-on child is gated on its blocker');
    assert.ok(/judged clean/i.test(text), 'the blocker must be judged clean before the dependent dispatches');
    // Child-set liveness: each outstanding child carries its OWN ~30-min clock so a
    // wedged one is nudged/failed without freezing the siblings or the batch.
    assert.ok(/own ~30-minute liveness clock/i.test(text),
      'each outstanding child carries its own liveness clock at child-set level');
    assert.ok(/never freezes the siblings/i.test(text),
      'a wedged child must not freeze the siblings or the batch');
    // The serial batch language, and LIN-874 as a deferred item, are both gone.
    assert.ok(!/both are \*\*serial\*\* for now/i.test(text), 'the serial coordinator gate is removed');
    assert.ok(!text.includes('LIN-874'), 'LIN-874 is no longer listed as an unbuilt/deferred item');
  });
});

describe('buildAutopilotKickoff (inline handbook / disposition layer)', () => {
  // Anchor on structural facts (the handbook H1, the kickoff-owned lens transition,
  // ordering, the endpoint pointer) — never on handbook prose, which stays freely
  // editable in docs/autopilot-operating-manual.md.
  test('composes the handbook inline', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('# The Autopilot Handbook'));
  });

  test('the handbook is the lens — it precedes the mechanism (the four lines)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const handbookAt = text.indexOf('# The Autopilot Handbook');
    const fourLinesAt = text.indexOf('The four lines that are the human');
    assert.ok(handbookAt > -1 && fourLinesAt > -1);
    assert.ok(handbookAt < fourLinesAt, 'handbook should come before the four lines');
  });

  test('points at the manual endpoint for mid-run re-reference', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes(`${BASE_URL}/api/proxy/autopilot/manual`));
  });

  test('the inlined handbook retires the end-of-run cascade — the runner owns DONE closing (LIN-1206)', () => {
    // The manual (composed inline into every run) no longer carries an end-of-run
    // close --cascade disposition. On the completion axis the autopilot closes nothing:
    // SD's closeOnDone reaps DONE windows and non-DONE windows are left open.
    const manual = buildAutopilotManual();
    const flat = manual.replace(/\s+/g, ' ');
    assert.ok(!manual.includes('cascade: true'), 'the manual no longer gives the cascade wire flag');
    assert.ok(manual.includes('closeOnDone'), 'the manual names the runner-owned DONE auto-close');
    assert.ok(flat.includes('you close nothing'),
      'the manual states the autopilot closes nothing on completion');
    assert.ok(flat.includes('Non-DONE terminal windows are deliberately left open'),
      'the manual keeps non-DONE windows open deliberately');
  });

  test('the human\'s edge section states the escalation-discipline rubric in order (LIN-1732)', () => {
    // Rubric lives once, in the manual, under this exact heading. Anchor on the bolded
    // lead-ins and their order, never on the prose between them.
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const sectionAt = text.indexOf("## The human's edge, and how to hand back");
    assert.ok(sectionAt > -1, 'the handbook section heading is present, byte-identical');

    const gateAt = text.indexOf('Gate on Principle 0 first', sectionAt);
    const rulingAt = text.indexOf('make the question self-sufficient', sectionAt);
    const mergeAt = text.indexOf('Merge sibling blockers before you bubble up', sectionAt);
    assert.ok(gateAt > sectionAt, 'the Principle 0 gate anchor is present inside the section');
    assert.ok(rulingAt > gateAt, 'the self-sufficient question anchor follows the gate');
    assert.ok(mergeAt > rulingAt, 'the sibling-merge anchor follows the ruling format');
  });

  test('the "pause for the human" bullet points at the handbook section, without restating its rubric', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const bulletAt = text.indexOf('pause for the human');
    assert.ok(bulletAt > -1);
    const bulletEnd = text.indexOf('\n\n', bulletAt);
    const bullet = text.slice(bulletAt, bulletEnd > -1 ? bulletEnd : undefined).replace(/\s+/g, ' ');

    assert.ok(bullet.includes("The human's edge, and how to hand back"),
      'the bullet cites the handbook section by name');
    assert.ok(!bullet.includes('if_unanswered') && !bullet.includes('options[].cost'),
      'the bullet stays a pointer — it does not restate the grammar-mapping detail');
  });
});

describe('docs/autopilot-kickoff.md (doc twin — sync obligation, LIN-1732)', () => {
  test('the "pause for the human" bullet cites the handbook section by name, matching the runtime kickoff', () => {
    const doc = readFileSync(join(__dirname, '../../docs/autopilot-kickoff.md'), 'utf8');
    const bulletAt = doc.indexOf('pause for the human');
    assert.ok(bulletAt > -1, 'the doc twin still carries the pause-for-the-human bullet');
    const bulletEnd = doc.indexOf('\n\n', bulletAt);
    const bullet = doc.slice(bulletAt, bulletEnd > -1 ? bulletEnd : undefined).replace(/\s+/g, ' ');

    assert.ok(bullet.includes("The human's edge, and how to hand back"),
      'the doc twin cites the handbook section by name');
    assert.ok(!bullet.includes('if_unanswered') && !bullet.includes('options[].cost'),
      'the doc twin bullet stays a pointer too — no second rubric');
  });
});

describe('buildAutopilotKickoff (general / stack-walk)', () => {
  test('no goal → walks the stack under the precedence policy', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('none this run — walk the stack'));
  });

  test('first act fetches the stack digest (light orientation, not full bodies)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes(`${BASE_URL}/api/proxy/stack?limit=5&view=digest`));
  });

  test('a free-text goal is surfaced in the snapshot', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, goal: 'finish the Ship view' });
    assert.ok(text.includes('finish the Ship view'));
  });

  test('orient verb list points at the digest view', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('GET /stack?view=digest'));
  });

  test('deliverable cross-check is kept general (not a fixed code-only checklist)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('deliverable this task was meant to produce'));
    assert.ok(text.includes('not a fixed checklist'));
  });

  // LIN-1829: the periodicals pointer, general-mode only.
  test('first act points at the periodicals endpoint BEFORE the stack digest fetch — section order encodes precedence', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const periodicalsIdx = text.indexOf(`${BASE_URL}/api/proxy/periodicals`);
    const stackIdx = text.indexOf(`${BASE_URL}/api/proxy/stack?limit=5&view=digest`);
    assert.notEqual(periodicalsIdx, -1, 'periodicals pointer must be present');
    assert.notEqual(stackIdx, -1, 'stack digest fetch must still be present');
    assert.ok(periodicalsIdx < stackIdx, 'periodicals pointer must precede the stack fetch');
  });

  // LIN-4382: the order is AUTOPILOT_PRECEDENCE, rendered once in Orient. The general first act
  // only points at it, so the old three-level list and its "supersedes" clause are gone (pinned
  // absent in tests/unit/lin-4382-precedence-written-once.test.js).
  test('the first act points at the precedence policy in step 1, and restates no order of its own', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const firstAct = text.slice(text.indexOf('**Your first act:**'));
    assert.ok(firstAct.includes('pick under the precedence policy in step 1 above'));
    assert.ok(!firstAct.includes('supersedes'));
    assert.ok(!firstAct.includes('`due`'), 'lane states are the policy\'s to explain, not the first act\'s');
  });

  test('ranks `landed` under the stack, only when no stack work can move now (LIN-4382)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const stack = text.indexOf('3. the top of the stack');
    const landed = text.indexOf('4. a Periodical lane reading `landed`');
    assert.ok(stack > 0 && landed > stack);
    assert.ok(text.includes('only when no stack work can move now: every remaining task is in Backlog, waiting on a person, blocked or already running'));
  });

  test('glosses `never` as bounded (no evidence in the 30-day read window), not "never ran", and takes a repo-scoped one as the most overdue `due`', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('reading `never` (no evidence in the 30-day read window, not "never ran") is the most overdue `due`'));
  });

  // LIN-1932: the periodicals pointer surfaces per-repo lanes, since the top-level state alone
  // cannot tell an operator WHICH repo is overdue on a multi-repo workspace.
  test('the policy names the per-repo `repos[]` lanes and says to act on a lane\'s own state', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes("Each template's `repos[]` holds one lane per repo with its own `state`"));
    assert.ok(text.includes("act on a lane's state, not the template's top-level one"));
  });

  test('ranks 2 and 4 dispatch through the mint route and keep the opening `periodicalId` stamp', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(text.includes('mint the lane with `POST /periodicals/{id}/mint` (`repo` set for a named lane)'));
    assert.ok(text.includes('passing `periodicalId` (the template\'s `id`) on the `POST /recommend-and-dispatch` that opens that task\'s chain, and on no later call'));
  });
});

describe('buildAutopilotKickoff (scoped to an issue)', () => {
  const issue = { identifier: 'LIN-42', title: 'Fix login bug' };

  // LIN-4415: a scoped run stops once its task is complete. LIN-4382 had it take the policy's
  // tail (one Periodical) first; that default is retired, and a Periodical is taken only when the
  // human's goal asks for one. The policy still renders (rank 1 and the mint instruction serve a
  // goal that asks), so it is still not "moot".
  test('goal is pinned to the task, then the run stops: no Periodical unless the goal asks', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue });
    assert.ok(text.includes('run on autopilot until **LIN-42** (Fix login bug)'));
    assert.ok(!text.includes('precedence policy is moot'));
    assert.ok(text.includes("Do not pull other tasks off the stack, and start no Periodical unless the human's goal asks for\none. Once it is complete, stop; at a point that wants the human, just stop."));
    assert.ok(text.includes("that's your natural stopping point: report and stop. If you're walking the stack"), 'step 5\'s complete branch says the same');
    assert.ok(!/policy's tail/i.test(text), 'no pointer to a retired tail');
  });

  test('first act reads the issue and triggers recommend-and-dispatch for it', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue });
    // Lead with the brief as starting context (LIN-260); the raw /issues
    // read stays available for full detail the brief doesn't carry.
    assert.ok(text.includes('GET /brief/LIN-42'), 'scoped first act should start from the brief');
    assert.ok(text.includes('GET /issues/LIN-42'), 'raw issue detail stays available');
    // The fused verb (LIN-321) replaces the two-step GET /recommend -> POST /dispatch:
    // the scoped first act triggers recommend-and-dispatch with the issue identifier.
    assert.ok(text.includes('POST /recommend-and-dispatch'));
    assert.ok(text.includes('issueIdentifier: "LIN-42"'));
  });

  test('does not pull other tasks off the stack', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue });
    assert.ok(text.includes('Do not pull other tasks off the stack'));
  });
});

// LIN-2804: gate the two `/issues/{id}` read hints (Setup's verb catalog and the
// scoped run's first act) on the resolved provider's `issueDetail` capability.
// This file never mentions `/relations` anywhere (grep confirms zero hits), so
// only `issueDetail` gates anything here.
describe('buildAutopilotKickoff (providerUi capability gate, LIN-2804)', () => {
  const issue = { identifier: 'LIN-42', title: 'Fix login bug' };

  test('omitted/null providerUi keeps the existing line-387 assertion green, untouched', () => {
    const omitted = buildAutopilotKickoff({ baseUrl: BASE_URL, issue });
    const nulled = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: null });
    const fullCap = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { issueDetail: true } });
    assert.equal(nulled, omitted);
    assert.equal(fullCap, omitted);
    assert.ok(omitted.includes('GET /issues/LIN-42'), 'raw issue detail stays available');
  });

  test('issueDetail: false — scoped first act swaps the /issues/{id} read for a brief-only note', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { issueDetail: false } });
    assert.ok(!text.includes('GET /issues/LIN-42'), 'no /issues/{id} read hint');
    assert.ok(
      text.includes('this provider does not support raw reads of a ticket, so the brief holds its records, not its description'),
      'replacement wording present'
    );
    assert.ok(text.includes('GET /brief/LIN-42'), 'brief read hint unchanged');
  });

  test('issueDetail: false — Setup guide bullet swaps verify GET /issues/{id} for verify via GET /brief/{id}, both scoped and general', () => {
    const scopedText = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { issueDetail: false } });
    const generalText = buildAutopilotKickoff({ baseUrl: BASE_URL, providerUi: { issueDetail: false } });
    for (const text of [scopedText, generalText]) {
      assert.ok(!text.includes('verify `GET /issues/{id}`'), 'no unconditional /issues/{id} verify hint');
      assert.ok(text.includes('verify via `GET /brief/{id}` (records: verdicts, changes, findings), `GET /search`,'), 'replacement wording present');
      // The rest of the sentence — the artifact-URL clause — stays untouched.
      assert.ok(text.includes('plus the artifact URLs in `[evidence]`'));
    }
  });

  test('mutation check: comment out the gate to see these assertions fail', () => {
    // With the real gate (`providerUi?.issueDetail !== false`) restored, this is
    // the positive control: full capability keeps the unconditional hint.
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { issueDetail: true } });
    assert.ok(text.includes('GET /issues/LIN-42'));
  });

  describe('providerUi.search (LIN-2804 review Finding 1)', () => {
    // `/search` is itself capability-gated (routes/proxy-reads.js's
    // `denyIfUnsupported(provider, 'search', ...)`) — GitHub Projects
    // supports neither `issueDetail` nor `search` (Jira, since LIN-4645, supports
    // `issueDetail` but not `search`), so the Setup guide's
    // unconditional `GET /search` mention was the same defect class this
    // ticket exists to remove.

    test('search: false — Setup guide bullet drops the `GET /search` mention too, both scoped and general', () => {
      const scopedText = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { issueDetail: false, search: false } });
      const generalText = buildAutopilotKickoff({ baseUrl: BASE_URL, providerUi: { issueDetail: false, search: false } });
      for (const text of [scopedText, generalText]) {
        assert.ok(!text.includes('`GET /search`'), 'no /search mention — it 422s too on this provider');
        assert.ok(text.includes('verify via `GET /brief/{id}` (records: verdicts, changes, findings), plus the artifact URLs in `[evidence]`'), 'clause closes straight from the brief verb to the artifact-URL clause');
      }
    });

    test('search: true, issueDetail: false (no shipped provider since LIN-3092; the gate\'s contrast case) — GET /search mention still present', () => {
      const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { issueDetail: false, search: true } });
      assert.ok(text.includes('verify via `GET /brief/{id}` (records: verdicts, changes, findings), `GET /search`,'), '/search retained when actually supported');
    });

    test('omitted/null search reproduces byte-identical output (defaults to full capability)', () => {
      const omitted = buildAutopilotKickoff({ baseUrl: BASE_URL, issue });
      const explicitTrue = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { search: true } });
      assert.equal(explicitTrue, omitted);
    });

    test('mutation check: comment out the search gate to see these assertions fail', () => {
      const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: { search: true } });
      assert.ok(text.includes('`GET /search`'));
    });

    test('real registered provider parity: the Setup guide never names an endpoint the resolved provider does not support', async () => {
      const { linearProvider } = await import('../../lib/providers/linear/index.js');
      const { localProvider } = await import('../../lib/providers/local/index.js');
      const { githubProvider } = await import('../../lib/providers/github/index.js');
      const { githubProjectsProvider } = await import('../../lib/providers/github-projects/index.js');
      const { jiraProvider } = await import('../../lib/providers/jira/index.js');

      for (const provider of [linearProvider, localProvider, githubProvider, githubProjectsProvider, jiraProvider]) {
        const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, providerUi: provider.ui });
        if (text.includes(`GET /issues/${issue.identifier}`)) {
          assert.equal(provider.supports('issueDetail'), true, `${provider.name}: rendered /issues/{id} but does not support issueDetail`);
        }
        if (text.includes('`GET /search`')) {
          assert.equal(provider.supports('search'), true, `${provider.name}: rendered /search but does not support search`);
        }
      }
    });
  });
});

// LIN-1829 pinned the scoped snapshot byte for byte so the general-only periodicals pointer could
// never leak into it. LIN-4382 changed it on purpose to name the precedence policy's tail; LIN-4415
// changes it again on purpose: the tail is retired, so the goal block's last two lines now say the
// run starts no Periodical unless the human's goal asks, and stops once its task is complete. The
// golden (tests/fixtures/autopilot-kickoff/scoped-snapshot-golden.txt) was re-captured for that one
// change, and the assertions below say what may and may not differ. LIN-4502 re-captured it for the
// brief hint alone (BRIEF_HINT: the words come from the task's record, not a description block). LIN-4527 re-captured
// it for the ledger's wording alone: the close-out step's line now says the merge is gated on open findings.
// LIN-4624 re-captured it for the reports-to field's new name alone: the two recommend-and-dispatch bodies send
// `reportsTo`, not `sessionId` (finding-6dd81a65; tests/unit/lin-4624-autopilot-prompt-names.test.js).
describe('buildAutopilotKickoff (scoped snapshot, LIN-1829 golden updated for LIN-4415)', () => {
  const SEP = '\n\n---\n\n';
  // Must match the exact params the golden was generated with.
  const GOLDEN_ISSUE = { identifier: 'LIN-42', title: 'Fix the thing' };

  function scopedSnapshotSection(params) {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue: GOLDEN_ISSUE, ...params });
    const sections = text.split(SEP);
    return sections[sections.length - 1];
  }

  test('scoped snapshot section is byte-identical to the golden fixture', () => {
    const golden = readFileSync(join(__dirname, '../fixtures/autopilot-kickoff/scoped-snapshot-golden.txt'), 'utf8');
    assert.strictEqual(scopedSnapshotSection(), golden);
  });

  // LIN-4415 witness 1: a scoped run with no goal is told to stop, and nothing in its prompt tells
  // it to take a Periodical once its task is done. The `/periodicals` check already held at
  // LIN-4382 (the read lived only in the policy); it stays as a regression pin.
  test('a no-goal scoped snapshot stops on completion and carries no periodicals read', () => {
    const snapshot = scopedSnapshotSection();
    assert.ok(snapshot.includes("start no Periodical unless the human's goal asks for\none. Once it is complete, stop;"));
    assert.ok(!snapshot.includes('/periodicals'), 'the read lives in the policy, once, not in the snapshot');
    assert.ok(!/\btail\b/i.test(snapshot), 'the snapshot names no tail');
  });

  test('a no-goal scoped kickoff carries none of the retired completion-tail wording', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue: GOLDEN_ISSUE });
    for (const retired of [
      /The tail: a scoped run ends with one Periodical/i,
      /policy's tail/i,
      /takes no tail/i,
      /tail of its own/i,
      /one Periodical, then stop/i,
      /harbour-periodical-gate/,
      /drive the review task the mint opens yourself/i,
    ]) {
      assert.ok(!retired.test(text), `retired wording ${retired} is gone`);
    }
    // The scoped first act still starts on the task, never on the periodicals.
    const firstAct = text.slice(text.indexOf('**Your first act:**'));
    assert.ok(!firstAct.includes('periodicals'));
  });

  // LIN-4415 witness 2 (kept behaviour): the opt-in is the human's own goal text. It rides on the
  // scoped goal block (LIN-2818), and the policy still carries rank 1 and the mint instruction.
  test('a scoped goal that asks for a Periodical reaches the run, with rank 1 and the mint instruction', () => {
    const goal = 'then run the Seams & Tangles Periodical';
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue: GOLDEN_ISSUE, goal });
    assert.ok(text.includes(`**Additional context from the human:** ${goal}`));
    assert.ok(text.includes('1. an explicit goal from the human;'));
    assert.ok(text.includes('mint the lane with `POST /periodicals/{id}/mint` (`repo` set for a named lane)'));
  });

  test('the scoped run still never pulls other tasks off the stack', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue: GOLDEN_ISSUE });
    assert.ok(text.includes('Do not pull other tasks off the stack,'));
  });

  // NOTE: this reconstitutes `text` from its own sections plus the golden, so it can only fail
  // when `golden !== sections.at(-1)`, which the first test already asserts. It is a structural
  // sanity check on the reconstitution itself, not independent full-text coverage.
  test('reconstituting scoped output from its own sections plus the golden snapshot is lossless (structural, not independent full-text coverage)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue: GOLDEN_ISSUE });
    const sections = text.split(SEP);
    const golden = readFileSync(join(__dirname, '../fixtures/autopilot-kickoff/scoped-snapshot-golden.txt'), 'utf8');
    const reconstituted = [...sections.slice(0, -1), golden].join(SEP);
    assert.strictEqual(reconstituted, text);
  });

  // Replaces "guide's original two-level Orient list still renders verbatim, unconditionally":
  // the guide WAS edited (LIN-4382). Its Orient step now renders AUTOPILOT_PRECEDENCE, still
  // unconditionally, and the two-level list is gone from both modes.
  test('Orient renders AUTOPILOT_PRECEDENCE in both modes, and the two-level list is gone', () => {
    const scopedText = buildAutopilotKickoff({ baseUrl: BASE_URL, issue: GOLDEN_ISSUE });
    const generalText = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const TWO_LEVEL_ORIENT = '(1) an explicit goal from the human, else (2) the top of';
    const FIRST_LINE = AUTOPILOT_PRECEDENCE.split('\n')[0];
    for (const text of [scopedText, generalText]) {
      assert.ok(!text.includes(TWO_LEVEL_ORIENT));
      assert.ok(text.includes(`   ${FIRST_LINE}`));
    }
  });
});

describe('buildAutopilotKickoff (originNote seam, LIN-918)', () => {
  const issue = { identifier: 'LIN-918', title: 'Feedback widget actions' };
  const NOTE = '**Origin — raw feedback:** filed directly from the in-app feedback widget.';

  test('omitting originNote is byte-identical to the default (no drift)', () => {
    assert.strictEqual(
      buildAutopilotKickoff({ baseUrl: BASE_URL, issue, originNote: '' }),
      buildAutopilotKickoff({ baseUrl: BASE_URL, issue })
    );
    // Also byte-identical for a general (unscoped) run.
    assert.strictEqual(
      buildAutopilotKickoff({ baseUrl: BASE_URL, originNote: '   ' }),
      buildAutopilotKickoff({ baseUrl: BASE_URL })
    );
  });

  test('appends the note to a scoped run without disturbing the pinned goal', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, originNote: NOTE });
    assert.ok(text.includes('run on autopilot until **LIN-918**'));
    assert.ok(text.includes(NOTE));
    // The note sits inside the goal block, before the snapshot's proxy line.
    assert.ok(text.indexOf(NOTE) < text.indexOf('**Proxy:** base'));
  });

  test('appends the note to a general run too', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, goal: 'ship it', originNote: NOTE });
    assert.ok(text.includes('**Goal from the human:** ship it'));
    assert.ok(text.includes(NOTE));
  });
});

describe('buildAutopilotKickoff (scoped goal delivery, LIN-2818)', () => {
  const issue = { identifier: 'LIN-2818', title: 'Scoped kickoff carries the goal' };
  const GOAL = 'Also rename the `foo` helper and update its callers.';
  const ORIGIN = '**Origin — raw feedback:** filed from the widget.';

  test('a non-empty goal on a scoped run renders the pinned task line AND the context line', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, goal: GOAL });
    assert.ok(text.includes('run on autopilot until **LIN-2818** (Scoped kickoff carries the goal)'));
    assert.ok(text.includes('**Additional context from the human:** ' + GOAL));
  });

  test('omitted/empty/whitespace-only goal is byte-identical to the bare scoped call', () => {
    const bare = buildAutopilotKickoff({ baseUrl: BASE_URL, issue });
    assert.strictEqual(buildAutopilotKickoff({ baseUrl: BASE_URL, issue, goal: undefined }), bare);
    assert.strictEqual(buildAutopilotKickoff({ baseUrl: BASE_URL, issue, goal: '' }), bare);
    assert.strictEqual(buildAutopilotKickoff({ baseUrl: BASE_URL, issue, goal: '   \n  ' }), bare);
    assert.ok(!bare.includes('**Additional context from the human:**'));
  });

  test('goal and originNote compose on a scoped run — goal context first, then originNote', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, goal: GOAL, originNote: ORIGIN });
    assert.ok(text.includes(GOAL));
    assert.ok(text.includes(ORIGIN));
    assert.ok(
      text.indexOf('**Additional context from the human:**') < text.indexOf(ORIGIN),
      "goal's context note renders before the originNote framing"
    );
  });

  test('LIN-2730 shape: scoped + stepper + multi-line goal renders all three', () => {
    const multiline = 'line one\nline two\n- bullet three';
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, variant: 'stepper', goal: multiline });
    assert.ok(text.includes("You're running as the STEPPER"), 'stepper disposition is present');
    assert.ok(text.includes('run on autopilot until **LIN-2818**'), 'pinned scoped goal line is present');
    assert.ok(text.includes('**Additional context from the human:** ' + multiline), 'the multi-line goal is carried intact');
  });
});

describe('buildAutopilotKickoff (maxTasks budget, LIN-1751)', () => {
  const issue = { identifier: 'LIN-1751', title: 'Bounded autonomous runs' };

  test('omitting maxTasks is byte-identical to the default (no drift)', () => {
    assert.strictEqual(
      buildAutopilotKickoff({ baseUrl: BASE_URL }),
      buildAutopilotKickoff({ baseUrl: BASE_URL, maxTasks: null })
    );
    assert.strictEqual(
      buildAutopilotKickoff({ baseUrl: BASE_URL, issue }),
      buildAutopilotKickoff({ baseUrl: BASE_URL, issue, maxTasks: undefined })
    );
    assert.strictEqual(
      buildAutopilotKickoff({ baseUrl: BASE_URL, goal: 'ship it', variant: 'stepper' }),
      buildAutopilotKickoff({ baseUrl: BASE_URL, goal: 'ship it', variant: 'stepper', maxTasks: null })
    );
  });

  test('an invalid maxTasks (0, negative, non-integer) is treated the same as absent — byte-identical', () => {
    const base = buildAutopilotKickoff({ baseUrl: BASE_URL });
    for (const bad of [0, -1, 1.5, NaN]) {
      assert.strictEqual(buildAutopilotKickoff({ baseUrl: BASE_URL, maxTasks: bad }), base,
        `maxTasks: ${bad} must not be treated as a declared budget`);
    }
  });

  test('a declared budget states the scope bound up front, beside mode', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, maxTasks: 50 });
    assert.ok(text.includes('Task budget: up to 50 distinct tasks this run'));
    // Stated near the mode block, before the goal block.
    assert.ok(text.indexOf('Task budget') < text.indexOf('**Goal from the human:**'));
  });

  test('a budget of exactly 1 uses the singular "task"', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, maxTasks: 1 });
    assert.ok(text.includes('Task budget: up to 1 distinct task this run.'));
    assert.ok(!text.includes('1 distinct tasks'));
  });

  test('the finish-line sentence becomes budget-aware when maxTasks is set', () => {
    const unbudgeted = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(unbudgeted.includes('has no finish line — it runs until it needs you.'));

    const budgeted = buildAutopilotKickoff({ baseUrl: BASE_URL, maxTasks: 50 });
    assert.ok(!budgeted.includes('has no finish line — it runs until it needs you.'));
    assert.ok(budgeted.includes('This run covers **up to 50 distinct tasks**'));
    assert.ok(budgeted.includes('BUDGET_EXHAUSTED'));
  });

  test('the BUDGET_EXHAUSTED quirk-list bullet appears only when a budget is declared', () => {
    // The inlined manual (docs/autopilot-operating-manual.md) mentions
    // BUDGET_EXHAUSTED generically regardless of whether THIS run is budgeted
    // (it has no per-run templating), so assert on the kickoff's own quirk
    // bullet text specifically, not the bare code string.
    const QUIRK_BULLET = 'means this run reached its task budget';
    const unbudgeted = buildAutopilotKickoff({ baseUrl: BASE_URL });
    assert.ok(!unbudgeted.includes(QUIRK_BULLET));

    const budgeted = buildAutopilotKickoff({ baseUrl: BASE_URL, maxTasks: 50 });
    // LIN-2934: the bullet now names its bound discriminator explicitly.
    assert.ok(budgeted.includes("A `409 BUDGET_EXHAUSTED` with `bound: 'tasks'` means this run reached its task budget"));
    assert.ok(budgeted.includes('not a\n  failure and not a broken instrument'),
      'must be framed as an orderly finish, matching the DUPLICATE_DISPATCH quirk\'s framing');
    // Sits in the same quirks list as the existing DUPLICATE_DISPATCH entry.
    assert.ok(budgeted.indexOf('DUPLICATE_DISPATCH') < budgeted.indexOf(QUIRK_BULLET));
  });

  test('a budgeted scoped run still pins the goal and names the task, unaffected by the budget block', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, maxTasks: 10 });
    assert.ok(text.includes('run on autopilot until **LIN-1751**'));
    assert.ok(text.includes('Task budget: up to 10 distinct tasks this run.'));
  });
});

describe('buildAutopilotKickoff (read-only mode)', () => {
  test('restricts the worker to findings-only and names the boundary', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, mode: 'readonly' });
    assert.ok(text.includes('READ-ONLY'));
    // LIN-2354: provider-neutral rewording — "Linear state changes" named no
    // particular workspace's provider and is not true for a non-Linear one.
    assert.ok(text.includes('no code changes, no PRs, no tracker state changes'));
    assert.ok(!text.includes('Linear'), 'read-only mode text must carry no literal "Linear"');
    assert.ok(!text.includes('WRITE, merge-gated'));
  });

  test('is honest that read-only is a convention enforced via plain dispatch, not the fused verb', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, mode: 'readonly' });
    // read-only must not lean on recommend-and-dispatch (which generates write-shaped prompts)
    assert.ok(text.includes('plain `POST /dispatch`'));
    assert.ok(text.includes('not a sandbox the platform enforces'));
  });

  test('AUTOPILOT_MODES enumerates the supported modes', () => {
    assert.deepStrictEqual(AUTOPILOT_MODES, ['write', 'readonly']);
  });
});

describe('buildAutopilotKickoff (variant axis, LIN-791)', () => {
  // The kickoff body is composed as sections joined by this exact separator;
  // the stepper variant inserts ONE extra section, so splitting on it lets us
  // prove the insertion is purely additive (the standard sections are untouched).
  const SEP = '\n\n---\n\n';
  const STEPPER_MARKER = "You're running as the STEPPER";

  test('AUTOPILOT_VARIANTS enumerates the variants; default is standard', () => {
    assert.deepStrictEqual(AUTOPILOT_VARIANTS, ['standard', 'stepper']);
    assert.strictEqual(AUTOPILOT_VARIANT_DEFAULT, 'standard');
  });

  test("omitting variant === variant:'standard' (byte-identical default path)", () => {
    // Pin the default so the standard path can never silently drift onto the
    // stepper branch. Covers the general, scoped, and readonly permutations.
    const cases = [
      { baseUrl: BASE_URL },
      { baseUrl: BASE_URL, goal: 'ship the thing' },
      { baseUrl: BASE_URL, mode: 'readonly' },
      { baseUrl: BASE_URL, issue: { identifier: 'LIN-42', title: 'Do work' } },
    ];
    for (const c of cases) {
      assert.strictEqual(
        buildAutopilotKickoff(c),
        buildAutopilotKickoff({ ...c, variant: 'standard' }),
        `default must equal explicit standard for ${JSON.stringify(c)}`
      );
    }
  });

  test('standard output carries NO stepper disposition markers', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'standard' });
    assert.ok(!text.includes(STEPPER_MARKER));
    assert.ok(!text.includes('beat N/M'));
    assert.ok(!text.includes('followUpTo: ROOT'));
  });

  test('stepper inserts exactly one additive section — the standard sections stay byte-identical', () => {
    const standard = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'standard' });
    const stepper = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'stepper' });

    const stdSections = standard.split(SEP);
    const stepSections = stepper.split(SEP);
    // stepper adds exactly one section.
    assert.strictEqual(stepSections.length, stdSections.length + 1);
    // and the added one is the stepper disposition.
    const added = stepSections.filter(s => s.includes(STEPPER_MARKER));
    assert.strictEqual(added.length, 1);
    // Removing the stepper section reconstitutes the standard kickoff EXACTLY —
    // proves the intro/manual/guide/snapshot are untouched by the variant.
    const withoutStepper = stepSections.filter(s => !s.includes(STEPPER_MARKER)).join(SEP);
    assert.strictEqual(withoutStepper, standard);
  });

  test('stepper output carries the full disposition (warm beats, ROOT, force, subscription, push rails, labels, challenge, wrap-up)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'stepper' });
    assert.ok(text.includes(STEPPER_MARKER));
    assert.ok(text.includes('3–6'));                 // decompose into 3–6 beats
    assert.ok(text.includes('ROOT'));                // beat 1 fresh, captured as ROOT
    assert.ok(text.includes('followUpTo: ROOT'));    // later beats anchor on ROOT
    assert.ok(text.includes('force: true'));         // force on every resume
    assert.ok(text.includes("subscription: 'everything'")); // LIN-901: every beat declares the everything edge (push rails, §6)
    assert.ok(text.includes('waitForFollowUps: true')); // LIN-845: every beat asks for the worker-side hold
    assert.ok(text.includes('beat N/M'));            // label every send
    assert.ok(text.includes('PENDING'));             // PENDING wake = clean advance, the push signal
    assert.ok(text.toLowerCase().includes('challenge'));
    assert.ok(text.toLowerCase().includes('wrap-up'));
    assert.ok(/warm/i.test(text));                   // warm single-session default
  });

  test('the stepper is on PUSH RAILS — it stands by, no hand-rolled long-poll keep-alive (LIN-843)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'stepper' });
    // The orchestrator stands by for the up-chain wake instead of long-polling.
    assert.ok(/stand by/i.test(text), 'stepper instructs the orchestrator to stand by');
    assert.ok(/push rails/i.test(text), 'names the push-rails contract');
    // The old long-poll keep-alive loop must be gone as the delivery mechanism —
    // run_in_background may still appear, but only as something to NOT do.
    assert.ok(!/long-poll background wait IS your/i.test(text), 'the old keep-warm-via-long-poll claim is gone');
    assert.ok(/do not run a `run_in_background` long-poll/i.test(text) || /do not .*long-poll/i.test(text),
      'long-poll is now prohibited, not the mechanism');
  });

  test('beats carry BOTH halves of the warm drip — subscription:everything (wake) AND waitForFollowUps (hold) (LIN-845)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'stepper' });
    // subscription:'everything' alone wires only the up-chain wake; without
    // waitForFollowUps the worker finalizes after beat 1 and beat 2 falls back to a
    // cold `claude --resume`.
    assert.ok(text.includes("subscription: 'everything'"));
    assert.ok(text.includes('waitForFollowUps: true'));
    // The hold parks the worker at AWAITING_FOLLOWUP so the next beat lands in-session.
    assert.ok(text.includes('AWAITING_FOLLOWUP'));
    // Standard runs must never carry the stepper-only hold instruction.
    const standard = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'standard' });
    assert.ok(!standard.includes('waitForFollowUps: true'));
  });

  test('stepper gates on a SINGLE task up front — a batch coordinates child autopilots in PARALLEL, it does not step into the first (LIN-888 / LIN-874)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'stepper' });
    // The up-front single-task gate: stepping is one task's arc; instructions that
    // name a batch of tasks must switch to coordinating one child autopilot per task,
    // not step into the first.
    assert.ok(text.includes('is this ONE task, or a batch'), 'stepper carries the up-front single-task gate');
    assert.ok(/single task/i.test(text));
    assert.ok(text.includes('child autopilot'));         // coordinate, don't step
    assert.ok(text.includes("variant: 'stepper'"));      // each child is itself stepped
    // References the manual's mechanism rather than re-describing child dispatch.
    assert.ok(text.includes('Dispatching a child autopilot'));
    // LIN-874: batch handling is parallel fan-out / fan-in, not serial. Independent
    // children dispatch concurrently, a waits-on child is gated on its blocker's
    // terminal wake, and one stalled child never blocks its siblings or the batch.
    assert.ok(/concurrent/i.test(text), 'independent children fan out concurrently, not serially');
    assert.ok(/waits-on/i.test(text), 'a waits-on child is held back until its blocker is judged clean');
    assert.ok(/never blocks its siblings or the batch/i.test(text), 'one stalled child does not block its siblings or the batch');
    // The old serial batch-gate language is replaced, not layered on top of.
    assert.ok(!/serial/i.test(text), 'the serial batch-gate wording is removed, not retained');
    assert.ok(!/one at a time/i.test(text), 'the "one child at a time" wording is removed');
    // The gate is scoped to the stepper section: a standard kickoff never carries it.
    // (The byte-identical-standard test above is the structural guard; this pins the
    // gate's distinctive lead specifically to the stepper branch.)
    const standard = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'standard' });
    assert.ok(!standard.includes('is this ONE task, or a batch'), 'the batch gate must not leak into the standard kickoff');
  });

  test('variant is orthogonal to mode — stepper composes with readonly', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, mode: 'readonly', variant: 'stepper' });
    assert.ok(text.includes('READ-ONLY'));
    assert.ok(text.includes(STEPPER_MARKER));
  });

  // The carve-out clause is isolated to the stepper's OWN beat 4 before asserting, using the
  // same heading-split idiom the LIN-1324 composition test uses. Asserting against the whole
  // flattened kickoff would not discriminate: `variant: 'stepper'` emits the standard
  // orchestrator sections too, and step 3's already-shipped carve-out (LIN-2124/LIN-2269)
  // states the operative directive verbatim — so a whole-text `includes` for the shared
  // sentence passes even with the stepper branches unfixed (LIN-2294 review, mutation M3).
  const flatStepperBeat4 = ({ standalone = false } = {}) => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'stepper', standalone });
    const afterStepper = text.split(STEPPER_MARKER)[1];
    assert.ok(afterStepper, 'stepper section marker is present');
    const stepperSection = afterStepper.split('**Hard rules')[0];
    const heading = standalone
      ? /^4\. \*\*Wait per Setup's session-id check/m
      : /^4\. \*\*Stand by for the push/m;
    const beat4Section = stepperSection.split(heading)[1];
    assert.ok(beat4Section, 'stepper beat 4 heading is present and unchanged');
    // Stop at beat 5 so the assertions cannot reach past beat 4 into later stepper prose.
    return beat4Section.split(/^5\. \*\*/m)[0].replace(/\s+/g, ' ');
  };

  test('stepper beat 4 (push) carves out an already-blocked beat — a human is parked on it, not a wedge (LIN-2294/LIN-2332)', () => {
    const beat4 = flatStepperBeat4();
    // Ported from the already-adjudicated orchestrator wording (LIN-2124/LIN-2269):
    // without this, a beat already woken to the stepper as `blocked` still matches
    // the ~30-min wedged-beat ceiling as written, with nothing telling the stepper the
    // silence is expected — risking a nudge/re-dispatch on a beat a human is parked on.
    assert.ok(beat4.includes('a beat already woken to you as `blocked` has a human parked on it'));
    assert.ok(!beat4.includes('expected to stay silent'));
    // LIN-2332, and these three are the load-bearing half. Asserting only the
    // "you may be woken again" clause let a mutant that said "stand by for it
    // and judge the report when it lands" pass the whole suite — i.e. the exact
    // trap the ticket names, since LIN-2297's research disproved the premise
    // that an unblocked step reliably self-completes and reports.
    assert.ok(beat4.includes('That exemption lasts only while it stays blocked'));
    assert.ok(beat4.includes('the ~30-min clock restarts from it'));
    assert.ok(beat4.includes('Never sit waiting on a wake that may never come'));
    // The operative directive, not just the setup sentence — dropping this half must go red.
    assert.ok(beat4.includes("don't nudge or re-dispatch it on this rule, surface it to the human so they can unblock it"));
  });

  test('stepper beat 4 (standalone) carves out an already-blocked beat — a human is parked on it, not a wedge (LIN-2294/LIN-2332)', () => {
    const beat4 = flatStepperBeat4({ standalone: true });
    assert.ok(beat4.includes('a beat already woken to you as `blocked` has a human parked on it'));
    assert.ok(!beat4.includes('expected to stay silent'));
    // LIN-2332, and these three are the load-bearing half. Asserting only the
    // "you may be woken again" clause let a mutant that said "stand by for it
    // and judge the report when it lands" pass the whole suite — i.e. the exact
    // trap the ticket names, since LIN-2297's research disproved the premise
    // that an unblocked step reliably self-completes and reports.
    assert.ok(beat4.includes('That exemption lasts only while it stays blocked'));
    assert.ok(beat4.includes('the ~30-min clock restarts from it'));
    assert.ok(beat4.includes('Never sit waiting on a wake that may never come'));
    assert.ok(beat4.includes("don't nudge or re-dispatch it on this rule, surface it to the human so they can unblock it"));
  });
});

describe('buildAutopilotKickoff (standalone mode, LIN-1117)', () => {
  const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

  test('standalone: true inlines a UUID session id in the Setup bullet', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    assert.ok(text.includes('Your session id is `'));
    assert.ok(UUID_PATTERN.test(text), 'must contain a valid UUID');
    // The override clause bridges the standalone-copy path to the dispatch path.
    assert.ok(text.includes('overrides this value with the true dispatch id'));
  });

  test('standalone: true generates a fresh UUID on each call', () => {
    const t1 = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    const t2 = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    assert.notStrictEqual(t1, t2);
  });

  test('standalone: false (default) keeps the byte-identical dispatched contract', () => {
    const defaultText = buildAutopilotKickoff({ baseUrl: BASE_URL });
    const explicitText = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: false });
    assert.strictEqual(explicitText, defaultText);
  });

  test('standalone step 3 leads with stand-by as the default, keyed off the Setup session-id check (LIN-1324)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    // Stand-by is no longer only the push-rails wording — the standalone branch
    // must offer it too, gated on whether Setup found a real dispatch id.
    assert.ok(text.includes('Your autopilot session id'), 'step 3 references the Setup session-id block');
    assert.ok(/stand by/i.test(text), 'standalone still offers the stand-by discipline');
    assert.ok(text.includes('woken automatically'));
    // The bounded, one-off probe survives for the no-substrate case.
    assert.ok(text.includes('?wait=50'));
    assert.ok(/one-off|single.*call/i.test(text));
    // No standing loop anywhere in the standalone output.
    assert.ok(!text.includes('background loop'), 'the standing background poll loop is gone');
    assert.ok(!text.includes('not one call per turn'), 'the old standing-loop framing is gone');
  });

  test('standalone step 3: real dispatch id -> stand by; minted UUID only -> bounded one-off liveness probe, never a standing loop (LIN-1324)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    const step3 = text.split(/^3\. \*\*Wait per Setup's session-id check/m)[1].split(/^4\. \*\*Cross-check/m)[0];
    // Stand-by half: woken automatically on a terminal outcome, no polling.
    assert.ok(/stand by/i.test(step3));
    assert.ok(step3.includes('woken automatically'));
    assert.ok(/do not poll|don'?t poll/i.test(step3));
    // Bounded-probe half: a single, explicit, one-off call — never a standing loop.
    assert.ok(step3.includes('?wait=50'));
    assert.ok(/one-off|single/i.test(step3));
    assert.ok(!step3.includes('background loop'));
    // Both halves keep the ~30-min wedged-session judgment and the rate limit.
    assert.ok(step3.includes('30 min') || step3.includes('30-min'));
    // LIN-4656: the limit is stated from the code's own numbers (lib/proxy-rate-limits.js).
    assert.ok(step3.includes(proxyRateLimitShort()), 'step 3 states the limit the proxy enforces');
  });

  test('standalone keeps waitForFollowUps and wedged-session ceiling', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    assert.ok(text.includes('followUpTo'));
    assert.ok(text.includes('30 min'));
    assert.ok(text.includes('liveness'));
  });

  test('standalone also carves out an already-blocked step — a human is parked on it (LIN-2124/LIN-2332)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    const flat = text.replace(/\s+/g, ' ');
    // Both variants of the wedged-session rule need the carve-out — the ticket's
    // own scope note is that the "both-paths" rule doesn't apply here (this isn't
    // the recommendation-prompt pair), but BOTH shipped kickoff variants still do.
    // LIN-2269: same forward fix as the pushed variant above — "surface it to the
    // human" replaces "keep waiting for the unblock", since the wake that wording
    // waited on is suppressed by the in-place resume path (LIN-1357's terminal-wake
    // slot; see lib/dispatch-terminal.js).
    assert.ok(flat.includes('a step already woken to you as `blocked` has a human parked on it'));
    assert.ok(!flat.includes('expected to stay silent'));
    // LIN-2332, and these three are the load-bearing half. Asserting only the
    // "you may be woken again" clause let a mutant that said "stand by for it
    // and judge the report when it lands" pass the whole suite — i.e. the exact
    // trap the ticket names, since LIN-2297's research disproved the premise
    // that an unblocked step reliably self-completes and reports.
    assert.ok(flat.includes('That exemption lasts only while it stays blocked'));
    assert.ok(flat.includes('the ~30-min clock restarts from it'));
    assert.ok(flat.includes('Never sit waiting on a wake that may never come'));
    assert.ok(flat.includes("don't nudge or re-dispatch it on this rule, surface it to the human so they can unblock it"));
  });

  test('standalone now DOES tell the agent to check for the "Your autopilot session id" block (LIN-1324)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, standalone: true });
    // Reversed from the pre-fix contract: standalone can no longer assume it has no
    // wake substrate — it must check at runtime whether the queue stamped a real,
    // resumable session id block onto this prompt, and that check is what decides
    // stand-by vs. the bounded probe.
    assert.ok(text.includes('Your autopilot session id'));
    assert.ok(/block/i.test(text) && /very end/i.test(text));
    assert.ok(!text.includes('### Your autopilot session id'), 'the block itself is only appended at dispatch time, not inlined here');
  });

  test('standalone mode is orthogonal to variant — stepper composes with standalone (LIN-1324)', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, variant: 'stepper', standalone: true });
    // The stepper marker is present.
    assert.ok(text.includes("You're running as the STEPPER"));
    // The standalone Setup inline UUID is present.
    assert.ok(text.includes('Your session id is `'));
    assert.ok(UUID_PATTERN.test(text));
    const afterStepper = text.split("You're running as the STEPPER")[1];
    const stepperSection = afterStepper.split('**Hard rules')[0];
    // Beat 3 now ALWAYS carries subscription: 'everything', standalone or not (LIN-1324) —
    // a real dispatch id, if one turns out to exist, needs the up-chain edge declared to wake.
    assert.ok(stepperSection.includes("subscription: 'everything'"),
      'beat 3 must carry subscription: everything even in the standalone build, so a real wake can land');
    // waitForFollowUps is kept.
    assert.ok(text.includes('waitForFollowUps: true'));
    // Beat 4 offers both the stand-by half and the bounded-probe half, and never a
    // standing background loop.
    const beat4Section = stepperSection.split(/^4\. \*\*Wait per Setup's session-id check/m)[1];
    assert.ok(beat4Section, 'beat 4 heading uses the new session-id-check wording');
    assert.ok(/stand by/i.test(beat4Section));
    assert.ok(beat4Section.includes('?wait=50'));
    assert.ok(!beat4Section.includes('background loop'));
    // Hard rules converge on the same check, also without a standing loop.
    const hardRulesSection = afterStepper.split('**Hard rules')[1];
    assert.ok(hardRulesSection.includes("subscription: 'everything'"));
    assert.ok(/stand by/i.test(hardRulesSection));
    assert.ok(hardRulesSection.includes('one-off'));
    assert.ok(!hardRulesSection.includes('background loop'));
    // Beat 5's corrective followUpTo must carry the same subscription: 'everything'
    // wake edge as beat 3 (LIN-1324 review finding) — otherwise a corrective re-judge
    // on a real-id run gets no [pending] wake and stalls to the wedged ceiling, the
    // exact failure mode this ticket exists to fix, reintroduced on the corrective path.
    const beat5Section = stepperSection.split(/^5\. \*\*Judge AND challenge/m)[1];
    assert.ok(beat5Section, 'beat 5 heading is present');
    assert.ok(beat5Section.includes("subscription: 'everything'"),
      "beat 5's corrective followUpTo must carry subscription: 'everything' even in the standalone build");
  });

  test('standalone mode is orthogonal to mode — readonly composes with standalone', () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, mode: 'readonly', standalone: true });
    assert.ok(text.includes('READ-ONLY'));
    assert.ok(text.includes('Your session id is `'));
    assert.ok(UUID_PATTERN.test(text));
    assert.ok(/stand by/i.test(text));
    assert.ok(text.includes('?wait=50'));
  });
});

// LIN-3246 / LIN-2949 P1b: the kickoff-side boundary. `stopAt: 'pr'` replaces the
// shared finish-line text (the WRITE mode wording and the "dispatch the close"
// section, both carried by standard AND stepper because they live in the shared
// body) with a shorter stop block. P1a owns the row fact, seam guard and relay;
// a stepped close-out beat is a plain `custom` dispatch no seam can classify, so
// the stepped bound lives here in the words.
describe('buildAutopilotKickoff (stopAt boundary — LIN-3246 / LIN-2949 P1b)', () => {
  const issue = { identifier: 'LIN-3246', title: 'Bound the run to the PR' };

  test('omitted/null stopAt is byte-identical to the default (no drift) for both variants', () => {
    for (const variant of ['standard', 'stepper']) {
      const bare = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, variant });
      assert.strictEqual(buildAutopilotKickoff({ baseUrl: BASE_URL, issue, variant, stopAt: null }), bare);
      assert.strictEqual(buildAutopilotKickoff({ baseUrl: BASE_URL, issue, variant, stopAt: undefined }), bare);
    }
    assert.strictEqual(
      buildAutopilotKickoff({ baseUrl: BASE_URL }),
      buildAutopilotKickoff({ baseUrl: BASE_URL, stopAt: null })
    );
  });

  test('an unknown stopAt value is ignored — same builder idiom as mode/variant', () => {
    // `mode`/`variant` treat any unrecognised value as the default rather than
    // throwing, so an unknown `stopAt` must be ignored too (not switch on the block).
    const bare = buildAutopilotKickoff({ baseUrl: BASE_URL, issue });
    for (const bad of ['merge', 'PR', 'close-out', '']) {
      assert.strictEqual(buildAutopilotKickoff({ baseUrl: BASE_URL, issue, stopAt: bad }), bare,
        `stopAt: ${JSON.stringify(bad)} must not switch on the stop block`);
    }
  });

  for (const variant of ['standard', 'stepper']) {
    test(`stopAt:'pr' (${variant}) replaces the finish-line text with the stop block`, () => {
      const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, variant, stopAt: 'pr' });
      const flat = text.replace(/\s+/g, ' ');
      // The stop block, carried by both variants because it lives in the shared body.
      assert.ok(flat.includes("## The finish line: stop at the PR — close-out is the person's to send"));
      assert.ok(text.includes('ready for close-out'));
      assert.ok(text.includes("close-out is the **person's** to send"));
      assert.ok(text.includes('Never dispatch `close-out` and never merge'));
      assert.ok(flat.includes('including as a stepped beat'),
        'the stepped-beat bound must be stated (N2: no seam can classify a custom close-out beat)');
      assert.ok(text.includes('**Mode: WRITE, stop at the PR.**'), 'the mode block carries the bound too');
      // The close-out dispatch instruction and merge-gated wording are gone.
      assert.ok(!text.includes('dispatch the `close-out` step'), 'must not tell the run to dispatch close-out');
      assert.ok(!text.includes('WRITE, merge-gated'), 'the merge-gated mode wording is replaced');
      assert.ok(!text.includes('The merge and the close aren'), 'the dispatch-the-close section is replaced');
    });

    test(`stopAt:'pr' (${variant}) is not longer than the default output`, () => {
      const def = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, variant });
      const stop = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, variant, stopAt: 'pr' });
      assert.ok(Buffer.byteLength(stop) < Buffer.byteLength(def),
        `stop-at-PR (${Buffer.byteLength(stop)} bytes) must be shorter than the default (${Buffer.byteLength(def)} bytes)`);
    });
  }

  test("stopAt:'pr' keeps the declared scope budget, without the open-ended claim", () => {
    const text = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, stopAt: 'pr', maxTasks: 5 });
    assert.ok(text.includes('This run also covers **up to 5 distinct tasks**'));
    // A PR-bounded run has a finish line, so the open-ended sentence must not survive.
    assert.ok(!text.includes('has no finish line — it runs until it needs you.'));
  });
});
