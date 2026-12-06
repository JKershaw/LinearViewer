// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * OAuth PKCE authentication routes for OpenRouter.
 * Implements PKCE flow:
 * 1a. /auth/openrouter - (LIN-2412) Renders the consent interstitial (a real
 *     grant/decline choice on durable unattended-use consent)
 * 1b. /auth/openrouter/begin - POSTed by the interstitial; generates PKCE
 *     state and redirects to OpenRouter, carrying the consent choice forward
 * 2. /auth/openrouter/callback - Exchanges code for API key
 * 3. /auth/openrouter/disconnect - Removes stored API key (and durable consent)
 * 4. /auth/openrouter/consent - (LIN-2412) Grants durable unattended-use consent
 *    for an already-connected account
 */
import crypto from 'crypto'
import { Router } from 'express'
import { renderErrorPage, renderOpenRouterConsentPage } from '../lib/render.js'
import { saveSession, getActiveWorkspace } from '../lib/workspace.js'
import { jsonError } from '../lib/errors.js'
import { settingsAreaUrl } from '../lib/settings-areas.js'
import { publicOrigin } from '../lib/public-origin.js'

/**
 * Generate a cryptographically secure code verifier for PKCE
 * @returns {string} Base64url-encoded random string
 */
function generateCodeVerifier() {
  return crypto.randomBytes(32).toString('base64url')
}

/**
 * Create SHA-256 code challenge from verifier (S256 method)
 * @param {string} verifier - The code verifier
 * @returns {Promise<string>} Base64url-encoded SHA-256 hash
 */
async function createCodeChallenge(verifier) {
  const encoder = new TextEncoder()
  const data = encoder.encode(verifier)
  const hash = await crypto.subtle.digest('SHA-256', data)
  return Buffer.from(hash).toString('base64url')
}

/**
 * Create OpenRouter auth routes.
 * @param {Object} [options]
 * @param {Object} [options.userPreferencesStore] - Durable per-user store. The
 *   OpenRouter key is persisted here (keyed by accountId) as the single
 *   source of truth (LIN-498); the session field is only a request-scoped
 *   mirror rehydrated after Linear's session.regenerate(). Optional so the
 *   routes degrade to session-only when no store is wired.
 * @returns {Router} Express router
 */
export function createOpenRouterAuthRoutes({ userPreferencesStore } = {}) {
  const router = Router()

  /**
   * Step 1a: Consent interstitial (LIN-2412 F1 correction)
   * Requires Linear authentication. Renders a REAL choice — grant or decline
   * durable unattended-use consent — before any PKCE state is generated or
   * OpenRouter is contacted. The approved Revision 2 plan (§C.4) specified
   * this interstitial; the reviewed implementation instead stashed the
   * pending-consent flag unconditionally here, making the callback's guard
   * (Step 2) unreachable in production. Both choices proceed to Step 1b —
   * this page decides consent, not whether to connect.
   */
  router.get('/auth/openrouter', async (req, res) => {
    const workspace = getActiveWorkspace(req.session)
    if (!workspace) {
      return res.redirect('/')
    }

    const html = renderOpenRouterConsentPage({ urlKey: workspace.urlKey })
    res.send(html)
  })

  /**
   * Step 1b: Begin PKCE OAuth flow
   * Reached only via the interstitial's grant/decline form submit. Generates
   * the code verifier/challenge, stores the verifier in session, and
   * redirects to OpenRouter's auth page. Requires Linear authentication.
   */
  router.post('/auth/openrouter/begin', async (req, res) => {
    // Require Linear authentication before connecting OpenRouter
    const workspace = getActiveWorkspace(req.session)
    if (!workspace) {
      return res.redirect('/')
    }

    // Generate PKCE code verifier and challenge
    const codeVerifier = generateCodeVerifier()
    const codeChallenge = await createCodeChallenge(codeVerifier)

    // Store code verifier in session for later exchange
    req.session.openRouterCodeVerifier = codeVerifier
    // Consent beat (LIN-2412 F1 correction): ONLY the interstitial's grant
    // choice stashes pending-consent intent. A decline (or anything else)
    // must leave this unset so the callback records no durable consent —
    // the user still connects, in the same "connected, not consented" state
    // a pre-existing user sees today (retroactive consent stays available
    // from Settings).
    if (req.body?.consent === 'granted') {
      req.session.openRouterPendingConsent = true
    } else {
      delete req.session.openRouterPendingConsent
    }

    // Build callback URL from environment or derive from request
    const callbackUrl = process.env.OPENROUTER_REDIRECT_URI ||
      `${publicOrigin(req)}/auth/openrouter/callback`

    const params = new URLSearchParams({
      callback_url: callbackUrl,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256'
    })

    req.session.save(() => {
      res.redirect(`https://openrouter.ai/auth?${params}`)
    })
  })

  /**
   * Step 2: Handle OAuth callback
   * Exchanges authorization code for API key using stored code verifier.
   * Requires Linear authentication.
   */
  router.get('/auth/openrouter/callback', async (req, res) => {
    // Require Linear authentication
    const workspace = getActiveWorkspace(req.session)
    if (!workspace) {
      return res.redirect('/')
    }

    const { code } = req.query
    const codeVerifier = req.session.openRouterCodeVerifier

    // Validate we have the required data
    if (!code) {
      const html = renderErrorPage('Authorization Failed', 'No authorization code received from OpenRouter.', {
        action: 'Try again',
        actionUrl: '/auth/openrouter'
      })
      return res.status(400).send(html)
    }

    if (!codeVerifier) {
      const html = renderErrorPage('Session Expired', 'Your session expired or was invalid. Please try again.', {
        action: 'Try again',
        actionUrl: '/auth/openrouter'
      })
      return res.status(400).send(html)
    }

    try {
      // Exchange authorization code for API key
      const response = await fetch('https://openrouter.ai/api/v1/auth/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          code_verifier: codeVerifier,
          code_challenge_method: 'S256'
        })
      })

      const data = await response.json()

      if (!response.ok) {
        console.error('OpenRouter token exchange error:', data)
        const html = renderErrorPage('Authentication Failed', 'Could not complete authentication with OpenRouter. Please try again.', {
          action: 'Try again',
          actionUrl: '/auth/openrouter'
        })
        return res.status(400).send(html)
      }

      if (!data.key) {
        console.error('OpenRouter response missing key:', data)
        const html = renderErrorPage('Authentication Failed', 'Invalid response from OpenRouter. Please try again.', {
          action: 'Try again',
          actionUrl: '/auth/openrouter'
        })
        return res.status(400).send(html)
      }

      // Persist the key durably as the source of truth (LIN-498), keyed by the
      // account, so it survives session.regenerate() on later re-auth. The
      // session field is just a request-scoped mirror for existing readers.
      if (userPreferencesStore && req.session.accountId) {
        await userPreferencesStore.setOpenRouterApiKey(req.session.accountId, data.key)
        // Consent beat (LIN-2412): only record consent when this connect
        // flow actually stashed the pending-consent intent above — never
        // inferred from the key write alone.
        if (req.session.openRouterPendingConsent) {
          await userPreferencesStore.setOpenRouterConsent(req.session.accountId)
        }
      }

      // Store API key in session (permanent key, no expiry)
      req.session.openRouterApiKey = data.key
      // Clean up code verifier and consent intent
      delete req.session.openRouterCodeVerifier
      delete req.session.openRouterPendingConsent

      await saveSession(req.session)

      // Redirect back to settings page where OpenRouter connection status is shown
      res.redirect(settingsAreaUrl(workspace.urlKey, 'account'))
    } catch (err) {
      console.error('OpenRouter OAuth callback error:', err)
      const html = renderErrorPage('Something Went Wrong', 'An unexpected error occurred during authentication. Please try again.', {
        action: 'Try again',
        actionUrl: '/auth/openrouter'
      })
      res.status(500).send(html)
    }
  })

  /**
   * Step 3: Disconnect OpenRouter
   * Removes the stored API key from the session.
   * Requires Linear authentication.
   */
  router.post('/auth/openrouter/disconnect', async (req, res) => {
    // Require Linear authentication
    const workspace = getActiveWorkspace(req.session)
    if (!workspace) {
      return res.redirect('/')
    }

    // Clear from BOTH the durable store (source of truth) and the session
    // mirror, so the disconnect is not silently undone on the next re-auth.
    // clearOpenRouterApiKey also clears the durable consent flag in the same
    // read-merge write (LIN-2412) — consent has no meaning without a key.
    if (userPreferencesStore && req.session.accountId) {
      await userPreferencesStore.clearOpenRouterApiKey(req.session.accountId)
    }
    delete req.session.openRouterApiKey
    await saveSession(req.session)
    res.redirect(settingsAreaUrl(workspace.urlKey, 'account'))
  })

  /**
   * Step 4: Retroactive consent (LIN-2412)
   * Grants durable unattended-use consent for an ALREADY-connected account —
   * the connect-flow consent beat above only covers a fresh OAuth round trip.
   * Requires Linear authentication and an existing durable key; a session-only
   * (env/free) or disconnected account has nothing to consent for.
   */
  router.post('/auth/openrouter/consent', async (req, res) => {
    const workspace = getActiveWorkspace(req.session)
    if (!workspace) {
      return res.redirect('/')
    }

    if (!userPreferencesStore || !req.session.accountId) {
      return jsonError(res, 400, 'no_account', { message: 'No account to grant consent for.' })
    }

    const existingKey = await userPreferencesStore.getOpenRouterApiKey(req.session.accountId)
    if (!existingKey) {
      return jsonError(res, 409, 'not_connected', { message: 'Connect OpenRouter before granting unattended-use consent.' })
    }

    await userPreferencesStore.setOpenRouterConsent(req.session.accountId)
    res.redirect(settingsAreaUrl(workspace.urlKey, 'account'))
  })

  /**
   * Step 5: Turn unattended use off (LIN-3846)
   * Clears the durable consent and leaves the OpenRouter key connected. The
   * only other way to clear consent was to disconnect, which deleted the key.
   * Same auth and no-account handling as the grant above; idempotent.
   * `?undo=1` is only the flash text ("Turned off · Undo", a form that posts
   * the grant route again).
   */
  router.post('/auth/openrouter/consent/clear', async (req, res) => {
    const workspace = getActiveWorkspace(req.session)
    if (!workspace) {
      return res.redirect('/')
    }

    if (!userPreferencesStore || !req.session.accountId) {
      return jsonError(res, 400, 'no_account', { message: 'No account to clear consent for.' })
    }

    await userPreferencesStore.clearOpenRouterConsent(req.session.accountId)
    res.redirect(settingsAreaUrl(workspace.urlKey, 'account', { consent_off: '1' }))
  })

  return router
}
