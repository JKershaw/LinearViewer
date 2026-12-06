// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Durable, write-only Connection record (LIN-3127, Session 1 of LIN-2149's
 * Account -> Connection -> Workspace cutover). Dual-written alongside the
 * existing binding/owner-credential writers through the shared
 * {@link writeConnection} helper. NO read path is wired to it yet (LIN-3124
 * owns the read cutover), and — unlike the first plan draft — NO delete path
 * either: see "Lifecycle" below for why deletion is deferred whole, not
 * partially, and what that leaves outstanding.
 *
 * Schema:
 * {
 *   _id:          `${accountId}::${normalizeProviderName(provider)}::${unitId}`,
 *   accountId, provider, unitId,
 *   credentials: { token, tokenExpiresAt, installationId,
 *                  email, authType, cloudId },   // verbatim subset of the
 *                                                 // binding's POST-linkProvider
 *                                                 // merged credentials — see
 *                                                 // "Record contents" below.
 *                                                 // `token` is never named
 *                                                 // `apiToken` for Jira Basic
 *                                                 // (apiToken is a read-side
 *                                                 // projection only,
 *                                                 // getBindingCallScope /
 *                                                 // getWorkspaceCallScope).
 *   stamp,        // opaque revision stamp (LIN-4659), see below
 *   createdAt, updatedAt
 * }
 *
 * ## The revision stamp (LIN-4659)
 *
 * A row's `stamp` is the same opaque random revision stamp the owner records
 * carry (`mintCredentialStamp`, lib/owner-credential-store.js), minted by every
 * write that replaces the row's credentials: `put` (when it writes them),
 * `link`, `updateCredentials` and the mirror repair itself. The repair
 * (`mirrorCredentialIfUnchanged`) is the store's one compare-and-set: it
 * matches the stamp of the row its caller read, never the stored token. A row
 * written before LIN-4659 has no stamp; its repair matches `{stamp: null}`
 * (the row is still stampless) and mints one. LIN-4661 deleted the value
 * compare that used to ride along: the token it compared is plaintext, which no
 * longer opens, and every writer since LIN-4659 mints a stamp, so a stampless
 * row can only change by gaining one.
 *
 * ## Encrypted at rest (LIN-1522, LIN-4661)
 *
 * `credentials.token` is stored only as a credential envelope
 * (lib/credential-envelope.js) bound to this collection, the row's `_id` and
 * the field path. Every write seals it; every read opens it. A stored token
 * that does not open (plaintext from before LIN-4661, or another key's
 * envelope) reads as ABSENT: the row comes back with no `credentials.token`,
 * so the token is re-minted or overlaid from the owner record as for any row
 * that holds none, and an envelope never reaches a provider. `email`,
 * `installationId`, `cloudId`, `authType` and `tokenExpiresAt` are not secrets
 * and stay readable: `updateCredentials` guards on `tokenExpiresAt` in the
 * database. `scripts/purge-plaintext-credentials.mjs` removes rows whose token
 * is not an envelope.
 *
 * ## The (accountId, provider, unitId) partition
 *
 * `unitId` is the provider-declared connection unit, derived per provider by
 * {@link unitIdForBinding}: the GitHub installation id, the
 * Jira binding `scope` (site URL — never `cloudId`, which a Basic binding does
 * not carry), or the Linear binding `scope` (the org id; `connectionUnit` is
 * null for Linear, so this reads the same field as Jira). The provider is
 * folded into the `_id` through `normalizeProviderName`, applying LIN-1887's
 * partition lesson: without it, linking Jira would overwrite Linear's record.
 * Both the provider AND the unit id are in the key from day one so several
 * installations/sites/orgs never collapse into one record.
 *
 * ## Record contents (the write helper)
 *
 * {@link writeConnection} reads the binding back AFTER `linkProvider` merged
 * the new credential into it (`lib/workspace.js:427`) and copies only the
 * whitelisted fields below off the merged object. A seam that wrote the
 * call-site literal instead would silently drop previously-set fields on an
 * update (e.g. a Jira Basic -> OAuth upgrade-in-place losing `email`).
 *
 * ## What is stored, per class, and retention (LIN-1522)
 *
 * The token is an envelope (above); no expiry is added (LIN-1522 plan D7).
 * Per-class exposure (verified against source, not assumed):
 *   - Jira Basic `token` (Atlassian API token): STORED, as an envelope, and
 *     ONLY here. decision-15b9423e (LIN-1522, the person who asked) reverses
 *     the old ruling `lin3127-jira-basic-retention` (fd45fc6a / 04461f8f),
 *     which kept the token out of this store and in 30-day sessions instead.
 *     Since LIN-4663 the Basic link seam (`routes/jira-auth.js`) lands the
 *     binding connection-backed through `link()` or fails, with no legacy
 *     fallback, so the token is never in a session and a Basic row is the one
 *     copy. It never expires (`tokenExpiresAt` is MAX_SAFE_INTEGER) and has no
 *     owner record or refresh. Its delete paths are the Connection lifecycle's
 *     (`lib/connection-lifecycle.js`: unlink, workspace removal, revoke,
 *     account merge) and account erasure (by `_id` prefix). A session still
 *     holding a legacy Basic binding is not live (lib/session-codec.js).
 *     {@link writeConnection}, the legacy dual-write, never writes a Basic
 *     credential: a legacy Basic binding would mean a second copy in a session.
 *   - Jira OAuth `token` (access token, no refreshToken — linkProvider never
 *     mirrors it) and Linear OAuth `token`: both already durable via
 *     OwnerCredentialStore (7-site delete lifecycle applies there); this store
 *     adds a second, UNDELETED copy of an already-lifecycled secret that
 *     self-invalidates at its real provider-set expiry.
 *   - GitHub installation token: this row is its only durable
 *     copy (GitHub-family owns no OwnerCredentialStore record at all); it
 *     self-invalidates at GitHub's real ~1h expiry, and only the (non-secret)
 *     installationId persists usefully past that.
 *
 * ## Lifecycle, referents and `origin` (LIN-3124 PR2)
 *
 * PR2 lands the additive read/delete lifecycle. Deletion authority is
 * deliberately narrow, so a LIN-3127-born row (which has no `referents` field
 * and no `origin`) can never be deleted or reported by this ticket even after a
 * connection-backed `link` shares it:
 *
 *   - the three-state rule (D10): **absent** `referents` = a dual-write row
 *     never connection-managed; **`[]`** = referenced and now empty;
 *     **non-empty** = referenced. Rows with `referents` absent are never
 *     returned by `readConnectionsByReferent` / `readReferencedConnections`,
 *     and never deleted by `deleteIfUnreferenced` / the merge prefix deleter.
 *   - `link` is one atomic upsert: `$set` credentials, `$addToSet` the
 *     referent, `$setOnInsert: {origin:'connection'}`. `origin` is only ever
 *     set on insert, so a LIN-3127 row that gains a referent still carries no
 *     `origin` and stays undeletable (retained for LIN-2150).
 *   - `deleteConnection` (unconditional, at a definitive-revocation site)
 *     returns the removed referents for cache-eviction fan-out;
 *     `deleteIfUnreferenced` (last-referent unlink) and
 *     `deleteEmptyByAccountPrefix` (account merge) both require
 *     `origin:'connection'` and `referents` present with `$size:0`.
 *   - `updateCredentials` mirrors a rotated credential into the row
 *     monotonically (a stale write with an older `tokenExpiresAt` is refused).
 *   - legacy `put` skips its credentials `$set` when the row is
 *     connection-managed (`referents` present), so a legacy dual-write cannot
 *     clobber a linked credential; the check-then-upsert window is bounded and
 *     self-repairs on the next refresh (`updateCredentials` is the
 *     authoritative writer and has no such skip).
 *
 * ## Indexing
 *
 * `connections` carries the D10 referent index
 * `{'referents.urlKey': 1, 'referents.provider': 1}` (lib/db-indexes.js), so the
 * connection-first read arms can find a connection by referent without a
 * collection scan. The composite-`_id` point lookups/upserts remain served by
 * the auto `_id` index.
 *
 * Conventions mirror lib/owner-credential-store.js: class +
 * `constructor({collection})`, composite-`_id` upsert, null-on-miss/no-throw.
 */

import { normalizeProviderName } from './workspace.js';
import { unitIdForBinding, isJiraBasicCredential } from './connection-binding.js';
import { mintCredentialStamp } from './owner-credential-store.js';
import { openCredential, sealIfPresent } from './credential-envelope.js';

/** The collection name the envelopes are bound to. */
export const CONNECTIONS_COLLECTION = 'connections';

/** The one secret field of a Connection row, stored only as an envelope. */
export const CONNECTION_TOKEN_PATH = 'credentials.token';

function tokenWhere(id) {
  return { collection: CONNECTIONS_COLLECTION, id: String(id), field: CONNECTION_TOKEN_PATH };
}

/**
 * The row as callers see it (LIN-4661): `credentials.token` opened, or absent
 * when it does not open. Every other field is returned as stored.
 *
 * @param {Object|null|undefined} row
 * @returns {Object|null}
 */
function openRow(row) {
  if (!row) return row ?? null;
  const token = row.credentials?.token;
  if (token === undefined || token === null) return row;
  const { token: _stored, ...rest } = row.credentials;
  const opened = openCredential(token, tokenWhere(row._id));
  return { ...row, credentials: opened === null ? rest : { ...rest, token: opened } };
}

/** A copy of a whitelisted credentials object with its token sealed for row `id` (LIN-4661). */
function sealToken(id, stored) {
  if (stored.token === undefined || stored.token === null) return stored;
  return { ...stored, token: sealIfPresent(stored.token, tokenWhere(id)) };
}

/** The explicit credential-field whitelist this store will persist (never the object wholesale). */
export const CONNECTION_CREDENTIAL_FIELDS = [
  'token',
  'tokenExpiresAt',
  'installationId',
  'email',
  'authType',
  'cloudId'
];

/** The `origin` marker `link` writes on first insert (D10). */
export const CONNECTION_ORIGIN = 'connection';

/**
 * The compare-and-set expectation for a Connection row the caller read
 * (LIN-4659), the twin of `ownerCredentialExpectation`:
 *
 * - read WITH a stamp: `{stamp}`;
 * - read WITHOUT one (a row written before LIN-4659): `{stamp: null}`, which
 *   matches only while the row is still stampless; every writer since LIN-4659
 *   mints one, so any write to the row since the read makes this miss.
 *
 * Never a filter on the token (LIN-4661): it is an envelope, a new stored form
 * on every write.
 *
 * @param {Object} observed - the row as read
 * @returns {Object}
 */
export function connectionExpectation(observed) {
  if (observed?.stamp) return { stamp: observed.stamp };
  return { stamp: null };
}

/**
 * Anchored `_id` prefix filter for `${accountId}::…` (the account-merge orphan
 * scan, D4). The account id is escaped so it cannot act as a regex.
 */
function anchorPrefixRe(accountId) {
  return new RegExp('^' + String(accountId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '::');
}

/**
 * Durable, write-only Connection store. Mirrors `lib/owner-credential-store.js`
 * conventions: class + `constructor({collection})`, `null` on a missing point
 * read, no throws.
 */
export class ConnectionStore {
  /**
   * @param {Object} options - Configuration options
   * @param {Object} options.collection - MongoDB/MangoDB collection ('connections')
   */
  constructor(options = {}) {
    this.collection = options.collection;
  }

  /** Deterministic composite point-read key, partitioned by provider and connection unit. */
  _id(accountId, provider, unitId) {
    return `${accountId}::${normalizeProviderName(provider)}::${unitId}`;
  }

  /**
   * Best-effort upsert. Never throws; logs and returns `false` on failure,
   * including when `accountId`/`provider`/`unitId` is missing (warns, no-ops) —
   * mirrors `OwnerCredentialStore.put`'s discipline exactly. `$set`s an
   * EXPLICIT field list (only whichever of `token, tokenExpiresAt,
   * installationId, email, authType, cloudId` are present on the passed-in
   * `credentials`), never the object wholesale, and stores the NORMALIZED
   * `provider` exactly as `OwnerCredentialStore.put` does.
   *
   * @param {string} accountId
   * @param {string} provider
   * @param {string} unitId - the provider's connection unit (installation id / site / org id)
   * @param {Object} [credentials] - the binding's merged credential fields
   * @returns {Promise<boolean>} true if the write succeeded
   */
  async put(accountId, provider, unitId, credentials = {}) {
    if (!accountId || !provider || !unitId) {
      console.warn('ConnectionStore.put called without accountId/provider/unitId');
      return false;
    }

    try {
      const now = new Date();
      const normalizedProvider = normalizeProviderName(provider);
      const id = this._id(accountId, normalizedProvider, unitId);
      const stored = {};
      for (const field of CONNECTION_CREDENTIAL_FIELDS) {
        if (credentials[field] !== undefined) stored[field] = credentials[field];
      }
      // D10: a connection-managed row (`referents` field present) is owned by
      // the connection lifecycle, so a legacy dual-write must not clobber its
      // credentials — the row's own metadata is still refreshed. A concurrent
      // `link` landing between this read and the write leaves a small window,
      // self-repairing on the next refresh (`updateCredentials` has no skip).
      const existing = await this.collection.findOne({ _id: id });
      const managed = existing !== null && existing !== undefined &&
        Object.prototype.hasOwnProperty.call(existing, 'referents');
      const set = { accountId, provider: normalizedProvider, unitId, updatedAt: now };
      if (!managed) {
        set.credentials = sealToken(id, stored);
        set.stamp = mintCredentialStamp();
      }
      await this.collection.updateOne(
        { _id: id },
        { $set: set, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
      return true;
    } catch (err) {
      console.error('Error saving connection:', err);
      return false;
    }
  }

  /**
   * Read a Connection by its composite parts. Test-only — added ONLY so the
   * acceptance witness's no-read-switch proof is expressible (stub-to-throw),
   * and renamed from `get` to the `readConnection*` naming law in LIN-3124 PR1
   * so an identifier-level guard can enforce that every Connection read is a
   * `readConnection*` call. NO production caller — enforced by the static
   * repo-wide guard (`tests/unit/connection-access-guard.test.js`).
   *
   * @param {string} accountId
   * @param {string} provider
   * @param {string} unitId
   * @returns {Promise<Object|null>} the stored record, or null if not found
   */
  async readConnectionByParts(accountId, provider, unitId) {
    if (!accountId || !provider || !unitId) {
      console.warn('ConnectionStore.readConnectionByParts called without accountId/provider/unitId');
      return null;
    }
    try {
      return openRow(await this.collection.findOne({
        _id: this._id(accountId, normalizeProviderName(provider), unitId)
      }));
    } catch (err) {
      console.error('Error fetching connection:', err);
      return null;
    }
  }

  // No bare delete()/deleteAll() (OwnerCredentialStore's names). Deletion
  // authority is the narrow referent-gated lifecycle below (D10/D18).

  /**
   * Atomic connection-backed link (D10 / D18 step 2). One upsert writes the
   * credential, inserts `origin: 'connection'` on first insert, and adds the
   * referent. The referent is written together with the credential — never as a
   * separate compensating step — so `removeReferent` is not part of any
   * fallback. Never throws; `false` on failure or missing key parts.
   *
   * @param {string} accountId
   * @param {string} provider
   * @param {string} unitId
   * @param {Object} [credentials]
   * @param {Object} [referent] - `{urlKey, provider, scope}`; added only when provided
   * @returns {Promise<boolean>}
   */
  async link(accountId, provider, unitId, credentials = {}, referent) {
    if (!accountId || !provider || !unitId) {
      console.warn('ConnectionStore.link called without accountId/provider/unitId');
      return false;
    }
    try {
      const now = new Date();
      const normalizedProvider = normalizeProviderName(provider);
      const id = this._id(accountId, normalizedProvider, unitId);
      const stored = {};
      for (const field of CONNECTION_CREDENTIAL_FIELDS) {
        if (credentials[field] !== undefined) stored[field] = credentials[field];
      }
      const update = {
        $set: {
          accountId,
          provider: normalizedProvider,
          unitId,
          credentials: sealToken(id, stored),
          stamp: mintCredentialStamp(),
          updatedAt: now
        },
        $setOnInsert: { origin: CONNECTION_ORIGIN, createdAt: now }
      };
      if (referent) update.$addToSet = { referents: referent };
      await this.collection.updateOne(
        { _id: id },
        update,
        { upsert: true }
      );
      return true;
    } catch (err) {
      console.error('Error linking connection:', err);
      return false;
    }
  }

  /**
   * Point read by the connection id (`_id`). Named to the `readConnection*`
   * law so the identifier-level guard can enforce that every Connection read
   * lives in the reader modules. Never throws; `null` on a miss.
   *
   * `{ rethrow: true }` (operator scripts: a failed read must not look like a
   * miss) rethrows the caught database error instead of returning `null`.
   *
   * @param {string} connectionId
   * @param {{rethrow?: boolean}} [options]
   * @returns {Promise<Object|null>}
   */
  async readConnectionById(connectionId, { rethrow = false } = {}) {
    if (!connectionId) {
      console.warn('ConnectionStore.readConnectionById called without connectionId');
      return null;
    }
    try {
      return openRow(await this.collection.findOne({ _id: connectionId }));
    } catch (err) {
      console.error('Error fetching connection:', err);
      if (rethrow) throw err;
      return null;
    }
  }

  /**
   * LIN-3124 PR3 (D18 ambiguous acknowledgement): a point read that tells a
   * miss apart from a failed read, which `readConnectionById` (null for both)
   * cannot. Returns `{ connection }` (`connection` is `null` on a miss) when
   * the read succeeded, and `null` when it failed. Never throws.
   *
   * @param {string} connectionId
   * @returns {Promise<{connection: Object|null}|null>}
   */
  async readConnectionOutcome(connectionId) {
    if (!connectionId) return null;
    try {
      return { connection: openRow(await this.collection.findOne({ _id: connectionId })) };
    } catch (err) {
      console.error('Error fetching connection outcome:', err);
      return null;
    }
  }

  /**
   * Batched point read by id set — the hydration middleware's one read per
   * request (`$in` on `_id`). Never throws; `[]` on failure or an empty set.
   *
   * @param {string[]} connectionIds
   * @returns {Promise<Object[]>}
   */
  async readConnectionsByIds(connectionIds) {
    const ids = Array.isArray(connectionIds) ? connectionIds.filter(Boolean) : [];
    if (ids.length === 0) return [];
    try {
      return (await this.collection.find({ _id: { $in: ids } }).toArray()).map(openRow);
    } catch (err) {
      console.error('Error fetching connections by ids:', err);
      return [];
    }
  }

  /**
   * Connections carrying a referent for `urlKey` (and, when given, `provider`).
   * The `$elemMatch` requires both fields on the SAME referent element —
   * strictly narrower than a session scan. Rows whose `referents` field is
   * absent (LIN-3127-born) are never returned. Never throws; `[]` on failure.
   *
   * @param {string} urlKey
   * @param {string} [provider]
   * @returns {Promise<Object[]>}
   */
  async readConnectionsByReferent(urlKey, provider) {
    if (!urlKey) return [];
    try {
      const elem = provider
        ? { urlKey, provider: normalizeProviderName(provider) }
        : { urlKey };
      return (await this.collection.find({ referents: { $elemMatch: elem } }).toArray()).map(openRow);
    } catch (err) {
      console.error('Error fetching connections by referent:', err);
      return [];
    }
  }

  /**
   * Every connection-managed row (its `referents` field exists, empty or not).
   * An absent field means "never connection-managed" and is never returned, so
   * a LIN-3127-born row can never be reported as `connection_unreferenced`.
   *
   * `{ rethrow: true }` (operator scripts) rethrows the caught database error
   * instead of returning `[]`.
   *
   * @param {{rethrow?: boolean}} [options]
   * @returns {Promise<Object[]>}
   */
  async readReferencedConnections({ rethrow = false } = {}) {
    try {
      return (await this.collection.find({ referents: { $exists: true } }).toArray()).map(openRow);
    } catch (err) {
      console.error('Error fetching referenced connections:', err);
      if (rethrow) throw err;
      return [];
    }
  }

  /**
   * Holder projection (LIN-3381): `{_id, accountId, referents, createdAt}` of
   * connection-managed rows, never the stored credential payload. With a
   * `urlKey`, only rows with a referent for it (the indexed `$elemMatch`);
   * without one, every row whose `referents` field exists. Rows with no
   * `referents` field (LIN-3127-born) are never returned. Its only caller is
   * the injected reader in lib/connection-credential.js. Never throws by
   * default (`[]` on failure); with `{strict: true}` (LIN-3382, the bind-time
   * resolver) a read error is logged and RETHROWN, so "the store failed" can
   * never read as "no holders".
   *
   * @param {string} [urlKey]
   * @param {{strict?: boolean}} [options]
   * @returns {Promise<Object[]>}
   */
  async readConnectionReferents(urlKey, { strict = false } = {}) {
    try {
      const filter = urlKey
        ? { referents: { $elemMatch: { urlKey } } }
        : { referents: { $exists: true } };
      return await this.collection
        .find(filter, { projection: { _id: 1, accountId: 1, referents: 1, createdAt: 1 } })
        .toArray();
    } catch (err) {
      console.error('Error fetching connection referents:', err);
      if (strict) throw err;
      return [];
    }
  }

  /**
   * Connections owned by an account (anchored `_id` prefix `${accountId}::`),
   * used by the account-merge orphan scan (D4), the held picker and the
   * workspace restore (LIN-4701). Never throws; `[]` on failure, unless
   * `{ strict: true }` (the restore: an unreadable store must not read as
   * "this account holds no Connection"), which rethrows the store error.
   *
   * @param {string} accountId
   * @param {{strict?: boolean}} [options]
   * @returns {Promise<Object[]>}
   */
  async readConnectionsByAccountPrefix(accountId, { strict = false } = {}) {
    if (!accountId) return [];
    try {
      return (await this.collection.find({ _id: anchorPrefixRe(accountId) }).toArray()).map(openRow);
    } catch (err) {
      console.error('Error fetching connections by account prefix:', err);
      if (strict) throw err;
      return [];
    }
  }

  /**
   * Monotonic credential mirror (D9): writes the whitelisted credential fields
   * from `credentials` into the row, but never moves `tokenExpiresAt` backwards
   * — when the incoming expiry is a number and the stored one is newer, the
   * write is refused. This is a connection-backed credential's authoritative
   * writer and (unlike `put`) has no managed-row skip, so it self-heals the
   * `put`/`link` window on the next refresh. Never throws.
   *
   * @param {string} connectionId
   * @param {Object} [credentials]
   * @returns {Promise<boolean>} true when the row was updated
   */
  async updateCredentials(connectionId, credentials = {}) {
    if (!connectionId) {
      console.warn('ConnectionStore.updateCredentials called without connectionId');
      return false;
    }
    try {
      const now = new Date();
      const set = { updatedAt: now, stamp: mintCredentialStamp() };
      for (const field of CONNECTION_CREDENTIAL_FIELDS) {
        if (credentials[field] !== undefined) set[`credentials.${field}`] = credentials[field];
      }
      if (CONNECTION_TOKEN_PATH in set) set[CONNECTION_TOKEN_PATH] = sealIfPresent(set[CONNECTION_TOKEN_PATH], tokenWhere(connectionId));
      const filter = { _id: connectionId };
      const incomingExpiry = credentials.tokenExpiresAt;
      if (typeof incomingExpiry === 'number') {
        filter.$or = [
          { 'credentials.tokenExpiresAt': { $exists: false } },
          { 'credentials.tokenExpiresAt': { $lte: incomingExpiry } }
        ];
      }
      const result = await this.collection.updateOne(filter, { $set: set });
      return (result?.matchedCount ?? result?.modifiedCount ?? 0) === 1;
    } catch (err) {
      console.error('Error updating connection credentials:', err);
      return false;
    }
  }

  /**
   * LIN-3278: compare-and-set repair of a Connection row's credential mirror
   * against the authoritative owner record. The repair is written ONLY while
   * the row is still the one the caller read BEFORE reading the authoritative
   * record — LIN-4659: the same revision stamp, never the stored token (see
   * {@link connectionExpectation}) — so a concurrent refresh or repair that
   * already advanced the mirror is never regressed (its filter simply matches
   * nothing and this is a no-op, `false`). The repair mints a fresh stamp.
   *
   * Deliberately NOT `updateCredentials`: that method is monotonic on
   * `tokenExpiresAt` and refuses a write whose expiry is older than the stored
   * one. A stale mirror can legitimately carry a LATER expiry than the
   * authoritative record (a refresh that rotated the record but failed to mirror
   * it), so the monotonic guard would refuse exactly the repair LIN-3278 exists
   * to make. The CAS on the observed row is the safety property here, not
   * monotonicity.
   *
   * Never throws; `false` on a missing key or observed row, a CAS miss, or
   * failure.
   *
   * @param {string} connectionId
   * @param {Object} observed - the Connection row as read before the record read
   * @param {Object} [credentials] - the authoritative `{token, tokenExpiresAt}` to write
   * @returns {Promise<boolean>} true when the row was updated
   */
  async mirrorCredentialIfUnchanged(connectionId, observed, credentials = {}) {
    if (!connectionId || !observed) {
      console.warn('ConnectionStore.mirrorCredentialIfUnchanged called without connectionId/observed row');
      return false;
    }
    try {
      const set = { updatedAt: new Date(), stamp: mintCredentialStamp() };
      for (const field of CONNECTION_CREDENTIAL_FIELDS) {
        if (credentials[field] !== undefined) set[`credentials.${field}`] = credentials[field];
      }
      if (CONNECTION_TOKEN_PATH in set) set[CONNECTION_TOKEN_PATH] = sealIfPresent(set[CONNECTION_TOKEN_PATH], tokenWhere(connectionId));
      const filter = { _id: connectionId, ...connectionExpectation(observed) };
      const result = await this.collection.updateOne(filter, { $set: set });
      return (result?.matchedCount ?? result?.modifiedCount ?? 0) === 1;
    } catch (err) {
      console.error('Error repairing connection credential mirror:', err);
      return false;
    }
  }

  /**
   * LIN-3125 Phase 1 (C1) — referent-only write: add one referent to an EXISTING
   * connection-managed row with `$addToSet` (idempotent). Deliberately NOT
   * `link()`: `link` overwrites `credentials` in the same upsert and would race
   * the refresher, so a held add must add its referent without touching the
   * held credential. There is no upsert — a missing row is a `false`, never a
   * new row. Never throws; `false` on a missing key, a missing row, or failure.
   *
   * D10 hardening (L1): the filter also requires `referents` to EXIST, so a
   * put-born/legacy dual-write row is refused (matched 0, `false`, field still
   * absent) rather than being turned into a managed-but-originless row that
   * `put` would stop refreshing and `deleteIfUnreferenced` could never delete.
   * The docstring contract — an EXISTING connection-managed row — is now the
   * filter. Every production `link` writes a referent, so no legitimate target
   * is a row without the field.
   *
   * @param {string} connectionId - the row's `_id`
   * @param {Object} referent - `{urlKey, provider, scope}`
   * @returns {Promise<boolean>} true when an existing row was updated
   */
  async addReferent(connectionId, referent) {
    if (!connectionId || !referent) {
      console.warn('ConnectionStore.addReferent called without connectionId/referent');
      return false;
    }
    try {
      const result = await this.collection.updateOne(
        { _id: connectionId, referents: { $exists: true } },
        { $addToSet: { referents: referent }, $set: { updatedAt: new Date() } }
      );
      return (result?.matchedCount ?? 0) === 1;
    } catch (err) {
      console.error('Error adding connection referent:', err);
      return false;
    }
  }

  /**
   * Removes one referent from a row. Never a failure-path fallback (D18), and
   * never throws.
   *
   * @param {string} connectionId
   * @param {Object} referent
   * @returns {Promise<boolean>}
   */
  async removeReferent(connectionId, referent) {
    if (!connectionId || !referent) {
      console.warn('ConnectionStore.removeReferent called without connectionId/referent');
      return false;
    }
    try {
      await this.collection.updateOne(
        { _id: connectionId },
        { $pull: { referents: referent }, $set: { updatedAt: new Date() } }
      );
      return true;
    } catch (err) {
      console.error('Error removing connection referent:', err);
      return false;
    }
  }

  /**
   * Deletes a row only when it is connection-managed and has no referents left
   * (D10 three-state rule). A row with `referents` absent is never deleted.
   * Returns `true` only when a document was actually removed.
   *
   * @param {string} connectionId
   * @returns {Promise<boolean>}
   */
  async deleteIfUnreferenced(connectionId) {
    if (!connectionId) {
      console.warn('ConnectionStore.deleteIfUnreferenced called without connectionId');
      return false;
    }
    try {
      const result = await this.collection.deleteOne({
        _id: connectionId,
        origin: CONNECTION_ORIGIN,
        referents: { $size: 0 }
      });
      return (result?.deletedCount ?? 0) === 1;
    } catch (err) {
      console.error('Error deleting unreferenced connection:', err);
      return false;
    }
  }

  /**
   * Unconditional deletion at a definitive-revocation site (D4). Returns the
   * removed row's referents (possibly `[]`) so the caller can fan out cache
   * eviction; `null` on error. Never throws.
   *
   * @param {string} connectionId
   * @returns {Promise<Array|null>}
   */
  async deleteConnection(connectionId) {
    if (!connectionId) {
      console.warn('ConnectionStore.deleteConnection called without connectionId');
      return null;
    }
    try {
      const existing = await this.collection.findOne({ _id: connectionId });
      await this.collection.deleteOne({ _id: connectionId });
      return Array.isArray(existing?.referents) ? existing.referents : [];
    } catch (err) {
      console.error('Error deleting connection:', err);
      return null;
    }
  }

  /**
   * Account-merge orphan cleanup (D4/D10): deletes only `origin:'connection'`
   * rows under the merged account's `_id` prefix that have no referents left.
   * A LIN-3127-born row (no `origin`) is never deleted. Returns the delete
   * count; `0` on error (never throws).
   *
   * @param {string} accountId
   * @returns {Promise<number>}
   */
  async deleteEmptyByAccountPrefix(accountId) {
    if (!accountId) {
      console.warn('ConnectionStore.deleteEmptyByAccountPrefix called without accountId');
      return 0;
    }
    try {
      const result = await this.collection.deleteMany({
        _id: anchorPrefixRe(accountId),
        origin: CONNECTION_ORIGIN,
        referents: { $size: 0 }
      });
      return result?.deletedCount ?? 0;
    } catch (err) {
      console.error('Error deleting empty connections by account prefix:', err);
      return 0;
    }
  }
}

// LIN-3124 PR3: `unitIdForBinding` moved to the store-free
// `lib/connection-binding.js` so the converter can derive a connection id
// without importing this module; re-exported here for existing importers.
export { unitIdForBinding };

/**
 * Dual-writes a Connection record for a LEGACY (session-resident) binding on
 * `workspace`: the fallback a seam takes when its binding did not become
 * connection-backed.
 *
 * Called AFTER `linkProvider`, reading the binding back (not the call-site
 * literal) so the record carries the MERGED credentials. Best-effort at the
 * HELPER level (N4), not only inside `put`: a throw during the binding lookup
 * or unit-id derivation is caught here so it cannot fail the caller's
 * auth/merge path. No-ops when the store is absent (optional dependency), the
 * binding is not found, or the provider declares no unit id.
 *
 * Never for a Jira Basic binding (`isJiraBasicCredential`, the one shared
 * discriminator, lib/connection-binding.js). decision-15b9423e (LIN-4663)
 * reversed ruling `lin3127-jira-basic-retention`: a Basic token is durable
 * only through the connection-backed `link()`, never beside a session copy, so
 * a legacy Basic binding reaching this fallback writes nothing at all (the old
 * `omitToken` option and its token-less Basic row are gone). The Basic seam
 * itself never calls this; the check covers any other path (merge confirm, a
 * future seam). A Basic link onto a site an OAuth binding holds is refused by
 * the Basic seam before `linkProvider`, so no merged OAuth/Basic hybrid
 * reaches here either.
 *
 * @param {ConnectionStore} connectionStore
 * @param {string} accountId
 * @param {Object} workspace - the container the binding was linked onto
 * @param {string} provider
 * @param {string} scope - the binding scope the caller just linked
 * @returns {Promise<void>}
 */
export async function writeConnection(connectionStore, accountId, workspace, provider, scope) {
  if (!connectionStore) return;
  try {
    const binding = workspace.bindings.find(b => b.provider === provider && b.scope === scope);
    if (!binding) return;
    const unitId = unitIdForBinding(binding);
    if (!unitId) return;
    if (isJiraBasicCredential(provider, binding.credentials)) return;
    const credentials = {};
    for (const field of CONNECTION_CREDENTIAL_FIELDS) {
      if (binding.credentials[field] !== undefined) credentials[field] = binding.credentials[field];
    }
    await connectionStore.put(accountId, provider, unitId, credentials);
  } catch (err) {
    console.error('Connection write failed:', err);
  }
}
