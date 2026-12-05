/**
 * The run-control flags `requestFeatureFlags` builds for a viewer, from the real resolver (lib/run-controls.js) rather
 * than a hand-written bit, so a test of the rail sees what a page would. Shared by tests/unit/places-reach.test.js and
 * tests/unit/lin-4697-rail-setup.test.js (LIN-4697).
 *
 * `key` is the workspace's one Claude Code runner key: null (none, a brand-new workspace), 'live', or 'lapsed' (past
 * its expiry, still listed: both token stores keep expired rows until the hourly cleanup).
 */
import { createRunControlsResolver } from '../../../lib/run-controls.js';

export async function runControlsFor({ owner, key = null }) {
  const expiresAt = new Date(Date.now() + (key === 'live' ? 3600_000 : -3600_000)).toISOString();
  const resolve = createRunControlsResolver({
    ownerCheck: async () => ({ status: owner ? 'owner' : 'not-owner' }),
    proxyTokenStore: { listTokens: async () => (key ? [{ grants: ['take', 'dispatch'], expiresAt, consumed: false }] : []) },
    dispatchTokenStore: { listTokens: async () => [] },
  });
  return resolve({ workspace: { id: 'w1', urlKey: 'acme' }, accountId: 'a1' });
}
