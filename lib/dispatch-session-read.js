// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/dispatch-session-read.js
 *
 * The one shared "read ONE run by id" path over the dispatch store (LIN-3812,
 * LIN-3810's tenth member class). Callers used to rebuild the WHOLE workspace
 * (`getRunsForWorkspace`, non-lean, 30 days of prompts and feedback) just to
 * `.find` one run id. `pointReadRun` is the issue-scoped, index-backed
 * read LIN-1022 built in routes/dashboard.js, lifted here so every caller shares it.
 *
 * Use this for a run of the DISPATCH store (workspace-scoped rows). The
 * Observation read-model (`lib/observation-sessions-store.js`) is a different,
 * materialized store with its own point read; reach for that one when the caller
 * wants the feed's lean projection of a run.
 */
import { getRunsForIssues, getRunsForWorkspace } from './pipeline-loops.js';

/**
 * Issue-scoped point-read of ONE run by id, WITHOUT the whole-workspace
 * fallback. Returns the NON-lean run (feedback[] intact) built by
 * `getRunsForIssues`, byte-identical to the whole-workspace build restricted
 * to the run's issues, or null when issue-scoping cannot produce it.
 *
 * A `reportsTo`-grouped run is exactly {the root dispatch (id === runId)}
 * U {dispatches stamped `reportsTo` with it}. Both are `{urlKey, reportsTo}`-indexed
 * reads and project to `issueIdentifier` only.
 *
 * @param {string} urlKey
 * @param {string} runId
 * @param {{dispatchStore: Object, agentStatusStore: Object}} deps - the loop deps
 * @returns {Promise<Object|null>}
 */
export async function pointReadRun(urlKey, runId, deps) {
  const { dispatchStore } = deps;
  const ids = new Set();
  // The root/orchestrator dispatch (id===runId) carries no self-referential
  // `reportsTo`, so the reportsTo-scoped reads below won't surface it - fetch its
  // own `issueIdentifier` (the seed) directly. Defensive: a store without
  // getItemStatus (test fakes) just contributes nothing here.
  const root = typeof dispatchStore.getItemStatus === 'function'
    ? await Promise.resolve(dispatchStore.getItemStatus(urlKey, runId)).catch(() => null)
    : null;
  // LIN-2934 (S6): a GENERAL (goal-only) autopilot anchor's own row carries no
  // `issueIdentifier`, so it can never land in `ids` and is otherwise invisible
  // to getRunsForIssues' per-issue queries - same anchor-aware construction
  // the materializer's `_collectRunIssues`/`anchorsOut` already use (see
  // getRunsForIssues' own `extraItems` doc).
  let anchorExtraItem = null;
  if (root?.issueIdentifier) {
    ids.add(root.issueIdentifier);
  } else if (root && root.kind === 'autopilot') {
    anchorExtraItem = root;
  }
  // LIN-3975 (review finding 1): a wake (or reply) on another issue that continues this run carries the
  // run's `runId` (inherited from its anchor) but no `reportsTo` stamp, so the `reportsTo` reads
  // above never see its issue. The group read adds those issues, so the rebuilt run holds the attempt
  // the task page links to it. `runId` is the group key the ledger joins by (`_runForGroup`).
  const projection = { issueIdentifier: 1 };
  const [live, hist, liveGroup, histGroup] = await Promise.all([
    Promise.resolve(dispatchStore.listItems(urlKey, { reportsTo: runId, projection })).catch(() => []),
    Promise.resolve(dispatchStore.listHistory(urlKey, { reportsTo: runId, projection })).catch(() => ({ items: [] })),
    Promise.resolve(dispatchStore.listItems(urlKey, { runId: runId, projection })).catch(() => []),
    Promise.resolve(dispatchStore.listHistory(urlKey, { runId: runId, projection })).catch(() => ({ items: [] }))
  ]);
  for (const r of [...(Array.isArray(live) ? live : []), ...(Array.isArray(liveGroup) ? liveGroup : [])]) {
    if (r?.issueIdentifier) ids.add(r.issueIdentifier);
  }
  for (const r of [...(hist?.items || []), ...(histGroup?.items || [])]) if (r?.issueIdentifier) ids.add(r.issueIdentifier);

  if (!ids.size && !anchorExtraItem) return null;
  const rebuilt = await getRunsForIssues(urlKey, deps, [...ids], {
    lean: false,
    extraItems: anchorExtraItem ? [anchorExtraItem] : []
  });
  return rebuilt.find(s => String(s.runId) === String(runId)) || null;
}

/**
 * One run by id: the point read, then (unless `fallback: false`) the
 * whole-workspace read for the cases the point read cannot reach - a historical
 * inference-grouped run (no explicit `reportsTo` stamps) or one whose loops
 * carry no `issueIdentifier`. The fallback uses the caller's own `deps`, so a
 * caller that enriches its whole-workspace read (e.g. with an `issueGraph`) keeps
 * that. Found / not-found is therefore identical to the old whole-workspace
 * `.find`; only the common case got cheap.
 *
 * @param {string} urlKey
 * @param {string} runId
 * @param {Object} deps - `{dispatchStore, agentStatusStore, ...}` as `getRunsForWorkspace` takes
 * @param {{fallback?: boolean}} [opts]
 * @returns {Promise<Object|null>}
 */
export async function readRunById(urlKey, runId, deps, { fallback = true } = {}) {
  const hit = await pointReadRun(urlKey, runId, deps);
  if (hit || !fallback) return hit;
  const runs = await getRunsForWorkspace(urlKey, deps);
  return runs.find(s => String(s.runId) === String(runId)) || null;
}
