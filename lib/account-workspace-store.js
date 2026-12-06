// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Account↔workspace store: the explicit many-to-many membership association
 * (LIN-1328, Phase B of LIN-1326). This is the FIRST membership record — not
 * a second representation of one. Per-(human, workspace) *settings/content*
 * already exist elsewhere (lib/user-preferences.js's
 * selectedTeamByWorkspace/northStarByWorkspace, lib/saved-chat-store.js), but
 * those are settings, not membership; re-keying them is LIN-1330 (Phase D).
 *
 * Schema (one document per account↔workspace edge, its own collection):
 * {
 *   _id:         string,   // randomUUID()
 *   accountId:   string,
 *   workspaceId: string,
 *   createdAt:   Date,
 *   role?:       'owner',  // LIN-1892: only on a workspace's first edge, or backfilled (LIN-3142); absent = plain membership
 *   removedAt?:  Date      // LIN-4700: the person removed this workspace; absent = live
 * }
 *
 * ## Removal is a mark, not a delete (LIN-4700, D2 of plan-38a81de8)
 *
 * `POST /workspace/:urlKey/remove` (routes/workspace.js) marks the edge with
 * `removedAt` for every account in the remover's merge group
 * (`markRemovedForGroup`), so the account knows what the person removed. The
 * edge is never deleted for it, because the edge's other readers
 * (`getWorkspaceOwnerAccountId`, lib/workspace-people.js,
 * lib/openrouter-key-resolver.js, `hasForeignHolder` in
 * lib/workspace-urlkey.js, the owner checks in lib/connection-credential.js,
 * rule 3 of lib/abandoned-local-accounts.js) count a present edge and are tuned
 * to that: none of them reads `removedAt`, so a marked edge counts for each
 * exactly as before. Only a reader that asks "which workspaces does this person
 * hold?" (the restore, lib/account-workspace-restore.js, LIN-4701, through
 * `listEdgesForAccounts`) reads the mark.
 *   - `bindAccountToWorkspace` clears it: adding the workspace again by any path
 *     makes the edge live again.
 *   - `copyEdgesToAccount` (the merge) carries it: a removed workspace in a
 *     merged account does not come back live on the survivor.
 *   - GitHub Connections are never released on removal, so for GitHub this
 *     mark is the only thing that says "removed": never infer removal from a
 *     Connection being gone.
 *
 * Deliberately NOT embedded as an array on either the account or workspace
 * document — an explicit standalone association, per LIN-1326's settled
 * many-to-many decision. Deliberately carries NO credentials — credential
 * placement is Phase E; putting them on this edge would pre-decide it.
 *
 * The unique `{accountId, workspaceId}` index (lib/db-indexes.js) is a
 * BACKSTOP, not an invariant — `ensureIndexes` treats a unique build failure
 * as non-fatal, so re-bind idempotency is enforced here via check-then-insert,
 * mirroring `lib/account-store.js`'s `linkIdentity` idempotency.
 *
 * Constructed in server.js. Edges are written through `bindAccountToWorkspace`
 * by `lib/account-session.js`, `routes/held-connection.js`, `routes/jira-auth.js`
 * and `routes/account-merge.js` (LIN-1329 wired auth), and copied on a merge by
 * `copyEdgesToAccount` from `lib/account-store.js` (LIN-4700).
 */

import { randomUUID } from 'crypto';
import { resolveAccountGroup } from './account-group.js';

export class AccountWorkspaceStore {
  /**
   * @param {Object} options
   * @param {Object} options.collection - MongoDB/MangoDB collection instance.
   */
  constructor(options = {}) {
    this.collection = options.collection;
    this.logger = options.logger || console;
  }

  /**
   * Bind an account to a workspace. Idempotent: re-binding the same pair
   * leaves exactly one edge document. Atomic upsert on `{accountId,
   * workspaceId}`, not check-then-insert (LIN-1337): with the unique backstop
   * index present, concurrent binds for the same pair raced past
   * check-then-insert's read and both attempted the insert, throwing E11000
   * at the caller instead of just risking a duplicate. `_id` stays IN
   * `$setOnInsert` (unlike `createWorkspace`'s `_id`, which is
   * caller-supplied and must stay out) so a plain edge's key set is still
   * exactly `{_id, accountId, workspaceId, createdAt}`.
   *
   * Owner mark (LIN-1892 S1): the `_id` is generated up front, so
   * `edge._id === newId` means this call inserted the edge (a pre-existing
   * edge always carries its own, different `_id`). Only an inserted edge that
   * is also the workspace's FIRST edge, by `(createdAt, _id)`, gets
   * `role: 'owner'`. A workspace that already has an edge therefore never
   * gains an owner here: a new member's edge is an insert but not the first
   * edge. A workspace with no edge at all, pre-S1 or not, is owned by its
   * first binder (LIN-1892 F1).
   * Under a race, "first" is as seen by each binder's own lookup: the owner
   * is whichever first binder's mark lands, not necessarily the earliest
   * `createdAt` (it is stamped before the write lands).
   * An existing edge is never changed except that a removal mark on it is
   * cleared (LIN-4700): its `_id`, `createdAt` and `role` stay as they are.
   *
   * The `account_workspaces_one_owner` partial unique index
   * (lib/db-indexes.js) is what keeps concurrent first binders to one owner:
   * a losing mark throws E11000, which is swallowed and leaves that edge
   * plain. Any other failure of the mark is logged and swallowed too. That
   * workspace then stays owner-less for good (the crash gap): later binds are
   * not its first edge and re-binds are not inserts. This is deliberate,
   * because from the edges alone it can't be told apart from a pre-S1
   * workspace. The ownership dry-run surfaces such workspaces instead.
   * @param {string} accountId
   * @param {string} workspaceId
   * @returns {Promise<Object>} the edge document as it stands after the owner step (existing or newly created)
   */
  async bindAccountToWorkspace(accountId, workspaceId) {
    const newId = randomUUID();
    // LIN-4700: a bind is the person adding the workspace (a sign-in that
    // carries it, add-source, held-connection, the merge confirm), so it clears
    // a removal mark. `$unset` of an absent field is a no-op, so an insert's key
    // set is unchanged.
    const edge = await this.collection.findOneAndUpdate(
      { accountId, workspaceId },
      {
        $setOnInsert: {
          _id: newId,
          accountId,
          workspaceId,
          createdAt: new Date()
        },
        $unset: { removedAt: '' }
      },
      { upsert: true, returnDocument: 'after' }
    );
    if (!edge || edge._id !== newId) return edge;

    const marked = await this._markOwnerIfFirstEdge(newId, workspaceId);
    return marked ? { ...edge, role: 'owner' } : edge;
  }

  /**
   * Mark a just-inserted edge as its workspace's owner, if it is the
   * workspace's first edge. Never throws: see `bindAccountToWorkspace`.
   * @param {string} edgeId - the `_id` this call just inserted
   * @param {string} workspaceId
   * @returns {Promise<boolean>} whether the mark landed
   */
  async _markOwnerIfFirstEdge(edgeId, workspaceId) {
    try {
      const first = await this.collection.findOne({ workspaceId }, { sort: { createdAt: 1, _id: 1 } });
      if (!first || first._id !== edgeId) return false;
      const result = await this.collection.updateOne(
        { _id: edgeId, role: { $exists: false } },
        { $set: { role: 'owner' } }
      );
      return result.modifiedCount === 1;
    } catch (err) {
      // A concurrent first binder's mark won the owner index.
      if (err.code === 11000) return false;
      this.logger.error(`[account-workspace-store] owner mark failed for workspace ${workspaceId}, edge ${edgeId}; the workspace stays owner-less: ${err.message}`);
      return false;
    }
  }

  /**
   * The workspace's owner account (LIN-1892), canonicalised through
   * `resolveCanonicalAccountId`, so an owner merged away resolves to its
   * survivor. `null` when the workspace has no owner edge (every workspace
   * bound before S1 and not yet given one by the LIN-3142 owner backfill, a
   * workshop-only hand run since LIN-4751, and any crash-gap workspace).
   *
   * - Realises Decision 3's `ownerAccountId`. The name deliberately differs
   *   from the credential-scope `ownerAccountId` (owner-credentials), which is
   *   an unrelated concept.
   * - The owner is the `role: 'owner'` edge; an absent `role` is plain
   *   membership. The edge carries no credential.
   * - A shared Linear-org workspace's owner is its first connector (LIN-1892
   *   N12): its id is the org id, so whoever binds it first owns it.
   * - Intended consumer: this is Decision 3's read seam for LIN-2883
   *   (machines) and workspace sharing. Production callers are
   *   `lib/workspace-owner.js` and `lib/connection-credential.js` (LIN-1892);
   *   its tests pin the behaviour.
   * @param {string} workspaceId
   * @param {import('./account-store.js').AccountStore} accountStore - resolves the owner through `mergedInto`
   * @returns {Promise<string|null>}
   */
  async getWorkspaceOwnerAccountId(workspaceId, accountStore) {
    const owner = await this.collection.findOne({ workspaceId, role: 'owner' });
    if (!owner) return null;
    return accountStore.resolveCanonicalAccountId(owner.accountId);
  }

  /**
   * Record that the person removed a workspace (LIN-4700): set `removedAt` on
   * the workspace's edge for every account in `accountId`'s merge group
   * (`resolveAccountGroup`, lib/account-group.js), since the edge may sit under
   * a merged account's id. Writes no edge that does not exist, and leaves every
   * other field (the owner mark included) as it is, so the edge's other readers
   * see it exactly as before (see the file header).
   *
   * Callers: both arms of `POST /workspace/:urlKey/remove`, through
   * `markRemovedOrRespond` (routes/workspace.js), and the account page's
   * Dismiss on a Reconnect line (`POST /account/workspaces/dismiss`, ACCOUNT_DISMISS_PATH in
   * lib/render-account-home.js, the workspaceId/urlKey in the body; routes/email-auth.js, LIN-4701), the same act: the person says they do not
   * hold this workspace.
   * @param {Object} args
   * @param {import('./account-store.js').AccountStore} [args.accountStore] - resolves the merge group; absent = the one account
   * @param {string} args.accountId - the account as written in the session
   * @param {string} args.workspaceId
   * @param {Date} [args.at]
   * @returns {Promise<{accountIds: string[], marked: number}>} the group read, and how many edges now carry this mark
   */
  async markRemovedForGroup({ accountStore, accountId, workspaceId, at = new Date() } = {}) {
    if (!accountId || !workspaceId) throw new Error('markRemovedForGroup needs an accountId and a workspaceId');
    const accountIds = await resolveAccountGroup(accountStore, accountId);
    const result = await this.collection.updateMany(
      { accountId: { $in: accountIds }, workspaceId },
      { $set: { removedAt: at } }
    );
    return { accountIds, marked: result.matchedCount ?? result.modifiedCount ?? 0 };
  }

  /**
   * The merge's edge copy (LIN-4700; `AccountStore#mergeAccounts`): give
   * `toAccountId` an edge to every workspace `fromAccountId` holds an edge to,
   * carrying the edge's `removedAt`, so a workspace removed in the merged
   * account does not come back live on the survivor. An edge the survivor
   * already has is never touched, live or removed: the survivor's own record of
   * that workspace stands, as it did before marks existed (a bind on an
   * existing edge changed nothing). The merged account's own edges stay where
   * they are. Never sets the owner mark: the copied edge is never a
   * workspace's first edge, since the merged account's edge already exists.
   * @param {string} fromAccountId - the merged account
   * @param {string} toAccountId - the survivor
   * @returns {Promise<string[]>} every workspaceId the merged account held an edge to (the merge log's list)
   */
  async copyEdgesToAccount(fromAccountId, toAccountId) {
    const edges = await this.collection.find({ accountId: fromAccountId }).toArray();
    for (const edge of edges) {
      const insert = { _id: randomUUID(), accountId: toAccountId, workspaceId: edge.workspaceId, createdAt: new Date() };
      if (edge.removedAt) insert.removedAt = edge.removedAt;
      await this.collection.updateOne(
        { accountId: toAccountId, workspaceId: edge.workspaceId },
        { $setOnInsert: insert },
        { upsert: true }
      );
    }
    return edges.map(e => e.workspaceId);
  }

  /**
   * Delete the edge between an account and a workspace, if any. Leaves every
   * other edge (on either side) untouched. No production caller (tests only).
   * Do NOT use this to record a person's removal: since LIN-4700 removal is a
   * mark and the edge is never deleted, so the edge's other readers (see the
   * file header) keep seeing it. Use `markRemovedForGroup`.
   * @param {string} accountId
   * @param {string} workspaceId
   * @returns {Promise<void>}
   */
  async unbindAccountFromWorkspace(accountId, workspaceId) {
    await this.collection.deleteMany({ accountId, workspaceId });
  }

  /**
   * List every workspaceId bound to an account, removed edges included (it
   * returns no `removedAt`). No production reader since LIN-4700 moved the
   * merge onto `copyEdgesToAccount`; tests use it to read edges back. Do not
   * build "the workspaces this person holds" on it: that read skips edges
   * marked `removedAt`.
   * @param {string} accountId
   * @returns {Promise<string[]>}
   */
  async listWorkspacesForAccount(accountId) {
    const edges = await this.collection.find({ accountId }).toArray();
    return edges.map(e => e.workspaceId);
  }

  /**
   * List every accountId bound to a workspace.
   * @param {string} workspaceId
   * @returns {Promise<string[]>}
   */
  async listAccountsForWorkspace(workspaceId) {
    const edges = await this.collection.find({ workspaceId }).toArray();
    return edges.map(e => e.accountId);
  }

  /**
   * List every account↔workspace edge for a set of accounts, WITH the edge's
   * `createdAt` (LIN-2952). The additive shape `listWorkspacesForAccount`
   * deliberately drops `createdAt` and `listAllEdges` drops the whole doc; the
   * funnel's "connected" step needs the earliest membership time across a merge
   * group, and this accessor is that seam. Search is over an `accountId` prefix
   * of the unique `{accountId, workspaceId}` index; volume is membership, not
   * request volume.
   *
   * LIN-4701: an edge the person removed also carries its `removedAt` (absent
   * on a live edge, so a live edge's shape is unchanged). The restore
   * (lib/account-workspace-restore.js) is the reader that asks "which
   * workspaces does this person hold?" and skips marked edges; the funnel
   * ignores the field and counts every edge as before.
   * @param {string[]} accountIds
   * @returns {Promise<Array<{accountId: string, workspaceId: string, createdAt: Date, removedAt?: Date}>>}
   */
  async listEdgesForAccounts(accountIds) {
    const ids = [...new Set((Array.isArray(accountIds) ? accountIds : [accountIds]).filter(Boolean))];
    if (!ids.length) return [];
    const edges = await this.collection.find({ accountId: { $in: ids } }).toArray();
    return edges.map(e => ({
      accountId: e.accountId,
      workspaceId: e.workspaceId,
      createdAt: e.createdAt,
      ...(e.removedAt ? { removedAt: e.removedAt } : {})
    }));
  }

  /**
   * List every account↔workspace edge in the collection (LIN-2236, L5.4's
   * startup/periodic invariant sweep: "each live account↔workspace edge
   * resolves to a durable credential record"). A full scan, not an
   * indexed query — this store is sized by membership count, not request
   * volume, and the sweep that consumes this runs on a multi-minute cadence,
   * never per-request (see lib/credential-invariant-sweep.js).
   * @returns {Promise<{accountId: string, workspaceId: string}[]>}
   */
  async listAllEdges() {
    const edges = await this.collection.find({}).toArray();
    return edges.map(e => ({ accountId: e.accountId, workspaceId: e.workspaceId }));
  }
}
