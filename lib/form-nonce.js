/**
 * Stateless signed form nonces (LIN-4687, for LIN-4677).
 *
 * A form that a signed-out visitor can submit carries a nonce minted when its
 * page was rendered: the issue time and a MAC over it. Nothing is stored
 * anywhere, least of all in the session: `saveUninitialized:false`
 * (lib/session-options.js) must keep holding, so a signed-out page view writes
 * no session row (finding-9f26bcf4). The nonce is not bound to a browser, so it
 * proves only "a page of ours was rendered recently"; the cross-site check
 * (lib/cross-site-post.js) and the per-address limiter carry the rest.
 *
 * The MAC key is derived from the session secret under this module's own label
 * ({@link FORM_NONCE_KEY_LABEL}), and every MAC covers the form's purpose. So a
 * form nonce verifies as nothing else (a session-cookie signature is an HMAC
 * under the raw secret), nothing else verifies as a form nonce, and a nonce
 * minted for one purpose is refused for another.
 *
 * Shape: `<issuedAtMs>.<base64url HMAC-SHA256>`, e.g. `1764890000000.Q2…` (43
 * MAC characters).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { resolveSessionSecret } from './session-options.js';

/** The purpose of the one form that creates a local workspace (`POST /workspace/new`). */
export const WORKSPACE_NEW_NONCE_PURPOSE = 'workspace-new';

/** Domain-separation label for the derived MAC key. */
export const FORM_NONCE_KEY_LABEL = 'harbour form nonce v1';

/**
 * How long a rendered form stays submittable. At least a day, so a landing page
 * left open overnight still works; the limiter, not the nonce, bounds volume.
 */
export const FORM_NONCE_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/**
 * How far ahead of this process's clock an issue time may be. Covers clock
 * skew between instances; a nonce dated further ahead is refused as forged.
 */
export const FORM_NONCE_FUTURE_SKEW_MS = 5 * 60 * 1000;

const NONCE_SHAPE = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/;

/**
 * The secret the MAC key is derived from: the session secret, resolved the way
 * the session layer resolves it (production throws on a missing or published
 * one; `server.js` refuses to boot first).
 * @param {Object} [env=process.env]
 * @returns {string}
 */
export function formNonceSecret(env = process.env) {
  return resolveSessionSecret(env).secret;
}

function deriveKey(secret) {
  if (typeof secret !== 'string' || secret === '') throw new Error('form nonce: a secret is required');
  return createHmac('sha256', secret).update(FORM_NONCE_KEY_LABEL).digest();
}

function macOf(key, purpose, issuedAt) {
  return createHmac('sha256', key).update(`${purpose}\n${issuedAt}`).digest('base64url');
}

function assertPurpose(purpose) {
  if (typeof purpose !== 'string' || !/^[a-z0-9-]+$/.test(purpose)) {
    throw new Error('form nonce: purpose must be a lowercase label');
  }
}

/**
 * Mint a nonce for a form with `purpose`.
 * @param {string} purpose
 * @param {{ secret?: string, now?: number }} [options]
 * @returns {string}
 */
export function mintFormNonce(purpose, { secret = formNonceSecret(), now = Date.now() } = {}) {
  assertPurpose(purpose);
  const issuedAt = Math.floor(now);
  return `${issuedAt}.${macOf(deriveKey(secret), purpose, issuedAt)}`;
}

/**
 * Check a submitted nonce for `purpose`. Refuses missing, malformed, wrong-MAC
 * (which includes another purpose's nonce and one under another secret),
 * too-old and future-dated nonces. Reasons are for logs only; the page a
 * visitor sees does not say which.
 *
 * @param {string} purpose
 * @param {unknown} nonce - the raw submitted field
 * @param {{ secret?: string, now?: number, maxAgeMs?: number }} [options]
 * @returns {{ ok: true, issuedAt: number, ageMs: number }
 *   | { ok: false, reason: 'missing'|'malformed'|'mac'|'expired'|'future' }}
 */
export function verifyFormNonce(purpose, nonce, { secret = formNonceSecret(), now = Date.now(), maxAgeMs = FORM_NONCE_MAX_AGE_MS } = {}) {
  assertPurpose(purpose);
  if (nonce === undefined || nonce === null || nonce === '') return { ok: false, reason: 'missing' };
  if (typeof nonce !== 'string') return { ok: false, reason: 'malformed' };
  const match = NONCE_SHAPE.exec(nonce);
  if (!match) return { ok: false, reason: 'malformed' };
  const issuedAt = Number(match[1]);
  if (!Number.isSafeInteger(issuedAt)) return { ok: false, reason: 'malformed' };

  // MAC before the clock checks, so a forged time learns nothing about the window.
  const expected = Buffer.from(macOf(deriveKey(secret), purpose, issuedAt));
  const given = Buffer.from(match[2]);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'mac' };

  const ageMs = now - issuedAt;
  if (ageMs < -FORM_NONCE_FUTURE_SKEW_MS) return { ok: false, reason: 'future' };
  if (ageMs > maxAgeMs) return { ok: false, reason: 'expired' };
  return { ok: true, issuedAt, ageMs: Math.max(0, ageMs) };
}
