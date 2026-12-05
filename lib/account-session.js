import { emailOnlySignIn, EMAIL_FIRST_REASON } from './sign-in-policy.js';

/**
 * The single seam every sign-in path converges on (LIN-1329, Phase C of
 * LIN-1326): find-or-create the durable account, link the sign-up identity,
 * propagate any conflict, bind the account to the workspace, and set
 * `session.accountId`. Structurally prevents the five paths (Linear OAuth,
 * Linear PAT, GitHub App, GitHub Projects, Local) from duplicating this logic
 * — mirrors the anti-divergence role `linkProvider` (lib/workspace.js, LIN-562)
 * plays for provider bindings.
 *
 * Identity `scope` is ALWAYS the human's provider-side user id — Linear's
 * `viewer.id`, GitHub's user id, or (for local) the freshly-minted, globally
 * unique urlKey — NEVER a resource address (repo slug, board slug, org id).
 * This is the LIN-1329 Q1 ruling: `linkIdentity` conflicts on `(provider,
 * scope)`, so a resource-scoped identity would let two humans sharing that
 * resource false-conflict and lock the second out of ever creating an account.
 *
 * GitHub App and GitHub Projects share ONE identity provider, `github` (Q3):
 * the same human reaches the same account whichever door they sign in
 * through, even though the two providers keep separate workspace BINDINGS.
 */


/**
 * @param {Object} session - `req.session` (mutated: sets `session.accountId` on success; also
 *   canonicalizes a pre-existing `session.accountId` in place — LIN-2265 — even on a conflict
 *   return, since that's an id normalization, not a sign-in outcome).
 * @param {import('./account-store.js').AccountStore} accountStore
 * @param {import('./account-workspace-store.js').AccountWorkspaceStore} accountWorkspaceStore
 * @param {string} provider - identity provider name (`'linear'` | `'github'` | `'jira'` | `'local'` | `'email'`).
 * @param {string} scope - the human's provider-side user id (or, for local, the urlKey; for
 *   email, the normalised address).
 * @param {Object} credentials - identity metadata merged onto the identity record.
 * @param {string|null} workspaceId - the session workspace id this sign-in binds to. `null` means
 *   an identity-only sign-in (email, LIN-1892): no account↔workspace edge is written. All 10
 *   production provider callers pass a real id (the Jira API-token lane stopped calling this
 *   in LIN-4678: an add-source lane uses `resolveSessionAccount` instead).
 * @returns {Promise<{ok: true, accountId: string}|{ok: false, conflict: {accountId: string}}|{ok: false, reason: string}>}
 *   `reason: EMAIL_FIRST_REASON` (lib/sign-in-policy.js) is the email-only policy's refusal (LIN-4702): render it
 *   with `respondEmailFirst` (lib/account-conflict.js); `tests/unit/lin-4702-email-only-census.test.js` fails a
 *   caller it does not know.
 */
// LIN-2233 (LIN-2231 operator review, amendment A1): the confirmed-merge
// path (routes/auth.js) must prove BOTH sides freshly authenticated, not just
// a live session for one side plus a fresh auth for the other — otherwise a
// stolen/left-open session for the canonical account plus the sitting
// party's own real login yields a merge the session owner never proved.
// `establishAccount` stamps this only when the arriving identity actually
// proves the session's own account: re-proof of an identity P already owns
// (B1), a front-door sign-in with no live account (B2), or mint/adoption of a
// brand-new account (B4). It must NOT stamp when linking a new, unowned
// identity onto an already-live `session.accountId` (B3) — that proves only
// the arriving identity, never P, so a stale session cannot make itself look
// freshly authenticated (LIN-3140). See the branch-aware write below.
export const MERGE_CONFIRM_FRESH_AUTH_WINDOW_MS = 10 * 60 * 1000;

/**
 * Whether `session.identityAuthenticatedAt` (set by a successful
 * `establishAccount` call) falls within `windowMs` of now — the "freshly
 * authenticated" half of the merge-confirm proof standard ("two identities
 * each freshly authenticated in one session", LIN-2231 amendment A1).
 * @param {Object} session
 * @param {number} [windowMs]
 * @returns {boolean}
 */
export function isFreshlyAuthenticated(session, windowMs = MERGE_CONFIRM_FRESH_AUTH_WINDOW_MS) {
  const at = session?.identityAuthenticatedAt;
  if (!Number.isFinite(at)) return false;
  return Date.now() - at <= windowMs;
}

/**
 * Clears a `session.accountId` that `establishAccount` just reported as
 * unresolvable (`{ok: false, reason: 'unknown-account'}` — no merge
 * candidate). It does not touch the OAuth state (LIN-4691: the callback's
 * `takeOAuthState` consumed it, and a later request must not drop a newer
 * round trip's nonce). This IS the
 * non-mergeable branch of `respondToAccountConflict`
 * (`lib/account-conflict.js`), which as of LIN-2304 calls this helper
 * directly rather than keeping its own inline copy. NOT a general
 * session-reset helper, and deliberately NOT called on a mergeable
 * `conflict` return, where the id must survive for the merge-confirm flow.
 * @param {Object} session - `req.session`
 */
export function clearUnresolvableAccountSession(session) {
  delete session.accountId
  delete session.identityAuthenticatedAt
}

/**
 * Resolve `accountId` to its canonical (post-merge) form, degrading to the
 * uncanonicalized id rather than throwing — LIN-2265's degrade-never-throw
 * discipline, extracted here by LIN-2285 so every call site in
 * `establishAccount` (the self-heal, the merged-side decision, the
 * `linkIdentity` race sibling, and the final session/workspace write)
 * degrades identically.
 *
 * `resolveCanonicalAccountId` THROWS on a corrupt `mergedInto` chain (a
 * pre-existing cycle, or one deeper than maxDepth) and on a store failure.
 * Only data corrupted BEFORE LIN-2265's write-path guard shipped can reach
 * that — no new cycle can be created now — but for such an account an
 * unwrapped call would turn sign-in into a throw where it previously
 * proceeded, and on an entry path that doesn't wrap its call (as POST
 * /auth/jira/link didn't) that rejection is a generic 500 (LIN-609) rather than a clean
 * error page. Degrading instead keeps the id uncanonicalized, exactly
 * as before LIN-2265. That is safe because the write-path guard in
 * `mergeAccounts` is independent of this one — a cycle-forming merge built
 * from a stale id still fails closed there.
 * @param {import('./account-store.js').AccountStore} accountStore
 * @param {string} accountId
 * @param {string} context - short label identifying the call site, for the degrade log line
 * @returns {Promise<string>}
 */
async function resolveCanonicalDegraded(accountStore, accountId, context) {
  try {
    return await accountStore.resolveCanonicalAccountId(accountId);
  } catch (err) {
    console.error(`[account-session] canonical account resolution failed for ${accountId} (${context}); continuing with the uncanonicalized id:`, err);
    return accountId;
  }
}

/**
 * The account a signed-in session already holds, for an ADD-SOURCE lane that
 * must never create, link or adopt a sign-in identity (LIN-4678: the Jira
 * Basic API-token lane). Unlike `establishAccount` it writes nothing durable:
 * no identity, no account, no account↔workspace edge. It only reads.
 *
 * `session.accountId` is canonicalized in place first, with the same
 * degrade-never-throw rule as `establishAccount`'s self-heal (LIN-2265), so a
 * merged-away id resolves to the account that absorbed it. An id that names
 * no account (deleted account, repointed datastore) is cleared with
 * `clearUnresolvableAccountSession`, as `establishAccount`'s unknown-account
 * return is (LIN-2300), so the visitor is asked to sign in again rather than
 * failing every retry on a dead id. With no `accountStore` to read, the id
 * cannot be checked: it answers `unknown-account` but leaves the id in place.
 *
 * @param {Object} session - `req.session` (mutated: canonicalizes or clears `accountId`).
 * @param {import('./account-store.js').AccountStore} [accountStore]
 * @returns {Promise<{ok: true, accountId: string}|{ok: false, reason: 'signed-out'|'unknown-account'}>}
 */
export async function resolveSessionAccount(session, accountStore) {
  if (!session?.accountId) return { ok: false, reason: 'signed-out' };
  if (!accountStore) return { ok: false, reason: 'unknown-account' };
  const accountId = await resolveCanonicalDegraded(accountStore, session.accountId, 'session account');
  session.accountId = accountId;
  if (!(await accountStore.getAccount(accountId))) {
    clearUnresolvableAccountSession(session);
    return { ok: false, reason: 'unknown-account' };
  }
  return { ok: true, accountId };
}

export async function establishAccount(session, accountStore, accountWorkspaceStore, provider, scope, credentials, workspaceId, { name = null } = {}) {
  // LIN-4702 (D6 of plan-38a81de8): under `HARBOUR_SIGN_IN=email` (lib/sign-in-policy.js) email is the only
  // way in, and this seam is where that is decided, since every sign-in path converges here. A session with no
  // account may only be signed in by an email identity: any other provider would mint an account (B4) or sign
  // a returning identity in (B2). Refused before any read or write, so nothing is minted, linked or bound and
  // `session` is untouched. A session that holds an account is not affected: linking a provider onto it (B3)
  // or re-proving one it owns (B1) is adding a workspace, not a way in, and a conflict still offers the merge.
  // Unset, this line is never true and the seam is byte for byte as before.
  if (!session.accountId && provider !== 'email' && emailOnlySignIn(process.env)) {
    return { ok: false, reason: EMAIL_FIRST_REASON };
  }

  // LIN-2265: self-heal a stale, previously-merged `session.accountId` to its
  // current canonical form BEFORE it's used for the ownership comparison
  // below. `mergeAccounts` never touches `identities[]`, so a merged
  // account's identity stays registered on it — a later front-door login
  // with that identity puts the MERGED (non-canonical) id straight back into
  // `session.accountId`. Left uncorrected, that stale id then feeds the
  // conflict decision and the merge-confirm flow it builds
  // (`lib/account-conflict.js`'s `respondToAccountConflict`), which is what
  // let a later merge attempt offer — and confirm — a merge in the
  // OPPOSITE direction, writing a `mergedInto` CYCLE. Canonicalizing here,
  // at the one seam every sign-in path converges on, means every downstream
  // reader of `session.accountId` sees the true canonical id, not a merged one.
  if (session.accountId) {
    session.accountId = await resolveCanonicalDegraded(accountStore, session.accountId, 'self-heal');
  }

  // Resolve the identity's account FIRST, before deciding whether to mint a
  // fresh one: a returning user signs in with no `session.accountId` (a new
  // browser session, or one that logged out) but their identity is already
  // linked to their original account. Minting a new empty account here and
  // THEN calling linkIdentity would immediately self-conflict against the
  // account that actually owns the identity — silently locking a normal
  // returning user out of their own account.
  const existingOwner = await accountStore.findAccountByIdentity(provider, scope);

  let accountId;
  let minted = false;
  if (existingOwner) {
    // LIN-2285: canonicalize the OWNER for the decision and any conflict it
    // raises — `existingOwner._id` may itself have since been merged away.
    // `accountId` below stays raw (the identity's real current owner): that
    // is what `linkIdentity` needs for its own ownership re-check two lines
    // down, and naive canonicalization there would false-conflict it.
    const resolvedOwnerId = await resolveCanonicalDegraded(accountStore, existingOwner._id, 'merged-side decision');
    // Signed in as a different account than the one this identity already
    // belongs to. Strict per LIN-1326: surface the conflict, never auto-merge.
    // `session.accountId` was already canonicalized above, so this is a
    // canonical-vs-canonical comparison: when the arriving identity's
    // resolved owner IS the account already live in this session (its owner
    // was merged into it), the condition below is FALSE and execution falls
    // straight through to the idempotent re-link below — no conflict raised.
    // Deliberate, bounded behavior change (LIN-2285): this suppresses only
    // that same-account no-op confirmation (`mergeAccounts` writes nothing
    // for it either way); a merge offer against any genuinely distinct
    // canonical account is still raised exactly as before.
    if (session.accountId && session.accountId !== resolvedOwnerId) {
      return { ok: false, conflict: { accountId: resolvedOwnerId } };
    }
    accountId = existingOwner._id;
  } else if (session.accountId) {
    // Already signed in, linking a NEW identity onto the current account
    // (e.g. GitHub add-source from an active Linear-authenticated session).
    accountId = session.accountId;
  } else {
    const created = await accountStore.createAccount();
    accountId = created._id;
    minted = true;
  }

  // linkIdentity re-checks ownership itself (guards a race between the lookup
  // above and this write), so its result is the one propagated on conflict.
  const linked = await accountStore.linkIdentity(accountId, provider, scope, credentials, { name });
  if (!linked.ok) {
    if (!minted && linked.conflict) {
      // LIN-2285: a race between the `findAccountByIdentity` lookup above
      // and this write — some owner attached to the identity in between.
      // Canonicalize it before deciding whether this is a genuine conflict
      // or a same-side no-op, mirroring the decision above. Must NOT fall
      // into the mint-only adoption branch below: `accountId` here is an
      // EXISTING account with its own identities, not a brand-new orphan —
      // unconditional canonicalization regressed a currently-working sign-in
      // into a `self-merge` 500 when the raced-in owner resolved to the
      // account already being linked to (plan-review F1).
      const resolvedRaceOwnerId = await resolveCanonicalDegraded(accountStore, linked.conflict.accountId, 'linkIdentity race conflict');
      if (resolvedRaceOwnerId !== accountId) {
        return { ok: false, conflict: { accountId: resolvedRaceOwnerId } };
      }
      // Equal: the raced-in owner resolves to the very account already being
      // established here — a same-side no-op, not a merge candidate. Fall
      // through to the shared write below with `accountId` unchanged; no
      // push to identities[] happened on this call, so the identity
      // self-heals to canonical the same way the decision above does.
    } else if (!linked.conflict) {
      return linked;
    } else {
      // Self-inflicted race, mint branch ONLY: `accountId` was minted a
      // moment ago specifically because no owner existed, so it holds zero
      // identities and no session ever pointed at it. A conflict here can
      // only mean another concurrent first-sign-in for the SAME identity won
      // the unique-index race between our pre-check and our write — never a
      // genuine pre-existing owner (that would have surfaced via
      // `existingOwner` above). Adopt the winner and drop the orphan instead
      // of reporting a false conflict against the user's own sign-in. This
      // adoption must not generalise to the two branches above, or
      // LIN-1326's strict no-auto-merge invariant breaks.
      await accountStore.deleteAccount(accountId);
      accountId = linked.conflict.accountId;
    }
  }

  // LIN-2285: canonicalize once more before the write every branch above
  // converges on — the existing-owner branch's `accountId` and the mint-race
  // adoption's `linked.conflict.accountId` are both still raw at this point.
  // Every reachable branch lands here with a value this makes canonical,
  // which is what makes `established.accountId` — and every downstream
  // owner-credential write and preference read keyed off it — canonical too.
  accountId = await resolveCanonicalDegraded(accountStore, accountId, 'session write');
  if (workspaceId != null) await accountWorkspaceStore.bindAccountToWorkspace(accountId, workspaceId);
  session.accountId = accountId;
  // LIN-2233 + LIN-3140: stamp freshness only when the arriving identity
  // proves THIS session's account. `existingOwner` is B1 (re-proof of an
  // identity P already owns) or B2 (front-door sign-in as the owner); `minted`
  // is B4 (a brand-new account, or the mint-race adoption of one) whose only
  // identity was just proven. It is deliberately NOT stamped on B3, the
  // `!existingOwner && session.accountId` link-onto-live branch above: that
  // attaches a new identity on the authority of the live session alone and
  // says nothing about P. Omitting the stamp there is what stops a stale
  // session (e.g. `POST /workspace/new`, or a provider add-source) from
  // refreshing P and later being offered a merge without re-proof — the
  // branch-aware equivalent of the `completeLinkMode` save/restore, and the
  // reason that restore is now defence in depth. The race fall-through
  // (`:189-196`) reachable from B3 likewise leaves the stamp untouched.
  if (existingOwner || minted) session.identityAuthenticatedAt = Date.now();
  return { ok: true, accountId };
}
