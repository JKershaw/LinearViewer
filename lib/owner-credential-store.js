// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Durable owner-scoped provider credential storage (LIN-1523, Session 1 of the
 * LIN-1501 plan). Stores the rotating Linear OAuth credential per (account,
 * workspace) pair so it survives outside the session — see `lib/workspace.js`
 * `linkProvider` (OAuth acquisition) / `applyAccessTokenToWorkspace` (refresh),
 * the session-only writers this store's durable half is dual-written alongside
 * (the OAuth acquisition sites write here via
 * `persistOwnerCredential`; the Linear refresh path via this store's own
 * compare-and-set write — see `lib/workspace-token-refresh.js`). Landed with
 * this store in Session 1. The durable read path (LIN-1524) is the refresh
 * point-read in `lib/workspace-token-refresh.js`, plus `getByConnection` in
 * `lib/connection-credential.js` for the connection-keyed record.
 *
 * Schema:
 * {
 *   _id:            `${accountId}::${urlKey}::${provider}`,  // composite point-read key
 *   accountId, urlKey, provider, scope,
 *   token,                                       // access token (short-lived cache), an envelope
 *   refreshToken,                                // THE durable rotating credential, an envelope
 *   tokenExpiresAt,
 *   stamp,                                       // opaque revision stamp (LIN-4659), see below
 *   pendingSpend,                                // {stamp, attemptedAt} or null (LIN-2235)
 *   createdAt, updatedAt
 * }
 *
 * ## The revision stamp (LIN-4659, LIN-1522 plan D4)
 *
 * Every compare-and-set on a stored credential matches an opaque revision
 * stamp, never a secret value: randomised encryption (LIN-1522) gives one
 * secret a different stored form on every write, so a filter that compares the
 * stored `refreshToken` by value would miss forever. `stamp` is a fresh random
 * value (not a counter, so two writers can never mint the same one) written by
 * every credential-replacing write: `put` (and so `patch`), `putByConnection`
 * and the winning `putIfUnchanged`/`putIfUnchangedByConnection`. A CAS matches
 * the stamp of the record its caller read ({@link ownerCredentialExpectation}).
 * `markSpendIntent` and `clearSpendIntent` never change the stamp, so a
 * refresher never loses its own CAS to its own marker.
 *
 * A row with no stamp was written before LIN-4659 and so holds plaintext,
 * which no longer opens: it reads as absent, so no expectation is ever built
 * from one (LIN-4661 deleted the unstamped value-compare branch with it).
 * Comparing decrypted values in memory (`fresh.refreshToken !== attempted`) is
 * fine and stays.
 *
 * ## Encrypted at rest (LIN-1522, LIN-4661)
 *
 * `token` and `refreshToken` are stored only as credential envelopes
 * (lib/credential-envelope.js) bound to this collection, the record's `_id`
 * and the field. Every write seals; every read opens. A record whose stored
 * secret does not open (plaintext from before LIN-4661, another key's
 * envelope, or a ciphertext copied from another row or field) reads as absent,
 * the whole record and not half of it, so a caller never sees an envelope and
 * never sends one to a provider. The boot canary
 * (lib/credential-key-canary.js) keeps a wrong key from making every record
 * absent at once. `scripts/purge-plaintext-credentials.mjs` removes the
 * plaintext rows.
 *
 * ## The provider partition (LIN-1887, F1)
 *
 * The `_id` gained its `::${provider}` component in LIN-1887. Before it, the
 * key was `${accountId}::${urlKey}` and `provider` was a STAMP on the single
 * record rather than a partition — one durable credential per (account,
 * workspace), which was true only while exactly one provider per workspace was
 * refreshable. Jira OAuth (LIN-1887) is the second, and it lands exclusively on
 * workspaces that already have another binding (Jira is add-source only), so
 * without the partition a Jira link `put`s straight over Linear's rotating
 * refresh token, leaves the record mislabelled `provider: 'linear'`, and the
 * next Linear refresh spends an Atlassian token at `api.linear.app` →
 * `invalid_grant` → durable delete → `removeWorkspace` → `session.destroy()`.
 * Linking Jira deleted the user's Linear workspace and session.
 *
 * The partition is derived from the record's OWN `provider` field on every
 * write (`put`/`putIfUnchanged` read it out of the credential they are
 * given), so a record's partition and its label are structurally incapable of
 * disagreeing. Reads take the provider explicitly, because a read has no
 * credential to derive it from.
 *
 * Legacy 2-part records (before LIN-1887) were read through and migrated on
 * read until LIN-4661. They predate encryption, so they are plaintext and read
 * as absent like every other plaintext row; the read-through and its migration
 * are retired, `deleteAll` still reaps them by `accountId`/`urlKey`, and the
 * purge script removes them.
 *
 * Two consumers of the OLD invariant were rewritten with this change rather
 * than silently invalidated: `server.js`'s `deleteDurable: false` rationale on a
 * GitHub re-mint failure, and the `provider === 'linear'` gate on the
 * unlink-one-binding delete.
 *
 * ## Indexing / retention
 *
 * No index: a pure composite-`_id` point read, covered by the auto `_id`
 * index (joins the "Deliberately NOT indexed" list in `lib/db-indexes.js`).
 * No `expiresAt`, no TTL index, no `cleanup()` entry: this is authorised
 * authority that lasts until explicitly revoked (see the three deletion call
 * sites LIN-1523 wires elsewhere), not a cache with a natural expiry. A second
 * local expiry clock would silently kill delegations on a schedule nobody
 * chose. LIN-1522 (plan D7) decided against idle-based retention: encryption
 * plus the delete paths is the mitigation. `updatedAt` is still carried.
 */

import { randomUUID } from 'node:crypto';
import { normalizeProviderName } from './workspace.js';
import { openCredential, sealIfPresent } from './credential-envelope.js';

/** The collection name the envelopes are bound to. */
export const OWNER_CREDENTIALS_COLLECTION = 'owner-credentials';

/** The secret fields of an owner-credential record, each stored only as an envelope. */
export const OWNER_CREDENTIAL_SECRET_FIELDS = ['token', 'refreshToken'];

function secretWhere(id, field) {
  return { collection: OWNER_CREDENTIALS_COLLECTION, id, field };
}

/**
 * Seals the secret fields of a `$set` for the record at `id` (LIN-4661). Absent
 * and null secrets stay as they are.
 */
function sealSecrets(id, set) {
  for (const field of OWNER_CREDENTIAL_SECRET_FIELDS) {
    if (field in set) set[field] = sealIfPresent(set[field], secretWhere(id, field));
  }
  return set;
}

/**
 * The record as callers see it (LIN-4661): every stored secret opened, or the
 * whole record absent (`null`) when any one does not open. Never half-open.
 */
function openRecord(doc) {
  if (!doc) return null;
  const out = { ...doc };
  for (const field of OWNER_CREDENTIAL_SECRET_FIELDS) {
    const stored = doc[field];
    if (stored === undefined || stored === null) continue;
    const opened = openCredential(stored, secretWhere(String(doc._id), field));
    if (opened === null) return null;
    out[field] = opened;
  }
  return out;
}

/**
 * A fresh opaque revision stamp (LIN-4659). Random rather than a counter, so it
 * says nothing about the secret and two writers can never mint the same one.
 * Shared with `lib/connection-store.js`, whose rows carry the same stamp.
 *
 * @returns {string}
 */
export function mintCredentialStamp() {
  return randomUUID();
}

/**
 * The compare-and-set expectation for an owner-credential record the caller
 * read (LIN-4659): the filter fields a conditional write or delete adds to its
 * `_id` so it lands only while the record is still the one that was read.
 *
 * - read WITH a stamp: `{stamp}`;
 * - nothing to compare (no record, or one with no stamp): `null`, which every
 *   CAS refuses as a safe miss, never an unconditional write. A stored row with
 *   no stamp predates LIN-4659, so it is plaintext and reads as absent
 *   (LIN-4661 deleted the value-compare branch for it).
 *
 * The result is opaque to callers: they carry it, they never build one.
 *
 * @param {Object|null|undefined} observed - the record as read
 * @returns {Object|null}
 */
export function ownerCredentialExpectation(observed) {
  if (observed?.stamp) return { stamp: observed.stamp };
  return null;
}

/**
 * Is the record's `pendingSpend` marker about the credential the record holds
 * NOW (LIN-2235, LIN-4659)? A marker is honoured only against its own stamp:
 * the record must carry one and the marker's must equal it. A marker written
 * before LIN-4659 (`{refreshToken, attemptedAt}`, no stamp) is about nothing;
 * LIN-4661 deleted the in-memory compare that honoured it on an unstamped row,
 * since such a row is plaintext and reads as absent.
 *
 * @param {Object|null|undefined} record
 * @returns {boolean}
 */
export function pendingSpendIsAbout(record) {
  const pending = record?.pendingSpend;
  if (!pending || !record.stamp) return false;
  return pending.stamp === record.stamp;
}

/**
 * Durable owner-credential store. Mirrors `lib/user-preferences.js`
 * conventions: class + `constructor({collection})`, `null` on a missing point
 * read, no throws.
 */
export class OwnerCredentialStore {
  /**
   * @param {Object} options - Configuration options
   * @param {Object} options.collection - MongoDB/MangoDB collection ('owner-credentials')
   */
  constructor(options = {}) {
    this.collection = options.collection;
  }

  /** Deterministic composite point-read key, partitioned by provider (LIN-1887). */
  _id(accountId, urlKey, provider) {
    return `${accountId}::${urlKey}::${normalizeProviderName(provider)}`;
  }

  /**
   * Reads the durable credential for an (account, workspace, provider) triple,
   * its secrets opened (LIN-4661). A record whose stored secret does not open
   * reads as absent (`null`), never half-open.
   *
   * LIN-4661 retired the LIN-1887 read-through to the pre-partition 2-part
   * record and its migrate-on-read: every such record predates encryption, so
   * it is plaintext and would read as absent anyway, and copying its fields to
   * the partitioned id would bind nothing. `deleteAll` still reaps one by its
   * `accountId`/`urlKey` fields, and the purge script removes it.
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @param {string} [provider] - the credential's provider; legacy-normalized to `'linear'`
   * @param {{rethrow?: boolean}} [options] - throw a failed read instead of answering `null` (LIN-4672)
   * @returns {Promise<Object|null>} the stored record, or null if not found or its secret does not open
   */
  async get(accountId, urlKey, provider, { rethrow = false } = {}) {
    if (!accountId || !urlKey) {
      console.warn('OwnerCredentialStore.get called without accountId/urlKey');
      return null;
    }
    try {
      const doc = await this.collection.findOne({ _id: this._id(accountId, urlKey, normalizeProviderName(provider)) });
      return openRecord(doc);
    } catch (err) {
      console.error('Error fetching owner credential:', err);
      // LIN-4672: a caller that must tell a failed read from an absent record (the credential-readability check)
      // asks for the throw; every other caller keeps `null`.
      if (rethrow) throw err;
      return null;
    }
  }

  /**
   * Writes the full durable credential for an (account, workspace) pair.
   * Upsert on the deterministic composite `_id` — verbatim the shape of
   * `saveUserPreferences` (`lib/user-preferences.js:111-123`). A returning
   * owner **repairs in place**; a second record for the same pair is
   * unrepresentable, not merely avoided by discipline.
   *
   * Callers that only have a subset of fields should use `patch` instead,
   * which read-merges before calling this.
   *
   * LIN-1887: the record's own `provider` selects the partition, so the write
   * cannot land in one partition while claiming to be another.
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @param {Object} credential
   * @param {string} [credential.provider] - defaults to 'linear'; ALSO selects the `_id` partition
   * @param {string} [credential.scope]
   * @param {string} [credential.token] - access token
   * @param {string} [credential.refreshToken] - the durable rotating credential
   * @param {number|string} [credential.tokenExpiresAt]
   * @returns {Promise<boolean>} true if the write succeeded
   */
  async put(accountId, urlKey, credential = {}) {
    if (!accountId || !urlKey) {
      console.warn('OwnerCredentialStore.put called without accountId/urlKey');
      return false;
    }

    try {
      const now = new Date();
      const { scope, token, refreshToken, tokenExpiresAt } = credential;
      const provider = normalizeProviderName(credential.provider);
      const id = this._id(accountId, urlKey, provider);
      await this.collection.updateOne(
        { _id: id },
        {
          $set: sealSecrets(id, {
            accountId,
            urlKey,
            provider,
            scope,
            token,
            refreshToken,
            tokenExpiresAt,
            // LIN-4659: a credential-replacing write mints a fresh stamp, so a
            // refresher that read the record before this write loses its CAS.
            stamp: mintCredentialStamp(),
            updatedAt: now
          }),
          $setOnInsert: {
            createdAt: now
          }
        },
        { upsert: true }
      );
      return true;
    } catch (err) {
      console.error('Error saving owner credential:', err);
      return false;
    }
  }

  /**
   * Optimistic compare-and-set write (LIN-1546, S3; keyed on the revision
   * stamp since LIN-4659). Writes `next` ONLY if the stored record is still the
   * one the caller read — its stamp (see {@link ownerCredentialExpectation}). If the record
   * changed (a concurrent rotation winner already rotated it, an OAuth
   * re-login replaced it, or it is gone), the write is skipped so the winner's
   * healthy credential is never clobbered, and `false` is returned so the
   * caller can re-read and converge on whatever is durably stored now.
   *
   * Reuses the in-repo optimistic-CAS idiom already shipping at
   * `lib/dispatch-store.js`'s terminal-wake election (LIN-1343/1357): a single
   * conditional `updateOne(filter-including-the-CAS-field, $set)` gated on
   * `matchedCount === 1`, MongoDB+MangoDB-proven. No upsert: a missing or
   * changed record must never create or overwrite one, it must miss.
   *
   * The winning write mints a fresh stamp and clears any `pendingSpend`
   * marker. Never throws (a caught error returns `false`); a miss is a
   * distinguishable `false`, safe for the caller to re-read.
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @param {Object} observed - the record the caller read (its stamp is the CAS witness)
   * @param {Object} next - the full credential to write on a CAS win (same shape as {@link put}'s `credential`)
   * @returns {Promise<boolean>} true iff the CAS matched and the write landed; false on a lost race, a missing record, a missing accountId/urlKey/witness, or an error
   */
  async putIfUnchanged(accountId, urlKey, observed, next = {}) {
    if (!accountId || !urlKey) {
      console.warn('OwnerCredentialStore.putIfUnchanged called without accountId/urlKey');
      return false;
    }
    // A CAS with no witness can't tell "the record I read" from "any record" —
    // refuse it as a safe miss rather than risk an unconditional write
    // masquerading as a compare-and-set.
    const expectation = ownerCredentialExpectation(observed);
    if (!expectation) {
      console.warn('OwnerCredentialStore.putIfUnchanged called without a stamp to compare');
      return false;
    }

    try {
      const now = new Date();
      const { scope, token, refreshToken, tokenExpiresAt } = next;
      const provider = normalizeProviderName(next.provider);
      const id = this._id(accountId, urlKey, provider);
      const { matchedCount } = await this.collection.updateOne(
        { _id: id, ...expectation },
        {
          $set: sealSecrets(id, {
            accountId,
            urlKey,
            provider,
            scope,
            token,
            refreshToken,
            tokenExpiresAt,
            stamp: mintCredentialStamp(),
            updatedAt: now,
            // LIN-2235 (L4.1): a landed rotation always resolves whatever
            // spend-intent marker `markSpendIntent` left for the credential
            // this write just replaced — see the module doc on `pendingSpend`.
            pendingSpend: null
          })
        }
      );
      return matchedCount === 1;
    } catch (err) {
      console.error('Error in owner credential compare-and-set:', err);
      return false;
    }
  }

  /**
   * Records that the refresh token of the record the caller read is about to
   * be spent against the provider's OAuth exchange, BEFORE the exchange happens (LIN-2235, L4.1 —
   * the "spend-intent journal" of the LIN-2231 design, amendment A3). Written
   * as a `pendingSpend` field on the SAME record the exchange is about to
   * rotate, not a separate collection: it needs to be read alongside the
   * record on every refresh attempt (no extra round trip for the common
   * case), and it is meaningless without that record.
   *
   * LIN-4659: the marker is `{stamp, attemptedAt}` — the stamp of the record
   * read, never a copy of the token — and {@link pendingSpendIsAbout} honours
   * it only against that stamp. It is written only while the record still
   * carries that stamp (a marker for a record that has since changed would be
   * inert anyway, and must not overwrite a newer refresher's marker), and it
   * never changes the stamp, so the caller's own CAS still matches.
   *
   * Why this matters: `putIfUnchanged`'s durable compare-and-set already
   * makes concurrent refreshes race-safe — but a refresh whose PROCESS dies
   * between a successful Linear exchange and the matching CAS write leaves no
   * code path to record what happened. The stored `refreshToken` is now
   * spent-but-unrotated: unusable for a normal refresh, yet indistinguishable
   * from an untouched record without this marker. `pendingSpend` is what
   * makes that gap detectable on the next resolve (see
   * `lib/workspace-token-refresh.js`'s `doOwnerRefresh`), instead of the spent
   * token being retried blindly forever once Linear's reuse grace lapses.
   *
   * Resolved (cleared) two ways, both representing a completed, IN-PROCESS
   * outcome — never a crash: `putIfUnchanged`'s `$set` above always clears
   * it as part of a successful rotation; `clearSpendIntent` clears it after a
   * refresh attempt fails cleanly (the exchange itself rejected the token, or
   * any other outcome this same process fully observed). A marker that is
   * still set on a LATER read is therefore never an ordinary failure — it is
   * specifically "nobody in this process ever got the chance to resolve it".
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @param {string} provider - the credential's provider; selects the partition
   * @param {Object} observed - the record the caller read, whose refresh token it is about to spend
   * @returns {Promise<boolean>} true if the write completed (whether it matched is not reported — a miss is harmless, the caller's CAS misses too)
   */
  async markSpendIntent(accountId, urlKey, provider, observed) {
    const expectation = ownerCredentialExpectation(observed);
    if (!accountId || !urlKey || !expectation) {
      console.warn('OwnerCredentialStore.markSpendIntent called without accountId/urlKey/observed record');
      return false;
    }
    try {
      await this.collection.updateOne(
        { _id: this._id(accountId, urlKey, provider), ...expectation },
        { $set: { pendingSpend: { stamp: expectation.stamp, attemptedAt: new Date() } } }
      );
      return true;
    } catch (err) {
      console.error('Error marking owner credential spend intent:', err);
      return false;
    }
  }

  /**
   * Resolves (clears) a `pendingSpend` marker after a refresh attempt fails
   * cleanly IN THIS PROCESS — see `markSpendIntent`'s docstring for why this
   * is distinct from the successful-rotation clear already folded into
   * `putIfUnchanged`.
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @param {string} provider - the credential's provider; selects the partition
   * @returns {Promise<boolean>} true if the write completed
   */
  async clearSpendIntent(accountId, urlKey, provider) {
    if (!accountId || !urlKey) {
      console.warn('OwnerCredentialStore.clearSpendIntent called without accountId/urlKey');
      return false;
    }
    try {
      await this.collection.updateOne(
        { _id: this._id(accountId, urlKey, provider) },
        { $set: { pendingSpend: null } }
      );
      return true;
    } catch (err) {
      console.error('Error clearing owner credential spend intent:', err);
      return false;
    }
  }

  /**
   * Updates a subset of credential fields, preserving sibling fields —
   * read-merge, mirroring `setOpenRouterApiKey` (`lib/user-preferences.js:160-161`).
   *
   * LIN-1887: `provider` is explicit here because it selects the partition to
   * read from; the merged write then re-derives the same partition from the
   * record's own `provider` field.
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @param {string} [provider] - the credential's provider; legacy-normalized to `'linear'`
   * @param {Object} fields - partial credential fields to merge in
   * @returns {Promise<boolean>} true if the write succeeded
   */
  async patch(accountId, urlKey, provider, fields = {}) {
    if (!accountId || !urlKey) {
      console.warn('OwnerCredentialStore.patch called without accountId/urlKey');
      return false;
    }
    const partition = normalizeProviderName(provider);
    const existing = await this.get(accountId, urlKey, partition);
    return this.put(accountId, urlKey, { ...existing, ...fields, provider: partition });
  }

  /**
   * Deletes ONE provider's durable credential for an (account, workspace) pair.
   * No-op (never throws) when no record exists — mirrors the `null`-on-missing /
   * no-throw convention for the delete path.
   *
   * LIN-1887: this is the PER-PARTITION delete. A caller that is tearing down
   * the whole workspace — rather than revoking one binding or reacting to one
   * provider's refresh failure — wants {@link OwnerCredentialStore#deleteAll};
   * a partition-scoped delete there silently orphans every other provider's
   * credential for a workspace that no longer exists.
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @param {string} [provider] - the credential's provider; legacy-normalized to `'linear'`
   * @returns {Promise<boolean>} true if the call completed (whether or not a record existed)
   */
  async delete(accountId, urlKey, provider) {
    if (!accountId || !urlKey) {
      console.warn('OwnerCredentialStore.delete called without accountId/urlKey');
      return false;
    }

    try {
      await this.collection.deleteOne({ _id: this._id(accountId, urlKey, provider) });
      return true;
    } catch (err) {
      console.error('Error deleting owner credential:', err);
      return false;
    }
  }

  /**
   * Deletes EVERY provider partition for an (account, workspace) pair — the
   * whole-workspace teardown verb (LIN-1887 N2).
   *
   * Filters on the `accountId`/`urlKey` FIELDS rather than an `_id` prefix or a
   * hard-coded provider census: both are carried on every record by `put`, and
   * the alternatives are worse — an `_id` regex is a scan with a fragile
   * pattern, and enumerating known providers silently misses whichever one is
   * added next, which is precisely the failure mode this verb exists to
   * prevent. The filter also matches a legacy 2-part record (pre-LIN-1887),
   * so a workspace removed while one is still stored leaves nothing behind.
   *
   * This is the store's ONLY non-`_id` query. It is a delete on a tiny
   * collection (one record per account × workspace × provider) on the rare
   * teardown path, so `lib/db-indexes.js`'s "deliberately NOT indexed" entry —
   * which is about the READ path being a pure `_id` point read — still holds.
   *
   * @param {string} accountId
   * @param {string} urlKey - the workspace urlKey
   * @returns {Promise<boolean>} true if the call completed (whether or not any record existed)
   */
  async deleteAll(accountId, urlKey) {
    if (!accountId || !urlKey) {
      console.warn('OwnerCredentialStore.deleteAll called without accountId/urlKey');
      return false;
    }

    try {
      await this.collection.deleteMany({ accountId, urlKey });
      return true;
    } catch (err) {
      console.error('Error deleting owner credentials:', err);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Connection-keyed records (LIN-3124 PR2)
  //
  // A connection-backed credential's `_id` IS the connection id
  // (`${accountId}::${provider}::${unitId}`, minted by ConnectionStore), so
  // rotation and repair happen once per connection rather than once per
  // workspace. The 3-part (account, workspace, provider) methods above stay, so
  // a 3-part record and a connection record coexist: their keys cannot
  // collide, because the 3-part key orders urlKey before provider and a
  // `unitId` equal to a provider name is unproducible by installation ids,
  // URLs or UUIDs (D8).
  // -------------------------------------------------------------------------

  /**
   * Point read by connection id. D8: asserts the stored `connectionId` matches
   * — a mismatched document would mean a legacy-id collision — and returns
   * `null` rather than a wrong record. Secrets are opened as in `get`; a record
   * whose secret does not open is `null`. Never throws, unless `rethrow` (LIN-4672).
   *
   * @param {string} connectionId
   * @param {{rethrow?: boolean}} [options] - throw a failed read instead of answering `null`
   * @returns {Promise<Object|null>}
   */
  async getByConnection(connectionId, { rethrow = false } = {}) {
    if (!connectionId) {
      console.warn('OwnerCredentialStore.getByConnection called without connectionId');
      return null;
    }
    try {
      const doc = await this.collection.findOne({ _id: connectionId });
      if (!doc) return null;
      if (doc.connectionId !== connectionId) {
        console.error('OwnerCredentialStore.getByConnection: connectionId mismatch');
        return null;
      }
      // LIN-4661: secrets opened, or the whole record absent.
      return openRecord(doc);
    } catch (err) {
      console.error('Error fetching owner credential by connection:', err);
      // LIN-4672: see `get`.
      if (rethrow) throw err;
      return null;
    }
  }

  /**
   * Upsert a connection-keyed credential record. `_id = connectionId`; an
   * explicit field set (never the object wholesale), mirroring `put`. Never
   * throws.
   *
   * @param {string} connectionId
   * @param {Object} [record]
   * @returns {Promise<boolean>}
   */
  async putByConnection(connectionId, record = {}) {
    if (!connectionId) {
      console.warn('OwnerCredentialStore.putByConnection called without connectionId');
      return false;
    }
    try {
      const now = new Date();
      const set = this._byConnectionFields(connectionId, record, now);
      set.stamp = mintCredentialStamp();
      await this.collection.updateOne(
        { _id: connectionId },
        { $set: set, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
      return true;
    } catch (err) {
      console.error('Error saving owner credential by connection:', err);
      return false;
    }
  }

  /**
   * Compare-and-set for a connection-keyed record, keyed on the revision stamp
   * of the record the caller read (same discipline as
   * {@link OwnerCredentialStore#putIfUnchanged}, LIN-4659). A missing or changed
   * record is a safe `false`; a landed rotation mints a fresh stamp and clears
   * any `pendingSpend` marker. Never throws.
   *
   * @param {string} connectionId
   * @param {Object} observed - the record the caller read
   * @param {Object} [next]
   * @returns {Promise<boolean>}
   */
  async putIfUnchangedByConnection(connectionId, observed, next = {}) {
    if (!connectionId) {
      console.warn('OwnerCredentialStore.putIfUnchangedByConnection called without connectionId');
      return false;
    }
    const expectation = ownerCredentialExpectation(observed);
    if (!expectation) {
      console.warn('OwnerCredentialStore.putIfUnchangedByConnection called without a stamp to compare');
      return false;
    }
    try {
      const now = new Date();
      const set = this._byConnectionFields(connectionId, next, now);
      set.stamp = mintCredentialStamp();
      set.pendingSpend = null;
      const { matchedCount } = await this.collection.updateOne(
        { _id: connectionId, ...expectation },
        { $set: set }
      );
      return matchedCount === 1;
    } catch (err) {
      console.error('Error in connection owner credential compare-and-set:', err);
      return false;
    }
  }

  /**
   * Records spend intent on a connection-keyed record (the LIN-2235 twin of
   * {@link OwnerCredentialStore#markSpendIntent}): `{stamp, attemptedAt}`,
   * written only while the record still carries the stamp read, never
   * changing it. Never throws.
   *
   * @param {string} connectionId
   * @param {Object} observed - the record the caller read
   * @returns {Promise<boolean>}
   */
  async markSpendIntentByConnection(connectionId, observed) {
    const expectation = ownerCredentialExpectation(observed);
    if (!connectionId || !expectation) {
      console.warn('OwnerCredentialStore.markSpendIntentByConnection called without connectionId/observed record');
      return false;
    }
    try {
      await this.collection.updateOne(
        { _id: connectionId, ...expectation },
        { $set: { pendingSpend: { stamp: expectation.stamp, attemptedAt: new Date() } } }
      );
      return true;
    } catch (err) {
      console.error('Error marking connection credential spend intent:', err);
      return false;
    }
  }

  /**
   * Clears spend intent on a connection-keyed record (the LIN-2235 twin of
   * {@link OwnerCredentialStore#clearSpendIntent}). Never throws.
   *
   * @param {string} connectionId
   * @returns {Promise<boolean>}
   */
  async clearSpendIntentByConnection(connectionId) {
    if (!connectionId) {
      console.warn('OwnerCredentialStore.clearSpendIntentByConnection called without connectionId');
      return false;
    }
    try {
      await this.collection.updateOne(
        { _id: connectionId },
        { $set: { pendingSpend: null } }
      );
      return true;
    } catch (err) {
      console.error('Error clearing connection credential spend intent:', err);
      return false;
    }
  }

  /**
   * Deletes a connection-keyed record. Lifecycle-only (D6(f)). Never throws.
   *
   * @param {string} connectionId
   * @returns {Promise<boolean>}
   */
  async deleteByConnection(connectionId) {
    if (!connectionId) {
      console.warn('OwnerCredentialStore.deleteByConnection called without connectionId');
      return false;
    }
    try {
      await this.collection.deleteOne({ _id: connectionId });
      return true;
    } catch (err) {
      console.error('Error deleting connection owner credential:', err);
      return false;
    }
  }

  /**
   * D8 step 1: copies the legacy staging record for `(accountId, urlKey,
   * provider)` onto `connectionId`, leaving the staged record untouched.
   * Returns `false` when the staged record is absent or the copy failed (a
   * step-1 failure). On success returns the staged record's CAS expectation
   * (LIN-4659: its stamp — see {@link ownerCredentialExpectation}), opaque to the caller, which hands it
   * to {@link OwnerCredentialStore#finalizePromotion} unchanged. Never throws.
   *
   * @param {string} accountId
   * @param {string} urlKey
   * @param {string} provider
   * @param {string} connectionId
   * @returns {Promise<Object|false>}
   */
  async copyToConnection(accountId, urlKey, provider, connectionId) {
    if (!accountId || !urlKey || !connectionId) {
      console.warn('OwnerCredentialStore.copyToConnection called without accountId/urlKey/connectionId');
      return false;
    }
    try {
      const staged = await this.get(accountId, urlKey, provider);
      if (!staged) return false;
      const expectation = ownerCredentialExpectation(staged);
      if (!expectation) return false;
      const written = await this.putByConnection(connectionId, {
        accountId,
        // B2: no `urlKey` — see `_byConnectionFields`.
        provider,
        scope: staged.scope,
        token: staged.token,
        refreshToken: staged.refreshToken,
        tokenExpiresAt: staged.tokenExpiresAt
      });
      return written ? expectation : false;
    } catch (err) {
      console.error('Error copying owner credential to connection:', err);
      return false;
    }
  }

  /**
   * D8 step 3: the only place the legacy staging record is deleted. A
   * compare-and-delete that runs only when the connection-keyed record exists
   * AND the staged record is unchanged since `copyToConnection` copied it
   * (LIN-4659: it still matches the expectation `copyToConnection` returned —
   * its stamp, never a token value), so it can never delete a credential the
   * connection record did not receive. Returns `true` only when the staged
   * record was actually removed. Never throws.
   *
   * @param {string} accountId
   * @param {string} urlKey
   * @param {string} provider
   * @param {Object} options
   * @param {string} options.connectionId
   * @param {Object} options.staged - the expectation `copyToConnection` returned
   * @returns {Promise<boolean>}
   */
  async finalizePromotion(accountId, urlKey, provider, { connectionId, staged } = {}) {
    const expectation = ownerCredentialExpectation(staged);
    if (!accountId || !urlKey || !connectionId || !expectation) {
      console.warn('OwnerCredentialStore.finalizePromotion called without accountId/urlKey/connectionId/staged expectation');
      return false;
    }
    try {
      const connectionRecord = await this.collection.findOne({ _id: connectionId });
      if (!connectionRecord) return false;
      const result = await this.collection.deleteOne({
        _id: this._id(accountId, urlKey, provider),
        ...expectation
      });
      return (result.deletedCount || 0) === 1;
    } catch (err) {
      console.error('Error finalizing owner credential promotion:', err);
      return false;
    }
  }

  /**
   * Holder projection (LIN-3381): `{accountId, urlKey, connectionId, provider,
   * scope, createdAt}` only, never `token`, `refreshToken`, `stamp` or `spend*`.
   *
   * Two record shapes carry a `urlKey` (the 3-part and legacy 2-part ids) and
   * are always returned. The connection-keyed shape carries none (LIN-3278 B2,
   * on purpose); it is returned only with `includeConnectionKeyed`, so the
   * caller can join it to its connection's referents.
   *
   * `{urlKey:1}` is a declared `deferred`-tier spec in `INDEX_SPECS` (LIN-3811),
   * built by the server in the background after `listen` (LIN-3865; the
   * LIN-2954 hold no longer applies). Until it is built, this read is a collection scan. Never throws by default (`[]` on failure); with
   * `{strict: true}` (LIN-3382, the bind-time resolver) the error is logged and
   * rethrown.
   *
   * @param {Object} [options]
   * @param {string} [options.urlKey] - restrict the key-bearing shapes to one key
   * @param {boolean} [options.includeConnectionKeyed=false]
   * @param {boolean} [options.strict=false]
   * @returns {Promise<Object[]>}
   */
  async listUrlKeyRecords({ urlKey, includeConnectionKeyed = false, strict = false } = {}) {
    try {
      const keyed = urlKey ? { urlKey } : { urlKey: { $exists: true } };
      const filter = includeConnectionKeyed
        ? { $or: [keyed, { urlKey: { $exists: false }, connectionId: { $exists: true } }] }
        : keyed;
      return await this.collection
        .find(filter, { projection: { _id: 0, accountId: 1, urlKey: 1, connectionId: 1, provider: 1, scope: 1, createdAt: 1 } })
        .toArray();
    } catch (err) {
      console.error('Error listing owner credential holders:', err);
      if (strict) throw err;
      return [];
    }
  }

  /**
   * Explicit connection-keyed field whitelist (mirrors `put`'s explicit-field
   * discipline: only the fields present on `record` are written). Secrets are
   * sealed for the connection id (LIN-4661), so a value copied from a staged
   * record (`copyToConnection`) is opened there and sealed again here.
   */
  _byConnectionFields(connectionId, record = {}, now) {
    const set = { connectionId, updatedAt: now };
    if (record.provider !== undefined) set.provider = normalizeProviderName(record.provider);
    // B2 (LIN-3124 PR2 review): `urlKey` is deliberately EXCLUDED. A
    // connection-keyed record must never carry it, or the legacy
    // `deleteAll(accountId, urlKey)` filter could delete the connection's shared
    // owner record when the workspace that staged it is removed (D18 residual
    // wording depends on "connection-keyed records carry no `urlKey`").
    for (const field of ['accountId', 'unitId', 'scope', 'token', 'refreshToken', 'tokenExpiresAt']) {
      if (record[field] !== undefined) set[field] = record[field];
    }
    return sealSecrets(connectionId, set);
  }
}
