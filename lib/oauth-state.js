// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one OAuth CSRF state for the Jira, Linear and GitHub sign-ins (LIN-4691, piece 1 of LIN-4681).
 *
 * Every read and write of the session's `oauthState` (the nonce), `oauthStateAt` (its begin stamp) and
 * `oauthIntent` (what the round trip is for, LIN-562) in `routes/` and `lib/` goes through this module;
 * `tests/unit/lin-4691-oauth-state-census.test.js` fails on any other.
 *
 * The rules, each of which the callers used to get differently:
 *   - A callback checks state FIRST, before it shows anything the provider sent (`?error=`). A request whose
 *     state does not pass gets the "Session Expired" page, never provider text.
 *   - The check consumes. `takeOAuthState` clears the nonce and its stamp in the same call, pass or fail, so a
 *     nonce is good for one callback only, whatever that callback does next (an exchange that fails, a provider
 *     error, an account conflict). There is no second, non-consuming check.
 *   - The nonce expires {@link OAUTH_STATE_MAX_AGE_MS} after begin. The age counts from begin and is never
 *     refreshed (a GitHub re-arm keeps the ORIGINAL stamp). A nonce with no stamp is expired: fail closed.
 *
 * One nonce is reused across two callbacks: GitHub first-time connect (no installation yet) sends the person to
 * the App install page with the same nonce and comes back through the same callback. That caller re-arms the
 * taken nonce with `rearmOAuthState`, only after `provider.beginInstall` returned, so a throw there (503) leaves
 * no live nonce. The census asserts it has exactly that one caller.
 */
import crypto from 'crypto'

/**
 * How long a begun OAuth round trip stays good: 30 minutes, the same value and the same reason as
 * `PENDING_CARRIER_MAX_AGE_MS` in `lib/session-codec.js` (a person finishing a sign-in does it in minutes; a
 * session lives 30 days, so without a limit an abandoned nonce stays live for that long).
 */
export const OAUTH_STATE_MAX_AGE_MS = 30 * 60 * 1000

/** A fresh opaque nonce. Callers that must build the authorize URL before touching the session mint it here. */
export function newOAuthNonce() {
  return crypto.randomUUID()
}

/**
 * Begin a round trip: store the nonce, its stamp and the intent, replacing any earlier ones.
 * @param {Object} session - `req.session`
 * @param {Object} intent - `{ mode, provider, ... }`, carried server-side, never in `state`
 * @param {{nonce?: string, now?: number}} [options] - `nonce` when the caller already minted it
 * @returns {string} the nonce to send as `state`
 */
export function beginOAuthState(session, intent, { nonce = newOAuthNonce(), now = Date.now() } = {}) {
  session.oauthState = nonce
  session.oauthStateAt = now
  session.oauthIntent = intent
  return nonce
}

function sameNonce(a, b) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * THE state check, and it consumes: pass or fail, the nonce and its stamp are gone when it returns. The intent is
 * cleared too unless `keepIntent` (GitHub only: its "Try again" link, `restartUrl`, reads the intent after a failed
 * callback to keep an add-source restart an add-source restart).
 *
 * Passes only when the session holds a nonce, the callback's `state` is a string equal to it (constant time), and the
 * nonce's stamp is present and no older than {@link OAUTH_STATE_MAX_AGE_MS}.
 *
 * `provider` names the callback's own provider: an intent that names a different one was not begun for this callback
 * (a stale intent another provider's round trip left behind) and is returned as `{}`, so the callback takes its
 * default `mode: 'new'` rather than another flow's add-source target. An intent with no `provider` is returned as is.
 *
 * @param {Object} session - `req.session`
 * @param {*} state - the callback's `state` query value, untrusted
 * @param {{now?: number, keepIntent?: boolean, provider?: string}} [options]
 * @returns {{ok: boolean, intent: Object|null, nonce: string|null, at: number|null}} `intent` is `{}` when the
 *   check passed with no usable intent, null when it failed
 */
export function takeOAuthState(session, state, { now = Date.now(), keepIntent = false, provider } = {}) {
  const nonce = session.oauthState
  const at = session.oauthStateAt
  const intent = session.oauthIntent
  delete session.oauthState
  delete session.oauthStateAt
  if (!keepIntent) delete session.oauthIntent

  const ok = typeof state === 'string' && state !== ''
    && typeof nonce === 'string' && nonce !== ''
    && sameNonce(state, nonce)
    && Number.isFinite(at) && now - at <= OAUTH_STATE_MAX_AGE_MS
  if (!ok) return { ok: false, intent: null, nonce: null, at: null }

  const own = intent && typeof intent === 'object' && (!intent.provider || !provider || intent.provider === provider)
  return { ok: true, intent: own ? intent : {}, nonce, at }
}

/**
 * Put a taken nonce back, with its ORIGINAL stamp, for the one flow that comes back through the same callback with
 * it: GitHub first-time connect, after `provider.beginInstall` returned. One caller only (the census checks).
 * @param {Object} session - `req.session`
 * @param {{ok: boolean, nonce: string, at: number}} taken - a passing `takeOAuthState` result
 */
export function rearmOAuthState(session, taken) {
  if (!taken?.ok) throw new Error('rearmOAuthState: only a passing take can be re-armed')
  session.oauthState = taken.nonce
  session.oauthStateAt = taken.at
}

/**
 * The intent of the round trip in flight, without checking or consuming anything. For a page's "Try again" link and
 * log flags only, never to decide whether a callback is genuine (that is `takeOAuthState`).
 * @param {Object} session - `req.session`
 * @returns {Object|null}
 */
export function currentOAuthIntent(session) {
  return session?.oauthIntent || null
}

/**
 * The one deleter: drops the nonce, its stamp and the intent. Idempotent.
 * @param {Object} session - `req.session`
 */
export function clearOAuthState(session) {
  delete session.oauthState
  delete session.oauthStateAt
  delete session.oauthIntent
}

/**
 * Read a message table keyed by a request value, own properties only: `?error=constructor` must not reach
 * `Object.prototype.constructor` (the `docs/areas/web-routes.md` Lesson, LIN-3589). Non-string codes miss.
 * @param {Object} table
 * @param {*} code - untrusted
 * @param {string} fallback
 * @returns {string}
 */
export function ownErrorText(table, code, fallback) {
  return typeof code === 'string' && Object.hasOwn(table, code) ? table[code] : fallback
}

/**
 * Test helper: a session mid-round-trip, as `beginOAuthState` would leave it, without minting.
 * @param {Object} session
 * @param {string} nonce
 * @param {{at?: number, intent?: Object}} [options]
 * @returns {Object} the session
 */
export function seedOAuthState(session, nonce, { at = Date.now(), intent } = {}) {
  session.oauthState = nonce
  session.oauthStateAt = at
  if (intent !== undefined) session.oauthIntent = intent
  return session
}
