// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The sweep of abandoned local-only accounts (LIN-4686, piece 1 of LIN-4677; plan-e5467b43).
 *
 * `POST /workspace/new` (routes/workspace.js) gives anyone a durable account, an account-workspace edge, a registry
 * row, starter data and a session, with no credential. When nothing can reach that account any more, nothing ever
 * removed it. The hourly cleanup (lib/hourly-cleanup.js) runs this sweep in its own block.
 *
 * ## Who is swept
 *
 * An account is swept only when ALL of these hold, read at sweep time. Anything unreadable or unclear keeps it
 * (docs/areas/platform-and-plumbing.md, the LIN-4638 lesson: a delete fails safe toward keeping).
 *
 *   1. It has at least one identity, and every identity is `provider: 'local'` with a valid urlKey as its scope
 *      (`establishAccount(... 'local', urlKey ...)` in routes/workspace.js). Its urlKeys are those scopes. The local
 *      owner account (`LOCAL_OWNER_SCOPE`, LIN-4613) is outside this rule because its scope is not a urlKey; an explicit
 *      check keeps it so should urlKey validation change. It is never swept.
 *   2. No live session names it. Read through the session codec only (`liveSessionAccountIds`, LIN-4660).
 *   3. Nothing else reaches its workspaces: for any of its urlKeys, or made by it, no proxy token that is not expired or
 *      spent, no dispatch token that is not expired, no share link that is not revoked or expired (a missing or unreadable `expiresAt` counts as live), and no dispatch-queue row a
 *      runner could still take. A missing `expiresAt`, a null `createdBy`, or an unreadable date counts as live.
 *      No other account has an edge to its workspaces.
 *   4. `createdAt` is a date older than the grace period. A missing or non-date `createdAt` keeps it.
 *      `createAccount` runs before the session is saved, so a new account is never taken mid-creation.
 *   5. No merge history: it has no `mergedInto` (it is not an alias), no account has `mergedInto` it, and no
 *      `account-merge-events` row names it.
 *
 * ## The delete
 *
 * The delete goes through `deleteInventoryRows` (lib/account-erasure.js), the same function `applyErasure` uses, in
 * the same order: sessions, workspace data by urlKey, the other group rows (then the edges), and the account last.
 * There is no list of collections here (LIN-4661). It does not call `applyErasure`, because that needs a named person,
 * the `IN_FLIGHT_SETTLE_MS` pause and session-proven urlKeys. Here the urlKey is on the identity, and rule 3 replaces
 * the pause.
 *
 * ## Bounds and order
 *
 * Candidates are read oldest first (`createdAt`, then `_id`), a page at a time. Kept accounts do not count against the
 * batch: the read goes on past them until `batchSize` accounts are found or the candidates run out. So a run of
 * reachable old accounts never starves an eligible one behind them. At most `batchSize` accounts are deleted per tick.
 *
 * ## Failure and resume
 *
 * Every read happens before the first delete. A failed read throws, and nothing is deleted. Each account's
 * urlKey-scoped reachers (rule 3) and its merge history (rule 5) are read again just before its own delete. A driver
 * error during one account's delete stops the tick and is returned as `failed`. Accounts not yet started are
 * untouched. Each delete is scoped to that one account's ids and urlKeys, so it never touches another account. The
 * account row, which carries the identities and `createdAt` the sweep selects on, is deleted LAST. An interrupted
 * account therefore still exists and is still eligible on the next tick, because a delete only ever removes things
 * that are not live, and that tick finishes it.
 */
import { DELETE_STEPS, deleteInventoryRows } from './account-erasure.js';
import { liveSessionAccountIds } from './session-codec.js';
import { validateWorkspaceUrlKey } from './workspace-lookup.js';
import { LOCAL_OWNER_SCOPE } from './sign-in-policy.js';

/** How old an account must be before it can be swept: a day, well past any account still being created. */
export const ABANDONED_LOCAL_GRACE_MS = 24 * 60 * 60 * 1000;

/** At most this many accounts are deleted per tick. */
export const ABANDONED_LOCAL_BATCH_SIZE = 50;

/** How many candidate accounts are read per page while filling a batch. */
export const CANDIDATE_PAGE = 200;

/** A date as epoch ms, or null when it is missing or does not parse. */
function timeOf(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Is this stored expiry in the past? Only a readable date can say yes; missing or unreadable means live. */
function expiredAt(value, nowMs) {
  const ms = timeOf(value);
  return ms !== null && nowMs > ms;
}

/**
 * Rule 1 for one account row: its local urlKeys, or null when it is not a local-only account the sweep may judge.
 * Also checks rule 4 (createdAt) and the alias half of rule 5 (mergedInto).
 */
function localUrlKeysOf(account, cutoffMs) {
  if (!account || typeof account._id !== 'string' || !account._id) return null;
  if (account.mergedInto) return null;
  const created = account.createdAt instanceof Date ? account.createdAt.getTime() : null;
  if (created === null || !Number.isFinite(created) || created >= cutoffMs) return null;
  const identities = account.identities;
  if (!Array.isArray(identities) || identities.length === 0) return null;
  const urlKeys = [];
  for (const identity of identities) {
    // LIN-4613: the owner account of a local Harbour (lib/local-sign-in.js) has no session after a day away and
    // no other way in, yet it is the person's only account. It is already outside rule 1 because its scope
    // (`owner:local`) is not a valid urlKey, so the check below returns null for it; this explicit line keeps it
    // out should urlKey validation ever change.
    if (identity?.provider === 'local' && identity.scope === LOCAL_OWNER_SCOPE) return null;
    if (!identity || identity.provider !== 'local' || !validateWorkspaceUrlKey(identity.scope)) return null;
    urlKeys.push(identity.scope);
  }
  return [...new Set(urlKeys)];
}

/**
 * The accounts among `candidates` that something still reaches: rules 3 and 5 (merge history beyond the alias's own
 * `mergedInto`). Batched over the candidates. Any read error propagates.
 *
 * @param {Object} db
 * @param {{_id: string, urlKeys: string[]}[]} candidates
 * @param {number} nowMs
 * @returns {Promise<Set<string>>} the reached account ids
 */
async function reachedAccounts(db, candidates, nowMs) {
  const reached = new Set();
  if (candidates.length === 0) return reached;
  const ids = candidates.map((c) => c._id);
  const ownerOfKey = new Map();
  for (const c of candidates) for (const k of c.urlKeys) ownerOfKey.set(k, c._id);
  const urlKeys = [...ownerOfKey.keys()];
  const byKeyOr = (accountField) => ({ $or: [{ urlKey: { $in: urlKeys } }, { [accountField]: { $in: ids } }] });
  // A row reaches the account whose urlKey it names, and the account that made it.
  const mark = (row, accountField) => {
    if (ownerOfKey.has(row.urlKey)) reached.add(ownerOfKey.get(row.urlKey));
    if (ids.includes(row[accountField])) reached.add(row[accountField]);
  };

  const find = (collection, filter, projection) => db.collection(collection).find(filter, { projection }).toArray();
  const [proxyTokens, dispatchTokens, shareLinks, queued, aliases, mergeEvents, edges] = await Promise.all([
    find('proxy-tokens', byKeyOr('createdBy'), { _id: 0, urlKey: 1, createdBy: 1, expiresAt: 1, singleUse: 1, consumed: 1 }),
    find('dispatch-tokens', byKeyOr('createdBy'), { _id: 0, urlKey: 1, createdBy: 1, expiresAt: 1 }),
    find('task_share_links', byKeyOr('ownerAccountId'), { _id: 0, urlKey: 1, ownerAccountId: 1, revokedAt: 1, expiresAt: 1 }),
    find('dispatch-queue', byKeyOr('dispatchedBy'), { _id: 0, urlKey: 1, dispatchedBy: 1, expiresAt: 1 }),
    find('accounts', { mergedInto: { $in: ids } }, { _id: 0, mergedInto: 1 }),
    find('account-merge-events', { $or: [{ canonicalId: { $in: ids } }, { mergedId: { $in: ids } }] }, { _id: 0, canonicalId: 1, mergedId: 1 }),
    find('account-workspaces', { accountId: { $in: ids } }, { _id: 0, accountId: 1, workspaceId: 1 })
  ]);

  // Proxy tokens: live unless expired or a spent single-use row (lib/proxy-tokens.js rejectionOf). An unspent
  // bootstrap can still be exchanged, so it counts.
  for (const t of proxyTokens) if (!expiredAt(t.expiresAt, nowMs) && !(t.singleUse === true && t.consumed === true)) mark(t, 'createdBy');
  // Dispatch tokens: live unless expired; most have no expiresAt and never expire (lib/dispatch-tokens.js).
  for (const t of dispatchTokens) if (!expiredAt(t.expiresAt, nowMs)) mark(t, 'createdBy');
  // Share links: live unless revoked or expired (LIN-4676 gives new links expiresAt, lib/task-share-store.js). Uses this
  // module's expiredAt, so a missing or unreadable expiresAt counts as live (isTaskShareExpired would call it expired).
  for (const l of shareLinks) if (!l.revokedAt && !expiredAt(l.expiresAt, nowMs)) mark(l, 'ownerAccountId');
  // Queue rows: a runner takes a row only while `expiresAt > now` (DispatchQueueStore#takeItem). An expired row can
  // never run, and the queue cleanup earlier in the same tick archives it. A row with no readable expiry counts.
  for (const q of queued) if (timeOf(q.expiresAt) === null || timeOf(q.expiresAt) > nowMs) mark(q, 'dispatchedBy');
  for (const a of aliases) reached.add(a.mergedInto);
  for (const e of mergeEvents) {
    if (ids.includes(e.canonicalId)) reached.add(e.canonicalId);
    if (ids.includes(e.mergedId)) reached.add(e.mergedId);
  }

  // Another account's edge to one of its workspaces is another way in.
  const ownWorkspaces = new Map();
  for (const e of edges) ownWorkspaces.set(e.workspaceId, e.accountId);
  if (ownWorkspaces.size > 0) {
    const shared = await find('account-workspaces', { workspaceId: { $in: [...ownWorkspaces.keys()] }, accountId: { $nin: ids } }, { _id: 0, workspaceId: 1 });
    for (const e of shared) reached.add(ownWorkspaces.get(e.workspaceId));
    // Two candidates on one workspace: neither is alone on it.
    const seen = new Map();
    for (const e of edges) {
      if (seen.has(e.workspaceId) && seen.get(e.workspaceId) !== e.accountId) {
        reached.add(e.accountId);
        reached.add(seen.get(e.workspaceId));
      }
      seen.set(e.workspaceId, e.accountId);
    }
  }
  return reached;
}

/**
 * One tick of the sweep.
 *
 * @param {Object} options
 * @param {Object} options.db - the database handle (collections by name, as lib/account-erasure.js takes it)
 * @param {Date} [options.now]
 * @param {number} [options.batchSize] - at most this many accounts deleted
 * @param {number} [options.graceMs] - at least a day; a smaller value is raised to ABANDONED_LOCAL_GRACE_MS
 * @param {number} [options.pageSize] - candidate accounts read per page (default CANDIDATE_PAGE); a test seam for paging
 * @returns {Promise<{swept: string[], more: boolean, failed: ({accountId: string, error: Error}|null)}>}
 *   `swept`: the accounts fully deleted, in order. `more`: the batch filled (or a failure stopped it), so the next tick
 *   may find more. `failed`: the account whose delete hit a driver error; it stays eligible and the next tick resumes it.
 */
export async function sweepAbandonedLocalAccounts({ db, now = new Date(), batchSize = ABANDONED_LOCAL_BATCH_SIZE, graceMs = ABANDONED_LOCAL_GRACE_MS, pageSize = CANDIDATE_PAGE } = {}) {
  if (!db) throw new Error('sweepAbandonedLocalAccounts needs the db handle');
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs)) throw new Error('sweepAbandonedLocalAccounts needs a valid now');
  const limit = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : ABANDONED_LOCAL_BATCH_SIZE;
  const pageLimit = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : CANDIDATE_PAGE;
  const cutoffMs = nowMs - Math.max(Number(graceMs) || 0, ABANDONED_LOCAL_GRACE_MS);

  // Rule 2, read once per tick through the codec.
  const live = await liveSessionAccountIds(db.collection('sessions'), { now: nowMs });

  // Fill the batch, oldest first, page by page. Reads only: nothing is deleted until the batch is chosen, so the
  // skip-based paging sees a stable list.
  const chosen = [];
  let exhausted = false;
  for (let skip = 0; chosen.length < limit; skip += pageLimit) {
    const page = await db.collection('accounts')
      .find({ 'identities.provider': 'local', createdAt: { $lt: new Date(cutoffMs) } }, { projection: { _id: 1, identities: 1, mergedInto: 1, createdAt: 1 } })
      .sort({ createdAt: 1, _id: 1 })
      .skip(skip)
      .limit(pageLimit)
      .toArray();
    const candidates = [];
    for (const account of page) {
      const urlKeys = localUrlKeysOf(account, cutoffMs);
      if (urlKeys && !live.has(account._id)) candidates.push({ _id: account._id, urlKeys });
    }
    const reached = await reachedAccounts(db, candidates, nowMs);
    for (const c of candidates) {
      if (chosen.length >= limit) break;
      if (!reached.has(c._id)) chosen.push(c);
    }
    if (page.length < pageLimit) { exhausted = true; break; }
  }

  const swept = [];
  for (const account of chosen) {
    try {
      // Read once more just before this account's delete: a token, link, queue row or merge made since the page
      // read keeps it.
      if ((await reachedAccounts(db, [account], nowMs)).size > 0) continue;
      const scope = { db, groupIds: [account._id], emailNorms: [], urlKeys: account.urlKeys, level: 'full' };
      // The erasure's order: the account row last, so an interrupted delete leaves it findable and still eligible.
      for (const step of DELETE_STEPS) {
        await deleteInventoryRows({ ...scope, step });
      }
      swept.push(account._id);
    } catch (error) {
      return { swept, more: true, failed: { accountId: account._id, error } };
    }
  }
  return { swept, more: !exhausted || chosen.length >= limit, failed: null };
}
