// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Observation sessions read-model store (LIN-623).
 *
 * A durable, materialized projection of the autopilot *sessions* the Observation
 * feed renders — a CQRS read-model. The hot `/api/dashboard/sessions` poll used
 * to reconstruct the entire 30-day session model from the raw append-only
 * dispatch + agent-status logs on EVERY poll (an O(all events in 30 days) replay
 * that cost 25–51s cold and that the in-process SWR cache only hid once warm and
 * reset on every deploy). This collection stores the already-reconstructed lean
 * session objects so the poll becomes a cheap per-workspace `find({urlKey})` of a
 * handful of small docs — and, crucially, it SURVIVES deploys, which is the actual
 * cold-start cure.
 *
 * Schema — one doc per (urlKey, runId) (LIN-4617 renamed `sessionId`/`session` to `runId`/`run`, v24):
 * {
 *   _id: `${urlKey}:${runId}`,   // upsert key → backfill ⨯ live-write idempotent
 *   type: 'run',
 *   urlKey, runId,
 *   run: { … },                      // the LEAN `getRunsForWorkspace` output for
 *                                    //   this run (feedback-free, prompt-free).
 *                                    //   Fed UNCHANGED to the route's buildRunPayload,
 *                                    //   which derives the now-relative status/stale/
 *                                    //   statusLine at READ time — so they never freeze.
 *   builderVersion,                  // bump invalidates stale-shape docs (read filters them out)
 *   updatedAt,
 *   historyExpiresAt                 // = run's last activity + 30d; evicted by the
 *                                    //   existing hourly cleanup loop (lib/hourly-cleanup.js; no TTL index, per LIN-610)
 * }
 *
 * Plus one meta doc per workspace, `_id: `${urlKey}:__meta__``, `type: 'meta'`,
 * carrying `backfilledAt` so a genuinely-empty workspace is distinguishable from a
 * not-yet-backfilled one (otherwise an idle workspace re-fans to the live path on
 * every poll forever).
 *
 * Read shape is per-workspace `find({urlKey})` — NEVER `$in` (MangoDB has no query
 * planner and the codebase uses `$in` nowhere); the existing per-workspace fan-out
 * is preserved, now cheap.
 */

import { toEpochMs } from './utils/time.js';
import { storedRunOf, runAtNow } from './run-view.js';

// Bump when the lean session-object shape (getRunsForWorkspace output, or
// anything buildRunPayload reads off it) changes, so in-flight stored docs
// written by an older build are treated as a read-miss and rebuilt rather than
// rendered with a drifted shape. The read-miss live fallback + 30-day churn are
// the backstops.
//
// Cost is not stored in new docs. Loops carry no `telemetry.usage` (lean loops
// have none; a non-lean build prices cost at read from raw feedback), so a
// pricing or rate-card change needs no bump. The `telemetry.usage` notes below
// describe what their bumps did when they landed; a doc written before the
// change may still carry that field until it expires. Bumps are for shape or
// validity changes only.
// v2 (LIN-1005): loops now carry pre-derived `wakeMarker`/`waitingMessage`, and
// buildRunPayload reads them to roll up a session-level `waiting` state. A v1
// doc's lean loops lack those fields (and dropped raw feedback), so a genuinely
// waiting session would render as in-progress until 30-day churn — bump so those
// docs read-miss and rebuild with the waiting fields present.
// v3 (LIN-1341): follow-up grouping now prefers the durable `runId`
// stitch over the followUpTo chain-walk, and `deriveRunWaiting` rolls up
// over the group's tail loop instead of any loop. A v2 doc may have grouped (and
// rolled up waiting) differently under the old rules — bump so those docs
// read-miss and rebuild under the new grouping.
// v4 (LIN-1487): the Observation feed now folds a lineage at render time from
// the loop's `lineageId`. LIN-1477 added `lineageId` to the stored lean shape
// WITHOUT bumping, so pre-LIN-1477 v3 docs still match and are served with
// `lineageId === undefined` on every loop — the fold degrades them to a
// lineage-of-one (via the client's `?? loopId` fallback) and silently no-ops on
// exactly the write-quiet archive population where the fold matters most. Bump
// so those docs read-miss and rebuild WITH `lineageId` present. This is an
// efficacy lever, not a safety lever: the fold is already correct on a stale
// doc; the bump only makes it reach the archive.
// v5 (LIN-1495): at that time `telemetry.usage.costUsd` was DERIVED at build time
// for the harness that reports no native cost (claude-code), rather than stored as
// a permanent null. This changed a value inside an existing field rather than
// adding a key, so a v4 doc still matched the shape and would have served
// `costUsd: null` until it expired. Bump so those docs read-miss and rebuild.
// Same character as v4: an efficacy lever, not a safety lever.
// v6 (LIN-1766): `telemetry.usage.lane` is now parsed (subscription | api |
// openrouter | null). Unlike v4/v5, this genuinely ADDS A KEY rather than
// changing a value inside an existing field, so a v5 doc no longer matches the
// new shape — it is a real shape change, not another efficacy lever over a doc
// that was stale-but-not-wrong. Bump so those docs read-miss and rebuild with
// `lane` present.
// v7 (LIN-1789): `telemetry.resources` is now parsed (peakRssBytes,
// hostMemAvailableBytes, hostMemTotalBytes, hostSwapUsedBytes, oomKillDelta,
// loadAvg1, cpuCount, activeSessionCount, cloneDiskBytes, cloneCount — all
// optional, numeric-only). Like v6, this genuinely ADDS A KEY rather than
// changing a value inside an existing field, so a v6 doc no longer matches the
// new shape — a real shape change, not another efficacy lever over a doc that
// was stale-but-not-wrong. Bump so those docs read-miss and rebuild with
// `resources` present.
// v8 (LIN-2113): `telemetry.usage.cacheCreation1hInputTokens` was added to the
// parsed usage (USAGE_NUMBER_FIELDS), and the derived cost split
// `cacheCreationInputTokens` across the 5m/1h cache-write tiers instead of
// pricing the whole total at the 5m rate. This added a key like v6/v7, so a v7
// doc no longer matched the shape. Bump so those docs read-miss and rebuild with
// the new field present, rather than serving a stale shape for up to 30 days.
// v9 (LIN-2182): loops now carry pre-derived `decision`/`decisionCase` beside
// `wakeMarker`/`waitingMessage`. Like v6/v7, this genuinely ADDS A KEY rather
// than changing a value inside an existing field, so a v8 doc no longer
// matches the new shape — a real shape change, not another efficacy lever
// over a doc that was stale-but-not-wrong. Bump so those docs read-miss
// (`findByWorkspace`, `getRun`) and rebuild live (`upsertRun`) with
// `decision`/`decisionCase` present, rather than silently serving a doc with
// NEITHER key at all for up to `DEFAULT_HISTORY_TTL` (30 days).
// v10 (LIN-1728): loops now also carry pre-derived `answeredDecisionId`
// beside `decision`/`decisionCase`. Same v9 rationale — a genuinely new key,
// so a v9 doc's embedded loops silently lack it. Bump so materialized session
// docs (whose `renderInlineReplyBox`/transcript rendering reads this path)
// read-miss and rebuild with the field present, rather than serving stale
// docs that read every decision as permanently unanswered.
// v11 (LIN-2403): the cost formula began modelling OpenRouter's long-context
// `pricing.overrides` tiers. At that time a stored doc's derived `costUsd` could
// change for an override-bearing model. A value inside an existing field changed,
// not a new key, so a v10 doc would have kept a stale cost for up to 30 days. Bump
// so those docs read-miss and rebuild.
// v12 (LIN-3011, LIN-2996 Phase 3): the lean loop's terminal/wake/decision/
// decisionCase/answeredDecisionId/parkedWait/telemetry/toolPeak now derive
// from a self-healed `feedbackDigest` instead of a raw-feedback re-scan, and
// `telemetry.metrics`/`lineageMetrics` are retention-trimmed (R4) rather than
// the full heartbeat list. Same character as v9/v10: a v11 doc was built the
// old way, so without the bump it would keep serving pre-digest-backed values
// for up to 30 days.
// v13 (LIN-3022, LIN-2991 Surface 2): loops now also carry the set-derived
// `answeredDecisions` field beside the scalar `answeredDecisionId` — same v10
// rationale, a genuinely new key, so a v12 doc's embedded loops silently lack
// it. Bump so materialized session docs read-miss and rebuild with the field
// present. This bump covers only the materialized session docs this store
// writes — it does NOT protect the lean census/dashboard read path, whose
// freshness is `isFreshDigest`/`feedbackVersion` (`lib/digest-feedback.js`).
// (LIN-4541 removed the `answeredDecisionId`/`answeredDecisions` facts the v10
// and v13 notes describe, and the legacy fallback that synthesized them.)
// v14 (LIN-2934): the assembled session now carries `taskPosition`
// ("n of N" against the run's `maxTasks`, derived read-time from the session's
// loops; its per-task sibling was removed again by LIN-3461 with no version bump,
// since the dashboard route projects fields explicitly). Same v9/v10 character:
// a genuinely new key, so a v13 doc silently lacks it. Bump so materialized
// session docs (whose Observation feed chip reads this path) read-miss and
// rebuild with the position fields present, rather than serving a stale doc
// that never shows the running count for up to 30 days.
// v15 (LIN-2891 / LIN-3034): loops now also carry the item-scoped `withdrawal`
// field (`{decisionId, reason, timestamp}` or `null`, derived by
// `_findDecisionWithdrawal` in lib/digest-feedback.js) beside
// `answeredDecisions`. Same v10/v13/v14 rationale: a genuinely new key, so a
// v14 doc's embedded loops silently lack it. Bump so materialized session
// docs read-miss and rebuild with the field present, rather than serving a
// stale doc with no `withdrawal` key at all for up to 30 days. Same v13 scope
// caveat: this bump covers only the materialized session docs this store
// writes — it does NOT protect the lean rulings path (which never touches
// this store): that path's freshness is `isFreshDigest`/`feedbackVersion`
// (`lib/digest-feedback.js`), and a pre-v15 digest with no `withdrawal` key
// is already read as `null` by `_loopFactsFromDigest`'s `?? null`
// (`lib/pipeline-loops.js`), not by this version number.
// v16 (LIN-2891 F1): the `withdrawal` field's DERIVATION became decision-aware
// — `_findDecisionWithdrawal(feedback, decision.decision_id)` now returns only
// the live withdrawal for the loop's CUMULATIVE (last) `decision_id`, so a
// later withdrawal of a moot/older decision can no longer replace it and
// reopen a live withdrawn ruling. The field's SHAPE is unchanged (still
// `{decisionId, reason, timestamp}` or `null`), but a v15 doc's value was
// computed under the old "last live withdrawal on the row, whatever its
// decision" rule and can therefore be wrong for its own current decision.
// Bump so materialized session docs read-miss and rebuild under the new
// derivation. Same v13 scope caveat as v15: a fresh-by-feedbackVersion lean
// digest whose `withdrawal` predates this fix is NOT covered here; it
// self-heals on the row's next feedback write (which recomputes the digest),
// and until then it can only over-report an OPEN ruling, never a lost one.
//
// v17 (LIN-3366): loops now also carry `withdrawalReversed` (three-state:
// boolean from the digest, `false` for no digest, `undefined` for a legacy
// digest without the key). Every earlier new loop key bumped (v10, v13-v16),
// so a v16 doc would carry loops with the key absent, which the closer reads
// as UNKNOWN. The closer reads lean digests, not these docs, so correctness
// does not need the bump; it keeps the convention. Same v13 scope caveat: the
// lean digest path is protected by the three-state key, not by this number.
//
// v18 (LIN-3094), v19 (LIN-3882), v20 (LIN-3916): MODEL_PRICING rate-card changes
// (new rows for Fable 5.1, Opus 5.5, Sonnet 5.5, Haiku 5.5, and others; one
// correction). Shape was unchanged. These bumps were taken because the rate card
// was then stored in docs as a derived `costUsd`. Cost is not stored now (see the
// header), so a rate-card change needs no bump.
//
// v21 (LIN-4622): every loop carries its step's state as its run shows it (`stepState`, `stepWords`, `runState`,
// `stepLastActivityAt`, lib/step-state.js), and a loop's `lineageId` is its step by the one membership rule (a wake joins
// its target's step). A v20 doc has neither, so it reads as a miss and is rebuilt.
//
// v22 (LIN-4622, finding-95168e1e): the run state reads the clock (a worker quiet for 15 minutes under an ended
// supervisor reads stopped, lib/step-state.js `deriveRunState`), and nothing rebuilds a doc as time passes, so a doc
// keeps only the rule's inputs (each loop's `stepState` and `stepLastActivityAt`) and drops `runState` and `stepWords`
// (lib/run-view.js `storedRunOf`); both reads derive them at read time with the clock (`runAtNow`). A v21 doc carries
// the write-time `runState`, which a reader would trust, so it reads as a miss and is rebuilt.
//
// v23 (LIN-4623): the Loop carries no per-row finished-ness (`terminalStatus`, `terminalCompletedAt`, `agentState` are
// deleted; whether a loop's work ended is its step's), and gains `ownEnd`, the end marker the delivery itself posted (an
// event, read as history: the stages a run reached, the run paragraph's gate). A v22 doc has no `ownEnd`, so a reader of
// it would read every stage as unreached; it reads as a miss and is rebuilt.
//
// v24 (LIN-4617, finding-071a00da): the run record names its id `runId` (it was `sessionId`), and a doc is filed as
// `{ type: 'run', runId, run }` (it was `{ type: 'session', sessionId, session }`). A v23 doc has neither name, so both
// reads skip it and it is rebuilt; an upsert over one unsets the old keys.
export const BUILDER_VERSION = 24;

const DEFAULT_HISTORY_TTL = 30 * 24 * 60 * 60; // 30 days in seconds — this derived read-model's own TTL (its sources are now lifetime-retained; this projection stays TTL'd)

const META_SUFFIX = '__meta__';

/**
 * Latest activity instant across a run, in ms — used to set `historyExpiresAt`
 * so a derived doc lives exactly as long as the source rows it was built from
 * (the sources are now lifetime-retained — LIN-3163; this projection keeps its
 * own 30-day TTL). Scans the
 * run's own timestamps and every loop's; falls back to "now" when a run
 * somehow carries no usable timestamp, so a doc is never written already-expired.
 *
 * @param {Object} run
 * @param {number} nowMs
 * @returns {number}
 */
function _runLastActivityMs(run, nowMs) {
  let max = 0;
  const consider = (v) => {
    const t = toEpochMs(v);
    if (t != null && t > max) max = t;
  };
  consider(run?.dispatchedAt);
  consider(run?.completedAt);
  for (const l of Array.isArray(run?.loops) ? run.loops : []) {
    consider(l.dispatchedAt);
    consider(l.resolvedAt);
    consider(l.takenAt);
    consider(l.ownEnd?.at);
    consider(l.agentTimestamp);
  }
  return max > 0 ? max : nowMs;
}

/**
 * Store for the materialized Observation runs read-model.
 */
export class ObservationSessionsStore {
  /**
   * @param {Object} options
   * @param {Object} options.collection - MongoDB/MangoDB collection
   * @param {number} [options.historyTtl=2592000] - Derived-doc TTL in seconds (30 days)
   */
  constructor(options = {}) {
    this.collection = options.collection;
    this.historyTtl = options.historyTtl || DEFAULT_HISTORY_TTL;
  }

  _runDocId(urlKey, runId) {
    return `${urlKey}:${runId}`;
  }

  _metaDocId(urlKey) {
    return `${urlKey}:${META_SUFFIX}`;
  }

  /**
   * Upsert one run's derived doc. Whole-doc replace keyed by `_id`, so a
   * backfill and a concurrent live write each write a complete, correct doc
   * (last-writer-wins, no partial-update corruption).
   *
   * @param {string} urlKey
   * @param {Object} run - lean run object (must carry `runId`)
   * @returns {Promise<boolean>}
   */
  async upsertRun(urlKey, run) {
    if (!urlKey || !this.collection || !run || !run.runId) return false;
    try {
      const now = new Date();
      const lastMs = _runLastActivityMs(run, now.getTime());
      const doc = {
        _id: this._runDocId(urlKey, run.runId),
        type: 'run',
        urlKey,
        runId: run.runId,
        // The rule's inputs only, never a run state frozen at write time (`storedRunOf`, v22).
        run: storedRunOf(run),
        builderVersion: BUILDER_VERSION,
        updatedAt: now,
        historyExpiresAt: new Date(lastMs + this.historyTtl * 1000)
      };
      await this.collection.updateOne({ _id: doc._id }, { $set: doc, $unset: { session: '', sessionId: '' } }, { upsert: true });
      return true;
    } catch (err) {
      console.error('Error upserting observation run:', err);
      return false;
    }
  }

  /**
   * Remove a run's derived doc (the run no longer reconstructs — e.g. its
   * source rows aged out). Idempotent.
   *
   * @param {string} urlKey
   * @param {string} runId
   * @returns {Promise<boolean>}
   */
  async removeRun(urlKey, runId) {
    if (!urlKey || !runId || !this.collection) return false;
    try {
      await this.collection.deleteOne({ _id: this._runDocId(urlKey, runId) });
      return true;
    } catch (err) {
      console.error('Error removing observation run:', err);
      return false;
    }
  }

  /**
   * Read every derived run object for a workspace, plus the backfill marker.
   * One `find({urlKey})` — partitions run docs from the meta doc and drops any
   * doc written by a stale `builderVersion` (treated as a miss so it gets rebuilt).
   *
   * @param {string} urlKey
   * @returns {Promise<{runs: Array<Object>, backfilledAt: Date|null}>}
   */
  async findByWorkspace(urlKey) {
    if (!urlKey || !this.collection) return { runs: [], backfilledAt: null };
    try {
      const docs = await this.collection.find({ urlKey }).toArray();
      const now = Date.now();
      const runs = [];
      let backfilledAt = null;
      for (const doc of docs) {
        if (doc.type === 'meta') {
          backfilledAt = doc.backfilledAt || null;
          continue;
        }
        if (!doc.run) continue;
        if (doc.builderVersion !== BUILDER_VERSION) continue; // stale shape → rebuild
        // The run read at this moment, not at write time (`runAtNow`, v22).
        runs.push(runAtNow(doc.run, { now }));
      }
      return { runs, backfilledAt };
    } catch (err) {
      console.error('Error reading observation runs:', err);
      return { runs: [], backfilledAt: null };
    }
  }

  /**
   * Direct read-model lookup of ONE run by id (LIN-632). Hot drill-in paths
   * (session-context, session-summary) only need a single run, so the `_id`
   * point-read replaces the full 30-day `getRunsForWorkspace` reconstruction
   * that previously rebuilt the whole workspace just to `find()` one run.
   *
   * Returns the stored lean `run` object only when its `builderVersion`
   * matches the current shape; a stale-shape or absent doc returns null, which
   * callers treat as a miss and degrade to the live reconstruction (the same
   * backstop `findByWorkspace` relies on).
   *
   * @param {string} urlKey
   * @param {string} runId
   * @returns {Promise<Object|null>}
   */
  async getRun(urlKey, runId) {
    if (!urlKey || !runId || !this.collection) return null;
    try {
      const doc = await this.collection.findOne({ _id: this._runDocId(urlKey, runId) });
      if (!doc || doc.type !== 'run' || !doc.run) return null;
      if (doc.builderVersion !== BUILDER_VERSION) return null; // stale shape → miss
      return runAtNow(doc.run, { now: Date.now() }); // the run read at this moment (v22)
    } catch (err) {
      console.error('Error reading observation run:', err);
      return null;
    }
  }

  /**
   * Mark a workspace as backfilled (the one-time full build has run). Lets a
   * genuinely-empty workspace stop re-fanning to the live path on every poll.
   *
   * @param {string} urlKey
   * @returns {Promise<boolean>}
   */
  async setBackfillMarker(urlKey) {
    if (!urlKey || !this.collection) return false;
    try {
      const now = new Date();
      const doc = {
        _id: this._metaDocId(urlKey),
        type: 'meta',
        urlKey,
        backfilledAt: now,
        builderVersion: BUILDER_VERSION,
        // Refreshed on every backfill; cleaned up alongside the workspace's docs.
        historyExpiresAt: new Date(now.getTime() + this.historyTtl * 1000)
      };
      await this.collection.updateOne({ _id: doc._id }, { $set: doc }, { upsert: true });
      return true;
    } catch (err) {
      console.error('Error setting observation backfill marker:', err);
      return false;
    }
  }

  /**
   * Evict expired derived docs. Mirrors the dispatch-history policy: a plain
   * `historyExpiresAt` range delete driven by the hourly cleanup loop
   * (lib/hourly-cleanup.js, armed from server.js), no TTL index (LIN-610).
   *
   * @returns {Promise<number>}
   */
  async cleanup() {
    if (!this.collection) return 0;
    try {
      const now = new Date();
      const result = await this.collection.deleteMany({ historyExpiresAt: { $lt: now } });
      return result.deletedCount || 0;
    } catch (err) {
      console.error('Observation runs cleanup error:', err);
      return 0;
    }
  }

  /**
   * Clears all docs for a workspace (used in tests).
   *
   * @param {string} urlKey
   * @returns {Promise<number>}
   */
  async clear(urlKey) {
    if (!this.collection) return 0;
    try {
      const result = await this.collection.deleteMany({ urlKey });
      return result.deletedCount || 0;
    } catch (err) {
      console.error('Error clearing observation runs:', err);
      return 0;
    }
  }
}
