// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How production finds a visitor's address (LIN-4687, plan-78a85f6d).
 *
 * Railway delivers every request through two proxies. The socket peer is a
 * rotating 100.64.0.0/10 address, and `X-Forwarded-For` reads
 * `<client>, <edge hop>`, where the edge hop (152.233.x.x on harbour.cat)
 * changes on almost every request. Railway also sets `X-Real-IP: <client>` and
 * drops any `X-Forwarded-For` or `X-Real-IP` the client sends. So Express needs
 * `trust proxy` {@link PROXY_HOPS}: with 1 it trusts only the socket peer and
 * `req.ip` is the edge hop. Every per-address limiter then saw a new "visitor"
 * on nearly every request, and unrelated visitors shared edge-hop keys. That is
 * why the 5-an-hour workspace-creation cap never held live. Too high a
 * count would let a client choose its own key by sending a forged header.
 *
 * Checked on 2026-12-05 with the Railway CLI, against Railway's HTTP log
 * `srcIp` and a header-echo service on the same edge.
 */

/** Proxy hops in front of the app in production (`server.js` `trust proxy`). Tests import it so they can't drift from production. */
export const PROXY_HOPS = 2;

/**
 * A middleware that checks the hop count once per process. On the first
 * request that carries `X-Real-IP` (Railway's own record of the client), it
 * logs whether `req.ip` equals it. It logs only match or mismatch, never the
 * address. A wrong hop count still reads *some* forwarded address, which is how
 * the old "client address source: forwarded header" line missed this bug. It
 * covers every `req.ip` reader (the limiters, LIN-4689's stored exchange
 * address), not just one route.
 * @param {{ logger?: Pick<Console, 'warn' | 'error'> }} [options]
 * @returns {import('express').RequestHandler}
 */
export function createClientAddressCheck({ logger = console } = {}) {
  let checked = false;
  return function clientAddressCheck(req, res, next) {
    if (!checked) {
      const edge = req.get('x-real-ip')?.trim();
      if (edge) {
        checked = true;
        if (req.ip === edge) logger.warn('[client-address] req.ip matches the edge (X-Real-IP)');
        else logger.error(`[client-address] req.ip DIFFERS from the edge (X-Real-IP): the trust proxy hop count (${PROXY_HOPS}) is wrong`);
      }
    }
    next();
  };
}
