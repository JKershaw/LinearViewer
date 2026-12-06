// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Local sign-in (LIN-4613): a Harbour on its own machine signs its one person in automatically.
 *
 * `npx @jkershaw/harbour` (bin/harbour.js) starts Harbour with `HARBOUR_SIGN_IN=local` (lib/sign-in-policy.js
 * `localSignIn`). There is no mail service and no provider to sign in with, and it is the person's own machine
 * (John, 6 Dec), so the visitor is signed in to one lasting owner account. The boot refuses the value in production
 * and with PAT mode on (`signInPolicyBootRefusal`). Everything the mode changes is in this file:
 *
 *   - `LOCAL_OWNER_SCOPE` (lib/sign-in-policy.js, a leaf the sweep can import): the owner account is the account holding the identity `local` / this scope. It is found
 *     again by identity (`establishAccount` is find-or-create), so an expired cookie or a second browser gets the
 *     same account and its workspaces back. The abandoned-account sweep never takes it
 *     (lib/abandoned-local-accounts.js reads this constant).
 *   - `listenHost`: the server binds `127.0.0.1` only, so no other machine can reach the port.
 *   - `createLocalRequestGuard`: above every other layer, it refuses a request addressed to any host name but
 *     `localhost`, `127.0.0.1` or `[::1]` (421: a web page cannot reach the owner by DNS rebinding), and a
 *     state-changing request the browser marks as coming from another site, including another port on localhost
 *     (403: once the owner has a cookie, `SameSite=Lax` still sends it on a same-site POST).
 *   - `createEnsureLocalSession`: just above the signed-out gate, beside PAT auto-login (lib/pat-session.js), it
 *     signs a signed-out visitor in, but only on a `GET` or `HEAD` the browser does not mark as coming from another
 *     site (`mayStartLocalSession`). A cookieless POST is never the way in, so an auto-submitting form on another
 *     website stays signed out and meets the gate (finding-3232e195).
 *
 * Left as it is, said plainly: another user logged in to the same machine can reach `localhost` too, and is signed
 * in as the owner. One person per machine (README).
 */
import { localSignIn, LOCAL_OWNER_SCOPE, LOCAL_LISTEN_HOST } from './sign-in-policy.js'
import { isSignedIn } from './public-routes.js'
import { skipsAutomaticSignIn } from './guest-task-path.js'
import { establishAccount } from './account-session.js'
import { saveSession } from './workspace.js'
import { applyUserPreferencesToSession, setThemeCookie } from './user-preferences.js'

/** The address a local Harbour listens on: loopback only (defined in lib/sign-in-policy.js, which bin/harbour.js reads). */
export { LOCAL_LISTEN_HOST }

/** The name of the workspace a new owner account starts with. */
export const LOCAL_FIRST_WORKSPACE_NAME = 'Local Workspace'

/** The host names a local Harbour answers to (compared without the port). */
export const LOOPBACK_HOSTNAMES = Object.freeze(['localhost', '127.0.0.1', '[::1]'])

/** The `Sec-Fetch-Site` values that may start a local session; absent counts too (an older browser, Node's fetch). */
const MAY_START_FROM = new Set(['none', 'same-origin'])

/**
 * The host to pass to `app.listen`: `127.0.0.1` under local sign-in, else undefined (every interface, as before).
 * The one place the listen address reads the policy.
 * @param {Object} [env=process.env]
 * @returns {string|undefined}
 */
export function listenHost(env = process.env) {
  return localSignIn(env) ? LOCAL_LISTEN_HOST : undefined
}

/**
 * The host name in a `Host` header, lower-cased, without its port. `[::1]:3000` -> `[::1]`, `localhost:3000` ->
 * `localhost`. Empty for a missing or empty header.
 * @param {string|undefined} host
 * @returns {string}
 */
export function hostnameOf(host) {
  if (typeof host !== 'string' || host === '') return ''
  const value = host.trim().toLowerCase()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? value : value.slice(0, end + 1)
  }
  const colon = value.indexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

/** @param {string|undefined} host @returns {boolean} */
export function isLoopbackHost(host) {
  return LOOPBACK_HOSTNAMES.includes(hostnameOf(host))
}

function safeMethod(method) {
  return method === 'GET' || method === 'HEAD'
}

/**
 * Whether an automatic sign-in (local here, PAT in lib/pat-session.js) may start a session on this request: a `GET` or
 * `HEAD` whose `Sec-Fetch-Site` is absent, `none` (a typed URL, a bookmark, the bin's browser open) or `same-origin`.
 * An allow-list: `cross-site`, `same-site` (another port on localhost) and any value it does not know never start one.
 * The one place the rule is spelled; both automatic sign-ins call it (finding-788b3334).
 * @param {import('express').Request} req
 * @returns {boolean}
 */
export function mayStartAutomaticSession(req) {
  if (!safeMethod(req.method)) return false
  const site = req.headers?.['sec-fetch-site']
  return site === undefined || MAY_START_FROM.has(site)
}

/** Whether this request may start a local session: `mayStartAutomaticSession`, named for the local mode's own call. */
export function mayStartLocalSession(req) {
  return mayStartAutomaticSession(req)
}

/**
 * Not `isCrossSiteRequest` (lib/post-only-routes.js), on purpose: that test guards the session-changing routes on a
 * hosted server and refuses a request with neither header. Here a request with neither header is a script on the
 * owner's own machine (a project's tests, the runner), which local mode exists to serve; only what a browser marks as
 * coming from another site is refused. `mayStartLocalSession` differs from it too: it lets `none` through.
 *
 * Whether a state-changing request comes from another site, by what the browser says: `Sec-Fetch-Site` is
 * `cross-site` or `same-site`, or (an older browser, no `Sec-Fetch-Site`) an `Origin` that is not this server's own
 * `http://<Host>`. A request with neither header (a script, Node's fetch, the runner) is not from another site.
 * @param {import('express').Request} req
 * @returns {boolean}
 */
export function fromAnotherSite(req) {
  const site = req.headers?.['sec-fetch-site']
  if (site !== undefined) return site !== 'same-origin' && site !== 'none'
  const origin = req.headers?.origin
  if (origin === undefined) return false
  return origin !== `http://${req.headers.host}`
}

/**
 * The layer above everything else under local sign-in (see the file header). Off, it only calls `next()`, so it is
 * mounted the same way in every mode and the signed-out route census sees it.
 * @param {{enabled: boolean}} options - `localSignIn(process.env)`, read once at boot
 * @returns {import('express').RequestHandler}
 */
export function createLocalRequestGuard({ enabled }) {
  return function localRequestGuard(req, res, next) {
    if (!enabled) return next()
    if (!isLoopbackHost(req.headers.host)) {
      return res.status(421).type('text/plain').send('This Harbour runs on its own machine and answers only at http://localhost.')
    }
    if (!safeMethod(req.method) && fromAnotherSite(req)) {
      return res.status(403).type('text/plain').send('Refused: this request came from another site.')
    }
    return next()
  }
}

/**
 * The automatic sign-in under local sign-in (see the file header). Mirrors `createEnsurePATSession`: it leaves alone
 * any session `isSignedIn` calls signed in and any `isAuthExemptPath` path, and on any failure logs and carries on as
 * a signed-out visitor, with the session put back as it was (so nothing is saved and no cookie is set).
 *
 * Otherwise, on a request `mayStartLocalSession` allows, it signs the session in to the owner account: the account is
 * found or made by its identity, its saved preferences (the OpenRouter key among them) are applied, its workspaces
 * come back through the restore (as at the email confirm, routes/email-auth.js), and with none yet the first local
 * workspace is made through the local-workspace create route's own code (`addLocalWorkspace`, routes/workspace.js).
 *
 * @param {Object} deps
 * @param {boolean} deps.enabled - `localSignIn(process.env)`, read once at boot
 * @param {Object} deps.accountStore
 * @param {Object} deps.accountWorkspaceStore
 * @param {{reconcile: (session: Object) => Promise<Object>}} [deps.workspaceRestore] - lib/account-workspace-restore.js
 * @param {{getUserPreferences: (accountId: string) => Promise<Object>}} [deps.userPreferencesStore]
 * @param {function(Object): Promise<Object>} deps.resolveWorkspaceUrlKey - the one urlKey resolver (lib/workspace-urlkey.js)
 * @param {function(Object, Object, Object): Promise<{ok: boolean}>} deps.addLocalWorkspace - routes/workspace.js
 * @param {Object} [deps.workspaceStore]
 * @param {Object} [deps.localStore]
 * @param {{error: Function, log: Function}} [deps.logger]
 * @returns {(req, res, next) => Promise<void>}
 */
export function createEnsureLocalSession({ enabled, accountStore, accountWorkspaceStore, workspaceRestore, userPreferencesStore, resolveWorkspaceUrlKey, addLocalWorkspace, workspaceStore, localStore, logger = console }) {
  async function firstWorkspace(session) {
    if (typeof resolveWorkspaceUrlKey !== 'function' || typeof addLocalWorkspace !== 'function') {
      throw new Error('no urlKey resolver or workspace maker injected')
    }
    const name = LOCAL_FIRST_WORKSPACE_NAME
    const resolved = await resolveWorkspaceUrlKey({ arm: 'local', provider: 'local', ids: { name }, session })
    if (resolved?.refused || typeof resolved?.urlKey !== 'string' || !resolved.urlKey) {
      throw new Error(`first workspace refused (${resolved?.refused?.reason || 'no key'})`)
    }
    const added = await addLocalWorkspace(session, { name, resolved }, { accountStore, accountWorkspaceStore, workspaceStore, localStore })
    if (!added?.ok) throw new Error('first workspace could not be bound to the owner account')
  }

  return async function ensureLocalSession(req, res, next) {
    if (!enabled) return next()
    if (isSignedIn(req.session)) return next()
    if (skipsAutomaticSignIn(req.path)) return next()
    if (!mayStartLocalSession(req)) return next()

    const before = JSON.parse(JSON.stringify(req.session))
    try {
      const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'local', LOCAL_OWNER_SCOPE, {}, null)
      if (!established.ok) throw new Error(established.reason || (established.conflict ? 'account conflict' : 'not established'))
      if (userPreferencesStore) {
        applyUserPreferencesToSession(req.session, await userPreferencesStore.getUserPreferences(established.accountId))
      }
      if (workspaceRestore) await workspaceRestore.reconcile(req.session)
      if (!req.session.workspaces?.length) await firstWorkspace(req.session)
      if (!req.session.activeWorkspaceId && req.session.workspaces?.length) req.session.activeWorkspaceId = req.session.workspaces[0].id
      await saveSession(req.session)
      // As the email confirm does: the saved theme seeds the pre-paint cookie (lib/components/page.js).
      if (req.session.theme) setThemeCookie(res, req.session.theme)
      return next()
    } catch (err) {
      logger.error(`[local-sign-in] could not sign the owner in: ${err?.message || err?.name || 'Error'}`)
      for (const key of Object.keys(req.session)) {
        if (key !== 'cookie' && !(key in before)) delete req.session[key]
      }
      for (const [key, value] of Object.entries(before)) {
        if (key !== 'cookie') req.session[key] = value
      }
      return next()
    }
  }
}
