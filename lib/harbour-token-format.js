// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Harbour credential token format (LIN-3795).
 *
 * The only representation of the format: a fixed kind prefix + 32 random bytes
 * as base64url (43 chars). The prefix makes a bare token recognisable, so the
 * secret-scan rule `harbour-bootstrap-token` can mask it without context
 * (an unprefixed 43-char token is indistinguishable from a /t/ share token).
 *
 * Auth treats tokens as opaque (the whole string is hashed), and the prefix is
 * not secret. Tokens minted before LIN-3795 are unprefixed 43-char strings and
 * stay valid; they are masked only in context (Bearer, *_token, "token": ").
 *
 * lib/secret-scan.js deliberately does NOT import this module (it must stay a
 * leaf); its rule carries a literal `hb[pdf]_` pinned to these prefixes by
 * tests/unit/harbour-token-format.test.js.
 */

import crypto from 'crypto';

export const HARBOUR_TOKEN_PREFIXES = Object.freeze({
  proxy: 'hbp_',
  dispatch: 'hbd_',
  feedback: 'hbf_'
});

/**
 * The stored and keyed form of a token: the SHA-256 of the whole string, as hex.
 * The proxy, dispatch and feedback token stores keep only this (never the token),
 * and the proxy rate limiter keys a proven credential on it, so one function keeps
 * the stores and the limiter from hashing a token two ways.
 * @param {string} token
 * @returns {string} 64-char hex digest
 */
export function hashHarbourToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * @param {'proxy'|'dispatch'|'feedback'} kind
 * @returns {string} prefix + 43-char base64url (32 random bytes)
 */
export function mintHarbourToken(kind) {
  const prefix = Object.hasOwn(HARBOUR_TOKEN_PREFIXES, kind) ? HARBOUR_TOKEN_PREFIXES[kind] : null;
  if (!prefix) throw new Error(`Unknown Harbour token kind: ${String(kind)}`);
  return prefix + crypto.randomBytes(32).toString('base64url');
}
