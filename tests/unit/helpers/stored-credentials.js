// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Test-side view of stored credentials (LIN-4661; session rows, LIN-4662).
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
import { SESSIONS_COLLECTION, SESSION_SECRET_FIELDS, decodeSessionRow } from '../../../lib/session-codec.js';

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

// ---------------------------------------------------------------------------
// Session rows (LIN-4662). Every secret-named string anywhere in a stored
// session (`SESSION_SECRET_FIELDS`, lib/session-codec.js) is an envelope bound
// to the `sessions` collection, the row's `_id` and the field's dotted path from
// the row (`session.workspaces.0.credentials.token`). A string inside an array
// held under a secret name is sealed too. Written here independently of the
// codec's own walker, so a test that seeds through this helper also checks the
// codec's binding: a drift in either makes the row unreadable.
//
// Seeding seals only: it does not run the D1 sanitizer the real writers run,
// so a test that plants a stray field keeps it.
// ---------------------------------------------------------------------------

const SESSION_SECRET_NAMES = new Set(SESSION_SECRET_FIELDS);

function sealSessionValue(value, path, secret, id) {
  if (typeof value === 'string') return secret ? sealCredential(value, { collection: SESSIONS_COLLECTION, id, field: path }) : value;
  if (Array.isArray(value)) return value.map((item, i) => sealSessionValue(item, `${path}.${i}`, secret, id));
  if (value === null || typeof value !== 'object' || value instanceof Date) return value;
  const out = {};
  for (const key of Object.keys(value)) out[key] = sealSessionValue(value[key], `${path}.${key}`, SESSION_SECRET_NAMES.has(key), id);
  return out;
}

/**
 * A raw `sessions` row as the codec's writers would store it: every session secret sealed for the row's `_id`
 * (which it must have: an envelope is bound to it). A string-encoded `session` (no writer makes one; readers
 * tolerate it) stays a string, with its secrets sealed inside.
 */
export function sealSessionRow(row) {
  if (!row || row.session === undefined || row.session === null) return row;
  if (row._id === undefined || row._id === null) throw new Error('sealSessionRow needs the row _id its envelopes are bound to');
  if (typeof row.session === 'string') {
    return { ...row, session: JSON.stringify(sealSessionValue(JSON.parse(row.session), 'session', false, String(row._id))) };
  }
  return { ...row, session: sealSessionValue(row.session, 'session', false, String(row._id)) };
}

/** Each row sealed (`sealSessionRow`). */
export function sealSessionRows(rows) {
  return (rows || []).map(sealSessionRow);
}

/** A raw `sessions` row as readers see it (the codec's decoder): secrets opened, or `null` when the row is dead. */
export function openSessionRow(row) {
  return decodeSessionRow(row);
}
