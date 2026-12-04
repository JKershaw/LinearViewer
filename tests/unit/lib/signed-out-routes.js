/**
 * The signed-out route census table and its comparison (LIN-4640).
 *
 * `PUBLIC_ROUTES` names every route a signed-out visitor is meant to reach, each with a reason.
 * Every other route the live app registers must refuse a signed-out request. The census test
 * (tests/unit/lin-4640-signed-out-route-census.test.js) boots the real server, lists its routes
 * with tests/unit/helpers/route-census-hook.mjs, probes each, and hands the results to
 * `compareCensus` here. A new route fails CI until it is decided: a row here with its reason, or
 * a refusal.
 *
 * Access is decided handler by handler today, so this table is the one list of what is open. It is
 * the allow-list a default-deny for signed-out requests would start from (the default-deny ticket
 * filed from LIN-4640).
 *
 * What the census proves, and what it does not:
 *   - It proves the ANSWER to a signed-out request (and to another account's cookie). It does not
 *     prove a route has no side effect.
 *   - A `token` row is reached by a signed-out visitor holding a value (a share token, a held-link
 *     id, a file name). The census sends a well-formed but unknown value; it cannot prove the route
 *     refuses a well-formed WRONG value that happens to exist. That is the row's own tests' job.
 *   - A `sign-in` row answers whatever its flow answers to an empty request; the census records
 *     that it is open, not that the flow is sound (tests/unit/*jira-auth*, *email-auth* do that).
 *   - Root middleware that answers a path by testing req.path itself is invisible here (it is not
 *     a route or a path-scoped mount); default-deny (LIN-4683) is what closes it.
 *
 * A plain (non-`.test.js`) module on purpose, like entrance-route-sweep.js beside it: importing a
 * `.test.js` file would register its tests a second time.
 */
import { sampleUrl } from './entrance-route-sweep.js';

/** @typedef {{method: string, path: string}} Route */
/**
 * A row: a route a signed-out visitor reaches. `refuses: true` marks a route that sits under a
 * sign-in-exempt prefix (`isAuthExemptPath`, so no session is minted or refreshed for it) but whose
 * handler itself refuses a signed-out request; the census still checks that it refuses.
 *
 * `unscanned` (LIN-4682) is the reason a GET row that answers a signed-out visitor with an HTML page is not in the
 * hourly public-page secret scan (`BASE_PUBLIC_PAGES`, lib/scan-public-pages.js). Such a row is scanned or says why
 * not: the census's check 7 fails on any that does neither, so a new public page is decided, not missed.
 * @typedef {{method: string, path: string, kind: 'page'|'asset'|'sign-in'|'account'|'token'|'probe', reason: string, refuses?: boolean, unscanned?: string}} PublicRow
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

  { ...signIn('GET', '/auth/linear', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED },
  signIn('POST', '/auth/linear', 'starts Linear OAuth (POST only: it overwrites the sign-in state, LIN-4682)'),
  signIn('GET', '/auth/callback', 'Linear OAuth callback; checks state against the session'),
  { ...signIn('GET', '/auth/github', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED },
  signIn('POST', '/auth/github', 'starts GitHub sign-in (POST only: it overwrites the sign-in state, LIN-4682)'),
  signIn('GET', '/auth/github/callback', 'GitHub sign-in callback; checks state against the session'),
  signIn('POST', '/auth/github/link', 'GitHub installation pick; needs a pending pick in the session'),
  { ...signIn('GET', '/auth/github-projects', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED },
  signIn('POST', '/auth/github-projects', 'starts GitHub Projects sign-in (POST only: it overwrites the sign-in state, LIN-4682)'),
  signIn('GET', '/auth/github-projects/callback', 'GitHub Projects callback; checks state against the session'),
  signIn('POST', '/auth/github-projects/link', 'GitHub Projects installation pick; needs a pending pick in the session'),
  signIn('GET', '/auth/jira', 'the Jira sign-in page'),
  signIn('POST', '/auth/jira/link', 'Jira API-token sign-in: the token is the credential'),
  { ...signIn('GET', '/auth/jira/oauth', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED },
  signIn('POST', '/auth/jira/oauth', 'starts Jira OAuth (POST only: it overwrites the sign-in state, LIN-4682)'),
  signIn('GET', '/auth/jira/oauth/callback', 'Jira OAuth callback; checks state against the session'),
  signIn('POST', '/auth/jira/oauth/link', 'Jira site pick; needs a pending pick in the session'),
  signIn('POST', '/auth/merge/confirm', 'confirms an account merge; needs a pending merge in the session'),
  { ...signIn('GET', '/auth/email', 'the email sign-in page'), unscanned: 'a fixed form: its words and the request\'s own query, no configuration or data' },
  { ...signIn('GET', '/auth/email/register', 'adds an email to a signed-in account; with no session it redirects to /'), refuses: true },
  { ...signIn('GET', '/auth/email/reproof', 're-proves a signed-in account\'s email; with no session it redirects to /'), refuses: true },
  signIn('POST', '/auth/email/send', 'sends a magic link; rate-limited per address and per email'),
  signIn('GET', '/auth/email/confirm', 'the magic-link landing; the link token is the credential'),
  signIn('POST', '/auth/email/confirm', 'redeems a magic link; the link token is the credential'),
  { ...signIn('GET', '/logout', CONTINUE_PAGE), unscanned: CONTINUE_UNSCANNED },
  signIn('POST', '/logout', 'signs out (POST only, LIN-4682); harmless with no session'),

  // Under the sign-in-exempt `/auth/` prefix, but the handler itself needs a session: checked to refuse.
  { ...signIn('POST', '/auth/merge/decline', 'declines a pending account merge; with no session it redirects to /'), refuses: true },
  { ...signIn('GET', '/auth/openrouter', 'connects OpenRouter to a signed-in account'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/begin', 'starts the OpenRouter connect for a signed-in account'), refuses: true },
  { ...signIn('GET', '/auth/openrouter/callback', 'the OpenRouter connect callback, for a signed-in account'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/disconnect', 'disconnects OpenRouter from a signed-in account'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/consent', 'records a signed-in account\'s OpenRouter consent'), refuses: true },
  { ...signIn('POST', '/auth/openrouter/consent/clear', 'clears a signed-in account\'s OpenRouter consent'), refuses: true },

  { method: 'POST', path: '/workspace/new', kind: 'account', reason: 'creates a local workspace and signs the visitor in to it: the one route that makes an account with no credential' },

  token('GET', '/t/:token', 'the guest task page; the share token is the credential (lib/task-share-store.js)'),
  token('GET', '/t/:token/state', 'the guest task page state; the share token is the credential'),
  token('GET', '/t/:token/timeline', 'the guest task timeline; the share token is the credential'),
  token('GET', '/runner-kit/:file', 'the runner kit files; a fixed allow-list of file names, code not data (routes/runner-kit.js)'),
  token('GET', '/connect/:provider/held', 'a held connection link; the held id in the session or query is the credential (routes/held-connection.js)'),
  token('POST', '/connect/:provider/held/bind', 'binds a held connection; needs the held id'),
]);

/**
 * The path-scoped middleware (`app.use('/x', fn)`) the live app mounts, audited once. A middleware
 * can answer a request without being a route, so a new one fails the census until it is listed
 * here. Root middleware (`app.use(fn)`) runs for every path and is not listed.
 *
 * @type {readonly {path: string, name: string, reason: string}[]}
 */
export const KNOWN_MOUNTS = Object.freeze([
  { path: '/workspace/:urlKey', name: '<anonymous>', reason: 'the LIN-3774 secondary-binding freshness step: re-mints a held workspace\'s GitHub-family tokens; never answers, always calls next() (server.js)' },
  { path: '/workspace/:urlKey/api/proxy/tokens', name: '<anonymous>', reason: 'the Settings token admin\'s session gate (routes/proxy-tokens-admin.js)' },
  { path: '/api/proxy/runner', name: '<anonymous>', reason: 'the runner mount\'s gate (routes/proxy-runner.js)' },
  { path: '/api/proxy/runner', name: 'authenticateProxyToken', reason: 'the runner mount\'s bearer check' },
  { path: '/api/proxy/runner', name: 'requireGrantMiddleware', reason: 'the runner mount\'s take-grant check' },
  { path: '/t', name: '<anonymous>', reason: 'the guest page\'s header middleware (routes/task-share.js)' },
]);

/**
 * Static files: `express.static('public')` serves every file under `public/` to anyone. These are
 * not routes, so the census checks the directory instead: every file is of a kind that is code or
 * an asset, never data. A file of another kind fails until it is listed here with a reason.
 */
export const STATIC_EXTENSIONS = Object.freeze(['.js', '.css', '.woff2', '.png', '.ico', '.svg']);
export const STATIC_FILES = Object.freeze([
  { path: 'public/llms.txt', reason: 'the public guide for AI agents navigating the site' },
]);
/** One file the census fetches signed-out, to prove static is served publicly as assumed. */
export const STATIC_PROBE = '/llms.txt';

/** A route's key: `METHOD path`. */
export const keyOf = (r) => `${r.method} ${r.path}`;

/**
 * A concrete URL for a route path. Express's own pattern pieces are reduced first (an optional
 * `?`, a `(\d+)` constraint, a `*`), then `sampleUrl` from entrance-route-sweep.js fills the params.
 *
 * @param {string} path
 * @param {Record<string, string>} values
 */
export function censusUrl(path, values = {}) {
  const plain = path
    .replace(/:(\w+)\([^)]*\)/g, ':$1')
    .replace(/:(\w+)\?/g, ':$1')
    .replace(/\*/g, 'x');
  return sampleUrl(plain, values);
}

/** Statuses that refuse a signed-out request. */
const REFUSING_STATUSES = new Set([401, 403, 404]);

/**
 * Whether one answer refuses: 401, 403 or 404, or a redirect to `/` or to a sign-in page, and in
 * every case no session cookie set. Anything else answers: a 2xx, a 400 (a handler that read the
 * body before checking access, so a valid body would act), a 5xx, or a redirect elsewhere.
 *
 * @param {{status: number, location?: string, setsSession?: boolean}} answer
 * @returns {{refuses: boolean, why: string}}
 */
export function refusalOf({ status, location = '', setsSession = false }) {
  if (setsSession) return { refuses: false, why: `sets a session cookie (status ${status})` };
  if (REFUSING_STATUSES.has(status)) return { refuses: true, why: String(status) };
  if (status >= 300 && status < 400) {
    const to = location.split('?')[0];
    if (to === '/' || to.startsWith('/auth/')) return { refuses: true, why: `${status} to ${to}` };
    return { refuses: false, why: `${status} to ${location || '(no location)'}` };
  }
  return { refuses: false, why: String(status) };
}

/**
 * Compares the live census with the table. Pure: the self-tests feed it synthetic input.
 *
 * @param {object} input
 * @param {Route[]} input.live the routes the live app registered
 * @param {{path: string, name: string}[]} [input.liveMounts] the path-scoped middleware it mounted
 * @param {Map<string, {status: number, location?: string, setsSession?: boolean}>} input.answers
 *   the signed-out answer per route key
 * @param {readonly PublicRow[]} [input.table]
 * @param {readonly {path: string, name: string}[]} [input.mounts]
 * @returns {{undecided: string[], stale: string[], answering: string[], newMounts: string[], staleMounts: string[]}}
 */
export function compareCensus({ live, liveMounts = [], answers, table = PUBLIC_ROUTES, mounts = KNOWN_MOUNTS }) {
  const rows = new Set(table.filter(r => !r.refuses).map(keyOf));
  const refusingRows = new Set(table.filter(r => r.refuses).map(keyOf));
  const liveKeys = new Set(live.map(keyOf));
  const undecided = [];
  const answering = [];
  for (const route of live) {
    const key = keyOf(route);
    if (rows.has(key)) continue;
    const answer = answers.get(key);
    if (!answer) { undecided.push(`${key}: no row and never probed`); continue; }
    const { refuses, why } = refusalOf(answer);
    if (!refuses) answering.push(`${key}: ${refusingRows.has(key) ? 'its row says it refuses' : 'no row'}, and a signed-out request got ${why}`);
  }
  const stale = [...rows, ...refusingRows].filter(k => !liveKeys.has(k)).map(k => `${k}: a row whose route is gone`);
  const mountKey = (m) => `${m.name} at ${m.path}`;
  const known = new Set(mounts.map(mountKey));
  const seen = new Set(liveMounts.map(mountKey));
  const newMounts = [...seen].filter(k => !known.has(k));
  const staleMounts = [...known].filter(k => !seen.has(k));
  return { undecided, stale, answering, newMounts, staleMounts };
}

/**
 * Cross-account: every workspace route sent account A's key with account B's cookie must answer
 * what a key that does not exist answers. Returns the routes that answered anything else.
 *
 * @param {Map<string, {status: number}>} crossAnswers B's cookie on A's key, per route key
 * @param {Map<string, {status: number}>} missingAnswers B's cookie on a key nobody holds, per route key
 * @returns {string[]}
 */
export function crossAccountLeaks(crossAnswers, missingAnswers) {
  const out = [];
  for (const [key, answer] of crossAnswers) {
    const missing = missingAnswers.get(key);
    if (!missing) { out.push(`${key}: no answer for the missing key to compare with`); continue; }
    if (answer.status !== missing.status) out.push(`${key}: another account's key answered ${answer.status}, a missing key ${missing.status}`);
  }
  return out;
}

/**
 * Check 5: every sampled live path that `isAuthExemptPath` exempts is a table row. Derived from the
 * predicate itself, so there is no second list to drift.
 *
 * @param {Route[]} live
 * @param {(path: string) => boolean} isExempt
 * @param {readonly PublicRow[]} [table]
 * @param {Record<string, string>} [values]
 * @returns {string[]} the exempt routes with no row
 */
export function exemptWithoutRow(live, isExempt, table = PUBLIC_ROUTES, values = {}) {
  const rows = new Set(table.map(keyOf)); // a `refuses` row counts: the exemption is decided, and checked
  return live
    .filter(r => isExempt(censusUrl(r.path, values).split('?')[0]) && !rows.has(keyOf(r)))
    .map(r => `${keyOf(r)}: exempt from sign-in by isAuthExemptPath but has no row`);
}

/**
 * Check 6: every page the hourly public-page scanner scans is a public GET row. `pages` are
 * concrete paths (`/library/<slug>`), matched against the rows' patterns.
 *
 * @param {string[]} pages
 * @param {readonly PublicRow[]} [table]
 * @returns {string[]} the scanned pages no public GET row covers
 */
export function scannedWithoutRow(pages, table = PUBLIC_ROUTES) {
  const patterns = table.filter(r => r.method === 'GET').map(r => patternOf(r.path));
  return pages.filter(p => !patterns.some(re => re.test(p))).map(p => `${p}: scanned as public but no public GET row covers it`);
}

/**
 * Check 7 (LIN-4682), the other side of check 6: every public GET row that answers a signed-out visitor with an
 * HTML page is either scanned by the hourly public-page scanner or carries `unscanned` with its reason. Row 23 of
 * the 10 Nov review found `/getting-started`, `/swim` and `/ship` public and unscanned, because nothing checked this
 * direction.
 *
 * @param {string[]} htmlRowKeys the keys (`GET path`) of the rows whose signed-out GET answered 200 text/html
 * @param {string[]} scannedPages the scanner's concrete page paths
 * @param {readonly PublicRow[]} [table]
 * @returns {string[]} the HTML rows that are neither scanned nor marked `unscanned`
 */
export function htmlPagesUnscanned(htmlRowKeys, scannedPages, table = PUBLIC_ROUTES) {
  const keys = new Set(htmlRowKeys);
  return table
    .filter(r => keys.has(keyOf(r)) && !r.unscanned)
    .filter(r => !scannedPages.some(p => patternOf(r.path).test(p)))
    .map(r => `${keyOf(r)}: a public HTML page the hourly scan skips: add it to BASE_PUBLIC_PAGES (lib/scan-public-pages.js), or give its row \`unscanned\` with the reason`);
}

/** An Express 4 path pattern as an anchored regexp, for the pattern pieces this table uses. */
function patternOf(path) {
  const escape = (text) => text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  let src = '';
  let last = 0;
  for (const m of path.matchAll(/\/:(\w+)(?:\(([^)]*)\))?(\?)?|\*/g)) {
    src += escape(path.slice(last, m.index));
    if (m[0] === '*') src += '.*';
    else {
      const body = m[2] ? `(?:${m[2]})` : '[^/]+?';
      src += m[3] ? `(?:/${body})?` : `/${body}`;
    }
    last = m.index + m[0].length;
  }
  return new RegExp(`^${src}${escape(path.slice(last))}/?$`, 'i');
}
