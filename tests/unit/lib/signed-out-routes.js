// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The signed-out route census comparison (LIN-4640), over the app's one public list (LIN-4683).
 *
 * `PUBLIC_ROUTES` lives in lib/public-routes.js: it names every route a signed-out request is meant
 * to reach, each with a reason, and `signedOutGate` (mounted in server.js) refuses every other
 * signed-out request. This module reads that list (its importers import it from lib/, never from
 * here) and holds the census's own tables (the
 * path-scoped middleware, the layers before the gate, the static files) and its comparison. The
 * census test (tests/unit/lin-4640-signed-out-route-census.test.js) boots the real server, lists its
 * routes and layers with tests/unit/helpers/route-census-hook.mjs, probes each route, and hands the
 * results to `compareCensus` here. A new route fails CI until it is decided: a row with its reason,
 * or a refusal (which the gate gives it by default).
 *
 * What the census proves, and what it does not:
 *   - It proves the ANSWER to a signed-out request (and to another account's cookie). It does not
 *     prove a route has no side effect.
 *   - A `token` row is reached by a signed-out visitor holding a value (a share token, a held-link
 *     id, a file name). The census sends a well-formed but unknown value; it cannot prove the route
 *     refuses a well-formed WRONG value that happens to exist. That is the row's own tests' job.
 *   - A `sign-in` row answers whatever its flow answers to an empty request; the census records
 *     that it is open, not that the flow is sound (tests/unit/*jira-auth*, *email-auth* do that).
 *   - A `credential` row passes a signed-out request to the route's own bearer check; the census
 *     proves each route under it refuses a request with no credential, not that the check is sound.
 *   - Root middleware that answers a path by testing req.path itself is not a route, so it is not
 *     listed; after the gate it cannot answer a signed-out request the list does not name, and the
 *     layers before the gate are pinned in `PRE_GATE_LAYERS` (LIN-4683).
 *
 * A plain (non-`.test.js`) module on purpose, like entrance-route-sweep.js beside it: importing a
 * `.test.js` file would register its tests a second time.
 */
import { sampleUrl } from './entrance-route-sweep.js';
import { PUBLIC_ROUTES, routePattern } from '../../../lib/public-routes.js';

/** @typedef {{method: string, path: string}} Route */
/** @typedef {import('../../../lib/public-routes.js').PublicRow} PublicRow */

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

/** The signed-out gate's layer label (lib/public-routes.js `signedOutGate`, mounted in server.js). */
export const GATE_LAYER = 'signedOutGate';

/**
 * The app's top-level layers that run BEFORE the signed-out gate, in order, audited once (LIN-4683).
 * The gate needs the session, so the layers that build it come first; everything mounted after the
 * gate cannot answer a signed-out request for a path the public list does not name. A layer here
 * can, so a new one fails the census until it is listed with what it answers. Labels are
 * `layerLabel`'s (tests/unit/helpers/route-census-hook.mjs); the census boots production, so the
 * NODE_ENV=test seams (routes/test.js and its two body parsers, also before the gate) are not here.
 *
 * @type {readonly {label: string, reason: string}[]}
 */
export const PRE_GATE_LAYERS = Object.freeze([
  { label: 'query', reason: 'Express\'s own: parses the query string; never answers' },
  { label: 'expressInit', reason: 'Express\'s own: sets up req and res; never answers' },
  { label: 'localRequestGuard', reason: 'LIN-4613 (lib/local-sign-in.js): only under HARBOUR_SIGN_IN=local, which production refuses at boot; answers 421 to a Host that is not localhost and 403 to a state-changing request from another site, each with no session; otherwise, and in every other mode, calls next()' },
  { label: 'route GET /health', reason: 'the deploy healthcheck, above the HTTPS redirect on purpose (LIN-1691); a public row, so the census checks it' },
  { label: 'clientAddressCheck', reason: 'production only, beside trust proxy (lib/client-address.js, LIN-4687): logs once whether req.ip matches X-Real-IP; never answers' },
  { label: '<anonymous>', reason: 'the production HTTPS redirect (server.js): answers only with a 301 to the same URL on https' },
  { label: '<anonymous>', reason: 'hstsHeader (lib/response-headers.js): sets a header; never answers' },
  { label: 'router', reason: 'the vendor assets router (lib/vendor-assets.js): browser libraries and shared lib/ leaves at fixed paths, each an `asset` row the census checks' },
  { label: 'serveStatic', reason: 'express.static over public/: outside the gate by design; the census checks public/ holds only code and assets' },
  { label: '<anonymous>', reason: 'defaultCacheControl (lib/response-headers.js): sets a header; never answers' },
  { label: '<anonymous>', reason: 'securityHeaders (lib/security-headers.js): sets headers on HTML; never answers' },
  { label: 'urlencodedParser', reason: 'body parser; answers only a malformed body (400) with no handler run' },
  { label: 'jsonParser', reason: 'body parser; answers only a malformed or oversized body (400/413) with no handler run' },
  { label: 'session', reason: 'express-session: loads the session the gate reads' },
  { label: 'reconcileWorkspaces', reason: 'reconciles a signed-in session\'s workspace list with its account at most once a minute (lib/account-workspace-restore.js, LIN-4701); acts only on a session with an accountId, never answers' },
  { label: 'refuseUnregisteredProviders', reason: 'drops a session entry naming a provider Harbour no longer registers to the lost list, before hydration (lib/workspace.js dropUnregisteredProviderEntries, LIN-4696); acts only on a session holding such an entry, never answers' },
  { label: 'hydrateConnections', reason: 'fills the session\'s Connection side-table (lib/connection-credential.js); never answers' },
  { label: 'frameViewerContext', reason: 'binds the request\'s viewer for the public frame (lib/components/frame.js); never answers' },
  { label: 'ensurePATSession', reason: 'PAT auto-login (lib/pat-session.js): local development only, refused at production boot (LIN-4073); signs in before the gate, never answers' },
  { label: 'ensureLocalSession', reason: 'local sign-in (lib/local-sign-in.js, LIN-4613): only under HARBOUR_SIGN_IN=local, refused at production boot; signs a signed-out GET or HEAD the browser does not mark as from another site in as the owner, before the gate; never answers' },
]);

/**
 * Static files: `express.static` over `public/` serves every file under it to anyone. These are
 * not routes, so the census checks the directory instead: every file is of a kind that is code or
 * an asset, never data. A file of another kind fails until it is listed here with a reason.
 */
export const STATIC_EXTENSIONS = Object.freeze(['.js', '.css', '.woff2', '.png', '.ico', '.svg']);
export const STATIC_FILES = Object.freeze([
  { path: 'public/fonts/OFL.txt', reason: 'the OFL-1.1 licence the self-hosted fonts must ship with (LIN-1651)' },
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
  // A `credential` row is a prefix the gate passes to the route's own bearer check: every live route
  // under it is checked to refuse a request with no credential, like a `refuses` row (LIN-4683).
  const credentialRows = table.filter(r => r.kind === 'credential');
  const exactRows = table.filter(r => r.kind !== 'credential');
  const rows = new Set(exactRows.filter(r => !r.refuses).map(keyOf));
  const refusingRows = new Set(exactRows.filter(r => r.refuses).map(keyOf));
  const liveKeys = new Set(live.map(keyOf));
  const underCredential = (route) => credentialRows.find(row => routePattern(row.path).test(censusUrl(route.path).split('?')[0]));
  const undecided = [];
  const answering = [];
  for (const route of live) {
    const key = keyOf(route);
    if (rows.has(key)) continue;
    const answer = answers.get(key);
    if (!answer) { undecided.push(`${key}: no row and never probed`); continue; }
    const { refuses, why } = refusalOf(answer);
    if (refuses) continue;
    const prefix = underCredential(route);
    const whose = refusingRows.has(key) ? 'its row says it refuses'
      : prefix ? `under the credential row ${prefix.path}, so it must refuse a request with no credential`
        : 'no row';
    answering.push(`${key}: ${whose}, and a signed-out request got ${why}`);
  }
  const stale = [
    ...[...rows, ...refusingRows].filter(k => !liveKeys.has(k)).map(k => `${k}: a row whose route is gone`),
    ...credentialRows.filter(row => !live.some(route => underCredential(route) === row)).map(row => `${keyOf(row)}: a credential row no live route sits under`)
  ];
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
  const patterns = table.filter(r => r.method === 'GET').map(r => routePattern(r.path));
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
    .filter(r => !scannedPages.some(p => routePattern(r.path).test(p)))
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
