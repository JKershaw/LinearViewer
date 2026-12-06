// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The credential key and the stored-secret envelope (LIN-1522 plan D1, LIN-4661).
 *
 * Every provider credential Harbour keeps in its database is stored as one
 * self-describing string, an envelope:
 *
 *   cred:v1:<keyId>:<iv>:<ciphertext>:<tag>      (base64url parts)
 *
 * AES-256-GCM under one key. The associated data binds the value to where it
 * lives (collection, record `_id`, field name) and to the envelope's own
 * version and key id, so a ciphertext copied to another row, another field or
 * another collection fails to open. Encryption is randomised (a fresh IV per
 * seal): one secret has a new stored form on every write, so no database
 * filter can compare a stored secret by value. Compare-and-set writes match a
 * revision stamp instead (`mintCredentialStamp`, lib/owner-credential-store.js).
 *
 * ## The key
 *
 * `CREDENTIAL_ENCRYPTION_KEY`: 32 random bytes, base64 (`openssl rand -base64 32`).
 * Production refuses to boot when it is unset, blank, not exactly 32 bytes, or
 * a value published in this repository (the `resolveSessionSecret` pattern in
 * lib/session-options.js). Outside production an unset or blank key falls back
 * to {@link DEV_CREDENTIAL_KEY}, with a warning; a key that is set but is not
 * 32 bytes is refused in every environment, since it is a typo, not a default.
 * The unit-test runner (`scripts/run-unit-tests.mjs`) sets its own, so every
 * test exercises real encryption.
 *
 * The key shares Railway's variables with `MONGODB_URI`
 * (docs/incidents/2026-10-22-railway-security-disclosure.md): this protects
 * stored credentials against a database-only leak (a dump, a backup, an exposed
 * database port), not against a leak of the variables.
 *
 * ## The key id, and rotation
 *
 * The key id is a short HMAC of the key, so an envelope says which key sealed
 * it without saying anything about the key. Rotation is not built
 * (finding-bd7c6dad): an envelope under another key id simply does not open.
 * Changing the key on purpose means deleting the key-check value
 * (lib/credential-key-canary.js); everyone re-links. The purge script
 * (`scripts/purge-plaintext-credentials.mjs`) removes plaintext only: envelopes
 * under the old key stay stored, unreadable, until the account re-links or the
 * row is deleted.
 *
 * ## Failing closed
 *
 * {@link openCredential} never throws and never returns part of a value: a
 * value that is not an envelope (plaintext written before this change), an
 * envelope under another key, a tampered one, or one moved from another row or
 * field returns `null`, which every store reads as "absent". It is never
 * returned as-is, so an envelope can never reach a provider as a bearer token.
 * The boot canary (lib/credential-key-canary.js) makes sure a wrong key is a
 * refusal to start, not every credential reading as absent at once.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { isProduction, isTestMode } from './deployment-mode.js';

/** The environment variable that holds the key. */
export const CREDENTIAL_KEY_ENV = 'CREDENTIAL_ENCRYPTION_KEY';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = 'cred';
const VERSION = 'v1';

/**
 * The fixed development key (base64 of an ASCII string, so it is plainly not
 * secret). Used outside production when no key is set. Published, so
 * production refuses it.
 */
export const DEV_CREDENTIAL_KEY = Buffer.from('harbour-dev-credential-key-32byt', 'utf8').toString('base64');

/** The key the unit-test runner sets (scripts/run-unit-tests.mjs). Published, so production refuses it. */
export const TEST_CREDENTIAL_KEY = Buffer.from('harbour-unit-test-credential-key', 'utf8').toString('base64');

// Values published in this repository: the defaults above and the example in
// `.env.example` and docs/architecture/configuration.md. A key copied from any
// of them protects nothing, so production refuses each.
const PUBLISHED_CREDENTIAL_KEYS = new Set([
  DEV_CREDENTIAL_KEY,
  TEST_CREDENTIAL_KEY,
  'generate-with-openssl-rand-base64-32',
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
]);

function keyIdOf(key) {
  return createHmac('sha256', key).update('harbour credential key id').digest('base64url').slice(0, 8);
}

function refusal(reason) {
  return new Error(
    `${CREDENTIAL_KEY_ENV} ${reason}: set it to 32 random bytes, base64 (generate with \`openssl rand -base64 32\`). ` +
    'It encrypts the provider credentials stored in the database; keep a copy outside Railway, since losing it means every account re-links.'
  );
}

/**
 * Resolves the credential key from the environment.
 *
 * In production (`isProduction`, lib/deployment-mode.js) a key that is unset,
 * blank, not exactly 32 bytes of canonical base64, or a published placeholder
 * throws, with a message naming {@link CREDENTIAL_KEY_ENV}, so the caller can
 * refuse to boot. In development and test it falls back to
 * {@link DEV_CREDENTIAL_KEY} when unset or blank (`usedDefault: true`); a set
 * key that is not 32 bytes throws everywhere. An unset or misspelt NODE_ENV
 * throws (LIN-4679), never falls back.
 *
 * @param {Object} [env=process.env] - `CREDENTIAL_ENCRYPTION_KEY`, and the mode via lib/deployment-mode.js (throws when ambiguous)
 * @returns {{ key: Buffer, keyId: string, usedDefault: boolean }}
 */
export function resolveCredentialKey(env = process.env) {
  const given = typeof env[CREDENTIAL_KEY_ENV] === 'string' ? env[CREDENTIAL_KEY_ENV].trim() : '';
  const production = isProduction(env);
  if (!given) {
    if (production) throw refusal('is required when NODE_ENV=production');
    const key = Buffer.from(DEV_CREDENTIAL_KEY, 'base64');
    return { key, keyId: keyIdOf(key), usedDefault: true };
  }
  if (production && PUBLISHED_CREDENTIAL_KEYS.has(given)) {
    throw refusal('is a value published in this repository, not a secret');
  }
  const key = Buffer.from(given, 'base64');
  // Canonical base64 only: Buffer.from ignores characters it does not know, so a
  // hex string or a truncated paste could otherwise decode to something.
  if (key.length !== KEY_BYTES || key.toString('base64') !== given) {
    throw refusal(`must be exactly ${KEY_BYTES} bytes, base64`);
  }
  return { key, keyId: keyIdOf(key), usedDefault: false };
}

let active = null;
let warnedDefault = false;

/**
 * Installs the key every seal and open uses. `server.js` calls it at boot with
 * the resolved key (so a refusal happens before the database is touched);
 * tests call it to stand up a second key. Returns the key it replaced, so a
 * test can put it back.
 *
 * @param {{key: Buffer, keyId: string}} resolved
 * @returns {{key: Buffer, keyId: string}|null}
 */
export function installCredentialKey(resolved) {
  if (!Buffer.isBuffer(resolved?.key) || resolved.key.length !== KEY_BYTES) {
    throw new Error('installCredentialKey needs a 32-byte key');
  }
  const previous = active;
  active = { key: resolved.key, keyId: resolved.keyId || keyIdOf(resolved.key) };
  return previous;
}

/**
 * Warns once per process that the published development key is in use. The one
 * owner of the message: `server.js` calls it at boot and the lazy path in
 * {@link activeKey} calls it for scripts. Silent in test mode (`isTestMode`).
 *
 * @param {{usedDefault?: boolean}} resolved - what {@link resolveCredentialKey} returned
 */
export function warnIfDefaultCredentialKey(resolved) {
  if (!resolved?.usedDefault || warnedDefault || isTestMode(process.env)) return;
  warnedDefault = true;
  console.warn(`Warning: ${CREDENTIAL_KEY_ENV} not set, using the development key (not secure for production)`);
}

function activeKey() {
  if (!active) {
    // Scripts and tests that never call installCredentialKey resolve from the
    // environment on first use, with the same refusals as boot.
    const resolved = resolveCredentialKey(process.env);
    warnIfDefaultCredentialKey(resolved);
    active = { key: resolved.key, keyId: resolved.keyId };
  }
  return active;
}

/** The active key's id (the canary records it, so a refusal can say which key wrote the database). */
export function activeCredentialKeyId() {
  return activeKey().keyId;
}

const ENVELOPE_RE = /^cred:v1:[A-Za-z0-9_-]{8}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]*:[A-Za-z0-9_-]{22}$/;

/**
 * Is `value` an envelope by its FORM (never by opening it)? The purge script
 * keys on this, so a wrong key can never make an envelope look like plaintext
 * and get it deleted.
 *
 * @param {*} value
 * @returns {boolean}
 */
export function isCredentialEnvelope(value) {
  return typeof value === 'string' && ENVELOPE_RE.test(value);
}

function associatedData(where, keyId) {
  const { collection, id, field } = where || {};
  for (const [name, part] of [['collection', collection], ['id', id], ['field', field]]) {
    if (typeof part !== 'string' || !part) throw new Error(`credential envelope needs a ${name}`);
  }
  // NUL-separated: none of the parts can contain NUL, so two different places
  // can never produce the same associated data.
  return Buffer.from([PREFIX, VERSION, keyId, collection, id, field].join('\u0000'), 'utf8');
}

/**
 * Seals a secret for the place it will be stored.
 *
 * @param {string} plaintext
 * @param {{collection: string, id: string, field: string}} where - the collection, the record `_id` and the field path
 * @returns {string} the envelope
 */
export function sealCredential(plaintext, where) {
  if (typeof plaintext !== 'string') throw new TypeError('sealCredential takes a string');
  // Sealing an envelope would store a value that opens to an envelope, which a
  // reader could then hand to a provider. A store never holds one to re-seal
  // (every read opens), so this is a programming error.
  if (isCredentialEnvelope(plaintext)) throw new Error('sealCredential was handed a value that is already an envelope');
  const { key, keyId } = activeKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(associatedData(where, keyId));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [PREFIX, VERSION, keyId, iv.toString('base64url'), ciphertext.toString('base64url'), tag.toString('base64url')].join(':');
}

/**
 * Opens an envelope stored at `where`. Returns the secret, or `null` when the
 * value is not an envelope, was sealed under another key, was tampered with,
 * or was sealed for another place. Never throws.
 *
 * @param {*} value
 * @param {{collection: string, id: string, field: string}} where
 * @returns {string|null}
 */
export function openCredential(value, where) {
  if (!isCredentialEnvelope(value)) return null;
  try {
    const [, , keyId, iv, ciphertext, tag] = value.split(':');
    const { key, keyId: activeId } = activeKey();
    if (keyId !== activeId) return null;
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: TAG_BYTES });
    decipher.setAAD(associatedData(where, keyId));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * A store's write-side helper: seals a string, passes `null`/`undefined`
 * through (an absent secret stays absent).
 *
 * @param {*} value
 * @param {{collection: string, id: string, field: string}} where
 * @returns {*}
 */
export function sealIfPresent(value, where) {
  if (value === undefined || value === null) return value;
  return sealCredential(value, where);
}
