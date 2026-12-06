// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Proxy token storage module.
 * Stores API tokens for Linear API proxy authentication.
 * Supports both MongoDB (production) and MangoDB (file-based, development).
 *
 * Schema:
 * {
 *   _id: string,           // Token ID (UUID, for management)
 *   urlKey: string,        // Associated workspace URL key
 *   tokenHash: string,     // SHA-256 hash of token (never store plain text)
 *   label: string,         // User-provided label
 *   scope: string,         // 'read' or 'readWrite'
 *   kind: string,          // 'standard' (default) or 'bootstrap' (single-use, exchange-only)
 *   singleUse: boolean,    // If true, token is consumed after first use
 *   createdBy: string,     // Account ID of token creator (for OAuth key scoping)
 *   grants: string[],      // LIN-3129: grant set. [] for every ordinary mint; only the owner-minted runner is non-empty
 *   parentTokenId: string, // LIN-3129 lineage: the bootstrap a working token was exchanged from (null for roots)
 *   workspaceId: string,   // LIN-3129: workspace the runner bootstrap was minted for (null otherwise)
 *   writes: string|null,   // LIN-4468: the stage's write allowance (lib/stage-writes.js). null = unstamped, unrestricted
 *   writesTarget: string|null, // LIN-4468: the one ticket a restricted stamp may write to
 *   createdAt: Date,       // When token was created
 *   lastUsedAt: Date,      // Last time token was used
 *   expiresAt: Date,       // Token expiry (null = no expiry). LIN-4689: a spent bootstrap's is raised to its working token's
 *   consumed: boolean,     // Whether single-use token has been used
 *   exchangedAt: Date,     // LIN-4689, sparse: when the copy was exchanged (on the bootstrap and its working token)
 *   exchangedFrom: string  // LIN-4689, sparse: the exchanging caller's address (req.ip), never shown in the event log
 * }
 *
 * Security notes:
 * - Tokens are generated using crypto.randomBytes (256 bits of entropy), prefixed per lib/harbour-token-format.js (LIN-3795)
 * - Only the SHA-256 hash is stored; the plain token is returned once at creation
 * - Validation uses hash lookup (timing attacks not applicable - hash is one-way)
 * - Single-use tokens are marked consumed after first validation
 * - Bootstrap tokens (LIN-376) are single-use credentials that authenticate ONLY
 *   the exchange (`exchangeBootstrapToken`); `validateToken` rejects them so they
 *   can never reach a data endpoint. The exchange consumes the bootstrap and mints
 *   a standard, multi-use working token. This is what lets a handoff (prompt, page,
 *   clipboard) carry a credential that is inert the instant the agent starts, rather
 *   than a standing working token.
 */

import crypto from 'crypto';
import { hashHarbourToken, mintHarbourToken } from './harbour-token-format.js';
import { ownerlessCompatEnabled } from './ownerless-token-policy.js';
import { resolveOwnerMintRefusal } from './owner-mint-refusals.js';
import { readOwnerSeamStatus } from './workspace-owner.js';
import { normalizeWritesStamp, TOKEN_ORIGIN, isPersonMint } from './stage-writes.js';

import {
  SCOPES,
  GRANTS,
  READ_WRITE,
  LIFETIME_PROFILES,
  resolveLifetimeProfile
} from './proxy-scopes.js';

/**
 * LIN-4492: the origin and run a mint may stamp. Only the two origins are stamped: `person` needs the
 * person-mint marker (lib/stage-writes.js `personMint`) and an owner, and a `dispatch` credential keeps
 * its run only when one is named. Anything else is no origin, which `writerOf` (lib/run-lineage.js) refuses as
 * predating run identity (routes/proxy-records.js, LIN-4493). The public mint wrappers call this on the caller's options; `#mint` stores what it is given.
 * @param {Object} options - the caller's mint options (`origin`, `passId`, `createdBy`, the marker)
 * @returns {{origin: string|null, passId: string|null}}
 */
function originOf(options) {
  if (options.origin === TOKEN_ORIGIN.PERSON) {
    const stamped = isPersonMint(options) && !!options.createdBy;
    return { origin: stamped ? TOKEN_ORIGIN.PERSON : null, passId: null };
  }
  if (options.origin === TOKEN_ORIGIN.DISPATCH) {
    return {
      origin: TOKEN_ORIGIN.DISPATCH,
      passId: typeof options.passId === 'string' && options.passId ? options.passId : null
    };
  }
  return { origin: null, passId: null };
}

// Default token lifetime: 90 days. Applied when no explicit ttl is provided
// so tokens age out on their own and the list doesn't accumulate forever.
// Exported for Settings › Agent access, which states it (LIN-4699), never retyped there.
export const DEFAULT_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

// LIN-376: TTLs for the two-token bootstrap handoff. The bootstrap TTL must
// OUTLIVE the dispatch queue — an item can sit up to 24h before a consumer
// takes it, so a shorter TTL would leave the embedded token dead on arrival.
// 48h bounds the un-exchanged window while covering that wait; the containment
// property is single-use, not a tight TTL. The exchanged working token gets the
// same 48h, which covers the run that consumes it. Exported so every mint site
// (proxy dispatch, feedback, collective) shares one source of truth.
export const BOOTSTRAP_TOKEN_TTL_SECONDS = 48 * 60 * 60;
export const WORKING_TOKEN_TTL_SECONDS = 48 * 60 * 60;

// The label the +proxy toggle mints under (routes/proxy-tokens-admin.js gives it the short TTL;
// lib/settings-keys.js `madeByOf` reads it to tell a copy from a key a person made by hand). One definition, LIN-3890.
export const PROMPT_PROXY_LABEL = 'prompt-proxy';

// LIN-525 #5: a non-bootstrap `prompt-proxy` mint is short-TTL'd so it self-prunes instead of
// standing for the 90-day default (routes/proxy-tokens-admin.js applies it). Defined here beside
// its label so Settings › Agent access states the same number (LIN-4699).
export const PROMPT_PROXY_TOKEN_TTL_SECONDS = 48 * 60 * 60;

// Idle-token threshold for cleanup: tokens older than this with no recent use
// are pruned during the periodic cleanup pass.
const IDLE_TOKEN_PRUNE_SECONDS = 60 * 24 * 60 * 60;

/**
 * Build the tagged error the `mintGrantBootstrap` refusals throw (LIN-3129).
 *
 * The repo's idiom for a programmatic refusal from a store/factory is a thrown
 * Error tagged with the machine discriminator plus `err.status` as the HTTP
 * backstop the catch-all middleware honours (lib/dispatch-factory.js's
 * `err.duplicateDispatch`/`err.status = 409`; lib/providers/interface.js's
 * `this.code`). A route that later mounts the mint maps `code`/`status`/
 * `retryable` straight to the P5 table, and a route that forgets still degrades
 * to the tagged status rather than a 500. `message` carries the code so a bare
 * log line is still greppable; it never names the owning account.
 *
 * @param {string} code - stable machine discriminator (P5)
 * @param {number} status - HTTP status backstop
 * @param {boolean} retryable - whether a retry could succeed (P5)
 * @returns {Error}
 */
function grantRefusal(code, status, retryable) {
  const err = new Error(`Grant bootstrap mint refused: ${code}`);
  err.code = code;
  err.status = status;
  err.retryable = retryable;
  return err;
}

/**
 * Why a stored token row is not valid for a data endpoint, or `null` when it is:
 * the one rule `validateToken`, `describeRejectionCause` and
 * `listReusableTokenHashes` share, in that order. A bootstrap authenticates only
 * the exchange; then expiry; then a consumed single-use row. A legacy row with no
 * `kind` is `!== 'bootstrap'`, so it is treated as standard.
 *
 * @param {Object} doc - a proxy-token document
 * @param {Date} now
 * @returns {'bootstrap_only'|'expired'|'consumed'|null}
 */
function rejectionOf(doc, now) {
  if (doc.kind === 'bootstrap') return 'bootstrap_only';
  if (isExpired(doc, now)) return 'expired';
  if (doc.singleUse && doc.consumed) return 'consumed';
  return null;
}

/** The one expiry test `rejectionOf` and `exchangeRefusalOf` share. */
function isExpired(doc, now) {
  return !!doc.expiresAt && now > new Date(doc.expiresAt);
}

/**
 * LIN-4689: why the exchange refuses a presented token, or `null` when it may be
 * exchanged. The exchange's own counterpart to `rejectionOf` (LIN-4656), in the same
 * order: not a row at all, not a bootstrap (`rejectionOf`'s inverse: only a bootstrap
 * exchanges), expired (the same `isExpired`), already spent. The route tells the
 * caller none of this (one generic 401 for every reason, so it is not an oracle);
 * it decides what is logged where.
 *
 * @param {Object|null} doc - the stored row the presented token hashes to, if any
 * @param {Date} now
 * @returns {'unknown'|'not_bootstrap'|'expired'|'already_exchanged'|null}
 */
export function exchangeRefusalOf(doc, now) {
  if (!doc) return 'unknown';
  if (doc.kind !== 'bootstrap') return 'not_bootstrap';
  if (isExpired(doc, now)) return 'expired';
  if (doc.consumed) return 'already_exchanged';
  return null;
}

/**
 * LIN-4689: the address an exchange stores, from `req.ip` (`trust proxy` is `PROXY_HOPS`,
 * lib/client-address.js, in server.js). Rows stored before 2026-12-05 hold
 * Railway's edge hop, not the caller (LIN-4687). A string, bounded; anything else is null.
 * @param {*} address
 * @returns {string|null}
 */
function exchangeAddressOf(address) {
  return typeof address === 'string' && address ? address.slice(0, 64) : null;
}

/** LIN-4689: the lineage root of a row: the bootstrap it was exchanged from, or itself. */
function lineageRootOf(doc) {
  return doc.parentTokenId || doc._id;
}

function carriesGrants(doc) {
  return Array.isArray(doc?.grants) && doc.grants.length > 0;
}

/**
 * Proxy token store for managing proxy API authentication.
 * Works with both MongoDB and MangoDB (file-based MongoDB-like storage).
 */
export class ProxyTokenStore {
  // LIN-3129 P1: the late-bound owner-check seam. Set by setOwnerCheck once the
  // account/workspace stores exist; null (unwired) fails the grant mint closed.
  #ownerCheck = null;

  /**
   * Creates a new proxy token store instance.
   *
   * @param {Object} options - Configuration options
   * @param {Object} options.collection - MongoDB/MangoDB collection for storing tokens
   * @param {number} [options.defaultTtl] - Default TTL in seconds when caller does not specify one
   * @param {number} [options.idlePruneSeconds] - Idle threshold for cleanup pruning
   */
  constructor(options = {}) {
    this.collection = options.collection;
    this.defaultTtl = options.defaultTtl ?? DEFAULT_TOKEN_TTL_SECONDS;
    this.idlePruneSeconds = options.idlePruneSeconds ?? IDLE_TOKEN_PRUNE_SECONDS;
  }

  /**
   * Private mint — the ONLY method that writes a proxy-token document.
   *
   * LIN-3129 A3: a true ES private method, so no caller outside the class can
   * reach it. That is what makes the grant refusal on the public wrapper
   * structural rather than a convention, and it is why the LIN-1582
   * ownerless-bootstrap refusal below is inherited by every internal path.
   * Internal callers: `createToken` (the grant-less public path),
   * `mintGrantBootstrap`, and `exchangeBootstrapTokenWithReason`, which copies a
   * bootstrap's grants onto the working token through this method.
   *
   * @param {string} urlKey - Workspace URL key
   * @param {Object} [options] - Token options (see createToken; plus `grants`,
   *   `parentTokenId` and `workspaceId` for the internal grant/lineage callers). `writes` and
   *   `writesTarget` (LIN-4468) are the stage's write allowance and its one ticket: stored
   *   normalised (an unknown value is `none`), read back by `validateToken`.
   * @returns {Promise<Object>} Object with tokenId, token (plain text), label, scope, kind
   */
  async #mint(urlKey, options = {}) {
    if (!urlKey) {
      throw new Error('urlKey is required');
    }

    // Opportunistic cleanup: remove expired/consumed tokens to prevent DB
    // bloat between hourly cleanup cycles. Fire-and-forget to avoid slowing
    // down token creation.
    this.cleanup().catch(err => {
      console.error('Opportunistic proxy token cleanup error:', err);
    });

    const {
      label = 'default',
      scope = 'read',
      kind = 'standard',
      createdBy = null,
      grants = [],
      parentTokenId = null,
      workspaceId = null,
      lifetimeProfile = null,
      writes = null,
      writesTarget = null,
      // LIN-4492: stored as given; the public wrappers have already passed them through originOf.
      origin = null,
      passId = null,
      // LIN-4689: set only by `exchangeBootstrapTokenWithReason`, on the working token it mints.
      exchangedAt = null,
      exchangedFrom = null
    } = options;

    // Validate kind
    if (!['standard', 'bootstrap'].includes(kind)) {
      throw new Error('kind must be "standard" or "bootstrap"');
    }

    // A bootstrap token is single-use by definition — it authenticates exactly one
    // operation (the exchange). Force it here so a caller can never mint a
    // multi-use bootstrap by omitting the flag.
    const singleUse = kind === 'bootstrap' ? true : (options.singleUse ?? false);

    // Fall back to the instance default only when the caller omitted ttl
    // entirely. Explicit `null` disables expiry (used for tests / special cases).
    const ttl = Object.prototype.hasOwnProperty.call(options, 'ttl')
      ? options.ttl
      : this.defaultTtl;

    // Validate scope
    if (!SCOPES.includes(scope)) {
      throw new Error('scope must be "read" or "readWrite"');
    }

    // LIN-1582 — the STRUCTURAL ownerless-bootstrap refusal, and the reason the
    // switch's guarantee is now a property of the store rather than a per-site
    // convention. LIN-1448 gated the two DISPATCHED mint sites
    // (lib/proxy-preamble.js's provisionBootstrapToken, routes/dispatch.js's
    // broker lane) and described the former as the choke point every bootstrap
    // mint passes through — but it was not: `routes/collective.js`'s prose branch,
    // the session-auth `POST .../api/proxy/tokens`, and the test-only
    // `/test/create-proxy-token` all called this method directly with
    // `kind: 'bootstrap'`, so with the lane off they could still mint an ownerless
    // bootstrap. Ownerlessness is INHERITED (exchangeBootstrapTokenWithReason copies it, and
    // a worker holding the exchanged token mints its children ownerless too),
    // which is how two bad mints halted four autopilot trees on 2026-07-25
    // (LIN-1576). Refusing HERE covers every present site and every future one:
    // a new direct `createToken({ kind: 'bootstrap' })` anywhere cannot reopen
    // the gap by forgetting a gate.
    //
    // Deliberately scoped to `kind === 'bootstrap'`, which is load-bearing twice
    // over: non-bootstrap minting is untouched (LIN-1447's constraint), and
    // `exchangeBootstrapTokenWithReason`'s internal mint is `kind: 'standard'`, so an
    // already-issued ownerless bootstrap stays exchangeable and the compat
    // population is never stranded mid-flight.
    //
    // Compat ON (the default) mints exactly as before — the warn lives at the
    // call sites that know who was asking, so this backstop stays silent rather
    // than double-logging. An OWNER-STAMPED mint never reaches this branch.
    if (kind === 'bootstrap' && !createdBy && !ownerlessCompatEnabled()) {
      throw new Error(
        'Ownerless bootstrap mint refused: a bootstrap with no createdBy cannot resolve ' +
        'a workspace credential, and the exchanged working token inherits the miss. ' +
        'DISPATCH_OWNERLESS_BROKER_COMPAT is off (LIN-1448/LIN-1582)'
      );
    }

    // Generate a secure random token: hbp_ + 32 bytes (256 bits) base64url (LIN-3795)
    const token = mintHarbourToken('proxy');

    // Hash the token for storage
    const tokenHash = this._hashToken(token);

    const now = new Date();
    const doc = {
      _id: crypto.randomUUID(),
      urlKey,
      tokenHash,
      label: label || 'default',
      scope,
      kind,
      singleUse: !!singleUse,
      createdBy: createdBy || null,
      // LIN-3129: the grant set rides the document. Ordinary mints are always
      // empty because the public wrapper refuses grants structurally; only
      // mintGrantBootstrap and exchangeBootstrapTokenWithReason write a non-empty set.
      // Copied, never aliased to a caller's array.
      grants: Array.isArray(grants) ? grants.slice() : [],
      // LIN-3129 lineage: the root bootstrap a working token was exchanged from.
      parentTokenId: parentTokenId || null,
      // LIN-3129: the workspace the runner bootstrap was minted for, so the
      // exchange-time owner re-check needs no urlKey→workspaceId lookup.
      workspaceId: workspaceId || null,
      // LIN-3132: the lifetime profile STAMPED on a grant-bearing bootstrap. The
      // exchange reads this (and only this) to choose the working TTL. Ordinary
      // mints leave it null; `createToken` forces null structurally.
      lifetimeProfile: lifetimeProfile || null,
      // LIN-4468: the stage's write allowance, stamped at mint and copied verbatim by the exchange.
      // Unstamped (null) is unrestricted, as before. An unknown stamp is stored as `none` (fail closed).
      writes: normalizeWritesStamp(writes),
      writesTarget: typeof writesTarget === 'string' && writesTarget.trim() ? writesTarget.trim() : null,
      // LIN-4492: who minted it and for which run. SPARSE: a token with no origin keeps its key set, and it is
      // exactly the token `writerOf` (lib/run-lineage.js) refuses as predating run identity (routes/proxy-records.js, LIN-4493).
      ...(origin ? { origin } : {}),
      // Sparse: only a dispatch credential names a pass.
      ...(origin && passId ? { passId } : {}),
      // LIN-4689: when and from which address the copy was picked up. SPARSE: only an exchanged working token
      // (and, set by the exchange's consume, its copy) carries them.
      ...(exchangedAt ? { exchangedAt, exchangedFrom: exchangeAddressOf(exchangedFrom) } : {}),
      createdAt: now,
      lastUsedAt: null,
      expiresAt: ttl ? new Date(now.getTime() + ttl * 1000) : null,
      consumed: false
    };

    await this.collection.insertOne(doc);

    return {
      tokenId: doc._id,
      token, // Plain text - only returned once!
      label: doc.label,
      scope: doc.scope,
      kind: doc.kind,
      singleUse: doc.singleUse,
      grants: doc.grants.slice(),
      expiresAt: doc.expiresAt?.toISOString?.() || doc.expiresAt
    };
  }

  /**
   * Generates and stores a new proxy token for a workspace.
   * The plain text token is returned only once and should be shown to the user immediately.
   *
   * LIN-3129 A3: now a thin, grant-less wrapper over the private `#mint`. It
   * REFUSES grants structurally — any non-empty `grants`, or a `grants` that is
   * not an array, throws for every kind — so no public caller can mint a
   * grant-bearing credential. Grant minting exists only on `mintGrantBootstrap`
   * (owner-checked) and `exchangeBootstrapTokenWithReason` (verbatim copy;
   * `exchangeBootstrapToken` delegates to it).
   * There is deliberately NO `DISPATCH_OWNERLESS_BROKER_COMPAT` lane for grants
   * (LIN-1448): the compat switch governs ownerless bootstraps, never grants.
   *
   * @param {string} urlKey - Workspace URL key
   * @param {Object} [options] - Token options
   * @param {string} [options.label='default'] - User-provided label
   * @param {string} [options.scope='read'] - 'read' or 'readWrite'
   * @param {string} [options.kind='standard'] - 'standard' or 'bootstrap' (single-use, exchange-only)
   * @param {boolean} [options.singleUse=false] - Whether token expires after one use
   * @param {string} [options.createdBy] - Account ID of token creator
   * @param {number} [options.ttl] - TTL in seconds (null = no expiry)
   * @param {Array} [options.grants] - MUST be absent or empty; anything else throws
   * @param {string} [options.parentTokenId] - FORCED to null here; only
   *   exchangeBootstrapTokenWithReason may stamp a lineage parent
   * @param {string} [options.workspaceId] - the session-resolved workspace id
   *   (LIN-3409), identity only: it confers no authority (grants stay `[]`, and
   *   the exchange owner re-check is gated on `grantBearer`, so it never reads a
   *   grant-less document's id). Proxy halt reads it to owner-check the token's
   *   creator. Non-string/empty values store null. Callers pass the id from
   *   `workspaceFromUrl`, never client input.
   * @param {string} [options.lifetimeProfile] - FORCED to null here; only
   *   mintGrantBootstrap stamps a lifetime profile (LIN-3132)
   * @param {string} [options.writes] - LIN-4468: the stage's write allowance (lib/stage-writes.js),
   *   passed through unlike the fields above: a stamp only narrows what the token may write, so a
   *   caller may set it. Absent is unstamped (unrestricted); an unknown value is stored as `none`
   * @param {string} [options.writesTarget] - LIN-4468: the one ticket a restricted stamp may write to
   * @returns {Promise<Object>} Object with tokenId, token (plain text), label, scope, kind
   * @throws {Error} on invalid kind/scope, on any grant-bearing call, and — LIN-1582 —
   *   on a `kind: 'bootstrap'` mint with no `createdBy` while
   *   `DISPATCH_OWNERLESS_BROKER_COMPAT` is off. That refusal is the structural
   *   guarantee behind the switch: it applies to every bootstrap mint site, present
   *   and future. Nothing is inserted when either refusal fires.
   */
  async createToken(urlKey, options = {}) {
    const grants = options.grants;
    if (grants !== undefined && !Array.isArray(grants)) {
      throw new Error(
        'createToken refuses grants: grants must be an array; mint grant-bearing ' +
        'tokens through mintGrantBootstrap (LIN-3129)'
      );
    }
    if (Array.isArray(grants) && grants.length > 0) {
      throw new Error(
        'createToken refuses grants: grant-bearing proxy tokens may only be minted ' +
        'by mintGrantBootstrap (LIN-3129)'
      );
    }
    return this.#mint(urlKey, {
      ...options,
      grants: [],
      parentTokenId: null,
      workspaceId: typeof options.workspaceId === 'string' && options.workspaceId
        ? options.workspaceId
        : null,
      lifetimeProfile: null,
      ...originOf(options)
    });
  }

  /**
   * Late-binds the owner-check seam used by `mintGrantBootstrap` (LIN-3129 P1).
   * `proxyTokenStore` is constructed (server.js:401) before the account and
   * workspace stores it composes, so the seam cannot be passed at construction;
   * it is injected once those exist. Unwired, or set to a non-function, the grant
   * mint fails closed with OWNER_CHECK_UNAVAILABLE.
   *
   * @param {Function} fn - `async ({ workspaceId, accountId }) =>
   *   { status: 'owner' | 'not-owner' | 'no-owner' }` (throws → unavailable)
   */
  setOwnerCheck(fn) {
    this.#ownerCheck = typeof fn === 'function' ? fn : null;
  }

  /**
   * Mint an owner-checked, grant-bearing runner bootstrap (LIN-3129 step 3;
   * decision lin3059-credential-boundary-j1-j4). Called by the runner-copy mint
   * in `routes/proxy-tokens-admin.js` and by `lib/proxy-preamble.js`. Fixed
   * `scope: 'readWrite'`, `kind: 'bootstrap'`; `createdBy` and
   * `workspaceId` are the owner's.
   *
   * LIN-3132: the bootstrap lifetime comes from a NAME in the closed
   * `LIFETIME_PROFILES` table (`profile`, default `'runner'`), whose name is
   * stamped on the document as `lifetimeProfile` so the exchange can derive the
   * working TTL without any caller input. An unknown/missing profile resolves to
   * `runner` (the tighter values). There is NO `ttl` argument: a call site may
   * pick a named profile but can never extend a lifetime directly.
   *
   * The grants are validated against GRANTS here and stamped verbatim. The
   * owner check runs through the `setOwnerCheck` seam and, when the seam is
   * unwired, throws, or answers anything unrecognised, the mint fails closed —
   * there is no path that mints a grant without a positive owner verdict.
   *
   * Refusals carry a stable `code`/`status`/`retryable` on the thrown error
   * (see grantRefusal) so a later route maps them per P5:
   *   - no `ownerAccountId`              → 503 GRANT_OWNERLESS (no compat lane)
   *   - grants empty / non-array / unknown → 400 INVALID_GRANTS
   *   - seam unwired / throws / corrupt  → 503 OWNER_CHECK_UNAVAILABLE (retryable)
   *   - workspace has no owner edge      → 409 WORKSPACE_OWNER_UNSET
   *   - another account owns it          → 403 GRANT_OWNER_ONLY (never names the owner)
   *
   * @param {Object} args
   * @param {string} args.urlKey
   * @param {string} args.workspaceId
   * @param {string} args.ownerAccountId
   * @param {Array} args.grants - non-empty subset of GRANTS
   * @param {string} [args.label]
   * @param {'runner'|'worker'} [args.profile='runner'] - a name in LIFETIME_PROFILES
   * @param {string} [args.writes] - LIN-4468: the stage's write allowance, stamped as createToken does
   * @param {string} [args.writesTarget] - LIN-4468: the one ticket a restricted stamp may write to
   * @returns {Promise<Object>} the `#mint` result plus `grants`, `workspaceId`
   *   and the resolved `lifetimeProfile`
   */
  async mintGrantBootstrap(args = {}) {
    const { urlKey, workspaceId, ownerAccountId, grants, label, profile = 'runner', writes = null, writesTarget = null } = args;
    if (!ownerAccountId) {
      throw grantRefusal('GRANT_OWNERLESS', 503, false);
    }

    if (!Array.isArray(grants) || grants.length === 0
      || grants.some(grant => !GRANTS.includes(grant))) {
      throw grantRefusal('INVALID_GRANTS', 400, false);
    }

    const ownerCheck = this.#ownerCheck;
    if (typeof ownerCheck !== 'function') {
      throw grantRefusal('OWNER_CHECK_UNAVAILABLE', 503, true);
    }

    // LIN-3673: the verdict-to-code mapping is `resolveOwnerMintRefusal`'s (one
    // map for every owner-gated mint). The seam is called exactly once, here, and
    // a throw (seam, or a status getter, LIN-3655) is logged by the hook and is
    // the coded 503. An unrecognised answer is the same 503 with no log.
    const refusal = await resolveOwnerMintRefusal({
      ownerCheck,
      workspaceId,
      accountId: ownerAccountId,
      subject: 'a grant-bearing bootstrap',
      onOwnerCheckThrew: (err) => console.error('Owner check failed during grant mint:', err?.message || err)
    });
    if (refusal) {
      // Deliberately never names the actual owner (P5): the caller learns only
      // that it is not them.
      throw grantRefusal(refusal.code, refusal.status, refusal.retryable);
    }

    // LIN-3132: resolve the named profile from the closed table (unknown/missing
    // → runner) and take BOTH the bootstrap TTL and the stamped name from it.
    // No `ttl` flows in from the caller.
    const lifetimeProfile = resolveLifetimeProfile(profile);
    const lifetime = LIFETIME_PROFILES[lifetimeProfile];

    const minted = await this.#mint(urlKey, {
      kind: 'bootstrap',
      scope: READ_WRITE,
      ttl: lifetime.bootstrapTtlSeconds,
      lifetimeProfile,
      createdBy: ownerAccountId,
      grants,
      label,
      workspaceId,
      writes,
      writesTarget,
      // LIN-4492: a dispatch bootstrap names its run; a person's grant (the owner's runner or agent copy)
      // is `personMint` and acts as the owner.
      ...originOf({ ...args, createdBy: ownerAccountId })
    });

    return { ...minted, grants: grants.slice(), workspaceId, lifetimeProfile };
  }

  /**
   * Exchanges a single-use bootstrap token for a fresh standard (multi-use)
   * working token in the same workspace and scope (LIN-376; grant semantics
   * LIN-3129 step 4).
   *
   * The bootstrap is atomically consumed (reusing the single-use consume path), so
   * a leaked handoff that already ran leaves only a spent credential. The returned
   * working token is what the agent uses for every subsequent call; it exists only
   * in this response, never in the durable prompt/queue/log.
   *
   * LIN-3129 adds the grant rules:
   *  - grants are copied VERBATIM from the bootstrap and never added; any
   *    `options.grants` a caller passes is ignored;
   *  - a grant-bearing working token's TTL comes ONLY from the profile STAMPED
   *    on the bootstrap (LIN-3132): `LIFETIME_PROFILES[
   *    resolveLifetimeProfile(doc.lifetimeProfile)].workingTtlSeconds`. An
   *    unknown/missing profile resolves to `runner` (24h), so neither the route's
   *    WORKING_TOKEN_TTL_SECONDS nor any caller `ttl` can extend it. Grant-less
   *    exchanges keep today's TTL behaviour exactly;
   *  - for a grant-bearing document the owner is RE-CHECKED after the atomic
   *    consume, through the same seam `mintGrantBootstrap` uses. Any failure
   *    (not-owner/no-owner/throw/unwired/corrupt) spends the bootstrap and
   *    returns null, so the caller copies again. Grant-less exchanges never touch
   *    the seam;
   *  - lineage (`parentTokenId` = the bootstrap's id, `workspaceId` copied from
   *    it) is recorded on every exchanged token, uniformly;
   *  - after insert the bootstrap is re-read: if it was revoked meanwhile, the
   *    just-minted working token is deleted and null is returned (revoke race).
   *    LIN-4689 made this uniform: a Copy's lineage revokes like a runner's, so a
   *    revoke landing mid-exchange must not leave a working token behind either.
   *
   * LIN-4689 adds the exchange stamp and retention:
   *  - the atomic consume stamps the copy with `exchangedAt` and `exchangedFrom`
   *    (`options.address`, the route's `req.ip`), and the working token is minted
   *    with the same two fields;
   *  - the spent copy's `expiresAt` is raised to the working token's, so the copy
   *    row lives as long as its lineage (revoke by the copy's id, and a replay's
   *    attribution, find it at any time). Best-effort: a failure is logged and
   *    the exchange still succeeds, because the absent-root branch of
   *    `revokeToken` revokes the lineage without the copy row anyway.
   *
   * Returns null when the presented token is missing, not a bootstrap, already
   * consumed, expired, owner-recheck-failed, or lost to the revoke race — the
   * caller maps that to a 401. LIN-3699: a store failure BEFORE the bootstrap is
   * consumed throws (the route answers a retryable 503; the bootstrap is still
   * live, so a retry can succeed). A failure AFTER the consume still returns null.
   * `exchangeBootstrapTokenWithReason` is the same exchange with the reason.
   *
   * @param {string} token - Plain text bootstrap token
   * @param {Object} [options] - Working-token options
   * @param {string} [options.address] - LIN-4689: the caller's address, stored on copy and working token
   * @param {string} [options.label] - Label for the minted working token; defaults to the
   *   bootstrap's own label (`doc.label`, e.g. 'dispatch-bootstrap'/'refire-broker'/etc.) so the
   *   per-site lane survives the exchange, falling back to 'exchanged' only when the bootstrap
   *   itself carries no label (LIN-1587 R1)
   * @param {number} [options.ttl] - Working-token TTL in seconds (IGNORED for a grant-bearing doc)
   * @param {Array} [options.grants] - IGNORED; grants are copied from the bootstrap only
   * @returns {Promise<Object|null>} mint result (+ urlKey) for the working token, or null
   */
  async exchangeBootstrapToken(token, options = {}) {
    const { working } = await this.exchangeBootstrapTokenWithReason(token, options);
    return working;
  }

  /**
   * LIN-4689: `exchangeBootstrapToken`, saying why it refused. Same exchange, same
   * throw-before-consume contract (LIN-3699); the route calls this one so it can log
   * a failed exchange where it belongs.
   *
   * @param {string} token - Plain text bootstrap token
   * @param {Object} [options] - as `exchangeBootstrapToken`
   * @returns {Promise<{working: Object|null, refusal: string|null, copy: ({tokenId: string, urlKey: string, label: string}|null), tokenHashPrefix: string|null}>}
   *   `working` is the mint result (+ urlKey) or null. `refusal` is null on success,
   *   one of `exchangeRefusalOf`'s reasons for a token refused before the consume, or
   *   `not_issued` when the consume ran but no working token came out (owner
   *   re-check, revoke race, a later failure: each already logs its own line).
   *   `copy` names the stored row whenever one was found (never its hash), and
   *   `tokenHashPrefix` is the first 8 hex characters of the presented token's hash,
   *   for an unknown token's server log line. Neither ever carries the token.
   */
  async exchangeBootstrapTokenWithReason(token, options = {}) {
    if (!token) {
      return { working: null, refusal: 'unknown', copy: null, tokenHashPrefix: null };
    }

    // LIN-3699: flips once the atomic consume below has resolved; the catch uses
    // it to tell a retryable pre-consume failure from a spent bootstrap.
    let consumed = false;
    let copy = null;
    let tokenHashPrefix = null;
    const notIssued = () => ({ working: null, refusal: 'not_issued', copy, tokenHashPrefix });
    try {
      const tokenHash = this._hashToken(token);
      tokenHashPrefix = tokenHash.slice(0, 8);
      const now = new Date();

      const doc = await this.collection.findOne({ tokenHash });
      if (doc) copy = { tokenId: doc._id, urlKey: doc.urlKey, label: doc.label || null };
      // Only an unspent, unexpired bootstrap is exchangeable (`exchangeRefusalOf`).
      const refusal = exchangeRefusalOf(doc, now);
      if (refusal) return { working: null, refusal, copy, tokenHashPrefix };

      // LIN-3129: grants are copied, never added. `options.grants` is ignored.
      const grants = Array.isArray(doc.grants) ? doc.grants.slice() : [];
      const grantBearer = grants.length > 0;
      // LIN-4689: the exchange stamp, on the copy (here) and the working token (its mint).
      const exchangedFrom = exchangeAddressOf(options.address);

      // Atomic consume: only the first concurrent exchange wins.
      const result = await this.collection.updateOne(
        { _id: doc._id, consumed: false },
        { $set: { consumed: true, lastUsedAt: now, exchangedAt: now, exchangedFrom } }
      );
      consumed = true;
      if (!result.modifiedCount && !result.matchedCount) {
        // Lost the race to a concurrent exchange: the copy is spent.
        return { working: null, refusal: 'already_exchanged', copy, tokenHashPrefix };
      }

      // LIN-3129 A5: for a GRANT-BEARING bootstrap, re-check the owner AFTER the
      // atomic consume. Any answer other than `owner` — not-owner, no-owner, a
      // throw, an unwired seam or a corrupt answer — spends the bootstrap and
      // returns null (the route answers its generic 401). This is deliberate:
      // never leave a live grant-bearing working token whose owner could not be
      // confirmed. Grant-less exchanges skip this entirely, so today's behaviour
      // (including an unwired seam) is untouched.
      if (grantBearer && !(await this.#ownerStillOwns(doc))) {
        console.warn(
          `Exchange owner re-check failed for grant-bearing bootstrap ` +
          `(urlKey=${doc.urlKey} label=${doc.label}): bootstrap spent; copy again (LIN-3129)`
        );
        return notIssued();
      }

      // LIN-1448 — the inheritance step. `createdBy: doc.createdBy || null` below
      // is where an ownerless bootstrap becomes an ownerless WORKING token, which
      // is dead on arrival at every workspace-scoped verb (LIN-1366's null-owner
      // guard) while still returning 200 on the few that resolve no workspace.
      // That silent propagation is how two bad mints halted four autopilot trees
      // on 2026-07-25 (LIN-1576).
      //
      // The exchange still succeeds on purpose: while the LIN-1447 compat lane is
      // on, ownerless tokens are a supported population, and refusing here would
      // strand the host runner mid-flight rather than at a mint it could retry.
      // Prevention lives at the MINT (lib/proxy-preamble.js's provisionBootstrapToken
      // and the broker-token lane in routes/dispatch.js, both gated on
      // DISPATCH_OWNERLESS_BROKER_COMPAT); what belongs here is the breadcrumb.
      // Workspace slug only — never token bytes, never the owner id.
      if (!doc.createdBy) {
        console.warn(
          `Exchanging a bootstrap with no owner (urlKey=${doc.urlKey} label=${doc.label}): ` +
          `the working token inherits the missing owner and cannot resolve a workspace ` +
          `credential (LIN-1448)`
        );
      }

      // Mint the working token: same workspace + scope, multi-use, standard kind.
      // Grants are copied verbatim; lineage is recorded uniformly. A grant-bearing
      // working token's TTL comes ONLY from the profile stamped on the bootstrap
      // (LIN-3132: an unknown/missing profile resolves to runner at 24h, and no
      // caller- or route-supplied `ttl` can extend it — that argument is ignored
      // on this branch). A grant-less exchange keeps the route's TTL — or the
      // store default — exactly as before.
      const lifetimeProfile = resolveLifetimeProfile(doc.lifetimeProfile);
      const workingTtlSeconds = LIFETIME_PROFILES[lifetimeProfile].workingTtlSeconds;
      const minted = await this.#mint(doc.urlKey, {
        label: options.label || doc.label || 'exchanged',
        scope: doc.scope,
        kind: 'standard',
        singleUse: false,
        createdBy: doc.createdBy || null,
        grants,
        parentTokenId: doc._id,
        workspaceId: doc.workspaceId || null,
        // LIN-4468: the write allowance is copied, never widened: the working token takes the bootstrap's stamp.
        writes: doc.writes ?? null,
        writesTarget: doc.writesTarget ?? null,
        // LIN-4492: the origin and run are copied verbatim, never widened: the working token is what the agent holds.
        origin: doc.origin ?? null,
        // LIN-4624: read through the alias helper, so a bootstrap stored under either name hands its pass on.
        passId: (doc?.passId || null),
        // LIN-4689: the same stamp the copy took at the consume.
        exchangedAt: now,
        exchangedFrom,
        ...(grantBearer
          ? { ttl: workingTtlSeconds }
          : (Object.prototype.hasOwnProperty.call(options, 'ttl') ? { ttl: options.ttl } : {}))
      });

      // Revoke race (LIN-3129; every lineage since LIN-4689). The bootstrap may
      // have been revoked between the atomic consume and here; re-read it, and if
      // it is gone the working token we just inserted must not outlive it —
      // delete it and fail closed. A revoke after this read finds the working
      // token as the bootstrap's child and deletes it there. The bootstrap is
      // unexpired at the consume and `cleanup()` keeps consumed bootstraps until
      // they expire, so only a revoke (or an expiry landing in these few
      // milliseconds) can remove it here.
      const bootstrapStillPresent = await this.collection.findOne({ _id: doc._id });
      if (!bootstrapStillPresent) {
        await this.collection.deleteOne({ _id: minted.tokenId });
        console.warn(
          `Exchange lost the revoke race for bootstrap (urlKey=${doc.urlKey}): ` +
          `working token discarded (LIN-3129)`
        );
        return notIssued();
      }

      // LIN-4689 retention: the spent copy lives as long as its working token.
      await this.#retainSpentCopy(doc, minted.expiresAt);

      return { working: { ...minted, urlKey: doc.urlKey }, refusal: null, copy, tokenHashPrefix };
    } catch (err) {
      console.error('Error exchanging bootstrap proxy token:', err);
      // LIN-3699: before the consume a failure leaves the bootstrap live, so a
      // retry can succeed: rethrow and the route answers a retryable 503. After
      // it the bootstrap is spent (the mint, the revoke-race read and the delete
      // all run later), a retry certainly 401s, and "mint a new one" is the
      // right remedy: keep returning null. No working token is returned either way.
      if (!consumed) throw err;
      return notIssued();
    }
  }

  /**
   * LIN-4689: raise a spent copy's `expiresAt` to its working token's, so the copy
   * row is not cleaned up while its lineage lives (`cleanup()` then removes both at
   * the same expiry). Never lowers an expiry; a working token with no expiry leaves
   * the copy's own. Best-effort: a failure is logged, never thrown, because the
   * exchange has already handed out a working token and the lineage revoke does
   * not need the copy row (the absent-root branch of `revokeToken`).
   *
   * @param {Object} doc - the copy's row as read before the consume
   * @param {string|Date|null} workingExpiresAt
   */
  async #retainSpentCopy(doc, workingExpiresAt) {
    if (!workingExpiresAt) return;
    const until = new Date(workingExpiresAt);
    if (!Number.isFinite(until.getTime())) return;
    if (doc.expiresAt && new Date(doc.expiresAt) >= until) return;
    try {
      await this.collection.updateOne({ _id: doc._id }, { $set: { expiresAt: until } });
    } catch (err) {
      console.error(`Could not retain the spent copy (urlKey=${doc.urlKey}): ${err?.message || err} (LIN-4689)`);
    }
  }

  /**
   * LIN-3129: run the owner-check seam for a bootstrap document and answer true
   * only on an explicit `owner` verdict. Every other outcome — unwired seam,
   * throw, corrupt/unknown answer, not-owner, no-owner — is false, so the caller
   * fails closed.
   *
   * @param {Object} doc - the bootstrap document
   * @returns {Promise<boolean>}
   */
  async #ownerStillOwns(doc) {
    const ownerCheck = this.#ownerCheck;
    if (typeof ownerCheck !== 'function') return false;
    // LIN-3673: one total call for the seam and the answer read; a throw is
    // logged here and still answers false.
    const { status, threw, error } = await readOwnerSeamStatus(
      () => ownerCheck({ workspaceId: doc.workspaceId, accountId: doc.createdBy })
    );
    if (threw) {
      console.error('Owner re-check failed during exchange:', error?.message || error);
      return false;
    }
    return status === 'owner';
  }

  /**
   * LIN-3421: deletes the tokens the named accounts minted for a workspace, used
   * when one of them removes that workspace. Only `createdBy` matches; another
   * account's tokens for the same key survive (never `clear`, which deletes every
   * account's). Grant-bearing rows (the runner lineage: bootstraps AND exchanged
   * working tokens both carry the owner's `createdBy`) go only with
   * `includeGrantBearing: true`, which the caller sets only when the removing
   * account owns the workspace (LIN-3409's owner-only rule). Deleted by `_id` in
   * JS rather than an array predicate (see `revokeToken`).
   *
   * @param {string} urlKey
   * @param {string[]} accountIds - the removing account's ids (canonical + alias)
   * @param {{includeGrantBearing?: boolean}} [options]
   * @returns {Promise<number>} rows deleted
   */
  async revokeByCreator(urlKey, accountIds, { includeGrantBearing = false } = {}) {
    const ids = (accountIds || []).filter(Boolean);
    if (!urlKey || ids.length === 0) return 0;
    let deleted = 0;
    for (const id of ids) {
      const rows = await this.collection.find({ urlKey, createdBy: id }).toArray();
      for (const row of rows) {
        if (carriesGrants(row) && !includeGrantBearing) continue;
        const r = await this.collection.deleteOne({ _id: row._id, urlKey });
        deleted += r.deletedCount || 0;
      }
    }
    return deleted;
  }

  /**
   * Validates a token and returns the associated workspace info.
   * Updates lastUsedAt timestamp on successful validation, unless `touch` is
   * false (LIN-3647: heartbeat routes). `touch: false` skips ONLY the
   * non-single-use recency write: the single-use consume below still stamps
   * lastUsedAt, because `cleanup()` prunes consumed single-use rows by that field.
   * For single-use tokens, marks as consumed after first validation.
   *
   * @param {string} token - Plain text token to validate
   * @param {{touch?: boolean}} [options] - `touch: false` skips the recency write; default true
   * @returns {Promise<Object|null>} Token info if valid, null when the token is
   *   rejected (unknown, bootstrap, expired, consumed). A STORE failure throws
   *   (LIN-3699) so the route answers a retryable 503, not a 401.
   */
  async validateToken(token, { touch = true } = {}) {
    if (!token) {
      return null;
    }

    try {
      const tokenHash = this._hashToken(token);
      const now = new Date();

      // For single-use tokens, use atomic findOneAndUpdate to prevent race conditions.
      // The query includes { consumed: false } so only the first concurrent request wins.
      const doc = await this.collection.findOne({ tokenHash });

      if (!doc) {
        return null;
      }

      // Bootstrap, expired, consumed: the one rule, `rejectionOf`. It runs before
      // the consume path so presenting a bootstrap here does not burn it (LIN-376).
      if (rejectionOf(doc, now)) {
        return null;
      }

      if (doc.singleUse) {
        // Atomic consume: only succeeds if consumed is still false.
        // This prevents race conditions where two concurrent requests
        // both pass the check above.
        const result = await this.collection.updateOne(
          { _id: doc._id, consumed: false },
          { $set: { consumed: true, lastUsedAt: now } }
        );
        // If no document was modified, another request consumed it first
        if (!result.modifiedCount && !result.matchedCount) {
          return null;
        }
      } else if (touch) {
        // Non-single-use: fire-and-forget update of lastUsedAt
        this.collection.updateOne(
          { _id: doc._id },
          { $set: { lastUsedAt: now } }
        ).catch(err => {
          console.error('Error updating proxy token lastUsedAt:', err);
        });
      }

      return {
        tokenId: doc._id,
        urlKey: doc.urlKey,
        label: doc.label,
        scope: doc.scope,
        singleUse: doc.singleUse,
        createdBy: doc.createdBy || null,
        // LIN-3129: grants, additively. An OWNERLESS document NEVER carries
        // authority, even if the stored row somehow holds a non-empty grants
        // array — `createdBy: null` zeroes it so no reader can treat a
        // foreign/legacy row as holding a grant.
        grants: doc.createdBy && Array.isArray(doc.grants) ? doc.grants.slice() : [],
        // LIN-3136 (Finding A): the workspace this token was owner-checked in,
        // additively. `mintGrantBootstrap` stores it and the exchange copies it,
        // so a grant-bearing token always carries it; M1's declared kickoff mint
        // re-runs the owner check in that same workspace. `null` when absent (a
        // grant-less or legacy row) — a declared mint then fails closed.
        workspaceId: doc.workspaceId || null,
        // LIN-4468: the write allowance and its one ticket, `null` when unstamped (unrestricted).
        writes: doc.writes ?? null,
        writesTarget: doc.writesTarget ?? null,
        // LIN-4492: who minted the credential and for which run (null when unclassified: the records refusal).
        origin: doc.origin ?? null,
        // The pass a dispatch credential was minted for (`passId`; `null` on any other credential).
        passId: doc.passId || null
      };
    } catch (err) {
      // LIN-3699: log and rethrow; `null` keeps meaning "rejected". Before this a
      // store blip came back as 401 `retryable:false`, which the runner kit reads
      // as "the credential is dead, end the session". A throw from the single-use
      // consume write is ambiguous, but a retry still ends in a true answer (200,
      // or a 401 consumed).
      console.error('Error validating proxy token:', err);
      throw err;
    }
  }

  /**
   * Read-only lookup of WHY a token would be rejected by `validateToken`, for a
   * caller that has already seen `validateToken` return null and wants to say
   * more than that (LIN-1938 S2). Never mutates: no `lastUsedAt`/`consumed`
   * write, unlike `validateToken`'s own consume path.
   *
   * Field names are deliberately distinct from `lib/credential-diagnostics.js`'s
   * `expiryKind`/`msUntilExpiry` — those model the PROVIDER credential; this
   * describes the caller's own proxy-token bearer, a different concept.
   *
   * @param {string} token - Plain text token to describe
   * @returns {Promise<{state: 'bootstrap_only'|'expired'|'consumed', expiresAt: (string|null), urlKey: string}|null>}
   *   `null` when the bearer is not a recognized token at all (nothing to describe).
   */
  async describeRejectionCause(token) {
    if (!token) {
      return null;
    }

    try {
      const tokenHash = this._hashToken(token);
      const doc = await this.collection.findOne({ tokenHash });
      if (!doc) {
        return null;
      }

      const now = new Date();
      const expiresAt = doc.expiresAt?.toISOString?.() || doc.expiresAt || null;

      // The same rule validateToken applies (`rejectionOf`), so the reason
      // given can never disagree with the rejection.
      const state = rejectionOf(doc, now);
      return state ? { state, expiresAt, urlKey: doc.urlKey } : null;
    } catch (err) {
      console.error('Error describing proxy token rejection cause:', err);
      return null;
    }
  }

  /**
   * Lists all tokens for a workspace.
   * Returns metadata only - never the token hash.
   *
   * LIN-4690: a row's exchange stamp (LIN-4689) rides the read, sparse as stored.
   * `exchangedAt` goes to every reader. `exchangedFrom`, the first pick-up's
   * address, goes ONLY to the row's creator: it is set when `viewerAccountId` is
   * the row's `createdBy`, and the key is absent otherwise (not blanked), so a
   * read naming no viewer never carries an address. This is the creator-only
   * rule's one enforcement point: GET .../api/proxy/tokens and the Settings key
   * list both answer any member, and both pass the signed-in account here.
   * Creator-only means exactly that: the workspace owner does not see a member's
   * address. The account id is compared here and never returned (`hasOwner`).
   *
   * @param {string} urlKey - Workspace URL key
   * @param {{viewerAccountId?: (string|null)}} [options]
   * @returns {Promise<Array>} Array of token metadata objects
   */
  async listTokens(urlKey, { viewerAccountId = null } = {}) {
    if (!urlKey) {
      return [];
    }

    try {
      const docs = await this.collection.find({ urlKey }).toArray();

      docs.sort((a, b) => {
        const aTime = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
        const bTime = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
        return bTime - aTime;
      });

      return docs.map(doc => ({
        tokenId: doc._id,
        label: doc.label,
        scope: doc.scope,
        kind: doc.kind || 'standard',
        singleUse: doc.singleUse,
        consumed: doc.consumed,
        createdAt: doc.createdAt?.toISOString?.() || doc.createdAt,
        lastUsedAt: doc.lastUsedAt?.toISOString?.() || doc.lastUsedAt,
        expiresAt: doc.expiresAt?.toISOString?.() || doc.expiresAt,
        // LIN-1586, byte-mirroring DispatchTokenStore.listTokens (LIN-1448): a
        // VERDICT, never the owning account id — listTokens is a metadata-only
        // surface. An ownerless token is what workspace-token selection reports
        // as `token_ownerless`, so "which of my tokens are ownerless?" has to be
        // answerable from the same list the operator is already looking at.
        hasOwner: !!doc.createdBy,
        // LIN-3129: the grant set and the lineage root, so Settings can show a
        // runner credential and revoke its whole lineage.
        grants: Array.isArray(doc.grants) ? doc.grants.slice() : [],
        parentTokenId: doc.parentTokenId || null,
        // LIN-4699: who minted it (LIN-4492 `origin`: 'dispatch' for every Harbour mint, 'person'
        // for a person's, null on a row older than the stamp) and the one ticket it is held to, so
        // Settings can say who made each key and what it is for. Metadata only: no secret, no run id.
        origin: doc.origin || null,
        writesTarget: doc.writesTarget || null,
        ...(doc.exchangedAt ? { exchangedAt: doc.exchangedAt?.toISOString?.() || doc.exchangedAt } : {}),
        ...(doc.exchangedFrom && viewerAccountId && doc.createdBy === viewerAccountId
          ? { exchangedFrom: doc.exchangedFrom }
          : {})
      }));
    } catch (err) {
      console.error('Error listing proxy tokens:', err);
      return [];
    }
  }

  /**
   * The hashes of every token the proxy limiter may treat as already proven at
   * boot (LIN-4656): those `validateToken` would accept (`rejectionOf` is null)
   * AND that stay valid after use, so every single-use row is dropped too, which
   * a single request spends. A revoked token has no row. Most recently used first
   * (`lastUsedAt`, else `createdAt`), at most `limit`. Read-only; a store failure
   * throws, so the boot caller can log it.
   *
   * @param {{limit?: number, now?: Date}} [options]
   * @returns {Promise<string[]>}
   */
  async listReusableTokenHashes({ limit = Infinity, now = new Date() } = {}) {
    const docs = await this.collection
      .find({}, { projection: { _id: 0, tokenHash: 1, kind: 1, expiresAt: 1, singleUse: 1, lastUsedAt: 1, createdAt: 1 } })
      .toArray();
    const at = (d) => {
      const t = new Date(d.lastUsedAt || d.createdAt || 0).getTime();
      return Number.isFinite(t) ? t : 0;
    };
    return docs
      .filter(d => typeof d.tokenHash === 'string' && d.tokenHash
        && !rejectionOf(d, now)
        && !d.singleUse)
      .sort((a, b) => at(b) - at(a))
      .slice(0, limit)
      .map(d => d.tokenHash);
  }

  /**
   * Holder projection (LIN-3381): `{urlKey, createdBy, createdAt, workspaceId}`
   * only, never `tokenHash`. Without a `urlKey`, every token. Never throws by
   * default (`[]` on failure); with `{strict: true}` (LIN-3382) the error is
   * logged and rethrown.
   *
   * @param {string} [urlKey]
   * @param {{strict?: boolean}} [options]
   * @returns {Promise<Object[]>}
   */
  async listHolderRows(urlKey, { strict = false } = {}) {
    try {
      return await this.collection
        .find(urlKey ? { urlKey } : {}, { projection: { _id: 0, urlKey: 1, createdBy: 1, createdAt: 1, workspaceId: 1 } })
        .toArray();
    } catch (err) {
      console.error('Error listing proxy token holders:', err);
      if (strict) throw err;
      return [];
    }
  }

  /**
   * Revokes (deletes) a token's whole lineage: the bootstrap it came from and every
   * working token exchanged from that bootstrap. One rule for every token since
   * LIN-4689 (LIN-3129 step 5 / LIN-3059 P3c wrote it for grant-bearing rows only,
   * and a revoked Copy left its working token alive).
   *
   * The root is `doc.parentTokenId || doc._id`; the lineage is the root's row and
   * every row whose `parentTokenId` is the root, in this workspace. Revoking by the
   * copy's id or by the working token's id therefore removes the same rows.
   *
   * A2: when the named id has no row (a bootstrap cleaned up before LIN-4689 kept
   * spent copies, or one idle-pruned), every row whose `parentTokenId` names it is
   * still removed, grant-less too; nothing matching stays false.
   *
   * Who may revoke (LIN-3409): when any row in the lineage carries grants, only the
   * workspace owner, checked before the first delete; a refusal THROWS
   * (`err.runnerOwnerRefusal`) and a missing requester fails closed. A lineage with
   * no grant-bearing row stays revocable by any member, as before.
   *
   * Find-then-delete-by-id (a partial/portable subset), not an `$or` or array query
   * operator, because the repo's MangoDB and the test doubles do not universally
   * honour them. Stays urlKey-scoped; lineage never crosses workspaces. Returns true
   * iff at least one document was deleted.
   *
   * @param {string} urlKey - Workspace URL key (for verification)
   * @param {string} tokenId - Token ID to revoke (a bootstrap or a working token)
   * @param {Object} [requester] - LIN-3409: `{ workspaceId, accountId }` of the
   *   session revoking; read only when the lineage carries grants
   * @returns {Promise<boolean>} True if any token in the lineage was revoked
   * @throws {Error} tagged `runnerOwnerRefusal` when the requester may not revoke
   */
  async revokeToken(urlKey, tokenId, { workspaceId, accountId } = {}) {
    if (!urlKey || !tokenId) {
      return false;
    }

    try {
      const doc = await this.collection.findOne({ _id: tokenId, urlKey });
      const root = doc ? lineageRootOf(doc) : tokenId;
      const rootRow = doc && doc._id === root ? doc : await this.collection.findOne({ _id: root, urlKey });
      const children = await this.collection.find({ urlKey, parentTokenId: root }).toArray();
      // Only rows of this workspace that belong to this lineage, each once.
      const lineage = new Map();
      for (const row of [rootRow, doc, ...children]) {
        if (row && row.urlKey === urlKey && (row._id === root || row.parentTokenId === root)) {
          lineage.set(row._id, row);
        }
      }
      if (lineage.size === 0) return false;

      // LIN-3409: deleting a lineage that carries grants is the owner's alone.
      // Checked before the first delete; the refusal escapes the catch below.
      if ([...lineage.values()].some(carriesGrants)) {
        await this.#assertRunnerOwner(workspaceId, accountId);
      }

      let deleted = 0;
      for (const id of lineage.keys()) {
        const r = await this.collection.deleteOne({ _id: id, urlKey });
        deleted += r.deletedCount || 0;
      }
      return deleted > 0;
    } catch (err) {
      // LIN-3409: an owner refusal is the one error that must NOT be swallowed
      // into `false` (the route would answer 404 and hide the refusal).
      if (err?.runnerOwnerRefusal === true) throw err;
      console.error('Error revoking proxy token:', err);
      return false;
    }
  }

  /**
   * LIN-3409: the runner-owner check for revoking a grant-bearing credential
   * lineage. Same seam and same resolver as `mintGrantBootstrap` and the
   * session-side runner gate (no second checker); fails closed on a missing
   * requester, an unwired or throwing seam, and an ownerless workspace.
   * Throws an Error tagged `runnerOwnerRefusal` carrying
   * `{code, status, category, retryable}`; resolves when the requester owns.
   */
  async #assertRunnerOwner(workspaceId, accountId) {
    const refusal = await resolveOwnerMintRefusal({
      ownerCheck: this.#ownerCheck,
      workspaceId,
      accountId,
      ownerOnlyCode: 'RUNNER_OWNER_ONLY'
    });
    if (!refusal) return;
    const err = new Error(refusal.error);
    err.code = refusal.code;
    err.status = refusal.status;
    err.category = refusal.category;
    err.retryable = refusal.retryable;
    err.runnerOwnerRefusal = true;
    throw err;
  }

  /**
   * Counts tokens for a workspace.
   *
   * @param {string} urlKey - Workspace URL key
   * @returns {Promise<number>} Number of tokens
   */
  async countTokens(urlKey) {
    if (!urlKey) {
      return 0;
    }

    try {
      const docs = await this.collection.find({ urlKey }).toArray();
      return docs.length;
    } catch (err) {
      console.error('Error counting proxy tokens:', err);
      return 0;
    }
  }

  /**
   * Clears all tokens for a workspace (used in tests).
   *
   * @param {string} urlKey - Workspace URL key
   * @returns {Promise<number>} Number of tokens removed
   */
  async clear(urlKey) {
    try {
      const result = await this.collection.deleteMany({ urlKey });
      return result.deletedCount || 0;
    } catch (err) {
      console.error('Error clearing proxy tokens:', err);
      return 0;
    }
  }

  /**
   * Removes expired tokens, consumed single-use tokens used more than 24h ago
   * (except a spent bootstrap, kept until its own expiry, which the exchange set
   * to its working token's: LIN-4689), and long-idle tokens.
   *
   * @returns {Promise<number>} Number of tokens removed
   */
  async cleanup() {
    try {
      const now = new Date();
      // Remove expired tokens
      const expiredResult = await this.collection.deleteMany({
        expiresAt: { $lt: now, $ne: null }
      });
      // Remove consumed single-use tokens used more than 24 hours ago, except a
      // spent bootstrap (LIN-4689): the exchange raised its expiry to its working
      // token's, and it stays until then, so revoking by the copy's id and a
      // replay's attribution find it for the lineage's whole life. The expired
      // pass above removes it with its working token. Filtered in JS (as the idle
      // pass below) so no `$ne`/`$lt` operator support is assumed.
      const oneDayAgoMs = now.getTime() - 24 * 60 * 60 * 1000;
      const consumedDocs = await this.collection.find({ singleUse: true, consumed: true }).toArray();
      let consumedDeleted = 0;
      for (const doc of consumedDocs) {
        if (doc.kind === 'bootstrap' || !doc.singleUse || !doc.consumed) continue;
        const last = doc.lastUsedAt ? new Date(doc.lastUsedAt).getTime() : null;
        if (last === null || !(last < oneDayAgoMs)) continue;
        const r = await this.collection.deleteOne({ _id: doc._id });
        consumedDeleted += r.deletedCount || 0;
      }

      // Prune long-idle tokens: created a while ago AND never used (or unused
      // for just as long). Guards against accumulation when tokens were
      // created without an explicit TTL (legacy rows) or explicitly with none.
      // Filter entirely in JS so we don't depend on server-side operator
      // support, then delete by _id individually.
      let idleDeleted = 0;
      const idleCutoffMs = now.getTime() - this.idlePruneSeconds * 1000;
      const allDocs = await this.collection.find({}).toArray();
      for (const doc of allDocs) {
        const created = doc.createdAt ? new Date(doc.createdAt).getTime() : null;
        if (created === null || created >= idleCutoffMs) continue;
        const last = doc.lastUsedAt ? new Date(doc.lastUsedAt).getTime() : null;
        if (last !== null && last >= idleCutoffMs) continue;
        const r = await this.collection.deleteOne({ _id: doc._id });
        idleDeleted += r.deletedCount || 0;
      }

      return (expiredResult.deletedCount || 0)
        + consumedDeleted
        + idleDeleted;
    } catch (err) {
      console.error('Error cleaning up proxy tokens:', err);
      return 0;
    }
  }

  /**
   * Hashes a token using SHA-256.
   *
   * @param {string} token - Plain text token
   * @returns {string} Hex-encoded hash
   * @private
   */
  _hashToken(token) {
    return hashHarbourToken(token);
  }
}
