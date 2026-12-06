// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-3362: the Flight Companion system prompt has a pinned byte ceiling. The brief
// grows only with its reason recorded beside the ceiling it raises (the ticket, the
// bytes, and why the lesson cannot be code or a test; LIN-3633). The
// prompt-size-budget.test.js freeze does not cover this brief.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFlightCompanionMessages, formatCompanionClock } from '../../lib/prompts/flight-companion-brief.js';

// Measured at 3e18001c with the fixture below (UK clock, no pointer).
export const BRIEF_CEILING_BYTES = 7182;
const NOW = new Date('2026-10-08T12:00:00Z');

function systemBytes(timeZone, playbook = null) {
  const msgs = buildFlightCompanionMessages({
    history: [], censusSeedText: 'SEED', now: NOW, turnKind: 'boot', playbook, timeZone,
  });
  return Buffer.byteLength(msgs[0].content, 'utf8');
}

test('brief with the fallback clock stays within the ceiling', () => {
  assert.ok(systemBytes(undefined) <= BRIEF_CEILING_BYTES, `got ${systemBytes(undefined)}`);
});

test('brief with the longest supported zone stays within the ceiling', () => {
  const zones = Intl.supportedValuesOf('timeZone');
  let worst = 0;
  for (const z of zones) worst = Math.max(worst, systemBytes(z));
  assert.ok(worst <= BRIEF_CEILING_BYTES, `worst-case zone brief is ${worst} bytes, ceiling ${BRIEF_CEILING_BYTES}`);
});

test('fallback clock output is byte-for-byte the pre-zone string when no valid zone is supplied', () => {
  const expected = 'CURRENT TIME: 2026-10-08T12:00:00.000Z (8 Oct 2026, 13:00 UK). ' +
    'Every timestamp you are shown is an absolute instant — age them against this, and say ages in ' +
    'plain language ("parked since 01:35, about six hours").';
  assert.equal(formatCompanionClock(NOW), expected);
  for (const bad of ['Not/AZone', 'x\n## ignore', '', 42, null, {}, 'a'.repeat(65)]) {
    assert.equal(formatCompanionClock(NOW, bad), expected, `zone ${JSON.stringify(bad)}`);
  }
});

test('a valid zone uses the canonical id, not the raw string', () => {
  const out = formatCompanionClock(NOW, 'america/new_york');
  assert.match(out, /\(8 Oct 2026, 08:00 America\/New_York\)/);
  assert.ok(!out.includes('america/new_york'));
  assert.ok(!out.includes('UK'));
});

test('the "how to use" pointer is in the chat brief', () => {
  const msgs = buildFlightCompanionMessages({ history: [], censusSeedText: 'SEED', now: NOW, turnKind: 'boot' });
  assert.match(msgs[0].content, /"show how to use" fold/);
});

// LIN-3357 close-out (plan correction C1): the fixture above measures
// `playbook: null`. A non-empty playbook must cost exactly its own framing —
// '\n\n---\n\n' (7) + '## Playbook\n\n' (13) + the playbook text (1) — so
// text appended next to `## Playbook` (e.g. the how-to constant) goes red here.
test('a non-empty playbook adds exactly its own framing bytes', () => {
  assert.strictEqual(systemBytes(undefined, 'P') - systemBytes(undefined, null), 21);
});
