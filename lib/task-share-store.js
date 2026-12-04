/**
 * Task share-link store (LIN-3330, Subtask C of LIN-3324).
 *
 * A task share link is a public, read-only view of ONE owner's task page: the
 * same page the owner sees, with only the owner controls hidden. The link is
 * the ONLY credential — an unguessable 32-byte base64url token. Only the
 * token's SHA-256 is stored, shown once at creation and never returned again
 * (the `lib/email-auth.js` hashed-token precedent).
 *
 * Collection: `task_share_links` — NEVER `shares`. The old LIN-3073 collection
 * (`shares`) belongs to the retired collection/run share feature;
 * `scripts/drop-shares-collection.mjs` still targets `shares` and must stay
 * untouched. A test pins both names.
 *
 * Schema:
 * {
 *   _id: shareId,                 // 16 random bytes base64url — NOT derived from the token
 *   tokenHash: string,            // sha256 hex of the token (unique, indexed)
 *   urlKey: string,               // workspace the task lives in
 *   workspaceId: string|null,     // durable workspace id, for the owner check
 *   ownerAccountId: string,       // the account that created the link
 *   issueIdentifier: string,      // canonical tracker identifier (LIN-50)
 *   issueId: string|null,         // canonical tracker id, when the page had it
 *   source: string|null,          // provider-kind provenance (`?source=`, LIN-3335)
 *   createdAt: Date,
 *   revokedAt: Date|null,         // set → the link is gone (indistinguishable from never-issued)
 *   expiresAt?: Date|null         // LIN-4676: at or after it the link is gone the same way; absent/null never expires
 * }
 *
 * Expiry (LIN-4676): every link is stamped `createdAt + TASK_SHARE_TTL_MS` (30 days) when it
 * is made, whatever the provider (John's answer to question-0faaca68: "30 days, and make this
 * standard irrespective of provider"). An expired row is KEPT (no TTL index, no delete), so
 * the owner's list can say "expired" (the keep-rows lesson, docs/areas/platform-and-plumbing.md).
 * Rows made before LIN-4676 carry no `expiresAt` and keep serving until
 * `scripts/backfill-task-share-expiry-lin4676.mjs` stamps them.
 *
 * `listForTask`'s sort is `{createdAt:-1,_id:-1}`; the declared index key
 * `{urlKey:1,issueIdentifier:1,createdAt:-1,_id:-1}` must match it exactly
 * (the LIN-3163 rule, pinned by the parity guard in tests/unit/db-indexes.test.js).
 */

import { createHash, randomBytes } from 'node:crypto';

export const TASK_SHARE_COLLECTION = 'task_share_links';

/**
 * LIN-4676: how long every share link lives, from its creation, for every provider. 30 days
 * (John's answer to question-0faaca68) matches the sign-in session (`SESSION_TTL_SECONDS`,
 * lib/session-options.js); a new link is one click. This is the one place it is set.
 */
export const TASK_SHARE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Whether a share record has expired at `now` (LIN-4676). A record with no `expiresAt` never
 * expires. A present but unreadable `expiresAt` counts as expired: this gates a public link,
 * so a value that cannot be read fails closed.
 *
 * @param {{expiresAt?: Date|string|null}|null|undefined} record
 * @param {Date} now
 * @returns {boolean}
 */
export function isTaskShareExpired(record, now) {
  const at = record?.expiresAt;
  if (at === undefined || at === null) return false;
  const ms = at instanceof Date ? at.getTime() : Date.parse(at);
  if (!Number.isFinite(ms)) return true;
  return ms <= now.getTime();
}

// 32 random bytes → exactly 43 base64url characters, no padding.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** The random id is separate from the token hash: list/revoke never touch token-derived data. */
function randomShareId() {
  return randomBytes(16).toString('base64url');
}

function randomToken() {
  return randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Whether a path token is even shaped like a task share token (32 random bytes,
 * base64url). The route checks this BEFORE any store read, so a malformed
 * `/t/<junk>` never touches the database (matrix row 1's cheap reject).
 *
 * @param {unknown} token
 * @returns {boolean}
 */
export function isWellFormedTaskShareToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

/**
 * @param {Object} options
 * @param {Object} options.collection - MongoDB/MangoDB `task_share_links` collection
 * @param {() => Date} [options.now] - clock, injectable for tests
 */
export class TaskShareStore {
  constructor({ collection, now = () => new Date() } = {}) {
    this.collection = collection;
    this.now = now;
  }

  /**
   * Mint a task share link and store its record. Returns the plaintext token
   * ONCE — it is never recoverable from the store afterwards.
   *
   * @param {Object} input
   * @param {string} input.urlKey
   * @param {string|null} [input.workspaceId]
   * @param {string} input.ownerAccountId
   * @param {string} input.issueIdentifier - canonical tracker identifier
   * @param {string|null} [input.issueId]
   * @param {string|null} [input.source]
   * @param {number|null} [input.ttlMs] - LIN-4676: the link's lifetime, `TASK_SHARE_TTL_MS` by default; an explicit
   *   null stores no `expiresAt` (a row shaped like a pre-LIN-4676 one; no app path passes it)
   * @returns {Promise<{token: string, record: Object}>}
   */
  async create({ urlKey, workspaceId = null, ownerAccountId, issueIdentifier, issueId = null, source = null, ttlMs = TASK_SHARE_TTL_MS } = {}) {
    if (!urlKey) throw new Error('urlKey is required');
    if (!ownerAccountId) throw new Error('ownerAccountId is required');
    if (!issueIdentifier) throw new Error('issueIdentifier is required');
    if (ttlMs !== null && ttlMs !== undefined && !(Number.isFinite(ttlMs) && ttlMs > 0)) {
      throw new Error('ttlMs must be a positive number when given');
    }

    const token = randomToken();
    const tokenHash = hashToken(token);
    const createdAt = this.now();
    const shareId = randomShareId();

    const record = {
      _id: shareId,
      tokenHash,
      urlKey,
      workspaceId,
      ownerAccountId,
      issueIdentifier,
      issueId: issueId || null,
      source: source || null,
      createdAt,
      revokedAt: null,
    };
    // Sparse: only an explicit null lifetime leaves no `expiresAt` key, the same shape as a pre-LIN-4676 row.
    if (ttlMs) record.expiresAt = new Date(createdAt.getTime() + ttlMs);

    await this.collection.insertOne(record);
    return { token, record };
  }

  /**
   * Resolve a link token to its record, revoked or not. Null for a malformed or
   * unknown token. The malformed check runs BEFORE any collection access, so a
   * junk token costs zero reads (matrix row 1).
   *
   * @param {unknown} token
   * @returns {Promise<Object|null>}
   */
  async getByToken(token) {
    if (!isWellFormedTaskShareToken(token)) return null;
    return this.collection.findOne({ tokenHash: hashToken(token) });
  }

  /**
   * List one task's links, newest-first. The projection returns only
   * `{id, createdAt, revokedAt, expiresAt}` — the store never hands back a token or hash.
   * `expiresAt` is null for a link that never expires (LIN-4676).
   * The sort is `{createdAt:-1,_id:-1}` and the declared index key must match
   * exactly (LIN-3163).
   *
   * @param {string} urlKey
   * @param {string} issueIdentifier
   * @returns {Promise<Array<{id: string, createdAt: Date, revokedAt: Date|null, expiresAt: Date|null}>>}
   */
  async listForTask(urlKey, issueIdentifier) {
    if (!urlKey || !issueIdentifier) return [];
    const rows = await this.collection
      .find({ urlKey, issueIdentifier })
      .sort({ createdAt: -1, _id: -1 })
      .toArray();
    return rows.map(r => ({ id: r._id, createdAt: r.createdAt, revokedAt: r.revokedAt || null, expiresAt: r.expiresAt || null }));
  }

  /**
   * Revoke a link. Idempotent — a second call keeps the first `revokedAt` — and
   * SCOPED to the same workspace/task, so a link cannot be revoked across
   * workspaces or via another task's route. Returns the record (unchanged if
   * already revoked), or null when no such scoped link exists.
   *
   * @param {string} shareId
   * @param {{urlKey: string, issueIdentifier: string}} scope
   * @returns {Promise<Object|null>}
   */
  async revoke(shareId, { urlKey, issueIdentifier } = {}) {
    if (!shareId || !urlKey || !issueIdentifier) return null;
    const existing = await this.collection.findOne({ _id: shareId, urlKey, issueIdentifier });
    if (!existing) return null;
    if (existing.revokedAt) return existing;
    const updated = await this.collection.findOneAndUpdate(
      { _id: shareId, urlKey, issueIdentifier, revokedAt: null },
      { $set: { revokedAt: this.now() } },
      { returnDocument: 'after' }
    );
    return updated || { ...existing, revokedAt: this.now() };
  }

  /**
   * LIN-3421: soft-revokes every live link the named accounts own for a workspace,
   * used when one of them removes that workspace. Same `revokedAt` semantics as
   * `revoke` (the guest route answers notfound for any `revokedAt`); idempotent,
   * and an already-revoked link keeps its first `revokedAt`. Other accounts'
   * links for the same key are untouched.
   *
   * @param {string} urlKey
   * @param {string[]} ownerAccountIds
   * @returns {Promise<number>} links newly revoked
   */
  async revokeByOwner(urlKey, ownerAccountIds) {
    const ids = (ownerAccountIds || []).filter(Boolean);
    if (!urlKey || ids.length === 0) return 0;
    let revoked = 0;
    for (const id of ids) {
      const result = await this.collection.updateMany(
        { urlKey, ownerAccountId: id, revokedAt: null },
        { $set: { revokedAt: this.now() } }
      );
      revoked += result.modifiedCount || 0;
    }
    return revoked;
  }
}
