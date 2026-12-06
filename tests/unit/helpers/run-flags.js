// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The run-control flags `requestFeatureFlags` builds for a viewer, from the real resolver (lib/run-controls.js) rather
 * than a hand-written bit, so a test of the rail sees what a page would. Shared by tests/unit/places-reach.test.js,
 * tests/unit/lin-4697-rail-setup.test.js (LIN-4697) and tests/unit/lin-4735-one-rail.test.js.
 *
 * `key` is the workspace's one Claude Code runner key: null (none, a brand-new workspace), 'live', or 'lapsed' (past
 * its expiry, still listed: both token stores keep expired rows until the hourly cleanup).
 *
 * LIN-4735: `keys` names one of KEY_STATES instead, the key states a person can put a workspace in (copy the runner
 * prompt, exchange it, let it go quiet, let it lapse, make a dispatcher key, make an agent key only …). When given, it
 * wins over `key`.
 */
import { createRunControlsResolver } from '../../../lib/run-controls.js';
import { NOBODY_LISTENING_MS } from '../../../lib/consumer-poll-warning.js';

const HOUR = 3600_000;
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

/** Each key state as the two stores' rows (proxy: runner and agent keys; dispatch: Simple Dispatcher keys). */
export const KEY_STATES = Object.freeze({
  'no key': { proxyRows: [], dispatchRows: [] },
  // The runner prompt copied, nothing has picked it up: an unexchanged bootstrap carrying `take`.
  'runner prompt copied': {
    proxyRows: [{ kind: 'bootstrap', consumed: false, grants: ['take', 'dispatch'], expiresAt: iso(HOUR) }],
    dispatchRows: [],
  },
  'runner key used just now': {
    proxyRows: [{ grants: ['take', 'dispatch'], expiresAt: iso(HOUR), lastUsedAt: iso(-60_000) }],
    dispatchRows: [],
  },
  'runner key not used lately': {
    proxyRows: [{ grants: ['take', 'dispatch'], expiresAt: iso(HOUR), lastUsedAt: iso(-(NOBODY_LISTENING_MS + 60_000)) }],
    dispatchRows: [],
  },
  'runner key lapsed': {
    proxyRows: [{ grants: ['take', 'dispatch'], expiresAt: iso(-HOUR), lastUsedAt: iso(-2 * HOUR) }],
    dispatchRows: [],
  },
  'dispatcher key live': {
    proxyRows: [],
    dispatchRows: [{ expiresAt: iso(30 * 24 * HOUR), lastUsedAt: iso(-60_000) }],
  },
  'dispatcher key lapsed': {
    proxyRows: [],
    dispatchRows: [{ expiresAt: iso(-HOUR), lastUsedAt: iso(-2 * HOUR) }],
  },
  // An agent key made under Agent access: no `take` grant, so it is not a way to take work.
  'agent key only': {
    proxyRows: [{ grants: ['read', 'write'], expiresAt: iso(30 * 24 * HOUR), lastUsedAt: iso(-60_000) }],
    dispatchRows: [],
  },
  'runner and dispatcher keys': {
    proxyRows: [{ grants: ['take', 'dispatch'], expiresAt: iso(HOUR), lastUsedAt: iso(-60_000) }],
    dispatchRows: [{ expiresAt: iso(30 * 24 * HOUR), lastUsedAt: iso(-60_000) }],
  },
});

/** The two stores for a viewer, as `createRunControlsResolver` takes them. */
export function storesFor({ key = null, keys = null } = {}) {
  if (keys) {
    const state = KEY_STATES[keys];
    if (!state) throw new Error(`run-flags: no key state named ${JSON.stringify(keys)}`);
    return {
      proxyTokenStore: { listTokens: async () => state.proxyRows },
      dispatchTokenStore: { listTokens: async () => state.dispatchRows },
    };
  }
  const expiresAt = iso(key === 'live' ? HOUR : -HOUR);
  return {
    proxyTokenStore: { listTokens: async () => (key ? [{ grants: ['take', 'dispatch'], expiresAt, consumed: false }] : []) },
    dispatchTokenStore: { listTokens: async () => [] },
  };
}

/** The real resolver for a viewer who is (or is not) the owner, over the given key state. */
export function resolverFor({ owner, key = null, keys = null }) {
  return createRunControlsResolver({
    ownerCheck: async () => ({ status: owner ? 'owner' : 'not-owner' }),
    ...storesFor({ key, keys }),
  });
}

export async function runControlsFor({ owner, key = null, keys = null }) {
  return resolverFor({ owner, key, keys })({ workspace: { id: 'w1', urlKey: 'acme' }, accountId: 'a1' });
}
