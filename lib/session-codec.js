/**
 * The session codec: the one seam every read and write of a `sessions` row goes through (LIN-1522 D5, piece 2,
 * LIN-4660).
 *
 * Session rows hold provider tokens. A later piece encrypts them here, in one place, so no code may read a secret
 * from a raw row or write a session into a row except through this module:
 *
 *   - writers: `writeSessionRow` (`MongoSessionStore.set`: upserts and rolls `expires`) and `writeSessionContent`
 *     (`persistSessionRow` in server.js and `scripts/revert-connection-backed.js`: `$set` of `session` ONLY, never
 *     `expires`, so a background refresh never rolls the 30-day TTL, LIN-1373). Both store `encodeSessionRow(session)`.
 *   - readers: `readSessionRows` (every scan of the collection) and `readSessionRow` (`MongoSessionStore.get`). Both
 *     hand back `decodeSessionRow(row)`.
 *
 * `tests/unit/lin-4660-session-codec-census.test.js` fails on a read or write of the collection anywhere else.
 * Allowed outside it, because they never read or write a session's content: `lib/account-erasure.js` (ids and expiry
 * by projection, delete by filter; it must never decode), `lib/kpi-stats.js` (expiry by projection), index code,
 * `MongoSessionStore.destroy/touch/cleanup` (delete, `$set` of `expires` only, delete by expiry), and operator
 * scripts that read no token field.
 *
 * Today the encoder does not encrypt (it sanitizes and deep-copies) and the decoder is the identity, so behaviour is
 * unchanged. That is the point of landing the seam first.
 */
import { isConnectionBacked, activeConnectionBackedBinding } from './connection-binding.js';
import { isSessionRowLive } from './session-row-live.js';

// Store-free on purpose: this module imports only the store-free predicates (lib/connection-binding.js) and the
// expiry rule (lib/session-row-live.js), so the pure sweeps (lib/observer-sweep.js and friends) can read rows here.

/**
 * D1 backstop (LIN-3124 PR2), run by `encodeSessionRow` on every session write. Strips `accessToken`/`credentials`/
 * `tokenExpiresAt` from a connection-backed workspace's scalar mirror, and `credentials` from any connection-backed
 * binding. Never throws; a legacy shape (no `connectionId`) is untouched. Moved here unchanged from
 * lib/connection-credential.js, which re-exports it.
 *
 * @param {Object} session
 * @returns {Object} the same session object (mutated in place)
 */
export function sanitizeSessionForPersist(session) {
  try {
    if (!session || !Array.isArray(session.workspaces)) return session;
    for (const workspace of session.workspaces) {
      if (!workspace) continue;
      const active = activeConnectionBackedBinding(workspace);
      if (isConnectionBacked(workspace) || active) {
        delete workspace.accessToken;
        delete workspace.credentials;
        delete workspace.tokenExpiresAt;
      }
      if (Array.isArray(workspace.bindings)) {
        for (const binding of workspace.bindings) {
          if (isConnectionBacked(binding)) delete binding.credentials;
        }
      }
    }
  } catch (err) {
    console.error('[connection-credential] sanitizeSessionForPersist failed:', err);
  }
  return session;
}

/**
 * A deep copy of a session value as the database would store it: own enumerable properties of objects (a class
 * instance such as express-session's `Session` or `Cookie` becomes a plain object, as BSON stores it), arrays
 * element by element, `Date`s as new `Date`s, function-valued properties dropped (BSON skips them). Never throws.
 */
function copySessionValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'function' ? null : copySessionValue(item)));
  const out = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item === 'function') continue;
    out[key] = copySessionValue(item);
  }
  return out;
}

/**
 * The value to store in a row's `session` field.
 *
 * Order matters and is kept from the writers it replaces: `sanitizeSessionForPersist` runs on the LIVE session first
 * (both writers always did this in place, LIN-3124 PR2 D1, and request code after a save sees the sanitized object,
 * as before); then the result is deep-copied, and only the copy is stored. A later piece encrypts the copy's secret
 * fields, never the live object: routes save mid-request and read the token afterwards, and the headless refreshers
 * keep using the in-memory session after persisting.
 *
 * @param {Object} session - the live session
 * @returns {Object} a copy, safe to store and to change
 */
export function encodeSessionRow(session) {
  return copySessionValue(sanitizeSessionForPersist(session));
}

/**
 * A stored row as readers see it: the same row with its `session` decoded. Today decoding is the identity (the row's
 * fields and the `session` value are returned as stored, string-encoded sessions included), so a reader that
 * changes the session and persists it changes the object it read, exactly as before.
 *
 * @param {Object|null|undefined} row
 * @returns {Object|null|undefined} a new row object, or the input when it is not a row
 */
export function decodeSessionRow(row) {
  if (!row || typeof row !== 'object') return row;
  return { ...row, session: row.session };
}

/**
 * Every session row, decoded. By default only live rows (the LIN-3506 expiry rule in lib/session-row-live.js,
 * judged at `now`), so a sweep that passes its tick time keeps judging expiry at that time.
 *
 * `includeExpired: true` keeps rows whose `expires` has passed but which the hourly sweep has not yet deleted. Only
 * readers that scanned every row before this seam pass it (server.js's `resolveWorkspaceAccess` and its suspect
 * refresh `loadSessions`, and operator scripts), so their behaviour does not change here.
 *
 * Errors from the database propagate; each caller keeps the fail-soft handling it had.
 *
 * @param {{find: Function}} collection - the sessions collection
 * @param {{now?: number|Date, includeExpired?: boolean}} [options]
 * @returns {Promise<Object[]>}
 */
export async function readSessionRows(collection, { now = Date.now(), includeExpired = false } = {}) {
  const rows = await collection.find({}).toArray();
  const kept = includeExpired ? (rows || []) : (rows || []).filter((row) => isSessionRowLive(row, now));
  return kept.map(decodeSessionRow);
}

/**
 * One session row by id, decoded, or null. Liveness is the caller's (`MongoSessionStore.get` deletes an expired row).
 *
 * @param {{findOne: Function}} collection
 * @param {string} sid
 * @returns {Promise<Object|null>}
 */
export async function readSessionRow(collection, sid) {
  const row = await collection.findOne({ _id: sid });
  return row ? decodeSessionRow(row) : null;
}

/**
 * Create or replace a session row and set its expiry (`MongoSessionStore.set`).
 *
 * @param {{updateOne: Function}} collection
 * @param {string} sid
 * @param {Object} session - the live session; it is encoded, never stored by reference
 * @param {{expires: Date}} options
 * @returns {Promise<*>} the driver's update result
 */
export function writeSessionRow(collection, sid, session, { expires }) {
  return collection.updateOne(
    { _id: sid },
    { $set: { session: encodeSessionRow(session), expires } },
    { upsert: true }
  );
}

/**
 * Replace an existing row's session content and nothing else: never `expires`, never an upsert. This is the
 * TTL-preserving write (LIN-1373) behind server.js's `persistSessionRow`, which the headless refreshers use, so a
 * background refresh leaves the session's 30-day-from-last-human-activity lifetime untouched.
 *
 * @param {{updateOne: Function}} collection
 * @param {string} sid
 * @param {Object} session - the live session; it is encoded, never stored by reference
 * @returns {Promise<*>} the driver's update result
 */
export function writeSessionContent(collection, sid, session) {
  return collection.updateOne({ _id: sid }, { $set: { session: encodeSessionRow(session) } });
}
