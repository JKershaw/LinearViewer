// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4691: a test session seeded mid-round-trip (`oauthState: '<nonce>'`) gets its begin stamp the way
 * `beginOAuthState` would leave it, through `seedOAuthState` (lib/oauth-state.js): a nonce with no stamp is expired.
 * A seed that names `oauthStateAt` itself (a number, or `undefined` to test the missing-stamp refusal) is left as is.
 *
 * @param {Object} session - the built test session
 * @param {Object} [initial] - the seed it was built from
 * @returns {Object} the session
 */
import { seedOAuthState } from '../../../lib/oauth-state.js';

export function stampSeededOAuthState(session, initial = {}) {
  if (typeof session.oauthState === 'string' && !Object.hasOwn(initial || {}, 'oauthStateAt')) {
    seedOAuthState(session, session.oauthState);
  }
  return session;
}
