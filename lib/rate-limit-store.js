// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The shared rate-limit store (LIN-4687, for LIN-4677).
 *
 * `express-rate-limit`'s default `MemoryStore` keeps its counts in one
 * process: a restart or deploy forgets it, and with more than one instance a
 * per-address budget is really "the budget x the instance count". This store
 * keeps the count in MongoDB, the state every instance already shares (harbour.cat
 * ran one instance when checked, 2026-12-05; the live failures blamed on
 * replicas in finding-b883452c were the trust proxy hop count,
 * lib/client-address.js), behind the
 * library's own `Store` interface (`increment`, `decrement`, `resetKey`,
 * `init`), so a limiter keeps its options and changes only where it counts.
 *
 * How it counts (decided in plan-c42446dd, costly to change once rows exist):
 * - A rolling window, one row per accepted hit:
 *   `{ _id, prefix, keyHash, at, expiresAt }` in {@link RATE_LIMIT_HITS_COLLECTION}.
 *   Fixed clock-hour buckets (the `global:<hour>` free-tier precedent) would let
 *   twice the budget through across an hour boundary.
 * - `increment` reads the key's in-window rows first. At the limit, it writes
 *   nothing and answers over the limit, so a refused flood costs one indexed
 *   read. Below it, it inserts, re-reads, and if the re-read is over the limit
 *   deletes its own row and answers over the limit. Two replicas racing at the
 *   edge may both be refused, but can never both be admitted past the limit:
 *   the last admitted insert's re-read would see every admitted row.
 * - The key is never stored raw: `keyHash` is an HMAC of the library's key (an
 *   IPv6 address already folded to its /64 by the limiter's key generator)
 *   under a key derived from the session secret with its own label
 *   ({@link RATE_LIMIT_KEY_LABEL}), as `lib/form-nonce.js` does. IPv4 is small
 *   enough that a plain hash could be reversed; this one cannot without the
 *   secret. Rotating the session secret resets the counts, which is acceptable.
 * - `prefix` keeps one limiter's rows from counting for another.
 * - No TTL index (`lib/db-indexes.js`, LIN-610): `expiresAt` has a plain index
 *   and {@link sweepRateLimitHits} runs from the hourly cleanup
 *   (`lib/hourly-cleanup.js`). A missed sweep changes no answer, because every
 *   count filters on `at`.
 *
 * A store failure throws, and the limiter's caller fails closed
 * ({@link failClosedOnStoreError}): the routes guarded here need the same
 * database to do anything, so refusing loses nothing, and waving a request
 * through would turn an outage into an open door.
 */
import { createHmac, randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';

/** The collection every shared limiter counts in. */
export const RATE_LIMIT_HITS_COLLECTION = 'rate-limit-hits';

/** Domain-separation label for the derived key-hash key. */
export const RATE_LIMIT_KEY_LABEL = 'harbour rate-limit key v1';

const PREFIX_SHAPE = /^[a-z0-9-]+$/;

/**
 * One limiter's view of the shared count. Build one per limiter (the library
 * refuses a store shared by two limiters), each with its own `prefix`.
 * Two instances with the same prefix over the same collection share a budget:
 * that is what two replicas are.
 */
export class SharedRateLimitStore {
  /**
   * @param {Object} options
   * @param {Object} options.collection - the {@link RATE_LIMIT_HITS_COLLECTION} collection
   * @param {string} options.secret - the session secret (`server.js`), so every process hashes a key the same way
   * @param {string} options.prefix - this limiter's own label, e.g. `workspace-new`
   * @param {() => number} [options.now] - clock in ms (tests)
   */
  constructor({ collection, secret, prefix, now = () => Date.now() } = {}) {
    if (!collection || typeof collection.find !== 'function') throw new Error('SharedRateLimitStore needs a collection');
    if (typeof secret !== 'string' || secret === '') throw new Error('SharedRateLimitStore needs a non-empty secret');
    if (typeof prefix !== 'string' || !PREFIX_SHAPE.test(prefix)) throw new Error('SharedRateLimitStore needs a lowercase prefix');
    this.collection = collection;
    this.prefix = prefix;
    this.now = now;
    // The library reads these two: keys here are seen by every instance, and
    // its double-count check tells limiters apart by prefix.
    this.localKeys = false;
    this.hashKey = createHmac('sha256', secret).update(RATE_LIMIT_KEY_LABEL).digest();
    this.limit = null;
    this.windowMs = null;
  }

  /**
   * Called by `rateLimit()` with its parsed options, so the store takes no copy
   * of the limit or the window of its own.
   * @param {{ limit: unknown, windowMs: number }} options
   */
  init(options) {
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new Error('SharedRateLimitStore needs a fixed positive integer limit');
    }
    if (!Number.isInteger(options.windowMs) || options.windowMs < 1) {
      throw new Error('SharedRateLimitStore needs a positive windowMs');
    }
    this.limit = options.limit;
    this.windowMs = options.windowMs;
  }

  /** @param {string} key - the limiter's key (an address) */
  keyHashOf(key) {
    return createHmac('sha256', this.hashKey).update(`${this.prefix}\n${key}`).digest('base64url');
  }

  #assertInitialised() {
    if (this.limit === null) throw new Error('SharedRateLimitStore used before its limiter initialised it');
  }

  // The key's rows inside the window ending at `nowMs`, oldest first, at most
  // `max` of them. Served by the `{prefix, keyHash, at}` index.
  #inWindow(keyHash, nowMs, max) {
    return this.collection
      .find({ prefix: this.prefix, keyHash, at: { $gt: new Date(nowMs - this.windowMs) } })
      .sort({ at: 1 })
      .limit(max)
      .toArray();
  }

  #resetTime(rows, nowMs) {
    const oldest = rows[0]?.at;
    return new Date((oldest instanceof Date ? oldest.getTime() : nowMs) + this.windowMs);
  }

  /**
   * @param {string} key
   * @returns {Promise<{ totalHits: number, resetTime: Date }>}
   */
  async increment(key) {
    this.#assertInitialised();
    const nowMs = this.now();
    const keyHash = this.keyHashOf(key);
    const over = (rows) => ({ totalHits: this.limit + 1, resetTime: this.#resetTime(rows, nowMs) });

    const before = await this.#inWindow(keyHash, nowMs, this.limit);
    if (before.length >= this.limit) return over(before);

    const _id = randomUUID();
    await this.collection.insertOne({
      _id,
      prefix: this.prefix,
      keyHash,
      at: new Date(nowMs),
      expiresAt: new Date(nowMs + this.windowMs),
    });
    const after = await this.#inWindow(keyHash, nowMs, this.limit + 1);
    if (after.length > this.limit) {
      // Another replica admitted one between our read and our insert: give our
      // place back rather than go past the limit.
      await this.collection.deleteOne({ _id });
      return over(after);
    }
    return { totalHits: after.length, resetTime: this.#resetTime(after, nowMs) };
  }

  /**
   * @param {string} key
   * @returns {Promise<{ totalHits: number, resetTime: Date | undefined }>}
   */
  async get(key) {
    this.#assertInitialised();
    const nowMs = this.now();
    const rows = await this.#inWindow(this.keyHashOf(key), nowMs, this.limit + 1);
    return { totalHits: rows.length, resetTime: rows.length ? this.#resetTime(rows, nowMs) : undefined };
  }

  /** Give back the key's newest hit (the library calls it only for skip*Requests). */
  async decrement(key) {
    this.#assertInitialised();
    const [newest] = await this.collection
      .find({ prefix: this.prefix, keyHash: this.keyHashOf(key) })
      .sort({ at: -1 })
      .limit(1)
      .toArray();
    if (newest) await this.collection.deleteOne({ _id: newest._id });
  }

  /** Forget every hit of the key under this prefix. */
  async resetKey(key) {
    await this.collection.deleteMany({ prefix: this.prefix, keyHash: this.keyHashOf(key) });
  }
}

/**
 * The hourly sweep: delete rows past `expiresAt`, every prefix at once.
 * @param {{ collection: Object, now?: number }} options
 * @returns {Promise<number>} rows removed
 */
export async function sweepRateLimitHits({ collection, now = Date.now() }) {
  const result = await collection.deleteMany({ expiresAt: { $lt: new Date(now) } });
  return result?.deletedCount || 0;
}

/**
 * A limiter factory's guard: the store must be one every process sees. Refuses
 * a missing store (the library would fall back to its `MemoryStore`) and any
 * store that declares its keys local to the process.
 * @param {unknown} store
 * @param {string} who - the factory, for the error
 */
export function requireSharedStore(store, who) {
  if (!store || typeof store.increment !== 'function' || store.localKeys !== false) {
    throw new Error(`${who} needs a shared store (lib/rate-limit-store.js SharedRateLimitStore): a per-process count resets on every restart or deploy and multiplies the budget by the instance count if production is scaled out (LIN-4687)`);
  }
}

/**
 * Wrap a `rateLimit()` middleware so an error from it (a store that cannot be
 * reached) answers through `onStoreError` instead of the app's 500 path, and
 * never lets the request through. The library's `resetKey`/`getKey` stay on
 * the wrapper.
 * @param {import('express').RequestHandler & { resetKey?: Function, getKey?: Function }} limiter
 * @param {string} name - log label, e.g. `workspace-new`
 * @param {(req: import('express').Request, res: import('express').Response) => void} onStoreError
 * @returns {import('express').RequestHandler}
 */
export function failClosedOnStoreError(limiter, name, onStoreError) {
  function sharedLimiter(req, res, next) {
    limiter(req, res, (err) => {
      if (err === undefined || err === null) return next();
      // The reason only, never the address or the key.
      console.error(`[rate-limit] ${name}: store failed; failing closed: ${err?.message ?? err}`);
      return onStoreError(req, res);
    });
  }
  sharedLimiter.resetKey = limiter.resetKey;
  sharedLimiter.getKey = limiter.getKey;
  return sharedLimiter;
}

/**
 * The default for a router whose limiter was not injected (the email-send and
 * Jira-link routers, which dozens of tests build without ever reaching the
 * limiter). It never counts in memory: under `skip` (the test-mode predicate,
 * which skips the real limiter too) it passes; otherwise it logs and answers
 * through `onUnwired`, so a deployment that forgot the wiring refuses rather
 * than falling back to a per-process count. `server.js` always injects one.
 * @param {string} name - log label
 * @param {{ skip: (req: import('express').Request) => boolean, onUnwired: (req: import('express').Request, res: import('express').Response) => void }} options
 * @returns {import('express').RequestHandler}
 */
export function unwiredLimiter(name, { skip, onUnwired }) {
  return function unwired(req, res, next) {
    if (skip(req)) return next();
    console.error(`[rate-limit] ${name}: no shared limiter injected; refusing (LIN-4687)`);
    return onUnwired(req, res);
  };
}

/**
 * The one way a limiter on a signed-out door is built (LIN-4687): `rateLimit()`
 * over a shared store, refusing a missing or per-process one at build time, and
 * failing closed through `onStoreError` when the store cannot be reached. The
 * per-door factories (`createWorkspaceCreationLimiter`, `createEmailSendLimiter`,
 * `createJiraLinkLimiter`) pass only what differs: window, limit, key, refusal.
 * @param {import('express-rate-limit').Options & { store: SharedRateLimitStore }} options - `rateLimit()` options; `store` is required
 * @param {{ name: string, onStoreError: (req: import('express').Request, res: import('express').Response) => void }} door - log label and the 503
 * @returns {import('express').RequestHandler}
 */
export function sharedRateLimit(options, { name, onStoreError }) {
  const { store } = options;
  requireSharedStore(store, `the ${name} limiter`);
  return failClosedOnStoreError(rateLimit({ ...options, store }), name, onStoreError);
}
