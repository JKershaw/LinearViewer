// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4643: the assignee filter is remembered per person per workspace, like the team filter.
 *
 * Witnesses, on the real UserPreferencesStore over a real MangoDB (tests/fixtures/mango-tmpdir.js), so `$set`/`$unset`
 * on a dotted path and concurrent upserts behave as the engine does, not as a hand-rolled double would:
 * - a choice round-trips per account and per workspace; another workspace and another account read null;
 * - `all`, blank and null clear only the assignee entry, never storing the string "all";
 * - the team and assignee writes of one page load both land, in either order (a read-merge-write setter loses one);
 * - a urlKey with `.` or `$` is refused, because it would address another field through the dotted path;
 * - an array, a non-string or an over-long choice is not stored.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { UserPreferencesStore, MAX_ASSIGNEE_CHOICE_LENGTH } from '../../lib/user-preferences.js';

const A = 'acc-john';
const B = 'acc-other';
const TEAM = '11111111-1111-4111-8111-111111111111';

describe('LIN-4643 remembered assignee (real MangoDB)', () => {
  const harness = createMangoTmpdir('lin-4643-');
  let store;
  let raw;
  before(() => harness.connect());
  after(() => harness.close());
  beforeEach(() => {
    raw = harness.freshDb().collection('user-preferences');
    store = new UserPreferencesStore({ collection: raw });
  });

  test('a choice round-trips per account and per workspace', async () => {
    assert.equal(await store.setSelectedAssignee(A, 'acme', 'Other User'), true);
    assert.equal(await store.getSelectedAssignee(A, 'acme'), 'Other User');
    assert.equal(await store.getSelectedAssignee(A, 'globex'), null, 'another workspace is untouched');
    assert.equal(await store.getSelectedAssignee(B, 'acme'), null, 'another person is untouched');

    await store.setSelectedAssignee(A, 'globex', 'me');
    assert.equal(await store.getSelectedAssignee(A, 'globex'), 'me', '`me` is kept as the choice, not a resolved name');
    assert.equal(await store.getSelectedAssignee(A, 'acme'), 'Other User');
  });

  test('`all`, blank and null clear only the assignee entry', async () => {
    await store.saveUserPreferences(A, { features: { collective: true }, openRouterApiKey: 'sk-or-v1-keep' });
    await store.setSelectedTeam(A, 'acme', TEAM);
    for (const clearing of ['all', '', '   ', null]) {
      await store.setSelectedAssignee(A, 'acme', 'Other User');
      await store.setSelectedAssignee(A, 'globex', 'me');
      assert.equal(await store.setSelectedAssignee(A, 'acme', clearing), true);
      assert.equal(await store.getSelectedAssignee(A, 'acme'), null, `${JSON.stringify(clearing)} clears`);
      const prefs = await store.getUserPreferences(A);
      assert.equal('acme' in (prefs.selectedAssigneeByWorkspace || {}), false, `${JSON.stringify(clearing)} removes the entry, it does not store it`);
      assert.equal(prefs.selectedAssigneeByWorkspace.globex, 'me', 'the other workspace survives');
      assert.equal(prefs.selectedTeamByWorkspace.acme, TEAM, 'the team entry survives');
      assert.deepEqual(prefs.features, { collective: true });
      assert.equal(prefs.openRouterApiKey, 'sk-or-v1-keep');
    }
  });

  test('clearing for an account with no document writes nothing', async () => {
    assert.equal(await store.setSelectedAssignee(A, 'acme', 'all'), true);
    assert.equal(await raw.findOne({ _id: A }), null);
  });

  for (const order of ['team first', 'assignee first']) {
    test(`the team and assignee writes of one page load both land (${order}, new account)`, async () => {
      const writes = [() => store.setSelectedTeam(A, 'acme', TEAM), () => store.setSelectedAssignee(A, 'acme', 'me')];
      if (order === 'assignee first') writes.reverse();
      const results = await Promise.all(writes.map(w => w()));
      assert.deepEqual(results, [true, true]);
      assert.equal(await store.getSelectedTeam(A, 'acme'), TEAM);
      assert.equal(await store.getSelectedAssignee(A, 'acme'), 'me');
    });

    test(`the team and assignee writes both land on an existing document (${order})`, async () => {
      await store.saveUserPreferences(A, { theme: 'dark' });
      const writes = [() => store.setSelectedTeam(A, 'acme', TEAM), () => store.setSelectedAssignee(A, 'acme', 'Other User')];
      if (order === 'assignee first') writes.reverse();
      await Promise.all(writes.map(w => w()));
      const prefs = await store.getUserPreferences(A);
      assert.equal(prefs.selectedTeamByWorkspace.acme, TEAM);
      assert.equal(prefs.selectedAssigneeByWorkspace.acme, 'Other User');
      assert.equal(prefs.theme, 'dark');
    });
  }

  test('a urlKey that is not a workspace urlKey is refused, for both maps', async () => {
    await store.saveUserPreferences(A, { theme: 'dark' });
    for (const key of ['a.b', '$x', 'acme.selectedTeamByWorkspace', '', 'x'.repeat(51)]) {
      assert.equal(await store.setSelectedAssignee(A, key, 'Other User'), false, `assignee refuses ${JSON.stringify(key)}`);
      assert.equal(await store.setSelectedTeam(A, key, TEAM), false, `team refuses ${JSON.stringify(key)}`);
      assert.equal(await store.setSelectedAssignee(A, key, 'all'), false, `assignee clear refuses ${JSON.stringify(key)}`);
    }
    const doc = await raw.findOne({ _id: A });
    assert.deepEqual(doc.preferences, { theme: 'dark' }, 'nothing was written');
  });

  test('an array, a non-string or an over-long choice is not stored, and leaves the remembered one', async () => {
    await store.setSelectedAssignee(A, 'acme', 'Other User');
    for (const bad of [['a', 'b'], 42, { name: 'x' }, 'x'.repeat(MAX_ASSIGNEE_CHOICE_LENGTH + 1)]) {
      assert.equal(await store.setSelectedAssignee(A, 'acme', bad), false, `refuses ${JSON.stringify(bad).slice(0, 30)}`);
    }
    assert.equal(await store.getSelectedAssignee(A, 'acme'), 'Other User');
    assert.equal(await store.setSelectedAssignee(A, 'acme', 'x'.repeat(MAX_ASSIGNEE_CHOICE_LENGTH)), true, 'the bound itself is kept');
  });

  test('missing account or workspace reads null and writes nothing', async () => {
    assert.equal(await store.getSelectedAssignee(undefined, 'acme'), null);
    assert.equal(await store.getSelectedAssignee(A, undefined), null);
    assert.equal(await store.setSelectedAssignee(undefined, 'acme', 'me'), false);
    assert.equal(await store.setSelectedAssignee(A, undefined, 'me'), false);
  });
});
