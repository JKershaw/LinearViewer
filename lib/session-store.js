// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Custom session store implementation for express-session.
 * Stores sessions in MongoDB (production) or MangoDB (file-based, development).
 * Implements the express-session Store interface with automatic TTL-based expiration.
 */
import session from 'express-session';
import { isSessionRowLive } from './session-row-live.js';
import { readSessionRow, writeSessionRow, unsetStalePendingCarriers, PENDING_CARRIER_MAX_AGE_MS } from './session-codec.js';

/**
 * MongoDB-compatible session store for express-session.
 * Works with both MongoDB and MangoDB (file-based MongoDB-like storage).
 *
 * Sessions are stored with an expiration timestamp, their secrets sealed by
 * the session codec (lib/session-codec.js, LIN-4662). An expired row, or one
 * whose secret is plaintext or does not open, is deleted when get() reads it;
 * expired rows are also swept by cleanup(), which the hourly cleanup loop
 * (lib/hourly-cleanup.js, armed from server.js) calls, and which unsets
 * pending-pick carriers older than PENDING_CARRIER_MAX_AGE_MS (30 minutes).
 *
 * @extends session.Store
 */
export class MongoSessionStore extends session.Store {
  /**
   * Creates a new session store instance.
   *
   * @param {Object} options - Configuration options
   * @param {Object} options.collection - MongoDB/MangoDB collection to store sessions
   * @param {number} [options.ttl=2592000] - Session time-to-live in seconds (default: 30 days)
   */
  constructor(options = {}) {
    super();
    this.collection = options.collection;
    this.ttl = options.ttl || 2592000; // 30 days in seconds (refresh token based auth)
  }

  /**
   * Retrieves a session by its ID.
   * Returns null if session doesn't exist or has expired.
   *
   * @param {string} sid - Session ID
   * @param {function} callback - Callback(error, session)
   */
  get(sid, callback) {
    // LIN-4660: read through the session codec (lib/session-codec.js), never raw.
    readSessionRow(this.collection, sid)
      .then(({ row: doc, dead }) => {
        // LIN-4662: a row whose secret is still plaintext, or does not open, is
        // not live. Destroy it (as an expired row is) and start a fresh session;
        // the person signs in and re-links (LIN-1522 D8, no migration).
        if (dead) {
          this.destroy(sid);
          return callback?.(null, null);
        }
        if (!doc) return callback?.(null, null);

        // Check if session has expired; if so, delete it and return null
        if (!isSessionRowLive(doc)) {
          this.destroy(sid);
          return callback?.(null, null);
        }

        callback?.(null, doc.session);
      })
      .catch(err => callback?.(err));
  }

  /**
   * Creates or updates a session.
   * Uses upsert to handle both new sessions and updates.
   *
   * @param {string} sid - Session ID
   * @param {Object} session - Session data to store
   * @param {function} callback - Callback(error)
   */
  set(sid, session, callback) {
    const expires = new Date(Date.now() + this.ttl * 1000);
    // LIN-4660: written through the session codec, whose encoder runs the
    // LIN-3124 PR2 D1 backstop (never persist a connection-backed credential;
    // a legacy shape is untouched) and stores a copy, never the live object.
    // Upserts and rolls `expires`, as it always has.
    writeSessionRow(this.collection, sid, session, { expires })
      .then(() => callback?.(null))
      .catch(err => callback?.(err));
  }

  /**
   * Deletes a session by its ID.
   * Called when user logs out or session is invalidated.
   *
   * @param {string} sid - Session ID
   * @param {function} callback - Callback(error)
   */
  destroy(sid, callback) {
    this.collection.deleteOne({ _id: sid })
      .then(() => callback?.(null))
      .catch(err => callback?.(err));
  }

  /**
   * Refreshes the expiration time of an existing session.
   * Called on each request to keep active sessions alive.
   *
   * @param {string} sid - Session ID
   * @param {Object} session - Session data (unused, but required by interface)
   * @param {function} callback - Callback(error)
   */
  touch(sid, session, callback) {
    const expires = new Date(Date.now() + this.ttl * 1000);
    this.collection.updateOne(
      { _id: sid },
      { $set: { expires } }
    )
      .then(() => callback?.(null))
      .catch(err => callback?.(err));
  }

  /**
   * Removes all expired sessions from the store, then unsets the pending-pick
   * carriers (`pendingMerge`, `jiraPending`) older than PENDING_CARRIER_MAX_AGE_MS (30 minutes) in the rows
   * that remain (LIN-4662, `unsetStalePendingCarriers` in the codec).
   * Called by the hourly cleanup loop (lib/hourly-cleanup.js), the only
   * trigger. Logs and swallows errors, like the other stores' cleanup(); each
   * half has its own, so one failing never skips the other.
   *
   * @returns {Promise<number>} Number of sessions removed (0 on error)
   */
  async cleanup() {
    let removed = 0;
    try {
      const result = await this.collection.deleteMany({
        expires: { $lt: new Date() }
      });
      removed = result.deletedCount || 0;
    } catch (err) {
      console.error('Session cleanup error:', err);
    }
    try {
      const unset = await unsetStalePendingCarriers(this.collection);
      if (unset > 0) console.log(`Session cleanup: removed ${unset} pending-pick carriers older than ${PENDING_CARRIER_MAX_AGE_MS / 60_000} minutes`);
    } catch (err) {
      console.error('Session carrier cleanup error:', err);
    }
    return removed;
  }
}
