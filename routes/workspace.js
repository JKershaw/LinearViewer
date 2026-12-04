/**
 * Workspace management routes.
 * Handles creating local workspaces and removing workspaces.
 */
import { Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { randomUUID } from 'node:crypto'
import { removeWorkspace, removingEndsSession, upsertWorkspace, saveSession, getActiveWorkspace, getWorkspaceByUrlKey, validateWorkspaceUrlKey, linkProvider } from '../lib/workspace.js'
import { establishAccount, clearUnresolvableAccountSession } from '../lib/account-session.js'
import { recordWorkspace } from '../lib/workspace-registry.js'
import { evictWorkspaceTokenPair } from '../lib/workspace-token-cache.js'
import { releaseConnectionCredential } from '../lib/connection-lifecycle.js'
import { resolveKeyOrRespond } from '../lib/workspace-urlkey.js'
import { renderErrorPage } from '../lib/render-pages.js'
import { starterSeed } from '../lib/starter-seed.js'
import { isTestMode } from '../lib/deployment-mode.js'
import { verifyFormNonce, formNonceSecret, WORKSPACE_NEW_NONCE_PURPOSE } from '../lib/form-nonce.js'
import { crossSiteRefusalReason } from '../lib/cross-site-post.js'

/** LIN-4687: workspaces one address may create in an hour. */
export const WORKSPACE_CREATIONS_PER_HOUR = 5

/**
 * LIN-4687: the per-address limiter on `POST /workspace/new`, the same shape as
 * `createEmailSendLimiter` (routes/email-auth.js). Keyed by the address as
 * `trust proxy` 1 reports it (`server.js`); an IPv6 address counts by its /64,
 * through the library's v8 key helper, so one host's addresses are one key. The
 * budget is per process, as for email sends. `skip` defaults to the one
 * test-relaxation predicate (`isTestMode`, lib/deployment-mode.js, LIN-4679),
 * read per request.
 */
export function createWorkspaceCreationLimiter({ skip = () => isTestMode() } = {}) {
  return rateLimit({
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
  })
}
export const workspaceCreationLimiter = createWorkspaceCreationLimiter()

/**
 * LIN-4687: the least time between rendering the form and posting it. A person
 * takes longer; a script posting a nonce the instant it fetched one does not.
 * 0 in test mode (`isTestMode`, LIN-4679), as for the email send's form age.
 */
export const WORKSPACE_NEW_MIN_FORM_MS = 1000
const defaultMinFormMs = () => (isTestMode() ? 0 : WORKSPACE_NEW_MIN_FORM_MS)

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
 * Create workspace management routes.
 * @param {Object} [deps]
 * @param {import('../lib/local-store.js').LocalStore} [deps.localStore] - Local provider store, used to seed starter content for new local workspaces.
 * @param {import('../lib/account-store.js').AccountStore} [deps.accountStore] - LIN-1329: find-or-create the durable account for a new local workspace.
 * @param {import('../lib/account-workspace-store.js').AccountWorkspaceStore} [deps.accountWorkspaceStore] - LIN-1329: bind the account to the workspace.
 * @param {(key: string) => void} [deps.evictWorkspaceToken] - LIN-1507: evicts a resolved-token cache entry by its pre-computed key (see `workspaceTokenCacheKey`).
 * @param {import('../lib/owner-credential-store.js').OwnerCredentialStore} [deps.ownerCredentialStore] - LIN-1523: durable owner-credential store. Deleted alongside the LIN-1507 cache eviction on disconnect — a cache is not a grant, but a disconnected workspace's durable credential must not outlive the disconnect either.
 * @param {import('../lib/workspace-store.js').WorkspaceStore} [deps.workspaceStore] - LIN-3700: write-only urlKey registry. No default: absent is a logged skip.
 * @param {function(Object): Promise<Object>} [deps.resolveWorkspaceUrlKey] - LIN-3382: the one urlKey resolver (lib/workspace-urlkey.js). NO default: `POST /workspace/new` fails closed (503 retry page, nothing written) without it.
 * @param {Function} [deps.creationLimiter] - LIN-4687: the per-address limiter; defaults to the module-scope {@link workspaceCreationLimiter} (one process-global budget).
 * @param {string} [deps.nonceSecret] - LIN-4687: the form-nonce secret; defaults to the session secret (lib/form-nonce.js `formNonceSecret`), read per request.
 * @param {() => number} [deps.now] - LIN-4687: clock for nonce ages (tests).
 * @param {number} [deps.minFormMs] - LIN-4687: least form age; defaults to {@link WORKSPACE_NEW_MIN_FORM_MS}, 0 in test mode, read per request.
 * @param {function({urlKey: string, workspaceId: string, accountId: string}): Promise<Object>} [deps.revokeWorkspaceArtifacts] - LIN-3421: `createWorkspaceRemovalRevoker(...).revoke`. Revokes the removing account's own proxy tokens, dispatch tokens and `/t/` links for the key, beside each `deleteAll`. Absent = nothing extra revoked (like `ownerCredentialStore`).
 * @returns {Router} Express router
 */
export function createWorkspaceRoutes({ localStore, accountStore, accountWorkspaceStore, evictWorkspaceToken, ownerCredentialStore, connectionStore, resolveWorkspaceUrlKey, revokeWorkspaceArtifacts, workspaceStore, creationLimiter = workspaceCreationLimiter, nonceSecret, now = Date.now, minFormMs } = {}) {
  const router = Router()

  // LIN-4687: the checks before a create, cheapest first, each before anything
  // is read or written. A refusal touches neither the session nor a store, so
  // with `saveUninitialized:false` it saves no session row and sets no cookie.
  // The limiter runs last, so a cross-site or bad-nonce flood spends none of an
  // address's budget (and costs one header read or one HMAC).
  function refuseCrossSite(req, res, next) {
    if (crossSiteRefusalReason(req)) return refuseCreate(res, 'cross-site')
    next()
  }
  function requireFormNonce(req, res, next) {
    const verdict = verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, req.body?.nonce, {
      secret: nonceSecret ?? formNonceSecret(),
      now: now(),
    })
    if (!verdict.ok) return refuseCreate(res, `nonce-${verdict.reason}`)
    if (verdict.ageMs < (minFormMs ?? defaultMinFormMs())) return refuseCreate(res, 'nonce-too-fast')
    next()
  }

  /**
   * Create a new local-provider workspace (non-OAuth bootstrap).
   *
   * Local has no credential exchange, so this lives here alongside the other
   * non-OAuth session lifecycle route (`/workspace/:urlKey/remove`) rather than
   * in a provider auth router. Builds the known local session shape (mirror of
   * the E2E harness: token === urlKey, never-expiring), seeds a minimal starter
   * project so the workspace is usable, sets it active, and redirects in.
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
      retry: { action: 'Try again', actionUrl: '/' },
      request: { arm: 'local', provider: 'local', ids: { name }, session: req.session }
    })
    if (!resolved) return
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

    try {
      upsertWorkspace(req.session, workspace)
    } catch (err) {
      // MAX_WORKSPACES reached
      return res.status(400).send(renderErrorPage('Bad Request', err.message))
    }
    req.session.activeWorkspaceId = workspace.id

    // LIN-1329 (Phase C): establish the durable account for this identity —
    // the single seam every sign-in path converges on. Local has no human
    // credential to identify by (Q6), so the identity scope is the urlKey
    // itself: freshly random per create, so it can never false-conflict
    // across two humans the way a shared resource address would.
    const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'local', urlKey, {}, workspace.id)
    if (!established.ok) {
      if (!established.conflict) clearUnresolvableAccountSession(req.session)
      return res.status(500).send(renderErrorPage('Server Error', 'Could not set up your workspace account. Please try again.'))
    }

    // LIN-3700: registry write (best-effort, write-only; lib/workspace-registry.js).
    // Before the local seed below, after the establishAccount refusal above.
    await recordWorkspace(workspaceStore, workspace)

    if (localStore) {
      await localStore.seed(urlKey, starterSeed(urlKey))
    }

    await saveSession(req.session)
    res.redirect(`/workspace/${encodeURIComponent(urlKey)}/`)
  })

  /**
   * Remove a workspace.
   * POST for safety. If only one workspace, logs out entirely.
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

    // If only one workspace, just logout entirely
    if (removingEndsSession(req.session.workspaces)) {
      // LIN-1507: same treatment as /logout — capture accountId + workspaces
      // BEFORE destroy() destroys the session data.
      const accountId = req.session.accountId
      const workspaces = req.session.workspaces || []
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
      }
      return req.session.destroy(() => res.redirect('/'))
    }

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

    removeWorkspace(req.session, workspace.id)
    await saveSession(req.session)

    // Redirect to the remaining active workspace's URL
    const activeWorkspace = getActiveWorkspace(req.session)
    if (activeWorkspace) {
      res.redirect(`/workspace/${encodeURIComponent(activeWorkspace.urlKey)}/`)
    } else {
      res.redirect('/')
    }
  })

  return router
}
