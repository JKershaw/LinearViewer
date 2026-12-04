/**
 * Test-side view of stored credentials (LIN-4661).
 *
 * `owner-credentials.token/refreshToken`, `connections.credentials.token` and
 * `user-preferences.preferences.openRouterApiKey` are stored only as envelopes
 * (lib/credential-envelope.js). A test that seeds a raw row seals it here, as
 * the store would; a test that inspects a raw row opens it here. Both use the
 * same binding (collection, `_id`, field) as the stores, so a test can never
 * read a value the store itself could not.
 *
 * `open*` returns a copy with each stored secret replaced by its plaintext, or
 * by `null` when it does not open: a raw plaintext secret never passes for an
 * opened one.
 */
import { sealCredential, openCredential } from '../../../lib/credential-envelope.js';
import { OWNER_CREDENTIALS_COLLECTION as OWNER, OWNER_CREDENTIAL_SECRET_FIELDS as OWNER_FIELDS } from '../../../lib/owner-credential-store.js';
import { CONNECTIONS_COLLECTION as CONNECTIONS, CONNECTION_TOKEN_PATH } from '../../../lib/connection-store.js';

function present(value) {
  return value !== undefined && value !== null;
}

/** A raw owner-credentials row as the store would write it: secrets sealed for its `_id`. */
export function sealOwnerRow(row) {
  const out = { ...row };
  for (const field of OWNER_FIELDS) {
    if (present(out[field])) out[field] = sealCredential(out[field], { collection: OWNER, id: String(row._id), field });
  }
  return out;
}

/** A raw owner-credentials row with its secrets opened (`null` where one does not open). */
export function openOwnerRow(row) {
  if (!row) return row;
  const out = { ...row };
  for (const field of OWNER_FIELDS) {
    if (present(out[field])) out[field] = openCredential(out[field], { collection: OWNER, id: String(row._id), field });
  }
  return out;
}

/** A raw connections row as the store would write it: `credentials.token` sealed for its `_id`. */
export function sealConnectionRow(row) {
  if (!present(row?.credentials?.token)) return row;
  return {
    ...row,
    credentials: { ...row.credentials, token: sealCredential(row.credentials.token, { collection: CONNECTIONS, id: String(row._id), field: CONNECTION_TOKEN_PATH }) }
  };
}

/** A raw connections row with `credentials.token` opened (`null` when it does not open). */
export function openConnectionRow(row) {
  if (!present(row?.credentials?.token)) return row;
  return {
    ...row,
    credentials: { ...row.credentials, token: openCredential(row.credentials.token, { collection: CONNECTIONS, id: String(row._id), field: CONNECTION_TOKEN_PATH }) }
  };
}

/** Every row of an owner-credentials collection, opened. */
export async function openedOwnerRows(collection, filter = {}) {
  return (await collection.find(filter).toArray()).map(openOwnerRow);
}

/** Every row of a connections collection, opened. */
export async function openedConnectionRows(collection, filter = {}) {
  return (await collection.find(filter).toArray()).map(openConnectionRow);
}
