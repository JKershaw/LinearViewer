/**
 * Session-changing routes: POST does the work, GET only asks (LIN-4682).
 *
 * `/logout` and the four sign-in starts (`/auth/linear`, `/auth/github`, `/auth/github-projects`,
 * `/auth/jira/oauth`) write the session: sign-out destroys it, a start overwrites `oauthState` and `oauthIntent`
 * (and the GitHub family's held-entry stash). The cookie is `sameSite: 'lax'`, so a top-level GET from any other
 * site carries it, and a plain cross-site link could sign a person out or break a sign-in they have in progress.
 *
 * A cross-site POST does not carry a Lax cookie (lib/session-options.js), so the POST needs no CSRF token: from
 * another site it arrives with no session and has nothing to change. Same-site, it is the button the person pressed.
 *
 * The GET writes nothing and draws the Continue page (`renderContinuePage`): one button POSTing to the same path and
 * query. So every link anyone still emits, a bookmark, an old email, a redirect out of a GET (the GitHub install
 * flow's restart, Linear's add-source fallback), still works, one click slower. The paths are listed once, in
 * lib/components/post-only.js, which is what every page's control reads.
 */
import { renderContinuePage } from './render-pages.js';
import { POST_ONLY_PATHS } from './components/post-only.js';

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
  router.post(path, handler);
  router.get(path, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (unavailable && unavailable(req, res)) return;
    res.send(renderContinuePage({ action: continueActionFor(path, req), ...words }));
  });
}
