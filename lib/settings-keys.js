// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one key list (LIN-3846): every key that can get into a workspace, read
 * from both token stores, as rows Settings renders: Agent access and Taking work (LIN-4698).
 *
 * Pure. The route passes `ProxyTokenStore.listTokens` and
 * `DispatchTokenStore.listTokens` rows plus whether the viewer is the owner.
 *
 * Kinds describe what a key can DO; `madeBy` (LIN-4699) says who made it: a person by hand,
 * a copied prompt, or Harbour for a run (see madeByOf). It is read from what the key already
 * stores (its LIN-4492 origin and its shape), not guessed from its grants: a `dispatch` grant
 * is carried by copies and runs alike. Revoke is today's DELETE route for the row's store, with its owner rules:
 * a key carrying grants (LIN-3409) and every dispatch token (LIN-3398) are
 * owner-only; this module only says so, the routes still enforce it.
 *
 * `hasOwner:false` is the "no owner · re-issue" ownerless key Credential
 * Health also flags.
 */

import { PROMPT_PROXY_LABEL } from './proxy-tokens.js';
import { TOKEN_ORIGIN } from './stage-writes.js';
import { keyNameOf } from './key-words.js';

const has = (row, grant) => Array.isArray(row.grants) && row.grants.includes(grant);

/** The one take-grant rule: a proxy row carrying `take` is a Claude Code runner key (LIN-4698). */
export const hasTakeGrant = (row) => Boolean(row) && has(row, 'take');

/**
 * The one liveness predicate (LIN-3890): the count, each way of taking work
 * (lib/taking-work.js) and
 * run-controls all read it. A key is live when it is not a consumed bootstrap
 * and its expiry is in the future. `expiresAt` null is a legacy row with no
 * expiry (live); an unparseable expiry is not trusted as live.
 */
export function isLiveKey(row, now = Date.now()) {
  if (!row || row.consumed) return false;
  if (row.expiresAt === null || row.expiresAt === undefined) return true;
  const t = new Date(row.expiresAt).getTime();
  return Number.isFinite(t) && t > now;
}

/**
 * Who made a key (LIN-4699), the fact Agent access groups by and the sidebar counts by:
 *   - `run`: Harbour minted it for a dispatched session. Every Harbour mint stamps origin
 *     `dispatch` (LIN-4492, `dispatchMintOptions`; tests/unit/lin-4492-mint-census.test.js lists
 *     every site) and the exchange copies it to the working key verbatim.
 *   - `copy`: a person's copy of a prompt: a single-use bootstrap (`kind: 'bootstrap'`), the working
 *     key exchanged from one (`parentTokenId`), or the +proxy toggle's `prompt-proxy` key. Settings'
 *     New key posts no `bootstrap`, so it is never a copy.
 *   - `hand`: everything else, a key a person made and named (a row older than the origin stamp
 *     that is not a copy is a 90-day or no-expiry key, which is a person's).
 * Stated limit (carried from LIN-3890): a `prompt-proxy` label is client-supplied, so a New key
 * named exactly that reads as a copy; it keeps its Revoke, and the route already gives that label
 * its short TTL. What would make this wrong: a person-driven flow minting origin `dispatch`, or a
 * hand key minted as a bootstrap; the census lists no such site.
 *
 * @returns {'hand'|'copy'|'run'}
 */
export function madeByOf(row) {
  if (!row) return 'hand';
  if (row.origin === TOKEN_ORIGIN.DISPATCH) return 'run';
  if (row.kind === 'bootstrap' || row.parentTokenId || row.label === PROMPT_PROXY_LABEL) return 'copy';
  return 'hand';
}

/**
 * The one "is this a key a person made?" predicate for Agent access (LIN-3890 ruling of 25 Oct:
 * count only keys a person made): its first group renders these rows and the sidebar counts them
 * (routes/settings.js). Simple Dispatcher and Claude Code runner keys (`way`) are under Taking work.
 */
export const isHandAgentKey = (k) => Boolean(k) && !k.way && k.madeBy === 'hand';

/** A spent grant-bearing bootstrap is hidden: its working token is the live row. */
function isHiddenSpentBootstrap(row) {
  return row.kind === 'bootstrap' && row.consumed && Array.isArray(row.grants) && row.grants.length > 0;
}

function proxyKind(row) {
  if (hasTakeGrant(row)) return { kind: 'Claude Code runner key', can: 'Takes queued work and runs it in your Claude Code session' };
  // LIN-4699: one phrase set for every group: what the key can do, never who made it.
  if (has(row, 'dispatch')) return { kind: 'Read, update and start runs', can: 'Reads and updates tasks, and starts runs' };
  if (row.scope === 'readWrite') return { kind: 'Read and update', can: 'Reads and updates tasks' };
  return { kind: 'Read', can: 'Reads tasks' };
}

/**
 * LIN-4690: the lineage a proxy row belongs to when it came from a copy: the copy's
 * (bootstrap's) id, for the copy itself and for the working token exchanged from it
 * (`parentTokenId`, set only by the exchange). Null for a key with no copy behind it.
 */
function copyLineageIdOf(row) {
  if (row?.parentTokenId) return row.parentTokenId;
  return row?.kind === 'bootstrap' ? row.tokenId : null;
}

const latestIso = (values) => {
  let best = null;
  for (const v of values) {
    const t = Date.parse(v);
    if (Number.isFinite(t) && (!best || t > best.t)) best = { t, v };
  }
  return best ? best.v : null;
};

/**
 * LIN-4690: what the "tried again" read needs from the proxy rows (pure): every copy
 * lineage's id, and the oldest mint time among their rows, which bounds the event read
 * (`ProxyEventStore.listTriedAgainCopyIds`): no refused exchange of a copy predates it.
 *
 * @param {Array} proxyRows - ProxyTokenStore.listTokens(urlKey)
 * @returns {{ids: string[], since: (string|null)}}
 */
export function copyLineageQuery(proxyRows = []) {
  const ids = new Set();
  let since = null;
  for (const row of proxyRows || []) {
    const id = copyLineageIdOf(row);
    if (!id) continue;
    ids.add(id);
    const t = Date.parse(row.createdAt);
    if (Number.isFinite(t) && (since === null || t < since)) since = t;
  }
  return { ids: [...ids], since: since === null ? null : new Date(since).toISOString() };
}

/**
 * LIN-4690: a copied key's lineage, as its one key-list entry carries it. A lineage is
 * the copy and at most one working token (the exchange is a single atomic consume), and
 * the list shows one of them: the copy until it is picked up, then the working token.
 * The pick-up stamp (LIN-4689) is read from the copy, or from the working token, which
 * carries the same one, when the copy row is gone. `pickedUp` is true once either says
 * the copy was exchanged, so a lineage exchanged before the stamp existed is never
 * shown as "not picked up yet"; its `pickedUpAt` is then null. `pickedUpFrom` is
 * present only when the store gave the address, which it does only to the copy's
 * creator (`ProxyTokenStore.listTokens`); this function never adds one. `lastUsedAt` is
 * the latest use across the lineage, the exchange included.
 */
function copyLineageEntry(row, { byId, byLineage, triedAgain }) {
  const lineageId = copyLineageIdOf(row);
  if (!lineageId) return null;
  const root = byId.get(lineageId) || null;
  const members = byLineage.get(lineageId) || [row];
  const stamped = [root, row].find(r => r && r.exchangedAt) || null;
  const from = [root, row].find(r => r && r.exchangedFrom)?.exchangedFrom || null;
  return {
    lineageId,
    copiedAt: root?.createdAt || null,
    pickedUp: Boolean(stamped) || Boolean(root?.consumed) || Boolean(row.parentTokenId),
    pickedUpAt: stamped ? stamped.exchangedAt : null,
    ...(from ? { pickedUpFrom: from } : {}),
    lastUsedAt: latestIso(members.map(m => m.lastUsedAt)),
    triedAgain: triedAgain.has(lineageId)
  };
}

/**
 * @param {Object} args
 * @param {Array} args.proxyRows - ProxyTokenStore.listTokens(urlKey, {viewerAccountId})
 * @param {Array} args.dispatchRows - DispatchTokenStore.listTokens(urlKey)
 * @param {boolean} args.isOwner
 * @param {string} args.urlKey
 * @param {Array<string>} [args.triedAgainIds] - ProxyEventStore.listTriedAgainCopyIds (LIN-4690)
 * Only live keys are listed (LIN-3890): an expired or spent row cannot get into
 * the workspace, so it is not counted or shown. `madeBy` (LIN-4699, `madeByOf`) says
 * who made the key: `'hand'`, `'copy'` or `'run'`. `name` is what the row is called: the
 * label a person typed (or the kind), and for a copy or a run in Agent access the plain
 * words of lib/key-words.js, never the raw label. `ticket` is the one task a key is held
 * to (`writesTarget`), or null.
 * `copy` (LIN-4690) is the copied lineage the row stands for (`copyLineageEntry`),
 * or null for a key with no copy behind it and for every Simple Dispatcher key.
 * `way` (LIN-4698) says which way of taking work the key belongs to: `'dispatcher'`
 * (every dispatch-store row), `'runner'` (a proxy row with the `take` grant) or null.
 * Settings › Taking work shows the first two; Agent access shows only null.
 *
 * @returns {Array<{id: string, source: 'proxy'|'dispatch', label: string, kind: string, can: string, expiresAt: ?string, lastUsedAt: ?string, hasOwner: boolean, waiting: boolean, madeBy: ('hand'|'copy'|'run'), name: string, ticket: ?string, way: ('dispatcher'|'runner'|null), copy: ?{lineageId: string, copiedAt: ?string, pickedUp: boolean, pickedUpAt: ?string, pickedUpFrom?: string, lastUsedAt: ?string, triedAgain: boolean}, revoke: {route: string, allowed: boolean, ownerOnlyNote: string}}>}
 */
export function buildKeyList({ proxyRows = [], dispatchRows = [], isOwner = false, urlKey, now = Date.now(), triedAgainIds = [] }) {
  const base = `/workspace/${encodeURIComponent(urlKey)}/api`;
  const out = [];
  // LIN-4690: every proxy row (spent copies included) by id and by copy lineage, so a
  // listed row can carry its lineage's stamp from rows the list itself hides.
  const byId = new Map();
  const byLineage = new Map();
  for (const row of proxyRows || []) {
    if (!row) continue;
    byId.set(row.tokenId, row);
    const lineageId = copyLineageIdOf(row);
    if (lineageId) byLineage.set(lineageId, [...(byLineage.get(lineageId) || []), row]);
  }
  const lineageCtx = { byId, byLineage, triedAgain: new Set(triedAgainIds || []) };
  for (const row of proxyRows || []) {
    if (!row || isHiddenSpentBootstrap(row) || !isLiveKey(row, now)) continue;
    const { kind, can } = proxyKind(row);
    const grantBearing = Array.isArray(row.grants) && row.grants.length > 0;
    const way = hasTakeGrant(row) ? 'runner' : null;
    const madeBy = madeByOf(row);
    out.push({
      id: row.tokenId, source: 'proxy', label: row.label || '', kind, can,
      name: (!way && keyNameOf(madeBy, row.label)) || row.label || kind,
      expiresAt: row.expiresAt || null, lastUsedAt: row.lastUsedAt || null,
      hasOwner: row.hasOwner !== false, madeBy, ticket: row.writesTarget || null,
      way,
      waiting: row.kind === 'bootstrap' && !row.consumed && grantBearing,
      copy: copyLineageEntry(row, lineageCtx),
      revoke: {
        route: `${base}/proxy/tokens/${encodeURIComponent(row.tokenId)}`,
        allowed: isOwner || !grantBearing,
        ownerOnlyNote: 'Only the workspace owner can revoke a key that can run work.'
      }
    });
  }
  for (const row of dispatchRows || []) {
    if (!row || !isLiveKey(row, now)) continue;
    out.push({
      id: row.tokenId, source: 'dispatch', label: row.label || '', kind: 'Simple Dispatcher key',
      name: row.label || 'Simple Dispatcher key',
      can: 'Simple Dispatcher polls the queue with it and takes work', way: 'dispatcher',
      expiresAt: row.expiresAt || null, lastUsedAt: row.lastUsedAt || null,
      hasOwner: row.hasOwner !== false, waiting: false, madeBy: 'hand', ticket: null, copy: null,
      revoke: {
        route: `${base}/dispatch/tokens/${encodeURIComponent(row.tokenId)}`,
        allowed: isOwner,
        ownerOnlyNote: 'Only the workspace owner can revoke a Simple Dispatcher key.'
      }
    });
  }
  // Soonest expiry last-resort ordering: live keys by last use (newest first), unused after.
  return out.sort((a, b) => (Date.parse(b.lastUsedAt) || 0) - (Date.parse(a.lastUsedAt) || 0));
}
