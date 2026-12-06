// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The session codec: the one seam every read and write of a `sessions` row goes through (LIN-1522 D5; the seam landed
 * in piece 2, LIN-4660, and encryption in piece 4, LIN-4662).
 *
 * Session rows hold provider tokens, so no code may read a secret from a raw row or write a session into a row except
 * through this module:
 *
 *   - writers: `writeSessionRow` (`MongoSessionStore.set`: upserts and rolls `expires`) and `writeSessionContent`
 *     (`persistSessionRow` in server.js and `scripts/revert-connection-backed.js`: `$set` of `session` ONLY, never
 *     `expires`, so a background refresh never rolls the 30-day TTL, LIN-1373). Both store `encodeSessionRow(...)`.
 *   - readers: `readSessionRows` (every scan of the collection) and `readSessionRow` (`MongoSessionStore.get`). Both
 *     hand back `decodeSessionRow(row)`.
 *   - the one raw writer that writes no secret: `unsetStalePendingCarriers`, the hourly carrier sweep.
 *
 * ## Encryption (LIN-4662)
 *
 * The encoder seals every secret field of the stored copy as an envelope (lib/credential-envelope.js) bound to the
 * `sessions` collection, the row's `_id` and the field's dotted path. Secret fields are found by NAME anywhere in the
 * session ({@link SESSION_SECRET_FIELDS}), not by a path list, so a carrier nobody listed (`pendingMerge.refreshToken`,
 * `pendingMerge.workspace.accessToken`, `jiraPending.accessToken`) is sealed too. A new secret name is one edit to
 * that list; the all-collection sentinel sweep (tests/unit/lin-4662-sentinel-sweep.test.js) fails until it is made.
 *
 * The decoder fails closed: a row with a secret that is still plaintext, or that does not open (another key, another
 * row, another field, tampered), is not live. `decodeSessionRow` returns null for it, `readSessionRows` skips it and
 * `MongoSessionStore.get` destroys it. That is how sessions written before encryption are dropped, with no migration
 * (LIN-1522 D8: users re-link). Because every legitimate writer goes through the encoder, none can produce such a row;
 * `tests/unit/lin-4660-session-codec-census.test.js` is the guard against a new raw writer.
 *
 * ## A Jira Basic token is never live in a session (LIN-4663)
 *
 * decision-15b9423e (LIN-1522 D6) reverses ruling `lin3127-jira-basic-retention`: a Jira Basic API token lives only
 * as an envelope in its Connection record, and the Basic link seam (routes/jira-auth.js) lands connection-backed or
 * fails. A session that still holds one in a legacy-shape binding (`sessionHoldsJiraBasicToken`,
 * lib/connection-binding.js: written before LIN-4663, plaintext or sealed) is read exactly like a plaintext secret:
 * not live, so `get` destroys it, the readers skip it and the person signs in and re-links. Legacy OAuth Jira
 * bindings (`authType: 'oauth'`) are a different shape and stay live. The purge removes such rows too
 * ({@link sessionHoldsDeadJiraBasicToken}).
 *
 * `tests/unit/lin-4660-session-codec-census.test.js` fails on a read or write of the collection anywhere else.
 * Allowed outside it, because they never read or write a session's content: `lib/account-erasure.js` (ids and expiry
 * by projection, delete by filter; it must never decode), `lib/kpi-stats.js` (expiry by projection),
 * `lib/credential-purge.js` (judges a row by envelope form through `sessionHoldsPlaintextSecret`, deletes by id,
 * never opens), index code,
 * `MongoSessionStore.destroy/touch/cleanup` (delete, `$set` of `expires` only, delete by expiry), and operator
 * scripts that read no token field.
 */
import { isConnectionBacked, activeConnectionBackedBinding, sessionHoldsJiraBasicToken } from './connection-binding.js';
import { liveSessionRows } from './session-row-live.js';
import { sealCredential, openCredential, isCredentialEnvelope } from './credential-envelope.js';

/** The collection every session envelope is bound to (the associated data's `collection`). */
export const SESSIONS_COLLECTION = 'sessions';

/**
 * The field names that hold a secret, wherever they appear in a session (LIN-1522 D5). A string under one of these
 * names is stored only as an envelope; a string inside an array under one of them too.
 */
export const SESSION_SECRET_FIELDS = Object.freeze(['accessToken', 'token', 'refreshToken', 'apiToken', 'openRouterApiKey']);
const SECRET_NAMES = new Set(SESSION_SECRET_FIELDS);

/**
 * The pending-pick carriers a session may hold while a person finishes linking (LIN-1522 D5, long-lived residue):
 * `pendingMerge` (lib/account-conflict.js) and `jiraPending` (routes/jira-auth.js). Each carries a token and a
 * `createdAt` (epoch ms). The hourly sweep removes one older than {@link PENDING_CARRIER_MAX_AGE_MS}.
 */
export const PENDING_CARRIERS = Object.freeze(['pendingMerge', 'jiraPending']);
export const PENDING_CARRIER_MAX_AGE_MS = 30 * 60 * 1000;

/**
 * The workspace-reconcile stamp (LIN-4701, D3 of plan-38a81de8): when this session's workspace list was last
 * reconciled with its account (lib/account-workspace-restore.js), epoch ms. A signed-in page navigation reconciles
 * when the stamp is absent or older than {@link WORKSPACE_RECONCILE_INTERVAL_MS}, so a workspace added or removed on
 * one device reaches the others within a minute, and a page view is not a database round trip each time. Not a
 * secret, and not carried across a regenerate: a fresh session reconciles on its first page.
 */
export const WORKSPACE_RECONCILE_STAMP = 'workspacesReconciledAt';
export const WORKSPACE_RECONCILE_INTERVAL_MS = 60 * 1000;

/**
 * The session field holding the account's display email, which the frame's band names (LIN-4701, D8). Written by the
 * email confirm (routes/email-auth.js) and every workspace reconcile (lib/account-workspace-restore.js), read by the
 * frame (lib/components/frame.js). The one spelling of it: all three import this constant. Not a secret.
 */
export const ACCOUNT_EMAIL_FIELD = 'accountEmail';

/**
 * The session field holding the account's edge-held Reconnect lines (LIN-4759): the workspaces the account holds (a
 * live account-workspace edge) that nothing opens, as the last workspace reconcile read them
 * (lib/account-workspace-restore.js `readAccountWorkspaces`, its `reconnect`). The workspace menu lists them, with the
 * session's lost list (lib/workspace.js `lostWorkspaces`), so a page draws them from the session with no database read.
 * Written only here: `reconcile` replaces the whole list ({@link writeReconnectLines}) and the account page's Dismiss
 * takes one off ({@link clearReconnectLine}). `{id, urlKey, provider}` only, no name and no credential, capped (the
 * writer is handed `LOST_WORKSPACES_MAX`). Not the lost list: that one means "a credential failed while its connection
 * stayed", and Dismiss and the restore read it. Not a secret, and not carried across a regenerate: a fresh session's
 * first page reconciles and writes it again.
 */
export const RECONNECT_LINES_FIELD = 'reconnectLines';

/** One line as stored: id/urlKey/provider, each a string or null; null when it names no workspace at all. */
function reconnectLine(line) {
  const text = (v) => (typeof v === 'string' && v ? v : null);
  const kept = { id: text(line?.id ?? line?.workspaceId), urlKey: text(line?.urlKey), provider: text(line?.provider) };
  return kept.id || kept.urlKey ? kept : null;
}

export const sameWorkspace = (a, b) => Boolean((a.id && b.id && a.id === b.id) || (a.urlKey && b.urlKey && a.urlKey === b.urlKey));

/**
 * The session's edge-held Reconnect lines ({@link RECONNECT_LINES_FIELD}), always an array of `{id, urlKey, provider}`.
 * @param {Object} session
 * @returns {Array<{id: string|null, urlKey: string|null, provider: string|null}>}
 */
export function reconnectLinesOf(session) {
  const list = session?.[RECONNECT_LINES_FIELD];
  return Array.isArray(list) ? list.map(reconnectLine).filter(Boolean) : [];
}

/**
 * Replace the session's edge-held Reconnect lines with what the account holds now (`reconcile`). Each line is reduced
 * to id/urlKey/provider, one per workspace (by id or urlKey), at most `max`; none clears the field.
 * @param {Object} session
 * @param {Array<{workspaceId?: string|null, id?: string|null, urlKey?: string|null, provider?: string|null}>} lines
 * @param {number} max - the cap (`LOST_WORKSPACES_MAX`, lib/workspace.js)
 */
export function writeReconnectLines(session, lines, max) {
  if (!session) return;
  const kept = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const entry = reconnectLine(line);
    if (entry && !kept.some(k => sameWorkspace(k, entry))) kept.push(entry);
  }
  const capped = kept.slice(0, Math.max(0, Number.isInteger(max) ? max : 0));
  if (capped.length) session[RECONNECT_LINES_FIELD] = capped;
  else delete session[RECONNECT_LINES_FIELD];
}

/**
 * Take one workspace's line off the session (the account page's Dismiss), by id or urlKey, so the next page no longer
 * lists it. The next reconcile does not bring it back: Dismiss marks the edge removed, and a removed edge is no line.
 * @param {Object} session
 * @param {{workspaceId?: string|null, urlKey?: string|null}} workspace
 */
export function clearReconnectLine(session, { workspaceId = null, urlKey = null } = {}) {
  if (!session || !Array.isArray(session[RECONNECT_LINES_FIELD])) return;
  const gone = { id: workspaceId || null, urlKey: urlKey || null };
  writeReconnectLines(session, reconnectLinesOf(session).filter(line => !sameWorkspace(line, gone)), session[RECONNECT_LINES_FIELD].length);
}

/** Is this session's workspace list due a reconcile at `now`? */
export function workspaceReconcileDue(session, now = Date.now()) {
  const at = session?.[WORKSPACE_RECONCILE_STAMP];
  return !(typeof at === 'number' && Number.isFinite(at) && now - at < WORKSPACE_RECONCILE_INTERVAL_MS && at <= now);
}

/** Stamp the session as reconciled at `now`. */
export function stampWorkspaceReconcile(session, now = Date.now()) {
  if (session) session[WORKSPACE_RECONCILE_STAMP] = now;
}

/**
 * Is this request a person's HTML page navigation? The one test for "a page view may change the session" (LIN-4759):
 * the workspace reconcile (lib/account-workspace-restore.js `reconcileMiddleware`) and opening a workspace
 * (server.js `workspaceFromUrl` → {@link makeWorkspaceCurrent}) both ask it. A `GET` that accepts HTML, outside `/api/`:
 * a page's own polls and fetches live under `/api/`, and an open tab left on another workspace keeps polling it, so an
 * `/api/` request never counts, whatever its `Accept` says. Otherwise that stale tab would flip the current workspace
 * back on its next poll.
 * @param {import('express').Request} req
 * @returns {boolean}
 */
export function isPageNavigation(req) {
  if (req?.method !== 'GET') return false;
  if (!(req.get?.('accept') || '').includes('text/html')) return false;
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  return !path.includes('/api/');
}

/**
 * Make the workspace a person opened the session's current one (LIN-4759), so pages outside a workspace (the account
 * page, the error pages' band) name the workspace they are in, not one they left. The one write of
 * `activeWorkspaceId` for an opened workspace: server.js's `workspaceFromUrl` calls it on a page navigation
 * ({@link isPageNavigation}) only. The writes at sign-in and add are first opens and stay where they are
 * (tests/unit/lin-4759-workspace-identity-census.test.js pins them). Writes nothing when it is already current, so an
 * unchanged session is not saved again.
 * @param {Object} session - req.session
 * @param {{id?: string}} workspace - the session entry opened
 * @returns {boolean} whether the session changed
 */
export function makeWorkspaceCurrent(session, workspace) {
  if (!session || !workspace?.id || session.activeWorkspaceId === workspace.id) return false;
  session.activeWorkspaceId = workspace.id;
  return true;
}

// Store-free on purpose: this module imports only the store-free predicates (lib/connection-binding.js) and the
// expiry rule (lib/session-row-live.js), so the pure sweeps (lib/observer-sweep.js and friends) can read rows here.

/**
 * D1 backstop (LIN-3124 PR2), run by `encodeSessionRow` on every session write. Strips `accessToken`/`credentials`/
 * `tokenExpiresAt` from a connection-backed workspace's scalar mirror, and `credentials` from any connection-backed
 * binding. Never throws; a legacy shape (no `connectionId`) is untouched. Moved here from
 * lib/connection-credential.js (LIN-4660); this is its one home.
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
    console.error('[session-codec] sanitizeSessionForPersist failed:', err);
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

/** A plain object (as BSON stores one, and as a driver reads one back), not a Date, ObjectId or other instance. */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Walks a session value and replaces each secret string by `transform(string, path)`, returning a new value. Plain
 * objects and arrays are rebuilt; every other value (a Date, an ObjectId) is passed through by reference. A string is
 * a secret when its own key is a secret name, or when it is an element of an array held under one. `path` is the
 * dotted path from the row (`session.workspaces.0.credentials.token`), the envelope's `field`.
 */
function mapSecrets(value, path, secret, transform) {
  if (typeof value === 'string') return secret ? transform(value, path) : value;
  if (Array.isArray(value)) return value.map((item, i) => mapSecrets(item, `${path}.${i}`, secret, transform));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = mapSecrets(value[key], `${path}.${key}`, SECRET_NAMES.has(key), transform);
  }
  return out;
}

const where = (sid, field) => ({ collection: SESSIONS_COLLECTION, id: String(sid), field });

/**
 * The value to store in a row's `session` field.
 *
 * Order matters and is kept from the writers it replaces: `sanitizeSessionForPersist` runs on the LIVE session first
 * (both writers always did this in place, LIN-3124 PR2 D1, and request code after a save sees the sanitized object,
 * as before); then the result is deep-copied, and the copy's secret fields are sealed for this row (LIN-4662). The
 * live object is never encrypted: routes save mid-request and read the token afterwards, and the headless refreshers
 * keep using the in-memory session after persisting, so sealing it would hand later code a ciphertext.
 *
 * Throws when a secret field of the live session already holds an envelope (`sealCredential` refuses one): every
 * read opens, so that is a programming error, and storing it would make the row unreadable.
 *
 * @param {Object} session - the live session
 * @param {string} sid - the row's `_id`, which every envelope in it is bound to
 * @returns {Object} a copy, safe to store and to change
 */
export function encodeSessionRow(session, sid) {
  if (typeof sid !== 'string' || !sid) throw new Error('encodeSessionRow needs the row id');
  const copy = copySessionValue(sanitizeSessionForPersist(session));
  return mapSecrets(copy, 'session', false, (plaintext, field) => sealCredential(plaintext, where(sid, field)));
}

/**
 * A stored `session` value as a plain object: a string-encoded session is parsed first. `null` when it does not parse
 * or is not a plain object. The one place both the decoder and the plaintext test start from, so they cannot drift.
 */
function parseStoredSession(stored) {
  let session = stored;
  if (typeof session === 'string') {
    try {
      session = JSON.parse(session);
    } catch {
      return null;
    }
  }
  return isPlainObject(session) ? session : null;
}

/**
 * The stored session with its secrets opened, or null when any secret is plaintext or does not open.
 * A string-encoded session (no writer makes one; readers tolerate it) is parsed first; one that does not parse is
 * treated as unreadable.
 */
function openSession(stored, sid) {
  const session = parseStoredSession(stored);
  if (session === null) return null;
  const id = typeof sid === 'string' && sid ? sid : null;
  let dead = false;
  const opened = mapSecrets(session, 'session', false, (value, field) => {
    // A row with no string `_id` cannot hold an envelope bound to it: any secret there is dead.
    const plaintext = dead || !id ? null : openCredential(value, where(id, field));
    if (plaintext === null) dead = true;
    return plaintext;
  });
  if (dead) return null;
  // LIN-4663: a legacy-shape Jira Basic binding is not live (decision-15b9423e; module header).
  return sessionHoldsJiraBasicToken(opened) ? null : opened;
}

/**
 * A stored row as readers see it: a new row object with its `session` decoded (secrets opened, a new object), or
 * `null` when the row is not live under encryption: a secret is still plaintext (written before LIN-4662), or does
 * not open (another key, copied from another row or field, tampered), or the session is not an object, or it holds a
 * Jira Basic token in a legacy-shape binding (LIN-4663). Fails closed:
 * never a half-opened session, never an envelope in place of a token.
 *
 * Every other field of the row is returned as stored. A reader that changes the decoded session and persists it
 * stores what it changed, through the encoder.
 *
 * @param {Object|null|undefined} row
 * @returns {Object|null|undefined} the decoded row, `null` for a dead row, or the input when it is not a row
 */
export function decodeSessionRow(row) {
  if (!row || typeof row !== 'object') return row;
  const session = openSession(row.session, row._id);
  if (session === null) return null;
  return { ...row, session };
}

/**
 * Does a stored `session` value hold a secret that is not an envelope? Judged by FORM only
 * (`isCredentialEnvelope`), never by opening, so a wrong key can never make an envelope look like plaintext. The
 * purge (lib/credential-purge.js) removes such rows; the decoder already reads them as dead. A string-encoded
 * session is parsed first; one that does not parse shows no secret and is not counted.
 *
 * @param {*} stored - a row's `session` field as stored
 * @returns {boolean}
 */
export function sessionHoldsPlaintextSecret(stored) {
  const session = parseStoredSession(stored);
  if (session === null) return false;
  let found = false;
  mapSecrets(session, 'session', false, (value) => {
    if (!isCredentialEnvelope(value)) found = true;
    return value;
  });
  return found;
}

/**
 * Does a stored `session` value hold a Jira Basic token in a legacy-shape binding (LIN-4663)? Judged by SHAPE only
 * (`sessionHoldsJiraBasicToken`, the same predicate the decoder applies), never by opening, so the purge
 * (lib/credential-purge.js) counts and removes the rows the decoder reads as dead whatever key sealed them.
 *
 * @param {*} stored - a row's `session` field as stored
 * @returns {boolean}
 */
export function sessionHoldsDeadJiraBasicToken(stored) {
  const session = parseStoredSession(stored);
  return session !== null && sessionHoldsJiraBasicToken(session);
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
  const kept = includeExpired ? (rows || []) : liveSessionRows(rows, now);
  // A row that does not decode (plaintext or unopenable secret) is skipped, never handed out (LIN-4662).
  return kept.map(decodeSessionRow).filter(Boolean);
}

/**
 * The account ids named by a live session (LIN-4686: the abandoned local-account sweep keeps any account in it).
 * Read through `readSessionRows`, so it judges expiry by the one rule at `now` and decodes like every other reader: a
 * row that does not decode (a plaintext or unopenable secret, LIN-4662, or a legacy Jira Basic binding, LIN-4663) is
 * not live, because `MongoSessionStore.get` destroys it on its next request, so no one can sign in through it. A
 * string-encoded session is parsed by the decoder, so its account counts too. An id is returned as stored, never
 * canonicalised: the sweep takes no merged account at all.
 *
 * Errors from the database propagate: a caller that cannot read sessions must not treat that as "nobody is signed in".
 *
 * @param {{find: Function}} collection - the sessions collection
 * @param {{now?: number|Date}} [options]
 * @returns {Promise<Set<string>>}
 */
export async function liveSessionAccountIds(collection, { now = Date.now() } = {}) {
  const ids = new Set();
  for (const row of await readSessionRows(collection, { now })) {
    const accountId = row.session?.accountId;
    if (typeof accountId === 'string' && accountId) ids.add(accountId);
  }
  return ids;
}

/**
 * One session row by id: `{ row, dead }`. `row` is the decoded row, or null when there is none or it does not decode;
 * `dead` is true when a row exists but does not decode (a plaintext or unopenable secret, LIN-4662), so the caller
 * (`MongoSessionStore.get`) can destroy it. Liveness by expiry is the caller's too.
 *
 * @param {{findOne: Function}} collection
 * @param {string} sid
 * @returns {Promise<{row: Object|null, dead: boolean}>}
 */
export async function readSessionRow(collection, sid) {
  const stored = await collection.findOne({ _id: sid });
  if (!stored) return { row: null, dead: false };
  const row = decodeSessionRow(stored);
  return { row, dead: row === null };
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
export async function writeSessionRow(collection, sid, session, { expires }) {
  return collection.updateOne(
    { _id: sid },
    { $set: { session: encodeSessionRow(session, sid), expires } },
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
export async function writeSessionContent(collection, sid, session) {
  return collection.updateOne({ _id: sid }, { $set: { session: encodeSessionRow(session, sid) } });
}

/**
 * The hourly carrier sweep (LIN-1522 D5): unsets each pending-pick carrier ({@link PENDING_CARRIERS}) whose
 * `createdAt` is older than {@link PENDING_CARRIER_MAX_AGE_MS}, or missing (only a carrier written before LIN-4662
 * lacks one). A raw `$unset` on purpose: it writes no secret, removes one, and must not roll `expires` or re-encode
 * a session it never read. A route that then finds the carrier gone already treats the pick as abandoned
 * (`/auth/merge/confirm` "Merge Expired", `/auth/jira/oauth/link` "Session Expired").
 *
 * Called from `MongoSessionStore.cleanup` (lib/hourly-cleanup.js runs it).
 *
 * @param {{updateMany: Function}} collection
 * @param {{now?: number}} [options]
 * @returns {Promise<number>} rows changed
 */
export async function unsetStalePendingCarriers(collection, { now = Date.now() } = {}) {
  const cutoff = now - PENDING_CARRIER_MAX_AGE_MS;
  let changed = 0;
  for (const carrier of PENDING_CARRIERS) {
    const result = await collection.updateMany(
      {
        [`session.${carrier}`]: { $type: 'object' },
        $or: [{ [`session.${carrier}.createdAt`]: { $lt: cutoff } }, { [`session.${carrier}.createdAt`]: { $exists: false } }],
      },
      { $unset: { [`session.${carrier}`]: '' } }
    );
    changed += result?.modifiedCount || 0;
  }
  return changed;
}
