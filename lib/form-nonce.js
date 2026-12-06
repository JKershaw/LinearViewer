// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Stateless signed form nonces (LIN-4687, for LIN-4677).
 *
 * A form that a signed-out visitor can submit carries a nonce minted when its
 * page was rendered: the issue time and a MAC over it. Nothing is stored
 * anywhere, least of all in the session: `saveUninitialized:false`
 * (lib/session-options.js) must keep holding, so a signed-out page view writes
 * no session row (finding-9f26bcf4). The nonce is not bound to a browser, so it
 * proves only "a page of ours was rendered recently"; the cross-site check
 * (`isCrossSiteRequest`, lib/post-only-routes.js) and the per-address limiter carry the rest.
 *
 * The MAC key is derived from the session secret under this module's own label
 * ({@link FORM_NONCE_KEY_LABEL}), and every MAC covers the form's purpose. So a
 * form nonce verifies as nothing else (a session-cookie signature is an HMAC
 * under the raw secret), nothing else verifies as a form nonce, and a nonce
 * minted for one purpose is refused for another.
 *
 * Shape: `<issuedAtMs>.<MAC>`, e.g. `1764890000000.Q2…`: the MAC is HMAC-SHA256
 * truncated to 128 bits, 22 base64url characters. 128 bits is past forging; and
 * a nonce sits in every framed page, so it must not look like a credential to the
 * token-shape scans that guard those pages (a 43-character run did).
 *
 * The secret is installed once, at boot: `server.js` passes the session secret it
 * resolved (and refused to boot without, in production) to
 * {@link installFormNonceSecret}, so every instance of a deployment mints and
 * verifies under the same key. A renderer never resolves it from the
 * environment, so rendering a page cannot throw on an ambiguous `NODE_ENV`. A
 * process that installed none (a unit test rendering a page, a script) uses a
 * random key of its own: its nonces verify only in that process and can never be
 * forged, so a missing install fails closed, never open.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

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

/**
 * The issue time is rounded down to the minute. Rendering a framed page mints a
 * nonce, so without it two renders of the same input a millisecond apart would
 * differ, and every byte-identity comparison of two renders would flake. A
 * minute costs nothing against a 48-hour lifetime.
 */
export const FORM_NONCE_ISSUE_GRAIN_MS = 60 * 1000;

const MAC_BYTES = 16;
const NONCE_SHAPE = /^(\d{1,16})\.([A-Za-z0-9_-]{22})$/;

// A key of this process's own, used until a secret is installed.
const processSecret = randomBytes(32).toString('base64url');
let installedSecret = null;

/**
 * Install the secret every nonce is minted and verified under: the session
 * secret, from `server.js` at boot. Returns the previous one, so a test can put
 * it back.
 * @param {string|null} secret - a non-empty string, or null to go back to the process key
 * @returns {string|null}
 */
export function installFormNonceSecret(secret) {
  if (secret !== null && (typeof secret !== 'string' || secret === '')) throw new Error('installFormNonceSecret needs a non-empty secret');
  const previous = installedSecret;
  installedSecret = secret;
  return previous;
}

/**
 * The secret the MAC key is derived from: the installed session secret, else
 * this process's own random key.
 * @returns {string}
 */
export function formNonceSecret() {
  return installedSecret ?? processSecret;
}

function deriveKey(secret) {
  if (typeof secret !== 'string' || secret === '') throw new Error('form nonce: a secret is required');
  return createHmac('sha256', secret).update(FORM_NONCE_KEY_LABEL).digest();
}

function macOf(key, purpose, issuedAt) {
  return createHmac('sha256', key).update(`${purpose}\n${issuedAt}`).digest().subarray(0, MAC_BYTES).toString('base64url');
}

function assertPurpose(purpose) {
  if (typeof purpose !== 'string' || !/^[a-z0-9-]+$/.test(purpose)) {
    throw new Error('form nonce: purpose must be a lowercase label');
  }
}

/**
 * Mint a nonce for a form with `purpose`, issued at `now` rounded down to the
 * minute ({@link FORM_NONCE_ISSUE_GRAIN_MS}).
 * @param {string} purpose
 * @param {{ secret?: string, now?: number }} [options]
 * @returns {string}
 */
export function mintFormNonce(purpose, { secret = formNonceSecret(), now = Date.now() } = {}) {
  assertPurpose(purpose);
  const issuedAt = Math.floor(now / FORM_NONCE_ISSUE_GRAIN_MS) * FORM_NONCE_ISSUE_GRAIN_MS;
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
