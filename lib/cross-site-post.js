/**
 * Is this state-changing request from another site? (LIN-4687, for LIN-4677)
 *
 * A form nonce (lib/form-nonce.js) is not bound to a browser, so on its own it
 * does not stop another site from posting a freshly fetched nonce through a
 * visitor's signed-in browser. This check does: stateless, and read from
 * headers the browser sets and a page cannot forge.
 *
 *   1. `Sec-Fetch-Site` present: only `same-origin` or `none` (typed or
 *      bookmarked navigation) pass. `same-site` (a sibling subdomain) and
 *      `cross-site` are refused, as on the email confirm (routes/email-auth.js).
 *   2. Otherwise `Origin` present: it must be this server's, `publicOrigin`
 *      (lib/public-origin.js): the configured public origin, or with none
 *      configured the origin the request arrived on. `null` (an opaque origin)
 *      is refused. Host and protocol are read only there (the LIN-3692 scan in
 *      tests/unit/response-headers.test.js).
 *   3. Neither header (an older browser or a non-browser client): passes. Such
 *      a client is not riding anyone's cookies; the nonce and limiter still apply.
 */
import { publicOrigin } from './public-origin.js';

const PASSING_FETCH_SITES = new Set(['same-origin', 'none']);

/**
 * @param {{ get: (name: string) => (string|undefined), protocol: string }} req
 * @param {{ env?: Object }} [options]
 * @returns {null|'sec-fetch-site'|'origin'} null when the request may proceed, else why it is refused
 */
export function crossSiteRefusalReason(req, { env = process.env } = {}) {
  const fetchSite = req.get('sec-fetch-site');
  if (fetchSite !== undefined && fetchSite !== '') {
    return PASSING_FETCH_SITES.has(fetchSite.toLowerCase()) ? null : 'sec-fetch-site';
  }
  const origin = req.get('origin');
  if (origin === undefined || origin === '') return null;
  return origin.toLowerCase() === publicOrigin(req, { env }).toLowerCase() ? null : 'origin';
}
