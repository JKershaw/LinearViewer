// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4624 (R1 of LIN-4617), finding-6dd81a65: the autopilot prompts teach the reports-to field's name, `reportsTo`.
// Every autopilot kickoff shape, and the block the dispatch factory appends to a queued kickoff, tell the autopilot to
// stamp its own id as `reportsTo` on every worker dispatch, so the run reconstructs as one session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAutopilotKickoff, AUTOPILOT_MODES, AUTOPILOT_VARIANTS } from '../../lib/prompts/autopilot-kickoff.js';
import { withAutopilotSessionHeading } from '../../lib/run-identity.js';

const BASE_URL = 'https://harbour.example';

/** Every rendered autopilot kickoff shape: mode x variant x standalone x scoped x stop-at x budget. */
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
  return out;
}

test('LIN-4624: every kickoff shape tells the autopilot to send `reportsTo` on its worker dispatches', () => {
  for (const { name, text } of renderedPrompts()) {
    assert.match(text, /as `reportsTo` on \*\*every\*\* worker dispatch/, `${name}: the Setup bullet or the id block names reportsTo`);
  }
});

test('LIN-4624: the queued kickoff block keeps its heading (the kickoff prose looks for it) and names `reportsTo`', () => {
  const text = withAutopilotSessionHeading('BODY', 'row-1');
  assert.ok(text.includes('## Your autopilot session id'));
  assert.ok(text.includes('`row-1` as `reportsTo` on **every** worker dispatch'));
});
