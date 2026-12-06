// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * refresh-on-resolve-gate.js — bounds the OAuth-exchange attempt rate on the
 * refresh-on-resolve branch (server.js's `resolveWorkspaceAccess`, the
 * `!selected.token && ownerAccountId !== UNSCOPED` block), added as part of
 * LIN-2097.
 *
 * THE GAP THIS CLOSES. LIN-2097's other half (lib/workspace-token-refresh.js's
 * `doOwnerRefresh`) freezes a rejected credential's recorded expiry instead of
 * re-stamping it forward on every forced refresh. That freeze has a direct
 * consequence: once the frozen expiry ages past the refresh buffer, EVERY
 * subsequent resolve for that owner+workspace falls into the refresh-on-resolve
 * branch and attempts a live OAuth exchange — a branch that, unlike the
 * suspect-credential lane (`attemptSuspectCredentialRefresh` in server.js, its
 * own `rejectedCredentialRegistry`-backed cooldown), has NO cooldown at all.
 * Left unguarded, freezing the expiry would turn a ~60s OAuth round-trip into a
 * per-request one — strictly worse than the defect it fixes.
 *
 * WHY NOT JUST REUSE `rejectedCredentialRegistry.isSuspect`/`shouldAttemptRefresh`.
 * That registry's mark carries a TTL (`DEFAULT_SUSPECT_TTL_MS`, 10 minutes) far
 * shorter than how long a durably-dead credential can sit unrefreshed on this
 * branch. A gate that requires `isSuspect` to still be true stops applying the
 * moment the mark ages out — even though the row is still exactly as dead — and
 * the per-request pump resumes. This gate is deliberately unconditional: it
 * never asks the registry whether a fingerprint is (still) suspect, only
 * whether IT has attempted this exact credential recently.
 *
 * FINGERPRINT-SCOPED, NOT SCOPE-ONLY. Keyed on (scopeKey, credential
 * fingerprint) together, not scopeKey alone — a genuinely NEW credential at the
 * same scope (e.g. a human re-authorizes after seeing the workspace go dark)
 * fingerprints differently and is never throttled by a stale credential's
 * cooldown; only repeated attempts against the SAME dead bytes are bounded.
 *
 * A DISTINCT cooldown budget from `rejectedCredentialRegistry`'s own
 * `scopeAttempts` map (the one `attemptSuspectCredentialRefresh`, server.js
 * :1954, spends via `shouldAttemptRefresh`'s scopeKey argument) — this module
 * owns its own state so the two gates, which guard structurally different
 * preconditions (one already holds a fingerprint from `selected`/`cached`; this
 * one, reached only when nothing resolved at all, has none and must read the
 * durable store for one), can never consume each other's budget.
 *
 * Pure aside from the injectable clock — no IO, no import of the durable store
 * or the rejected-credentials registry — so this is unit-testable exactly like
 * lib/rejected-credentials.js and lib/workspace-token-resolver.js.
 */

/** Mirrors lib/rejected-credentials.js's DEFAULT_REFRESH_COOLDOWN_MS — same class of bound, independent budget. */
export const DEFAULT_REFRESH_ON_RESOLVE_COOLDOWN_MS = 60 * 1000; // 60 seconds

/**
 * @param {Object}   [opts]
 * @param {number}   [opts.cooldownMs] minimum time between attempts against the SAME (scopeKey, fingerprint) pair
 * @param {Function} [opts.now]        injectable clock (ms), for tests
 */
// M1: sweep stale entries every this-many `shouldAttempt` calls, rather than on
// every call (an O(map size) scan per request would be its own cost) or never
// (the pre-existing defect — `lastAttempt` grew one entry per distinct
// (scopeKey, fingerprint) pair ever seen, forever, since a settled cooldown
// window left its entry behind with nothing to evict it).
const SWEEP_INTERVAL_CALLS = 200;

export function createRefreshOnResolveGate({
  cooldownMs = DEFAULT_REFRESH_ON_RESOLVE_COOLDOWN_MS,
  now = () => Date.now(),
} = {}) {
  // `${scopeKey}::${fingerprint}` -> attemptedAt
  const lastAttempt = new Map();
  let callsSinceSweep = 0;

  // Drops every entry whose cooldown window has already elapsed — safe to
  // remove unconditionally, since `shouldAttempt` only ever consults an
  // entry's age relative to `cooldownMs`; a stale one is indistinguishable
  // from no entry at all.
  function sweepStale(currentTime) {
    for (const [key, attemptedAt] of lastAttempt) {
      if (currentTime - attemptedAt >= cooldownMs) lastAttempt.delete(key);
    }
  }

  /**
   * Test-and-set: true means "go ahead and attempt the exchange", and stamps
   * the attempt as a side effect (mirroring rejectedCredentialRegistry's
   * shouldAttemptRefresh idiom) so a concurrent/rapid caller within the same
   * window sees false without needing an external lock.
   *
   * A missing scopeKey or fingerprint always attempts — with no durable
   * credential to identify, there is no dead credential's repeated exchange to
   * bound (the caller's own refresh attempt will cheaply no-op instead of
   * spending a network round-trip).
   *
   * @param {string|null|undefined} scopeKey caller-stable identity, e.g. `${ownerAccountId}:${urlKey}`
   * @param {string|null|undefined} fingerprint the stale durable credential's fingerprint
   * @param {number} [at] injectable "now", for tests
   * @returns {boolean}
   */
  function shouldAttempt(scopeKey, fingerprint, at) {
    if (!scopeKey || !fingerprint) return true;
    const key = `${scopeKey}::${fingerprint}`;
    const currentTime = at ?? now();
    if (++callsSinceSweep >= SWEEP_INTERVAL_CALLS) {
      callsSinceSweep = 0;
      sweepStale(currentTime);
    }
    const attemptedAt = lastAttempt.get(key);
    if (attemptedAt != null && currentTime - attemptedAt < cooldownMs) return false;
    lastAttempt.set(key, currentTime);
    return true;
  }

  // Test-only: exposes the map's current size so M1's sweep can be pinned
  // behaviourally rather than only by inference from shouldAttempt's boolean
  // return (mirrors _resetInflightForTests's precedent elsewhere in this
  // codebase — a narrow, clearly-named test seam beats reaching into closure
  // state).
  // LIN-4168: a key is `${scopeKey}::${fingerprint}` and a scopeKey is `${ownerAccountId}:${urlKey}`, so a workspace key's
  // entries are the ones whose scope (everything before the last `::`) ends with `:${urlKey}`. A `tokenExpired` seed on a
  // reused key would otherwise be refused its refresh until the cooldown passed.
  /** Drop every cooldown entry for one workspace key (test reset, LIN-4168). */
  function forgetUrlKey(urlKey) {
    for (const key of [...lastAttempt.keys()]) {
      const cut = key.lastIndexOf('::');
      if (cut >= 0 && key.slice(0, cut).endsWith(`:${urlKey}`)) lastAttempt.delete(key);
    }
  }
  /** Cooldown entries held for one workspace key: the key-state probe (LIN-4168). */
  function countFor(urlKey) {
    let n = 0;
    for (const key of lastAttempt.keys()) {
      const cut = key.lastIndexOf('::');
      if (cut >= 0 && key.slice(0, cut).endsWith(`:${urlKey}`)) n += 1;
    }
    return n;
  }

  return { shouldAttempt, forgetUrlKey, countFor, _sizeForTests: () => lastAttempt.size };
}
