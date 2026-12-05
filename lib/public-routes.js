/**
 * The one list of what a signed-out request may reach, and the gate that enforces it (LIN-4683).
 *
 * Default-deny: `signedOutGate` (mounted once in `server.js`, right after the PAT session) refuses a
 * request with no signed-in session unless `PUBLIC_ROUTES` names its method and path. A route, or a
 * root `app.use` that answers by testing `req.path`, that is registered after the gate and not named
 * here answers a signed-out request with the gate's refusal, whatever its handler does. A signed-in
 * request is never touched: the per-handler checks (`workspaceFromUrl` and the rest) stay the second
 * layer, and they alone decide which workspace a session may act on.
 *
 * The same list is the signed-out route census's table (LIN-4640): the census's comparison
 * (`tests/unit/lib/signed-out-routes.js`) and `tests/unit/lin-4640-signed-out-route-census.test.js`
 * import it from here; the census boots the server and checks every row, every
 * live route and the layers mounted before the gate. A route a signed-out visitor needs gets a row
 * here with its reason, or the gate refuses it.
 *
 * Static `public/` is outside the gate (express.static answers before it); the census checks that
 * directory holds only code and assets.
 *
 * `isAuthExemptPath` (`lib/guest-task-path.js`) is a different question (which paths skip session
 * mint and token refresh); every path it exempts has a row here (census check 5).
 */
import Layer from 'express/lib/router/layer.js';
import { unauthorized } from './errors.js';
import { signInClosedFor, EMAIL_SIGN_IN_PATH } from './sign-in-policy.js';

/**
 * A row: a route a signed-out request reaches.
 *  - `refuses: true` marks a route under the sign-in-exempt `/auth/` prefix (`isAuthExemptPath`) whose
 *    handler itself refuses a signed-out request; the census checks that it refuses.
 *  - kind `credential` is a prefix row (`*`) for the APIs that carry their own credential (a bearer
 *    token, not a session): the gate lets a signed-out request through to the route's own check, and
 *    the census checks every live route under it still refuses a request with no credential.
 *  - `unscanned` (LIN-4682) is the reason a GET row that answers a signed-out visitor with an HTML page
 *    is not in the hourly public-page secret scan (`BASE_PUBLIC_PAGES`, lib/scan-public-pages.js).
 *    Such a row is scanned or says why not: the census's check 7 fails on any that does neither.
 *  - `emailOnly` (LIN-4702) is what the row is under `HARBOUR_SIGN_IN=email` (lib/sign-in-policy.js), and every
 *    `sign-in`, `account` and `token` row that does not refuse says it (`tests/unit/lin-4702-email-only-census.test.js`):
 *      `redirect`      a provider or local sign-in start: the gate sends a session with no account to `/auth/email`
 *                      before the handler runs (`emailFirstRedirect` below);
 *      `seam`          a callback or pick that only follows a start: reached with a valid OAuth state or pending pick,
 *                      it ends at `establishAccount`, which refuses a session with no account (lib/account-session.js);
 *      `email`         the email door itself;
 *      `needs-account` acts only for a session that already holds an account;
 *      `not-sign-in`   signs nobody in (sign-out, a share token, a fixed file).
 * @typedef {{method: string, path: string, kind: 'page'|'asset'|'sign-in'|'account'|'token'|'probe'|'credential', reason: string, refuses?: boolean, unscanned?: string, emailOnly?: 'redirect'|'seam'|'email'|'needs-account'|'not-sign-in'}} PublicRow
 */

const page = (path, reason, unscanned) => ({ method: 'GET', path, kind: 'page', reason, ...(unscanned ? { unscanned } : {}) });
/**
 * LIN-4682: a GET to a session-changing path writes nothing and draws a Continue form that posts to it
 * (lib/post-only-routes.js); the POST row beside it is the work.
 */
const CONTINUE_PAGE = 'renders a Continue form that posts to the same URL; writes nothing (LIN-4682, lib/post-only-routes.js)';
const CONTINUE_UNSCANNED = 'the Continue form: fixed words and the request\'s own path and query, no configuration or data';
const asset = (path) => ({ method: 'GET', path, kind: 'asset', reason: 'a browser library or shared leaf module served from node_modules or lib/ (lib/vendor-assets.js); code, never data' });
const signIn = (method, path, reason) => ({ method, path, kind: 'sign-in', reason });
const token = (method, path, reason) => ({ method, path, kind: 'token', reason });
const credential = (path, reason) => ({ method: 'ALL', path, kind: 'credential', reason });

/** @type {readonly PublicRow[]} */
export const PUBLIC_ROUTES = Object.freeze([
  { method: 'GET', path: '/health', kind: 'probe', reason: 'the deploy healthcheck: a static {status:"ok"}, no DB read (server.js)' },

  asset('/purify.min.js'),
  asset('/marked.min.js'),
  asset('/chart.umd.min.js'),
  asset('/lib/cost-format.js'),
  asset('/lib/time-words.js'),
  asset('/lib/question-record-card.js'),
  asset('/lib/task-page-href.js'),
  asset('/lib/prompt-filename.js'),
  asset('/lib/transcript.js'),
  asset('/lib/state-words.js'),

  page('/', 'the landing page; redirects a signed-in visitor into the workspace'),
  page('/swipe/:identifier?', 'the landing\'s swipe demo over sample data; redirects a signed-in visitor', 'the same preview frame and sample data (lib/sample-data/) as /swim and /ship, which are scanned; it embeds no secret-bearing value of its own'),
  page('/swim', 'the landing\'s swim demo over sample data; redirects a signed-in visitor'),
  page('/ship', 'the landing\'s ship demo over sample data; redirects a signed-in visitor'),
  page('/privacy', 'the privacy policy', 'static legal text in the public frame: its only scripts are the shared, hashed ones every scanned page carries'),
  page('/terms', 'the terms', 'static legal text in the public frame: its only scripts are the shared, hashed ones every scanned page carries'),
  page('/archive/:n(\\d+)', 'a numbered public archive document (scanned hourly by lib/scan-public-pages.js)'),
  page('/styleguide', 'the public style guide', 'fixed app markup rendered from code; no configuration or data reaches it'),
  page('/templates', 'the public prompt-template catalogue: app text, no workspace data', 'app text rendered from the template definitions in code; no configuration or workspace data reaches it'),
  page('/kpis', 'instance-wide aggregate counts; lib/kpi-stats.js is the privacy boundary'),
  page('/getting-started', 'the agent onboarding guide (LIN-4085)'),
  page('/getting-started.md', 'the agent onboarding guide as Markdown (LIN-4085)'),
  page('/library', 'the public Library index (LIN-3344)'),
  page('/library/:slug', 'a public Library document'),
  page('/library/:slug.md', 'a public Library document as Markdown'),
  page('/library/doc/:slug', 'a public Library repo doc'),
  page('/library/doc/:slug.md', 'a public Library repo doc as Markdown'),
  page('/library/figures/*', 'a public Library figure'),
  page('/sitemap.xml', 'the public sitemap (Library pages)'),
  page('/robots.txt', 'robots rules'),

  { ...signIn('GET', '/auth/linear', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED, emailOnly: 'redirect' },
  { ...signIn('POST', '/auth/linear', 'starts Linear OAuth (POST only: it overwrites the sign-in state, LIN-4682)'), emailOnly: 'redirect' },
  { ...signIn('GET', '/auth/callback', 'Linear OAuth callback; checks state against the session'), emailOnly: 'seam' },
  { ...signIn('GET', '/auth/github', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED, emailOnly: 'redirect' },
  { ...signIn('POST', '/auth/github', 'starts GitHub sign-in (POST only: it overwrites the sign-in state, LIN-4682)'), emailOnly: 'redirect' },
  { ...signIn('GET', '/auth/github/callback', 'GitHub sign-in callback; checks state against the session'), emailOnly: 'seam' },
  { ...signIn('POST', '/auth/github/link', 'GitHub installation pick; needs a pending pick in the session'), emailOnly: 'seam' },
  { ...signIn('GET', '/auth/github-projects', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED, emailOnly: 'redirect' },
  { ...signIn('POST', '/auth/github-projects', 'starts GitHub Projects sign-in (POST only: it overwrites the sign-in state, LIN-4682)'), emailOnly: 'redirect' },
  { ...signIn('GET', '/auth/github-projects/callback', 'GitHub Projects callback; checks state against the session'), emailOnly: 'seam' },
  { ...signIn('POST', '/auth/github-projects/link', 'GitHub Projects installation pick; needs a pending pick in the session'), emailOnly: 'seam' },
  { ...signIn('GET', '/auth/jira', 'the Jira API-token add-source form; add-source only, so with no session it 403s (LIN-4678)'), refuses: true, emailOnly: 'redirect' },
  { ...signIn('POST', '/auth/jira/link', 'adds a Jira API-token source to a signed-in account; never a sign-in, so with no session it 403s (LIN-4678)'), refuses: true, emailOnly: 'redirect' },
  { ...signIn('GET', '/auth/jira/oauth', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED, emailOnly: 'redirect' },
  { ...signIn('POST', '/auth/jira/oauth', 'starts Jira OAuth (POST only: it overwrites the sign-in state, LIN-4682)'), emailOnly: 'redirect' },
  { ...signIn('GET', '/auth/jira/oauth/callback', 'Jira OAuth callback; checks state against the session'), emailOnly: 'seam' },
  { ...signIn('POST', '/auth/jira/oauth/link', 'Jira site pick; needs a pending pick in the session'), emailOnly: 'seam' },
  { ...signIn('POST', '/auth/merge/confirm', 'confirms an account merge; needs a pending merge in the session'), emailOnly: 'needs-account' },
  { ...signIn('GET', '/auth/email', 'the email sign-in page'), unscanned: 'a fixed form: its words and the request\'s own query, no configuration or data', emailOnly: 'email' },
  { ...signIn('GET', '/auth/email/register', 'adds an email to a signed-in account; with no session it redirects to /'), refuses: true },
  { ...signIn('GET', '/auth/email/reproof', 're-proves a signed-in account\'s email; with no session it redirects to /'), refuses: true },
  { ...signIn('POST', '/auth/email/send', 'sends a magic link; rate-limited per address and per email'), emailOnly: 'email' },
  { ...signIn('GET', '/auth/email/confirm', 'the magic-link landing; the link token is the credential'), emailOnly: 'email' },
  { ...signIn('POST', '/auth/email/confirm', 'redeems a magic link; the link token is the credential'), emailOnly: 'email' },
  { ...signIn('GET', '/logout', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED, emailOnly: 'not-sign-in' },
  { ...signIn('POST', '/logout', 'signs out (POST only, LIN-4682); harmless with no session'), emailOnly: 'not-sign-in' },

  // Under the sign-in-exempt `/auth/` prefix, but the handler itself needs a session: checked to refuse.
  { ...signIn('POST', '/auth/merge/decline', 'declines a pending account merge; with no session it redirects to /'), refuses: true },
  { ...signIn('GET', '/auth/openrouter', 'connects OpenRouter to a signed-in account'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/begin', 'starts the OpenRouter connect for a signed-in account'), refuses: true },
  { ...signIn('GET', '/auth/openrouter/callback', 'the OpenRouter connect callback, for a signed-in account'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/disconnect', 'disconnects OpenRouter from a signed-in account'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/consent', 'records a signed-in account\'s OpenRouter consent'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/consent/clear', 'clears a signed-in account\'s OpenRouter consent'), refuses: true },

  { method: 'POST', path: '/workspace/new', kind: 'account', reason: 'creates a local workspace and signs the visitor in to it: the one route that makes an account with no credential; needs a nonce from the form a page rendered, same-origin, five an hour per address (LIN-4687)', emailOnly: 'redirect' },

  { ...token('GET', '/t/:token', 'the guest task page; the share token is the credential (lib/task-share-store.js)'), emailOnly: 'not-sign-in' },
  { ...token('GET', '/t/:token/state', 'the guest task page state; the share token is the credential'), emailOnly: 'not-sign-in' },
  { ...token('GET', '/t/:token/timeline', 'the guest task timeline; the share token is the credential'), emailOnly: 'not-sign-in' },
  { ...token('GET', '/runner-kit/:file', 'the runner kit files; a fixed allow-list of file names, code not data (routes/runner-kit.js)'), emailOnly: 'not-sign-in' },
  { ...token('GET', '/connect/:provider/held', 'a held connection link; the held id in the session or query is the credential (routes/held-connection.js)'), emailOnly: 'redirect' },
  { ...token('POST', '/connect/:provider/held/bind', 'binds a held connection; needs the held id'), emailOnly: 'redirect' },

  // The APIs a local agent, the runner and the dispatch consumer call with a bearer token and no
  // session (the reasons below say who calls each). Each route's own check
  // (authenticateProxyToken, authenticateDispatchToken, the token exchange) is the credential test;
  // the census checks every live route under these still refuses a request with no credential.
  credential('/api/proxy/*', 'the Workspace API proxy: a proxy bearer token (routes/proxy*.js, authenticateProxyToken)'),
  credential('/api/dispatch/*', 'the dispatch consumer API: a dispatch or feedback bearer token (routes/dispatch.js, authenticateDispatchToken)'),
]);

/**
 * An Express route path as the anchored regexp Express routes it by. Express's own Layer (imported
 * above), so a row matches exactly the requests Express would route to it: the same path-to-regexp
 * version, case-insensitive, one optional trailing slash, the same `:param`, `?`, `(\d+)` and `*`
 * pieces. No percent-decoding and no `//` collapsing, as in routing: Express 404s `/%74/x` and
 * `//t/x`, so they match no row.
 *
 * @param {string} path
 * @returns {RegExp}
 */
export function routePattern(path) {
  return new Layer(path, { sensitive: false, strict: false, end: true }, () => {}).regexp;
}

const COMPILED = PUBLIC_ROUTES.map(row => ({ method: row.method, pattern: routePattern(row.path), emailOnly: row.emailOnly }));

/** The row this request matches, by the same rule as `isPublicRoute`, or null. */
function matchRow(method, path) {
  if (typeof method !== 'string' || typeof path !== 'string') return null;
  const m = method.toUpperCase();
  return COMPILED.find(row => (row.method === 'ALL' || row.method === m || (m === 'HEAD' && row.method === 'GET')) && row.pattern.test(path)) || null;
}

/**
 * Whether the list names this request: a row of the same method (HEAD is answered by a GET route, as
 * in Express; an `ALL` row takes every method) whose path pattern matches `path` (`req.path`).
 *
 * @param {string} method
 * @param {string} path
 * @returns {boolean}
 */
export function isPublicRoute(method, path) {
  return matchRow(method, path) !== null;
}

/**
 * LIN-4702 (D6 of plan-38a81de8): whether the email-only policy sends this request to `/auth/email` instead of its
 * handler. True only under `HARBOUR_SIGN_IN=email`, for a row marked `emailOnly: 'redirect'` (a provider or local
 * sign-in start), when the session holds no account (`signInClosedFor`, lib/sign-in-policy.js, the seam's own test).
 * `establishAccount` refuses exactly that session (a legacy one holding workspaces and no account included), so the start sends it to email
 * before an OAuth round trip that could only end in that refusal. A session with an account goes on: adding a
 * workspace is not a way in. Unset, this is never true and the gate is as before.
 *
 * @param {import('express').Request} req
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export function emailFirstRedirect(req, env = process.env) {
  if (!signInClosedFor(req.session, env)) return false;
  return matchRow(req.method, req.path)?.emailOnly === 'redirect';
}

/**
 * Signed in: the session holds a workspace, or an account (an email-only account has no workspace
 * and is signed in). The one test: `lib/pat-session.js` asks it before auto-login too, so a session PAT
 * leaves alone is one the gate passes.
 *
 * @param {object|undefined} session
 * @returns {boolean}
 */
export function isSignedIn(session) {
  return Boolean(session && ((Array.isArray(session.workspaces) && session.workspaces.length > 0) || session.accountId));
}

/**
 * The one answer to a signed-out request: a JSON 401 for an API path, a redirect to `/` (the
 * landing page, where sign-in is) for any other. The gate and `workspaceFromUrl` (`server.js`)
 * both call it, so the two cannot drift apart.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export function refuseSignedOut(req, res) {
  if (req.path.includes('/api/')) return unauthorized.json(res, 'Not authenticated');
  return res.redirect('/');
}

/**
 * The default-deny gate. A signed-in request, or a signed-out one the list names, goes on. Any
 * other signed-out request is refused with `refuseSignedOut`. Under the email-only policy a sign-in start
 * is first sent to the email door (`emailFirstRedirect`). A plain function with no state, so
 * nothing per key needs registering.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function signedOutGate(req, res, next) {
  // LIN-4702: before the signed-in test, since a session with workspaces but no account is signed in and still
  // has no account for a provider start to sign it in to. 303, so a POST start arrives at the email page as a GET.
  if (emailFirstRedirect(req)) return res.redirect(303, EMAIL_SIGN_IN_PATH);
  if (isSignedIn(req.session) || isPublicRoute(req.method, req.path)) return next();
  return refuseSignedOut(req, res);
}
