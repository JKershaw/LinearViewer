// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The hosted sign-in policy (LIN-4702, D5 of plan-38a81de8 for LIN-4652).
 *
 * One setting, `HARBOUR_SIGN_IN`, off by default. With `HARBOUR_SIGN_IN=email` email is the only way in:
 * Linear, Jira, GitHub and local stop minting an account or signing a returning person in while the session
 * holds no account, and become workspaces a signed-in account adds. Unset (or empty) is today's behaviour byte
 * for byte, which is how a locally hosted Harbour stays unchanged. `lib/deployment-mode.js` cannot tell
 * harbour.cat from a self-hosted install and is not stretched to: this is the operator's explicit choice.
 *
 * Where the policy is read, so a door added later has one place to look (the seam and the starts ask the same
 * question, `signInClosedFor`):
 *   - the seam: `establishAccount` (lib/account-session.js) refuses a non-email identity for a session with no
 *     account, with `EMAIL_FIRST_REASON`; callers render it as "sign in with email first"
 *     (`respondEmailFirst`, lib/account-conflict.js), never as the merge or conflict page;
 *   - the starts: `signedOutGate` (lib/public-routes.js) sends a session with no account from every row marked
 *     `emailOnly: 'redirect'` to `/auth/email` before any OAuth round trip;
 *   - the doors: `signInDoors` (lib/components/landing-hero.js), which the landing hero, the previews' band
 *     (`renderPreviewSignIn`, lib/components/navbar.js, so `/swipe`, `/swim` and `/ship`) and the agent guide
 *     all read;
 *   - the boot: `server.js` refuses to start with the policy on and email sign-in unavailable (nobody could
 *     get in), with PAT mode on (it signs every visitor in as the token's owner, not by email), or with a value
 *     it does not know (a typo must not leave the doors silently open).
 *
 * A zero-import leaf, deliberately (N6, like lib/email-availability.js): `lib/components/navbar.js` and
 * `lib/components/landing-hero.js` sit in import cycles, and a module that imports nothing cannot close one.
 * So the boot check takes email availability and PAT mode as arguments instead of importing their predicates.
 */

/** The environment variable, and the one value that turns the policy on. */
export const SIGN_IN_POLICY_VAR = 'HARBOUR_SIGN_IN';
export const EMAIL_ONLY_VALUE = 'email';

/** The reason `establishAccount` returns when the policy refuses a sign-in. */
export const EMAIL_FIRST_REASON = 'email-sign-in-first';

/** Where a refused or redirected visitor is sent: the email door. */
export const EMAIL_SIGN_IN_PATH = '/auth/email';

function read(env) {
  const value = env?.[SIGN_IN_POLICY_VAR];
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * Whether email is the only way in. True only for an explicit `HARBOUR_SIGN_IN=email`.
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export function emailOnlySignIn(env = process.env) {
  return read(env) === EMAIL_ONLY_VALUE;
}

/**
 * Whether the policy closes every non-email way in to this session: the policy is on and the session holds no
 * account. The one spelling of the rule, read by the seam (`establishAccount`, lib/account-session.js) and by the
 * starts (`emailFirstRedirect`, lib/public-routes.js), so the two cannot drift. "No account", not "signed out": a
 * legacy session holding workspaces and no account is closed too.
 * @param {Object|undefined} session
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export function signInClosedFor(session, env = process.env) {
  return !session?.accountId && emailOnlySignIn(env);
}

/**
 * Whether an `establishAccount` result is the policy's refusal.
 * @param {{ok: boolean, reason?: string}|null|undefined} established
 * @returns {boolean}
 */
export function isEmailFirstRefusal(established) {
  return Boolean(established && established.ok === false && established.reason === EMAIL_FIRST_REASON);
}

/**
 * Why this server must not start under its sign-in policy, as one line, or `null`.
 * @param {Object} env
 * @param {{ emailAvailable: boolean, patOn: boolean }} facts - `isEmailSignInAvailable(env)` and
 *   `Boolean(patToken(env))`, passed in so this module stays a leaf.
 * @returns {string|null}
 */
export function signInPolicyBootRefusal(env, { emailAvailable, patOn }) {
  const value = read(env);
  if (value === null) return null;
  if (value !== EMAIL_ONLY_VALUE) {
    return `${SIGN_IN_POLICY_VAR} has an unrecognised value (expected "${EMAIL_ONLY_VALUE}", or unset for every sign-in door); refusing to start rather than guess which doors are open (LIN-4702)`;
  }
  if (!emailAvailable) {
    return `${SIGN_IN_POLICY_VAR}=${EMAIL_ONLY_VALUE} makes email the only way in, but email sign-in is not available on this server (its settings: lib/email-availability.js, docs/architecture/configuration.md); refusing to start, since nobody could sign in (LIN-4702)`;
  }
  if (patOn) {
    return `${SIGN_IN_POLICY_VAR}=${EMAIL_ONLY_VALUE} cannot run with PAT mode (LINEAR_ACCESS_TOKEN): PAT auto-login signs every signed-out visitor in as the token's owner, not by email. Unset one of them (LIN-4702)`;
  }
  return null;
}
