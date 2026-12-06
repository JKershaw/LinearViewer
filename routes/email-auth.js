// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Email magic-link sign-in routes (LIN-1892 S2 item 4). Thin HTTP layer over
 * lib/email-auth.js; email is an identity type, not a provider.
 *
 *   GET  /auth/email          → the form (send nonce minted), or "You're signed in"
 *   POST /auth/email/send     → one "check your inbox" page for every address
 *   GET  /auth/email/confirm  → the confirm page (confirm nonce minted); NEVER consumes
 *   POST /auth/email/confirm  → login-CSRF checks, N2 guard, consume, sign in
 *   GET  /account             → the account page for every signed-in session (LIN-4701), and Add a workspace (LIN-4705)
 *   POST /account/workspaces/dismiss → a Reconnect line's Dismiss: marks the edge removed (LIN-4701)
 *
 * Every /auth/email* route answers 503 when email sign-in is off
 * (`transport === null`, i.e. `isEmailSignInAvailable()` is false).
 * `/account` does not: it belongs to the account, not to the email door.
 *
 * The login-CSRF defence (plan §G1): the session cookie is `sameSite:'lax'`
 * (lib/session-options.js), so a cross-site POST carries no cookie and so no
 * confirm nonce; the nonce is minted only by this browser's own GET of the
 * confirm page, bound to the token, and single use; `Sec-Fetch-Site` and
 * anti-framing headers are extra layers. All of it is checked BEFORE the
 * token is touched, so a refusal consumes nothing.
 *
 * N2 (revised contract): a sign-in-mode confirm NEVER attaches an email to an
 * already signed-in account. If the session holds a live account P, the
 * confirm proceeds only when the address is already on P (checked before and
 * again after consume). Attaching an email to a live account is S3's link
 * mode, and S2 never offers a merge.
 */
import { Router } from 'express';
import { sharedRateLimit, unwiredLimiter } from '../lib/rate-limit-store.js';
import { isTestMode } from '../lib/deployment-mode.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  normalizeEmail,
  EMAIL_SEND_THROTTLE_MAX,
  EMAIL_SEND_DAILY_MAX,
  EMAIL_SEND_DAILY_WINDOW_MS,
  EMAIL_SEND_ALARM_PER_HOUR,
  EMAIL_SEND_ALARM_WINDOW_MS,
  EMAIL_SEND_MIN_FORM_MS,
  sendNonceAgeMs,
  mintConfirmNonce,
  verifyAndClearConfirmNonce,
  mintSendNonce,
  verifySendNonce,
} from '../lib/email-auth.js';
import { establishAccount } from '../lib/account-session.js';
import { respondToAccountConflict, EMAIL_REPROOF_URL } from '../lib/account-conflict.js';
import { saveSession, clearLostWorkspace, lostWorkspaces, lostWorkspacesToCarry, carryLostWorkspaces } from '../lib/workspace.js';
import { accountPageViewOf } from '../lib/account-workspace-restore.js';
import { ACCOUNT_EMAIL_FIELD, clearReconnectLine } from '../lib/session-codec.js';
import { releaseConnectionCredential } from '../lib/connection-lifecycle.js';
import { evictWorkspaceTokenPair } from '../lib/workspace-token-cache.js';
import { isCrossSiteRequest } from '../lib/post-only-routes.js';
import { applyUserPreferencesToSession, setThemeCookie } from '../lib/user-preferences.js';
import {
  renderEmailSignInPage,
  renderEmailSignedInPage,
  renderEmailRegisterPage,
  renderEmailReproofPage,
  renderEmailCheckInboxPage,
  renderEmailLinkExpiredPage,
  renderEmailConfirmPage,
  renderEmailLinkConfirmPage,
  renderEmailLinkWrongBrowserPage,
  renderEmailConfirmSignedInRefusedPage,
  renderEmailConfirmRefusedPage,
  renderEmailSendRefusedPage,
  renderEmailUnavailablePage,
  HONEYPOT_FIELD,
} from '../lib/render-email-auth.js';
import { renderAccountHomePage, ACCOUNT_DISMISS_PATH } from '../lib/render-account-home.js';
import { getProvider } from '../lib/providers/index.js';
import { APP_CSP } from '../lib/security-headers.js';
import { publicOrigin } from '../lib/public-origin.js';

const WELL_FORMED_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * N1 (LIN-1892): a signed-in account with zero workspaces is not a signed-out
 * visitor. `/` and the unauthenticated previews (`/swipe`, `/swim`, `/ship`)
 * call this AFTER their own "has a workspace" redirect; it sends such a
 * session to its account home instead of the sign-in CTAs.
 * @returns {boolean} true when it redirected (the caller returns)
 */
export function accountHomeRedirect(req, res) {
  if (req.session?.accountId && !(req.session.workspaces?.length > 0)) {
    res.redirect('/account');
    return true;
  }
  return false;
}

// Per-IP send limit, the same shape as createWorkspaceCreationLimiter and
// createJiraLinkLimiter (the sibling sharedRateLimit doors). The count lives in
// `store`, a SharedRateLimitStore
// (lib/rate-limit-store.js, LIN-4687): a per-process count restarts with the
// process and multiplies the budget by the instance count if production scales out. A missing or per-process store is refused
// at build time; an unreachable one fails closed with a 503.
export function createEmailSendLimiter({ store, skip = () => isTestMode() } = {}) {
  return sharedRateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many sign-in emails requested, please try again later',
    // LIN-3771: still a 429, now with the refusal reason logged (never the address).
    handler: (req, res, next, options) => {
      console.warn('[email-auth] send refused: per-ip-limit');
      res.status(options.statusCode).send(options.message);
    },
    skip,
    store,
  }, { name: 'email-send', onStoreError: sendUnavailable });
}

function sendUnavailable(req, res) {
  res.status(503).send('Sign-in emails cannot be sent right now, please try again in a moment');
}

// The default when server.js injects none: never a per-process count.
const unwiredSendLimiter = unwiredLimiter('email-send', { skip: () => isTestMode(), onUnwired: sendUnavailable });

// The minimum form-to-POST time is skipped in test mode, so e2e sends that
// fill the form instantly pass. It reads the same `isTestMode` (LIN-4679) as
// the per-IP limiter above, so the two cannot disagree.
const defaultMinFormMs = () => (isTestMode() ? 0 : EMAIL_SEND_MIN_FORM_MS);

// The confirm page must not be framed (a framed page could be clicked
// through), cached, or leak its `?t=` URL in a Referer.
// LIN-3627: the CSP is the shared APP_CSP, not a one-off `frame-ancestors`
// only: a route CSP replaces the middleware's, so the old value left these
// pages with no `script-src`. APP_CSP already carries `frame-ancestors 'none'`.
// It is set here, not left to the middleware, so the frame guarantee does not
// depend on mount order or on the middleware being mounted at all.
function setConfirmPageHeaders(res) {
  res.set({
    'Content-Security-Policy': APP_CSP,
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * @param {Object} options
 * @param {import('../lib/account-store.js').AccountStore} options.accountStore
 * @param {import('../lib/account-workspace-store.js').AccountWorkspaceStore} options.accountWorkspaceStore
 * @param {import('../lib/user-preferences.js').UserPreferencesStore} [options.userPreferencesStore]
 * @param {import('../lib/email-auth.js').MagicLinkStore} options.magicLinkStore
 * @param {Object|null} options.transport - from createEmailTransport; null = email sign-in off
 * @param {string|null} [options.linkOrigin] - canonical origin for links in emails (required for a Resend transport); null = the request's own (console/capture only)
 * @param {'on'|'off'|'opt-in'} [options.promptStep='off'] - the S3 provider-user prompt gate (lib/email-availability.js resolvePromptStepMode); the middleware is installed only when transport exists and this isn't 'off'
 * @param {Function} [options.sendLimiter] - the per-IP limiter, {@link createEmailSendLimiter} over the shared store; `server.js` injects it. Absent, sends pass in test mode and are refused (503) otherwise, never counted per process (LIN-4687)
 * @param {number} [options.minFormMs] - least ms between the form's GET and its send POST (LIN-3771); 0 under NODE_ENV=test
 * @param {number} [options.alarmPerHour] - sends in the rolling hour, across all addresses, at which one warning is logged; nothing is refused (LIN-3789)
 * @param {() => number} [options.now] - clock for nonce ages (tests)
 * @param {ReturnType<import('../lib/account-workspace-restore.js').createWorkspaceRestore>} [options.workspaceRestore] - LIN-4701: rebuilds the session's workspace list from the account at the confirm, and reads the account page's Reconnect lines. Absent = the bare copy-over, and the account page's Reconnect lines come from the session's lost list only (`accountPageViewOf`)
 * @returns {Router}
 */
export function createEmailAuthRoutes({
  accountStore,
  accountWorkspaceStore,
  workspaceRestore = null,
  ownerCredentialStore = null,
  connectionStore = null,
  evictWorkspaceToken = null,
  revokeWorkspaceArtifacts = null,
  userPreferencesStore,
  magicLinkStore,
  transport,
  linkOrigin = null,
  promptStep = 'off',
  sendLimiter = unwiredSendLimiter,
  minFormMs = defaultMinFormMs(),
  alarmPerHour = EMAIL_SEND_ALARM_PER_HOUR,
  now = Date.now,
}) {
  const router = Router();

  // LIN-3789: when the alarm last fired. Per process, so with several instances
  // there is at most one line per instance per hour; a log-only signal needs no
  // shared marker.
  let lastAlarmAt = -Infinity;

  // Site-wide volume is an alarm, never a refusal. Runs after issue() (a refused
  // send makes no row, so it never counts) and before transport.send() so a
  // failing transport cannot hide it. Its own catch keeps a count or logging
  // failure from blocking the send. The check and the set have no await between
  // them, so two concurrent sends cannot both log. Logs the count only.
  async function checkSendVolume() {
    try {
      const count = await magicLinkStore.recentCount();
      if (count < alarmPerHour) return;
      const t = now();
      if (t - lastAlarmAt < EMAIL_SEND_ALARM_WINDOW_MS) return;
      lastAlarmAt = t;
      console.warn(`[email-auth] send volume alarm: ${count} in the last hour`);
    } catch (err) {
      console.error('[email-auth] send volume check failed:', err?.name || 'Error');
    }
  }

  function unavailable(res) {
    return res.status(503).send(renderEmailUnavailablePage());
  }

  async function canonical(accountId) {
    try {
      return await accountStore.resolveCanonicalAccountId(accountId);
    } catch (err) {
      console.error('[email-auth] canonical account resolution failed; continuing with the uncanonicalized id:', err);
      return accountId;
    }
  }

  // N2: is `emailNorm` already on the session's live account? Both sides
  // canonicalised, so an address on an account merged into P counts as P's.
  async function emailIsOnLiveAccount(sessionAccountId, emailNorm) {
    const owner = await accountStore.findAccountByIdentity('email', emailNorm);
    if (!owner) return false;
    return (await canonical(owner._id)) === (await canonical(sessionAccountId));
  }

  // S3 link mode: the confirming session's canonical account must be the
  // account the token was minted for. Reuses `canonical()` (the same helper
  // `emailIsOnLiveAccount` uses), so a resolver failure degrades to the raw
  // ids — a mismatch is refused, never failed open (F16).
  async function sameCanonicalAccount(a, b) {
    if (!a || !b) return false;
    return (await canonical(a)) === (await canonical(b));
  }

  // A post-link destination must be a same-origin absolute path — never an
  // off-site URL and never a protocol-relative `//host` (open-redirect guard).
  function safeNext(next) {
    return typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') ? next : null;
  }

  // Where to land after a link-mode confirm: the requested `next` when safe,
  // else the session's first workspace, else the account home. No regenerate
  // happens in link mode, so `session.workspaces` is intact.
  function linkCompletionRedirect(req, next) {
    const ws = (req.session.workspaces || [])[0];
    return safeNext(next) || (ws ? `/workspace/${encodeURIComponent(ws.urlKey)}/` : '/account');
  }

  // S3 pre-fill (N7): the address already at rest on the account, never a new
  // provider call and never treated as verified. Jira stores
  // `credentials.email` via linkIdentity; Linear's viewer.email is only ever
  // used if it is already on the session (nothing writes it today).
  async function emailPrefill(accountId) {
    try {
      const account = await accountStore.getAccount(await canonical(accountId));
      const jira = (account?.identities || []).find(i => i.provider === 'jira');
      const fromJira = jira?.credentials?.email;
      return normalizeEmail(fromJira) || null;
    } catch (err) {
      console.error('[email-auth] email pre-fill lookup failed:', err?.name || 'Error');
      return null;
    }
  }

  // S3-4: the address the email re-proof sends its sign-in link to — any email
  // identity already on P (F15 chain-aware, LIN-1892 D2: an address that lives
  // on an account merged into P still re-proves P). Never affects who is allowed
  // to sign in: confirming it goes through the N2 guard like any sign-in link.
  async function primaryEmailForAccount(accountId) {
    const emails = await accountStore.listEmailIdentities(accountId);
    return emails[0] || null;
  }

  // F15 (LIN-1892) decision: the account home lists email identities across the
  // WHOLE mergedInto chain — the canonical account plus every account merged
  // into it. `mergeAccounts` is an alias, not a migration: it never moves
  // `identities[]`, so a session that signed in on an account later merged away
  // (a stale phone session on X, merged into P) would otherwise stop seeing the
  // address it signs in with. Reading the alias chain keeps that address
  // visible, and makes a live canonical session and a stale merged session
  // agree on the same set. That walk now lives in ONE place,
  // `AccountStore.listEmailIdentities` (D2), which Settings, the prompt and
  // `GET /account` all share.

  // S3-1/S3-4: the re-auth target for a stale conflict against the live account
  // P. It must re-prove P, never `/auth/email` — navigating a signed-in session
  // to `/auth/email` only shows "You're signed in" and cannot re-stamp freshness.
  // Use P's own provider sign-in when it has one — read across P's WHOLE
  // mergedInto chain (`mergeAccounts` never moves `identities[]`, so a provider
  // identity on an account merged into P is invisible to a canonical-only read;
  // G1 is D2's canonical-versus-chain class applied to the provider read), any
  // provider identity. When there is no usable provider sign-in, offer the email
  // re-proof page ONLY when a chain-aware email identity actually exists
  // (S3-4), which emails a sign-in link to an address already on P. A genuinely
  // local-only P has neither, so it gets NO url and no dead-end link. Never
  // returns `/auth/email`.
  async function linkModeReproof(accountId) {
    try {
      const canonicalId = await canonical(accountId);
      const account = await accountStore.getAccount(canonicalId);
      const merged = await accountStore.listMergedAccounts(canonicalId);
      const identity = [account, ...merged]
        .filter(Boolean)
        .flatMap(a => a.identities || [])
        .find(i => i.provider !== 'email' && i.provider !== 'local');
      const href = identity ? getProvider(identity.provider)?.entryCta?.href : null;
      if (href) return { reauthUrl: href, emailOnly: false };
      // Only a real email identity makes the email re-proof a working offer.
      const hasEmail = (await accountStore.listEmailIdentities(accountId)).length > 0;
      if (hasEmail) return { reauthUrl: EMAIL_REPROOF_URL, emailOnly: true };
    } catch (err) {
      console.error('[email-auth] re-proof lookup failed:', err?.name || 'Error');
    }
    return { reauthUrl: null, emailOnly: false };
  }

  // S3 link-mode completion: NO regenerate (it is not a new sign-in). The
  // email identity is linked onto the live account; a conflict (the address
  // already belongs to another account) is the one email path that may offer
  // a merge, via the shared responder with `workspace:null` — never sign-in
  // mode's refusal. The null-workspace confirm branch completes it.
  async function completeLinkMode(req, res, { emailNorm, next }) {
    // Resolve the destination first: the hidden `next` from the confirm form,
    // else the value carried from the register page (cleared below).
    const destination = safeNext(next) || safeNext(req.session.emailLinkNext);
    // D1 (LIN-1892 S3 review): link mode ATTACHES an identity to the live
    // account P; it is not a sign-in for P. `establishAccount` now stamps
    // `identityAuthenticatedAt` only when the arriving identity proves P
    // (B1/B2/B4) and never on a link-onto-live (B3) — the LIN-3140 seam fix —
    // so a B3 link no longer refreshes P on its own. This save/restore stays as
    // defence in depth: link mode is "not a sign-in" by its own ruling (N2), so
    // it deliberately never moves P's freshness even in the B1 case (an address
    // already on P), where the seam would now re-stamp. It leaves the stamp
    // absent when it was absent, so adding an address can never relax the
    // LIN-2233 A1 merge-confirm proof.
    const priorAuthenticatedAt = req.session.identityAuthenticatedAt;
    const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'email', emailNorm, {}, null);
    if (established.ok) {
      if (priorAuthenticatedAt === undefined) delete req.session.identityAuthenticatedAt;
      else req.session.identityAuthenticatedAt = priorAuthenticatedAt;
    }
    delete req.session.emailLinkNext;
    if (!established.ok) {
      // The link was consumed before we got here, so a stale conflict must send
      // the user to re-prove P and then request a NEW link (S3-1) — not to
      // `/auth/email`, which cannot re-prove a signed-in session.
      const { reauthUrl, emailOnly } = await linkModeReproof(req.session.accountId);
      // A consumed-link note for each reachable state: the email re-proof is the
      // target, a provider sign-in is the target, or (local-only P) there is no
      // working re-proof at all — the renderer says so honestly, with no link.
      const reauthNote = !reauthUrl
        ? null
        : emailOnly
          ? 'The email link you opened has been used. Re-prove your account with a sign-in link to your own address, then request a new link to add the address.'
          : 'The email link you opened has been used. After signing in again, request a new link to add the address.';
      // A conflict (the address already belongs to another account) shows the
      // merge offer when P is fresh, or this re-proof page when stale. A
      // stale/unresolvable session takes the responder's non-mergeable arm.
      await respondToAccountConflict({ req, res, established, workspace: null, mode: 'new', returnUrlKey: null, identityLabel: 'email', reauthUrl, provider: 'email', reauthNote });
      return;
    }
    await saveSession(req.session);
    res.redirect(linkCompletionRedirect(req, destination));
  }

  function linkUrl(req, token) {
    // Resend links reach real inboxes: never from the (forgeable) Host header.
    // lib/email-availability.js already keeps Resend off without an origin;
    // this refuses a mis-wired router too. Console/capture may fall back.
    if (!linkOrigin && transport.kind === 'resend') {
      throw new Error('a configured link origin is required to send Resend sign-in links');
    }
    const origin = linkOrigin || publicOrigin(req);
    return `${origin}/auth/email/confirm?t=${token}`;
  }

  // G3 (LIN-1892 S3): the one-time, skippable provider-user email prompt.
  // Installed ONLY when a transport exists AND the resolver chose a prompting
  // mode — so a server with no explicit email choice (including Resend keys
  // without the configured link origin) never installs it and never burns the
  // one-shot flag. Fires once per session on the workspace root HTML page, and
  // never blocks the provider flow: any failure falls through to `next()`.
  if (transport && promptStep !== 'off') {
    router.use(async (req, res, next) => {
      try {
        if (req.method !== 'GET') return next();
        if (!/^\/workspace\/[^/]+\/?$/.test(req.path)) return next();
        if (!(req.get('accept') || '').includes('text/html')) return next();
        if (!req.session?.accountId) return next();
        if (req.session.emailPrompt !== undefined) return next();
        // Test mode requires this session's explicit opt-in.
        if (promptStep === 'opt-in' && req.session.emailPromptOptIn !== true) return next();
        // A pure PAT session is a single-operator dev mode; skip it.
        const workspaces = req.session.workspaces || [];
        if (workspaces.length > 0 && workspaces.every(w => w.isPAT)) return next();

        const emails = await accountStore.listEmailIdentities(req.session.accountId);
        const hasEmail = emails.length > 0;
        req.session.emailPrompt = hasEmail ? 'done' : 'shown';
        await saveSession(req.session);
        if (hasEmail) return next();

        const nextUrl = safeNext(req.originalUrl) || safeNext(req.path) || '/';
        return res.redirect(`/auth/email/register?next=${encodeURIComponent(nextUrl)}&step=1`);
      } catch (err) {
        // Never block the provider flow on the prompt.
        console.error('[email-auth] provider email prompt failed:', err?.name || 'Error');
        return next();
      }
    });
  }

  // LIN-4701 (D8): the account page for every signed-in session. It no longer sends a session with workspaces to `/`;
  // `/` still sends a session with none here, and nothing here redirects back, so there is no loop.
  //
  // LIN-4705: it is also where every "Add workspace" control leads (lib/components/add-workspace.js), so a session that
  // holds workspaces but has no account (a PAT session, dev only, refused in production by `assertNoPATInProduction`)
  // gets the page too, or the rail's one add control would be a dead link. It reads only that session's own list (no
  // account read, so no email line and no sign-out row). A session with neither an account nor a workspace is signed out
  // and still goes to `/`.
  router.get('/account', async (req, res) => {
    const hasAccount = Boolean(req.session.accountId);
    const holdsWorkspace = Array.isArray(req.session.workspaces) && req.session.workspaces.length > 0;
    if (!hasAccount && !holdsWorkspace) return res.redirect('/');
    const emails = hasAccount ? await accountStore.listEmailIdentities(req.session.accountId) : [];
    const view = workspaceRestore ? await workspaceRestore.accountPageView(req.session) : accountPageViewOf(req.session);
    res.set('Cache-Control', 'no-store');
    res.send(renderAccountHomePage({ emails, ...view, hasAccount }));
  });

  // LIN-4701 (D2): Dismiss on a Reconnect line. The person says they do not hold this workspace: the edge is marked
  // removed for their merge group (`markRemovedForGroup`, the same act as the remove route's mark), so it is neither
  // restored nor shown again on any device, and it leaves this session's lost list. A workspace the session still
  // holds is refused: removing one is Settings › Sources. Dismiss is the same act as that removal, so it also ends what
  // the person made for the workspace, as `POST /workspace/:urlKey/remove` does (LIN-1523, LIN-3421, LIN-3124 D4): the
  // cached and durable owner credentials, the proxy tokens / Simple Dispatcher keys / share links made for it, and its
  // Connection referent (last referent only). A lost entry whose Connection was kept (a non-definitive refresh failure,
  // the GitHub re-mint failure) would otherwise stay live with the person's keys still resolving. Same-origin POST
  // only, like the other session-changing routes (lib/post-only-routes.js).
  router.post(ACCOUNT_DISMISS_PATH, async (req, res) => {
    if (isCrossSiteRequest(req)) return res.status(403).send('Refused: this request did not come from this site.');
    if (!req.session.accountId) return res.redirect('/');
    const workspaceId = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : '';
    const urlKey = typeof req.body?.urlKey === 'string' ? req.body.urlKey : '';
    if (!workspaceId && !urlKey) return res.status(400).send('Nothing to dismiss.');
    const held = (req.session.workspaces || []).some(w => w && ((workspaceId && w.id === workspaceId) || (urlKey && w.urlKey === urlKey)));
    if (held) return res.status(409).send('This workspace is open in this session: remove it from Settings › Sources instead.');
    const lost = lostWorkspaces(req.session).find(entry => (urlKey && entry.urlKey === urlKey) || (workspaceId && entry.id === workspaceId));
    const markId = workspaceId || lost?.id || '';
    const revokeUrlKey = lost?.urlKey || urlKey;
    const accountId = req.session.accountId;
    // The Connection that still names this workspace, read BEFORE the mark (the read leaves out a removed edge).
    let kept = null;
    if (revokeUrlKey && connectionStore && workspaceRestore) {
      const read = await workspaceRestore.readAccountWorkspaces(accountId);
      // An unreadable account is not "names nothing": marking the edge now would leave the Connection referent with
      // no later read that names it. Refuse before changing anything, like the mark's own failure below.
      if (!read.ok) return res.status(500).send('Could not dismiss it. Nothing was changed; please try again.');
      kept = read.restorable.find(w => w.urlKey === revokeUrlKey) || null;
    }
    if (markId && accountWorkspaceStore) {
      try {
        await accountWorkspaceStore.markRemovedForGroup({ accountStore, accountId: req.session.accountId, workspaceId: markId });
      } catch (err) {
        console.error(`[account] dismiss could not mark the edge removed: ${err?.name || 'Error'}`);
        return res.status(500).send('Could not dismiss it. Nothing was changed; please try again.');
      }
    }
    if (revokeUrlKey) {
      evictWorkspaceTokenPair(evictWorkspaceToken, revokeUrlKey, accountId);
      if (ownerCredentialStore) await ownerCredentialStore.deleteAll(accountId, revokeUrlKey);
      if (revokeWorkspaceArtifacts) await revokeWorkspaceArtifacts({ urlKey: revokeUrlKey, workspaceId: markId, accountId });
      if (kept) {
        await releaseConnectionCredential({ connectionStore, ownerCredentialStore, workspace: kept, mode: 'remove', evict: (key) => evictWorkspaceTokenPair(evictWorkspaceToken, key, accountId) });
      }
    }
    if (urlKey) clearLostWorkspace(req.session, urlKey);
    if (lost) clearLostWorkspace(req.session, lost.urlKey);
    // LIN-4759: and off the workspace menu's edge-held lines, so the next page no longer lists it (the edge's mark keeps
    // the next reconcile from writing it back).
    clearReconnectLine(req.session, { workspaceId: markId, urlKey: revokeUrlKey });
    await saveSession(req.session);
    res.redirect('/account');
  });

  router.get('/auth/email', async (req, res) => {
    if (!transport) return unavailable(res);
    // S2 issues no tokens to a signed-in session (N2); adding an email to a
    // live account is S3's link mode, from Settings.
    if (req.session.accountId) return res.send(renderEmailSignedInPage());
    const nonce = mintSendNonce(req.session, now());
    await saveSession(req.session);
    res.send(renderEmailSignInPage({ nonce }));
  });

  // S3 link mode: the "add an email to this account" form. Sign-in is
  // required, so the token is bound to a live canonical account by the send
  // below. This is the step page and the target of Settings' "Add email".
  router.get('/auth/email/register', async (req, res) => {
    if (!transport) return unavailable(res);
    if (!req.session.accountId) return res.redirect('/');
    const next = safeNext(req.query?.next);
    const step = req.query?.step === '1';
    const nonce = mintSendNonce(req.session, now());
    const prefill = await emailPrefill(req.session.accountId);
    await saveSession(req.session);
    res.send(renderEmailRegisterPage({ nonce, prefill, next, step }));
  });

  // S3-4: the email-only re-proof page. A stale email-only account must be able
  // to re-prove itself; this emails a SIGN-IN-mode link to an address already on
  // P, which re-stamps P's freshness through the N2 positive control. It is a
  // GET-minted send nonce + POST send (never an unsolicited send from a GET).
  router.get('/auth/email/reproof', async (req, res) => {
    if (!transport) return unavailable(res);
    if (!req.session.accountId) return res.redirect('/');
    const email = await primaryEmailForAccount(req.session.accountId);
    if (!email) return res.redirect('/account');
    const nonce = mintSendNonce(req.session, now());
    await saveSession(req.session);
    res.send(renderEmailReproofPage({ email, nonce }));
  });

  function silentRefusal(res, reason) {
    console.warn(`[email-auth] send refused: ${reason}`);
    return res.send(renderEmailCheckInboxPage());
  }

  router.post('/auth/email/send', sendLimiter, async (req, res) => {
    if (!transport) return unavailable(res);
    const body = req.body || {};

    // Send nonce first: a refusal stores nothing and leaves the session
    // untouched, so express-session saves nothing and sets no cookie. That
    // stops a cross-site POST from planting a fresh session (and an
    // attacker-chosen request nonce) in the victim's browser.
    if (!verifySendNonce(req.session, body.nonce, now())) {
      console.warn('[email-auth] send refused: nonce');
      return res.status(403).send(renderEmailSendRefusedPage());
    }

    // LIN-3771: bot checks, after the nonce (so a cross-site POST still gets the
    // 403 and plants nothing) and before anything else. A refusal is the same
    // check-inbox page a real send gets: no mail, nothing stored, no session
    // save, and only the reason logged (never the address).
    if (typeof body[HONEYPOT_FIELD] === 'string' && body[HONEYPOT_FIELD] !== '') return silentRefusal(res, 'honeypot');
    const formAge = sendNonceAgeMs(req.session, now());
    if (formAge !== null && formAge < minFormMs) return silentRefusal(res, 'too-fast');

    const mode = body.mode === 'link' ? 'link' : (body.mode === 'reproof' ? 'reproof' : 'signin');
    // S3 link mode and S3-4 re-proof: a token may only be minted by a session
    // already holding an account. A signed-out (or cross-site) send can never
    // mint one — it is not bound.
    if ((mode === 'link' || mode === 'reproof') && !req.session.accountId) {
      return res.status(403).send(renderEmailSendRefusedPage());
    }
    // S2 sign-in mode: a live session gets no sign-in token (N2).
    if (mode === 'signin' && req.session.accountId) return res.send(renderEmailSignedInPage());

    const emailNorm = normalizeEmail(body.email);
    if (!emailNorm) {
      // About the typed text only, never about whether the address is known.
      const nonce = mintSendNonce(req.session, now());
      await saveSession(req.session);
      const error = 'Enter an email address like you@example.com.';
      if (mode === 'link') {
        return res.status(400).send(renderEmailRegisterPage({ nonce, prefill: await emailPrefill(req.session.accountId), next: safeNext(body.next), error }));
      }
      if (mode === 'reproof') {
        return res.redirect('/auth/email/reproof');
      }
      return res.status(400).send(renderEmailSignInPage({ nonce, error }));
    }

    // S3-4: the re-proof send may only target an address already on P. It is not
    // an arbitrary-address send from a signed-in session (which would be a
    // stolen-session spam vector), and the confirm still goes through N2.
    if (mode === 'reproof' && !(await emailIsOnLiveAccount(req.session.accountId, emailNorm))) {
      return res.status(403).send(renderEmailSendRefusedPage());
    }

    // One per browser; its hash rides on the token. It only drives the
    // "requested from another device" notice — it proves nothing.
    if (!req.session.emailRequestNonce) {
      req.session.emailRequestNonce = randomBytes(32).toString('base64url');
    }

    // S3: bind a link-mode token to the live session's canonical account. The
    // confirm re-derives canonical on both sides before spending it. A re-proof
    // token is a plain SIGN-IN token (so its consume re-stamps P via N2).
    const linkToAccountId = mode === 'link' ? await canonical(req.session.accountId) : null;
    const issueMode = mode === 'link' ? 'link' : 'signin';
    const next = mode === 'link' ? safeNext(body.next) : null;
    if (mode === 'link') req.session.emailLinkNext = next;

    try {
      // Refusals are silent (the check-inbox page below) and log the reason only.
      let refusal = null;
      if (await magicLinkStore.recentCountForEmail(emailNorm) >= EMAIL_SEND_THROTTLE_MAX) refusal = 'recipient-throttle';
      else if (await magicLinkStore.recentCountForEmail(emailNorm, EMAIL_SEND_DAILY_WINDOW_MS) >= EMAIL_SEND_DAILY_MAX) refusal = 'recipient-daily-cap';
      if (refusal) {
        console.warn(`[email-auth] send refused: ${refusal}`);
      } else {
        const { token } = await magicLinkStore.issue({
          emailNorm,
          mode: issueMode,
          linkToAccountId,
          requestNonceHash: sha256Hex(req.session.emailRequestNonce),
        });
        await checkSendVolume();
        const url = linkUrl(req, token);
        const lead = mode === 'link' ? 'Confirm this email for your Harbour account' : 'Sign in to Harbour';
        const text = `${lead}:\n\n${url}\n\nThis link works once, for 15 minutes. If you didn't ask for it, ignore this email.`;
        await transport.send({
          to: emailNorm,
          subject: mode === 'link' ? 'Confirm your email for Harbour' : 'Your Harbour sign-in link',
          text,
          html: `<p><a href="${url}">${lead}</a></p><p>This link works once, for 15 minutes. If you didn't ask for it, ignore this email.</p>`,
        });
      }
    } catch (err) {
      // Logged without the address or token; the page below is unchanged.
      console.error('[email-auth] email link issue failed:', err?.name || 'Error');
    }

    await saveSession(req.session);
    // Identical for every address, throttled or not, sent or not.
    res.send(renderEmailCheckInboxPage());
  });

  router.get('/auth/email/confirm', async (req, res) => {
    if (!transport) return unavailable(res);
    setConfirmPageHeaders(res);
    const t = req.query?.t;
    const link = await magicLinkStore.peek(t);
    // Only a well-formed live token has a page; unknown/expired is a 410.
    if (!link) return res.status(410).send(renderEmailLinkExpiredPage());

    // Minted even on the refusal pages below, so the POST-side guards stand on
    // their own rather than relying on a missing button.
    const nonce = mintConfirmNonce(req.session, t, now());
    await saveSession(req.session);

    if (link.mode === 'link') {
      // S3: a link-mode token is bound to the account that requested it; the
      // confirming session must be that same canonical account. A different
      // browser, or a session that switched account, is refused without
      // touching the token.
      if (!(await sameCanonicalAccount(req.session.accountId, link.linkToAccountId))) {
        return res.status(409).send(renderEmailLinkWrongBrowserPage({ token: t, nonce }));
      }
      return res.send(renderEmailLinkConfirmPage({ email: link.emailNorm, token: t, nonce, next: safeNext(req.session.emailLinkNext) }));
    }

    if (req.session.accountId) {
      if (!(await emailIsOnLiveAccount(req.session.accountId, link.emailNorm))) {
        return res.status(409).send(renderEmailConfirmSignedInRefusedPage({ email: link.emailNorm }));
      }
      return res.send(renderEmailConfirmPage({ email: link.emailNorm, token: t, nonce, alreadySignedIn: true }));
    }

    const requestNonce = req.session.emailRequestNonce;
    const otherDevice = !requestNonce || !link.requestNonceHash || sha256Hex(requestNonce) !== link.requestNonceHash;
    res.send(renderEmailConfirmPage({ email: link.emailNorm, token: t, nonce, otherDevice }));
  });

  router.post('/auth/email/confirm', async (req, res) => {
    if (!transport) return unavailable(res);
    setConfirmPageHeaders(res);
    const { t, nonce } = req.body || {};
    const retryUrl = typeof t === 'string' && WELL_FORMED_TOKEN.test(t) ? `/auth/email/confirm?t=${t}` : null;

    // (a) A browser that says this POST came from another site is refused.
    //     Absent (older or non-browser clients) is let through to (b).
    const fetchSite = req.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin') {
      return res.status(403).send(renderEmailConfirmRefusedPage({ retryUrl }));
    }
    // (b) This browser's own confirm nonce for this token. No DB call yet.
    if (!verifyAndClearConfirmNonce(req.session, { t, nonce }, now())) {
      return res.status(403).send(renderEmailConfirmRefusedPage({ retryUrl }));
    }

    // (b′) The token's mode decides which guard runs, BEFORE consume — a
    //      refusal consumes nothing.
    const link = await magicLinkStore.peek(t);
    if (!link) return res.status(410).send(renderEmailLinkExpiredPage());

    if (link.mode === 'link') {
      // S3: the confirming session must be the canonical account the token was
      // minted for. A throwing canonical resolver degrades to the raw ids →
      // mismatch → refused (F16), never failed open.
      if (!(await sameCanonicalAccount(req.session.accountId, link.linkToAccountId))) {
        return res.status(409).send(renderEmailLinkWrongBrowserPage({ token: t, nonce }));
      }
    } else {
      // N2: a live account may only re-confirm an address it already holds.
      const liveAccountId = req.session.accountId || null;
      if (liveAccountId && !(await emailIsOnLiveAccount(liveAccountId, link.emailNorm))) {
        return res.status(409).send(renderEmailConfirmSignedInRefusedPage({ email: link.emailNorm }));
      }
    }

    // (c) Spend the link: exactly one concurrent confirm wins.
    const consumed = await magicLinkStore.consume(t);
    if (!consumed) return res.status(410).send(renderEmailLinkExpiredPage());
    const emailNorm = consumed.emailNorm;

    // (c′) Re-check after consume, closing the gap between (b′) and (c). The
    //      token is spent if this refuses, which is harmless: nothing attached.
    if (consumed.mode === 'link') {
      if (!(await sameCanonicalAccount(req.session.accountId, consumed.linkToAccountId))) {
        return res.status(409).send(renderEmailLinkWrongBrowserPage({ consumed: true }));
      }
      return await completeLinkMode(req, res, { emailNorm, next: req.body?.next });
    }
    const liveAccountId = req.session.accountId || null;
    if (liveAccountId && !(await emailIsOnLiveAccount(liveAccountId, emailNorm))) {
      return res.status(409).send(renderEmailConfirmSignedInRefusedPage({ email: emailNorm }));
    }

    // Carry manifest across regenerate(), as routes/auth.js's Linear callback does.
    const existingWorkspaces = req.session.workspaces || [];
    const existingAccountId = req.session.accountId;
    const existingIdentityAuthenticatedAt = req.session.identityAuthenticatedAt;
    // LIN-4701: the lost list carries only across a regenerate that keeps the account (N2 above admits a live account
    // only for an address already on it, so a live account here is the same one). A fresh sign-in starts without it.
    const existingLost = lostWorkspacesToCarry(req.session);

    await new Promise((resolve) => {
      req.session.regenerate(async (regenerateErr) => {
        try {
          if (regenerateErr) {
            console.error('[email-auth] session regeneration error:', regenerateErr);
            res.status(500).send(renderEmailConfirmRefusedPage({ retryUrl: null }));
            return;
          }
          req.session.workspaces = existingWorkspaces;
          if (existingAccountId) req.session.accountId = existingAccountId;
          if (existingIdentityAuthenticatedAt !== undefined) req.session.identityAuthenticatedAt = existingIdentityAuthenticatedAt;
          carryLostWorkspaces(req.session, existingLost);

          // Identity-only sign-in: a null workspace writes no edge.
          const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'email', emailNorm, {}, null);
          if (!established.ok) {
            if (established.conflict) {
              // Unreachable by construction: (b′)/(c′) admit a live account
              // only when the address is already on it, and with no live
              // account there is nothing to conflict with. S2 never turns a
              // conflict into a merge offer (N2), so refuse.
              console.error('[email-auth] invariant violation: sign-in-mode email confirm returned an account conflict; refused, no merge offered');
              await saveSession(req.session);
              res.status(409).send(renderEmailConfirmSignedInRefusedPage({ email: emailNorm }));
              return;
            }
            // A stale, unresolvable session.accountId: the shared
            // non-mergeable arm clears it and renders the conflict page.
            await respondToAccountConflict({ req, res, established, workspace: null, mode: 'new', returnUrlKey: null, identityLabel: 'email', reauthUrl: '/auth/email', provider: 'email' });
            return;
          }

          // regenerate() wiped the session: rehydrate the durable preferences
          // (OpenRouter key, features, north star, theme) for this account.
          if (userPreferencesStore) {
            const savedPrefs = await userPreferencesStore.getUserPreferences(established.accountId);
            applyUserPreferencesToSession(req.session, savedPrefs);
          }

          // LIN-4701 (D1/D3): the account's workspaces, rebuilt from its live edges and Connections across the merge
          // group, so a new device shows the same list. It replaces the bare copy-over as the source of the list;
          // the copied entries stay, and the reconcile vouches only for what the account can rebuild.
          if (workspaceRestore) await workspaceRestore.reconcile(req.session);
          // The band names the address this person just signed in with (the reconcile set the account's first).
          req.session[ACCOUNT_EMAIL_FIELD] = emailNorm;

          const firstWorkspace = req.session.workspaces[0];
          if (firstWorkspace) req.session.activeWorkspaceId = firstWorkspace.id;
          await saveSession(req.session);
          if (req.session.theme) setThemeCookie(res, req.session.theme);
          res.redirect(firstWorkspace ? `/workspace/${encodeURIComponent(firstWorkspace.urlKey)}/` : '/account');
        } catch (err) {
          console.error('[email-auth] confirm failed after regenerate:', err?.name || 'Error');
          if (!res.headersSent) res.status(500).send(renderEmailConfirmRefusedPage({ retryUrl: null }));
        } finally {
          resolve();
        }
      });
    });
  });

  return router;
}
