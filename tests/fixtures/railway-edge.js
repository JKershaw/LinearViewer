// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Production's proxy chain for a test app (LIN-4687, plan-78a85f6d).
 *
 * Railway delivers a request with `X-Forwarded-For: <client>, <edge hop>`, and
 * the edge hop changes on almost every request (152.233.x.x on harbour.cat).
 * A test app sets `trust proxy` to {@link PROXY_HOPS}, the constant `server.js`
 * uses, and names its client with {@link viaRailway}. Each call gives a fresh
 * edge hop, so a key that came from the edge hop instead of the client would
 * change from one request to the next, the way it did live.
 */
export { PROXY_HOPS } from '../../lib/client-address.js';

let hop = 0;

/** The `X-Forwarded-For` value Railway sends for `client`, behind a new edge hop on each call. */
export function viaRailway(client) {
  hop = (hop % 250) + 1;
  return `${client}, 152.233.12.${hop}`;
}
