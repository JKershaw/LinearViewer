// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * How long a workspace keeps its prompt traces (LIN-4638).
 *
 * Prompt traces (`prompt-traces`, lib/prompt-trace-store.js) hold rendered ticket
 * text and model output. LIN-3157/LIN-3163 made them lifetime-retained, which
 * suits Harbour's own workspace and not a company Jira. So retention is now a
 * **workspace** preference, `preferences.traceRetentionDays`: traces belong to a
 * workspace (`urlKey`), not to a person, and the ownership rule in
 * lib/workspace-preferences.js (LIN-1331) puts a setting shared by everyone
 * there. An account-level value would mean nothing for a record several accounts
 * share.
 *
 * The default is to keep forever, for every workspace: nothing in the code can
 * say which workspace is "Harbour's own", so it keeps forever by the same rule
 * as everyone until its owner picks a shorter time.
 *
 * Fail-safe toward keeping: a missing, null, malformed or unlisted value reads
 * as forever (`readTraceRetentionDays` returns null), and the sweep deletes only
 * for a value on the fixed list. The sweep deletes by workspace, never across
 * the collection: `PromptTraceStore.deleteOlderThan(urlKey, cutoff)`.
 */

/** The choices a workspace owner can pick. Anything else is "forever". */
export const TRACE_RETENTION_DAYS = Object.freeze([7, 30, 90, 365]);

/** The form value for "keep forever" (stored as null). */
export const TRACE_RETENTION_FOREVER = 'forever';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The retention in days a stored value means, or null for forever.
 * Only an exact listed number counts: a string, 0, a negative, a fraction or an
 * unlisted number is forever, so a bad value can never delete anything.
 * @param {*} value - `preferences.traceRetentionDays` as stored
 * @returns {number|null}
 */
export function readTraceRetentionDays(value) {
  return typeof value === 'number' && TRACE_RETENTION_DAYS.includes(value) ? value : null;
}

/**
 * Parses the Settings form value: 'forever' → null, a listed day count (as a
 * string or number) → that number. Anything else → undefined (refused).
 * @param {*} raw
 * @returns {number|null|undefined}
 */
export function parseTraceRetentionChoice(raw) {
  if (raw === TRACE_RETENTION_FOREVER) return null;
  const text = typeof raw === 'number' ? String(raw) : raw;
  if (typeof text !== 'string' || !/^\d+$/.test(text)) return undefined;
  const days = Number(text);
  return TRACE_RETENTION_DAYS.includes(days) ? days : undefined;
}

/** How a retention reads on Settings and in the change log. */
export function traceRetentionWords(days) {
  const d = readTraceRetentionDays(days);
  if (d === null) return 'Forever';
  if (d === 365) return '1 year';
  return `${d} days`;
}

/**
 * One sweep over every workspace whose owner set a retention: deletes that
 * workspace's traces older than its retention. Workspaces with no setting are
 * never touched. A failing preference read deletes nothing (it throws to the
 * caller, the hourly loop, which logs it); one workspace's delete failing does
 * not stop the others.
 *
 * @param {Object} deps
 * @param {{listTraceRetentionSettings: Function}} deps.workspacePreferencesStore
 * @param {{deleteOlderThan: Function}} deps.promptTraceStore
 * @param {Date} [deps.now]
 * @param {{error: Function}} [deps.logger]
 * @returns {Promise<{workspaces: number, removed: number}>}
 */
export async function sweepTraceRetention({ workspacePreferencesStore, promptTraceStore, now = new Date(), logger = console }) {
  if (!workspacePreferencesStore || !promptTraceStore) return { workspaces: 0, removed: 0 };
  const settings = await workspacePreferencesStore.listTraceRetentionSettings();
  let workspaces = 0;
  let removed = 0;
  for (const { urlKey, days: stored } of settings || []) {
    const days = readTraceRetentionDays(stored);
    if (!urlKey || typeof urlKey !== 'string' || days === null) continue;
    const cutoff = new Date(now.getTime() - days * DAY_MS);
    try {
      const n = await promptTraceStore.deleteOlderThan(urlKey, cutoff);
      workspaces++;
      removed += n;
    } catch (err) {
      logger.error(`Prompt trace retention: delete failed for one workspace:`, err);
    }
  }
  return { workspaces, removed };
}
