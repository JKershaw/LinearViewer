// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3977 (outcome 11, principle 4): the Settings › Features Live Console row shows the
 * EFFECTIVE state (`liveConsoleOn`), says where it comes from, and is plain-worded.
 *
 * Run with: node --test tests/unit/live-console-settings-row.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { featuresBody } from '../../lib/render-settings-you.js';
import { liveConsoleOn } from '../../lib/run-controls.js';
import { FEATURE_DESCRIPTIONS } from '../../lib/feature-defaults.js';

const rowOf = (html) => html.match(/<div class="settings-row settings-row-switch" data-feature="liveConsole"[\s\S]*?<\/form>/)[0];
// LIN-4735: the default follows `owner` (the viewer owns the workspace), whatever their keys.
const body = (stored, owner) => featuresBody({
  urlKey: 'w', featureFlags: { owner, liveConsole: liveConsoleOn(stored, owner) }
});

test('the owner with no stored flag sees "on", and pressing it posts an opt-out', () => {
  const row = rowOf(body(undefined, true));
  assert.match(row, /aria-checked="true"/);
  assert.match(row, /● on/);
  assert.match(row, /name="enabled" value="false"/);
});

test('the on row says it is on because the viewer owns the workspace', () => {
  assert.match(rowOf(body(undefined, true)), /On because you own this workspace; turn it off to opt out/);
});

test('a stored false opts out even for the owner: the row reads off, with the plain subtitle', () => {
  const row = rowOf(body(false, true));
  assert.match(row, /aria-checked="false"/);
  assert.match(row, /name="enabled" value="true"/);
  assert.doesNotMatch(row, /On because you own this workspace/);
  assert.match(row, /Watch your agents work, live/);
});

test('a member with nothing stored: the row reads off, with no owner note', () => {
  const row = rowOf(body(undefined, false));
  assert.match(row, /aria-checked="false"/);
  assert.doesNotMatch(row, /On because you own this workspace/);
});

test('the user-visible Live Console copy has no "swarm"', () => {
  assert.doesNotMatch(FEATURE_DESCRIPTIONS.liveConsole, /swarm/i);
  assert.doesNotMatch(body(undefined, true), /swarm/i);
  const page = readFileSync(new URL('../../lib/render-live-console.js', import.meta.url), 'utf8');
  const copyLines = page.split('\n').filter((l) => /subtitle:/.test(l));
  assert.ok(copyLines.length > 0);
  for (const l of copyLines) assert.doesNotMatch(l, /swarm/i);
});
