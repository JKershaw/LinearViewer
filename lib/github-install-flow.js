/**
 * Shared GitHub App OAuth + installation flow (LIN-2397, pure move out of
 * routes/github-auth.js and routes/github-projects-auth.js). The two routers
 * are one program differing only in what the picker chooses — a repo
 * (`owner/name`) versus a Projects v2 board (`org/projectNumber`) — and 13
 * mechanical substitutions (route path prefix, picker renderer, slug regex +
 * body field, pending session key, two provider methods, the rebind map's
 * field name + key derivation, `provider_ok=`, `respondToAccountConflict`'s
 * `reauthUrl`, six pairs of per-surface copy, and console.error labels).
 * `createGitHubInstallFlowRoutes(descriptor)` carries the shared orchestration
 * (redirect -> callback -> mint -> establish -> merge); each route file keeps
 * its own docblock, slug regex, picker-renderer import, and descriptor.
 *
 * What is NOT parameterised, because doing so would let the two surfaces
 * drift again: `identityLabel: 'GitHub'`, the `'github'` identity-provider
 * argument to establishAccount, the `githubHumanId` session key, the
 * `github:<userId>` / `gh-<userId>` id/urlKey literals, `installationExpiryMs`,
 * the `mode` default (`'new'` — both routers intentionally fail OPEN to it;
 * this is load-bearing production behaviour, not a fallback to tidy away),
 * and every shared error title/body. `provider` stays injected from the
 * caller — never resolved via the registry here (that is exactly what the
 * dead `getProvider` import in the old github-auth.js invited).
 */
import crypto from 'crypto'
import { Router } from 'express'
import { renderErrorPage, renderWorkspaceLimitPage, renderSignInUnavailablePage } from './render-pages.js'
import { githubErrorDiagnostic } from './errors.js'
import { getMissingGitHubConfig, getGitHubConfigProblems, withTimeout, GITHUB_VIEWER_TIMEOUT_MS } from './providers/github/app-auth.js'
import { establishAccount } from './account-session.js'
import { recordWorkspace } from './workspace-registry.js'
import { respondToAccountConflict, reproofUrlForAccount, respondEmailFirst } from './account-conflict.js'
import { isEmailFirstRefusal } from './sign-in-policy.js'
import { applyUserPreferencesToSession } from './user-preferences.js'
import {
  upsertWorkspace,
  saveSession,
  linkProvider,
  getActiveWorkspace,
  getWorkspaceByUrlKey,
  validateWorkspaceUrlKey,
  sameKindSourceBound,
  oneSourcePerKindMessage,
  lostWorkspacesToCarry,
  carryLostWorkspaces,
  linkedCopyForMergeOffer,
} from './workspace.js'
import { writeConnection } from './connection-store.js'
import { convertToConnectionBacked, bindingShapeAt, CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE } from './connection-credential.js'
import { isFreshNewWorkspaceIntent, resolveHeldEntry } from './held-connection-entry.js'
import { persistBinding } from './persist-binding.js'
import { resolveKeyOrRespond } from './workspace-urlkey.js'
import { servePostOnly } from './post-only-routes.js'
import { beginOAuthState, newOAuthNonce, takeOAuthState, rearmOAuthState, currentOAuthIntent, clearOAuthState } from './oauth-state.js'

/**
 * Convert GitHub's installation-token expiry (`expires_at`, an ISO-8601 string,
 * ~1h out) to the ms-epoch the token-refresh middleware compares against
 * `Date.now()` (server.js `ensureValidToken`). This replaces the OAuth-App
 * `Number.MAX_SAFE_INTEGER` never-expires stamp (LIN-711): GitHub App
 * installation tokens DO expire, so the binding must carry a real expiry.
 *
 * A missing/unparseable expiry is a hard error, never a silent MAX fallback —
 * resurrecting never-expires is exactly what this surface removes. The throw is
 * caught by the link handler's try/catch and surfaced as an auth failure.
 *
 * @param {string} expiresAt - GitHub's raw `expires_at` ISO string.
 * @returns {number} expiry as ms since epoch.
 */
function installationExpiryMs(expiresAt) {
  const ms = Date.parse(expiresAt)
  if (!Number.isFinite(ms)) {
    throw new Error(`GitHub App: invalid installation token expiry: ${expiresAt}`)
  }
  return ms
}

/**
 * LIN-3334 (R1) — the plain-message one-source-per-kind refusal for the
 * credentials-mode GitHub arms (add-source and the existing-container login).
 *
 * They bypass `server.js /settings/providers/add`, so without this they would
 * otherwise rely on the `linkProvider` throw alone and surface a generic 500
 * AFTER the install/identity work. This runs before `establishAccount` and
 * before `linkProvider`/`persistBinding`, so nothing durable is written.
 *
 * `scope` is the picked repo/board slug, so a same-scope re-link stays
 * idempotent (`sameKindSourceBound` returns null). Returns true when it
 * responded.
 *
 * @param {import('express').Response} res
 * @param {Object} provider - the surface's provider instance (`ui.displayName`, `name`)
 * @param {Object} workspace - the container the binding would land on
 * @param {string} scope - the picked slug
 * @returns {boolean}
 */
function refuseSecondSource(res, provider, workspace, scope) {
  const conflict = sameKindSourceBound(workspace, provider.name, scope)
  if (!conflict) return false
  res.status(409).send(renderErrorPage(
    'One source per kind',
    oneSourcePerKindMessage(provider.ui?.displayName || provider.name, conflict.scope),
    { action: 'Back to settings', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/settings` }
  ))
  return true
}

/**
 * LIN-3404/LIN-3626: installation ids as strings, carrying the walker's own
 * `.truncated` flag (a `.map` alone would drop it). Own property, only when true.
 * @param {Array<{id: string|number}>} installations
 * @returns {string[] & {truncated?: true}}
 */
export function installationIdsOf(installations) {
  const ids = installations.map((i) => String(i.id))
  if (installations.truncated) ids.truncated = true
  return ids
}

/**
 * Create the shared GitHub App install-flow routes for one surface (GitHub
 * Issues repos, or GitHub Projects boards). `descriptor` carries the runtime
 * deps (spread through unchanged from the surface's auth-router wiring) plus the
 * 13 categories of surface identity/behaviour/copy that distinguish the two
 * consumers.
 *
 * @param {Object} descriptor
 * @param {Object} descriptor.provider - The provider instance (injected by createProviderAuthRouter). Never resolved via the registry here.
 * @param {import('./account-store.js').AccountStore} descriptor.accountStore - LIN-1329: find-or-create the durable account for the signing-in identity.
 * @param {import('./account-workspace-store.js').AccountWorkspaceStore} descriptor.accountWorkspaceStore - LIN-1329: bind the account to the workspace.
 * @param {Object} [descriptor.userPreferencesStore] - LIN-1353: rehydrates durable preferences onto the fresh-login regenerated session.
 * @param {string} descriptor.basePath - Route path prefix (e.g. `/auth/github`). Every actionUrl, reauthUrl, and the callback/link sub-routes derive from this.
 * @param {string} descriptor.providerOkKey - `?provider_ok=` value and `respondToAccountConflict`'s `provider` argument.
 * @param {string} descriptor.pendingKey - Session key the acquired token/identity are held under until the picker resolves.
 * @param {string} descriptor.displayName - The door's name as a visitor knows it (e.g. "GitHub Projects"), for the `notConfigured` page (LIN-3980).
 * @param {string} descriptor.bodyField - The picker form's body field name (e.g. `repo`/`board`).
 * @param {RegExp} descriptor.slugRegex - Validates the picked slug's shape.
 * @param {string} descriptor.rebindMapKey - Field name of the server-side slug->installationId map stashed on the rebind pending session.
 * @param {(provider: Object, userToken: string) => Promise<Array>} descriptor.listReboundable - Enumerate the user's re-bindable installations. Arity-sensitive — a closure, never a method-name string.
 * @param {(provider: Object, userToken: string) => Promise<string[]>} descriptor.listUserInstallationIds - LIN-3404: the ids of the installations the signed-in user can access (`/user/installations`), as strings (build with {@link installationIdsOf} so LIN-3626's `.truncated` flag is carried). The fresh-install branch mints only for an id in this list. Arity-sensitive — a closure, never a method-name string.
 * @param {(item: Object) => string} descriptor.rebindSlugOf - Derive a reboundable item's slug for the rebind map key.
 * @param {(provider: Object, creds: Object) => Promise<Array>} descriptor.listChoices - List the installation's choices for the picker. Arity-sensitive (`listBoards` needs `creds.login`, `listRepos` does not) — a closure, never a method-name string.
 * @param {(choices: Array, opts: Object) => string} descriptor.renderPicker - Render the picker page.
 * @param {Object} descriptor.log - The fifteen console.error/console.log label strings that differ per surface.
 * @param {Object} descriptor.copy - The per-surface copy pairs (invalid-slug title/body, not-in-map body, connection-error body, link-failure body, link-session-expired action label).
 * @param {function(Object): Promise<Object>} [descriptor.resolveWorkspaceUrlKey] - LIN-3382: the one urlKey resolver (lib/workspace-urlkey.js). Required for the new-workspace arms; absent fails them closed.
 * @param {boolean} [descriptor.supportsFreshContainer] - LIN-2802: whether a
 *   signed-in `mode=new` request on this descriptor may mint a brand-new
 *   container per invocation instead of reusing the per-account
 *   `github:<userId>` one. `true` only for `routes/github-auth.js` (the
 *   descriptor with a switcher entry point); `routes/github-projects-auth.js`
 *   omits it (falsy), so its signed-in `mode=new` behavior is unchanged.
 * @param {boolean} [descriptor.passLoginOnRebind] - LIN-2820: whether the
 *   re-bind path's `renderPicker` call includes `login`. `renderPicker` is one
 *   shared call site consumed by BOTH `renderGitHubRepoSelectPage` (which
 *   newly wants `login` for its subtitle) and `renderGitHubProjectSelectPage`
 *   (which already reads `login` too, but must stay byte-identical) — unlike
 *   `installationId`/`truncated`, which the Projects renderer ignores as
 *   unknown keys, `login` is NOT unknown to it, so passing it unconditionally
 *   would change the Projects picker's re-bind subtitle for the first time.
 *   `true` only for `routes/github-auth.js`; `routes/github-projects-auth.js`
 *   omits it (falsy), preserving its pre-LIN-2820 re-bind output exactly.
 * @returns {Router} Express router
 */
export function createGitHubInstallFlowRoutes({
  provider, accountStore, accountWorkspaceStore, userPreferencesStore, connectionStore,
  // LIN-3125 Phase 3 (C1): both injected from server.js, never imported here, so
  // the D6 reader-module law is untouched. `listAuthorizedAccountConnections` is
  // the reader-module helper (`lib/connection-credential.js`); `connectionBackedWritesEnabled`
  // is the D11 predicate, called PER REQUEST (F2). Absent (a bare test mount)
  // means held entry stays inert (D11 predicate defaults on, reader missing =>
  // `resolveHeldEntry` returns null).
  listAuthorizedAccountConnections, connectionBackedWritesEnabled,
  // LIN-3700: the durable workspace store, for the best-effort urlKey registry
  // (lib/workspace-registry.js). No default: absent => the registry write is a
  // logged skip, never a changed bind.
  workspaceStore,
  // LIN-3382: the ONE urlKey resolver, injected from server.js through
  // routes/github-auth.js / routes/github-projects-auth.js. Deliberately no
  // default: a default built from the stores this factory already receives could
  // not refuse, and absent-and-permissive is the failure mode LIN-3382 removes.
  // Absent => the new-workspace arms fail closed (503 retry page, nothing written).
  resolveWorkspaceUrlKey,
  basePath, providerOkKey, pendingKey, displayName,
  bodyField, slugRegex, rebindMapKey, listReboundable, listUserInstallationIds, rebindSlugOf, listChoices, renderPicker,
  log, copy, supportsFreshContainer, passLoginOnRebind,
} = {}) {
  const router = Router()
  const callbackPath = `${basePath}/callback`
  const linkPath = `${basePath}/link`

  /**
   * Normalise an untrusted `setup_action` for logging (LIN-2882 N1). Express's
   * default query parser can make this an array or object, so a raw value must
   * never be logged; map to the closed set `install|update|request|'other'|null`.
   */
  function normalizeSetupAction(value) {
    if (value === 'install' || value === 'update' || value === 'request') return value
    return value == null || value === '' ? null : 'other'
  }

  /**
   * Derive the post-restart target from the SESSION only — never the callback
   * query — so a stateless GitHub-started return cannot be steered by hostile
   * `mode=`/`workspace=` params (LIN-2882). `oauthIntent` is re-minted on every
   * begin visit at `:289`; `pendingKey` is only a fallback.
   *
   * `pendingKey` is NOT guaranteed to come from the same flow: the begin handler
   * never clears it (only `:649`, `:698` and `session.regenerate()` do), so an
   * abandoned add-source picker's `pendingKey` can survive into a later unrelated
   * attempt and route it into that workspace's add-source. That is known and
   * accepted — the user still chooses in their own picker, in their own session.
   * Reading `oauthIntent` first is what stops a stale `pendingKey` from hijacking
   * a plain `mode=new` retry (finding 1). The key is re-validated here (defense
   * in depth) even though it was validated when stored at `:275`.
   *
   * L2 (D2): the held fallback is matched to THIS receiving surface — a
   * `github` held entry can no longer steer a `github-projects` stateless return
   * (or error-page "Try again") into `/auth/github?mode=add-source…`.
   *
   * L3 (D3): when a live OAuth intent AND a usable held entry coexist, the more
   * recently STAMPED one wins (`at`, set on the intent at begin `:289` and on
   * the held entry in the hook). An unstamped intent (a hand-built/legacy
   * `pendingKey`) is treated as newest, preserving the pre-existing
   * OAuth-first precedence when no held stamp exists to compare.
   */
  function restartUrl(req) {
    const intent = currentOAuthIntent(req.session) || req.session[pendingKey]
    const held = req.session.heldEntry
    const heldUsable = !!(held?.beginUrl && held.provider === provider.name)

    if (intent && heldUsable) {
      const intentAt = Number.isFinite(intent.at) ? intent.at : Infinity
      const heldAt = Number.isFinite(held.at) ? held.at : -Infinity
      if (heldAt > intentAt) return held.beginUrl
    }

    if (intent?.mode === 'add-source') {
      const key = intent.workspaceUrlKey
      return (key && validateWorkspaceUrlKey(key))
        ? `${basePath}?mode=add-source&workspace=${encodeURIComponent(key)}`
        : `${basePath}?mode=add-source`
    }
    // F9 (LIN-3125 Phase 3): a held entry is a live add-source intent that
    // carries NO `oauthIntent`/`pendingKey` — the first held add consumed both
    // (`clearOAuthState` at the picker render, and the link arm's own
    // delete). A GitHub-side `setup_action=update` return from the held picker
    // restarts here with neither, so without this fallback it would drop to
    // bare `basePath` → `mode=new` and silently lose the add-source target.
    // A stale `pendingKey` cannot shadow the held entry because the held hook
    // clears it when it stores `heldEntry` (GET handler).
    if (!intent && heldUsable) return held.beginUrl
    return basePath
  }

  /**
   * LIN-4704: a refused `establishAccount` on an arm that binds onto a container ALREADY LIVE in the session (the
   * add-source arm and the returning account-container arm). Before, both answered a hand-copied dead-end 409;
   * now they take the shared responder the new-container arm and every Linear arm take, so a mergeable conflict
   * offers the join. The responder still answers the email-only refusal first (LIN-4702) and keeps the dead-end
   * page plus the stale-id clear for a non-mergeable conflict (LIN-2300).
   *
   * The offer carries a detached copy of `live` with the arriving binding linked as the non-conflict path links it
   * (`linkedCopyForMergeOffer`); `live` itself is not touched, so the installation token reaches the session only
   * on confirm. GitHub-family carry no refresh token, so none is threaded (confirm writes no owner credential for
   * them, LIN-2304). The email-only refusal drops the pick's installation token, as it did before; a conflict
   * leaves the pick as these arms always left it.
   *
   * @param {{req: Object, res: Object, established: Object, live: Object, slug: string, credentials: Object, mode: 'add-source'|'new'}} args
   */
  async function respondToConflictOnLive({ req, res, established, live, slug, credentials, mode }) {
    // LIN-4702, unchanged: the door's own name in the copy, and the pick's installation token goes with it.
    if (isEmailFirstRefusal(established)) {
      delete req.session[pendingKey]
      return respondEmailFirst(res, displayName)
    }
    return respondToAccountConflict({
      req, res, established, mode, returnUrlKey: live.urlKey,
      workspace: linkedCopyForMergeOffer(live, provider.name, slug, credentials),
      // The arriving identity is a GitHub account on both doors (GitHub Projects included), as the new-container arm says.
      identityLabel: 'GitHub', provider: providerOkKey,
      reauthUrl: await reproofUrlForAccount(accountStore, req.session.accountId, restartUrl(req)),
    })
  }

  /**
   * The server-built, UNMARKED begin URL for a held target (LIN-3125 §D-F1).
   * Used as `heldEntry.beginUrl` so every held fall-through — "connect a
   * different account", a D11 flip, and the F9 restart — returns to today's
   * bare flow rather than re-entering the marker (which would loop). Mirrors
   * `restartUrl`'s add-source shape exactly, but for an explicit target rather
   * than the session.
   */
  function heldBeginUrl({ mode, workspaceUrlKey } = {}) {
    if (mode === 'add-source') {
      return workspaceUrlKey && validateWorkspaceUrlKey(workspaceUrlKey)
        ? `${basePath}?mode=add-source&workspace=${encodeURIComponent(workspaceUrlKey)}`
        : `${basePath}?mode=add-source`
    }
    return basePath
  }

  // The complete config gate (LIN-761): validate the FULL env set the flow
  // consumes (getMissingGitHubConfig), not just the GITHUB_APP_* subset. A partial
  // config — App vars present but GITHUB_CLIENT_ID unset — used to sail past the old
  // App-only guard and then throw deep in beginAuth, hanging the request; the
  // complete gate returns a clean 503 up front instead (root cause B).
  //
  // The message keeps getMissingGitHubConfig()'s narrower "what's unset" wording
  // for that common case; a shape-invalid-but-present GITHUB_APP_PRIVATE_KEY
  // (LIN-2081 review finding 4 — getGitHubConfigProblems() reports it, but never
  // as an unset var, since it IS set) gets its own clause instead of a confusing
  // empty "Missing environment variables: ." message.
  // LIN-3980: the page names no environment variable. The unset names, or the
  // invalid-PEM fact, go to the server log through renderSignInUnavailablePage.
  function notConfigured(res) {
    const missing = getMissingGitHubConfig()
    const logged = missing.length > 0 ? missing : ['GITHUB_APP_PRIVATE_KEY (set, but not a valid PEM key)']
    return res.status(503).send(renderSignInUnavailablePage(displayName, logged))
  }

  /**
   * Step 1: Initiate the GitHub OAuth flow. `mode` distinguishes the two entry
   * points — `add-source` (settings, link onto the active workspace) vs `new`
   * (login page, find-or-create the GitHub account container). It lives in the
   * session, never in `state`.
   *
   * POST only (LIN-4682): it overwrites `oauthState`, `oauthIntent` and the held-entry stash, so a cross-site link
   * could break a sign-in in progress. servePostOnly runs this only for a same-origin request: a cross-site POST
   * carries no Lax cookie, so it would mint a new session and replace the person's cookie (finding-1284b529). The GET writes nothing (the held-entry resolver included) and draws a Continue form that posts here
   * with the same query (`mode`, `workspace`, `heldConnection`). A redirect out of a GET to this path (the stateless
   * restart in the callback below) lands on that form: one more click on a rare path.
   */
  servePostOnly(router, basePath, async (req, res) => {
    if (getGitHubConfigProblems().length > 0) return notConfigured(res)

    // LIN-3125 Phase 3 (D-F1) — the held-connection entry hook. An EXPLICIT
    // `heldConnection=1` marker (only the four approved emitters append it) with
    // D11 writes on and at least one AUTHORIZED held Connection of this provider
    // stashes the server-side intent and redirects into the held picker. Every
    // other request — no marker, D11 off, no usable connection, a declining
    // provider, a signed-out session — resolves to `null` and falls through
    // BYTE-IDENTICALLY to today's beginAuth redirect, so unmarked
    // reauth/restart/update-return/reproof/account-home entries can never be
    // captured (F1) and a marked request with D11 off does zero held reads (F2).
    try {
      const held = await resolveHeldEntry({
        req,
        provider,
        listAuthorizedAccountConnections,
        writesEnabled: typeof connectionBackedWritesEnabled === 'function' ? connectionBackedWritesEnabled() : true,
        getWorkspaceByUrlKey,
        resolveCanonicalAccountId: (id) => accountStore.resolveCanonicalAccountId(id),
        supportsFreshContainer,
        beginUrlFor: heldBeginUrl,
      })
      if (held) {
        req.session.heldEntry = {
          provider: held.provider,
          mode: held.mode,
          workspaceUrlKey: held.workspaceUrlKey,
          beginUrl: held.beginUrl,
          // L3 (D3): recency stamp for `restartUrl`'s newer-intent-wins choice.
          at: Date.now(),
        }
        // F9 precedence: the held entry is now the live add intent, so a stale
        // `pendingKey` from an abandoned prior attempt is cleared and cannot
        // shadow it in `restartUrl`. A newer `oauthIntent` (a Harbour-started
        // OAuth round trip) can still win there by recency (L3); the held path
        // never sets one.
        delete req.session[pendingKey]
        return req.session.save(() => res.redirect(`/connect/${encodeURIComponent(held.provider)}/held`))
      }
    } catch (err) {
      // A held-resolution failure must never break the entry: fall through to
      // today's flow exactly as if no marker were present.
      console.error(log.heldEntry, err)
    }

    // L1 (D1): anything reaching here is a BARE/unmarked begin (no marker, D11
    // off, no usable connection, or a resolver failure). A held entry is now
    // abandoned, so clear it before minting the new OAuth intent. Without this,
    // an abandoned held picker's `heldEntry` outlives both `oauthIntent` and
    // `pendingKey` and hijacks a later stateless return (or "Try again") into
    // the old add-source target.
    delete req.session.heldEntry

    const mode = req.query.mode === 'add-source' ? 'add-source' : 'new'
    const state = newOAuthNonce()

    // Compute the authorize URL BEFORE persisting the session (LIN-761 root cause
    // A). The old code called beginAuth INSIDE the req.session.save() callback — an
    // async callback outside Express's middleware chain, so a throw there reached no
    // error handler and no response was ever written, hanging until the platform
    // H12 killed the request at 30s. Computing it up front (defended by try/catch)
    // means any throw surfaces as a clean 503 here and can never escape the callback.
    let authorizeUrl
    try {
      authorizeUrl = provider.beginAuth({ state })
    } catch (err) {
      console.error(log.beginAuth, err)
      return notConfigured(res)
    }

    // Intent lives server-side in the session, never in `state` (LIN-562). For
    // add-source, also carry the VIEWED workspace's urlKey so the link step binds
    // onto the workspace the user initiated from rather than the active one
    // (LIN-541). Only attach a validated urlKey; absence falls back to active.
    // L3 (D3): `at` is the recency stamp `restartUrl` compares against a held
    // entry's own `at` (the more recent intent wins).
    const intent = { mode, provider: provider.name, at: Date.now() }
    if (mode === 'add-source' && validateWorkspaceUrlKey(req.query.workspace)) {
      intent.workspaceUrlKey = req.query.workspace
    }
    // LIN-2802: captured at flow START, never inferred later at the callback —
    // same reasoning as the `workspaceUrlKey` carry above. A signed-in
    // "+ GitHub Issues" click from the switcher (mode=new, req.session.accountId
    // present) must mint a fresh container even though the account may already
    // hold a `github:<userId>` workspace; a signed-out re-login (no accountId
    // yet) must keep reusing it, byte-identical to today. Gated on
    // `supportsFreshContainer` so `github-projects` (no switcher entry point)
    // never sets this, regardless of session state.
    // LIN-1892 S2-1 (verdict 0def5b66 H1, option c): only a session that
    // already HOLDS a workspace is a switcher click. An email-only account
    // (accountId, zero workspaces — a state that didn't exist before LIN-1892)
    // connecting GitHub from /account is its first GitHub sign-in, so it must
    // reuse `github:<userId>` like a signed-out login — otherwise every new
    // device would mint a duplicate container for the same GitHub workspace.
    // The predicate lives in `lib/held-connection-entry.js` and is SHARED with
    // the held-entry resolver, so the two cannot drift. Behaviour is unchanged.
    if (isFreshNewWorkspaceIntent({ mode, accountId: req.session.accountId, workspaces: req.session.workspaces, supportsFreshContainer })) {
      intent.fresh = true
    }
    beginOAuthState(req.session, intent, { nonce: state })

    req.session.save(() => {
      res.redirect(authorizeUrl)
    })
  }, {
    title: 'Continue to GitHub',
    subtitle: `Harbour will send you to GitHub to connect ${displayName}.`,
    button: 'Continue to GitHub',
    testid: `continue-${provider.name}`,
    unavailable: (req, res) => {
      if (getGitHubConfigProblems().length === 0) return false
      notConfigured(res)
      return true
    },
  })

  /**
   * Exchange an OAuth `code` for the discovery user token and resolve the human
   * GitHub identity from it. Shared by the code-only branch and the LIN-3404
   * `installation_id` + `code` arm so the two cannot drift. On failure it has
   * already sent the 400 page and returns null.
   *
   * The viewer is budgeted with a timeout — this callback path has a history of
   * hangs (LIN-761).
   */
  async function exchangeCodeForViewer(req, res, code) {
    let userToken
    try {
      const tokenBag = await provider.completeAuth(code)
      userToken = tokenBag.access_token
    } catch (authError) {
      console.error(log.rebindExchange, authError)
      res.status(400).send(renderErrorPage('Authentication Failed', 'Could not complete authentication with GitHub. Please try again.', {
        action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(authError)
      }))
      return null
    }

    let viewer
    try {
      viewer = await withTimeout(provider.fetchViewer(userToken), GITHUB_VIEWER_TIMEOUT_MS, 'GitHub viewer lookup')
    } catch (viewerError) {
      console.error(log.viewerLookup, viewerError)
      res.status(400).send(renderErrorPage('Authentication Failed', 'Could not verify your GitHub account. Please try again.', {
        action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(viewerError)
      }))
      return null
    }
    return { userToken, viewer }
  }

  /**
   * Step 2: Handle the GitHub App installation callback (LIN-709 — surface 3 of
   * the LIN-703 App migration). The inbound is `installation_id` + `setup_action`
   * and, since LIN-3404, must also carry an OAuth `code`: the user has just
   * installed/updated the App and picked what it may access, and the `code` is
   * what lets us ask GitHub, with the user's own token, whether they can access
   * that installation. The code is exchanged and the viewer resolved; the id is
   * minted (the surface-1 helper) only if it appears on the user's own
   * `/user/installations`, never on the strength of the request-supplied
   * `installation_id` alone. A return with no `code` gets a plain restart page
   * (no mint, no redirect). We then look up the installation's `account` for
   * identity (an installation token cannot read `/user`).
   *
   * The LIN-541 intent carry is preserved unchanged: `mode`/`workspaceUrlKey`
   * round-trip via the session, and `state` stays an opaque CSRF nonce (never
   * repurposed to carry intent). The acquired token + identity are held in
   * session (the pending key) until the user picks a choice (POST .../link).
   */
  router.get(callbackPath, async (req, res) => {
    if (getGitHubConfigProblems().length > 0) return notConfigured(res)

    // Two inbound shapes (LIN-735): the user-to-server OAuth round-trip returns a
    // `code` (no `installation_id`) — the default entry now that beginAuth is the
    // authorize URL, covering both already-installed re-bind and first-time connect;
    // the post-install return from `installations/new` returns a fresh
    // `installation_id` + `setup_action`. The `code` branch is handled first.
    const { installation_id: installationId, setup_action: setupAction, code, state, error } = req.query

    // Stateless GitHub-started returns (LIN-2882): GitHub redirects back after an
    // install/update (or an org-admin `request`) carrying `installation_id` +
    // `setup_action` (+/- an OAuth `code`), NO Harbour-minted `state` and no
    // `error`, because the flow did not begin at Harbour. This classifier runs
    // BEFORE the state check, and only when `state` is absent (an empty `state=`
    // counts as absent) and `error` is too: a provider `?error=` is shown only
    // after the state check passes (LIN-4691). By ordering, both branches return
    // before `provider.completeAuth` and `provider.completeInstallation`: a
    // stateless return never exchanges its `code` nor mints from its
    // `installation_id`, and never touches the nonce of a round trip in flight.
    if (!state && !error) {
      const intentCarried = !!(currentOAuthIntent(req.session) || req.session[pendingKey])

      // Existing admin-approval response, verbatim (LIN-735), whatever `code`
      // also carries — so an adversarial `code` can never fall through to the
      // exchange branch below. Logs flags only (N1/N2), never raw query values.
      if (!installationId && setupAction === 'request') {
        console.log(log.statelessRestart, {
          setupAction: 'request', hasCode: !!code, hasInstallationId: false, intentCarried, restarted: false
        })
        return res.status(400).send(renderErrorPage('Installation Incomplete', 'Your GitHub App installation needs an organization admin to approve it. Once approved, sign in again.', {
          action: 'Try again', actionUrl: restartUrl(req)
        }))
      }

      // Update/install return → restart a fresh Harbour-started round trip at the
      // receiving surface's begin path, carrying add-source intent from the
      // session only. The ONLY recognised restart shapes; everything else
      // (`installation_id`-only, `code`-only, bare) falls through to the
      // state check below and still 400s — the boundary the golden fixture
      // `callback:missing-state` pins.
      if (installationId && (setupAction === 'update' || setupAction === 'install' || (!setupAction && code))) {
        console.log(log.statelessRestart, {
          setupAction: normalizeSetupAction(setupAction), hasCode: !!code, hasInstallationId: true, intentCarried, restarted: true
        })
        return res.redirect(restartUrl(req))
      }
    }

    // `state` stays the opaque CSRF nonce minted by the begin route — the SAME
    // check as the Jira and Linear callbacks (lib/oauth-state.js). It consumes
    // the nonce, pass or fail, so every exit below (an exchange or viewer
    // failure, a listing failure, a beginInstall throw, an install-branch
    // refusal) leaves no live nonce, and expires it 30 minutes after begin. The
    // intent is KEPT (`keepIntent`) so every "Try again" below still restarts
    // an add-source as an add-source; the picker renders clear it. Intent is
    // read from the session, never decoded from `state` (LIN-562). A
    // PRESENT-but-wrong `state` never enters the stateless classifier above (it
    // runs only when `!state`), so it is rejected here uniformly for every
    // `setup_action`.
    const taken = takeOAuthState(req.session, state, { keepIntent: true, provider: provider.name })
    if (!taken.ok) {
      console.log(log.guardRejected, {
        setupAction: normalizeSetupAction(setupAction), hasCode: !!code, hasInstallationId: !!installationId, hasState: !!state
      })
      return res.status(400).send(renderErrorPage('Session Expired', 'Your GitHub sign-in session expired or was invalid. Please try again.', {
        action: 'Try again', actionUrl: restartUrl(req)
      }))
    }

    if (error) {
      const message = error === 'access_denied'
        ? 'You cancelled the GitHub App installation request.'
        : `GitHub App installation failed: ${error}`
      return res.status(400).send(renderErrorPage('Installation Cancelled', message, {
        action: 'Try again', actionUrl: restartUrl(req)
      }))
    }

    const intent = taken.intent
    const mode = intent.mode === 'add-source' ? 'add-source' : 'new'

    // OAuth-`code` path (LIN-728 + LIN-735). beginAuth is now the user-to-server
    // OAuth authorize URL, so the typical inbound is a `code` with no fresh
    // `installation_id` — for an already-installed App AND for a first-time connect.
    // Exchange it for a discovery user token, enumerate the user's installations, and
    // render the SAME picker. The user token is DISCOVERY-ONLY — it is never stored;
    // the link step mints an installation token for the chosen selection (the
    // LIN-711 binding shape).
    if (!installationId && code) {
      const exchanged = await exchangeCodeForViewer(req, res, code)
      if (!exchanged) return
      const { userToken, viewer } = exchanged
      // Resolve the human GitHub identity NOW, while the discovery user token is in
      // hand: stash it on the session (LIN-1329 Q1/Q2: identity scope is the human's
      // GitHub user id, never the installation account) to survive a fresh-install hop.
      req.session.githubHumanId = String(viewer.id)

      let reboundable
      try {
        reboundable = await listReboundable(provider, userToken)
      } catch (fetchError) {
        console.error(log.enumerateReboundable, fetchError)
        return res.status(500).send(renderErrorPage('Connection Error', copy.fetchFailBody, {
          action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(fetchError)
        }))
      }

      // No installations yet — the user authorized but has never installed the App
      // (a first-time connect, NOT a re-bind). Send them to the installation picker
      // to install + choose; they return with a fresh `installation_id` and flow
      // through the install branch below. Reuse the existing CSRF nonce so that
      // post-install callback still passes the state check (LIN-735): the check
      // above consumed it, so it is re-armed, with its ORIGINAL begin stamp (the
      // 30 minutes count from begin, not from here), and only once beginInstall
      // has returned, so a throw (503) leaves no live nonce (LIN-4691).
      //
      // Throw-safe (LIN-2081 review finding 3), same beginAuth precedent as above:
      // beginInstall() calls getAppConfig() for `slug`, which — since this ticket —
      // validates GITHUB_APP_PRIVATE_KEY's shape unconditionally even though this
      // call never signs with it. This handler is async and outside Express's
      // middleware chain (LIN-761 root cause A), so an unguarded throw here would
      // hang the request with no response rather than surface a clean 503.
      if (!reboundable.length) {
        let installUrl
        try {
          installUrl = provider.beginInstall({ state: taken.nonce })
        } catch (err) {
          console.error(log.beginInstall, err)
          return notConfigured(res)
        }
        rearmOAuthState(req.session, taken)
        return res.redirect(installUrl)
      }

      // Stash a slug->installationId map (NOT the user token, NOT a per-choice
      // credential): the link step resolves the chosen slug's installation
      // server-side from this map and mints the installation token then, so a
      // client can never assert which installation a choice belongs to. The LIN-541
      // `mode`/`workspaceUrlKey` carry rides along exactly as the install branch.
      const rebindMap = {}
      for (const item of reboundable) rebindMap[rebindSlugOf(item)] = String(item.installationId)
      const pending = { rebind: true, mode, [rebindMapKey]: rebindMap }
      if (intent.workspaceUrlKey) pending.workspaceUrlKey = intent.workspaceUrlKey
      if (intent.fresh === true) pending.fresh = true
      req.session[pendingKey] = pending
      // The state check consumed the nonce but kept the intent (`keepIntent`, so
      // every "Try again" above restarts an add-source as one). The picker render
      // is the last read of it — `pending` now carries mode and target — so it
      // goes here (LIN-2499, LIN-4691). Same at the install-branch picker below.
      clearOAuthState(req.session)
      return req.session.save(() => {
        // LIN-2820: `login` was previously dropped on this path (only the
        // install branch below passed it), silently omitting the subtitle's
        // identity line on a re-bind — but only add it back for descriptors
        // that opt in (`passLoginOnRebind`), since the Projects renderer reads
        // `login` too and must stay byte-identical (see the descriptor JSDoc
        // above). `truncated` rides straight off the provider's own array
        // property, and is safe unconditionally — both renderers honour it
        // (the Projects one since LIN-3626).
        const rebindOpts = { mode, truncated: reboundable.truncated }
        if (passLoginOnRebind) rebindOpts.login = viewer.login
        res.send(renderPicker(reboundable, rebindOpts))
      })
    }

    // No installation id means the install did not complete on GitHub's side —
    // most commonly `setup_action=request` (an org member asked an admin to
    // approve the App, which is therefore not yet installed). There is nothing to
    // mint a token from, so steer the user rather than 500 on a missing id.
    if (!installationId) {
      const message = setupAction === 'request'
        ? 'Your GitHub App installation needs an organization admin to approve it. Once approved, sign in again.'
        : 'The GitHub App installation did not complete. Please try again.'
      return res.status(400).send(renderErrorPage('Installation Incomplete', message, {
        action: 'Try again', actionUrl: restartUrl(req)
      }))
    }

    // LIN-3404: `installation_id` in the query is NOT proof the signed-in user can
    // access that installation (GitHub's own guidance). Mint only after proving
    // membership in the user's own `/user/installations`. Every refusal below is a
    // plain 400 page (never a redirect, so a user who cannot see the installation
    // cannot loop) and logs flags only, never raw query values.
    if (!code || Array.isArray(code) || typeof code !== 'string') {
      // No user token exists on this request, so there is nothing to check
      // membership with. The restart runs the OAuth round trip, whose code branch
      // lists the user's installations (including a new one) and renders the picker.
      console.log(log.guardRejected, {
        setupAction: normalizeSetupAction(setupAction), hasCode: !!code, hasInstallationId: true, hasState: true, reason: 'install-no-code'
      })
      return res.status(400).send(renderErrorPage('Authentication Required', 'Please sign in with GitHub to finish connecting your installation.', {
        action: 'Sign in with GitHub', actionUrl: restartUrl(req)
      }))
    }

    {
      const exchanged = await exchangeCodeForViewer(req, res, code)
      if (!exchanged) return
      const { userToken, viewer } = exchanged
      const viewerId = String(viewer.id)

      // `githubHumanId` is only a mismatch check here, never proof of access.
      if (req.session.githubHumanId && String(req.session.githubHumanId) !== viewerId) {
        console.log(log.guardRejected, {
          setupAction: normalizeSetupAction(setupAction), hasCode: true, hasInstallationId: true, hasState: true, reason: 'human-id-mismatch'
        })
        return res.status(400).send(renderErrorPage('Authentication Failed', 'This GitHub account does not match the one you signed in with. Please start again.', {
          action: 'Try again', actionUrl: restartUrl(req)
        }))
      }

      // Fail closed: a lookup error, or an id not found in the (bounded, LIN-3626)
      // /user/installations read, is a refusal. When the read was cut at its
      // bound, the miss is logged/worded distinctly from a genuine "not yours".
      let accessibleIds
      try {
        accessibleIds = await listUserInstallationIds(provider, userToken)
      } catch (accessError) {
        console.error(log.installAccessCheck, accessError)
        return res.status(400).send(renderErrorPage('Authentication Failed', 'Could not verify your access to that GitHub installation. Please try again.', {
          action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(accessError)
        }))
      }
      if (typeof installationId === 'string' && !accessibleIds.map(String).includes(installationId) && accessibleIds.truncated) {
        console.log(log.guardRejected, {
          setupAction: normalizeSetupAction(setupAction), hasCode: true, hasInstallationId: true, hasState: true, reason: 'installation-not-found-within-bound'
        })
        return res.status(400).send(renderErrorPage('Authentication Failed', 'Your GitHub account has more installations than we can check, so we could not confirm access to that one. Remove access you no longer need on GitHub and try again.', {
          action: 'Try again', actionUrl: restartUrl(req)
        }))
      }
      if (typeof installationId !== 'string' || !accessibleIds.map(String).includes(installationId)) {
        console.log(log.guardRejected, {
          setupAction: normalizeSetupAction(setupAction), hasCode: true, hasInstallationId: true, hasState: true, reason: 'installation-not-accessible'
        })
        return res.status(400).send(renderErrorPage('Authentication Failed', 'Your GitHub account cannot access that installation. Please try again.', {
          action: 'Try again', actionUrl: restartUrl(req)
        }))
      }
      req.session.githubHumanId = viewerId
    }

    try {
      // Acquire the installation credential + identity. provider.completeInstallation
      // mints an installation access token from installation_id (the surface-1
      // helper) and resolves the installation's `account` for identity — replacing
      // the old completeAuth(code) user-token exchange and the `/user` viewer (an
      // installation token cannot read `/user`). Driving it through the provider
      // keeps the route's acquisition seam consistent with beginAuth/listChoices.
      let creds
      try {
        creds = await provider.completeInstallation(installationId)
      } catch (mintError) {
        console.error(log.installMint, mintError)
        return res.status(400).send(renderErrorPage('Authentication Failed', 'Could not complete authentication with GitHub. Please try again.', {
          action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(mintError)
        }))
      }

      // Choices come from the installation now (LIN-710): the picker is
      // constrained to exactly what was selected at install time.
      let choices
      try {
        choices = await listChoices(provider, creds)
      } catch (fetchError) {
        console.error(log.listChoicesFail, fetchError)
        return res.status(500).send(renderErrorPage('Connection Error', copy.fetchFailBody, {
          action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(fetchError)
        }))
      }

      // Hold the installation token + identity until the user picks a choice. The
      // picker selection completes the binding (POST .../link). `installationId`
      // is the re-mint key the link step now persists on the binding (LIN-711), and
      // `tokenExpiresAt` (GitHub's raw `expires_at` ISO string) rides along so the
      // link step can stamp the binding with the real ms expiry rather than the old
      // OAuth-App never-expires MAX. The add-source target workspace (if any) rides
      // along too so the link binds onto the viewed workspace, not the active one (LIN-541).
      const pending = { token: creds.token, mode, login: creds.login, userId: creds.userId, installationId: String(installationId), tokenExpiresAt: creds.tokenExpiresAt }
      if (intent.workspaceUrlKey) pending.workspaceUrlKey = intent.workspaceUrlKey
      if (intent.fresh === true) pending.fresh = true
      req.session[pendingKey] = pending
      clearOAuthState(req.session)
      req.session.save(() => {
        // LIN-2820: thread the fresh-install installationId (already in scope
        // from this branch's own `installationId` var, and mirrored onto
        // `pending`) so the picker's per-installation "add more repos" link
        // has a real settings URL instead of only the generic fallback.
        res.send(renderPicker(choices, { mode, login: creds.login, installationId: String(installationId), truncated: choices.truncated }))
      })
    } catch (err) {
      console.error(log.callbackCatch, err)
      res.status(500).send(renderErrorPage('Something Went Wrong', 'An unexpected error occurred during GitHub authentication. Please try again.', {
        action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(err)
      }))
    }
  })

  /**
   * Step 3: Write the binding. `linkProvider(workspace, provider.name, slug, creds)`
   * is the single seam both modes converge on (LIN-562) — they differ only in
   * WHICH container is linked: the active workspace (add-source) vs a find-or-
   * created GitHub account container (new login).
   */
  router.post(linkPath, async (req, res) => {
    const pending = req.session[pendingKey]
    // The human identity resolved at callback time (LIN-1329), captured now
    // (before any session.regenerate below wipes it) so every branch — add-source,
    // existing container, or a fresh regenerate — establishes the account against
    // the same value.
    const humanId = req.session.githubHumanId
    // Two pending shapes converge here: the install branch already minted an
    // installation `token`; the re-bind branch (LIN-728) carries only a
    // slug->installationId map (`rebind`) and mints the token at link time.
    if (!pending || (!pending.token && !pending.rebind) || !humanId) {
      return res.status(400).send(renderErrorPage('Session Expired', 'Your GitHub sign-in session expired. Please start again.', {
        action: copy.linkSessionExpiredAction, actionUrl: restartUrl(req)
      }))
    }

    const slug = String(req.body[bodyField] || '').trim()
    if (!slugRegex.test(slug)) {
      return res.status(400).send(renderErrorPage(copy.invalidSlugTitle, copy.invalidSlugBody, {
        action: 'Try again', actionUrl: restartUrl(req)
      }))
    }

    try {
      // Resolve the binding credential. The install branch already holds the
      // minted installation token + identity in `pending`. The re-bind branch
      // (LIN-728) holds only a slug->installationId map: resolve the chosen slug's
      // installation server-side (a client-supplied installation is never trusted)
      // and mint the installation token NOW via the same completeInstallation seam.
      // EITHER WAY the persisted credential is an installation token, so re-mint
      // (LIN-712) keeps working — the user token is never stored.
      let creds
      if (pending.rebind) {
        const installationId = pending[rebindMapKey]?.[slug]
        if (!installationId) {
          return res.status(400).send(renderErrorPage(copy.invalidSlugTitle, copy.notInMapBody, {
            action: 'Try again', actionUrl: restartUrl(req)
          }))
        }
        creds = await provider.completeInstallation(installationId)
      } else {
        creds = pending
      }

      // GitHub App binding shape (LIN-711): persist `installationId` (the re-mint
      // key) and stamp the binding with the real installation-token expiry in ms,
      // dropping the old OAuth-App `Number.MAX_SAFE_INTEGER` never-expires stamp.
      // installationExpiryMs throws on a missing/unparseable expiry (never a silent
      // MAX fallback); kept inside this try so it renders the clean error page below
      // rather than escaping the handler.
      // SHARED BOUNDARY: a real (~1h) expiry means the refresh middleware
      // (server.js `ensureValidToken`) will now consider this binding stale, but a
      // GitHub binding carries no `refreshToken`, so provider-aware re-minting from
      // `installationId` is deliberately NOT wired here — that is LIN-712 (surface 6),
      // which this surface feeds (lib/workspace-token-refresh.js).
      const tokenExpiresAt = installationExpiryMs(creds.tokenExpiresAt)
      const credentials = { installationId: creds.installationId, token: creds.token, tokenExpiresAt }

      if (pending.mode === 'add-source') {
        // Link onto the VIEWED workspace the user initiated from — its urlKey was
        // carried through the OAuth round-trip in the session intent (LIN-541) —
        // not the session's ACTIVE workspace. For a multi-workspace user viewing A
        // while B is active, adding a source from A's settings must bind onto A.
        // Falls back to the active workspace when no target was carried (single-
        // workspace and legacy callers), preserving prior behavior.
        const workspace =
          (pending.workspaceUrlKey && getWorkspaceByUrlKey(req.session, pending.workspaceUrlKey)) ||
          getActiveWorkspace(req.session)
        if (!workspace) {
          return res.status(400).send(renderErrorPage('No Active Workspace', 'Could not find a workspace to add this source to.', {
            action: 'Go to homepage', actionUrl: '/'
          }))
        }

        // LIN-3334 (R1): refuse a second same-kind source with the plain message
        // BEFORE establishAccount and any durable write. The `linkProvider` throw
        // remains the backstop, but on this reachable add-source arm relying on it
        // alone would render a generic 500.
        if (refuseSecondSource(res, provider, workspace, slug)) return

        // LIN-1329 (Phase C): establish the durable account for this identity —
        // the single seam every sign-in path converges on. `github` is ONE
        // identity provider shared with GitHub Projects (Q3): the human's GitHub
        // user id, never the installation account (`creds.userId`).
        const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'github', humanId, { login: creds.login }, workspace.id, { name: creds.login ?? null })
        if (!established.ok) {
          // LIN-4704: the shared responder, as the new-container arm below uses it (see `respondToConflictOnLive`).
          return respondToConflictOnLive({ req, res, established, live: workspace, slug, credentials, mode: 'add-source' })
        }

        // LIN-3700: record {urlKey -> id, provider} in the registry, best-effort, straight after the refusal blocks and before the bind is persisted (see lib/workspace-registry.js).
        await recordWorkspace(workspaceStore, workspace)

        const priorBinding = bindingShapeAt(workspace, provider.name, slug)
        linkProvider(workspace, provider.name, slug, credentials)
        // LIN-3334: the one-source-per-kind rule is enforced by `linkProvider`
        // above (a same-kind/different-scope link throws). This credentials-mode
        // call therefore never receives `refused` and passes no `sameKindRefusal`
        // — by the time it runs, this exact `(provider, scope)` binding exists, so
        // the scoped predicate would return null anyway.
        // LIN-3125 Phase 2: the shared persist seam owns the convert + fallback
        // pair (credentials mode). LIN-3124 PR3 (D2a phase B): a new binding
        // becomes connection-backed (one Connection per installation, this repo
        // as a referent); a re-link of a legacy binding, or a failed conversion,
        // takes the legacy write. After linkProvider (merged binding) and after
        // the establishAccount conflict return above; github AND github-projects
        // share this path.
        const conversion = await persistBinding({
          connectionStore, session: req.session, accountId: established.accountId,
          workspace, provider: provider.name, scope: slug, credentials, prior: priorBinding,
          convertToConnectionBacked, writeConnection,
        })
        // One-shot session flash (LIN-2803): names the binding just added so
        // the settings GET can offer "make active" without changing this
        // pinned redirect string — the golden fixture and ~10 literal
        // assertions elsewhere compare only `{statusCode, body, redirectedTo}`.
        req.session.providerAdded = { provider: providerOkKey, scope: slug }
        delete req.session[pendingKey]
        delete req.session.githubHumanId
        await saveSession(req.session)
        if (conversion.error) {
          return res.status(503).send(renderErrorPage(CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE, {
            action: 'Back to settings', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/settings`
          }))
        }
        return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/settings/sources?provider_ok=${providerOkKey}`)
      }

      // New-container login: find-or-create the GitHub *account* container so a
      // second binding for the same account adds a binding rather than clobbering
      // the first (bindings are keyed by (provider, scope)). Identity is the
      // GitHub user; per-choice bindings are bindings on it (LIN-544).
      //
      // EXCEPTION (LIN-2802): a signed-in "+ GitHub Issues" click from the
      // switcher carries `pending.fresh === true` and must NOT reuse — or even
      // look up — the per-account `github:<userId>` container below. That id is
      // one-per-account by construction, which is exactly what would collapse a
      // second "+ new workspace" invocation into the first workspace instead of
      // minting its own. It always builds a brand-new, random-id container,
      // keyed by the LIN-3382 resolver (`gh-<name>-<sha6(provider:scope)>`, never
      // a key another account holds), resolved BEFORE
      // `regenerate()` so the live session's workspaces are still readable. The
      // account-container branch below resolves the same way, before it writes.
      // `pending.fresh` is only ever `true` for the
      // `github` descriptor (`supportsFreshContainer`, set in the GET handler
      // above); `github-projects` never sets it and always falls into this
      // branch's `else`, whose only change is its key (the resolver's).
      let workspace
      if (pending.fresh === true) {
        const repoName = slug.split('/').pop()
        // LIN-3382: the key comes from the resolver, never from this session
        // alone. A refusal (another account holds the repo's key) or a resolver
        // failure answers here, BEFORE regenerate / upsertWorkspace /
        // establishAccount / persistBinding, so nothing durable is written.
        const resolved = await resolveKeyOrRespond({
          resolve: resolveWorkspaceUrlKey, res, renderPage: renderErrorPage, arm: 'github-fresh',
          retry: { action: 'Try again', actionUrl: restartUrl(req) },
          request: {
            arm: 'github-fresh', provider: provider.name, scope: slug,
            ids: { repoName },
            session: req.session, identity: { provider: 'github', scope: String(humanId) }
          }
        })
        if (!resolved) return
        if (resolved.landOnWorkspaceId) {
          // The same {provider, scope} is already open in this session: land on
          // that workspace (idempotent, the rule held add-source uses) instead of
          // minting a second workspace on the same repo.
          const landed = (req.session.workspaces || []).find(w => w.id === resolved.landOnWorkspaceId)
          req.session.activeWorkspaceId = landed.id
          delete req.session[pendingKey]
          delete req.session.githubHumanId
          await saveSession(req.session)
          return res.redirect(`/workspace/${encodeURIComponent(landed.urlKey)}/`)
        }
        workspace = {
          id: crypto.randomUUID(),
          name: repoName,
          urlKey: resolved.urlKey,
          addedAt: Date.now(),
          tokenExpiresAt,
        }
        linkProvider(workspace, provider.name, slug, credentials)
      } else {
        const workspaceId = `github:${creds.userId}`
        // LIN-3382: the key comes from the one resolver, before either branch
        // below writes anything. `source === 'session'` means this container is
        // already live under exactly the key the rule derives; a live container
        // under any other name is not kept (it is re-derived and re-created).
        // A first-time container never lands on a key another account holds.
        //
        // LIN-3334 (R1): a returning user picking a different repo/board on the
        // existing account container is refused here, before establishAccount,
        // with the plain message — whatever the container's key.
        const live = (req.session.workspaces || []).find(w => w.id === workspaceId)
        if (live && refuseSecondSource(res, provider, live, slug)) return
        const resolved = await resolveKeyOrRespond({
          resolve: resolveWorkspaceUrlKey, res, renderPage: renderErrorPage, arm: 'github-container',
          retry: { action: 'Try again', actionUrl: restartUrl(req) },
          request: {
            arm: 'github-container', provider: provider.name, scope: slug, workspaceId,
            ids: { userId: creds.userId },
            session: req.session, identity: { provider: 'github', scope: String(humanId) }
          }
        })
        if (!resolved) return
        const existing = resolved.source === 'session' ? live : null
        if (existing) {
          const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'github', humanId, { login: creds.login }, existing.id, { name: creds.login ?? null })
          if (!established.ok) {
            // LIN-4704: the shared responder (see `respondToConflictOnLive`).
            return respondToConflictOnLive({ req, res, established, live: existing, slug, credentials, mode: 'new' })
          }
          // LIN-3700: record {urlKey -> id, provider} in the registry, best-effort, straight after the refusal blocks and before the bind is persisted (see lib/workspace-registry.js).
          await recordWorkspace(workspaceStore, existing)

          const priorBinding = bindingShapeAt(existing, provider.name, slug)
          linkProvider(existing, provider.name, slug, credentials)
          // LIN-3334: `linkProvider` above is the credentials-mode backstop (it
          // throws on a same-kind/different-scope link), so this call never sees
          // `refused`; no `sameKindRefusal` is passed.
          // LIN-3125 Phase 2: the shared persist seam (see the add-source arm
          // above) owns the LIN-3124 PR3 convert + LIN-3127 fallback pair.
          const conversion = await persistBinding({
            connectionStore, session: req.session, accountId: established.accountId,
            workspace: existing, provider: provider.name, scope: slug, credentials, prior: priorBinding,
            convertToConnectionBacked, writeConnection,
          })
          req.session.activeWorkspaceId = existing.id
          delete req.session[pendingKey]
          delete req.session.githubHumanId
          await saveSession(req.session)
          if (conversion.error) {
            return res.status(503).send(renderErrorPage(CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE, {
              action: 'Try again', actionUrl: restartUrl(req)
            }))
          }
          return res.redirect(`/workspace/${encodeURIComponent(existing.urlKey)}/`)
        }

        workspace = {
          id: workspaceId,
          name: creds.login,
          urlKey: resolved.urlKey,
          addedAt: Date.now(),
          // Real installation-token expiry, mirroring the binding (LIN-711); the
          // active-binding scalar mirror in linkProvider overwrites this with the
          // same value, but stamp it explicitly so the workspace is never momentarily
          // marked never-expires.
          tokenExpiresAt,
        }
        linkProvider(workspace, provider.name, slug, credentials)
      }

      // Preserve existing workspaces across the fixation-preventing regenerate
      // (mirrors the Linear callback).
      const existingWorkspaces = req.session.workspaces || []
      // LIN-2267 (class fix of LIN-2233's L2.1): carry session.accountId and its
      // freshness stamp across regenerate() exactly as session.workspaces already
      // is. Without this, a NEW GitHub identity arriving while a different
      // account was live in the pre-regenerate session always took the mint
      // branch instead of the link/conflict branch below, because
      // session.accountId was gone by the time establishAccount ran —
      // mirrors the fix applied to routes/auth.js's Linear callback.
      const existingAccountId = req.session.accountId
      const existingIdentityAuthenticatedAt = req.session.identityAuthenticatedAt
      // LIN-4701: the session's lost list carries only across a regenerate that keeps the account (lib/workspace.js).
      const existingLost = lostWorkspacesToCarry(req.session)
      // Awaited (LIN-1329): establishAccount below does real async I/O, so the
      // handler must not resolve before the callback finishes — regenerate()
      // itself doesn't await its callback, so without this wrapper the response
      // (and the session mutations it depends on) could race the caller.
      await new Promise((resolve) => {
        req.session.regenerate(async (regenerateErr) => {
          try {
            if (regenerateErr) {
              console.error(log.regenerateError, regenerateErr)
              return res.status(500).send(renderErrorPage('Session Error', 'Could not create a secure session. Please try again.', {
                action: 'Try again', actionUrl: restartUrl(req)
              }))
            }
            req.session.workspaces = existingWorkspaces
            carryLostWorkspaces(req.session, existingLost)
            // LIN-2267: restore the carried accountId/freshness stamp BEFORE
            // establishAccount runs below, so a returning identity (or a
            // brand-new one arriving while this account is live) resolves
            // against the account that was actually live pre-regenerate, not
            // against nothing.
            req.session.accountId = existingAccountId
            req.session.identityAuthenticatedAt = existingIdentityAuthenticatedAt

            // LIN-1329 (Phase C): find-or-create the durable account for this
            // identity — a returning user's existing account is found by
            // identity lookup even with no live session.accountId, same as
            // the Linear OAuth callback.
            // LIN-2267 (review F2): snapshot BEFORE upsertWorkspace, so a
            // conflict return can restore it — mirrors routes/auth.js:348.
            const workspacesBeforeLogin = req.session.workspaces ? [...req.session.workspaces] : []
            try {
              upsertWorkspace(req.session, workspace)
            } catch (limitError) {
              return res.status(400).send(renderWorkspaceLimitPage())
            }

            const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'github', humanId, { login: creds.login }, workspace.id, { name: creds.login ?? null })
            if (!established.ok) {
              // LIN-2304: route this conflict through the shared merge-offer
              // seam instead of the old dead-end 409 — a MERGEABLE conflict
              // (established.conflict present) needs session.accountId to
              // survive as canonicalAccountId, so the identity-clear below is
              // conditional on `!established.conflict` (inside
              // respondToAccountConflict's non-mergeable arm), not
              // unconditional as it was before. Restoring
              // session.workspaces to its pre-login snapshot stays
              // unconditional and at the call site (LIN-2267 F2) — the
              // arriving unconfirmed workspace's live credentials must not
              // leak into a session that belongs to another account, whether
              // or not the conflict turns out to be mergeable.
              req.session.workspaces = workspacesBeforeLogin
              return await respondToAccountConflict({
                req, res, established, workspace, mode: 'new', returnUrlKey: workspace.urlKey,
                identityLabel: 'GitHub', reauthUrl: await reproofUrlForAccount(accountStore, req.session.accountId, basePath), provider: providerOkKey
              })
            }

            // LIN-3700: record {urlKey -> id, provider} in the registry, best-effort, straight after the refusal blocks and before the bind is persisted (see lib/workspace-registry.js).
            await recordWorkspace(workspaceStore, workspace)

            // LIN-3125 Phase 2: the shared persist seam owns the LIN-3124 PR3
            // convert + LIN-3127 fallback pair for BOTH new-container arms
            // (`fresh` and the else-new container), after establishAccount's
            // conflict check resolved ok above and after linkProvider. NOT at
            // the pre-establishAccount linkProvider calls, which would durably
            // persist a refused connection.
            // LIN-3334: this container is fresh/incoming, so its scoped
            // predicate cannot fire — `linkProvider` (called on it above) is the
            // backstop and this credentials-mode seam never receives `refused`.
            const conversion = await persistBinding({
              connectionStore, session: req.session, accountId: established.accountId,
              workspace, provider: provider.name, scope: slug, credentials,
              prior: bindingShapeAt(workspacesBeforeLogin.find(w => w.id === workspace.id), provider.name, slug),
              convertToConnectionBacked, writeConnection,
            })

            // LIN-1353 S9: regenerate() wiped the session, so rehydrate durable
            // preferences (features, theme, OpenRouter key, north star) the same
            // way routes/auth.js's Linear callback does — strictly after
            // established.accountId is populated, before upsertWorkspace.
            if (userPreferencesStore) {
              const savedPrefs = await userPreferencesStore.getUserPreferences(established.accountId)
              applyUserPreferencesToSession(req.session, savedPrefs)
            }

            req.session.activeWorkspaceId = workspace.id
            await saveSession(req.session)
            if (conversion.error) {
              return res.status(503).send(renderErrorPage(CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE, {
                action: 'Try again', actionUrl: restartUrl(req)
              }))
            }
            res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/`)
          } catch (err) {
            console.error(log.postRegenerateCatch, err)
            if (!res.headersSent) {
              res.status(500).send(renderErrorPage('Something Went Wrong', copy.linkFailBody, {
                action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(err)
              }))
            }
          } finally {
            resolve()
          }
        })
      })
    } catch (err) {
      console.error(log.linkCatch, err)
      res.status(500).send(renderErrorPage('Something Went Wrong', copy.linkFailBody, {
        action: 'Try again', actionUrl: restartUrl(req), diagnostic: githubErrorDiagnostic(err)
      }))
    }
  })

  return router
}
