// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4468: the write allowance a token minted for a dispatch row carries, and since LIN-4492 the row's
 * run (`passId`, the run the row starts or resumes). The allowance is the row's stage
 * (its kind's `writes`, lib/prompt-templates.js) and the one ticket the row works on. A kind with no
 * template is `custom`, read as `work`, as the preamble reads it. A row that does not exist names
 * no stage, so its mint is stage-less and unstamped, as it was before LIN-4468 (LIN-3135 R2). A
 * read fault is not a missing row: the caller refuses the mint rather than mint it unstamped.
 *
 * Kept apart from lib/proxy-preamble.js and lib/wake-credential.js so that each caller reads the
 * same stamp. The store is passed in and only its public reads are used: `getItemStatus`, and for a
 * wake's resumed parent `resolveFollowUpRoot`. Nothing here writes.
 */
import { stageWrites } from './prompt-templates.js';
import { WRITES, isRestrictedStamp } from './stage-writes.js';

/**
 * The stamp for a row already read.
 * @param {Object|null} row - the dispatch row (`kind`, `issueIdentifier`), or null when absent
 * @returns {{writes: string|null, writesTarget: string|null, passId: string|null}} `null` writes for an absent row (unstamped)
 */
export function stampFromRow(row) {
  if (!row) return { writes: null, writesTarget: null, passId: null };
  // LIN-4492: the row's run rides with its stage: a row that starts a run names it (passId), a row that
  // resumes one carries the resumed run, and a row with neither carries none.
  return { writes: stageWrites(row.kind) ?? WRITES.WORK, writesTarget: row.issueIdentifier || null, passId: (row?.passId || null) };
}

/**
 * The stamp for the row `itemId`, read through the store. A read fault propagates: the caller
 * refuses the mint rather than minting a token it cannot stamp.
 * @param {{getItemStatus: Function}} store
 * @param {string} urlKey
 * @param {string} itemId
 * @returns {Promise<{writes: string|null, writesTarget: string|null, passId: string|null}>}
 */
export async function stampForItem(store, urlKey, itemId) {
  return stampFromRow(await store.getItemStatus(urlKey, itemId));
}

/**
 * The stamp for the session a WAKE resumes (LIN-4468 review, Finding 1). A wake is a follow-up of the
 * PARENT session (the edge root's `sessionId`, lib/dispatch-store.js `_deliverWake`), not of the row
 * that reported, so the wake token takes that parent's kind and ticket: a work parent woken by a
 * restricted child stays unrestricted, and a restricted parent woken by a work child keeps its own
 * stamp. The root is resolved through the public `resolveFollowUpRoot`, the same walk `_deliverWake`
 * makes, so the store's internals are not reached. A reporting row with no resolvable parent session
 * names no session to stamp: it throws, and the caller refuses the mint (a transient withdraw), rather
 * than minting unstamped.
 * @param {{getItemStatus: Function, resolveFollowUpRoot: Function}} store
 * @param {string} urlKey
 * @param {string} itemId - the row that reported (the feedback target), not the parent
 * @returns {Promise<{writes: string|null, writesTarget: string|null, passId: string|null}>}
 */
export async function stampForWakeParent(store, urlKey, itemId) {
  const root = await store.resolveFollowUpRoot(urlKey, itemId);
  if (!root?.reportsTo) throw new Error(`wake parent unresolvable for ${itemId}`);
  return stampForItem(store, urlKey, root.reportsTo);
}

/**
 * The stamp for a follow-up: its own kind's `writes`, and, when that is restricted, the parent
 * row's ticket (a follow-up works the parent's ticket). An unrestricted follow-up reads no row.
 * @param {{getItemStatus: Function}} store
 * @param {string} urlKey
 * @param {string} followUpTo - the parent row's id
 * @param {string|undefined} kind - the follow-up's own kind (undefined: `custom`, `work`)
 * @returns {Promise<{writes: string, writesTarget: string|null}>}
 */
export async function stampForFollowUp(store, urlKey, followUpTo, kind) {
  const writes = stageWrites(kind) ?? WRITES.WORK;
  if (!isRestrictedStamp(writes)) return { writes, writesTarget: null };
  const parent = await store.getItemStatus(urlKey, followUpTo);
  return { writes, writesTarget: parent?.issueIdentifier || null };
}
