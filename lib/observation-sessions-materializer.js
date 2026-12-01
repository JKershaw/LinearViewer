/**
 * Observation sessions materializer (LIN-623).
 *
 * Keeps the durable `observation-sessions` read-model current by recomputing the
 * sessions a write touches, at write time. Wired into `DispatchQueueStore` and
 * `AgentStatusStore` via their `onWrite` hooks (server.js); every recompute reuses
 * the SAME pure builders the live feed runs (`getSessionsForIssues` →
 * `_buildLoops`/`_buildSessions`; every history read asks for the step view, `withLineage`, as the live read does,
 * LIN-4623), so the projection can never drift from the live
 * reconstruction.
 *
 * Two correctness pillars:
 *
 *  1. **Recompute unit = the issue SET a session touches, not the session.**
 *     `_buildLoops` derives each agent-status match window from the *next dispatch
 *     of the same issue*, so a session is only faithful when EVERY dispatch of
 *     EVERY issue it touches is present. We therefore expand each target session to
 *     its full issue closure (seed + every explicit worker's issue, discovered via
 *     the {urlKey, sessionId} index, PLUS every followUpTo descendant of the seed/
 *     workers, discovered via a downward followUpTo BFS — LIN-1307) and build over
 *     that whole closure.
 *
 *  2. **Only upsert TARGET sessions.** Building over a closure can surface *other*
 *     sessions that merely share an issue but whose own closure isn't fully loaded;
 *     those would be partial/wrong, so we write only the sessions we set out to
 *     rebuild. A target that no longer reconstructs (all its rows aged out) has its
 *     doc removed.
 *
 * Why explicit-`sessionId` recompute is byte-identical to the full build, while the
 * historical inference path is not at risk: modern runs forward-stamp `sessionId`
 * (LIN-599), so their grouping is order-independent — restricting the build to the
 * touched issues yields identical session docs. Pre-`sessionId` historical sessions
 * are reconstructed only by inference and are static (they receive no new writes),
 * so they are *only ever* materialized by `backfillWorkspace` (a full live build,
 * byte-identical) and never hit this incremental path. The read-miss live fallback
 * is the final backstop for any workspace not yet backfilled.
 *
 * All work is best-effort and fully detached: a failure here must never affect the
 * dispatch/status write it rode in on. Per-key coalescing collapses the frequent
 * heartbeat writes (feedback / agent-status) into bounded rebuild work.
 */

import { getSessionsForIssues, getSessionsForWorkspace } from './pipeline-loops.js';
import { readHorizonStart } from './read-horizon.js';
import { stepViewItemFields } from './step-state.js';

/**
 * @param {Object} deps
 * @param {Object} deps.dispatchStore
 * @param {Object} deps.agentStatusStore
 * @param {Object} deps.observationSessionsStore
 * @param {Function} [deps.resolveWorkspaceTitles] - LIN-962/1986: optional
 *   off-hot-path title source, `(urlKey, ownerAccountId) => Promise<Map|Object of
 *   {identifier → title}>`, owner-scoped. When wired, resolves a real task title
 *   onto loops whose dispatch data lacked one, so the Observation Level-2 card
 *   shows a title instead of a bare identifier. Absent (or failing) → no
 *   enrichment; behaviour is byte-identical to before.
 * @returns {{rebuildForWrite: Function, backfillWorkspace: Function}}
 */
export function createObservationMaterializer({ dispatchStore, agentStatusStore, observationSessionsStore, resolveWorkspaceTitles = null }) {
  if (!dispatchStore || !agentStatusStore || !observationSessionsStore) {
    throw new Error('observation materializer: dispatchStore, agentStatusStore and observationSessionsStore are required');
  }
  const loopDeps = { dispatchStore, agentStatusStore };

  /**
   * LIN-1986: distinct `dispatchedBy` values among loops actually missing a
   * title, in stable batch order — which is also most-recent-session-first,
   * since `_buildSessions` sorts `sessions` that way before `_enrichTitles` ever
   * sees them (lib/pipeline-loops.js). Title resolution is workspace-scoped, not
   * per-loop-owner-scoped (one `{identifier→title}` map applies to the whole
   * batch), so any candidate here is a legitimate credential owner for this
   * urlKey — "which one" only needs to land on one that actually RESOLVES, which
   * `_enrichTitles` below tries in this order. Returns [] when every candidate
   * loop's `dispatchedBy` is null (agent-status-only-derived loops, or
   * pre-LIN-1948 historical dispatches) — the bounded residual tracked by
   * LIN-2099.
   *
   * @param {Array<Object>} sessions
   * @returns {Array<string>}
   */
  function _deriveOwnerCandidates(sessions) {
    const seen = new Set();
    const candidates = [];
    for (const s of sessions) {
      for (const l of (s.loops || [])) {
        if (l && l.issueIdentifier && !l.issueTitle && l.dispatchedBy && !seen.has(l.dispatchedBy)) {
          seen.add(l.dispatchedBy);
          candidates.push(l.dispatchedBy);
        }
      }
    }
    return candidates;
  }

  /**
   * LIN-962: resolve a real task title onto any loop whose dispatch/agent-status
   * data never carried one. `issueTitle` is an OPTIONAL dispatch field — the
   * autopilot anchor hardcodes it null — so without this the card's `seedTitle`
   * (routes/dashboard.js) degrades to the identifier and the client's id-once
   * guard drops the name line, leaving the card with no title at all.
   *
   * This is the read/serve seam: titles are resolved ONCE here (off the hot poll
   * path — the feed stays pure-Mongo) and baked onto the stored session, so
   * re-materialization backfills existing title-less sessions for free (AC-3),
   * with no Linear call added to the per-poll feed.
   *
   * LIN-1986: `resolveWorkspaceTitles` is now owner-scoped, so the owner is
   * derived here from data already in scope (`_deriveOwnerCandidates`) rather
   * than threaded in from `onWrite`/`backfillWorkspace`. A batch can carry more
   * than one distinct dispatcher; candidates are equally LEGITIMATE (each really
   * did dispatch work against this urlKey) but not equally LIVE (a candidate's
   * own session/token may since have lapsed — the population LIN-1983 is about),
   * so each is tried in order until one actually resolves a non-empty map,
   * rather than stopping at the first non-null candidate.
   *
   * Best-effort and null-safe by construction: no resolver wired, nothing missing,
   * no derivable owner, or a resolver that throws all leave loops exactly as
   * built — degrading to today's identifier-only display, never worse. We only
   * ever populate a REAL, distinct title (never the identifier itself), so the
   * id-once guard can never re-print `LIN-701 LIN-701` (AC-2 held by
   * construction).
   *
   * @param {string} urlKey
   * @param {Array<Object>} sessions - built session docs, mutated in place
   */
  async function _enrichTitles(urlKey, sessions) {
    if (typeof resolveWorkspaceTitles !== 'function') return;
    // Only pay for a title lookup when a loop is actually missing one.
    const missing = new Set();
    for (const s of sessions) {
      for (const l of (s.loops || [])) {
        if (l && l.issueIdentifier && !l.issueTitle) missing.add(l.issueIdentifier);
      }
    }
    if (missing.size === 0) return;

    const candidates = _deriveOwnerCandidates(sessions);
    if (candidates.length === 0) return; // no derivable owner — LIN-2099 residual

    let titles = null;
    for (const ownerAccountId of candidates) {
      let result;
      try {
        result = await resolveWorkspaceTitles(urlKey, ownerAccountId);
      } catch (err) {
        console.error('observation materializer title resolve error:', err?.message || err);
        return; // degrade to identifier-only, never worse
      }
      // `Object.keys` doesn't see a Map's entries — resolveWorkspaceTitles may
      // return either shape (see `lookup` below), so check size the same way.
      const resultSize = result instanceof Map ? result.size : (result ? Object.keys(result).length : 0);
      if (resultSize > 0) {
        titles = result;
        break;
      }
    }
    if (!titles) return;
    const lookup = (titles instanceof Map) ? (id => titles.get(id)) : (id => titles[id]);

    for (const s of sessions) {
      for (const l of (s.loops || [])) {
        if (l && l.issueIdentifier && !l.issueTitle) {
          const title = lookup(l.issueIdentifier);
          // Never write the identifier back as the title — that would defeat the
          // id-once guard. Only accept a real, distinct title string.
          if (title && title !== l.issueIdentifier) l.issueTitle = title;
        }
      }
    }
  }

  // Optional, late-assigned background hook (LIN-632): fire-and-forget summary
  // precompute when a session is (re)materialized, so the first user click on
  // "Summarise this session" is usually a cache hit. Held in a settable slot so
  // it can be wired AFTER the summary cache store exists (mirroring the store
  // `onWrite` late-assignment in server.js). The hook itself owns the
  // terminal-only gate, the cache check, and graceful skip when no key is set —
  // the materializer just offers it every upserted target session.
  const summaryPrecompute = { fn: null };

  // ── Per-key coalescing for incremental rebuilds ──────────────────────────────
  // Heartbeat writes (dispatch feedback / agent-status) fire very frequently. If a
  // rebuild for a key is already running, mark it dirty and let a single trailing
  // run capture the latest state, rather than piling up redundant concurrent work.
  const inflight = new Map();
  function coalesce(key, fn) {
    const existing = inflight.get(key);
    if (existing) {
      existing.dirty = true;
      return existing.tail;
    }
    const entry = { dirty: false };
    const runOnce = () => Promise.resolve()
      .then(fn)
      .catch(err => console.error('observation materializer rebuild error:', err?.message || err));
    const loop = () => runOnce().then(() => {
      if (entry.dirty) { entry.dirty = false; return loop(); }
      inflight.delete(key);
    });
    entry.tail = loop();
    inflight.set(key, entry);
    return entry.tail;
  }

  // ── Backfill in-flight guard ─────────────────────────────────────────────────
  // A one-time full build per workspace; collapse the burst of read-miss polls
  // (every 5s until the marker is set) into one run.
  const backfillInflight = new Map();

  /**
   * Discover the autopilot session ids that touch a given issue: every dispatch on
   * that issue is either an autopilot anchor (its own id is the session id) or a
   * worker that carries the spawning session's id.
   *
   * @param {string} urlKey
   * @param {string} issueIdentifier
   * @returns {Promise<Set<string>>}
   */
  async function _sessionsTouchingIssue(urlKey, issueIdentifier) {
    const targets = new Set();
    // LIN-3161 (LIN-3157 A1): bound the history read on the shared 30-day
    // horizon (matching lib/pipeline-loops.js), so a lifetime-retained
    // dispatch-history cannot re-derive sessions older than the read window.
    const since = readHorizonStart();
    const [hist, live] = await Promise.all([
      dispatchStore.listHistory(urlKey, { issueIdentifier, since, withLineage: true }),
      Promise.resolve(dispatchStore.listItems(urlKey, { issueIdentifier }))
    ]);
    const rows = [...(hist.items || []), ...(live || [])];
    for (const row of rows) {
      if (row.kind === 'autopilot') { targets.add(row.id); continue; }
      if (row.sessionId) { targets.add(row.sessionId); continue; }
      if (row.followUpTo) {
        // LIN-1341: a stamped row's durable group id IS the target session, O(1)
        // — no chain walk needed, and (unlike the legacy walk below) it also
        // covers a follow-up on a standalone/manual root, closing the old skip
        // for that case. The standalone root itself still never leaks into the
        // Autopilot feed: `isStandaloneSession` filters it out at read time
        // regardless of whether the materializer tracks its doc.
        if (row.sessionGroupId) { targets.add(row.sessionGroupId); continue; }
        // LIN-1307 fallback: a pre-LIN-1341 follow-up-only row (no sessionId,
        // not autopilot, no sessionGroupId) is invisible to the two checks
        // above — resolve its followUpTo chain to the root anchor and target
        // THAT session instead, mirroring pipeline-loops.js `_buildSessions`
        // pass 2.5b's upward `resolveChainRoot`. A standalone/manual root (its
        // own dispatch, no sessionId) is skipped here: those sessions stay
        // live-only by design, matching the write-trigger gap-1 fix and the
        // M1 test below.
        const root = await dispatchStore.resolveFollowUpRoot(urlKey, row.id);
        if (root) {
          if (root.kind === 'autopilot') targets.add(root.id);
          else if (root.sessionId) targets.add(root.sessionId);
        }
      }
    }
    return targets;
  }

  /**
   * The full set of issues a session touches: its seed (the anchor dispatch's
   * issue) plus every explicit worker's issue, discovered via the {urlKey,
   * sessionId} index across both history and the live queue.
   *
   * @param {string} urlKey
   * @param {string} sessionId
   * @param {Set<string>} into - accumulate issue identifiers here
   * @param {Map<string, Object>} [anchorsOut] - LIN-2934 R1: when supplied,
   *   receives `sessionId -> anchor` for a GENERAL (goal-only) autopilot
   *   anchor — one whose own row carries no `issueIdentifier`, so it can never
   *   be added to `into` and is otherwise structurally invisible to
   *   `getSessionsForIssues`'s per-issue queries (see that function's own
   *   `extraItems` doc). A scoped run's anchor never lands here — its
   *   `issueIdentifier` already flows through `into` the normal way.
   */
  async function _collectSessionIssues(urlKey, sessionId, into, anchorsOut = null) {
    // LIN-3161: all three reads below carry the same horizon `since`. The
    // followUpTo BFS is safe to bound too: a child is always dispatched after
    // its parent, so a child of an in-window parent is itself in-window.
    const since = readHorizonStart();
    const [anchor, hist, live] = await Promise.all([
      Promise.resolve(dispatchStore.getItemStatus(urlKey, sessionId)),
      dispatchStore.listHistory(urlKey, { sessionId, since, withLineage: true }),
      Promise.resolve(dispatchStore.listItems(urlKey, { sessionId }))
    ]);
    if (anchor && anchor.issueIdentifier) {
      into.add(anchor.issueIdentifier);
    } else if (anchor && anchor.kind === 'autopilot' && anchorsOut) {
      // LIN-4623: the anchor is read by id, so it carries the step view the history reads ask for (`withLineage`)
      // from the store's own read of it (`stepViewOfId`), or the Loop built from it would not read its step.
      const view = typeof dispatchStore.stepViewOfId === 'function' ? await dispatchStore.stepViewOfId(urlKey, sessionId) : null;
      anchorsOut.set(sessionId, view ? { ...anchor, ...stepViewItemFields(view) } : anchor);
    }
    const ownIds = new Set([sessionId]);
    for (const it of hist.items || []) { if (it.issueIdentifier) into.add(it.issueIdentifier); ownIds.add(it.id); }
    for (const it of live || []) { if (it.issueIdentifier) into.add(it.issueIdentifier); ownIds.add(it.id); }

    // LIN-1341: durable-group discovery. A single {urlKey, sessionGroupId} query
    // (indexed — lib/db-indexes.js) gathers every row stamped into this session's
    // group directly, no walk needed — this composes with (does not replace) the
    // followUpTo BFS below, which stays the only path to a genuinely pre-field
    // (unstamped) descendant. A stamped descendant of a stamped row is ALWAYS
    // stamped with this SAME group id (inheritance is unconditional at ingest),
    // so nothing the BFS would find is missed by skipping stamped rows twice.
    const [groupHist, groupLive] = await Promise.all([
      dispatchStore.listHistory(urlKey, { sessionGroupId: sessionId, since, withLineage: true }),
      Promise.resolve(dispatchStore.listItems(urlKey, { sessionGroupId: sessionId }))
    ]);
    for (const it of [...(groupHist.items || []), ...(groupLive || [])]) {
      if (it.issueIdentifier) into.add(it.issueIdentifier);
      ownIds.add(it.id);
    }

    // LIN-1307: downward followUpTo BFS. A follow-up loop (the reply box)
    // carries no sessionId, so it's invisible to the {urlKey, sessionId} index
    // above — discover it (and any chained follow-up of it) by walking
    // followUpTo forward from every dispatch id this session directly owns (the
    // anchor + its workers), the opposite direction of `_sessionsTouchingIssue`'s
    // upward walk. Cycle-guarded via `visited`; a missing/aged-out edge just
    // yields no children for that branch (degraded-but-safe, never throws).
    const visited = new Set(ownIds);
    let frontier = [...ownIds];
    while (frontier.length) {
      const [histChildren, liveChildren] = await Promise.all([
        dispatchStore.listHistory(urlKey, { followUpTo: { $in: frontier }, since, withLineage: true }),
        Promise.resolve(dispatchStore.listItems(urlKey, { followUpTo: { $in: frontier } }))
      ]);
      const children = [...(histChildren.items || []), ...(liveChildren || [])];
      const next = [];
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        if (child.issueIdentifier) into.add(child.issueIdentifier);
        next.push(child.id);
      }
      frontier = next;
    }
  }

  async function _doRebuild(urlKey, { sessionId, issueIdentifier }) {
    // 1. Resolve which sessions to rebuild.
    const targets = new Set();
    if (sessionId) {
      targets.add(sessionId);
    } else if (issueIdentifier) {
      for (const s of await _sessionsTouchingIssue(urlKey, issueIdentifier)) targets.add(s);
    }
    if (targets.size === 0) return; // write doesn't belong to any feed session

    // 2. Expand every target to its full issue closure (correctness pillar 1).
    const issueClosure = new Set();
    // LIN-2934 R1: sessionId -> a GENERAL (goal-only) autopilot anchor whose
    // own row carries no issueIdentifier — collected alongside the closure
    // since such an anchor can never contribute one, and is otherwise
    // invisible to step 3's per-issue queries. See `getSessionsForIssues`'s
    // `extraItems` doc and `_collectSessionIssues`'s `anchorsOut` doc.
    const anchorItems = new Map();
    if (issueIdentifier) issueClosure.add(issueIdentifier);
    for (const s of targets) await _collectSessionIssues(urlKey, s, issueClosure, anchorItems);
    if (issueClosure.size === 0 && anchorItems.size === 0) {
      // No discoverable issues, and no anchorless anchor either, for the
      // target(s) — their rows are gone; drop docs.
      for (const s of targets) await observationSessionsStore.removeSession(urlKey, s);
      return;
    }

    // 3. Rebuild over the closure (plus any anchorless anchors) using the SAME
    // builders the live feed runs.
    const built = await getSessionsForIssues(urlKey, loopDeps, [...issueClosure], { lean: true, extraItems: [...anchorItems.values()] });
    // 3a. Resolve real task titles onto title-less loops before persisting (LIN-962).
    await _enrichTitles(urlKey, built);
    const builtById = new Map(built.map(s => [s.sessionId, s]));

    // 4. Persist ONLY the target sessions (correctness pillar 2).
    for (const s of targets) {
      const session = builtById.get(s);
      if (session) {
        await observationSessionsStore.upsertSession(urlKey, session);
        // 5. Best-effort background summary precompute (LIN-632). Fully detached:
        // a failure here must never affect the read-model write it rode in on.
        if (summaryPrecompute.fn) {
          Promise.resolve(summaryPrecompute.fn(urlKey, session)).catch(() => {});
        }
      } else {
        await observationSessionsStore.removeSession(urlKey, s);
      }
    }
  }

  /**
   * Recompute the read-model for the session(s) a write touches. Fire-and-forget
   * safe (the store hooks already detach + swallow); returns a promise for tests.
   *
   * @param {string} urlKey
   * @param {{sessionId?: string|null, issueIdentifier?: string|null}} payload
   * @returns {Promise<void>}
   */
  function rebuildForWrite(urlKey, { sessionId = null, issueIdentifier = null } = {}) {
    if (!urlKey || (!sessionId && !issueIdentifier)) return Promise.resolve();
    const key = `${urlKey}::${sessionId || `issue:${issueIdentifier}`}`;
    return coalesce(key, () => _doRebuild(urlKey, { sessionId, issueIdentifier }));
  }

  /**
   * One-time full build for a workspace (lazy-on-miss; doubles as the migration).
   * Reuses the live `getSessionsForWorkspace` build verbatim — byte-identical by
   * construction — then sets the backfill marker so a genuinely-empty workspace
   * stops re-fanning to the live path on every poll.
   *
   * @param {string} urlKey
   * @returns {Promise<void>}
   */
  function backfillWorkspace(urlKey) {
    if (!urlKey) return Promise.resolve();
    if (backfillInflight.has(urlKey)) return backfillInflight.get(urlKey);
    const p = (async () => {
      const sessions = await getSessionsForWorkspace(urlKey, { ...loopDeps, lean: true });
      await _enrichTitles(urlKey, sessions); // resolve title-less loops (LIN-962)
      for (const s of sessions) await observationSessionsStore.upsertSession(urlKey, s);
      await observationSessionsStore.setBackfillMarker(urlKey);
    })()
      .catch(err => console.error('observation backfill error:', err?.message || err))
      .finally(() => backfillInflight.delete(urlKey));
    backfillInflight.set(urlKey, p);
    return p;
  }

  return {
    rebuildForWrite,
    backfillWorkspace,
    // Late-assignable background summary precompute hook (LIN-632). Setting a
    // non-function (e.g. null) disables it. Read at call time inside _doRebuild.
    set precomputeSessionSummary(fn) { summaryPrecompute.fn = (typeof fn === 'function') ? fn : null; },
    get precomputeSessionSummary() { return summaryPrecompute.fn; }
  };
}
