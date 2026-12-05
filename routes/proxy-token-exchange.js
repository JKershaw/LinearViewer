/**
 * Group C token-exchange route (LIN-679 Stage 2 / LIN-2535: extracted from
 * routes/proxy.js).
 *
 * POST /api/proxy/token — the bootstrap→working-token mint (LIN-376). This is
 * the ONE unauthenticated proxy-token-surface route: it mints the credential
 * `authenticateProxyToken` would otherwise require, so it cannot require one.
 * Do not add `authenticateProxyToken` here.
 */
import { Router } from 'express';
import { jsonError } from '../lib/errors.js';
import { WORKING_TOKEN_TTL_SECONDS } from '../lib/proxy-tokens.js';
import { STAGE_PROXY_TOKEN } from '../lib/proxy-events.js';

// LIN-4689: the one 401 body every refused exchange answers, whatever the reason,
// so the response never tells a caller which tokens exist (not an oracle).
const EXCHANGE_REFUSED_MESSAGE = 'Invalid, expired, or already-exchanged bootstrap token';

// LIN-4689: the refusals of a KNOWN row, logged to that row's workspace. `unknown`
// has no workspace (server log only); `not_issued` already logged its own line in
// the store (owner re-check, revoke race, a failure after the consume).
const WORKSPACE_LOGGED_REFUSALS = new Set(['already_exchanged', 'expired', 'not_bootstrap']);

// LIN-4689: unknown-token lines per window, then one count of what was held back.
export const UNKNOWN_EXCHANGE_LOG_WINDOW_MS = 60 * 1000;
export const UNKNOWN_EXCHANGE_LOG_MAX = 10;

/**
 * LIN-4689: a fixed-window limiter for the unknown-token server log line, so a
 * flood of junk bearers cannot flood the log. Per router instance; holds two
 * numbers, never an address.
 *
 * @param {{windowMs?: number, max?: number, now?: () => number, warn?: Function}} [options]
 * @returns {(line: string) => void}
 */
export function createRateLimitedLog({
  windowMs = UNKNOWN_EXCHANGE_LOG_WINDOW_MS,
  max = UNKNOWN_EXCHANGE_LOG_MAX,
  now = Date.now,
  warn = (line) => console.warn(line)
} = {}) {
  let windowStart = -Infinity;
  let written = 0;
  let held = 0;
  return (line) => {
    const t = now();
    if (t - windowStart >= windowMs) {
      if (held > 0) warn(`Proxy token exchange: ${held} more unknown-token line(s) held back in the last window (LIN-4689)`);
      windowStart = t;
      written = 0;
      held = 0;
    }
    if (written >= max) { held++; return; }
    written++;
    warn(line);
  };
}

/**
 * @param {Object} deps
 * @param {Object} deps.proxyTokenStore - Proxy token storage instance
 * @param {Object} deps.proxyEventStore - Proxy event/audit storage instance
 * @param {Function} deps.proxyLimiter - The proxy rate limiter, injected (see `proxyLimiter` in routes/proxy.js)
 * @param {Object} deps.PROXY_TOKEN_REJECTED_EXTRA - Structured-error-envelope extra fields for a proxy-token rejection (closure-local in createProxyRoutes, built from STAGE_PROXY_TOKEN; injected here rather than duplicating the literal)
 * @param {Object} deps.PROXY_TOKEN_STORE_UNAVAILABLE_EXTRA - The retryable 503 envelope for a token-store failure (LIN-3699; same closure, same reason)
 */
export function createTokenExchangeRoutes({ proxyTokenStore, proxyEventStore, proxyLimiter, PROXY_TOKEN_REJECTED_EXTRA, PROXY_TOKEN_STORE_UNAVAILABLE_EXTRA, unknownExchangeLog = createRateLimitedLog() }) {
  const router = Router();

  /**
   * LIN-4689: log a refused exchange where it belongs. A known row's refusal is a
   * 401 event in ITS workspace's log, naming the copy and the reason, collapsed to
   * one per copy per window; it never carries the address, because every member of
   * the workspace reads that log. An unknown token has no workspace: one
   * rate-limited server log line with the address and an 8-character hash prefix.
   * Neither ever carries the token or its full hash. Awaited before the 401 goes
   * out, so the collapse check sees the previous replay's row (a sequential replay
   * loop cannot slip past it); it never throws, so the answer is the same 401.
   */
  async function logRefusedExchange(req, { refusal, copy, tokenHashPrefix }) {
    if (refusal === 'unknown') {
      unknownExchangeLog(
        `Proxy token exchange refused: unknown token (address=${req.ip || 'unknown'} hash=${tokenHashPrefix || '-'}) (LIN-4689)`
      );
      return;
    }
    if (!copy?.urlKey || !WORKSPACE_LOGGED_REFUSALS.has(refusal)) return;
    const event = {
      urlKey: copy.urlKey,
      tokenId: copy.tokenId,
      tokenLabel: copy.label,
      copyTokenId: copy.tokenId,
      method: 'POST',
      endpoint: '/api/proxy/token',
      status: 401,
      stage: STAGE_PROXY_TOKEN,
      note: refusal
    };
    try {
      await (typeof proxyEventStore.recordCollapsedEvent === 'function'
        ? proxyEventStore.recordCollapsedEvent(event)
        : proxyEventStore.recordEvent(event));
    } catch (err) {
      console.error('Failed to log refused exchange:', err);
    }
  }

  /**
   * POST /api/proxy/token  (LIN-376)
   * Exchange a single-use bootstrap token for a multi-use working token.
   *
   * This is the ONE operation a bootstrap token authenticates — `authenticateProxyToken`
   * (via validateToken) rejects a bootstrap on every data endpoint, so a handoff can
   * embed a bootstrap safely and the agent's first real call is this exchange. The
   * working token is returned only in this response body; it never enters the durable
   * prompt/queue/log. Auth is inline (not authenticateProxyToken, which would reject a
   * bootstrap): read the Bearer token and hand it straight to the store's atomic
   * exchange. Rate-limited like every consumer route; the successful exchange is
   * audit-logged against the resolved workspace, naming the copy it spent.
   * LIN-4689: a refused one is logged too (`logRefusedExchange`), and every refusal
   * answers the same 401 body. The caller's address (`req.ip`) is stored on the copy
   * and the working token.
   */
  router.post('/api/proxy/token', proxyLimiter, async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return jsonError(res, 401, 'Missing or invalid Authorization header', PROXY_TOKEN_REJECTED_EXTRA);
    }
    const bootstrap = authHeader.slice(7);
    if (!bootstrap) {
      return jsonError(res, 401, 'Empty token', PROXY_TOKEN_REJECTED_EXTRA);
    }

    try {
      const outcome = await proxyTokenStore.exchangeBootstrapTokenWithReason(bootstrap, {
        ttl: WORKING_TOKEN_TTL_SECONDS,
        address: req.ip
      });
      const working = outcome?.working || null;
      if (!working) {
        // LIN-4689: a known copy's refusal is logged to its own workspace, an
        // unknown token to the server log only (`logRefusedExchange`).
        // LIN-1985: same non-workspace-fault class as authenticateProxyToken's
        // rejections above — the presented (bootstrap) token itself is bad.
        await logRefusedExchange(req, outcome || {});
        return jsonError(res, 401, EXCHANGE_REFUSED_MESSAGE, PROXY_TOKEN_REJECTED_EXTRA);
      }

      proxyEventStore.recordEvent({
        urlKey: working.urlKey,
        tokenId: working.tokenId,
        tokenLabel: working.label,
        // LIN-4689: the copy this exchange spent, so its first pick-up can be read back.
        copyTokenId: outcome.copy?.tokenId || null,
        method: 'POST',
        endpoint: '/api/proxy/token',
        status: 200
      }).catch(err => console.error('Failed to log proxy event:', err));

      res.json({
        token: working.token,
        scope: working.scope,
        // LIN-3129: grants ride the response only when non-empty, so a grant-less
        // exchange body stays byte-identical to before.
        ...(Array.isArray(working.grants) && working.grants.length > 0
          ? { grants: working.grants }
          : {}),
        expiresAt: working.expiresAt,
        notes: 'The bootstrap token you sent has been consumed by this exchange. Use the token above (the "token" field of this response) for all subsequent requests — the bootstrap is now spent and will never authenticate again.'
      });
    } catch (err) {
      // LIN-3699: only a failure BEFORE the bootstrap was consumed reaches here
      // (the store keeps a post-consume one as null, the 401 above), so the
      // bootstrap is still live and a retry can succeed.
      console.error('Proxy token exchange error:', err.message);
      jsonError(res, 503, 'Token check unavailable', PROXY_TOKEN_STORE_UNAVAILABLE_EXTRA);
    }
  });

  return router;
}
