// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The proxy limiter's two budgets, in one place (LIN-4656).
 *
 * `proxyLimiter` (routes/proxy.js) runs before auth, so it has two kinds of
 * caller. Anything it cannot yet trust (no bearer, a junk bearer, a bootstrap
 * exchange, a token's first request after it is minted) counts against the
 * client address at `PROXY_IP_RATE_LIMIT`. A bearer auth has already proved
 * (or one seeded from the token store at boot) gets its own bucket at
 * `proxyCredentialRateLimit()`. Both share the limiter's 60 s window.
 *
 * The agent-facing text (lib/proxy-instructions.js, lib/prompts/*) imports these
 * so what agents are told cannot drift from what the code enforces.
 */

/** Requests a minute per client address for every caller not yet proven. */
export const PROXY_IP_RATE_LIMIT = 60;

/** Requests a minute per proven credential when `PROXY_CREDENTIAL_RATE_LIMIT` is unset or invalid. */
export const DEFAULT_PROXY_CREDENTIAL_RATE_LIMIT = 300;

let warnedFor = null;

/**
 * Requests a minute per proven credential. Reads `PROXY_CREDENTIAL_RATE_LIMIT`
 * on every call (cheap; lets a test or an operator change it without a
 * re-import). Only a positive integer is taken; anything else (empty, 0,
 * negative, fractional, text) gives the default and warns once per bad value.
 * Never 0: express-rate-limit 8 blocks every request at 0, which would lock
 * every token out without a word.
 *
 * @returns {number}
 */
export function proxyCredentialRateLimit() {
  const raw = process.env.PROXY_CREDENTIAL_RATE_LIMIT;
  if (raw === undefined) return DEFAULT_PROXY_CREDENTIAL_RATE_LIMIT;
  const text = String(raw).trim();
  if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  if (warnedFor !== text) {
    warnedFor = text;
    console.warn(`[proxy-rate-limit] PROXY_CREDENTIAL_RATE_LIMIT=${JSON.stringify(text)} is not a positive integer; using ${DEFAULT_PROXY_CREDENTIAL_RATE_LIMIT}`);
  }
  return DEFAULT_PROXY_CREDENTIAL_RATE_LIMIT;
}

/**
 * The limit in words, for what agents are told. Names both budgets: a bare
 * "300 a minute per token" would mislead a token on its first request, which
 * still counts against its address.
 *
 * @returns {string}
 */
export function proxyRateLimitWords() {
  return `${proxyCredentialRateLimit()} requests/minute per token once it has authenticated; until then (a new token's first call, a bootstrap exchange, a missing or bad bearer) ${PROXY_IP_RATE_LIMIT} requests/minute per client address`;
}

/** The same, short. */
export function proxyRateLimitShort() {
  return `${proxyCredentialRateLimit()} req/min per token, ${PROXY_IP_RATE_LIMIT} per address before it authenticates`;
}
