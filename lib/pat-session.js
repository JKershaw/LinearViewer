// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * PAT (Personal Access Token) auto-login middleware. When `LINEAR_ACCESS_TOKEN`
 * is set and the request has no session workspaces yet, auto-create one —
 * bypassing OAuth entirely for local development. Never in production: the
 * server refuses to boot with the token set there (LIN-4073).
 *
 * Extracted from server.js into its own factory (LIN-1329) so it can be unit
 * tested the same way every other sign-in path is: a `createX(deps)` factory
 * over a hand-rolled req/res/session, rather than an inline closure only a
 * running server could exercise.
 */
import { getProvider } from './providers/registry.js'
import { linkProvider, saveSession } from './workspace.js'
import { establishAccount } from './account-session.js'
import { recordWorkspace } from './workspace-registry.js'
import { skipsAutomaticSignIn } from './guest-task-path.js'
import { mayStartAutomaticSession } from './local-sign-in.js'
import { isProduction } from './deployment-mode.js'
import { isSignedIn } from './public-routes.js'

/**
 * The one test for "PAT mode is on" (LIN-4073): the token when
 * LINEAR_ACCESS_TOKEN is any non-empty value (whitespace included), else
 * null. The middleware, the production boot refusal and server.js's PAT-mode
 * readers all ask this, so what is refused in production is exactly what
 * would sign visitors in.
 *
 * @param {Object} [env=process.env] - only `LINEAR_ACCESS_TOKEN` is read
 * @returns {string|null}
 */
export function patToken(env = process.env) {
  return env.LINEAR_ACCESS_TOKEN || null;
}

/**
 * LIN-4073: refuses PAT mode in production. PAT auto-login signs every
 * signed-out visitor on a non-exempt path (`/`, `/swipe`, `/swim`, `/ship`, the
 * app routes) in as the owner of LINEAR_ACCESS_TOKEN, so a production server
 * started with it set would hand the operator's session to anyone. In
 * production (`isProduction`, lib/deployment-mode.js, like LIN-619's
 * `resolveSessionSecret`) a token throws, so server.js can refuse to boot
 * before anything connects.
 *
 * "Set" is `patToken`, the test `ensurePATSession` uses: any non-empty value,
 * whitespace included, is refused; an unset or empty value is PAT mode off and
 * passes. The message never echoes the token. Development and test pass: PAT
 * mode is the local-dev entry. An unset or misspelt NODE_ENV throws (LIN-4679).
 *
 * @param {Object} [env=process.env] - `LINEAR_ACCESS_TOKEN`, and the mode via lib/deployment-mode.js (throws when ambiguous)
 */
export function assertNoPATInProduction(env = process.env) {
  if (isProduction(env) && patToken(env)) {
    throw new Error(
      'LINEAR_ACCESS_TOKEN must not be set when NODE_ENV=production: PAT auto-login would sign every signed-out visitor in as the token\'s owner. Unset it; PAT mode is for local development only (LIN-4073)'
    );
  }
}

/**
 * @param {Object} deps
 * @param {import('./account-store.js').AccountStore} deps.accountStore
 * @param {import('./account-workspace-store.js').AccountWorkspaceStore} deps.accountWorkspaceStore
 * @param {function(Object): Promise<Object>} [deps.resolveWorkspaceUrlKey] - LIN-3382: the one urlKey resolver (lib/workspace-urlkey.js). NO default: without it the PAT workspace is not created.
 * @param {import('./workspace-store.js').WorkspaceStore} [deps.workspaceStore] - LIN-3700: the urlKey registry (best-effort write). No default: absent is a logged skip.
 * @returns {(req, res, next) => Promise<void>} Express middleware.
 */
export function createEnsurePATSession({ accountStore, accountWorkspaceStore, resolveWorkspaceUrlKey, workspaceStore }) {
  return async function ensurePATSession(req, res, next) {
    const pat = patToken();
    if (!pat) return next();
    // A session with a workspace, or LIN-1892 (N1) a signed-in account with
    // zero workspaces (an email-only sign-in), is not a signed-out visitor;
    // PAT auto-login is for signed-out sessions only. Keep the account half
    // even if LIN-1892's email door is reverted: email-only sessions live up to
    // 30 days and would otherwise be handed the operator's PAT workspace and
    // Linear identity. One test with the signed-out gate (LIN-4683), which runs
    // right after this middleware: what PAT leaves alone, the gate passes.
    if (isSignedIn(req.session)) return next();

    // Skip routes that don't need a session minted. `isAuthExemptPath` is the sign-in
    // exemption, the one predicate shared with the token-refresh middleware in server.js
    // (LIN-3346), so the two cannot drift. It is not the signed-out gate's allow-list
    // (PUBLIC_ROUTES, lib/public-routes.js), which decides what a signed-out request may reach. `skipsAutomaticSignIn`
    // (lib/guest-task-path.js) adds `/test/` to it, where the test harness writes its own session; both automatic
    // sign-ins (this one and local, lib/local-sign-in.js) call it, and it stays out of the shared predicate so refresh
    // on `/test/` is unchanged.
    if (skipsAutomaticSignIn(req.path)) {
      return next();
    }

    // LIN-4613 (finding-788b3334): like the local sign-in, mint a session only on a request another site cannot cause
    // (GET/HEAD, Sec-Fetch-Site absent, none or same-origin). A cookieless cross-site form POST stays signed out and
    // meets the gate, instead of being signed in as the token's owner with its write run.
    if (!mayStartAutomaticSession(req)) return next();

    try {
      const provider = getProvider('linear');
      const [org, viewer] = await Promise.all([
        provider.fetchOrganization(pat),
        provider.fetchViewer(pat)
      ]);

      // PAT is the third identity-creation site (alongside OAuth login and local
      // create). It converges on the same linkProvider seam (LIN-562) so PAT
      // workspaces carry bindings[] for the downstream fan-out (LIN-544) instead
      // of being a divergent branch. Identity stays org-derived for back-compat
      // (session-ephemeral, nothing persisted to migrate); only the credential
      // attachment routes through linkProvider, which writes the legacy scalar
      // mirror (accessToken/credentials) so all existing PAT readers stay green.
      //
      // Durable-store posture (LIN-1524 close-out Finding #3, decided): a PAT
      // deliberately gets NO durable owner-credential record, and this factory
      // takes no `ownerCredentialStore` dependency at all — structurally, not
      // just behaviourally, there is nowhere here it could write one. A PAT
      // carries no `refreshToken` (it is a static, non-expiring credential —
      // see `tokenExpiresAt: Number.MAX_SAFE_INTEGER` below); the durable
      // store's entire purpose is persisting THE rotating credential
      // (owner-credential-store.js's own docstring), so there is nothing here
      // for it to hold. Consequence after LIN-1524's read-path cutover: PAT
      // workspaces are UNCHANGED for the common case (`ensureValidToken` skips
      // refresh entirely on `isPAT`, and a PAT's session row always carries a
      // live, non-expiring token, so `resolveWorkspaceAccess` resolves it
      // straight from the session — reason 'ok' — without ever reaching the
      // durable-read branch). The one edge this does NOT cover, unchanged from
      // today: a proxy token resolving a PAT workspace after that PAT's own
      // session row has been destroyed (e.g. explicit logout with no
      // immediate next request to auto-recreate it) gets `not_connected` with
      // no durable record to fall back to, same 503 it would already get
      // pre-cutover (refresh-on-resolve only ever read sessions too, and a
      // PAT has no refresh_token regardless). Not a regression; PAT-over-proxy
      // survives everything except a destroyed session row, before and after.
      //
      // LIN-3382: the key comes from the one resolver like every other creation
      // path (the Linear arm: the org's own key, W = org.id). This is middleware
      // with no response page of its own, so a refusal (another account holds the
      // key, or it is live under another workspace id), a resolver failure or a
      // missing resolver is treated exactly like any other auto-login failure:
      // log, write nothing to the session, and `next()` as a signed-out visitor.
      // The session guards and path exemptions above are untouched.
      if (typeof resolveWorkspaceUrlKey !== 'function') {
        console.error('PAT auto-login skipped: no resolveWorkspaceUrlKey injected; failing closed');
        return next();
      }
      const resolved = await resolveWorkspaceUrlKey({
        arm: 'linear', provider: 'linear', scope: org.id, workspaceId: org.id,
        ids: { orgKey: org.urlKey || org.name },
        session: req.session, identity: { provider: 'linear', scope: String(viewer.id) }
      });
      if (resolved?.refused || typeof resolved?.urlKey !== 'string' || !resolved.urlKey) {
        console.warn(`PAT auto-login refused (${resolved?.refused?.reason || 'no key'})`);
        return next();
      }
      const workspace = {
        id: org.id,
        name: org.name,
        urlKey: resolved.urlKey,
        addedAt: Date.now(),
        isPAT: true,
        tokenExpiresAt: Number.MAX_SAFE_INTEGER
      };
      linkProvider(workspace, 'linear', org.id, {
        token: pat,
        tokenExpiresAt: Number.MAX_SAFE_INTEGER, // PAT never expires; refresh middleware skips on isPAT
      });

      req.session.workspaces = [workspace];
      req.session.activeWorkspaceId = workspace.id;

      // LIN-1329 (Phase C): establish the durable account for this identity —
      // same seam every other sign-in path converges on. Identity scope is
      // Linear's viewer.id (the human), never the org.
      const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'linear', String(viewer.id), {}, workspace.id, { name: viewer.name ?? null });
      if (!established.ok) {
        console.error('PAT account establish failed:', established);
      } else {
        // LIN-3700: registry write (best-effort; lib/workspace-registry.js).
        // Only on success: the failed branch above logs and carries on.
        await recordWorkspace(workspaceStore, workspace);
      }

      await saveSession(req.session);
      console.log(`PAT session created for workspace: ${org.name} (${org.urlKey})`);
      next();
    } catch (error) {
      console.error('PAT auto-login failed:', error.message);
      next();
    }
  };
}
