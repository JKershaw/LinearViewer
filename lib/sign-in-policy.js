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
 * The second value, `HARBOUR_SIGN_IN=local` (LIN-4613), is for a Harbour on its own machine (`npx @jkershaw/harbour`,
 * bin/harbour.js): every visitor the browser lets through is signed in to the one lasting owner account, with no
 * email or provider step (`lib/local-sign-in.js` owns the middleware, the host guard and the loopback bind). The
 * boot refuses it in production (it would hand the owner's account to anyone who reaches the port) and with PAT mode
 * on (a second automatic sign-in). The two values are exclusive by construction: one variable holds one value, so
 * the email-only rules above never apply under local, and the local middleware never runs under email.
 *
 * A zero-import leaf, deliberately (N6, like lib/email-availability.js): `lib/components/navbar.js` and
 * `lib/components/landing-hero.js` sit in import cycles, and a module that imports nothing cannot close one.
 * So the boot check takes email availability, PAT mode and the deployment mode as arguments instead of importing
 * their predicates.
 */

/** The environment variable, and the one value that turns the policy on. */
export const SIGN_IN_POLICY_VAR = 'HARBOUR_SIGN_IN';
export const EMAIL_ONLY_VALUE = 'email';
/** LIN-4613: the value for a Harbour on its own machine, which signs its visitor in automatically. */
export const LOCAL_SIGN_IN_VALUE = 'local';
/**
 * LIN-4613: the scope of the owner identity (provider `local`) that local sign-in signs every visitor in as
 * (lib/local-sign-in.js). Not a urlKey (a urlKey has no `:`), so no local workspace's own identity
 * (`establishAccount(... 'local', urlKey ...)`, routes/workspace.js) can ever be it. The abandoned-account sweep
 * (lib/abandoned-local-accounts.js) never takes an account holding it.
 */
export const LOCAL_OWNER_SCOPE = 'owner:local';

/**
 * LIN-4613: the address a local Harbour listens on: loopback only. Here, in the leaf, so bin/harbour.js can read it
 * without loading the server stack (lib/local-sign-in.js re-exports it).
 */
export const LOCAL_LISTEN_HOST = '127.0.0.1';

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
 * LIN-4613: whether this Harbour signs its visitor in automatically, as the one owner. True only for an explicit
 * `HARBOUR_SIGN_IN=local`.
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export function localSignIn(env = process.env) {
  return read(env) === LOCAL_SIGN_IN_VALUE;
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
 * @param {{ emailAvailable: boolean, patOn: boolean, production: boolean }} facts - `isEmailSignInAvailable(env)`,
 *   `Boolean(patToken(env))` and `isProduction(env)`, passed in so this module stays a leaf. `production` is read
 *   only for the local value; a missing one counts as production, so a caller that forgets it is refused.
 * @returns {string|null}
 */
export function signInPolicyBootRefusal(env, { emailAvailable, patOn, production }) {
  const value = read(env);
  if (value === null) return null;
  if (value === LOCAL_SIGN_IN_VALUE) {
    if (production !== false) {
      return `${SIGN_IN_POLICY_VAR}=${LOCAL_SIGN_IN_VALUE} signs every visitor in as the one owner, so it is for a Harbour on its own machine and is refused when NODE_ENV=production (or production is not ruled out); refusing to start (LIN-4613)`;
    }
    if (patOn) {
      return `${SIGN_IN_POLICY_VAR}=${LOCAL_SIGN_IN_VALUE} cannot run with PAT mode (LINEAR_ACCESS_TOKEN): both sign every visitor in automatically, as different people. Unset one of them (LIN-4613)`;
    }
    return null;
  }
  if (value !== EMAIL_ONLY_VALUE) {
    return `${SIGN_IN_POLICY_VAR} has an unrecognised value (expected "${EMAIL_ONLY_VALUE}" or "${LOCAL_SIGN_IN_VALUE}", or unset for every sign-in door); refusing to start rather than guess which doors are open (LIN-4702)`;
  }
  if (!emailAvailable) {
    return `${SIGN_IN_POLICY_VAR}=${EMAIL_ONLY_VALUE} makes email the only way in, but email sign-in is not available on this server (its settings: lib/email-availability.js, docs/architecture/configuration.md); refusing to start, since nobody could sign in (LIN-4702)`;
  }
  if (patOn) {
    return `${SIGN_IN_POLICY_VAR}=${EMAIL_ONLY_VALUE} cannot run with PAT mode (LINEAR_ACCESS_TOKEN): PAT auto-login signs every signed-out visitor in as the token's owner, not by email. Unset one of them (LIN-4702)`;
  }
  return null;
}
