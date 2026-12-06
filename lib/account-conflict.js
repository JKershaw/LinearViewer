// SPDX-License-Identifier: AGPL-3.0-or-later
import { saveSession } from './workspace.js'
import { renderErrorPage, renderMergeConfirmPage, renderMergeReauthRequiredPage } from './render-pages.js'
import { isFreshlyAuthenticated, MERGE_CONFIRM_FRESH_AUTH_WINDOW_MS, clearUnresolvableAccountSession } from './account-session.js'
import { isEmailFirstRefusal, EMAIL_SIGN_IN_PATH } from './sign-in-policy.js'
import { isEmailSignInAvailable } from './email-availability.js'

// S3-4 (LIN-1892): the working re-proof for an email-only live account. It is a
// page that emails a SIGN-IN-mode magic link to an address already on P; opening
// and confirming it re-stamps P's freshness through the existing N2 positive
// control. It is deliberately NOT `/auth/email`: a signed-in session's
// `/auth/email` only shows "You're signed in" and cannot re-prove P (that is
// exactly what S3-1 forbids as a re-auth target).
export const EMAIL_REPROOF_URL = '/auth/email/reproof'

/**
 * S3-4 (LIN-1892): the re-auth target for a stale provider conflict against the
 * live account P. The arriving provider's own URL re-proves the INCOMING
 * identity — which belongs to another account — not P, so it cannot unlock the
 * merge. When P is email-only (an email identity and no provider identity),
 * offer the email re-proof route instead.
 *
 * LIN-4704: the same holds when P has an email identity AND provider
 * identities (the account email-only sign-in produces once a provider is added):
 * the arriving provider's login still proves only the arriving identity, so the
 * re-auth page looped and the join could never be accepted. Such a P gets the
 * email re-proof too, when this server can send sign-in email at all
 * (`isEmailSignInAvailable`); without a transport its `defaultUrl` is unchanged.
 * An email-only P keeps the S3-4 answer whatever the transport (unchanged), and
 * a P with no email identity keeps `defaultUrl` (finding-e54e4259).
 *
 * @param {Object} accountStore - an AccountStore (or a test double exposing getAccount and listEmailIdentities)
 * @param {string|null|undefined} sessionAccountId - the live canonical account id
 * @param {string} defaultUrl - the arm's existing re-auth URL for a provider P
 * @param {Object} [options]
 * @param {() => boolean} [options.emailSignInAvailable] - test seam; defaults to the one availability predicate
 * @returns {Promise<string>}
 */
export async function reproofUrlForAccount(accountStore, sessionAccountId, defaultUrl, { emailSignInAvailable = isEmailSignInAvailable } = {}) {
  if (!sessionAccountId) return defaultUrl
  try {
    const account = await accountStore.getAccount(sessionAccountId)
    const identities = account?.identities || []
    const hasProvider = identities.some(i => i.provider !== 'email' && i.provider !== 'local')
    // D2 (LIN-1892 S3 review): an address on an account merged into P still
    // makes P email-re-provable, so the has-email read is chain-aware via the
    // one store method (canonical + mergedInto chain).
    const hasEmail = (await accountStore.listEmailIdentities(sessionAccountId)).length > 0
    if (hasEmail && (!hasProvider || emailSignInAvailable())) return EMAIL_REPROOF_URL
  } catch (err) {
    console.error('[account-conflict] re-proof lookup failed:', err?.name || 'Error')
  }
  return defaultUrl
}

/**
 * The answer to the email-only policy's refusal (LIN-4702, lib/sign-in-policy.js): `establishAccount` would not
 * sign this session in with a provider because email is the only way in and the session holds no account. It is
 * not a conflict and not a merge candidate, so it is never the "Account Conflict" or merge page: it says what to
 * do, sign in with email, then add the workspace from the account page. Writes nothing; the caller has already
 * undone what it put in the session (the arriving workspace, a pending pick).
 * @param {import('express').Response} res
 * @param {string} identityLabel - "Linear", "GitHub", "Jira" or "local", for the copy
 */
export function respondEmailFirst(res, identityLabel) {
  const html = renderErrorPage('Sign in with email first', `On this Harbour, you sign in with your email address. Sign in with email, then add your ${identityLabel} workspace from your account page.`, {
    action: 'Sign in with email',
    actionUrl: EMAIL_SIGN_IN_PATH
  })
  return res.status(403).send(html)
}

/**
 * Shared account-conflict responder (LIN-2304, extracted from routes/auth.js —
 * the seam every `establishAccount` conflict-handling call site converges on:
 * Linear's own two, the non-Linear `mode:'new'` regenerate branches, and since
 * LIN-4704 the Jira and GitHub add-source and returning-container arms, which
 * pass a detached copy of the live container as `workspace`). A census in
 * tests/unit/lin-4704-join-offer-on-every-add.test.js fails a hand-made
 * "Account Conflict" page anywhere else.
 *
 * `established.conflict` present means the arriving identity already belongs
 * to a DIFFERENT, pre-existing account: a real merge candidate. The email-only
 * policy's refusal (`EMAIL_FIRST_REASON`, LIN-4702) is answered first, with
 * `respondEmailFirst`. Anything else (e.g. `established.reason ===
 * 'unknown-account'` — a stale/unrecognised `session.accountId`) is not
 * mergeable and stays the pre-existing dead-end "Account Conflict" page, unchanged.
 *
 * For a real merge candidate, amendment A1 (LIN-2231) requires BOTH sides
 * freshly authenticated before a merge can be offered as a one-click confirm
 * — a live session for the canonical side plus a fresh auth for the arriving
 * side is NOT enough (a stolen/left-open canonical session + the sitting
 * party's own real login would otherwise yield a merge the session owner
 * never proved). `isFreshlyAuthenticated` checks the canonical side's own
 * last proven identity link in THIS session; the arriving side is fresh by
 * construction (its OAuth exchange just completed, this request). When the
 * canonical side isn't fresh, the merge is refused outright (re-auth-required
 * page, no pending state stored) rather than offered — retry after fresh
 * sign-in.
 *
 * Never writes anything to the account/workspace stores itself — only
 * `POST /auth/merge/confirm` does that, after a second freshness check at
 * confirm time. Declining (not confirming, or navigating away) therefore
 * leaves both accounts byte-identical to today.
 *
 * @param {Object} params
 * @param {Object} params.req
 * @param {Object} params.res
 * @param {{ok: false, conflict?: {accountId: string}, reason?: string}} params.established
 * @param {Object} params.workspace - the container confirm upserts, with the arriving binding already linked (linkProvider): a freshly built one for a new container, or for an arm binding onto an existing container a detached copy of it (`linkedCopyForMergeOffer`, LIN-4704), never the live session object
 * @param {string} [params.refreshToken] - the arriving identity's OAuth refresh token, if any (absent for a non-refreshable provider, e.g. GitHub-family)
 * @param {'new'|'add-source'} params.mode
 * @param {string} params.returnUrlKey - urlKey to land on if the merge is later confirmed
 * @param {string} params.identityLabel - the provider-facing label for the arriving identity's copy (e.g. "Linear", "GitHub", "Jira") — never derived from a provider's display name or entryCta, both of which can diverge from the identity provider (LIN-2304).
 * @param {string} params.reauthUrl - where "Sign in again" should send the user to re-prove freshness — never derived from `provider.entryCta.href`, which can be `null`.
 * @param {string} params.provider - the identity provider name stored on the pending merge, read back at confirm time to build the correct `provider_ok` redirect.
 * @param {string|null} [params.reauthNote] - optional extra guidance on the re-auth page (e.g. LIN-1892 S3-1: a consumed email link must be requested again).
 * @returns {Promise<void>}
 */
export async function respondToAccountConflict({ req, res, established, workspace, refreshToken, mode, returnUrlKey, identityLabel, reauthUrl, provider, reauthNote = null }) {
  // LIN-4702: the email-only refusal is answered first, and is not the dead-end conflict page below. There is
  // no account in the session to clear (that is why it was refused).
  if (isEmailFirstRefusal(established)) return respondEmailFirst(res, identityLabel)
  if (!established.conflict) {
    // Non-mergeable: establishAccount refused with no merge candidate — today
    // that's exclusively `reason: 'unknown-account'` (lib/account-store.js), a
    // session.accountId that no longer resolves to a real account (deleted
    // account, restored/repointed datastore). Clear it — and its freshness
    // stamp — before rendering, or the SAME stale id is carried into every
    // retry and this 409 becomes a permanent login lockout (LIN-2266) instead
    // of the pre-LIN-2233 self-heal. It leaves the OAuth state alone (LIN-4691):
    // the callback's takeOAuthState already consumed it, and a later request
    // must not drop a newer round trip's nonce.
    clearUnresolvableAccountSession(req.session)
    const html = renderErrorPage('Account Conflict', `This ${identityLabel} account is already linked to a different Harbour account. Please sign in with that account, or contact support.`, {
      action: 'Go to homepage',
      actionUrl: '/'
    })
    return res.status(409).send(html)
  }

  const canonicalAccountId = req.session.accountId
  const mergedAccountId = established.conflict.accountId

  if (!isFreshlyAuthenticated(req.session, MERGE_CONFIRM_FRESH_AUTH_WINDOW_MS)) {
    const html = renderMergeReauthRequiredPage({ identityLabel, reauthUrl, note: reauthNote })
    return res.status(409).send(html)
  }

  req.session.pendingMerge = {
    canonicalAccountId,
    mergedAccountId,
    workspace,
    refreshToken: refreshToken || null,
    mode,
    returnUrlKey,
    provider,
    createdAt: Date.now()
  }
  await saveSession(req.session)

  const html = renderMergeConfirmPage({ identityLabel })
  return res.status(409).send(html)
}
