// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Account store: the durable, human-tied account record (LIN-1327, Phase A of
 * LIN-1326). Linear/GitHub/email are login identities ATTACHED to an account,
 * not the account itself — this store is where that distinction becomes real.
 *
 * Schema (one document per account):
 * {
 *   _id:        string,   // accountId — Harbour-minted randomUUID() (routes/workspace.js:85 makes the same move for local workspaces)
 *   identities: [ { provider, scope, credentials } ],   // LIN-562 binding shape (lib/workspace.js), reused verbatim
 *   createdAt:  Date,
 *   updatedAt:  Date
 * }
 *
 * `linkIdentity` returns an explicit result instead of throwing:
 *
 *   - identity already attached to a DIFFERENT account -> `{ ok: false, conflict: { accountId } }`,
 *     no mutation on either side (strict, no auto-merge — LIN-1326 is settled on this).
 *   - identity already attached to THIS account -> idempotent re-link: credentials merge in place.
 *   - identity not attached anywhere -> attached fresh.
 *   - unknown accountId -> `{ ok: false, reason: 'unknown-account' }`.
 *
 * Identity lookup keys on `(provider, scope)` via `$elemMatch`, NOT a dotted-path
 * query (`{'identities.provider': p, 'identities.scope': s}`), which can match
 * `provider` from one array element against `scope` from a different one —
 * producing a false conflict and breaking the "same provider, two scopes, one
 * account" case (one account holding two identities of the same provider).
 *
 * LIN-1338: the write path is NOT the `linkProvider` (lib/workspace.js)
 * find-index/merge/push-or-replace shape any more — that whole-array `$set`
 * was a check-then-write race (two different accounts could both pass the
 * `$elemMatch` pre-check and both commit) AND a lost-update clobber
 * (two different identities linked to the SAME account concurrently could
 * overwrite each other, snapshot-reconstructed from a stale read). The
 * pre-check is retained (it produces the conflict *signal* and is the only
 * thing that's multikey-correct on both MongoDB and MangoDB), but the write
 * itself is now a guarded `$push` (same-account merges go through
 * `arrayFilters` instead of an array rewrite) plus a caught `E11000` against
 * the `accounts_identity_unique` index (lib/db-indexes.js) — the index is
 * the only enforcer of cross-document uniqueness, not a backstop, since this
 * invariant has no single-document atomic expression and transactions are
 * unavailable (standalone CI Mongo, no MangoDB session API).
 *
 * Constructed in server.js. The auth paths write it through `linkIdentity`
 * (`lib/account-session.js`, LIN-1329).
 */

import { randomUUID } from 'crypto';

export class AccountStore {
  /**
   * @param {Object} options
   * @param {Object} options.collection - MongoDB/MangoDB collection instance.
   */
  constructor(options = {}) {
    this.collection = options.collection;
  }

  /**
   * Mint a new, identity-less account.
   * @returns {Promise<Object>} the created account document
   */
  async createAccount() {
    const now = new Date();
    const account = {
      _id: randomUUID(),
      identities: [],
      createdAt: now,
      updatedAt: now
    };
    await this.collection.insertOne(account);
    return account;
  }

  /**
   * Fetch an account by its accountId, or null.
   * @param {string} accountId
   * @returns {Promise<Object|null>}
   */
  async getAccount(accountId) {
    if (!accountId) return null;
    return this.collection.findOne({ _id: accountId });
  }

  /**
   * Find the account (if any) with an identity matching `(provider, scope)`.
   * Uses `$elemMatch` so both fields must match on the SAME array element.
   * @param {string} provider
   * @param {string} scope
   * @returns {Promise<Object|null>}
   */
  async findAccountByIdentity(provider, scope) {
    return this.collection.findOne({
      identities: { $elemMatch: { provider, scope } }
    });
  }

  /**
   * Attach (or re-attach) a `(provider, scope)` identity to an account — the
   * single seam every auth path converges on.
   *
   * @param {string} accountId
   * @param {string} provider
   * @param {string} scope
   * @param {Object} [credentials={}]
   * @param {Object} [identity={}]
   * @param {string|null} [identity.name] - LIN-4493 (John's ruling, link-account): the name the tracker shows this
   *   person (the viewer's display name, the login, the Jira display name). Not a secret; stored on the identity,
   *   refreshed on every sign-in. The people a record can be addressed to are read from it (lib/workspace-people.js).
   * @returns {Promise<{ok: true, account: Object}|{ok: false, conflict: {accountId: string}}|{ok: false, reason: string}>}
   */
  async linkIdentity(accountId, provider, scope, credentials = {}, { name = null } = {}) {
    const account = await this.getAccount(accountId);
    if (!account) return { ok: false, reason: 'unknown-account' };

    const owner = await this.findAccountByIdentity(provider, scope);
    if (owner && owner._id !== accountId) {
      return { ok: false, conflict: { accountId: owner._id } };
    }
    if (owner && owner._id === accountId) {
      return this._mergeIdentity(accountId, provider, scope, credentials, name);
    }

    // No owner yet anywhere (per the pre-check) — push, guarded so an
    // intra-document duplicate (a concurrent call that landed on THIS
    // account between the pre-check and here) can't slip in as a second
    // array element.
    try {
      const { matchedCount } = await this.collection.updateOne(
        { _id: accountId, identities: { $not: { $elemMatch: { provider, scope } } } },
        {
          $push: { identities: { provider, scope, credentials, ...(name ? { name } : {}) } },
          $set: { updatedAt: new Date() }
        }
      );
      if (matchedCount === 0) {
        // Raced onto this same account since the pre-check — merge instead
        // of attempting a second push.
        return this._mergeIdentity(accountId, provider, scope, credentials, name);
      }
    } catch (err) {
      if (err.code !== 11000) throw err;
      // Another account won the race for this identity between the
      // pre-check and this write. The `accounts_identity_unique` index
      // (lib/db-indexes.js) is the only cross-document enforcer of this
      // invariant, so a caught duplicate key IS the primary mechanism here,
      // not a fallback — re-read through the same `$elemMatch` lookup the
      // sequential path uses, so both routes return a byte-identical signal.
      const conflictOwner = await this.findAccountByIdentity(provider, scope);
      if (conflictOwner && conflictOwner._id !== accountId) {
        return { ok: false, conflict: { accountId: conflictOwner._id } };
      }
      return this._mergeIdentity(accountId, provider, scope, credentials);
    }

    return { ok: true, account: await this.getAccount(accountId) };
  }

  /**
   * Delete an account outright. Used to clean up a zero-identity orphan left
   * behind when a mint-then-link race is lost (LIN-1329 `establishAccount`) —
   * never called against an account that has any linked identity.
   * @param {string} accountId
   * @returns {Promise<void>}
   */
  async deleteAccount(accountId) {
    await this.collection.deleteOne({ _id: accountId });
  }

  /**
   * Merge credentials into an identity already attached to this account, in
   * place via `arrayFilters` — never a whole-array rewrite, so a concurrent
   * link of a DIFFERENT identity to the same account can't be clobbered by
   * this write. Last-writer-wins on the credentials of the SAME identity
   * under concurrent re-links, unchanged from prior behaviour and semantically
   * correct (the newest token wins).
   * @param {string} accountId
   * @param {string} provider
   * @param {string} scope
   * @param {Object} credentials
   * @returns {Promise<{ok: true, account: Object}>}
   */
  async _mergeIdentity(accountId, provider, scope, credentials, name = null) {
    const account = await this.getAccount(accountId);
    const existing = (account?.identities || []).find(
      i => i.provider === provider && i.scope === scope
    );
    const merged = { ...(existing?.credentials || {}), ...credentials };
    // LIN-4493: a sign-in that carries the tracker's name refreshes it; one that carries none keeps the stored name.
    const set = { 'identities.$[e].credentials': merged, updatedAt: new Date() };
    if (name) set['identities.$[e].name'] = name;

    await this.collection.updateOne(
      { _id: accountId },
      { $set: set },
      { arrayFilters: [{ 'e.provider': provider, 'e.scope': scope }] }
    );

    return { ok: true, account: await this.getAccount(accountId) };
  }

  /**
   * Merge `mergedId` into `canonicalId` (LIN-2233, L2.2 of the LIN-2231
   * design) — an ALIAS, never a migration:
   *
   *   - Writes `mergedInto: canonicalId` onto the merged account's document.
   *     Permanent and one-way — never reassigned once set. A merge where
   *     EITHER side is already merged is refused here — the merged side
   *     re-pointing elsewhere, and (LIN-2265) the canonical side itself
   *     already being merged away, which would otherwise write a two-node
   *     `mergedInto` CYCLE (chain resolution through `mergedInto` is Ticket
   *     B's `resolveCanonicalAccountId`, not a write concern of this method —
   *     but a cycle is a write-path defect, not something resolution can be
   *     expected to paper over).
   *   - Copies every `accountWorkspaceStore` edge the merged account held
   *     onto the canonical account, with its removal mark (LIN-4700,
   *     `copyEdgesToAccount`) — additive/idempotent, an edge the canonical
   *     account already has is left as it is, and the merged account's own
   *     edges are never removed (audit history stays intact).
   *   - Never touches `identities[]`, `owner-credentials`, or per-account
   *     content stores (saved chats, preferences, north-star, quota) — zero
   *     data migration risk. Callers needing those to resolve through the
   *     canonical account go through Ticket B's chokepoint instead.
   *   - Durably logged via `mergeLogStore` (when supplied) — a merge is rare
   *     and high-consequence, so its record must outlive Railway's rolling
   *     log window, not ride along as a console.log.
   *
   * @param {string} canonicalId - the account that absorbs `mergedId`; stays live in the confirming session
   * @param {string} mergedId - the account being merged in
   * @param {Object} [options]
   * @param {import('./account-workspace-store.js').AccountWorkspaceStore} [options.accountWorkspaceStore] - when supplied, copies the merged account's workspace edges to the survivor, removal marks included (`copyEdgesToAccount`, LIN-4700)
   * @param {import('./account-merge-log.js').AccountMergeLogStore} [options.mergeLogStore] - when supplied, durably logs the merge
   * @returns {Promise<{ok: true, account: Object, alreadyMerged?: true}|{ok: false, reason: string, mergedInto?: string}>}
   */
  async mergeAccounts(canonicalId, mergedId, { accountWorkspaceStore, mergeLogStore } = {}) {
    if (!canonicalId || !mergedId) return { ok: false, reason: 'missing-id' };
    if (canonicalId === mergedId) return { ok: false, reason: 'self-merge' };

    const [canonical, merged] = await Promise.all([
      this.getAccount(canonicalId),
      this.getAccount(mergedId)
    ]);
    if (!canonical) return { ok: false, reason: 'unknown-canonical' };
    if (!merged) return { ok: false, reason: 'unknown-merged' };

    if (canonical.mergedInto) {
      // LIN-2265: refuse merging INTO an account that is itself already
      // merged away. Without this, a later merge in the opposite direction
      // (this `canonicalId` was the `merged` side of an earlier merge) writes
      // `mergedInto` onto the ORIGINAL canonical account too, producing a
      // two-node cycle — both accounts permanently unresolvable
      // (`resolveCanonicalAccountId` throws for both, forever; no unmerge
      // exists to recover). Symmetric to the `merged.mergedInto` guard below.
      return { ok: false, reason: 'canonical-already-merged', mergedInto: canonical.mergedInto };
    }

    if (merged.mergedInto) {
      // Idempotent no-op if this exact merge already happened; refuse (rather
      // than silently re-point) if it was already merged somewhere else —
      // `mergedInto` is permanent once set.
      if (merged.mergedInto === canonicalId) {
        return { ok: true, account: merged, alreadyMerged: true };
      }
      return { ok: false, reason: 'already-merged', mergedInto: merged.mergedInto };
    }

    await this.collection.updateOne(
      { _id: mergedId },
      { $set: { mergedInto: canonicalId, updatedAt: new Date() } }
    );

    // LIN-4700: the edges go across with their removal marks
    // (`copyEdgesToAccount`), never through `bindAccountToWorkspace`, which
    // clears a mark: a workspace removed in the merged account must not come
    // back live on the survivor.
    let workspaceIds = [];
    if (accountWorkspaceStore) {
      workspaceIds = await accountWorkspaceStore.copyEdgesToAccount(mergedId, canonicalId);
    }

    if (mergeLogStore) {
      await mergeLogStore.recordMerge({ canonicalId, mergedId, workspaceIds });
    }

    return { ok: true, account: await this.getAccount(mergedId) };
  }

  /**
   * Resolve `accountId` to its canonical form (LIN-2234, L3 of the LIN-2231
   * design) — the runtime-resolution counterpart to `mergeAccounts`' write.
   * Walks `mergedInto` edges to a fixed point:
   *
   *   - `null`/falsy `accountId` -> `null` immediately, no lookup at all.
   *     This is deliberate, not merely convenient: constraint 2 (null-owner
   *     fail-closed) and the `UNSCOPED` sentinel (a caller-side concept this
   *     store knows nothing about) both depend on canonicalization being a
   *     no-op for a falsy id, never a lookup that could turn `null` into a
   *     real account id.
   *   - A non-merged (or unknown) account resolves to itself — `mergeAccounts`
   *     only ever creates edges FROM the merged side, so "no `mergedInto`
   *     found" is the ordinary terminal case, not an error.
   *   - `mergedInto` may itself point at an account that was LATER merged
   *     again (e.g. X merged into Y, then Y merged into Z) — walked to its
   *     fixed point, not just one hop.
   *   - Depth-capped at `maxDepth`: `mergeAccounts` refuses to create a cycle
   *     through its own write path (merging into an already-merged account is
   *     rejected there), so a cycle here means the data is corrupt, not that
   *     traversal took a wrong turn. Failing loud (throwing) surfaces that in
   *     tests/logs instead of hanging a production request forever.
   *
   * @param {string|null|undefined} accountId
   * @param {number} [maxDepth=8] - safety bound on `mergedInto` hops before this throws
   * @returns {Promise<string|null>}
   */
  async resolveCanonicalAccountId(accountId, maxDepth = 8) {
    if (!accountId) return null;

    let current = accountId;
    const visited = new Set([current]);
    for (let hop = 0; hop < maxDepth; hop++) {
      const account = await this.getAccount(current);
      if (!account || !account.mergedInto) return current;
      if (visited.has(account.mergedInto)) {
        throw new Error(`resolveCanonicalAccountId: cycle detected resolving ${accountId} (mergedInto loops back to ${account.mergedInto})`);
      }
      current = account.mergedInto;
      visited.add(current);
    }
    throw new Error(`resolveCanonicalAccountId: exceeded maxDepth=${maxDepth} resolving ${accountId} — likely a corrupt mergedInto chain`);
  }

  /**
   * Every `email` identity scope visible from `accountId` across the
   * `mergedInto` chain (LIN-1892 S3-3; chain-aware per the S3 review's D2).
   * Canonicalises first, then returns the canonical account's own email
   * identities plus those of every account merged into it, de-duplicated.
   * `mergeAccounts` never moves `identities[]`, so a live canonical session and
   * a stale session on an account since merged away must agree on the same set
   * — this is the ONE chain walk behind Settings, the provider prompt, the
   * account home's F15 display, `primaryEmailForAccount`, and
   * `reproofUrlForAccount`'s has-email check. Non-throwing: [] on any failure
   * rather than throwing into a page render.
   * @param {string} accountId
   * @returns {Promise<string[]>}
   */
  async listEmailIdentities(accountId) {
    if (!accountId) return [];
    try {
      const canonicalId = await this.resolveCanonicalAccountId(accountId);
      const account = await this.getAccount(canonicalId);
      const merged = await this.listMergedAccounts(canonicalId);
      const scopes = [account, ...merged]
        .filter(Boolean)
        .flatMap(a => a.identities || [])
        .filter(i => i.provider === 'email')
        .map(i => i.scope);
      return [...new Set(scopes)];
    } catch (err) {
      console.error('[account-store] email identity lookup failed:', err?.name || 'Error');
      return [];
    }
  }

  /**
   * The accounts with these ids, in one read (LIN-4494 review: the workspace-people reader batches its reads). Ids with no
   * account are left out.
   * @param {string[]} accountIds
   * @returns {Promise<Object[]>}
   */
  async getAccounts(accountIds) {
    const ids = [...new Set((accountIds || []).filter(Boolean))];
    if (!ids.length) return [];
    return this.collection.find({ _id: { $in: ids } }).toArray();
  }

  /**
   * resolveCanonicalAccountId for many accounts at once: one read per `mergedInto` hop, not one per account. Same rules
   * as the single walk: an account with no record, or no `mergedInto`, is its own canonical id; a chain longer than
   * `maxDepth` throws (a corrupt chain, never a hang).
   * @param {string[]} accountIds
   * @param {number} [maxDepth=8]
   * @returns {Promise<Map<string, string>>} each given id -> its canonical id
   */
  async resolveCanonicalAccountIds(accountIds, maxDepth = 8) {
    const ids = [...new Set((accountIds || []).filter(Boolean))];
    const current = new Map(ids.map((id) => [id, id]));
    let moving = [...ids];
    for (let hop = 0; moving.length; hop++) {
      if (hop >= maxDepth) throw new Error(`resolveCanonicalAccountIds: exceeded maxDepth=${maxDepth} — likely a corrupt mergedInto chain`);
      const nodes = new Map((await this.getAccounts([...new Set(moving.map((id) => current.get(id)))])).map((a) => [a._id, a]));
      const next = [];
      for (const id of moving) {
        const account = nodes.get(current.get(id));
        if (account?.mergedInto) {
          current.set(id, account.mergedInto);
          next.push(id);
        }
      }
      moving = next;
    }
    return current;
  }

  /**
   * listMergedAccounts for many canonical accounts at once: one read per depth level across all of them.
   * @param {string[]} canonicalIds
   * @param {number} [maxDepth=8]
   * @returns {Promise<Map<string, Object[]>>} each canonical id -> the accounts merged into it, directly or transitively
   */
  async listMergedAccountsFor(canonicalIds, maxDepth = 8) {
    const roots = [...new Set((canonicalIds || []).filter(Boolean))];
    const rootOf = new Map(roots.map((r) => [r, r]));
    const out = new Map(roots.map((r) => [r, []]));
    const seen = new Set(roots);
    let frontier = [...roots];
    for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
      const found = await this.collection.find({ mergedInto: { $in: frontier } }).toArray();
      frontier = [];
      for (const account of found) {
        if (seen.has(account._id)) continue;
        seen.add(account._id);
        const root = rootOf.get(account.mergedInto);
        rootOf.set(account._id, root);
        out.get(root).push(account);
        frontier.push(account._id);
      }
    }
    return out;
  }

  /**
   * Every account merged — directly or transitively — into `canonicalId`: the
   * reverse of `resolveCanonicalAccountId`'s walk. `mergeAccounts` never moves
   * `identities[]`, so a display that must show a merged account's identity
   * (LIN-1892 F15: the account home listing the address a stale merged session
   * signs in with) has to walk the alias chain downward. Bounded and
   * cycle-safe, mirroring the upward walk's depth cap.
   * @param {string} canonicalId
   * @param {number} [maxDepth=8]
   * @returns {Promise<Object[]>}
   */
  async listMergedAccounts(canonicalId, maxDepth = 8) {
    if (!canonicalId) return [];
    const merged = [];
    const seen = new Set([canonicalId]);
    let frontier = [canonicalId];
    for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
      const found = await this.collection.find({ mergedInto: { $in: frontier } }).toArray();
      frontier = [];
      for (const account of found) {
        if (seen.has(account._id)) continue;
        seen.add(account._id);
        merged.push(account);
        frontier.push(account._id);
      }
    }
    return merged;
  }
}
