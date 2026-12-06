// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-3849: run controls = owner AND a live Claude Code runner key / Simple Dispatcher key. Fakes only.
// LIN-4735: `owner` = the viewer is the owner, whatever their keys; it is in every result, false when closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRunControlsResolver,
  setRunControlsResolver, requestFeatureFlags
} from '../../lib/run-controls.js';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { RUNNER_GRANTS } from '../../lib/proxy-scopes.js';
import { createMockCollection } from '../fixtures/mock-collection.js';

const NOW = Date.parse('2026-10-24T12:00:00Z');
const iso = (d) => new Date(NOW + d).toISOString();
const runner = (o = {}) => ({ grants: ['take', 'dispatch'], consumed: false, expiresAt: iso(60000), ...o });
const ws = { id: 'w1', urlKey: 'acme' };

function make({ owner = 'owner', proxy = [], queue = [], proxyThrows = false } = {}) {
  return createRunControlsResolver({
    ownerCheck: async () => (owner === 'throw' ? Promise.reject(new Error('x')) : { status: owner }),
    proxyTokenStore: { listTokens: async () => { if (proxyThrows) throw new Error('down'); return proxy; } },
    dispatchTokenStore: { listTokens: async () => queue },
    now: () => NOW
  });
}
const run = (r, accountId = 'a1') => r({ workspace: ws, accountId });

test('owner with a live runner key gets run controls', async () => {
  assert.deepEqual(await run(make({ proxy: [runner()] })), { owner: true, runControls: true, runSetup: false });
});
test('member gets neither, and the stores are not read', async () => {
  assert.deepEqual(await run(make({ owner: 'not-owner', proxy: [runner()] })), { owner: false, runControls: false, runSetup: false });
});
test('owner with no key gets the set-up rung only', async () => {
  assert.deepEqual(await run(make()), { owner: true, runControls: false, runSetup: true });
});
test('expired runner key / expired queue token do not count', async () => {
  assert.equal((await run(make({ proxy: [runner({ expiresAt: iso(0) })] }))).runControls, false);
  assert.equal((await run(make({ queue: [{ expiresAt: iso(-1) }] }))).runControls, false);
  assert.equal((await run(make({ proxy: [runner({ expiresAt: iso(1) })] }))).runControls, true);
});
test('legacy null-expiry queue token counts', async () => {
  assert.equal((await run(make({ queue: [{ expiresAt: null }] }))).runControls, true);
});
test('driver/agent copies and consumed bootstraps are not runner keys', async () => {
  assert.equal((await run(make({ proxy: [runner({ grants: ['dispatch'] })] }))).runControls, false);
  assert.equal((await run(make({ proxy: [runner({ consumed: true })] }))).runControls, false);
  assert.equal((await run(make({ proxy: 'not rows', queue: null }))).runControls, false);
});
test('fails closed: owner throw, no-owner, anonymous, store throw', async () => {
  const closed = { owner: false, runControls: false, runSetup: false };
  assert.deepEqual(await run(make({ owner: 'throw', proxy: [runner()] })), closed);
  assert.deepEqual(await run(make({ owner: 'no-owner', proxy: [runner()] })), closed);
  assert.deepEqual(await run(make({ proxy: [runner()] }), null), closed);
  assert.equal((await run(make({ proxyThrows: true }))).runControls, false);
  assert.equal((await run(make({ proxyThrows: true }))).owner, true, 'a store throw is about keys, not who is looking');
});
test('requestFeatureFlags memoises per request, not per workspace', async () => {
  let calls = 0;
  setRunControlsResolver(async ({ accountId }) => { calls++; return { runControls: accountId === 'o', runSetup: false }; });
  const owner = { workspace: ws, session: { accountId: 'o' } };
  const member = { workspace: ws, session: { accountId: 'm' } };
  assert.equal((await requestFeatureFlags(owner)).runControls, true);
  assert.equal((await requestFeatureFlags(owner)).runControls, true);
  assert.equal((await requestFeatureFlags(member)).runControls, false);
  assert.equal(calls, 2);
  setRunControlsResolver(null);
  assert.equal((await requestFeatureFlags({ workspace: ws, session: {} })).runControls, false);
});

// The e2e seed (routes/test.js seedRunnerKey) mints through mintGrantBootstrap
// and exchanges the bootstrap once. Pin that the resulting working token is what
// the resolver counts, and that the spent bootstrap is not counted twice.
test('a runner key minted and exchanged through the real store is live; once revoked it is not', async () => {
  const store = new ProxyTokenStore({ collection: createMockCollection() });
  store.setOwnerCheck(async () => ({ status: 'owner' }));
  const resolver = createRunControlsResolver({
    ownerCheck: async () => ({ status: 'owner' }),
    proxyTokenStore: store,
    dispatchTokenStore: { listTokens: async () => [] }
  });
  const ask = () => resolver({ workspace: ws, accountId: 'a1' });
  assert.deepEqual(await ask(), { owner: true, runControls: false, runSetup: true });

  const bootstrap = await store.mintGrantBootstrap({ urlKey: 'acme', workspaceId: 'w1', ownerAccountId: 'a1', grants: RUNNER_GRANTS });
  assert.equal((await ask()).runControls, true, 'an unexchanged bootstrap counts');
  const working = await store.exchangeBootstrapToken(bootstrap.token);
  assert.ok(working);
  assert.equal((await ask()).runControls, true, 'the exchanged working token counts');

  await store.clear('acme');
  assert.deepEqual(await ask(), { owner: true, runControls: false, runSetup: true }, 'revoked = row deleted = no controls');
});
