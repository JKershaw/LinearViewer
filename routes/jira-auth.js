// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Jira Cloud auth routes (LIN-1885, Phase 1 of LIN-275) — the API-token
 * Basic-auth consumer of the LIN-562 provider-binding seam.
 *
 * Unlike GitHub's three-step OAuth App flow (install → callback → link), Jira
 * Phase 1 has no OAuth exchange at all: it is a SYNCHRONOUS validate-then-link,
 * closer to the Local provider's non-OAuth create (routes/workspace.js) than
 * to GitHub's picker. Two routes:
 *
 *   GET  /auth/jira        → render the {email, apiToken, site} link form
 *                             (lib/render-pages.js renderJiraLinkForm), for the
 *                             target workspace named in `?workspace=<urlKey>`.
 *   POST /auth/jira/link   → validate the credential via a lightweight read
 *                             probe (provider.validateCredential — GET
 *                             /rest/api/3/myself), then linkProvider it onto
 *                             that same workspace and land the binding
 *                             connection-backed: the API token is sealed in
 *                             its Connection row and never kept in the
 *                             session, or the link fails (LIN-4663,
 *                             decision-15b9423e).
 *
 * The BASIC routes above are ADD-SOURCE ONLY, enforced on the server
 * (LIN-4678). They never create, link or adopt a sign-in identity: the
 * account is the one the signed-in session already holds
 * (`resolveSessionAccount`, lib/account-session.js), a session with none is
 * refused (403) before anything else, and every refusal runs before anything
 * durable is written.
 *
 * Why it matters: an API token DOES authenticate a human (the probe's `GET
 * /rest/api/3/myself` returns that person's Atlassian `accountId`). Until
 * LIN-4678 this route fed that id to `establishAccount(..., 'jira', ...)`,
 * the same durable-identity function the OAuth lane uses, so whoever held
 * someone else's token could link that person's Jira identity onto their own
 * account, and the real person's later "Continue with Jira" landed there. It
 * also ran before two refusals (the account-wide OAuth 409 and the
 * conversion 503), so a refused link still left the identity linked. Sign-in
 * with Jira is the OAuth lane's job alone.
 *
 * This lane has no `mode: 'new'` bootstrap either: `GET /auth/jira` 400s
 * unless `?workspace=` names a workspace already in the session.
 *
 * Because these routes have no OAuth redirect round-trip, the target
 * workspace's urlKey rides as a plain form field (GET → hidden POST field)
 * rather than session-carried `mode`/`workspaceUrlKey` intent.
 *
 * The OAuth 3LO routes (LIN-1887, further down) DO carry that intent, and
 * LIN-1890 uses it to add the second entry point — a top-level "Continue with
 * Jira" login for a Jira-only human:
 *
 *   GET  /auth/jira/oauth?mode=new           → landing sign-in (the default)
 *   GET  /auth/jira/oauth?workspace=<urlKey>&mode=add-source
 *                                            → settings "add a source"
 *
 * Both entry points share the SAME three routes and differ only by the
 * server-side `mode` in the session's OAuth intent (lib/oauth-state.js) — the GitHub precedent
 * (`routes/github-auth.js`), never intent encoded into the `state` nonce.
 */
import { beginOAuthState, newOAuthNonce, takeOAuthState } from '../lib/oauth-state.js'
import { Router } from 'express'
import { ipKeyGenerator } from 'express-rate-limit'
import { sharedRateLimit, unwiredLimiter } from '../lib/rate-limit-store.js'
import { renderErrorPage, renderJiraLinkForm, renderJiraSiteSelectPage, renderSignInUnavailablePage } from '../lib/render-pages.js'
import {
  getWorkspaceByUrlKey,
  validateWorkspaceUrlKey,
  linkProvider,
  saveSession,
  upsertWorkspace,
  sameKindSourceBound,
  oneSourcePerKindMessage,
  lostWorkspacesToCarry,
  carryLostWorkspaces,
  linkedCopyForMergeOffer,
} from '../lib/workspace.js'
import { establishAccount, resolveSessionAccount } from '../lib/account-session.js'
import { recordWorkspace } from '../lib/workspace-registry.js'
import { respondToAccountConflict, reproofUrlForAccount } from '../lib/account-conflict.js'
import { writeConnection } from '../lib/connection-store.js'
import { isConnectionBacked } from '../lib/connection-binding.js'
import { convertToConnectionBacked, bindingShapeAt, jiraConnectionHeldByOAuth, CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE } from '../lib/connection-credential.js'
import { applyUserPreferencesToSession } from '../lib/user-preferences.js'
import { calculateExpiresAt } from '../lib/token-refresh.js'
import { resolveKeyOrRespond } from '../lib/workspace-urlkey.js'
import { isTestMode } from '../lib/deployment-mode.js'
import { servePostOnly } from '../lib/post-only-routes.js'
import {
  getMissingJiraOAuthConfig,
  buildJiraAuthorizeUrl,
  exchangeJiraCode,
  fetchJiraAccessibleResources,
} from '../lib/providers/jira/oauth.js'

/**
 * The OAuth binding credentials a Jira pick links (LIN-1887 Step 5 says why each field is there). One builder, so the
 * merge offer's copy (LIN-4704) links exactly what the non-conflict add-source path links.
 * @param {{accessToken: string, expiresIn: number}} pending - `session.jiraPending`
 * @param {{cloudId: string}} site
 * @param {number} [tokenExpiresAt] - defaults to the expiry `expires_in` gives
 */
function jiraOAuthCredentials(pending, site, tokenExpiresAt = calculateExpiresAt(pending.expiresIn)) {
  return { token: pending.accessToken, authType: 'oauth', cloudId: site.cloudId, tokenExpiresAt }
}

const NO_WORKSPACE_MESSAGE = 'Jira can only be added as an additional source on an existing workspace — open Settings on the workspace you want to add it to, then try again.'
const SIGNED_OUT_MESSAGE = 'Adding Jira with an API token needs a signed-in Harbour account. Sign in, then add Jira from Settings on the workspace you want it on.'
const INVALID_SITE_MESSAGE = 'Site must be a Jira Cloud URL like https://yourteam.atlassian.net — no path, port, or credentials.'

export const JIRA_LINK_LIMIT = 10
export const JIRA_LINK_WINDOW_MS = 15 * 60 * 1000

/**
 * LIN-4692: the per-address budget on `POST /auth/jira/link`. That route takes a
 * credential from the request body and spends a live probe of it against
 * Atlassian (`provider.validateCredential`), so with no limit a caller could
 * test API tokens through Harbour as fast as it can post. The other auth POSTs
 * read session-held lists instead (`/auth/jira/oauth/link`, the GitHub link
 * path, `/auth/merge/*`, `/connect/:provider/held/bind`), so this is the only
 * one that needs it.
 *
 * Built like `createEmailSendLimiter` (`routes/email-auth.js`): 10 per 15
 * minutes per address, skipped in test mode by default so e2e specs that link
 * Jira repeatedly from one address keep working; a unit witness passes
 * `skip: () => false`. Test mode is read through `isTestMode`
 * (`lib/deployment-mode.js`), never `NODE_ENV` itself (the LIN-4679 lesson in
 * `docs/areas/wiring.md`, enforced by `tests/unit/deployment-mode-guard.test.js`).
 * Keyed with `ipKeyGenerator` as `routes/proxy.js` does, so an IPv6 caller
 * cannot rotate through addresses in its subnet (`req.ip` honours
 * `trust proxy`, set to `PROXY_HOPS` (lib/client-address.js) in production by `server.js`).
 * The limiter runs before the handler, so a 429 never reaches the probe.
 * The count lives in `store`, a SharedRateLimitStore
 * (`lib/rate-limit-store.js`, LIN-4687): a per-process count restarts with the
 * process and multiplies the budget by the instance count if production scales out. A missing or per-process store is refused at
 * build time; an unreachable one fails closed (503), never reaching the probe.
 * @param {{ store: import('../lib/rate-limit-store.js').SharedRateLimitStore, skip?: (req: import('express').Request) => boolean }} options
 * @returns {import('express').RequestHandler}
 */
export function createJiraLinkLimiter({ store, skip = () => isTestMode() } = {}) {
  return sharedRateLimit({
    windowMs: JIRA_LINK_WINDOW_MS,
    limit: JIRA_LINK_LIMIT,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    handler: (req, res, next, options) => {
      console.warn('[jira-auth] link refused: per-address limit')
      res.status(options.statusCode).send(renderErrorPage(
        'Too Many Attempts',
        'Too many Jira link attempts from this address. Please wait a few minutes, then try again.',
        { action: 'Go to homepage', actionUrl: '/' }
      ))
    },
    skip,
    store,
  }, { name: 'jira-link', onStoreError: linkUnavailable })
}

function linkUnavailable(req, res) {
  res.status(503).send(renderErrorPage(
    'Please Try Again',
    'Jira cannot be linked right now. Nothing was saved. Please try again in a moment.',
    { action: 'Go to homepage', actionUrl: '/' }
  ))
}

/**
 * The SSRF guard: `site` reaches `createJiraClient` as a literal fetch base
 * (`lib/providers/jira/client.js`), so an unvalidated value lets a caller make
 * the server issue arbitrary requests to arbitrary hosts (LIN-1885 re-review
 * blocker — confirmed reachable via this exact form, no auth bypass needed).
 * Accepts ONLY a bare `https://<tenant>.atlassian.net` tenant base:
 *   - `endsWith('.atlassian.net')`, never `includes` — `includes` would pass
 *     a suffix-confusion host like `https://acme.atlassian.net.evil.com`.
 *   - no embedded credentials, no non-default port, no path/query/fragment —
 *     a trailing `?` in the raw input would otherwise land in `url.search`
 *     and push the client's fixed `/rest/api/3/myself` suffix into the query
 *     string, handing the caller control of the full request path.
 * `URL` lower-cases `hostname` for us, so this is case-insensitive for free.
 * @param {string} site
 * @returns {string|null} the normalized `https://<tenant>.atlassian.net` base, or null if invalid.
 */
export function normalizeJiraSite(site) {
  let url
  try {
    url = new URL(String(site))
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.port) return null
  if (url.pathname !== '/') return null
  if (url.search || url.hash) return null
  if (!url.hostname.endsWith('.atlassian.net')) return null
  return `https://${url.hostname}`
}

/**
 * @param {Object} options
 * @param {import('../lib/providers/jira/index.js').JiraProvider} options.provider - injected by createProviderAuthRouter (routes/provider-auth-routers.js).
 * @param {import('../lib/account-store.js').AccountStore} [options.accountStore] - LIN-1329: find-or-create the durable account for the signing-in Jira identity.
 * @param {import('../lib/account-workspace-store.js').AccountWorkspaceStore} [options.accountWorkspaceStore] - LIN-1329: bind the account to the workspace.
 * @param {Object} [options.userPreferencesStore] - LIN-1890 N1: rehydrates durable preferences onto the regenerated session of a `mode: 'new'` Jira login, mirroring routes/github-auth.js. `server.js`'s auth-mount loop has always passed this and the router wiring has always spread it through — this router simply dropped it on the floor until the bootstrap needed it.
 * @param {import('../lib/workspace-store.js').WorkspaceStore} [options.workspaceStore] - LIN-3700: the urlKey registry (best-effort write). No default: absent is a logged skip.
 * @param {function(Object): Promise<Object>} [options.resolveWorkspaceUrlKey] - LIN-3382: the one urlKey resolver (lib/workspace-urlkey.js). NO default: the fresh-container arm fails closed (503 retry page, nothing written, carried refresh token dropped) without it.
 * @param {import('express').RequestHandler} [options.linkLimiter] - LIN-4692: the per-address limiter on `POST /auth/jira/link`. `server.js` injects it over the shared store. Absent, the link passes in test mode and is refused (503) otherwise, never counted per process (LIN-4687).
 * @returns {import('express').Router}
 */
export function createJiraAuthRoutes({ provider, accountStore, accountWorkspaceStore, ownerCredentialStore, userPreferencesStore, connectionStore, resolveWorkspaceUrlKey, workspaceStore, linkLimiter = unwiredLimiter('jira-link', { skip: () => isTestMode(), onUnwired: linkUnavailable }) } = {}) {
  const router = Router()

  // LIN-3980: the names of the unset variables go to the server log, not the page.
  const notConfigured = (res) => res.status(503).send(renderSignInUnavailablePage('Jira', getMissingJiraOAuthConfig()))

  /**
   * Resolve the ADD-SOURCE target workspace for an OAuth hop. Same contract as
   * the Basic routes above (an existing workspace is required), but the urlKey
   * arrives from the OAuth intent the state check returned (`takeOAuthState`,
   * lib/oauth-state.js) rather than a form field, because an OAuth round-trip
   * has nowhere else to carry it. Never called on the `mode: 'new'` path, which
   * by definition has no workspace to resolve.
   */
  const resolveIntentWorkspace = (req, intent) => {
    const urlKey = intent?.workspaceUrlKey
    if (!validateWorkspaceUrlKey(urlKey)) return null
    return getWorkspaceByUrlKey(req.session, urlKey) || null
  }

  /**
   * LIN-2642. Every exit that answers INSTEAD of finishing the pick drops the
   * whole pending pick: `jiraPending` and everything in it — the short-lived
   * access token, the grant's site list, the mode and target and, on any
   * multi-site grant, the carried rotating refresh token. None of
   * these exits runs `regenerate()`, so whatever is not dropped here stays in
   * the session until the hourly carrier sweep (30 minutes, LIN-4662), its
   * expiry or the next successful sign-in. The two
   * success paths delete `jiraPending` themselves (`finish()`, and the end of
   * the add-source arm); the `mode: 'new'` fresh-container arm regenerates.
   *
   * Whole, not field by field, for two reasons. The object with a credential
   * in it is `jiraPending` itself — the access token is there on EVERY pick,
   * while the refresh token is there only on a multi-site one —
   * so dropping only `refreshToken` (LIN-1890 F3, LIN-2340) left the token that
   * is always present. And a half-dropped pick was still resumable: re-POSTing
   * the pick after a refusal ran the link again with the refresh token gone, so
   * a `mode: 'new'` login could finish with no durable refresh credential. With
   * nothing pending, a retry meets "Session Expired" and starts a fresh grant.
   *
   * What this CANNOT reach, and why that is accepted: a pick the human simply
   * abandons sends no further request, so no request clears it. Its
   * `jiraPending` — the short-lived access token included, stored encrypted
   * like every session secret (lib/session-codec.js) — lives until the hourly
   * session cleanup unsets it once it is older than 30 minutes (LIN-4662), the
   * session expires, the next successful sign-in replaces it, or the next
   * callback that reaches the pick replaces it (a callback that refuses or
   * fails before then leaves it in place). That is allowed deliberately: the access token
   * expires on its own (`expiresIn`, an hour at Atlassian), it is the same
   * class of credential session workspaces already hold, and nothing rotates
   * against it, so it cannot go stale in a way that costs a later refresh. The
   * refresh token a multi-site pick parks beside it is never the credential a
   * refresh rotates against (that is always the durable record).
   *
   * The LIN-1524 exception this widens (LIN-4692): a multi-site pick on either
   * arm (`mode: 'new'` and add-source) carries the refresh token here, and the
   * durable write waits until the pick is accepted, so an abandoned pick's
   * only residue is this session field, swept at 30 minutes.
   */
  const abandonPendingPick = (req) => {
    if (req.session) delete req.session.jiraPending
  }

  /**
   * LIN-3334 (R1) — the plain-message one-source-per-kind refusal for the Jira
   * write arms (Basic link, OAuth add-source, and the new-login existing
   * container). They bypass `server.js /settings/providers/add`, so relying on
   * the `linkProvider` throw alone would surface a generic 500 — and the
   * connection-backed OAuth path can stage a durable write first. This runs
   * before any identity or durable write (the OAuth arms' `establishAccount`
   * and staged `put`; the Basic arm writes no identity at all, LIN-4678), so a
   * refused add writes nothing. `scope` is the resolved site URL, so a same-site re-link
   * stays idempotent (`sameKindSourceBound` returns null). Returns true when it
   * responded.
   *
   * LIN-3334 close-out (review F1), widened by LIN-2642: a refusal here ends
   * the pick, so it drops the whole pending pick like every other exit that
   * answers instead of finishing it (`abandonPendingPick`) — on both callers,
   * add-source and the `mode: 'new'` live container.
   *
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {Object} provider - the Jira provider instance (`ui.displayName`)
   * @param {Object} workspace - the container the binding would land on
   * @param {string} scope - the resolved site URL
   * @returns {boolean}
   */
  function refuseSecondJiraSource(req, res, provider, workspace, scope) {
    const conflict = sameKindSourceBound(workspace, 'jira', scope)
    if (!conflict) return false
    abandonPendingPick(req)
    res.status(409).send(renderErrorPage(
      'One source per kind',
      oneSourcePerKindMessage(provider?.ui?.displayName || 'Jira', conflict.scope),
      { action: 'Back to settings', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/settings` }
    ))
    return true
  }

  /**
   * LIN-4678: the Basic lane's refusal for a session that holds no (live)
   * account. 403 is a refusal the signed-out route census counts as closed
   * (`tests/unit/lib/signed-out-routes.js`).
   * @param {import('express').Response} res
   */
  const refuseSignedOut = (res) => res.status(403).send(renderErrorPage('Sign In Required', SIGNED_OUT_MESSAGE, {
    action: 'Go to homepage', actionUrl: '/'
  }))

  /**
   * The session's account for a Basic route, or null once the response has been
   * sent: 403 for a session with no live account, 503 when the account read
   * itself fails. Without this the store error would reach the LIN-609 error
   * middleware (lib/async-errors.js) as a generic 500; answering 503 with the
   * connection-retry page matches the handler's other transient failures.
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @returns {Promise<{ok: true, accountId: string}|null>}
   */
  const sessionAccountOrRefuse = async (req, res) => {
    let sessionAccount
    try {
      sessionAccount = await resolveSessionAccount(req.session, accountStore)
    } catch (err) {
      console.error('[jira-auth] could not resolve the session account:', err)
      res.status(503).send(renderErrorPage(CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE, {
        action: 'Go to homepage', actionUrl: '/'
      }))
      return null
    }
    if (!sessionAccount.ok) {
      refuseSignedOut(res)
      return null
    }
    return sessionAccount
  }

  /**
   * Step 1: render the link form for the workspace the user is adding Jira
   * onto. `?workspace=<urlKey>` mirrors every other add-source entry point's
   * `workspace` query param (routes/github-auth.js).
   *
   * THESE BASIC ROUTES carry no `mode`, and that is the whole reason the
   * workspace has to ride in the query string. Scoped deliberately: an earlier
   * version of this line said "Jira never carries a `mode` — it has no 'new'
   * (fresh top-level) path this phase", and both halves are false at HEAD. The
   * OAuth lane below carries `mode` throughout and HAS a `mode: 'new'`
   * bootstrap (see "LIN-1890 E2 — the `mode: 'new'` bootstrap" further down
   * this file). "this phase" is the same stale framing LIN-2302 stripped from
   * the sibling surfaces.
   */
  router.get('/auth/jira', async (req, res) => {
    // LIN-4678: add-source only, so a session with no (live) account is
    // refused before the form renders — the same check the POST makes.
    if (!(await sessionAccountOrRefuse(req, res))) return
    const workspaceUrlKey = req.query.workspace
    if (!validateWorkspaceUrlKey(workspaceUrlKey) || !getWorkspaceByUrlKey(req.session, workspaceUrlKey)) {
      return res.status(400).send(renderErrorPage('No Workspace Selected', NO_WORKSPACE_MESSAGE, {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }
    res.send(renderJiraLinkForm({ workspaceUrlKey }))
  })

  /**
   * Step 2: validate-then-link, synchronously — no redirect round-trip.
   */
  router.post('/auth/jira/link', linkLimiter, async (req, res) => {
    const { email, apiToken, site, workspace: workspaceUrlKey } = req.body || {}

    // LIN-4678: this lane is ADD-SOURCE ONLY on the server. It never creates,
    // links or adopts a sign-in identity: the account is the one the signed-in
    // session already holds, and a session without one is refused here, first,
    // before any probe or write. It used to call `establishAccount(..., 'jira',
    // myself.accountId, ...)`, which linked the token owner's Jira identity onto
    // whatever account the session held, so anyone holding another person's API
    // token could claim that person's "Continue with Jira" sign-in.
    const sessionAccount = await sessionAccountOrRefuse(req, res)
    if (!sessionAccount) return

    const workspace = validateWorkspaceUrlKey(workspaceUrlKey) && getWorkspaceByUrlKey(req.session, workspaceUrlKey)
    if (!workspace) {
      return res.status(400).send(renderErrorPage('No Active Workspace', NO_WORKSPACE_MESSAGE, {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }

    if (!email || !apiToken || !site) {
      return res.status(400).send(renderJiraLinkForm({
        workspaceUrlKey,
        error: 'Email, API token, and site are all required.',
      }))
    }
    const normalizedSite = normalizeJiraSite(site)
    if (!normalizedSite) {
      return res.status(400).send(renderJiraLinkForm({
        workspaceUrlKey,
        error: INVALID_SITE_MESSAGE,
      }))
    }

    // LIN-3334 (R1): the Basic link arm has no OAuth redirect round-trip and
    // never passes through `/settings/providers/add`, so refuse a second Jira
    // source here — before the probe and any durable write. Same-site
    // re-link (a credential refresh) is idempotent.
    if (refuseSecondJiraSource(req, res, provider, workspace, normalizedSite)) return

    // LIN-3124 PR3 (D2a), narrowed by LIN-4663 (LIN-1522 D6, trap 1): refuse
    // a Basic link onto a (jira, normalizedSite) this workspace holds through
    // OAuth: a legacy OAuth binding, or a connection-backed binding whose
    // CONNECTION RECORD is OAuth (read from the record, never the session).
    // Basic and OAuth for one site share one connection id, and linkProvider
    // merges credentials, so going on would produce an OAuth/Basic hybrid. A
    // connection-backed BASIC binding is not refused: since LIN-4663 every Basic
    // binding is connection-backed, and re-entering a rotated API token is
    // exactly that re-link.
    const refuseOAuthSite = () => res.status(409).send(renderErrorPage(
      'Jira already connected',
      'This Jira site is already connected through OAuth. Remove that connection first, then add it with an API token.',
      { action: 'Back to settings', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/settings` }
    ))
    const sameSite = (workspace.bindings || []).find(b => b && b.provider === 'jira' && b.scope === normalizedSite)
    if (sameSite && !isConnectionBacked(sameSite) && sameSite.credentials?.authType === 'oauth') return refuseOAuthSite()
    if (sameSite && isConnectionBacked(sameSite) && await jiraConnectionHeldByOAuth({ connectionStore, connectionId: sameSite.connectionId })) return refuseOAuthSite()

    // LIN-4663 (LIN-1522 D6, trap 1, second half): the Connection this link
    // would write is `${accountId}::jira::${site}`, account-wide, so another
    // workspace of this account may hold it through OAuth. LIN-4678: the
    // account comes from the session now, so this refusal runs here with the
    // others, before the probe and before anything durable is written.
    if (await jiraConnectionHeldByOAuth({ connectionStore, accountId: sessionAccount.accountId, site: normalizedSite })) return refuseOAuthSite()

    // Validate BEFORE linking — a lightweight read probe (GET /rest/api/3/myself)
    // rather than the settings refresh route's generic READ_PROBES list, which
    // Jira's Phase 1 surface has no fetchViewer/fetchOrganization/
    // fetchProjectsList to satisfy. A failed probe never links a dead credential.
    // The probe proves the credential works; the Jira `accountId` it returns is
    // deliberately NOT used as an identity (LIN-4678).
    try {
      await provider.validateCredential({ email, apiToken, site: normalizedSite })
    } catch (err) {
      return res.status(400).send(renderJiraLinkForm({
        workspaceUrlKey,
        error: 'Could not authenticate with Jira. Check the email, API token, and site URL and try again.',
      }))
    }

    // linkProvider (lib/workspace.js) is phase A: it writes `credentials` into
    // the (provider, scope) binding in memory. `site` is the binding's `scope`
    // (third arg), exactly like a GitHub binding's `scope` is its repo.
    // `tokenExpiresAt: MAX_SAFE_INTEGER` (LIN-1885 research finding 3): an API
    // token does not expire, and the Connection row carries it.
    const basicCredentials = {
      token: apiToken,
      email,
      tokenExpiresAt: Number.MAX_SAFE_INTEGER,
    }
    // A snapshot of the workspace before phase A, so a failed conversion leaves
    // the session exactly as it was (nothing persisted, LIN-4663 rule 1).
    const workspaceBefore = structuredClone(workspace)
    // LIN-4663 (D6 rule 1): Basic is exempt from the phase-A "a re-link of a
    // legacy binding stays legacy" rule. A legacy-shape Basic prior (a session
    // from before LIN-4663; the codec normally drops those) is exactly the case
    // that must convert, so it reads as `none`. A legacy OAuth prior was
    // refused above, so any other legacy prior here is Basic.
    const shapeBefore = bindingShapeAt(workspace, 'jira', normalizedSite)
    const priorBinding = shapeBefore === 'legacy' ? 'none' : shapeBefore
    linkProvider(workspace, 'jira', normalizedSite, basicCredentials)

    // LIN-4663 (decision-15b9423e, reversing ruling lin3127-jira-basic-retention):
    // phase B lands the binding connection-backed, the API token sealed in the
    // Connection row and gone from the session, or the link fails. There is NO
    // legacy fallback and no `writeConnection` dual-write: a legacy Basic
    // binding would keep the token in the session (two copies). That holds with
    // CONNECTION_BACKED_WRITES off too (the converter returns legacy there, and
    // legacy is a failure here).
    const conversion = await convertToConnectionBacked({
      connectionStore, ownerCredentialStore, session: req.session, accountId: sessionAccount.accountId,
      workspaceId: workspace.id, provider: 'jira', scope: normalizedSite, credentials: basicCredentials, prior: priorBinding,
    })
    if (!conversion.connectionBacked || conversion.error) {
      for (const key of Object.keys(workspace)) delete workspace[key]
      Object.assign(workspace, workspaceBefore)
      await saveSession(req.session)
      return res.status(503).send(renderErrorPage(CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE, {
        action: 'Back to settings', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/settings`
      }))
    }

    // LIN-4678: the account↔workspace edge and the registry row are written
    // only now, after every refusal above (and the conversion) has passed, so
    // a 409 or 503 leaves nothing durable behind. The edge is idempotent: the
    // workspace is already in this signed-in session, so it is normally bound
    // to this account already. LIN-3700: record the registry row beside it.
    await accountWorkspaceStore.bindAccountToWorkspace(sessionAccount.accountId, workspace.id)
    await recordWorkspace(workspaceStore, workspace)

    // One-shot session flash (LIN-2803): Basic add binds onto the viewed
    // workspace exactly like every other add-source arm — it just isn't an
    // "install flow" with a golden pin — so it earns the same "make active"
    // notice support.
    req.session.providerAdded = { provider: 'jira', scope: normalizedSite }
    await saveSession(req.session)
    res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/settings/sources?provider_ok=jira`)
  })

  // ---------------------------------------------------------------------------
  // OAuth 2.0 3LO (LIN-1887, Phase 3) — alongside, never replacing, the Phase 1
  // Basic routes above.
  // ---------------------------------------------------------------------------

  /**
   * Step 1: begin the 3LO round-trip.
   *
   * `state` is an OPAQUE CSRF nonce and carries no intent; intent lives in
   * the session's OAuth intent (`beginOAuthState`, lib/oauth-state.js), the LIN-562 convention every other router follows
   * (`routes/github-auth.js`). LIN-1887 built the whole round-trip — nonce,
   * intent carry, config gate — and recorded `mode` so this could be added
   * without reshaping the session state.
   *
   * LIN-1890 E1 is that addition, and ONLY that: the `mode` ternary now defaults
   * to `'new'` (the landing "Continue with Jira" entry, which has no workspace
   * yet) instead of hard-coding `'add-source'`, and the target workspace is
   * required — and attached — only on the `add-source` branch. Every other line
   * here is LIN-1887's, deliberately untouched; the byte-for-byte shape of the
   * ternary matches `routes/github-auth.js:100`, which is the point.
   *
   * POST only (LIN-4682): it overwrites `oauthState` and `oauthIntent`, so a cross-site link could break a sign-in
   * in progress. servePostOnly runs it only for a same-origin POST: a cross-site one carries no Lax cookie, so it
   * would mint a new session and replace the person's cookie (finding-1284b529). The GET draws
   * a Continue form that posts here with the same query (`mode`, `workspace`).
   */
  servePostOnly(router, '/auth/jira/oauth', (req, res) => {
    if (getMissingJiraOAuthConfig().length > 0) return notConfigured(res)

    const mode = req.query.mode === 'add-source' ? 'add-source' : 'new'
    const workspaceUrlKey = req.query.workspace
    // Add-source still REFUSES without a resolvable target — the Phase 1
    // contract (`NO_WORKSPACE_MESSAGE`) is unchanged for that entry point. A
    // `mode: 'new'` login has no workspace by definition, so the guard cannot
    // apply to it; the container is found-or-created at pick time instead.
    if (mode === 'add-source' && (!validateWorkspaceUrlKey(workspaceUrlKey) || !getWorkspaceByUrlKey(req.session, workspaceUrlKey))) {
      return res.status(400).send(renderErrorPage('No Workspace Selected', NO_WORKSPACE_MESSAGE, {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }

    const state = newOAuthNonce()
    let authorizeUrl
    try {
      authorizeUrl = buildJiraAuthorizeUrl({ state })
    } catch (err) {
      console.error('Jira beginAuth error:', err)
      return notConfigured(res)
    }

    const intent = { mode, provider: 'jira' }
    if (mode === 'add-source') intent.workspaceUrlKey = workspaceUrlKey
    beginOAuthState(req.session, intent, { nonce: state })
    req.session.save(() => res.redirect(authorizeUrl))
  }, {
    title: 'Continue to Jira',
    subtitle: 'Harbour will send you to Atlassian to sign in with Jira.',
    button: 'Continue to Jira',
    testid: 'continue-jira',
    unavailable: (req, res) => {
      if (getMissingJiraOAuthConfig().length === 0) return false
      notConfigured(res)
      return true
    },
  })

  /**
   * Step 2: the callback — validate `state`, exchange the code, discover which
   * sites the grant reaches.
   *
   * The rotating refresh token reaches the durable store only once the pick
   * is ACCEPTED (LIN-4692): in `completeJiraOAuthLink`, after the refusals,
   * the identity check and `establishAccount`, on both arms. GitHub's
   * `githubPending` is not a usable precedent here: it holds no credential at
   * all (a slug→installationId map; the secret is minted server-side AFTER the
   * pick), and Jira cannot copy that because Atlassian's code exchange is
   * single-use and must happen here. So the token genuinely survives the pick:
   * as a function argument when the grant reaches one site, and in
   * `jiraPending.refreshToken` (sealed, swept at 30 minutes, dropped on every
   * exit) when the pick is a separate round trip. See `abandonPendingPick`.
   *
   * History (LIN-4692): the add-source arm used to write it durable-first,
   * here, before the pick, and accepted the consequence as inert: a refused or
   * ABANDONED add-source left an encrypted refresh token in the durable store
   * for a workspace with no Jira binding, and a refused re-link overwrote the
   * record a legacy site refreshes from. Nothing durable is written before the
   * pick now, so a refused or abandoned add-source leaves nothing behind.
   */
  router.get('/auth/jira/oauth/callback', async (req, res) => {
    if (getMissingJiraOAuthConfig().length > 0) return notConfigured(res)

    const { code, state, error } = req.query
    // LIN-4691: state is checked FIRST, before any provider `?error=` text is
    // shown, and the check consumes the nonce and its intent, pass or fail, so
    // every exit below (a provider error, a failed exchange, no sites, the pick
    // page) leaves no live nonce. A nonce older than 30 minutes fails
    // (lib/oauth-state.js). From here on the intent is `taken.intent`; an intent
    // another provider's round trip left behind is not this callback's.
    const taken = takeOAuthState(req.session, state, { provider: 'jira' })
    if (!taken.ok) {
      return res.status(400).send(renderErrorPage('Session Expired', 'Your Jira sign-in session expired or was invalid. Please try again.', {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }
    if (error) {
      return res.status(400).send(renderErrorPage('Connection Cancelled',
        error === 'access_denied' ? 'You cancelled the Jira authorization request.' : `Jira authorization failed: ${error}`,
        { action: 'Go to homepage', actionUrl: '/' }))
    }

    // LIN-1890 E2: `mode: 'new'` has no workspace to resolve — the container is
    // found-or-created at pick time, once identity and the site are both known.
    // `add-source` keeps LIN-1887's guard verbatim.
    const mode = taken.intent.mode === 'add-source' ? 'add-source' : 'new'
    const workspace = mode === 'add-source' ? resolveIntentWorkspace(req, taken.intent) : null
    if (mode === 'add-source' && !workspace) {
      return res.status(400).send(renderErrorPage('No Workspace Selected', NO_WORKSPACE_MESSAGE, {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }

    let tokenBag
    try {
      tokenBag = await exchangeJiraCode(code)
    } catch (err) {
      console.error('Jira code exchange error:', err)
      return res.status(400).send(renderErrorPage('Authentication Failed', 'Could not complete authentication with Jira. Please try again.', {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }

    let sites
    try {
      sites = await fetchJiraAccessibleResources(tokenBag.access_token)
    } catch (err) {
      console.error('Jira accessible-resources error:', err)
      return res.status(502).send(renderErrorPage('Connection Error', 'Could not read which Jira sites your account can access. Please try again.', {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }
    if (!sites.length) {
      return res.status(400).send(renderErrorPage('No Jira Sites', 'Your Atlassian account has no Jira sites this app can access.', {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }

    // LIN-3334 (R1): an add-source workspace may hold only one Jira source.
    // Refuse here, before the pick and long before the durable staging `put`
    // (which waits for the accepted pick, LIN-4692) — for a legacy OAuth site
    // that staged `(accountId, urlKey)` record is what the site refreshes from,
    // so a refused add must not overwrite it. Same-site re-link stays allowed,
    // so the accessible list keeps the already-bound scope (at most one of the
    // offered scopes) and the picker below offers only it. A grant that reaches
    // NO allowed scope is refused with the plain message and writes nothing.
    const grantSiteCount = sites.length
    if (mode === 'add-source') {
      const allowed = sites.filter(s => !sameKindSourceBound(workspace, 'jira', s.url))
      if (allowed.length === 0) {
        return res.status(409).send(renderErrorPage(
          'One source per kind',
          oneSourcePerKindMessage(provider?.ui?.displayName || 'Jira', sameKindSourceBound(workspace, 'jira').scope),
          { action: 'Back to settings', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/settings` }
        ))
      }
      sites = allowed
    }

    // `jiraPending` carries the pick's inputs and the short-lived access token
    // (and, on a multi-site grant, the refresh token: see below). Every exit
    // that answers without finishing the pick drops it whole
    // (`abandonPendingPick`, LIN-2642); only an abandoned pick leaves it
    // behind, and why that is accepted is recorded there.
    // `createdAt` (epoch ms, as `pendingMerge` carries) lets the hourly session
    // cleanup unset a pick abandoned for more than 30 minutes (LIN-4662,
    // `unsetStalePendingCarriers` in lib/session-codec.js).
    req.session.jiraPending = {
      mode,
      workspaceUrlKey: workspace?.urlKey,
      sites,
      accessToken: tokenBag.access_token,
      expiresIn: tokenBag.expires_in,
      createdAt: Date.now(),
    }

    // The one exception to LIN-1524, stated rather than discovered later. With
    // MULTIPLE sites the pick is a separate HTTP round-trip, and the durable
    // write waits until the pick is accepted (on `mode: 'new'` because neither
    // store key exists before it; on add-source because a refused or abandoned
    // add must leave nothing durable, LIN-4692), so the rotating token has
    // nowhere else to wait. This is narrower than the LIN-1524 anti-pattern it
    // resembles: the value is written once, read exactly once, and deleted the
    // moment it is consumed — on the success paths (`finish()`, the end of the
    // add-source arm), and on every error exit that returns instead, with the
    // rest of the pending pick, via `abandonPendingPick` (LIN-1890 F3,
    // LIN-2642). The one residue no request clears is a pick the human
    // ABANDONS; the hourly session cleanup unsets it once it is 30 minutes old
    // (LIN-4662). Even then it is never the credential a REFRESH rotates
    // against (that is always the durable record), so it cannot go stale and
    // cannot lose a rotation. Keyed on the GRANT's site count, the same test
    // that renders the picker below. With a single site the pick is skipped
    // entirely and the token is passed as an argument, never touching the
    // session at all.
    if (grantSiteCount > 1 && tokenBag.refresh_token) {
      req.session.jiraPending.refreshToken = tokenBag.refresh_token
    }

    // One site is the common case: skip the picker entirely, which removes the
    // pending state altogether. Keyed on the GRANT's site count, not the
    // (add-source-filtered) list, so a multi-site grant that keeps only the
    // already-bound scope still renders the picker (LIN-3334 R1).
    if (grantSiteCount === 1) {
      return completeJiraOAuthLink(req, res, sites[0], tokenBag.refresh_token)
    }
    return req.session.save(() => res.send(renderJiraSiteSelectPage(sites)))
  })

  /**
   * Step 3: the pick. Resolves `cloudId` against the session's own `sites` list —
   * never trusting the client to assert a site the grant does not reach.
   */
  router.post('/auth/jira/oauth/link', async (req, res) => {
    const pending = req.session.jiraPending
    if (!pending) {
      return res.status(400).send(renderErrorPage('Session Expired', 'Your Jira sign-in session expired. Please try again.', {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }
    const site = (pending.sites || []).find(s => s.cloudId === req.body?.cloudId)
    if (!site) {
      abandonPendingPick(req)
      return res.status(400).send(renderErrorPage('Unknown Jira Site', 'That Jira site is not one your account authorized. Please try again.', {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }
    return completeJiraOAuthLink(req, res, site, pending.refreshToken)
  })

  /**
   * Steps 4–5: identity, then the binding write.
   *
   * Identity is the HUMAN's Atlassian `accountId` from `GET /rest/api/3/myself`.
   * Only this OAuth lane signs in with it: the Basic API-token lane probes the
   * same endpoint but never keys an identity on it (LIN-4678, add-source only).
   * Keying on cloudId or site instead would false-conflict two humans on one
   * site (LIN-1329 Q1).
   */
  async function completeJiraOAuthLink(req, res, site, refreshToken) {
    const pending = req.session.jiraPending
    const mode = pending?.mode === 'add-source' ? 'add-source' : 'new'
    const workspace = mode === 'add-source' ? getWorkspaceByUrlKey(req.session, pending.workspaceUrlKey) : null
    if (mode === 'add-source' && !workspace) {
      // LIN-2642: the target is gone, so the pick cannot finish; drop it.
      abandonPendingPick(req)
      return res.status(400).send(renderErrorPage('No Active Workspace', NO_WORKSPACE_MESSAGE, {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }

    // LIN-3334 (R1): defense in depth behind the callback's site filter — the
    // pick can only name a `pending.sites` entry, but refuse here too, before
    // establishAccount and any durable write, so no path can link a second
    // same-kind site. A same-site re-link is allowed.
    if (mode === 'add-source' && refuseSecondJiraSource(req, res, provider, workspace, site.url)) return

    let myself
    try {
      myself = await provider.validateCredential({ authType: 'oauth', accessToken: pending.accessToken, cloudId: site.cloudId, site: site.url })
    } catch (err) {
      console.error('Jira OAuth identity lookup error:', err)
      abandonPendingPick(req)
      return res.status(400).send(renderErrorPage('Authentication Failed', 'Could not verify your Jira account. Please try again.', {
        action: 'Go to homepage', actionUrl: '/'
      }))
    }

    if (mode === 'new') {
      return completeJiraNewLogin(req, res, site, myself, refreshToken)
    }

    // LIN-3124 PR3 (D8): the account the staging write below keys on, captured
    // BEFORE establishAccount (which can canonicalize session.accountId). Copy
    // and finalize key the staged record on it.
    const stagingAccountId = req.session.accountId
    const established = await establishAccount(
      req.session, accountStore, accountWorkspaceStore, 'jira', myself.accountId,
      { email: myself.emailAddress, displayName: myself.displayName }, workspace.id,
      { name: myself.displayName ?? null }
    )
    if (!established.ok) {
      // This exit drops the WHOLE pending pick (`abandonPendingPick`), like every
      // sibling exit that answers without finishing it. History: LIN-2340 first
      // dropped only `jiraPending.refreshToken` here as defence in depth;
      // LIN-2642 widened the drop to the whole pick, which always holds a
      // credential — the short-lived access token, and on a multi-site pick the
      // rotating refresh token too. This drop is what keeps a refused pick from
      // leaving either in the session's pick. A join offer (LIN-4704) carries
      // them on in `pendingMerge` instead, which confirm or decline consumes and
      // the hourly cleanup unsets (`PENDING_CARRIERS`, lib/session-codec.js).
      //
      // Unconditional, and above the identity clear (in the responder). Token residue is a
      // different class from the stale-accountId one LIN-2300 closed on this
      // same exit — that clear is correctly gated on `!established.conflict`,
      // since a MERGEABLE conflict needs `session.accountId` to survive as the
      // canonical id. The pending pick has no such reason to survive either
      // branch.
      abandonPendingPick(req)
      // LIN-4704: the shared responder, as the `new` arm below and Linear's add-source arm use it. It answers the
      // email-only refusal first (LIN-4702), keeps the dead-end page and the stale-id clear for a non-mergeable
      // conflict (LIN-2300), and for a mergeable one offers the join. Nothing is linked onto the live container:
      // the offer carries a detached copy with the Jira binding linked as below (`linkedCopyForMergeOffer`), so
      // the access token reaches the session only on confirm, and the refresh token goes to `pendingMerge`, never
      // staged before the accepted pick (LIN-4692).
      return respondToAccountConflict({
        req, res, established, refreshToken, mode: 'add-source', returnUrlKey: workspace.urlKey,
        workspace: linkedCopyForMergeOffer(workspace, 'jira', site.url, jiraOAuthCredentials(pending, site)),
        identityLabel: 'Jira', provider: 'jira',
        reauthUrl: await reproofUrlForAccount(accountStore, req.session.accountId, `/auth/jira/oauth?mode=add-source&workspace=${encodeURIComponent(workspace.urlKey)}`),
      })
    }

    // LIN-3700: record {urlKey -> id, provider} in the registry, best-effort, straight after the refusal blocks and before the bind is persisted (see lib/workspace-registry.js).
    await recordWorkspace(workspaceStore, workspace)

    // One expiry for the staged record and the binding, as the `mode: 'new'`
    // arm shares `credentials.tokenExpiresAt` with `persistRefresh`.
    const tokenExpiresAt = calculateExpiresAt(pending.expiresIn)

    // LIN-4692: the pick is accepted (no second source, the identity probe
    // passed, `establishAccount` resolved), so the rotating refresh token is
    // written durably now and not before: a refused or abandoned add-source
    // leaves nothing in the store. It lands on the STAGED key
    // `(stagingAccountId, urlKey)`, the pre-canonical account the conversion
    // below copies from (`staged`) and the record a legacy binding refreshes
    // from when the conversion falls back, so it must exist before
    // `convertToConnectionBacked` runs. It writes through the store's own `put`
    // rather than `persistOwnerCredential`, which derives `token` from the
    // workspace's binding and, with no Jira binding linked yet, would fall back
    // to the scalar mirror and write LINEAR's access token into the Jira
    // partition (LIN-1887 close-out). `put` derives the partition from the
    // record's own `provider` field (never Linear's, LIN-1887 F1).
    if (refreshToken && ownerCredentialStore) {
      await ownerCredentialStore.put(stagingAccountId, workspace.urlKey, {
        provider: 'jira',
        token: pending.accessToken,
        refreshToken,
        tokenExpiresAt,
      })
    }

    // LIN-1887 Step 5. Three things are load-bearing here:
    //
    //  * `tokenExpiresAt` is REAL, derived from `expires_in`. The
    //    `Number.MAX_SAFE_INTEGER` sentinel the Basic path writes above is
    //    correct for an API token that genuinely never expires, and would be a
    //    lie here — it is what keeps a lapsed OAuth token resolving forever on
    //    the headless lane (`lib/workspace-token-resolver.js`).
    //  * the ACCESS token goes in `credentials.token`, because that is what
    //    `linkProvider` mirrors to `workspace.accessToken` and what
    //    `mirrorActiveBinding` re-points from; anywhere else silently breaks the
    //    scalar mirror, `getWorkspaceToken`, and the headless resolver.
    //  * the REFRESH token is NOT in `credentials` at all — it was written to
    //    the durable store just above, which is the only place a rotating
    //    credential lives (LIN-1524), and `linkProvider` deliberately never
    //    mirrors it.
    //
    // `scope` is the human-facing site URL (so `${site}/browse/${key}` deep links
    // keep working) and `authType` is the explicit discriminator every Jira
    // projection now branches on. Per D1, a same-site Basic→OAuth link is an
    // upgrade IN PLACE: bindings key on `(provider, scope)` and MERGE, so the two
    // shapes cannot coexist on one site — `authType` is what stops the merged
    // result from being read as Basic and sending the OAuth access token to the
    // tenant in a Basic header.
    const oauthCredentials = jiraOAuthCredentials(pending, site, tokenExpiresAt)
    const priorBinding = bindingShapeAt(workspace, 'jira', site.url)
    linkProvider(workspace, 'jira', site.url, oauthCredentials)

    // LIN-3124 PR3 (D8/D18 phase B): copy the staged refresh token onto the
    // connection-keyed record, link, rewrite the binding. The step-0 gate keeps
    // the site legacy while a legacy OAuth Jira binding here reads the staged
    // record; the staged record is deleted only by `finalize()` below, after
    // the session save resolves.
    const conversion = await convertToConnectionBacked({
      connectionStore, ownerCredentialStore, session: req.session, accountId: established.accountId,
      workspaceId: workspace.id, provider: 'jira', scope: site.url, credentials: oauthCredentials, prior: priorBinding,
      staged: { accountId: stagingAccountId, urlKey: workspace.urlKey },
    })

    // LIN-3127 (#8): additive, write-only Connection dual-write (best-effort),
    // after this arm's own establishAccount conflict return above and after
    // linkProvider. Unit id is the site (binding scope). The legacy fallback
    // never calls persistOwnerCredential: the staged record already holds the
    // refresh token, and the legacy binding reads it as today.
    if (!conversion.connectionBacked && connectionStore) await writeConnection(connectionStore, established.accountId, workspace, 'jira', site.url)

    // One-shot session flash (LIN-2803) — see the Basic add-source arm above.
    if (!conversion.error) req.session.providerAdded = { provider: 'jira', scope: site.url }
    // No OAuth state to clear: the callback's check consumed the nonce and the
    // intent (LIN-4691). Clearing here, in the pick's later request, would only
    // drop a newer round trip begun in another tab.
    delete req.session.jiraPending
    await saveSession(req.session)
    await conversion.finalize()
    if (conversion.error) {
      return res.status(503).send(renderErrorPage(CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE, {
        action: 'Back to settings', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/settings`
      }))
    }
    res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/settings/sources?provider_ok=jira`)
  }

  /**
   * LIN-1890 E2 — the `mode: 'new'` bootstrap: a Jira-only human, holding zero
   * Linear and zero GitHub bindings, lands in a working workspace.
   *
   * Mirrors the GitHub bootstrap step for step (the shared orchestration now
   * lives in `lib/github-install-flow.js` since LIN-2397), because the sequence
   * is not arbitrary — each step depends on the one before it:
   *
   *   find-or-create `jira:${accountId}` → regenerate → restore workspaces →
   *   upsertWorkspace → establishAccount → applyUserPreferencesToSession →
   *   activeWorkspaceId → save → redirect to the workspace (NOT settings)
   *
   * The container is keyed on the human's Atlassian `accountId`, so a second
   * SITE for the same human adds a binding rather than minting a second
   * workspace — bindings are keyed `(provider, scope)` and the scope is the site
   * (LIN-1329 Q1: identity is the human, never the site, which is a resource
   * address). The urlKey cannot come from that same id (the colon fails
   * `URL_KEY_REGEX`), so it comes from the LIN-3382 resolver, which reads the
   * durable holders as well as the session and can refuse.
   *
   * `regenerate()` is the session-fixation defence every fresh-login path runs.
   * It wipes the session, which is why `existingWorkspaces` — and, since
   * LIN-2267, `accountId`/`identityAuthenticatedAt` — are captured BEFORE it
   * and restored after (a user adding Jira as a second identity must not lose
   * their other workspaces, nor fork a second account from the live one),
   * why `establishAccount` re-resolves the account by IDENTITY (falling back
   * to the restored `session.accountId` when the identity itself is new)
   * rather than session continuity alone, and why preferences are rehydrated
   * afterwards rather than assumed to have survived.
   */
  async function completeJiraNewLogin(req, res, site, myself, refreshToken) {
    const pending = req.session.jiraPending
    const credentials = jiraOAuthCredentials(pending, site)
    const workspaceId = `jira:${myself.accountId}`

    // The durable rotating-credential write, shared by both arms below. Deferred
    // from the callback (where neither key exists on this path) to here, the
    // first point at which `accountId` and `urlKey` are BOTH known.
    const persistRefresh = async (accountId, urlKey) => {
      if (!refreshToken || !ownerCredentialStore) return
      await ownerCredentialStore.put(accountId, urlKey, {
        provider: 'jira',
        token: pending.accessToken,
        refreshToken,
        tokenExpiresAt: credentials.tokenExpiresAt,
      })
    }

    const finish = async (workspace, conversion) => {
      // The OAuth state went at the callback's check (LIN-4691); see the add-source finish above.
      delete req.session.jiraPending
      await saveSession(req.session)
      if (conversion.error) {
        return res.status(503).send(renderErrorPage(CONNECTION_RETRY_TITLE, CONNECTION_RETRY_MESSAGE, {
          action: 'Try again', actionUrl: '/auth/jira/oauth?mode=new'
        }))
      }
      res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/`)
    }

    // LIN-3124 PR3 (D2a phase B): the converter REPLACES persistRefresh for a
    // new binding — a direct putByConnection of this login's own grant, so the
    // legacy key is never written and a co-resident legacy site keeps its own
    // grant (no gate needed on this seam). The fallback is today's writes.
    const convert = (accountId, workspace, prior) => convertToConnectionBacked({
      connectionStore, ownerCredentialStore, session: req.session, accountId,
      workspaceId: workspace.id, provider: 'jira', scope: site.url, credentials, refreshToken, prior,
    })

    // Returning user, same session: the container already exists, so this is a
    // binding add — no regenerate (the session is already theirs, and wiping it
    // would drop the workspaces we are adding to).
    //
    // LIN-3382: the key comes from the one resolver, which runs BEFORE
    // regenerate / upsertWorkspace / establishAccount / convert / persistRefresh
    // (it reads the CURRENT session workspaces, which regenerate() wipes), so a
    // refusal (another account holds the site's key) or a resolver failure
    // writes nothing. Both exits drop the pending pick, like every other Jira
    // exit that answers instead of reaching `finish()` (`abandonPendingPick`). `source ===
    // 'session'` means the container is already live under exactly the key the
    // rule derives; a live container under any other name is not kept (it is
    // re-derived and re-created below).
    //
    // LIN-3334 (R1): a returning user picking a second Jira site on the existing
    // `jira:<accountId>` container is refused with the plain message, before
    // anything below and before the durable refresh-token write. It runs on the
    // live container whatever its key, because the Jira key now names the site:
    // a second site would otherwise derive a different key and re-create the
    // container instead of being refused. Same-site re-link is allowed.
    const live = (req.session.workspaces || []).find(w => w.id === workspaceId)
    if (live && refuseSecondJiraSource(req, res, provider, live, site.url)) return
    const resolved = await resolveKeyOrRespond({
      resolve: resolveWorkspaceUrlKey, res, renderPage: renderErrorPage, arm: 'jira',
      retry: { action: 'Try again', actionUrl: '/auth/jira/oauth?mode=new' },
      beforeRespond: () => abandonPendingPick(req),
      request: {
        arm: 'jira', provider: 'jira', scope: site.url, workspaceId,
        ids: { cloudId: site.cloudId },
        session: req.session, identity: { provider: 'jira', scope: String(myself.accountId) }
      }
    })
    if (!resolved) return
    const existing = resolved.source === 'session' ? live : null
    if (existing) {
      const established = await establishAccount(
        req.session, accountStore, accountWorkspaceStore, 'jira', myself.accountId,
        { email: myself.emailAddress, displayName: myself.displayName }, existing.id,
        { name: myself.displayName ?? null }
      )
      if (!established.ok) {
        // The one 409 that runs no regenerate — the session, and the pending
        // pick in it, both survive this exit unless dropped here.
        abandonPendingPick(req)
        // LIN-4704: the shared responder, as on the add-source arm above; the offer carries a detached copy of
        // the live container with this binding linked, so nothing reaches the session before confirm.
        return respondToAccountConflict({
          req, res, established, refreshToken, mode: 'new', returnUrlKey: existing.urlKey,
          workspace: linkedCopyForMergeOffer(existing, 'jira', site.url, credentials),
          identityLabel: 'Jira', provider: 'jira',
          reauthUrl: await reproofUrlForAccount(accountStore, req.session.accountId, '/auth/jira/oauth?mode=new'),
        })
      }
      // LIN-3700: record {urlKey -> id, provider} in the registry, best-effort, straight after the refusal blocks and before the bind is persisted (see lib/workspace-registry.js).
      await recordWorkspace(workspaceStore, existing)

      const priorBinding = bindingShapeAt(existing, 'jira', site.url)
      linkProvider(existing, 'jira', site.url, credentials)
      req.session.activeWorkspaceId = existing.id
      const conversion = await convert(established.accountId, existing, priorBinding)
      if (!conversion.connectionBacked) {
        // LIN-3127 (#9a): direct Connection write beside persistRefresh — the
        // `existing` workspace object is already in scope (never the closure, N1).
        if (connectionStore) await writeConnection(connectionStore, established.accountId, existing, 'jira', site.url)
        await persistRefresh(established.accountId, existing.urlKey)
      }
      return finish(existing, conversion)
    }

    const workspace = {
      id: workspaceId,
      name: site.name || site.url,
      urlKey: resolved.urlKey,
      addedAt: Date.now(),
      // Stamp the real expiry explicitly so the workspace is never momentarily
      // marked never-expires; linkProvider's active-binding mirror overwrites it
      // with the same value (mirrors github-auth.js's identical note).
      tokenExpiresAt: credentials.tokenExpiresAt,
    }
    linkProvider(workspace, 'jira', site.url, credentials)

    const existingWorkspaces = req.session.workspaces || []
    // LIN-2267 (class fix of LIN-2233's L2.1): carry session.accountId and its
    // freshness stamp across regenerate() exactly as existingWorkspaces already
    // is. Without this, a NEW Jira identity arriving while a different account
    // was live in the pre-regenerate session always took the mint branch
    // instead of the link/conflict branch below, because session.accountId was
    // gone by the time establishAccount ran — mirrors the fix applied to
    // routes/auth.js's Linear callback.
    const existingAccountId = req.session.accountId
    const existingIdentityAuthenticatedAt = req.session.identityAuthenticatedAt
    // LIN-4701: the session's lost list carries only across a regenerate that keeps the account (lib/workspace.js).
    const existingLost = lostWorkspacesToCarry(req.session)
    // Awaited for the same reason github-auth.js awaits it: regenerate() does
    // not await its own callback, so without this the handler could resolve
    // before the async account/preference work inside it finished.
    //
    // The try/catch around the CALL (not just inside the callback) is the
    // LIN-761 lesson applied here: a throw that escapes an async callback
    // outside Express's middleware chain reaches no error handler and no
    // response is ever written, so the request hangs until the platform kills it
    // at 30s. A synchronous throw from `regenerate` itself has exactly that
    // shape, and it is strictly better to answer 500 than to hang.
    try {
      await new Promise((resolve, reject) => {
        try {
          req.session.regenerate(async (regenerateErr) => {
        try {
              if (regenerateErr) {
                console.error('Jira session regeneration error:', regenerateErr)
                return res.status(500).send(renderErrorPage('Session Error', 'Could not create a secure session. Please try again.', {
                  action: 'Go to homepage', actionUrl: '/'
                }))
              }
              req.session.workspaces = existingWorkspaces
              carryLostWorkspaces(req.session, existingLost)
              // LIN-2267: restore the carried accountId/freshness stamp BEFORE
              // establishAccount runs below, so a returning identity (or a
              // brand-new one arriving while this account is live) resolves
              // against the account that was actually live pre-regenerate,
              // not against nothing.
              req.session.accountId = existingAccountId
              req.session.identityAuthenticatedAt = existingIdentityAuthenticatedAt

              // LIN-2267 (review F2): snapshot BEFORE upsertWorkspace, so a
              // conflict return can restore it — mirrors routes/auth.js:348.
              const workspacesBeforeLogin = req.session.workspaces ? [...req.session.workspaces] : []
              try {
                upsertWorkspace(req.session, workspace)
              } catch (limitError) {
                return res.status(400).send(renderErrorPage('Workspace Limit Reached', 'You have reached the maximum number of connected workspaces. Please remove one before adding another.', {
                  action: 'Go to dashboard', actionUrl: '/'
                }))
              }

              const established = await establishAccount(
                req.session, accountStore, accountWorkspaceStore, 'jira', myself.accountId,
                { email: myself.emailAddress, displayName: myself.displayName }, workspace.id,
                { name: myself.displayName ?? null }
              )
              if (!established.ok) {
                // LIN-2304: route this conflict through the shared merge-offer
                // seam instead of the old dead-end 409 — a MERGEABLE conflict
                // (established.conflict present) needs session.accountId to
                // survive as canonicalAccountId, so the identity-clear below
                // is conditional on `!established.conflict` (inside
                // respondToAccountConflict's non-mergeable arm), not
                // unconditional as it was before. Restoring
                // session.workspaces to its pre-login snapshot stays
                // unconditional and at the call site (LIN-2267 F2). The
                // closure-scope `refreshToken` (this login's arriving OAuth
                // refresh token) is threaded through so a confirmed merge
                // durably persists it exactly as persistRefresh would have on
                // the non-conflict path.
                req.session.workspaces = workspacesBeforeLogin
                return await respondToAccountConflict({
                  req, res, established, workspace, refreshToken, mode: 'new', returnUrlKey: workspace.urlKey,
                  identityLabel: 'Jira', reauthUrl: await reproofUrlForAccount(accountStore, req.session.accountId, '/auth/jira/oauth?mode=new'), provider: 'jira'
                })
              }

              // LIN-3700: record {urlKey -> id, provider} in the registry, best-effort, straight after the refusal blocks and before the bind is persisted (see lib/workspace-registry.js).
              await recordWorkspace(workspaceStore, workspace)

              // Strictly after established.accountId is populated (LIN-1353 S9).
              if (userPreferencesStore) {
                const savedPrefs = await userPreferencesStore.getUserPreferences(established.accountId)
                applyUserPreferencesToSession(req.session, savedPrefs)
              }

              // LIN-3127 (#9b): direct Connection write beside persistRefresh,
              // after the conflict check resolved ok. `workspace` is already in
              // scope here (declared for the fresh container above, N1) — not
              // routed through the closure.
              const conversion = await convert(established.accountId, workspace, bindingShapeAt(workspacesBeforeLogin.find(w => w.id === workspace.id), 'jira', site.url))
              if (!conversion.connectionBacked) {
                if (connectionStore) await writeConnection(connectionStore, established.accountId, workspace, 'jira', site.url)
                await persistRefresh(established.accountId, workspace.urlKey)
              }

              req.session.activeWorkspaceId = workspace.id
              await finish(workspace, conversion)
            } catch (err) {
              console.error('Jira post-regenerate callback error:', err)
              if (!res.headersSent) {
                res.status(500).send(renderErrorPage('Something Went Wrong', 'Could not complete your Jira sign-in. Please try again.', {
                  action: 'Go to homepage', actionUrl: '/'
                }))
              }
            } finally {
              resolve()
            }
          })
        } catch (regenerateThrow) {
          reject(regenerateThrow)
        }
      })
    } catch (err) {
      console.error('Jira session regenerate threw:', err)
      if (!res.headersSent) {
        res.status(500).send(renderErrorPage('Session Error', 'Could not create a secure session. Please try again.', {
          action: 'Go to homepage', actionUrl: '/'
        }))
      }
    }
  }

  return router
}
