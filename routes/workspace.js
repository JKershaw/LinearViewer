// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Workspace management routes.
 * Handles creating local workspaces and removing workspaces.
 */
import { Router } from 'express'
import { ipKeyGenerator } from 'express-rate-limit'
import { randomUUID } from 'node:crypto'
import { removeWorkspace, removingEndsSession, upsertWorkspace, saveSession, getActiveWorkspace, getWorkspaceByUrlKey, validateWorkspaceUrlKey, linkProvider } from '../lib/workspace.js'
import { accountKeepsSessionWithoutWorkspaces } from '../lib/account-workspace-restore.js'
import { establishAccount, clearUnresolvableAccountSession } from '../lib/account-session.js'
import { respondEmailFirst } from '../lib/account-conflict.js'
import { isEmailFirstRefusal } from '../lib/sign-in-policy.js'
import { recordWorkspace } from '../lib/workspace-registry.js'
import { evictWorkspaceTokenPair } from '../lib/workspace-token-cache.js'
import { releaseConnectionCredential } from '../lib/connection-lifecycle.js'
import { resolveKeyOrRespond, URLKEY_RETRY_TITLE, URLKEY_RETRY_MESSAGE } from '../lib/workspace-urlkey.js'
import { renderErrorPage } from '../lib/render-pages.js'
import { starterSeed } from '../lib/starter-seed.js'
import { isTestMode } from '../lib/deployment-mode.js'
import { verifyFormNonce, formNonceSecret, WORKSPACE_NEW_NONCE_PURPOSE } from '../lib/form-nonce.js'
import { isCrossSiteRequest } from '../lib/post-only-routes.js'
import { sharedRateLimit } from '../lib/rate-limit-store.js'

/** LIN-4687: workspaces one address may create in an hour. */
export const WORKSPACE_CREATIONS_PER_HOUR = 5

// The retry page's way back, for both 503s before a create (the urlKey resolver and the limiter's store).
const CREATE_RETRY = { action: 'Try again', actionUrl: '/' }

/**
 * LIN-4687: the per-address limiter on `POST /workspace/new`, the same shape as
 * `createEmailSendLimiter` (routes/email-auth.js). Keyed by the address as
 * `trust proxy` reports it (`PROXY_HOPS` in lib/client-address.js, set by
 * `server.js`); an IPv6 address counts by its /64, through the library's v8 key
 * helper, so one host's addresses are one key. The count lives in `store`, a
 * {@link SharedRateLimitStore} (lib/rate-limit-store.js), so it survives a
 * restart and holds across instances. A missing or per-process store is
 * refused at build time.
 * If the store cannot be reached the route fails closed with the 503 retry
 * page, writing nothing. `skip` defaults to the one test-relaxation predicate
 * (`isTestMode`, lib/deployment-mode.js, LIN-4679), read per request.
 * @param {{ store: import('../lib/rate-limit-store.js').SharedRateLimitStore, skip?: (req: import('express').Request) => boolean }} options
 * @returns {import('express').RequestHandler}
 */
export function createWorkspaceCreationLimiter({ store, skip = () => isTestMode() } = {}) {
  return sharedRateLimit({
    windowMs: 60 * 60 * 1000,
    limit: WORKSPACE_CREATIONS_PER_HOUR,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip, 64),
    message: 'Too many workspaces created from this address, please try again later',
    // The reason only, never the address.
    handler: (req, res, next, options) => {
      console.warn('[workspace-new] refused: per-ip-limit')
      res.status(options.statusCode).type('text/plain').send(options.message)
    },
    skip,
    store,
  }, {
    name: 'workspace-new',
    onStoreError: (req, res) => {
      res.set('Cache-Control', 'no-store')
      res.status(503).send(renderErrorPage(URLKEY_RETRY_TITLE, URLKEY_RETRY_MESSAGE, CREATE_RETRY))
    },
  })
}

// LIN-4687: no least-form-age ("too fast") check, unlike the email send. The
// rail and band forms are one button, so a person can submit within a second
// of the render, and instances' clocks can differ by more than that; either
// would refuse a real visitor, and the limiter already bounds a script.

// One page for every refusal before the create: it does not say which check
// failed (the log does), and it offers the way back to a fresh form.
function refuseCreate(res, reason) {
  console.warn(`[workspace-new] refused: ${reason}`)
  res.set('Cache-Control', 'no-store')
  return res.status(403).send(renderErrorPage(
    'Please try again',
    'This form has expired or was sent from another site, so no workspace was made. Reload the page and try again.',
    { action: 'Back to Harbour', actionUrl: '/', testId: 'workspace-new-refused' }
  ))
}

/**
 * Add a new local-provider workspace to a session, under a urlKey the one resolver already minted (LIN-3382), and
 * bind it to the session's account. The body of `POST /workspace/new`, pulled out (LIN-4613) so the route and the
 * local sign-in (lib/local-sign-in.js, a Harbour's first workspace on its own machine) make a local workspace through
 * the same code instead of two copies. It does not save the session or answer: the caller does both.
 *
 * Builds the known local session shape (mirror of the E2E harness: token === urlKey, never-expiring), sets it active,
 * establishes the account, writes the registry row and seeds a minimal starter project so the workspace is usable.
 *
 * @param {Object} session - req.session
 * @param {{name: string, resolved: {urlKey: string}}} what - `resolved` is the one resolver's result, never a key from elsewhere
 * @param {{accountStore: Object, accountWorkspaceStore: Object, workspaceStore?: Object, localStore?: Object}} deps
 * @returns {Promise<{ok: true, workspace: Object}|{ok: false, established: Object}>} on `ok: false` the account seam
 *   refused: under the email-only policy the session is put back as it was; otherwise the caller decides
 *   (`clearUnresolvableAccountSession` unless it is a conflict) as the route always has.
 */
export async function addLocalWorkspace(session, { name, resolved }, { accountStore, accountWorkspaceStore, workspaceStore, localStore } = {}) {
  const urlKey = resolved.urlKey
  // Local is the non-OAuth credential-acquisition strategy: its credential is
  // the urlKey used as a store-partition key, acquired synchronously (no
  // redirect), so it converges on the SAME linkProvider seam as OAuth login
  // and PAT (LIN-562) rather than hand-assembling the credential shape. The
  // scope IS the urlKey (the partition); token === partition, never-expiring.
  // linkProvider writes the legacy scalar mirror (provider/credentials/
  // accessToken/tokenExpiresAt) so the existing local readers stay green.
  const workspace = {
    id: randomUUID(),
    name,
    urlKey: resolved.urlKey,
    addedAt: Date.now(),
  }
  linkProvider(workspace, 'local', urlKey, {
    token: urlKey,
    tokenExpiresAt: Number.MAX_SAFE_INTEGER, // keeps token-refresh from firing for local
  })

  // LIN-4701 (D4): a local entry never counts against the cap (countsAgainstCap, lib/workspace.js: the account can
  // rebuild it), so this add cannot hit MAX_WORKSPACES; tests/unit/workspace-new-route.test.js witnesses it at the cap.
  // LIN-4702: what the session held before this add, put back if the email-only policy refuses below.
  const workspacesBeforeAdd = session.workspaces ? [...session.workspaces] : undefined
  const activeBeforeAdd = session.activeWorkspaceId
  upsertWorkspace(session, workspace)
  session.activeWorkspaceId = workspace.id

  // LIN-1329 (Phase C): establish the durable account for this identity —
  // the single seam every sign-in path converges on. Local has no human
  // credential to identify by (Q6), so the identity scope is the urlKey
  // itself: freshly random per create, so it can never false-conflict
  // across two humans the way a shared resource address would.
  const established = await establishAccount(session, accountStore, accountWorkspaceStore, 'local', urlKey, {}, workspace.id)
  if (!established.ok) {
    // LIN-4702: under the email-only policy a session with no account cannot make one here (a local identity is
    // a way in that is not email). The signed-out gate (lib/public-routes.js) already sends such a session,
    // including one that holds workspaces but no account, to /auth/email before this handler runs. This branch only
    // backs the gate up, should it be bypassed. Nothing durable was written yet, and the new entry leaves the
    // session, or it would open the workspace with no account behind it.
    if (isEmailFirstRefusal(established)) {
      if (workspacesBeforeAdd === undefined) delete session.workspaces
      else session.workspaces = workspacesBeforeAdd
      if (activeBeforeAdd === undefined) delete session.activeWorkspaceId
      else session.activeWorkspaceId = activeBeforeAdd
    }
    return { ok: false, established }
  }

  // LIN-3700: registry write (best-effort; lib/workspace-registry.js).
  // Before the local seed below, after the establishAccount refusal above.
  await recordWorkspace(workspaceStore, workspace)

  if (localStore) {
    await localStore.seed(urlKey, starterSeed(urlKey))
  }
  return { ok: true, workspace }
}

/**
 * Create workspace management routes.
 * @param {Object} [deps]
 * @param {import('../lib/local-store.js').LocalStore} [deps.localStore] - Local provider store, used to seed starter content for new local workspaces.
 * @param {import('../lib/account-store.js').AccountStore} [deps.accountStore] - LIN-1329: find-or-create the durable account for a new local workspace. LIN-4700: resolves the remover's merge group for the removal mark.
 * @param {import('../lib/account-workspace-store.js').AccountWorkspaceStore} [deps.accountWorkspaceStore] - LIN-1329: bind the account to the workspace. LIN-4700: mark its edge removed on `/workspace/:urlKey/remove`; absent = no mark.
 * @param {(key: string) => void} [deps.evictWorkspaceToken] - LIN-1507: evicts a resolved-token cache entry by its pre-computed key (see `workspaceTokenCacheKey`).
 * @param {import('../lib/owner-credential-store.js').OwnerCredentialStore} [deps.ownerCredentialStore] - LIN-1523: durable owner-credential store. Deleted alongside the LIN-1507 cache eviction on disconnect — a cache is not a grant, but a disconnected workspace's durable credential must not outlive the disconnect either.
 * @param {import('../lib/workspace-store.js').WorkspaceStore} [deps.workspaceStore] - LIN-3700: the urlKey registry (best-effort write). No default: absent is a logged skip.
 * @param {function(Object): Promise<Object>} [deps.resolveWorkspaceUrlKey] - LIN-3382: the one urlKey resolver (lib/workspace-urlkey.js). NO default: `POST /workspace/new` fails closed (503 retry page, nothing written) without it.
 * @param {Function} deps.creationLimiter - LIN-4687: the per-address limiter, {@link createWorkspaceCreationLimiter} over the shared store. Required, with no default: an in-memory default would count per process.
 * @param {string} [deps.nonceSecret] - LIN-4687: the form-nonce secret; defaults to the session secret `server.js` installs at boot (lib/form-nonce.js `formNonceSecret`), read per request.
 * @param {() => number} [deps.now] - LIN-4687: clock for nonce ages (tests).
 * @param {function({urlKey: string, workspaceId: string, accountId: string}): Promise<Object>} [deps.revokeWorkspaceArtifacts] - LIN-3421: `createWorkspaceRemovalRevoker(...).revoke`. Revokes the removing account's own proxy tokens, dispatch tokens and `/t/` links for the key, beside each `deleteAll`. Absent = nothing extra revoked (like `ownerCredentialStore`).
 * @returns {Router} Express router
 */
export function createWorkspaceRoutes({ localStore, accountStore, accountWorkspaceStore, evictWorkspaceToken, ownerCredentialStore, connectionStore, resolveWorkspaceUrlKey, revokeWorkspaceArtifacts, workspaceStore, creationLimiter, nonceSecret, now = Date.now } = {}) {
  if (typeof creationLimiter !== 'function') {
    throw new Error('createWorkspaceRoutes needs a creationLimiter (createWorkspaceCreationLimiter over the shared store, LIN-4687)')
  }
  const router = Router()

  // LIN-4687: the checks before a create, cheapest first, each before anything
  // is read or written. A refusal touches neither the session nor a store, so
  // with `saveUninitialized:false` it saves no session row and sets no cookie.
  // The limiter runs last, so a cross-site or bad-nonce flood spends none of an
  // address's budget (and costs one header read or one HMAC).
  // The cross-site test is LIN-4682's, the one the session-changing routes use
  // (lib/post-only-routes.js): only `Sec-Fetch-Site: same-origin` passes, else
  // an `Origin` naming this server; neither header passes.
  function refuseCrossSite(req, res, next) {
    if (isCrossSiteRequest(req)) return refuseCreate(res, 'cross-site')
    next()
  }
  function requireFormNonce(req, res, next) {
    const verdict = verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, req.body?.nonce, {
      secret: nonceSecret ?? formNonceSecret(),
      now: now(),
    })
    if (!verdict.ok) return refuseCreate(res, `nonce-${verdict.reason}`)
    next()
  }

  /**
   * Create a new local-provider workspace (non-OAuth bootstrap).
   *
   * Local has no credential exchange, so this lives here alongside the other
   * non-OAuth session lifecycle route (`/workspace/:urlKey/remove`) rather than
   * in a provider auth router. The add itself (the local session shape, the
   * account, the registry row, the starter seed) is `addLocalWorkspace` above,
   * shared with the local sign-in (LIN-4613); this handler resolves the key,
   * answers a refusal, saves the session and redirects in.
   *
   * LIN-4687: only a same-origin POST carrying a valid form nonce reaches the
   * per-address limiter, and only within its budget the handler.
   */
  router.post('/workspace/new', refuseCrossSite, requireFormNonce, creationLimiter, async (req, res) => {
    const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    const name = rawName || 'Local Workspace'

    // urlKey is BOTH the session workspace key AND the LocalStore partition
    // scope, so it must be globally unique — reusing a key would merge the seed
    // into another workspace's data. LIN-3382: the resolver mints `<slug>-<8 hex>`
    // and re-rolls while the key is live in this session OR has any durable
    // holder, so a random collision with another account's key can never land
    // here. It runs before the first session write.
    const resolved = await resolveKeyOrRespond({
      resolve: resolveWorkspaceUrlKey, res, renderPage: renderErrorPage, arm: 'local',
      retry: CREATE_RETRY,
      request: { arm: 'local', provider: 'local', ids: { name }, session: req.session }
    })
    if (!resolved) return
    const urlKey = resolved.urlKey

    const added = await addLocalWorkspace(req.session, { name, resolved }, { accountStore, accountWorkspaceStore, workspaceStore, localStore })
    if (!added.ok) {
      if (isEmailFirstRefusal(added.established)) return respondEmailFirst(res, 'local')
      if (!added.established.conflict) clearUnresolvableAccountSession(req.session)
      return res.status(500).send(renderErrorPage('Server Error', 'Could not set up your workspace account. Please try again.'))
    }

    await saveSession(req.session)
    res.redirect(`/workspace/${encodeURIComponent(urlKey)}/`)
  })

  /**
   * LIN-4700 (D2 of plan-38a81de8): record the person's removal on the account-workspace edge, for every account in
   * their merge group (`markRemovedForGroup`, lib/account-workspace-store.js), so the account knows what was removed
   * and the restore (LIN-4701) does not bring it back. Runs before any teardown on both arms: a failed mark answers a
   * retry page with nothing torn down, rather than a half-removed workspace whose edge still reads live (for GitHub,
   * whose Connection is never released, that edge would restore it). A session with no account (legacy, PAT) has no
   * edge to mark.
   * @returns {Promise<boolean>} false when the mark failed and the 500 page was sent
   */
  async function markRemovedOrRespond(req, res, workspaces) {
    const accountId = req.session.accountId
    if (!accountWorkspaceStore || !accountId) return true
    try {
      for (const held of workspaces) {
        await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId, workspaceId: held.id })
      }
      return true
    } catch (err) {
      console.error(`[workspace-remove] could not record the removal on the account-workspace edge: ${err.message}`)
      res.status(500).send(renderErrorPage('Server Error', 'Could not remove the workspace. Nothing was changed; please try again.'))
      return false
    }
  }

  /**
   * Remove a workspace.
   * POST for safety. If only one workspace, logs out entirely, unless the account has an email identity (LIN-4701,
   * D10): then the session stays, with no workspace, and lands on /account.
   */
  router.post('/workspace/:urlKey/remove', async (req, res) => {
    if (!validateWorkspaceUrlKey(req.params.urlKey)) {
      return res.status(400).send(renderErrorPage('Bad Request', 'Invalid workspace ID'))
    }

    // LIN-4640: the named workspace must be one this session holds, on BOTH branches. The
    // last-workspace branch below used to run before this lookup, so with one workspace in the
    // session any key at all (another account's, or one nobody holds) tore down the caller's own
    // workspace: its durable credential, tokens and /t/ links, then the session. The signed-out
    // route census (tests/unit/lin-4640-signed-out-route-census.test.js) found it.
    const workspace = getWorkspaceByUrlKey(req.session, req.params.urlKey)
    if (!workspace) {
      return res.status(404).send(renderErrorPage('Not Found', 'Workspace not found'))
    }

    // If only one workspace, just logout entirely. LIN-4701 (D10): unless the account has an email identity, which
    // stays signed in with no workspace: then this is the ordinary arm below, and the person lands on /account.
    const keepsAccount = await accountKeepsSessionWithoutWorkspaces(accountStore, req.session.accountId)
    if (removingEndsSession(req.session.workspaces, { keepsAccount })) {
      // LIN-1507: same treatment as /logout — capture accountId + workspaces
      // BEFORE destroy() destroys the session data.
      const accountId = req.session.accountId
      const workspaces = req.session.workspaces || []
      if (!await markRemovedOrRespond(req, res, workspaces)) return
      for (const held of workspaces) {
        evictWorkspaceTokenPair(evictWorkspaceToken, held.urlKey, accountId)
        // LIN-1523: this IS a disconnect (unlike /logout) — the durable
        // credential must not outlive it, or a proxy token keeps resolving
        // indefinitely against a workspace the user believes is gone.
        // LIN-1887 N2: whole-workspace teardown, so EVERY provider partition
        // goes — a single-partition delete would orphan the others.
        if (ownerCredentialStore) await ownerCredentialStore.deleteAll(accountId, held.urlKey)
        // LIN-3421: the proxy tokens, dispatch tokens and /t/ links this account
        // made for the workspace die with it (its own rows only).
        if (revokeWorkspaceArtifacts) await revokeWorkspaceArtifacts({ urlKey: held.urlKey, workspaceId: held.id, accountId })
        // LIN-3124 PR2 (D4, whole-workspace removal): last-referent per
        // connection-backed binding. Inert for a legacy workspace.
        await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace: held, mode: 'remove', evict: (urlKey) => evictWorkspaceTokenPair(evictWorkspaceToken, urlKey, accountId) })
        // LIN-4700: this arm drops through removeWorkspace too, with its cause, like every drop (the census in
        // tests/unit/lin-4700-remove-workspace-cause-census.test.js), even though destroy() follows.
        removeWorkspace(req.session, held.id, 'removed')
      }
      return req.session.destroy(() => res.redirect('/'))
    }

    if (!await markRemovedOrRespond(req, res, [workspace])) return

    // LIN-1507: the session survives this removal (unlike the branch above),
    // so evict just this one workspace's cache entries rather than treating
    // it as a destroy.
    evictWorkspaceTokenPair(evictWorkspaceToken, workspace.urlKey, req.session.accountId)
    // LIN-1523: durable delete alongside the cache eviction — see the note above.
    // LIN-1887 N2: whole-workspace teardown → every provider partition.
    if (ownerCredentialStore) await ownerCredentialStore.deleteAll(req.session.accountId, workspace.urlKey)
    // LIN-3421: see the note in the branch above.
    if (revokeWorkspaceArtifacts) await revokeWorkspaceArtifacts({ urlKey: workspace.urlKey, workspaceId: workspace.id, accountId: req.session.accountId })
    // LIN-3124 PR2 (D4, whole-workspace removal).
    await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace, mode: 'remove', evict: (urlKey) => evictWorkspaceTokenPair(evictWorkspaceToken, urlKey, req.session.accountId) })

    removeWorkspace(req.session, workspace.id, 'removed')
    await saveSession(req.session)

    // Redirect to the remaining active workspace's URL, or (LIN-4701, an email account that removed its last one)
    // to the account page.
    const activeWorkspace = getActiveWorkspace(req.session)
    if (activeWorkspace) {
      res.redirect(`/workspace/${encodeURIComponent(activeWorkspace.urlKey)}/`)
    } else {
      res.redirect(req.session.accountId ? '/account' : '/')
    }
  })

  return router
}
