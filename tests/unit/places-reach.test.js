// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4562 (LIN-4342 piece 1): who reaches which place. The rail shows each person the places lib/places.js admits for
 * their flags (`requestFeatureFlags`, lib/run-controls.js), in one fixed order. The ways this breaks silently: a place
 * missing for someone who needs it, one shown to someone who should not have it, or a flag that reshuffles the rest.
 *
 * Witnesses: the owner with a runner, a new user with no runner, a member, an owner whose runner lapsed but who has run
 * history (the plan review's case), and every flag on and off. LIN-4735: the owner's places no longer depend on a key, so
 * the owner with a runner, the new user and the lapsed owner all see the same rail; a member's is unchanged.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/places-reach.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { railFor, PLACES, DRILLED, placeFor, litPlaceFor, taskFromReferer } from '../../lib/places.js';
import { EXPERIMENTAL_VIEWS } from '../../lib/feature-defaults.js';
import { liveConsoleOn } from '../../lib/run-controls.js';
import { runControlsFor } from './helpers/run-flags.js';

const keysOf = (flags) => railFor(flags).flatMap(g => g.places.map(p => p.key));
const groupsOf = (flags) => railFor(flags).map(g => g.key);

const GATED = ['notes', 'live', 'runs', 'dispatch', 'connect', 'kpis', 'prompts'];

/** The flags requestFeatureFlags builds for a viewer, from the resolver itself rather than a hand-written bit. */
async function flagsFor({ owner, key = null, stored = {} }) {
  const controls = await runControlsFor({ owner, key });
  return { ...stored, ...controls, liveConsole: liveConsoleOn(stored.liveConsole, controls.owner) };
}

describe('the rail for each person', () => {
  test('the owner with a runner sees every group, in order', async () => {
    const flags = await flagsFor({ owner: true, key: 'live' });
    assert.equal(flags.runControls, true);
    assert.deepEqual(groupsOf(flags), ['desk', 'watch', 'views', 'tools', 'settings']);
    assert.deepEqual(keysOf(flags), ['home', 'backlog', 'notes', 'live', 'runs', 'swipe', 'swim', 'dispatch', 'connect', 'kpis', 'prompts', 'settings']);
  });

  test('LIN-4735: a new user with no runner sees the same places as the owner with one', async () => {
    const flags = await flagsFor({ owner: true, key: null });
    assert.equal(flags.runControls, false);
    assert.equal(flags.runSetup, true, 'the keyless owner');
    const keys = keysOf(flags);
    for (const gated of GATED) assert.ok(keys.includes(gated), `${gated} is shown to a new user`);
    assert.deepEqual(keys, keysOf(await flagsFor({ owner: true, key: 'live' })));
    assert.deepEqual(groupsOf(flags), ['desk', 'watch', 'views', 'tools', 'settings']);
  });

  test('a member who is not the owner sees none of Notes, Live, Runs, Dispatch, Connect an agent, KPIs or Prompts', async () => {
    for (const key of [null, 'live', 'lapsed']) {
      const flags = await flagsFor({ owner: false, key });
      const keys = keysOf(flags);
      for (const gated of GATED) assert.ok(!keys.includes(gated), `${gated} is hidden from a member (${key})`);
      assert.deepEqual(keys, ['home', 'backlog', 'swipe', 'swim', 'settings']);
      assert.deepEqual(groupsOf(flags), ['desk', 'views', 'settings'], 'the empty Watch and Tools groups are not drawn');
    }
  });

  test('an owner whose runner lapsed, with run history, keeps every place (LIN-4735: a lapse does not reshape the rail)', async () => {
    // The plan review's case. Before LIN-4735 the lapse took Runs and Tools away; now the owner keeps them, and a run page
    // lights Runs. The runner set-up rung on a prompt still reads runSetup, since it acts on a runner.
    const flags = await flagsFor({ owner: true, key: 'lapsed', stored: {} });
    assert.equal(flags.runSetup, true);
    assert.deepEqual(keysOf(flags), keysOf(await flagsFor({ owner: true, key: 'live' })));
    assert.equal(litPlaceFor('run', { flags }).key, 'runs');
    assert.equal(litPlaceFor('runs', { flags }).key, 'runs');
  });

  test('a stored Live Console opt-in shows Live to a member; a stored opt-out hides it from the owner', async () => {
    assert.ok(keysOf(await flagsFor({ owner: false, key: null, stored: { liveConsole: true } })).includes('live'));
    assert.ok(!keysOf(await flagsFor({ owner: true, key: 'live', stored: { liveConsole: false } })).includes('live'));
  });
});

describe('a flag adds its place in its own slot and never moves the others', () => {
  const base = { owner: true, runControls: true, liveConsole: true };
  const flagged = [{ flag: 'roadmap', key: 'roadmap' }, ...EXPERIMENTAL_VIEWS.map(({ flag, path }) => ({ flag, key: path }))];

  for (const { flag, key } of flagged) {
    test(`${flag} on adds ${key} to Views and leaves every other place in order`, () => {
      const off = keysOf(base);
      const on = keysOf({ ...base, [flag]: true });
      assert.ok(!off.includes(key));
      assert.ok(on.includes(key));
      assert.deepEqual(on.filter(k => k !== key), off, 'the others keep their order');
      assert.equal(railFor({ ...base, [flag]: true }).find(g => g.places.some(p => p.key === key)).key, 'views');
    });
  }

  test('every flag on: Views is Swipe, Swim, Roadmap, then the flagged views in EXPERIMENTAL_VIEWS order', () => {
    const all = Object.fromEntries(flagged.map(({ flag }) => [flag, true]));
    const views = railFor({ ...base, ...all }).find(g => g.key === 'views').places.map(p => p.key);
    assert.deepEqual(views, ['swipe', 'swim', 'roadmap', ...EXPERIMENTAL_VIEWS.map(v => v.path)]);
  });
});

describe('the lit place', () => {
  test('a place lights itself; a drilled-in page lights its parent', () => {
    const owner = { owner: true, runControls: true };
    assert.equal(litPlaceFor('connect', { flags: owner }).key, 'connect');
    assert.equal(litPlaceFor('proxy'), null, "the old bar's currentPage keys went with it (LIN-4568): a page names its place by key");
    assert.equal(litPlaceFor('run', { flags: owner }).key, 'runs');
    assert.equal(litPlaceFor('escalation', { flags: owner }).key, 'kpis');
    assert.equal(litPlaceFor('search', { flags: owner }).key, 'home');
  });

  test('a task page lights Backlog when it came from Backlog, Home otherwise', () => {
    assert.equal(litPlaceFor('task', { from: 'backlog' }).key, 'backlog');
    assert.equal(litPlaceFor('task', { from: 'home' }).key, 'home');
    assert.equal(litPlaceFor('task', { from: 'settings' }).key, 'home', 'an unknown origin falls back to Home');
    assert.equal(litPlaceFor('task').key, 'home');
  });

  test('a gated page a person reaches by URL lights a place their rail shows', () => {
    const member = { owner: false, runControls: false };
    for (const key of [...PLACES.map(p => p.key), ...DRILLED.map(d => d.key)]) {
      const lit = litPlaceFor(key, { flags: member });
      assert.ok(lit.who(member), `${key} lights ${lit.key}, which a member's rail shows`);
    }
    assert.equal(litPlaceFor('connect', { flags: member }).key, 'settings', 'Settings › Agent access is how a member reaches it');
  });

  test('every drilled-in parent and every reachedFrom is a place', () => {
    for (const d of DRILLED) for (const parent of [d.parent, ...(d.parents || [])]) assert.ok(PLACES.includes(placeFor(parent)), `${d.key} → ${parent}`);
    for (const p of PLACES.filter(p => p.reachedFrom)) assert.ok(placeFor(p.reachedFrom).who({}), `${p.key} → ${p.reachedFrom} is always shown`);
  });
});

// LIN-4563: a task page's parent is where the person came from, read off the Referer by path within this workspace.
describe('taskFromReferer: where a task page was reached from', () => {
  test('Backlog and a project\'s backlog are Backlog; Home is Home; anything else is the default', () => {
    const cases = [
      ['http://h/workspace/acme/backlog', 'backlog'],
      ['http://h/workspace/acme/backlog?assignee=me', 'backlog'],
      ['http://h/workspace/acme/project?id=p1', 'backlog'],
      ['http://h/workspace/acme/', 'home'],
      ['http://h/workspace/acme', 'home'],
      ['http://h/workspace/acme/#waiting-on-you', 'home'],
      ['http://h/workspace/acme/search?q=x', undefined],
      ['http://h/workspace/acme/task/LIN-1', undefined],
      ['http://h/workspace/acme/projects', undefined],
      ['http://h/workspace/other/backlog', undefined],
      ['not a url at all', undefined],
      ['', undefined],
      [undefined, undefined],
    ];
    for (const [referer, from] of cases) assert.equal(taskFromReferer(referer, 'acme'), from, String(referer));
    assert.equal(taskFromReferer('http://h/workspace/acme/backlog', ''), undefined, 'no workspace, no parent');
  });
});
