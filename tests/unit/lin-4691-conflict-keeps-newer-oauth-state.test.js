// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4691 close-out (finding-b0ffa1be): a link POST that ends in an account conflict is a LATER request than the
 * callback that already consumed its nonce, so it must not drop a newer OAuth round trip begun in another tab.
 * Begin round trip B, run the conflict responders, then B's callback check still passes.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { respondToAccountConflict } from '../../lib/account-conflict.js';
import { clearUnresolvableAccountSession } from '../../lib/account-session.js';
import { beginOAuthState, takeOAuthState } from '../../lib/oauth-state.js';

function makeRes() {
  return { statusCode: 200, body: '', status(c) { this.statusCode = c; return this; }, send(b) { this.body = b; return this; } };
}

function sessionWithNewerRoundTrip(extra = {}) {
  const session = { save(cb) { if (cb) cb(); }, ...extra };
  const state = beginOAuthState(session, { mode: 'add-source', provider: 'github' });
  return { session, state };
}

describe('a later conflict response leaves a newer OAuth round trip alone (LIN-4691)', () => {
  test('clearUnresolvableAccountSession drops the stale account id but not the nonce', () => {
    const { session, state } = sessionWithNewerRoundTrip({ accountId: 'acct-DELETED', identityAuthenticatedAt: 1 });
    clearUnresolvableAccountSession(session);
    assert.equal(session.accountId, undefined);
    assert.equal(takeOAuthState(session, state).ok, true, 'the newer callback still passes');
  });

  test('respondToAccountConflict: unknown-account 409, stale re-auth 409 and the merge offer all keep the nonce', async () => {
    const cases = {
      'unknown-account': { established: { ok: false, reason: 'unknown-account' }, session: {} },
      'stale canonical (re-auth required)': { established: { ok: false, conflict: { accountId: 'acct-B' } }, session: { accountId: 'acct-A' } },
      'fresh canonical (merge offer)': { established: { ok: false, conflict: { accountId: 'acct-B' } }, session: { accountId: 'acct-A', identityAuthenticatedAt: Date.now() } },
    };
    for (const [name, { established, session: base }] of Object.entries(cases)) {
      const { session, state } = sessionWithNewerRoundTrip(base);
      const req = { session };
      const res = makeRes();
      await respondToAccountConflict({
        req, res, established, workspace: { id: 'w' }, mode: 'add-source', returnUrlKey: 'acme',
        identityLabel: 'GitHub', reauthUrl: '/auth/github', provider: 'github',
      });
      assert.equal(res.statusCode, 409, `${name}: answered 409`);
      assert.equal(takeOAuthState(session, state).ok, true, `${name}: the newer callback still passes`);
    }
  });
});
