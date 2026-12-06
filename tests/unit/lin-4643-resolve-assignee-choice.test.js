// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4643: resolveAssigneeChoice(req, workspace, { persist }), the remembered half of the assignee filter, and where
 * it is wired.
 *
 * server.js is not import-safe in a unit test (it connects to Mongo and listens at module load; see
 * tests/unit/lin-2521-resolve-team-selection-wiring.test.js). resolveAssigneeChoice depends only on
 * `userPreferencesStore` and `console`, so its real body is sliced and EXECUTED in a vm against the real
 * UserPreferencesStore over a real MangoDB, then handed to the real resolveAssigneeSelection, as the pages do:
 * - an explicit ?assignee= is applied and, with persist, remembered; a bare load restores it; `all` clears;
 * - restore-only (the Home rows route) applies the param but never writes;
 * - a signed-out request and a store that throws both fall back to the URL;
 * - a non-persistable value (a repeated param) is applied for that request only.
 * The routes are pinned from source: Home and /backlog persist, /api/home-rows restores only, and swipe, swim, ship and
 * roadmap do not call it.
 */
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { UserPreferencesStore } from '../../lib/user-preferences.js';

const SERVER_SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../server.js'), 'utf8');

function sliceFunction(signature) {
  const startIdx = SERVER_SRC.indexOf(signature);
  assert.notEqual(startIdx, -1, `expected ${signature} in server.js`);
  const endIdx = SERVER_SRC.indexOf('\n/**', startIdx + signature.length);
  assert.notEqual(endIdx, -1);
  return SERVER_SRC.slice(startIdx, endIdx);
}

const CHOICE_SIG = 'async function resolveAssigneeChoice(req, workspace, { persist }) {';
const SELECTION_SIG = 'async function resolveAssigneeSelection(req, provider, scope, rawAssignee = req.query.assignee) {';

const workspace = { urlKey: 'acme' };
const provider = { supports: (m) => m === 'viewer', viewer: async () => ({ name: 'Local User' }) };

function load(userPreferencesStore) {
  const errors = [];
  const context = vm.createContext({ userPreferencesStore, console: { error: (...a) => errors.push(a) } });
  // resolveAssigneeSelection reads the stored `me` name through storedPersonNameOf; none is stored here, so the viewer answers.
  const fns = vm.runInContext(`${sliceFunction(CHOICE_SIG)}\n${sliceFunction(SELECTION_SIG)}\nasync function storedPersonNameOf() { return null; }\n({ resolveAssigneeChoice, resolveAssigneeSelection })`, context);
  return { ...fns, errors };
}

describe('LIN-4643 resolveAssigneeChoice, the real body over the real store', () => {
  const harness = createMangoTmpdir('lin-4643-choice-');
  let store;
  before(() => harness.connect());
  after(() => harness.close());
  beforeEach(() => { store = new UserPreferencesStore({ collection: harness.freshDb().collection('user-preferences') }); });

  const reqOf = (query, accountId = 'acc-john') => ({ query, session: { accountId } });
  // Persisting is fire-and-forget, as the team's is: let the write land before the next load reads.
  const settle = () => new Promise(r => setTimeout(r, 20));

  /** One page load as Home and /backlog run it: the choice, then the resolver, returning what the selector is handed. */
  async function pageLoad(fns, query, { persist = true, accountId } = {}) {
    const req = reqOf(query, accountId);
    const choice = await fns.resolveAssigneeChoice(req, workspace, { persist });
    const state = await fns.resolveAssigneeSelection(req, provider, {}, choice);
    await settle();
    return JSON.parse(JSON.stringify(state)); // out of the vm's realm, so deepEqual compares values
  }

  test('a chosen name is applied, remembered, and restored on a bare load', async () => {
    const fns = load(store);
    assert.deepEqual(await pageLoad(fns, { assignee: 'Other User' }), { selectedAssignee: 'Other User', resolvedAssigneeName: 'Other User' });
    assert.equal(await store.getSelectedAssignee('acc-john', 'acme'), 'Other User');
    assert.deepEqual(await pageLoad(fns, {}), { selectedAssignee: 'Other User', resolvedAssigneeName: 'Other User' });
  });

  test('a remembered `me` resolves fresh on the bare load', async () => {
    const fns = load(store);
    await pageLoad(fns, { assignee: 'me' });
    assert.equal(await store.getSelectedAssignee('acc-john', 'acme'), 'me', 'the choice is kept, not the resolved name');
    assert.deepEqual(await pageLoad(fns, {}), { selectedAssignee: 'me', resolvedAssigneeName: 'Local User' });
  });

  test('`all` clears, so a later bare load is unfiltered', async () => {
    const fns = load(store);
    await pageLoad(fns, { assignee: 'Other User' });
    assert.deepEqual(await pageLoad(fns, { assignee: 'all' }), { selectedAssignee: 'all', resolvedAssigneeName: null });
    assert.equal(await store.getSelectedAssignee('acc-john', 'acme'), null);
    assert.deepEqual(await pageLoad(fns, {}), { selectedAssignee: 'all', resolvedAssigneeName: null });
  });

  test('another person and another workspace are untouched', async () => {
    const fns = load(store);
    await pageLoad(fns, { assignee: 'Other User' });
    assert.deepEqual(await pageLoad(fns, {}, { accountId: 'acc-other' }), { selectedAssignee: 'all', resolvedAssigneeName: null });
    const req = reqOf({});
    assert.equal(await fns.resolveAssigneeChoice(req, { urlKey: 'globex' }, { persist: true }), undefined);
  });

  test('restore-only (the Home rows route) applies its param but never writes', async () => {
    const fns = load(store);
    await pageLoad(fns, { assignee: 'Other User' });
    assert.deepEqual(await pageLoad(fns, { assignee: 'Stale Name' }, { persist: false }), { selectedAssignee: 'Stale Name', resolvedAssigneeName: 'Stale Name' });
    assert.deepEqual(await pageLoad(fns, { assignee: 'all' }, { persist: false }), { selectedAssignee: 'all', resolvedAssigneeName: null });
    assert.equal(await store.getSelectedAssignee('acc-john', 'acme'), 'Other User', 'the newer choice survives a stale fold fetch');
    assert.deepEqual(await pageLoad(fns, {}, { persist: false }), { selectedAssignee: 'Other User', resolvedAssigneeName: 'Other User' }, 'and a bare fold restores it');
  });

  test('a repeated ?assignee= is applied for that request only, and the remembered choice stays', async () => {
    const fns = load(store);
    await pageLoad(fns, { assignee: 'Other User' });
    const state = await pageLoad(fns, { assignee: ['a', 'b'] });
    assert.deepEqual(state.selectedAssignee, ['a', 'b'], 'applied as today (unchanged behaviour)');
    assert.equal(await store.getSelectedAssignee('acc-john', 'acme'), 'Other User');
  });

  test('a signed-out request reads and writes nothing: the URL alone decides', async () => {
    const calls = [];
    const spy = { getSelectedAssignee: async (...a) => { calls.push(['get', ...a]); return 'X'; }, setSelectedAssignee: async (...a) => { calls.push(['set', ...a]); return true; } };
    const fns = load(spy);
    assert.equal(await fns.resolveAssigneeChoice(reqOf({ assignee: 'Other User' }, null), workspace, { persist: true }), 'Other User');
    assert.equal(await fns.resolveAssigneeChoice(reqOf({}, null), workspace, { persist: true }), undefined);
    assert.deepEqual(calls, []);
  });

  test('a store that fails never blocks the page: the read falls back to unfiltered, the write is logged', async () => {
    const failing = { getSelectedAssignee: async () => { throw new Error('read down'); }, setSelectedAssignee: async () => { throw new Error('write down'); } };
    const fns = load(failing);
    assert.equal(await fns.resolveAssigneeChoice(reqOf({}), workspace, { persist: true }), undefined);
    assert.equal(await fns.resolveAssigneeChoice(reqOf({ assignee: 'Other User' }), workspace, { persist: true }), 'Other User');
    await settle();
    assert.equal(fns.errors.length, 2, 'both failures are logged');
  });
});

describe('LIN-4643 wiring: the pages that apply the filter remember it, the others do not ask', () => {
  function routeBody(marker) {
    const idx = SERVER_SRC.indexOf(marker);
    assert.notEqual(idx, -1, `expected route ${marker}`);
    const next = SERVER_SRC.indexOf('\napp.', idx + marker.length);
    return SERVER_SRC.slice(idx, next);
  }
  const route = (path) => routeBody(`app.get('/workspace/:urlKey/${path}', workspaceFromUrl, async (req, res) => {`);
  const RESOLVE = 'const assigneeState = await resolveAssigneeSelection(req, provider, getWorkspaceCallScope(workspace), assigneeChoice);';

  test('Home and /backlog restore and persist', () => {
    for (const path of ['', 'backlog']) {
      const body = route(path);
      assert.ok(body.includes('const assigneeChoice = await resolveAssigneeChoice(req, workspace, { persist: true });'), `/${path} persists`);
      assert.ok(body.includes(RESOLVE), `/${path} resolves the remembered choice`);
    }
  });

  test('/api/home-rows restores only', () => {
    const body = route('api/home-rows');
    assert.ok(body.includes('const assigneeChoice = await resolveAssigneeChoice(req, workspace, { persist: false });'));
    assert.ok(body.includes(RESOLVE));
  });

  test('swipe, swim, ship and roadmap do not call it', () => {
    for (const path of ['swipe/:identifier?', 'swim', 'ship', 'roadmap']) {
      assert.doesNotMatch(route(path), /resolveAssigneeChoice/, `/${path} must not restore or persist the assignee`);
    }
  });

  test('exactly three call sites', () => {
    const calls = [...SERVER_SRC.matchAll(/await resolveAssigneeChoice\(/g)];
    assert.equal(calls.length, 3);
  });
});
