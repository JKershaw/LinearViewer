/**
 * Session-changing routes: POST does the work, GET only asks (LIN-4682).
 *
 * `/logout` and the four sign-in starts (`/auth/linear`, `/auth/github`, `/auth/github-projects`,
 * `/auth/jira/oauth`) write the session: sign-out destroys it, a start overwrites `oauthState` and `oauthIntent`
 * (and the GitHub family's held-entry stash). The cookie is `sameSite: 'lax'`, so a top-level GET from any other
 * site carries it, and a plain cross-site link could sign a person out or break a sign-in they have in progress.
 *
 * A cross-site POST does not carry a Lax cookie (lib/session-options.js), but that alone is not enough: a start that
 * arrives with no cookie mints a new session and answers `Set-Cookie`, and a browser stores a Lax cookie from the
 * response to a cross-site top-level navigation (RFC 6265bis 5.7), POST included. An auto-submitting form on any site
 * would replace the person's `connect.sid`: signed out, and a sign-in in progress broken (finding-1284b529). So the
 * POST runs only for a request the browser says is same-origin (`isCrossSiteRequest`); anything else gets the
 * Continue page with a 403 and writes nothing, so a person who did mean it still has the button, one click away.
 * The gate reads browser-set headers only on top of POST, never instead of it: a request that names neither header
 * (an older browser, curl) passes, and such a client cannot be driven by another site's form anyway in the browsers
 * that omit both (every current one sends Origin on a form POST).
 *
 * The GET writes nothing and draws the Continue page (`renderContinuePage`): one button POSTing to the same path and
 * query. So every link anyone still emits, a bookmark, an old email, a redirect out of a GET (the GitHub install
 * flow's restart, Linear's add-source fallback), still works, one click slower. The paths are listed once, in
 * lib/components/post-only.js, which is what every page's control reads.
 */
import { renderContinuePage } from './render-pages.js';
import { POST_ONLY_PATHS } from './components/post-only.js';
import { configuredPublicOrigin } from './public-origin.js';

/**
 * Whether the browser says this request came from somewhere other than this server's own pages.
 *
 * `Sec-Fetch-Site` is authoritative when present (the browser sets it, a page cannot): only `same-origin` passes, as
 * on POST /auth/email/confirm (routes/email-auth.js). `same-site` (a sibling subdomain) and `none` are refused too:
 * nothing of ours submits these forms from either. Without it, `Origin` decides: it must name this server, either as
 * the Host the request came in on or as the configured `PUBLIC_ORIGIN`; `null` (an opaque origin) does not. With
 * neither header the request passes: that is not a browser following another site's form.
 *
 * @param {{ headers?: Object<string, string|undefined> }} req
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export function isCrossSiteRequest(req, env = process.env) {
  // `req.headers` (lower-cased by Node), not `req.get`: route tests drive handlers with plain request objects.
  const headers = req.headers || {};
  const fetchSite = headers['sec-fetch-site'];
  if (fetchSite) return fetchSite !== 'same-origin';
  const origin = headers.origin;
  if (origin === undefined) return false;
  let parsed;
  try { parsed = new URL(origin); } catch { return true; }
  if (parsed.origin === 'null') return true;
  if (parsed.origin === configuredPublicOrigin(env)) return false;
  return parsed.host !== headers.host;
}

/**
 * The Continue page's action: the route's own path and the request's query string. The path is the registered one,
 * never the request's, so the form can only post back to this route.
 * @param {string} path
 * @param {import('express').Request} req
 * @returns {string}
 */
export function continueActionFor(path, req) {
  const url = req.originalUrl || '';
  const q = url.indexOf('?');
  return q === -1 ? path : `${path}${url.slice(q)}`;
}

/**
 * Registers `handler` on POST `path`, and on GET a Continue page that writes nothing.
 *
 * @param {import('express').Router} router
 * @param {string} path - one of POST_ONLY_PATHS
 * @param {import('express').RequestHandler} handler - the session-changing work
 * @param {{ title: string, subtitle: string, button: string, testid: string,
 *   unavailable?: (req: import('express').Request, res: import('express').Response) => boolean }} words - the Continue
 *   page's words. `unavailable`, when given, answers a door this server has not configured (the same 503 the POST
 *   would give) and returns true, so a GET never offers a button that leads to a 503. It must not write the session.
 */
export function servePostOnly(router, path, handler, { unavailable, ...words }) {
  // The list every page's control reads is the list of what is served this way: a path missing from it would be drawn
  // as a plain link to a GET that only asks.
  if (!POST_ONLY_PATHS.includes(path)) throw new Error(`servePostOnly: ${path} is not in POST_ONLY_PATHS (lib/components/post-only.js)`);
  const continuePage = (req) => renderContinuePage({ action: continueActionFor(path, req), ...words });
  router.post(path, (req, res, next) => {
    if (!isCrossSiteRequest(req)) return handler(req, res, next);
    // Before the handler, so nothing touches the session: no new session, no Set-Cookie, no redirect.
    res.set('Cache-Control', 'no-store');
    res.status(403).send(continuePage(req));
  });
  router.get(path, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (unavailable && unavailable(req, res)) return;
    res.send(continuePage(req));
  });
}
