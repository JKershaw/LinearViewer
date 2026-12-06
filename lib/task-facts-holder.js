// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/task-facts-holder.js — the server-side holder of each workspace's issue set (LIN-4068 D4).
 *
 * `/state` and the task page need a task's subtree and must never wait on a provider (LIN-3324: a poll makes no provider
 * call). So the set is held here, one entry per workspace (`urlKey`), separate from the workspace issues memo
 * (`lib/workspace-issues-memo.js`). The holder only ever holds a COMPLETE set, so completeness is decided once, at the
 * write, and a partial set is never served.
 *
 * Three parts for the task facts, kept apart so that a reader cannot reach a fetch (LIN-4648 adds the page copy's parts
 * after them: the page gate `pageCopyRefusalOf`, the reader `createPageCopyReader` and the change handler
 * `createWorkspaceChangeHandler`):
 *  - `createTaskFactsHolder` — the holder. `write` applies the gate; `read` is read-only and answers `incomplete` with a
 *    reason when the set is cold or does not hold the task. It starts nothing.
 *  - `createTaskFactsRefresh` — the refresh trigger. Single-flight and rate-limited per slot (the workspace's task-facts
 *    slot, and one per page copy's entry key, LIN-4648), and the only thing here that calls a provider. Its caller is
 *    the only holder of the workspace object and `accountId` it needs.
 *  - The write gate (`gateRefusalOf`): a set is written only when every binding was read (`degradeSecondary: false`
 *    rethrows a failed one), none was truncated, none was degraded, no team was applied, and no mock set was used.
 *
 * LIN-4648 adds the page copy: the same holder also holds raw tracker reads (`fetchRawProjects` in server.js) that Home,
 * Backlog, Search and "see more" are served from, for a provider that declares it (`provider.pageCopy`, Jira). One read,
 * two views: the task-facts entry above (per workspace, complete sets only, unchanged) and the page copies.
 *
 * A page copy is a read made with one person's credential and one team scope, so it is addressed by its ENTRY KEY,
 * `(urlKey, accountId, resolved teamId or null)`, and so is everything that fills or waits on it: the copy, its refresh's
 * single-flight slot, its attempt floor, the fetch arguments and the write. Nothing about a page copy is looked up by
 * workspace alone, so one member's page is never filled by, nor waits on, another member's read (Jira results are the
 * caller's permissions: the providers Lesson on create metadata, LIN-4451).
 *
 *  - The page gate (`pageCopyRefusalOf`) holds a capped read (Jira's to-do, done and epic caps) but never a read with a
 *    failed tier, a degraded source, a mock set, an unexplained truncation, or a provider that does not declare it.
 *  - A change made through Harbour (`markChanged`) bumps the workspace's generation: every copy of the workspace is dirty
 *    and is not served. A read records the generation it started under, and its write is refused if the generation has
 *    moved, so a read in flight when the change landed can never land the pre-change data as clean.
 *  - Task-facts readers keep refusing a capped set: a capped page copy never reaches the task-facts entry (its gate is
 *    unchanged), and a task page's `invalidate` drops only the task-facts entry, never a page copy.
 */

import { buildSubtreeIndex } from './subtree-index.js';
import { withInverseRelations } from './graph-features.js';

/** A complete set older than this is cold: a read answers `incomplete` and says why. */
export const SERVE_MAX_AGE_MS = 5 * 60 * 1000;
/** A refresh starts only once the entry is older than this, whatever the reason it was asked for. */
export const REFRESH_AFTER_MS = 2 * 60 * 1000;
/** Refresh attempts, failed ones included, are at least this far apart per slot (the task-facts slot, and each page copy's entry key). */
export const ATTEMPT_FLOOR_MS = 60 * 1000;
/**
 * LIN-4648: page copies held per workspace at most (accounts × teams). The least recently read goes first, so a busy
 * workspace keeps the copies its people are using and the process memory cannot grow without limit.
 */
export const PAGE_COPIES_PER_WORKSPACE = 24;

/**
 * The write gate. Returns the reason a fetch result may not be held, or null when it may.
 *
 * `fetchAndPrepareProjects` returns `stateIssues` and writes nothing; its callers pass the result here. `selectedTeamId`
 * is the team the fetch actually applied (`matchTeamId` can drop a requested team to unscoped), not the one requested.
 *
 * @param {Object|null|undefined} fetched - `fetchAndPrepareProjects`'s result
 * @returns {string|null} 'no-set' | 'mock' | 'truncated' | 'degraded' | 'team', or null
 */
export function gateRefusalOf(fetched) {
  if (!fetched || !Array.isArray(fetched.stateIssues)) return 'no-set';
  // LIN-4648: a page served from a held copy prepares an older read; writing it again would date it now.
  if (fetched.fromCopy) return 'copy';
  if (fetched.stateMock) return 'mock';
  if (fetched.truncated) return 'truncated';
  if (Array.isArray(fetched.degradedSources) && fetched.degradedSources.length > 0) return 'degraded';
  if (fetched.selectedTeamId) return 'team';
  return null;
}

/**
 * LIN-4648: the page gate. Returns the reason a raw read may not be held as a page copy, or null when it may.
 *
 * A truncated read is held only when the provider says why and no tier failed: an empty `failedTiers` list means caps
 * alone (Jira's to-do, done and epic caps, and since LIN-4658 the in-progress cap a page's read takes with `allowCut`),
 * which the page names with its notice from the held `cappedTiers` (lib/components/read-notice.js).
 * A failed tier is never held (LIN-4500: a failed read is never an empty success), nor is a truncation with no reason
 * (`failedTiers` null: every provider but Jira).
 *
 * @param {Object|null|undefined} raw - `fetchRawProjects`'s result
 * @returns {string|null} 'no-set' | 'provider' | 'mock' | 'degraded' | 'failed-tier' | 'truncated', or null
 */
export function pageCopyRefusalOf(raw) {
  if (!raw || !Array.isArray(raw.issues)) return 'no-set';
  if (raw.pageCopy !== true) return 'provider';
  if (raw.stateMock) return 'mock';
  if (Array.isArray(raw.degradedSources) && raw.degradedSources.length > 0) return 'degraded';
  if (Array.isArray(raw.failedTiers) && raw.failedTiers.length > 0) return 'failed-tier';
  if (raw.truncated && !Array.isArray(raw.failedTiers)) return 'truncated';
  return null;
}

/** LIN-4648: the entry key's part below the workspace. An account and a team never contain the separator. */
const subKeyOf = ({ accountId = null, teamId = null }) => `${accountId ?? ''}\u0000${teamId ?? ''}`;

/**
 * The holder.
 *
 * @param {Object} [deps]
 * @param {Function} [deps.now] - () → epoch ms
 * @returns {{write: Function, read: Function, ageOf: Function, invalidate: Function}}
 */
export function createTaskFactsHolder({ now = () => Date.now() } = {}) {
  /** @type {Map<string, {issues: Array, index: Array, identifiers: Set<string>, fetchedAt: number}>} */
  const entries = new Map();
  /** LIN-4648: the page copies, per workspace, by entry key. @type {Map<string, Map<string, Object>>} */
  const pages = new Map();
  /** LIN-4648: each workspace's change generation; a copy written under an older one is dirty. */
  const generations = new Map();

  /**
   * Hold a fetch result if it passes the gate. Writes nothing otherwise: an older complete entry stays and ages cold.
   * @param {string} urlKey
   * @param {Object} fetched - `fetchAndPrepareProjects`'s result
   * @param {{index?: Array|null}} [opts] - `index`: the index already built over `fetched.stateIssues` (Home's gather
   *   returns it as `roots`), reused instead of built a second time on the request path; built here when absent
   * @returns {{written: boolean, refusal: string|null}}
   */
  function write(urlKey, fetched, { index: prebuilt = null } = {}) {
    const refusal = gateRefusalOf(fetched);
    if (refusal || !urlKey) return { written: false, refusal: refusal || 'no-urlkey' };
    const index = prebuilt || withInverseRelations([buildSubtreeIndex(fetched.stateIssues)])[0];
    const identifiers = new Set();
    const visit = (node) => {
      identifiers.add(node.issue.identifier);
      node.children.forEach(visit);
    };
    index.forEach(visit);
    entries.set(urlKey, { issues: fetched.stateIssues, index, identifiers, fetchedAt: now() });
    return { written: true, refusal: null };
  }

  /**
   * Drop an entry the page's own tracker read contradicts (LIN-4070 note 2). Only a private route's caller reaches this,
   * after the loader has answered `incomplete`; the next read is `cold`, and the refresh trigger fetches again.
   * @param {string} urlKey
   * @returns {boolean} whether an entry was held
   */
  function invalidate(urlKey) {
    return entries.delete(urlKey);
  }

  /** Milliseconds since the entry was written, or Infinity when there is none. */
  function ageOf(urlKey) {
    const entry = entries.get(urlKey);
    return entry ? now() - entry.fetchedAt : Infinity;
  }

  /**
   * Read-only. A complete set under 5 minutes old is served; otherwise the answer is `incomplete` with its reason:
   * `cold` (no entry, or older than 5 minutes) or `task-missing` (complete, but without the task).
   *
   * @param {string} urlKey
   * @param {{identifier?: string|null}} [opts]
   * @returns {{complete: true, issues: Array, index: Array, fetchedAt: number, ageMs: number}|{complete: false, reason: string}}
   */
  function read(urlKey, { identifier = null } = {}) {
    const entry = entries.get(urlKey);
    const age = ageOf(urlKey);
    if (!entry || age >= SERVE_MAX_AGE_MS) return { complete: false, reason: 'cold' };
    if (identifier && !entry.identifiers.has(identifier)) return { complete: false, reason: 'task-missing' };
    return { complete: true, issues: entry.issues, index: entry.index, fetchedAt: entry.fetchedAt, ageMs: age };
  }

  /** LIN-4648: the workspace's change generation (0 until its first change). */
  function generationOf(urlKey) {
    return generations.get(urlKey) || 0;
  }

  /**
   * LIN-4648: a change made through Harbour. Every page copy of the workspace (every account, every team) is dirty from
   * now on and is not served; only a read started after this call can replace it.
   * @param {string} urlKey
   */
  function markChanged(urlKey) {
    if (!urlKey) return;
    generations.set(urlKey, generationOf(urlKey) + 1);
  }

  /**
   * LIN-4648: hold a raw read as the page copy for its entry key, if it passes the page gate and no change has landed
   * since the read started (`generation`, from `generationOf` when it started). A refused write leaves any older copy
   * as it was, dirty or ageing. The workspace holds at most PAGE_COPIES_PER_WORKSPACE copies.
   *
   * @param {{urlKey: string, accountId: string, teamId: string|null}} key - the entry key; the team is the RESOLVED one
   * @param {Object} raw - `fetchRawProjects`'s result
   * @param {{generation: number}} opts
   * @returns {{written: boolean, refusal: string|null}}
   */
  function writePage(key, raw, { generation }) {
    const refusal = pageCopyRefusalOf(raw);
    if (refusal) return { written: false, refusal };
    if (!key?.urlKey) return { written: false, refusal: 'no-urlkey' };
    // A copy is one person's read: a request without an account has no key it could be served back to safely.
    if (!key.accountId) return { written: false, refusal: 'no-account' };
    if (generation !== generationOf(key.urlKey)) return { written: false, refusal: 'superseded' };
    let copies = pages.get(key.urlKey);
    if (!copies) pages.set(key.urlKey, copies = new Map());
    const t = now();
    copies.set(subKeyOf(key), { raw, fetchedAt: t, generation, lastReadAt: t });
    while (copies.size > PAGE_COPIES_PER_WORKSPACE) {
      let oldest = null;
      for (const [sub, copy] of copies) if (!oldest || copy.lastReadAt < oldest[1].lastReadAt) oldest = [sub, copy];
      copies.delete(oldest[0]);
    }
    return { written: true, refusal: null };
  }

  /**
   * LIN-4648: the copy held for one entry key, or null. Marks it read (the bound keeps what people use). The caller
   * decides what to do with its age and its dirty flag; this starts nothing.
   * @returns {{raw: Object, ageMs: number, dirty: boolean}|null}
   */
  function readPage(key) {
    const copy = pages.get(key?.urlKey)?.get(subKeyOf(key));
    if (!copy) return null;
    const t = now();
    copy.lastReadAt = t;
    return { raw: copy.raw, ageMs: t - copy.fetchedAt, dirty: copy.generation !== generationOf(key.urlKey) };
  }

  /** LIN-4648: a copy's age and dirty flag without marking it read, or null when there is none. */
  function pageStateOf(key) {
    const copy = pages.get(key?.urlKey)?.get(subKeyOf(key));
    return copy ? { ageMs: now() - copy.fetchedAt, dirty: copy.generation !== generationOf(key.urlKey) } : null;
  }

  /** LIN-4648: drop one entry key's copy (its team no longer resolves). */
  function dropPage(key) {
    return pages.get(key?.urlKey)?.delete(subKeyOf(key)) ?? false;
  }

  /**
   * LIN-4648: the per-key reset's clear (lib/key-state-holders.js). Drops the task-facts entry and every page copy of the
   * workspace, and moves its generation on, so a read that started before the reset can never land after it.
   */
  function clearWorkspace(urlKey) {
    entries.delete(urlKey);
    pages.delete(urlKey);
    markChanged(urlKey);
  }

  /** LIN-4648: how many entries the workspace holds (the task-facts entry and its page copies), for the reset's probe. */
  function countFor(urlKey) {
    return (entries.has(urlKey) ? 1 : 0) + (pages.get(urlKey)?.size ?? 0);
  }

  return { write, read, ageOf, invalidate, generationOf, markChanged, writePage, readPage, pageStateOf, dropPage, clearWorkspace, countFor };
}

/**
 * The refresh trigger. Only a private route's caller holds one; it is never handed to a loader or a router that serves
 * a public or shared page (LIN-4068 B2).
 *
 * Starts a fetch only when the entry is absent or older than 2 minutes (the same age rule for a task-missing read), no
 * fetch is already in flight for the workspace (single-flight), and the last attempt was at least 60 s ago. A failed
 * attempt counts as an attempt. A failure logs and writes nothing.
 *
 * LIN-4648 generalises the trigger by key rather than copying it. Its single-flight slots, attempt floors, fetch
 * arguments and writes are each addressed by a slot:
 *  - `refresh({urlKey, workspace, accountId, urgent})` is the task-facts slot, one per workspace, with today's meaning:
 *    an unscoped read whose complete set is written to the task-facts entry. Its read is also held as the page copy of
 *    `(urlKey, accountId, null)` when the page gate passes, because it is exactly that key's read.
 *  - `refresh.page({urlKey, workspace, accountId, teamId})` is one page copy's slot, by entry key. It fetches with THAT
 *    key's account and team and writes that key's copy only (and the task-facts entry, whose own gate refuses a team or
 *    a capped read). A dirty copy is refreshed whatever its age. One key's refresh never holds another key's slot or floor.
 *
 * @param {Object} deps
 * @param {Object} deps.holder - `createTaskFactsHolder`'s holder
 * @param {Function} deps.fetchAndPrepareProjects - the server's fetch; called with the arguments the plan fixes. Its
 *   result carries the raw read it prepared as `raw` (server.js `prepareProjects`).
 * @param {Function} [deps.now] - () → epoch ms
 * @param {Function} [deps.onError]
 * @returns {({urlKey: string, workspace: Object, accountId: string|null}) => {started: boolean, reason: string, promise?: Promise<Object>}}
 */
export function createTaskFactsRefresh({
  holder, fetchAndPrepareProjects, now = () => Date.now(),
  onError = (message, err) => console.error(message, err),
}) {
  /** slot → { urlKey, generation, promise } */
  const inFlight = new Map();
  /** slot → { urlKey, at } */
  const lastAttemptAt = new Map();
  const factsSlot = (urlKey) => `facts\u0000${urlKey}`;
  const pageSlot = (key) => `page\u0000${key.urlKey}\u0000${subKeyOf(key)}`;

  /** The rules every slot shares: single-flight, then the caller's age rule, then the attempt floor. */
  function start(slot, urlKey, { due, label, run }) {
    const pending = inFlight.get(slot);
    if (pending) return { started: false, reason: 'in-flight', promise: pending.promise };
    if (!due()) return { started: false, reason: 'fresh' };
    const t = now();
    const last = lastAttemptAt.get(slot)?.at;
    if (last !== undefined && t - last < ATTEMPT_FLOOR_MS) return { started: false, reason: 'attempt-floor' };
    lastAttemptAt.set(slot, { urlKey, at: t });
    const generation = holder.generationOf(urlKey);
    const promise = Promise.resolve()
      .then(() => run(generation))
      .catch((err) => {
        onError(`${label} refresh failed for ${urlKey}:`, err);
        return { written: false, refusal: 'failed' };
      })
      .finally(() => inFlight.delete(slot));
    inFlight.set(slot, { urlKey, generation, promise });
    return { started: true, reason: 'started', promise };
  }

  /**
   * `urgent` (LIN-4070): the caller's own tracker read says the task is live and is not in the held set (a task made after
   * the last fetch). It skips the two-minute age rule, not the in-flight rule or the 60 s attempt floor. Only the private
   * page load asks for it, and never for a hidden (canceled) task, which is never in the set.
   */
  function refresh({ urlKey, workspace, accountId = null, urgent = false }) {
    return start(factsSlot(urlKey), urlKey, {
      label: 'Task facts',
      due: () => urgent || holder.ageOf(urlKey) >= REFRESH_AFTER_MS,
      run: async (generation) => {
        const fetched = await fetchAndPrepareProjects(workspace, null, null, urlKey, { slim: true, accountId, degradeSecondary: false });
        // LIN-4648: the same read is the unscoped page copy of the account that made it.
        if (fetched?.raw && !fetched.selectedTeamId) holder.writePage({ urlKey, accountId, teamId: null }, fetched.raw, { generation });
        return holder.write(urlKey, fetched);
      },
    });
  }

  /**
   * LIN-4648: refresh one page copy, by entry key, in the background. Due when the copy is absent, dirty, or at least
   * 2 minutes old. Answers like `refresh`; a refused start ('in-flight', 'fresh', 'attempt-floor') is never an error,
   * and a page never depends on it: the page reader falls to its own read.
   * @param {{urlKey: string, workspace: Object, accountId: string, teamId?: string|null}} args
   */
  refresh.page = ({ urlKey, workspace, accountId, teamId = null }) => {
    const key = { urlKey, accountId, teamId: teamId ?? null };
    return start(pageSlot(key), urlKey, {
      label: 'Page copy',
      due: () => {
        const state = holder.pageStateOf(key);
        return !state || state.dirty || state.ageMs >= REFRESH_AFTER_MS;
      },
      run: async (generation) => {
        const fetched = await fetchAndPrepareProjects(workspace, key.teamId, null, urlKey, { slim: true, accountId, degradeSecondary: false });
        if ((fetched?.selectedTeamId ?? null) !== key.teamId) {
          // The team no longer resolves for this account: its copy is not this read, and is dropped, not overwritten.
          holder.dropPage(key);
          return { written: false, refusal: 'team-gone' };
        }
        holder.write(urlKey, fetched);
        return holder.writePage(key, fetched?.raw, { generation });
      },
    });
  };

  /**
   * LIN-4648: the refresh a page may await for its own entry key: in flight for that key, and started under the current
   * generation (a refresh that started before a change cannot clear it, so waiting on it would only delay the page).
   * @returns {Promise<Object>|null}
   */
  refresh.pageInFlightFor = (key) => {
    const pending = inFlight.get(pageSlot({ ...key, teamId: key.teamId ?? null }));
    if (!pending) return null;
    return pending.generation === holder.generationOf(key.urlKey) ? pending.promise : null;
  };

  /**
   * Forget the attempt floors for one workspace (LIN-4110), every slot of it (LIN-4648: the task-facts slot and every page
   * copy's). Only the per-key test reset calls it (lib/key-state-holders.js): a reseeded key is a new workspace as far as
   * its held set goes, and the floor left by the previous spec's reads must not hold it cold.
   * @param {string} urlKey
   */
  refresh.forget = (urlKey) => {
    for (const [slot, attempt] of lastAttemptAt) if (attempt.urlKey === urlKey) lastAttemptAt.delete(slot);
  };
  /**
   * The in-flight refresh for a key, or null (LIN-4110: a reseed waits it out so an older fetch cannot land after).
   * LIN-4648: every slot of the workspace; one promise when one is running, all of them when several are.
   */
  refresh.inFlightFor = (urlKey) => {
    const running = [...inFlight.values()].filter((pending) => pending.urlKey === urlKey).map((pending) => pending.promise);
    if (running.length === 0) return null;
    return running.length === 1 ? running[0] : Promise.all(running);
  };
  return refresh;
}

/**
 * LIN-4648: the page reader. Answers the raw read a page is prepared from, for one entry key, and starts nothing it
 * waits on except its own key's refresh:
 *  - a clean copy under the serve window (5 minutes) is served; at the refresh age (2 minutes) that key's background
 *    refresh is kicked, with that key's account and team, and the page does not wait for it;
 *  - no copy, a copy past the window, or a dirty one: the page awaits a refresh in flight for the SAME key that started
 *    after the last change, and is served what it wrote; otherwise, or if it fails or is refused, the page makes its own
 *    live read, which also writes its key's copy. A failed live read throws, exactly as the page's read always has.
 *
 * Only a request with an account is served from a copy: the copy is that person's read.
 *
 * @param {Object} deps
 * @param {Object} deps.holder - `createTaskFactsHolder`'s holder
 * @param {Function} deps.refresh - `createTaskFactsRefresh`'s trigger
 * @param {Function} deps.fetchRawProjects - `(workspace, teamId, mockOverride, {slim, accountId, degradeSecondary})`
 * @param {Function} [deps.onError]
 * @returns {({workspace: Object, teamId: string|null, accountId: string|null, slim?: boolean}) => Promise<{raw: Object, source: 'copy'|'awaited'|'live'}>}
 */
export function createPageCopyReader({ holder, refresh, fetchRawProjects, onError = (message, err) => console.error(message, err) }) {
  return async function readPageCopy({ workspace, teamId = null, accountId = null, slim = false }) {
    const urlKey = workspace?.urlKey;
    const key = { urlKey, accountId, teamId: teamId || null };
    if (urlKey && accountId) {
      const held = holder.readPage(key);
      if (held && !held.dirty && held.ageMs < SERVE_MAX_AGE_MS) {
        if (held.ageMs >= REFRESH_AFTER_MS) {
          try {
            refresh.page({ urlKey, workspace, accountId, teamId: key.teamId });
          } catch (err) {
            onError(`Page copy refresh could not start for ${urlKey}:`, err);
          }
        }
        return { raw: held.raw, source: 'copy' };
      }
      const pending = refresh.pageInFlightFor(key);
      if (pending) {
        const result = await pending.catch(() => null);
        const after = result?.written ? holder.readPage(key) : null;
        if (after && !after.dirty) return { raw: after.raw, source: 'awaited' };
      }
    }
    const generation = holder.generationOf(urlKey);
    const raw = await fetchRawProjects(workspace, teamId, null, { slim, accountId, degradeSecondary: false });
    if (urlKey && accountId) holder.writePage({ urlKey, accountId, teamId: raw?.selectedTeamId ?? null }, raw, { generation });
    return { raw, source: 'live' };
  };
}

/**
 * LIN-4648 decision 7: what "the workspace changed" does (installed by server.js through lib/tracker-changes.js).
 * It (a) marks every page copy of the workspace dirty, all accounts and all teams, and (b) starts one refresh: the writer's
 * own unscoped copy `(urlKey, writer's accountId, null)`, under the writer's credential, and only when the write site
 * holds the writer's workspace object and that workspace serves page copies. Every other copy, the writer's team copies
 * included, is dirty only: its next page is a live read under its own credential, which refreshes it.
 *
 * @param {Object} deps
 * @param {Object} deps.holder - `createTaskFactsHolder`'s holder
 * @param {Function} deps.refresh - `createTaskFactsRefresh`'s trigger
 * @param {(workspace: Object) => boolean} deps.servesPageCopy - server.js's provider declaration check
 * @returns {(change: {urlKey: string, accountId?: string|null, workspace?: Object|null}) => void}
 */
export function createWorkspaceChangeHandler({ holder, refresh, servesPageCopy }) {
  return function onWorkspaceChange({ urlKey, accountId = null, workspace = null }) {
    if (!urlKey) return;
    holder.markChanged(urlKey);
    if (workspace && accountId && workspace.urlKey === urlKey && servesPageCopy(workspace)) {
      refresh.page({ urlKey, workspace, accountId, teamId: null });
    }
  };
}
