// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The credential key canary (LIN-1522 plan D2, LIN-4661).
 *
 * A stored credential that does not open reads as absent, and a durable read
 * that comes back absent means "credential gone": the refresh path removes the
 * workspace from the session (lib/owner-credential-store.js). So a wrong key
 * must never reach a request, or every linked workspace would unlink at once.
 *
 * The first boot against a database seals one check value under the key and
 * stores it in `credential-key-check` (`_id: 'canary'`). Every later boot opens
 * it; when it does not open, boot refuses to start with a message naming the
 * cause. To change the key on purpose: delete that document and start with the
 * new key. Every envelope written under the old key then reads as absent, so
 * everyone re-links. `scripts/purge-plaintext-credentials.mjs` removes plaintext
 * only (it matches by envelope form): old-key envelopes stay stored, unreadable,
 * until the account re-links (which overwrites the row) or the row is deleted.
 *
 * The collection holds this one document and is read by its bare `_id`, so it
 * has no index (`lib/db-indexes.js`, "Deliberately NOT indexed").
 */

import { sealCredential, openCredential, activeCredentialKeyId } from './credential-envelope.js';

export const CREDENTIAL_KEY_CHECK_COLLECTION = 'credential-key-check';
const CANARY_ID = 'canary';
const CANARY_FIELD = 'value';
const CANARY_PLAINTEXT = 'harbour credential key check v1';

function where() {
  return { collection: CREDENTIAL_KEY_CHECK_COLLECTION, id: CANARY_ID, field: CANARY_FIELD };
}

function wrongKey(stored) {
  return new Error(
    `CREDENTIAL_ENCRYPTION_KEY does not open the database's key check (written under key id ${stored?.keyId || 'unknown'}, ` +
    `this key's id is ${activeCredentialKeyId()}): the database was written with a different key. ` +
    'Start with the key it was written with. To change the key on purpose, delete the ' +
    `'${CANARY_ID}' document in '${CREDENTIAL_KEY_CHECK_COLLECTION}' and start with the new key (every account ` +
    're-links; envelopes written under the old key stay stored but unreadable until then, and ' +
    'scripts/purge-plaintext-credentials.mjs removes plaintext only).'
  );
}

/**
 * Checks the key against the database, writing the check value on first boot.
 * Throws when the stored check value does not open under the active key; the
 * caller refuses to boot. A database error propagates too: boot cannot tell a
 * right key from a wrong one without the read.
 *
 * @param {Object} db - a MongoDB/MangoDB database handle
 * @returns {Promise<{created: boolean}>}
 */
export async function ensureCredentialKeyCanary(db) {
  const collection = db.collection(CREDENTIAL_KEY_CHECK_COLLECTION);
  const existing = await collection.findOne({ _id: CANARY_ID });
  if (existing) {
    if (openCredential(existing[CANARY_FIELD], where()) !== CANARY_PLAINTEXT) throw wrongKey(existing);
    return { created: false };
  }
  const doc = {
    [CANARY_FIELD]: sealCredential(CANARY_PLAINTEXT, where()),
    keyId: activeCredentialKeyId(),
    createdAt: new Date()
  };
  // Insert only when still absent: two instances booting together must not
  // overwrite each other, and the loser then checks the winner's value.
  await collection.updateOne({ _id: CANARY_ID }, { $setOnInsert: doc }, { upsert: true });
  const stored = await collection.findOne({ _id: CANARY_ID });
  if (openCredential(stored?.[CANARY_FIELD], where()) !== CANARY_PLAINTEXT) throw wrongKey(stored);
  return { created: stored[CANARY_FIELD] === doc[CANARY_FIELD] };
}
