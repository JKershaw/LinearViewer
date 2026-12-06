// SPDX-License-Identifier: AGPL-3.0-or-later
// The free identifiers LIN-4672 added to the sliced server.js bodies (`ensureValidToken`, `handleUnauthorizedError`), so a
// harness that runs those bodies in a `node:vm` context binds them in one call instead of by hand. The readability check
// is the REAL one (lib/connection-credential.js) reading the context's own `connectionStore` and `ownerCredentialStore`,
// looked up at call time, so a harness's fakes decide what the stores hold and a test that changes them sees the change.
import { createCredentialReadability } from '../../../lib/connection-credential.js';
import { RELINK_CAUSE } from '../../../lib/refresh-strategy.js';
import { getWorkspaceToken } from '../../../lib/workspace.js';

/**
 * @param {object} context - a `vm.createContext(...)` sandbox that already holds `ownerCredentialStore`
 *   (and `connectionStore`, for a connection-backed workspace)
 * @param {object} [options]
 * @param {Function} [options.resolveCanonicalAccountId]
 * @returns {object} the same context
 */
export function withCredentialReadability(context, { resolveCanonicalAccountId = (id) => id } = {}) {
  context.RELINK_CAUSE = RELINK_CAUSE;
  context.getWorkspaceToken = context.getWorkspaceToken || getWorkspaceToken;
  context.credentialReadability = (workspace, ownerAccountId) => createCredentialReadability({
    connectionStore: context.connectionStore,
    ownerCredentialStore: context.ownerCredentialStore,
    resolveCanonicalAccountId,
  })(workspace, ownerAccountId);
  // A harness that stubs `sendRelinkNotice` (rather than slicing the real one) sees the credential notice as a re-link notice.
  if (typeof context.sendRelinkNotice === 'function' && !context.sendUnreadableCredentialNotice) {
    context.sendUnreadableCredentialNotice = (workspace, res) => context.sendRelinkNotice(workspace, res);
  }
  return context;
}
