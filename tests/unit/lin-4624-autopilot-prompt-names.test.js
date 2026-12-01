// LIN-4624 (R1 of LIN-4617), finding-6dd81a65: the autopilot prompts teach the reports-to field's new name.
//
// Autopilots are the main sender of `sessionId` on three R1 inputs (POST /dispatch, recommend-and-dispatch, the
// autopilot kickoff; the inputs table R1 kept, now lib/retired-wire-names.js). R4's gate reads those inputs' old-name counts as zero for 7 days
// counted from the day the prompts taught the new name, so a prompt still telling an autopilot to send `sessionId`
// keeps the counts above zero and the gate never starts. The retired-names census
// (tests/unit/lin-4627-retired-names-census.test.js) cannot see this: `sessionId` also names the request session and
// the run page's id, so it is skipped there by spelling. This census reads the RENDERED text instead: every autopilot
// kickoff shape, the block the dispatch factory appends to a queued kickoff, the operating manual the kickoff embeds,
// the worker-lane body and the passage runner's prompt. In that text `sessionId` may appear only as a route's path parameter (`:sessionId`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAutopilotKickoff, AUTOPILOT_MODES, AUTOPILOT_VARIANTS } from '../../lib/prompts/autopilot-kickoff.js';
import { buildAutopilotManual } from '../../lib/prompts/autopilot-manual.js';
import { buildWorkerLaneKickoff } from '../../lib/prompts/worker-lane-kickoff.js';
import { buildPassageRunnerKickoff } from '../../lib/prompts/passage-runner-kickoff.js';
import { buildRunnerKickoff } from '../../lib/prompts/runner-kickoff.js';
import { withAutopilotSessionHeading } from '../../lib/run-identity.js';
import { RENAMED, SPELLED_RETIRED_NAMES } from '../../lib/retired-wire-names.js';

const BASE_URL = 'https://harbour.example';

/** Every rendered autopilot prompt shape: mode x variant x standalone x scoped x stop-at x budget, plus the rest. */
function renderedPrompts() {
  const out = [];
  for (const mode of AUTOPILOT_MODES) {
    for (const variant of AUTOPILOT_VARIANTS) {
      for (const standalone of [false, true]) {
        for (const issue of [null, { identifier: 'LIN-1', title: 'A task' }]) {
          for (const stopAt of [null, 'pr']) {
            for (const maxTasks of [null, 5]) {
              const name = `kickoff mode=${mode} variant=${variant} standalone=${standalone} scoped=${!!issue} stopAt=${stopAt} maxTasks=${maxTasks}`;
              const body = buildAutopilotKickoff({ baseUrl: BASE_URL, issue, mode, variant, standalone, stopAt, maxTasks });
              // A queued kickoff carries the factory's block naming its own id (lib/run-identity.js).
              out.push({ name, text: withAutopilotSessionHeading(body, 'row-1') });
            }
          }
        }
      }
    }
  }
  out.push({ name: 'operating manual', text: buildAutopilotManual() });
  out.push({ name: 'worker-lane body', text: buildWorkerLaneKickoff() });
  // finding-f467a341: a passage run stamps the field on every leg-child kickoff (POST /autopilot/kickoff), so its prompt counts too.
  out.push({ name: 'passage runner', text: buildPassageRunnerKickoff() });
  // finding-a9349ddb: the runner kickoff serves docs/runner-prompt.md, which tells the runner what every post carries.
  out.push({ name: 'runner', text: buildRunnerKickoff({ baseUrl: BASE_URL }) });
  return out;
}

/**
 * A retired wire name in a prompt: `sessionId` as anything but a route's path parameter, any other retired field name,
 * or (LIN-4627, the area lesson: R4 widens this to each name it retires) the records layer's old `"run"` field and kind.
 */
const OLD_FIELDS = SPELLED_RETIRED_NAMES.filter((n) => !n.startsWith('lineage')); // the stored step values are not taught
const OLD_NAME = new RegExp(`(?<!:)\\bsessionId\\b|\\b(?:${OLD_FIELDS.join('|')})\\b|"run"\\s*:|\\bkind=run\\b|\`"run"\``);
const [OLD_STEP, OLD_GROUP, OLD_PASS] = ['stepId', 'runId', 'passId'].map((n) => Object.keys(RENAMED).find((old) => RENAMED[old] === n));

export function oldNameLines() {
  const hits = [];
  for (const { name, text } of renderedPrompts()) {
    text.split('\n').forEach((line, i) => {
      if (OLD_NAME.test(line)) hits.push(`${name}:${i + 1} ${line.trim().slice(0, 160)}`);
    });
  }
  return hits;
}

test('LIN-4624: no rendered prompt names a retired wire name (`sessionId` only as a `:sessionId` route parameter)', () => {
  const hits = oldNameLines();
  assert.deepEqual(hits, [], `${hits.length} line(s) still teach the old name; teach \`reportsTo\`:\n${hits.join('\n')}`);
});

test('LIN-4624: every kickoff shape tells the autopilot to send `reportsTo` on its worker dispatches', () => {
  for (const { name, text } of renderedPrompts().filter((p) => p.name.startsWith('kickoff'))) {
    assert.match(text, /as `reportsTo` on \*\*every\*\* worker dispatch/, `${name}: the Setup bullet or the id block names reportsTo`);
  }
});

test('LIN-4624: the queued kickoff block keeps its heading (the kickoff prose looks for it) and names `reportsTo`', () => {
  const text = withAutopilotSessionHeading('BODY', 'row-1');
  assert.ok(text.includes('## Your autopilot session id'));
  assert.ok(text.includes('`row-1` as `reportsTo` on **every** worker dispatch'));
});

test('LIN-4624: the census catches a planted old-name instruction', () => {
  assert.ok(OLD_NAME.test('Pass it as `sessionId` on every worker dispatch'));
  assert.ok(OLD_NAME.test('{ issueIdentifier, target, sessionId }'));
  assert.ok(OLD_NAME.test(`Every post carries the lineage's first item as \`${OLD_STEP}\``));
  assert.ok(OLD_NAME.test(`the \`${OLD_PASS}\` and \`${OLD_GROUP}\` of the row`));
  assert.ok(OLD_NAME.test('POST /api/proxy/records { "kind": "finding", "run": "<id>" }'));
  assert.ok(OLD_NAME.test('GET /api/proxy/records?kind=run'));
  assert.ok(!OLD_NAME.test('Every post carries the lineage\'s first item as `stepId`, filed under its `"pass"`'), 'the new names pass');
  assert.ok(!OLD_NAME.test('PATCH /api/dispatch/:sessionId/trim'), 'a route path parameter is not the field');
});
