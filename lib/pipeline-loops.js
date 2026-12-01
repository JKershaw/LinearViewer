/**
 * lib/pipeline-loops.js
 *
 * Joins dispatch history + agent-status entries into "Loop" records (one
 * dispatch attempt, queued or archived, decorated with the agent-status entry
 * that falls inside its window; LIN-245) and groups Loops into runs (LIN-591;
 * "sessions" before LIN-4622, docs/architecture/runs-and-steps.md): one autopilot
 * orchestrator plus the workers it spawned, follow-up threads, and standalone
 * cli/web dispatches. A run record still names its id `sessionId` until the renames
 * (R1 to R3); a loop's `lineageId` is its step (`membership`, lib/step-state.js).
 *
 * Data flow, one direction:
 *
 *   stores ──_fetchWorkspaceData──▶ rows ──_buildLoops──▶ Loop[] ──buildRuns──▶ Run[]
 *
 * `_buildLoops` is: admit rows → derive facts → bucket per
 * issue + match agent-status → Loop record. `buildRuns` is a fixed series
 * of claiming passes (order matters) followed by one assembly step.
 *
 * Everything but `_fetchWorkspaceData` / `redigestHistoryRows` (the only store
 * readers; LIN-3384 redaction census pins them to this file) is pure. Module
 * state is `_warnedMalformedCauses` and nothing else.
 *
 * Lean mode (LIN-622/LIN-3011): the feed reads omit `prompt` and `feedback`,
 * and a Loop's facts come from the row's persisted `feedbackDigest`. A lean and
 * a non-lean build of the same rows must agree on every fact except the
 * declared exemptions (W1 witness in tests/unit/mongo-smoke.test.js;
 * exemptions in scripts/lin3014/lib/exemptions.mjs). A lean loop carries no
 * `telemetry.usage` (a declared exemption): cost is priced at read from raw
 * feedback in non-lean builds, and no computed price is stored.
 */

import { buildSessionTelemetry, parseHeartbeats, parseDecision } from './session-telemetry.js';
import {
  isDecisionAnswerEntry, isDecisionLifecycleStampEntry, _findLastDecision,
  correlateDecisionCase, deriveLoopFacingFacts,
} from './digest-feedback.js';
import { READ_HORIZON_MS, TASK_LIFE_HORIZON } from './read-horizon.js';
import { isSessionTarget } from './dispatch-targets.js';
import { toEpochMs } from './utils/time.js';
import { isEndedState, membership, stepViewOfLoop, STEP_STATE_WORDS } from './step-state.js';
import { reportsToOf, runIdOf } from './wire-names.js';

// The decision derivations live in lib/digest-feedback.js (LIN-3008, LIN-3022):
// `deriveLoopFacingFacts` and `digestFeedback` share them, and this file already
// imports from there, so the other direction would be a cycle. These two are
// re-exported as the same function objects for existing consumers.
export { isDecisionAnswerEntry, isDecisionLifecycleStampEntry };

// LIN-3161: the loop read's window is the shared read horizon, not a store TTL.
// Exported through `__internal` because tests and `live-console` reference it.
const LOOKBACK_MS = READ_HORIZON_MS;

// A row without an `issueIdentifier` is dropped, and warned about as malformed,
// unless its kind says otherwise.
//  - `wake` (LIN-2121): normally carries an identifier; a legacy or
//    identifier-less-edge wake is uninformative alone, so dropped silently.
//  - `autopilot` (LIN-2934 R1): a GENERAL (goal-only) kickoff has no identifier
//    by design and is the session anchor `buildRuns` reads `maxTasks` from,
//    so it SURVIVES as an identifier-less Loop.
const SILENTLY_DROPPED_WITHOUT_ISSUE = new Set(['wake']);
const ANCHOR_KINDS_WITHOUT_ISSUE = new Set(['autopilot']);

// LIN-2232: Railway caps log ingestion at 500 lines/s and a warn per malformed
// row on every poll of this hot path saturated it. Each distinct cause (source,
// reason, row id) warns once per process. Module state, kept in THIS file so a
// query-string reload resets it.
const _warnedMalformedCauses = new Set();

function _warnMalformedOnce(cause, message, detail) {
  if (_warnedMalformedCauses.has(cause)) return;
  _warnedMalformedCauses.add(cause);
  console.warn(message, detail);
}

// Loops without an issue identifier bucket under `__anchor__:<loopId>` so each
// forms its own singleton bucket (LIN-2934 S5). Callers produce no identifier
// that starts with this prefix; one that did would be treated as an anchor.
const ANCHOR_BUCKET_PREFIX = '__anchor__:';

const _dateOrNull = (ms) => (ms == null ? null : new Date(ms));
// A stored time as the ISO string every other loop time is (the store hands step times through as stored, LIN-4622).
const _isoOrNull = (value) => { const ms = toEpochMs(value); return ms == null ? null : new Date(ms).toISOString(); };

// Ascending by `dispatchedAt` (unparseable = 0), then loopId, for determinism
// when two dispatches share a millisecond.
function _byDispatchedAt(a, b) {
  const ta = toEpochMs(a.dispatchedAt) ?? 0;
  const tb = toEpochMs(b.dispatchedAt) ?? 0;
  return ta !== tb ? ta - tb : String(a.loopId).localeCompare(String(b.loopId));
}

const _byTimestamp = (a, b) => (toEpochMs(a?.timestamp) ?? 0) - (toEpochMs(b?.timestamp) ?? 0);

function _groupBy(entries, keyOf) {
  const groups = new Map();
  for (const entry of entries) {
    const key = entry ? keyOf(entry) : null;
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return groups;
}

/**
 * The instant a `decision_id` was FIRST raised in a loop's feedback, or null
 * (LIN-1736: the unanswered-age half of the escalation KPIs). Forward scan, so
 * a re-ask keeps its original instant.
 *
 * @param {Array<{kind?: string, message?: string, timestamp?: string}>} feedback
 * @param {string} decisionId
 * @returns {string|null}
 */
export function firstRaisedAt(feedback, decisionId) {
  if (!Array.isArray(feedback) || !decisionId) return null;
  for (const entry of feedback) {
    if (entry?.kind !== 'decision') continue;
    if (parseDecision(entry?.message)?.decision_id === decisionId) return entry.timestamp || null;
  }
  return null;
}

// ─── Small derivations ───────────────────────────────────────────────────────

/**
 * LIN-4623: when a loop's step ended (`stepCompletedAt`, the step-state rule's, carried on the Loop), or null while it has
 * not. It replaces the per-row terminal completion time (`_loopCompletedAt`, read off the row's own end marker): a
 * session's window and its end are its steps' (LIN-4623).
 * @param {Object} loop
 * @returns {string|null}
 */
function _stepEndedAt(loop) {
  if (!loop) return null;
  // The step view a `steps` read carries, else the rule's single-delivery form (`stepViewOfLoop`, lib/step-state.js).
  const { state, completedAt } = stepViewOfLoop(loop);
  return isEndedState(state) ? (completedAt ?? null) : null;
}

/** `stage`: agentAction → promptName → 'unknown' (the two share a vocabulary). */
function _deriveStage(agentAction, promptName) {
  return agentAction || promptName || 'unknown';
}

// The later-timestamped entry. An undated `best` is always replaced, so with
// every timestamp null the last entry wins; on equal timestamps the first stays.
function _latestByTimestamp(entries) {
  return entries.reduce((best, f) => {
    if (!best) return f;
    const bestMs = toEpochMs(best.timestamp);
    if (bestMs == null) return f;
    const ms = toEpochMs(f.timestamp);
    return ms != null && ms > bestMs ? f : best;
  }, null);
}

/**
 * The agent-status entry that decorates a Loop.
 *  1. Any entry whose `dispatchId` is this loop's id wins outright (latest by
 *     timestamp).
 *  2. Otherwise the latest entry inside `[dispatchedAt, upper]`, both ends
 *     inclusive, undated entries skipped, first of equal timestamps kept.
 * `upper` is `loop._upperDate` (resolvedAt, else the next same-issue dispatch,
 * so entries don't leak across iterations), else `nowDate`.
 *
 * @param {Object} loop - carries `loopId`, `_dispatchedAtDate`, `_upperDate`
 * @param {Array}  agentStatusForIssue
 * @param {Date}   nowDate
 * @returns {Object|null}
 */
export function _matchAgentStatusToLoop(loop, agentStatusForIssue, nowDate) {
  if (!agentStatusForIssue || agentStatusForIssue.length === 0) return null;

  const exact = agentStatusForIssue.filter(f => f.dispatchId && f.dispatchId === loop.loopId);
  if (exact.length > 0) return _latestByTimestamp(exact);

  const lower = loop._dispatchedAtDate;
  const upper = loop._upperDate || nowDate;
  if (!lower || !upper) return null;
  const inWindow = agentStatusForIssue.filter((f) => {
    const ms = toEpochMs(f.timestamp);
    // Negated so an Invalid Date bound (comparisons all false) excludes nothing.
    return ms != null && !(ms < lower.getTime()) && !(ms > upper.getTime());
  });
  return _latestByTimestamp(inWindow);
}

// ─── Facts: terminal / wake / decision / telemetry ───────────────────────────

/**
 * A digest read back as the shape `deriveLoopFacingFacts` produces, so a lean
 * Loop is byte-identical to a non-lean one (W1 witness). The digest's
 * conventions differ from `buildRunTelemetry`'s: `evidence` vs
 * `producedArtifacts`, `ticketMarkers` (always present) vs `ticketWalk`
 * (omitted when empty), top-level `parkedWait`; this maps each back.
 *
 * `withdrawal` has no legacy scalar: an absent key reads as null.
 * `withdrawalReversed` (LIN-3366) is three-state: `undefined` (key present with
 * that value) for a digest that lacks it; the ticket closer holds such a loop
 * out of every write.
 *
 * `telemetry.usage` is never read from the digest. A lean loop carries no
 * `usage`; a non-lean build prices it at read from the raw feedback. This is a
 * declared lean/non-lean exemption (`telemetry.usage` in
 * scripts/lin3014/lib/exemptions.mjs), so no computed price is stored or read
 * back from a stored row.
 *
 * @param {Object} digest - the row's feedbackDigest
 */
function _loopFactsFromDigest(digest) {
  const dt = digest.telemetry || {};
  const telemetry = {
    runtime: dt.runtime || { ms: null, dispatchedAt: null, completedAt: null, crossCheck: null },
    metrics: Array.isArray(dt.metrics) ? dt.metrics : [],
    producedArtifacts: Array.isArray(dt.evidence) ? dt.evidence : [],
  };
  if (dt.model) telemetry.model = dt.model;
  if (dt.resources) telemetry.resources = dt.resources;
  if (Array.isArray(dt.ticketMarkers) && dt.ticketMarkers.length) telemetry.ticketWalk = dt.ticketMarkers;
  if (digest.parkedWait) telemetry.parkedWait = digest.parkedWait;
  return {
    terminal: digest.terminal ?? null,
    wake: digest.wake ?? null,
    decision: digest.decision ?? null,
    decisionCase: digest.decisionCase ?? [],
    withdrawal: digest.withdrawal ?? null,
    withdrawalReversed: typeof digest.withdrawalReversed === 'boolean' ? digest.withdrawalReversed : undefined,
    telemetry,
  };
}

/** The feedback a row's facts derive from: its own feedback (empty when lean: the lean build never reads raw feedback, LIN-3011). */
function _ownFeedback(item, lean) {
  return !lean && Array.isArray(item.feedback) ? item.feedback : [];
}

/**
 * The loop-facing facts of one row, plus the digest's `toolPeak` (lean only:
 * the always-full-window peak, which `telemetry.metrics` may have trimmed;
 * non-lean callers recompute it exactly from untrimmed metrics).
 *
 * A lean row with a digest adapts the digest. Every other row, including a
 * lean row with NO digest (a queued live item, or a history row that vanished
 * during self-heal), derives from its own feedback, which for a lean
 * digest-less row is nothing. LIN-4623: an abort row's `[aborted]` is no longer
 * folded onto the loop it targets (the abort harvest is deleted): an abort ends
 * the target's step, which the step-state rule reads (lib/step-state.js).
 */
function _deriveFacts(item, lean) {
  const isoDispatchedAt = item.dispatchedAt || null;
  if (lean && item.feedbackDigest) {
    return { facts: _loopFactsFromDigest(item.feedbackDigest), toolPeak: item.feedbackDigest.telemetry?.toolPeak ?? null };
  }
  return { facts: deriveLoopFacingFacts(_ownFeedback(item, lean), isoDispatchedAt), toolPeak: null };
}

// ─── Loops ───────────────────────────────────────────────────────────────────

/**
 * One drop rule for live and history rows. Returns the pre-loop record, or null
 * for a row that is malformed or outside the window. In order:
 *  1. no `id` → warn once per cause.
 *  2. no `issueIdentifier` (unless an anchor kind) → drop; warn once, except
 *     `wake`.
 *  3. unparseable `dispatchedAt` → warn on EVERY call.
 *  4. older than the cutoff → drop silently (`horizon: 'all'` skips this, LIN-3328).
 * Abort rows carry no identifier (dispatch-store `expandCascadeAborts`) so they
 * always warn once under rule 2; that is existing behaviour.
 */
function _admitRow(item, source, { cutoffMs, unbounded }) {
  if (!item || !item.id) {
    _warnMalformedOnce(`${source}:no-id:${item?.id}`, `pipeline-loops: skipping malformed ${source} item`, item?.id);
    return null;
  }
  if (!item.issueIdentifier && !ANCHOR_KINDS_WITHOUT_ISSUE.has(item.kind)) {
    if (!SILENTLY_DROPPED_WITHOUT_ISSUE.has(item.kind)) {
      _warnMalformedOnce(`${source}:no-issueIdentifier:${item.id}`, `pipeline-loops: skipping malformed ${source} item`, item.id);
    }
    return null;
  }
  const dispatchedAt = _dateOrNull(toEpochMs(item.dispatchedAt));
  if (!dispatchedAt) {
    console.warn(`pipeline-loops: skipping ${source} item with invalid dispatchedAt`, item.id);
    return null;
  }
  if (!unbounded && dispatchedAt.getTime() < cutoffMs) return null;
  return {
    _source: source,
    _raw: item,
    _dispatchedAtDate: dispatchedAt,
    _resolvedAtDate: source === 'history' ? _dateOrNull(toEpochMs(item.resolvedAt)) : null,
    loopId: item.id,
    issueIdentifier: item.issueIdentifier || null,
  };
}

/**
 * Lineage instruments (LIN-1477): the metrics of every row sharing a lineage
 * (`stepId ?? id`), merged chronologically, from the rows THIS call fetched
 * (so partial on issue-scoped reads, LIN-1469 §6). Strictly additive: facts such
 * as the end and wake events still read a single loop's own feedback, and a loop's step is its own (`membership`,
 * never the run or reports-to id), so a sibling's `[done]` can never mark another member terminal (LIN-1469 I1).
 *  - non-lean: the own feedback of each member, then `parseHeartbeats`.
 *  - lean (LIN-3011): each member's retained digest metrics, already parsed.
 * Returns `(loop) → { lineageId, lineageMetrics, lineageLastActivityMs }`.
 */
function _lineageIndex(rawLoops, lean) {
  const byLineage = new Map();
  // LIN-4622: a loop's lineage is its STEP, by the one membership rule (lib/step-state.js `membership`): a wake, queued
  // or taken, tagged or not, joins its `followUpTo` target's step, so the run page shows one step where the stored
  // step state says one step. Abort rows never reach here (dropped at intake), so `membership` is never null for a loop.
  const rawById = new Map(rawLoops.map(r => [r.loopId, r._raw]));
  const lineageIdOf = (r) => membership(r._raw, (id) => rawById.get(id)) ?? r.loopId;
  for (const r of rawLoops) {
    const entries = lean
      ? (Array.isArray(r._raw.feedbackDigest?.telemetry?.metrics) ? r._raw.feedbackDigest.telemetry.metrics : [])
      : _ownFeedback(r._raw, false);
    const id = lineageIdOf(r);
    if (!byLineage.has(id)) byLineage.set(id, []);
    byLineage.get(id).push(...entries);
  }
  return (r) => {
    const lineageId = lineageIdOf(r);
    const chronological = [...(byLineage.get(lineageId) || [])].sort(_byTimestamp);
    const lineageMetrics = lean ? chronological : parseHeartbeats(chronological);
    let lineageLastActivityMs = null;
    for (const m of lineageMetrics) {
      const t = toEpochMs(m.timestamp);
      if (t != null && (lineageLastActivityMs == null || t > lineageLastActivityMs)) lineageLastActivityMs = t;
    }
    return { lineageId, lineageMetrics, lineageLastActivityMs };
  };
}

/**
 * LIN-4623: a delivery's runtime when its step was stopped by an abort. The abort's `[aborted]` lands on the abort row,
 * not the delivery it stops, so the delivery's own runtime (dispatch to its own end entry) stays open, and the run
 * page's step face and active time and the Runs card would show it no duration. When the delivery carries its step view
 * (a `steps` read) and the step is stopped by an abort (`stepStatus` `aborted`) whose end is strictly later than any end
 * the delivery posted itself (LIN-1261 F1, as the deleted abort harvest required), the runtime ends at the step's end:
 * the time the run actually stopped, read from the step-state rule, never from another row's markers. Its duration tail
 * (`crossCheck`) described the delivery's own end, so it is dropped. Any other loop's telemetry is returned as built.
 */
function _telemetryWithStepAbort(telemetry, item) {
  const runtime = telemetry && telemetry.runtime;
  if (!runtime || item.stepState === undefined) return telemetry;
  const stored = item.storedStepState ?? item.stepState;
  const word = item.outcome ?? item.stepStatus ?? null;
  if (stored !== 'stopped' || word !== 'aborted') return telemetry;
  const endMs = toEpochMs(item.stepCompletedAt);
  if (endMs == null) return telemetry;
  const ownEndMs = toEpochMs(runtime.completedAt);
  if (ownEndMs != null && !(endMs > ownEndMs)) return telemetry;
  const startMs = toEpochMs(runtime.dispatchedAt ?? item.dispatchedAt);
  return {
    ...telemetry,
    runtime: { ...runtime, completedAt: new Date(endMs).toISOString(), ms: startMs != null ? Math.max(0, endMs - startMs) : (runtime.ms ?? null), crossCheck: null },
  };
}

// The matched agent-status entry as Loop fields (null when none matched).
// `tokenId`/`tokenLabel` are the credential identity (LIN-1587 R2).
function _agentFields(match) {
  return {
    agentAction: match?.action || null,
    agentStatus: match?.status || null,
    agentSummary: match?.summary || null,
    agentTimestamp: match?.timestamp || null,
    agentTokenId: match?.tokenId || null,
    agentTokenLabel: match?.tokenLabel || null,
  };
}

/**
 * The Loop record. Key order is part of the contract callers see.
 * Shape rules readers depend on:
 *  - LIN-4623: no per-row finished-ness. The Loop's own `terminalStatus`, `terminalCompletedAt` and `agentState` (and
 *    `_deriveAgentState`, `_loopCompletedAt` and the abort harvest that fed them) are deleted: whether a loop's work
 *    ended is its step's, the step view a `steps` read carries (`stepState`, `stepStatus`, `stepCompletedAt`, ...;
 *    lib/step-state.js `stepStateOfLoop` for a loop without one). `ownEnd` is an EVENT, not a state: the end marker
 *    this delivery itself posted (`{status, at}`, or null), read only as history (the stages a run reached, the
 *    run paragraph's gate, where a delivery's bar ends), never to decide whether a step or run has finished.
 *  - `wakeMarker`, `decision`, `ownEnd`,
 *    `decisionCase` and the rest of the build-time facts are ALWAYS present,
 *    never `undefined`. The one exception is `withdrawalReversed`, copied
 *    as-is (`undefined` = legacy digest, LIN-3366).
 *  - `issueSource` is sparse (LIN-3335): absent for an unstamped legacy row.
 *  - `promptText` exists only when non-lean (5-30 KB/loop, LIN-622).
 *  - `feedback` is the row's own array when non-lean, a fresh `[]` when lean.
 */
function _loopRecord({ r, iteration, match, facts, toolPeak, lineage, lean }) {
  const item = r._raw;
  const { terminal, wake } = facts;
  const historyStatus = r._source === 'history' ? (item.status || null) : null;
  const archivedAt = r._source === 'history' ? (item.resolvedAt || null) : null;
  const agent = _agentFields(match);
  return {
    loopId: r.loopId,
    issueIdentifier: r.issueIdentifier,
    issueId: item.issueId || null,
    issueTitle: item.issueTitle || null,
    issueUrl: item.issueUrl || null,
    ...(item.issueSource != null ? { issueSource: item.issueSource } : {}),
    iteration,
    kind: item.kind || null,                      // PROMPT_TEMPLATES key or the 'autopilot' meta-kind
    // The reports-to edge (the spawning autopilot's dispatch id, LIN-591) under both names until R4: pages and feeds read loops.
    sessionId: reportsToOf(item),
    reportsTo: reportsToOf(item),
    runId: runIdOf(item),                         // durable follow-up group, the run (LIN-1341)
    followUpTo: item.followUpTo || null,          // predecessor this resumes (LIN-415)
    maxTasks: item.maxTasks ?? null,              // budget, meaningful on the anchor (LIN-1751)
    promptName: item.promptName || null,
    ...(lean ? {} : { promptText: item.prompt || null }),
    // `|| null`: a numeric 0 (only reachable under horizon:'all') reports null.
    dispatchedAt: item.dispatchedAt || null,
    // takenAt and resolvedAt are one event in the current dispatch schema (LIN-245).
    takenAt: archivedAt,
    resolvedAt: archivedAt,
    dispatchedBy: item.dispatchedBy || null,
    target: item.target || null,
    repo: item.repo || null,
    feedback: !lean && Array.isArray(item.feedback) ? item.feedback : [],
    // LIN-4623: the end marker this delivery itself posted, as an event (see the shape rules above).
    ownEnd: terminal ? { status: terminal.status, at: terminal.entry?.timestamp || null } : null,
    wakeMarker: wake ? wake.marker : null,
    waitingMessage: wake ? wake.waitingMessage : null,
    // LIN-3977: the time of the LAST wake event of any marker, not "waiting since"
    // (see `deriveLoopFacingFacts`). `?? null`: a digest written before this key
    // existed reads null, not undefined. Read as a wait time only behind runIsWaiting.
    wakeAt: wake ? (wake.at ?? null) : null,
    decision: facts.decision,
    decisionCase: facts.decisionCase,
    withdrawal: facts.withdrawal,                   // LIN-2891/LIN-3034
    withdrawalReversed: facts.withdrawalReversed,   // LIN-3366
    source: r._source,
    historyStatus,
    bookkeeping: item.bookkeeping || null,          // fossil stamp (LIN-2653); the lean sweep reads it
    ...agent,
    stage: _deriveStage(agent.agentAction, item.promptName),
    telemetry: _telemetryWithStepAbort(facts.telemetry, item),
    toolPeak,
    ...lineage,
    // LIN-4622: the step's state as its run shows it (lib/step-state.js, stored on every row), present only on a read
    // that asked for it (`steps`), so other readers keep their key set: `stepState`, its `STATE_WORDS` word, the run's
    // state and the step's last activity.
    ...(item.stepState !== undefined ? {
      stepState: item.stepState,
      // LIN-4623: the step's own STORED state (the store's `storedState`, lib/dispatch-store.js `stepViewsOf`), which
      // `stepState` is not when a quiet unfinished worker sits under an ended run: what a writer (the ticket closer, the
      // fossil pass) and the parked-waiter test act on. A row without it (a store double) reads its shown state.
      storedStepState: item.storedStepState ?? item.stepState,
      stepWords: item.stepWords ?? null,
      // The stored status word of the step (`statusWordOf`: how a stopped step stopped) and when the step ended.
      stepStatus: item.outcome ?? item.stepStatus ?? null,
      stepCompletedAt: _isoOrNull(item.stepCompletedAt),
      runState: item.runState ?? null,
      stepLastActivityAt: _isoOrNull(item.stepLastActivityAt),
    } : {}),
  };
}

/**
 * Pure builder: pre-fetched live items, history items and agent-status entries
 * (in the formatted shape the stores return; dates may be ISO strings or
 * `Date`) → a flat Loop[], bucketed per issue (first-seen order) and ascending
 * by `dispatchedAt` within each. Never touches a store.
 *
 * Within an issue's bucket: sort, then each loop's window upper bound is its
 * `resolvedAt`, else the next loop's `dispatchedAt`, else `now`; `iteration` is
 * the 1-based position. A duplicate id across live and history yields two loops.
 *
 * @param {Object} input
 * @param {Array}  [input.liveItems]
 * @param {Array}  [input.historyItems]
 * @param {Array}  [input.agentStatusEntries]
 * @param {Date}   [input.now] - must be a Date (anything else throws TypeError)
 * @param {boolean} [input.lean] - derive from `feedbackDigest`, omit `promptText`
 * @param {'all'}  [input.horizon] - `'all'` (`TASK_LIFE_HORIZON`, the task-life rule in lib/read-horizon.js) drops the 30-day cutoff (LIN-3328)
 * @returns {Array<Object>}
 */
function _buildLoops({ liveItems = [], historyItems = [], agentStatusEntries = [], now = new Date(), lean = false, horizon } = {}) {
  const intake = { cutoffMs: now.getTime() - LOOKBACK_MS, unbounded: horizon === TASK_LIFE_HORIZON };

  const rawLoops = [];
  for (const [source, items] of [['live', liveItems], ['history', historyItems]]) {
    for (const item of items) {
      const admitted = _admitRow(item, source, intake);
      if (admitted) rawLoops.push(admitted);
    }
  }

  const lineageOf = _lineageIndex(rawLoops, lean);

  const buckets = _groupBy(rawLoops, r => r.issueIdentifier ?? `${ANCHOR_BUCKET_PREFIX}${r.loopId}`);
  const statusByTask = _groupBy(agentStatusEntries, f => f.taskIdentifier);
  // LIN-2934 T2: an anchor bucket's key never equals a taskIdentifier (a general
  // run's workers report under a free-form one), so it looks entries up by
  // `dispatchId`, regardless of their taskIdentifier.
  const statusByDispatchId = _groupBy(agentStatusEntries, f => f.dispatchId);

  const result = [];
  for (const [bucketKey, loops] of buckets) {
    loops.sort((a, b) => (a._dispatchedAtDate.getTime() - b._dispatchedAtDate.getTime())
      || String(a.loopId).localeCompare(String(b.loopId)));
    loops.forEach((loop, i) => {
      loop._upperDate = loop._resolvedAtDate || loops[i + 1]?._dispatchedAtDate || now;
    });

    // An anchor bucket is a singleton, so loops[0] is the anchor itself.
    const statusForBucket = bucketKey.startsWith(ANCHOR_BUCKET_PREFIX)
      ? (statusByDispatchId.get(loops[0].loopId) || [])
      : (statusByTask.get(bucketKey) || []);

    loops.forEach((r, i) => {
      const { facts, toolPeak } = _deriveFacts(r._raw, lean);
      result.push(_loopRecord({
        r,
        iteration: i + 1,
        match: _matchAgentStatusToLoop(r, statusForBucket, now),
        facts,
        toolPeak,
        lineage: lineageOf(r),
        lean,
      }));
    });
  }
  return result;
}

// ─── Sessions ────────────────────────────────────────────────────────────────

/**
 * Descendant/ancestor lookups over an injected, network-free issue graph
 * `{ parentOf: { [identifier]: parentIdentifier|null } }` (see `deriveIssueGraph`).
 * Both walks are cycle-safe and return `[]` when no graph is injected.
 *
 * @param {Object|null} issueGraph
 * @returns {{descendantsOf: function(string): string[], ancestorsOf: function(string): string[]}}
 */
function _hierarchyHelpers(issueGraph) {
  const parentOf = (issueGraph && issueGraph.parentOf) || {};
  const childrenOf = new Map();
  for (const [child, parent] of Object.entries(parentOf)) {
    if (!parent) continue;
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent).push(child);
  }

  const descendantsOf = (id) => {
    const out = [];
    const seen = new Set([id]);
    for (let frontier = [id]; frontier.length;) {
      const next = [];
      for (const node of frontier) {
        for (const child of childrenOf.get(node) || []) {
          if (seen.has(child)) continue;
          seen.add(child);
          out.push(child);
          next.push(child);
        }
      }
      frontier = next;
    }
    return out;
  };

  const ancestorsOf = (id) => {
    const out = [];
    const seen = new Set([id]);
    for (let cursor = parentOf[id] || null; cursor && !seen.has(cursor); cursor = parentOf[cursor] || null) {
      seen.add(cursor);
      out.push(cursor);
    }
    return out;
  };

  return { descendantsOf, ancestorsOf };
}

/**
 * An orchestrator's inference window: its `dispatchedAt` to its terminal marker
 * (`resolvedAt` is take-time, seconds after dispatch, LIN-400, so it is not the
 * end of a long run), or `now` while in flight.
 *
 * @returns {{start: Date|null, end: Date}}
 */
function _sessionWindow(autopilotLoop, now) {
  return {
    start: _dateOrNull(toEpochMs(autopilotLoop.dispatchedAt)),
    end: _dateOrNull(toEpochMs(_stepEndedAt(autopilotLoop))) || now,
  };
}

/**
 * A session record from its loops. `dispatchedAt` is the anchor's when known,
 * else the earliest loop's. `completedAt` is the latest terminal completion, and
 * only once EVERY loop is terminal (LIN-637): one finished subtask must not
 * report a session done while siblings run.
 *
 * `taskPosition` ("n of N", LIN-2934 N1) is derived at read time and scoped to
 * the seam's own count (dispatch-store `countDistinctTasksForSession`): loops
 * with this `sessionId`, no `followUpTo`, not an abort, with an identifier. The
 * wider `ordered` set also holds the anchor and inference-attached loops and
 * would over-count ("task 11 of 10").
 *
 * @returns {{sessionId: string, seedIssue: string|null, tasksTouched: string[], loops: Object[], dispatchedAt: string|null, completedAt: string|null, telemetry: Object, taskPosition: ({count: number, maxTasks: number}|null)}}
 */
function _assembleSession(sessionId, anchorLoop, loops) {
  const ordered = [...loops].sort(_byDispatchedAt);
  const seedIssue = anchorLoop ? (anchorLoop.issueIdentifier || null) : null;

  const tasksTouched = [...new Set([seedIssue, ...ordered.map(l => l.issueIdentifier)].filter(Boolean))];
  const dispatchedAt = (anchorLoop && anchorLoop.dispatchedAt) || ordered[0]?.dispatchedAt || null;

  let completedAt = null;
  const completions = ordered.map(_stepEndedAt);
  if (ordered.length && completions.every(c => c != null)) {
    const latestMs = completions.map(toEpochMs).filter(ms => ms != null).reduce((a, b) => Math.max(a, b), -Infinity);
    if (latestMs !== -Infinity) completedAt = new Date(latestMs).toISOString();
  }

  const telemetry = buildSessionTelemetry({ dispatchedAt, completedAt, loops: ordered });

  let taskPosition = null;
  if (anchorLoop && typeof anchorLoop.maxTasks === 'number' && anchorLoop.maxTasks >= 1) {
    const seamTasks = new Set(ordered
      .filter(l => reportsToOf(l) === sessionId && l.followUpTo == null && l.abort !== true && !!l.issueIdentifier)
      .map(l => l.issueIdentifier));
    taskPosition = { count: seamTasks.size, maxTasks: anchorLoop.maxTasks };
  }

  return { sessionId, seedIssue, tasksTouched, loops: ordered, dispatchedAt, completedAt, telemetry, taskPosition };
}

/**
 * Who owns which loop while sessions are being claimed. A loop with an owner IS
 * claimed; passes ask `isFree` before claiming. `records` keeps insertion order
 * but nothing depends on it: the final sort is total over unique sessionIds.
 */
function _sessionLedger() {
  const records = new Map();   // sessionId → { anchorLoop, loopsById }
  const ownerOf = new Map();   // loopId → sessionId
  const attach = (loop, sessionId) => {
    ownerOf.set(loop.loopId, sessionId);
    records.get(sessionId).loopsById.set(loop.loopId, loop);
  };
  const open = (sessionId, anchorLoop, members) => {
    records.set(sessionId, { anchorLoop, loopsById: new Map() });
    for (const m of members) attach(m, sessionId);
  };
  // Open at `loop` itself; returns the new sessionId.
  const seedAt = (loop) => { open(loop.loopId, null, [loop]); return loop.loopId; };
  const attachFree = (members, sessionId) => {
    for (const f of members) if (!ownerOf.has(f.loopId)) attach(f, sessionId);
  };
  // Eligible to be seeded or joined by the stitch and standalone passes: cli/web
  // only (V1), never an orchestrator, and not an explicit-session worker (those
  // were claimed by pass 1 or 2).
  const isFree = (l) => !ownerOf.has(l.loopId) && l.kind !== 'autopilot' && !reportsToOf(l) && isSessionTarget(l.target);
  return { records, ownerOf, attach, open, seedAt, attachFree, isFree };
}

// Pass 1. Each autopilot anchor takes its stamped workers, plus (inference) the
// unstamped loops on its seed, descendants or ancestors inside its window.
function _claimAutopilotSessions(ledger, loops, workersBySessionId, anchors, { issueGraph, now }) {
  const { descendantsOf, ancestorsOf } = _hierarchyHelpers(issueGraph);
  for (const ap of anchors) {
    const members = new Map([[ap.loopId, ap]]);
    for (const w of workersBySessionId.get(ap.loopId) || []) members.set(w.loopId, w);

    const { start, end } = _sessionWindow(ap, now);
    if (ap.issueIdentifier && start) {
      const issues = new Set([ap.issueIdentifier, ...descendantsOf(ap.issueIdentifier), ...ancestorsOf(ap.issueIdentifier)]);
      for (const l of loops) {
        const t = toEpochMs(l.dispatchedAt);
        if (members.has(l.loopId) || l.kind === 'autopilot' || (reportsToOf(l) && reportsToOf(l) !== ap.loopId)) continue;
        if (!issues.has(l.issueIdentifier) || t == null || t < start.getTime() || t > end.getTime()) continue;
        members.set(l.loopId, l);
      }
    }
    ledger.open(ap.loopId, ap, members.values());
  }
}

// Pass 2. Workers stamped for an anchor that aged out: anchorless sessions.
function _claimOrphanSessions(ledger, workersBySessionId, anchorIds) {
  for (const [sessionId, workers] of workersBySessionId) {
    if (anchorIds.has(sessionId)) continue;
    const unclaimed = new Map(workers.filter(w => !ledger.ownerOf.has(w.loopId)).map(w => [w.loopId, w]));
    if (unclaimed.size > 0) ledger.open(sessionId, null, unclaimed.values());
  }
}

// Pass 3a (LIN-1341). Where a durable `runId`'s session is:
//  (a) a session key already → join it. An autopilot worker's group id is its
//      `sessionId`, so a reply to it lands on the orchestrator's session here.
//  (b) an in-window root nothing owns → seed a session at it.
//  (c) absent (root aged out) → the followers still coalesce into ONE anchorless
//      continuation rather than each going standalone.
// A group-key loop that is itself a follow-up is an unstamped intermediate hop
// (LIN-1393: `A <- B <- C(grp=B)` from before stamping), not a root, so the
// group merges into its real chain root's session instead of seeding a second
// one at B. Returns the sessionId, or null when the root exists but is owned by
// something incompatible (the followers then fall through to the standalone pass).
function _sessionForGroup(ledger, groupId, loopById, chainRootOf) {
  if (ledger.records.has(groupId)) return groupId;
  const anchor = loopById.get(groupId);
  if (!anchor) { ledger.open(groupId, null, []); return groupId; }
  let sessionId = null;
  if (anchor.followUpTo) {
    const root = chainRootOf(anchor);
    if (root && root.loopId !== anchor.loopId) {
      sessionId = ledger.ownerOf.get(root.loopId) ?? (ledger.isFree(root) ? ledger.seedAt(root) : null);
      if (sessionId && !ledger.ownerOf.has(anchor.loopId)) ledger.attach(anchor, sessionId);
    }
  }
  return sessionId ?? (ledger.isFree(anchor) ? ledger.seedAt(anchor) : null);
}

// Pass 3 (LIN-1292). A cli/web follow-up joins the session of its thread's root
// instead of surfacing as a standalone one.
function _stitchFollowUps(ledger, loops) {
  const loopById = new Map(loops.map(l => [l.loopId, l]));
  // The root of a `followUpTo` chain; null for a cycle (malformed, never trust
  // it) or a predecessor that aged out of the window.
  const chainRootOf = (loop) => {
    const seen = new Set();
    let cur = loop;
    while (cur.followUpTo) {
      if (seen.has(cur.loopId)) return null;
      seen.add(cur.loopId);
      cur = loopById.get(cur.followUpTo);
      if (!cur) return null;
    }
    return cur;
  };

  const followers = loops.filter(l => ledger.isFree(l) && l.followUpTo);

  for (const [groupId, members] of _groupBy(followers, l => l.runId)) {
    const sessionId = _sessionForGroup(ledger, groupId, loopById, chainRootOf);
    if (sessionId) ledger.attachFree(members, sessionId);
  }

  // 3b. Legacy chain-walk for rows with no `runId` (self-evicting
  //     within the 30-day window).
  const unstampedByRoot = new Map();
  for (const l of followers.filter(f => !f.runId)) {
    const root = chainRootOf(l);
    if (!root || root.loopId === l.loopId) continue;
    if (!unstampedByRoot.has(root.loopId)) unstampedByRoot.set(root.loopId, []);
    unstampedByRoot.get(root.loopId).push(l);
  }
  for (const [rootId, members] of unstampedByRoot) {
    // The root may be a MEMBER of a session (an autopilot worker), not its key.
    const root = loopById.get(rootId);
    const sessionId = ledger.ownerOf.get(rootId) ?? (ledger.isFree(root) ? ledger.seedAt(root) : null);
    if (sessionId) ledger.attachFree(members, sessionId);
  }
}

// Most recent first; ties by sessionId.
function _bySessionRecency(a, b) {
  const ta = toEpochMs(a.dispatchedAt) ?? 0;
  const tb = toEpochMs(b.dispatchedAt) ?? 0;
  return ta !== tb ? tb - ta : String(a.sessionId).localeCompare(String(b.sessionId));
}

/**
 * Pure run builder (LIN-4622: the old session builder, renamed): a flat Loop[] → runs, most recent first (ties by
 * sessionId). Sessions hold the Loop objects they were given (the materializer
 * writes `issueTitle` through them), never copies.
 *
 * A session's `sessionId` is its anchor loop's `loopId`: for an autopilot, the
 * orchestrator's dispatch id, which it stamps on each worker (LIN-591).
 *
 * Claiming passes, in order. A loop belongs to the first pass that claims it:
 *  1. Autopilot anchors take every loop stamped with their `sessionId`, plus —
 *     the inference fallback for pre-`sessionId` data, needing a seed issue —
 *     unstamped, non-orchestrator loops on the seed, its descendants or its
 *     ancestors dispatched inside the anchor's window. Never stolen from
 *     another session.
 *  2. Orphan `sessionId` groups (anchor aged out): anchorless sessions.
 *  3. Follow-up stitch (LIN-1292): a cli/web loop with `followUpTo` joins the
 *     session of its thread's root instead of surfacing as a standalone one.
 *     3a (LIN-1341) uses the durable `runId`; 3b is the legacy
 *     chain-walk for rows stamped before it existed.
 *  4. Standalone cli/web loops (LIN-1194), one single-loop session each, keyed
 *     by their own dispatch id (the id the per-session page and reply box
 *     resolve by). The Autopilot-vs-Sessions split is a read-time filter in
 *     routes/dashboard.js, not decided here.
 * Unscoped general autopilot runs have no seed, so only explicit `sessionId`
 * recovers their workers; concurrent runs over overlapping subtrees can
 * cross-attribute unstamped workers (LIN-591).
 *
 * @param {Array<Object>} loops
 * @param {Object} [opts]
 * @param {Object|null} [opts.issueGraph]
 * @param {Date} [opts.now]
 * @returns {Array<Object>}
 */
export function buildRuns(loops = [], { issueGraph = null, now = new Date() } = {}) {
  const ledger = _sessionLedger();
  const workersBySessionId = _groupBy(loops, l => reportsToOf(l));
  const anchors = loops.filter(l => l.kind === 'autopilot');

  _claimAutopilotSessions(ledger, loops, workersBySessionId, anchors, { issueGraph, now });
  _claimOrphanSessions(ledger, workersBySessionId, new Set(anchors.map(ap => ap.loopId)));
  _stitchFollowUps(ledger, loops);
  for (const l of loops) if (ledger.isFree(l)) ledger.open(l.loopId, null, [l]);

  return [...ledger.records]
    .map(([sessionId, { anchorLoop, loopsById }]) => _assembleSession(sessionId, anchorLoop, [...loopsById.values()]))
    .sort(_bySessionRecency);
}

/**
 * LIN-3977 (S-A1): the run/session id the session ledger assigns each loop, as a
 * map `${workspaceUrlKey}::${loopId}` → sessionId. This is the id the run page
 * resolves (`readSessionById` → `buildRuns`), so a link built from it lands
 * on the same run. A stitched follow-up gets its chain's root id; an
 * autopilot window-claimed loop gets its anchor's. Pure: no I/O.
 *
 * Grouped PER WORKSPACE before the ledger runs: session ids are only unique
 * within one workspace, and the key carries the workspace for the same reason.
 *
 * @param {Array<Object>} loops - lean loops (any workspace), as the route holds them
 * @param {{now?: Date}} [opts]
 * @returns {Map<string, string>}
 */
export function sessionIdByLoop(loops = [], { now = new Date() } = {}) {
  const byWorkspace = new Map();
  for (const lp of Array.isArray(loops) ? loops : []) {
    if (!lp || lp.loopId == null) continue;
    const ws = lp.workspaceUrlKey || '';
    if (!byWorkspace.has(ws)) byWorkspace.set(ws, []);
    byWorkspace.get(ws).push(lp);
  }
  const out = new Map();
  for (const [ws, group] of byWorkspace) {
    for (const session of buildRuns(group, { issueGraph: null, now })) {
      for (const l of session.loops) out.set(`${ws}::${l.loopId}`, session.sessionId);
    }
  }
  return out;
}

// ─── I/O boundary ────────────────────────────────────────────────────────────

/**
 * Fetch what the builders need: the live queue, the history archive and
 * agent-status entries, in parallel.
 *
 * `issueIdentifier` is pushed DOWN into every read (LIN-613) so a single-issue
 * request reads only that issue's rows via the index. It is a selective
 * predicate, never a row cap (a blanket cap truncated reconstruction and was
 * removed on purpose). History and status are also windowed by `since`
 * (`now − LOOKBACK_MS`), the cutoff `_buildLoops` applies anyway, so the store
 * never materialises rows that would be dropped (LIN-622); `horizon: 'all'`
 * drops that window (LIN-3328). The live queue is never windowed: it is small.
 *
 * `lean` (LIN-3011) is the store's default read (LIN-3812): no `prompt`, no raw
 * `feedback`, and a digest the store self-healed. A non-lean build reads the
 * whole documents; `noPrompt` keeps the raw feedback but drops the prompt, for
 * a reader that derives from feedback yet never renders `promptText`.
 *
 * @param {string} urlKey
 * @param {{dispatchStore: Object, agentStatusStore: Object}} deps
 * @param {{issueIdentifier?: string, lean?: boolean, noPrompt?: boolean, horizon?: 'all', steps?: boolean}} [opts]
 * @returns {Promise<{live: Array, history: Array, agentStatus: Array, timing: Object}>}
 */
async function _fetchWorkspaceData(urlKey, { dispatchStore, agentStatusStore }, { issueIdentifier, lean = false, noPrompt = false, horizon, steps = false } = {}) {
  const since = horizon === TASK_LIFE_HORIZON ? null : new Date(Date.now() - LOOKBACK_MS);
  const itemOpts = issueIdentifier ? { issueIdentifier } : undefined;
  const historyOpts = {
    ...(issueIdentifier ? { issueIdentifier } : {}),
    ...(since ? { since } : {}),
    // Feedback without the prompt: the one projection a non-lean reader that never
    // renders `promptText` (the task page, the sessions list) passes explicitly.
    ...(noPrompt && !lean ? { projection: { prompt: 0 } } : {}),
    // LIN-4622: each row's step and run view from the step-state rule (`stepViewsOf`, lib/dispatch-store.js): healed,
    // and every row of its run read in one batched query, so a run's state sees workers outside this read.
    ...(steps ? { withLineage: true } : {}),
  };
  const statusOpts = {
    ...(issueIdentifier ? { taskIdentifier: issueIdentifier } : {}),
    ...(since ? { since } : {}),
  };

  // Time each read without serialising them: a measurement must not become the
  // latency it measures. The ms ride back on `timing` (LIN-623).
  const timed = (p) => {
    const start = Date.now();
    return p.then(value => ({ value, ms: Date.now() - start }));
  };
  const [live, history, status] = await Promise.all([
    timed(Promise.resolve(_readLive(dispatchStore, urlKey, itemOpts, lean))),
    timed(Promise.resolve(_readHistory(dispatchStore, urlKey, historyOpts, lean))),
    timed(Promise.resolve(agentStatusStore.listStatus(urlKey, statusOpts))),
  ]);

  // LIN-4622: a row still in the queue is a queued step; its run's state is read off the run's taken rows.
  const liveRead = Array.isArray(live.value) ? live.value : [];
  const liveRows = steps ? liveRead.map(_queuedStep) : liveRead;
  const historyFetched = Array.isArray(history.value?.items) ? history.value.items : [];
  const statusRows = Array.isArray(status.value?.items) ? status.value.items : [];
  const historyRows = historyFetched;

  return {
    live: liveRows,
    history: historyRows,
    agentStatus: statusRows,
    timing: {
      liveMs: live.ms,
      historyMs: history.ms,
      statusMs: status.ms,
      liveRows: liveRows.length,
      historyRows: historyRows.length,
      statusRows: statusRows.length,
      leanRead: lean,
    },
  };
}

/** A queue row as a step (LIN-4622): queued, with no run state of its own (`stepState` set only on a `steps` read). */
function _queuedStep(row) {
  return row ? { ...row, stepState: 'queued', storedStepState: 'queued', stepWords: STEP_STATE_WORDS.queued, stepStatus: 'queued', stepCompletedAt: null, runState: null, stepLastActivityAt: null } : row;
}

/**
 * The store's default read is lean (LIN-3812: scalars + a self-healed digest, so
 * the LIN-3011 self-heal now lives in the store). A non-lean build derives from
 * `prompt` and raw `feedback[]`, so it asks for the named whole-document reads.
 * A store double that predates them serves the same rows from the plain reads.
 */
function _readLive(dispatchStore, urlKey, opts, lean) {
  if (!lean && typeof dispatchStore.listItemsWithPrompt === 'function') return dispatchStore.listItemsWithPrompt(urlKey, opts);
  return dispatchStore.listItems(urlKey, opts);
}

function _readHistory(dispatchStore, urlKey, opts, lean) {
  if (!lean && typeof dispatchStore.listHistoryWithBodies === 'function') return dispatchStore.listHistoryWithBodies(urlKey, opts);
  return dispatchStore.listHistory(urlKey, opts);
}

/**
 * Re-read history rows WHOLE by `_id` (prompt excluded), digest each, and when
 * `persist` write the digest back. Kept as an export for the ticket closer; the
 * implementation is the store's (LIN-3812: one implementation).
 *
 * @param {string[]} ids
 * @param {Object} dispatchStore
 * @param {{persist?: boolean}} [opts]
 * @returns {Promise<Map<string, {feedbackVersion: number, feedbackDigest: Object}>>}
 */
export async function redigestHistoryRows(ids, dispatchStore, opts) {
  return dispatchStore.redigestHistoryRows(ids, opts);
}

// ─── Public API ──────────────────────────────────────────────────────────────

function _requireStores({ dispatchStore, agentStatusStore }) {
  if (!dispatchStore || !agentStatusStore) {
    throw new Error('pipeline-loops: dispatchStore and agentStatusStore must be injected');
  }
}

/**
 * All Loops for one issue, `dispatchedAt` ascending, iteration 1-based across
 * live and historic dispatches. Never lean (the task page reads the raw feedback); `deps.noPrompt` drops only the prompt (LIN-3812).
 *
 * @param {string} urlKey
 * @param {string} issueIdentifier e.g. "LIN-42"
 * @param {Object} [deps] - `{ dispatchStore, agentStatusStore, horizon, noPrompt, steps }`;
 *   `horizon: 'all'` bypasses the 30-day window (store `since` and build cutoff)
 *   so a task page shows a task's whole life. `noPrompt` (LIN-3812) drops the
 *   prompt from the read (`promptText` is then null); the raw feedback stays.
 *   `steps` (LIN-4622) gives each loop its step view (the step-state rule), as a run read does.
 * @returns {Promise<Array<Object>>}
 */
export async function getLoopsForIssue(urlKey, issueIdentifier, deps = {}) {
  if (!urlKey || !issueIdentifier) return [];
  _requireStores(deps);
  const { dispatchStore, agentStatusStore, horizon, noPrompt = false, steps = false } = deps;
  const { live, history, agentStatus } = await _fetchWorkspaceData(
    urlKey, { dispatchStore, agentStatusStore }, { issueIdentifier, horizon, noPrompt, steps }
  );
  return _buildLoops({ liveItems: live, historyItems: history, agentStatusEntries: agentStatus, horizon });
}

/**
 * LIN-4068: the windowed loops of a set of tasks (a subtree) in ONE batched read per store, built once. The same window
 * and lean shape as `getLoopsForWorkspace`, so a subtree read and Home's workspace read give the same facts.
 *
 * @param {string} urlKey
 * @param {string[]} issueIdentifiers
 * @param {Object} deps - `{ dispatchStore, agentStatusStore }`
 * @returns {Promise<Array<Object>>}
 */
export async function getLoopsForIssues(urlKey, issueIdentifiers, deps = {}) {
  const ids = [...new Set((issueIdentifiers || []).filter(Boolean))];
  if (!urlKey || ids.length === 0) return [];
  _requireStores(deps);
  const { dispatchStore, agentStatusStore, steps = false } = deps;
  const { live, history, agentStatus } = await _fetchWorkspaceData(urlKey, { dispatchStore, agentStatusStore }, { issueIdentifier: ids, lean: true, steps });
  return _buildLoops({ liveItems: live, historyItems: history, agentStatusEntries: agentStatus, lean: true });
}

/**
 * All Loops across a workspace (iteration per issue, not global). `lean`
 * omits `promptText` and projects `prompt`/`feedback` out of the read.
 *
 * @param {string} urlKey
 * @param {Object} [deps] - `{ dispatchStore, agentStatusStore, lean, steps }` (`steps`, LIN-4622: each loop's step view)
 * @returns {Promise<Array<Object>>}
 */
export async function getLoopsForWorkspace(urlKey, deps = {}) {
  if (!urlKey) return [];
  _requireStores(deps);
  const { dispatchStore, agentStatusStore, lean = false, steps = false } = deps;
  const { live, history, agentStatus } = await _fetchWorkspaceData(urlKey, { dispatchStore, agentStatusStore }, { lean, steps });
  return _buildLoops({ liveItems: live, historyItems: history, agentStatusEntries: agentStatus, lean });
}

/**
 * The `issueGraph` the session inference fallback needs, from the canonical
 * issues the caller already hydrated (LIN-593): identifier → parent identifier,
 * null for an issue whose parent is outside the set.
 *
 * @param {Array<Object>} issues - `{ id, identifier, parent:{id} }`
 * @returns {{parentOf: Object<string,string|null>}}
 */
export function deriveIssueGraph(issues) {
  const byId = new Map();
  for (const issue of issues || []) {
    if (issue && issue.id) byId.set(issue.id, issue);
  }
  const nameOf = (issue) => issue.identifier || issue.id;
  const parentOf = {};
  for (const issue of byId.values()) {
    const parent = issue.parent?.id ? byId.get(issue.parent.id) : null;
    parentOf[nameOf(issue)] = parent ? nameOf(parent) : null;
  }
  return { parentOf };
}

/**
 * Autopilot (and standalone, follow-up) runs for a workspace (LIN-591). Each loop
 * carries its step's state, as its run shows it, and its run's state (LIN-4622).
 * The inference fallback's hierarchy is injected (`deps.issueGraph`), never
 * fetched; omit it and the fallback attaches only each seed's own loops, while
 * explicit `sessionId` grouping is unaffected.
 *
 * @param {string} urlKey
 * @param {Object} [deps] - `{ dispatchStore, agentStatusStore, issueGraph, lean }`
 * @returns {Promise<Array<Object>>} most recent first
 */
export async function getRunsForWorkspace(urlKey, deps = {}) {
  if (!urlKey) return [];
  _requireStores(deps);
  const { dispatchStore, agentStatusStore, issueGraph = null, lean = false } = deps;
  const { live, history, agentStatus, timing } = await _fetchWorkspaceData(urlKey, { dispatchStore, agentStatusStore }, { lean, steps: true });
  const buildStart = Date.now();
  const loops = _buildLoops({ liveItems: live, historyItems: history, agentStatusEntries: agentStatus, lean });
  const sessions = buildRuns(loops, { issueGraph });
  // Cold-path I/O-vs-CPU split (LIN-623); env-gated so normal polls stay quiet.
  if (lean && process.env.OBSERVATION_FEED_TIMING === '1') {
    const t = timing || {};
    console.log(
      `[LIN-623 obs-timing] ws=${urlKey} ` +
      `readMs={live:${t.liveMs},history:${t.historyMs},status:${t.statusMs}} ` +
      `rows={history:${t.historyRows},status:${t.statusRows},live:${t.liveRows}} ` +
      `buildMs=${Date.now() - buildStart} loops=${loops.length} sessions=${sessions.length} ` +
      `projectedPrompt=${t.leanRead === true}`
    );
  }
  return sessions;
}

/**
 * An extra row (`getRunsForIssues`' `extraItems`) with its step view (LIN-4622): a queued row is a queued step; a taken
 * one takes the store's view of it (`stepViewOfId`, the same rule and run read every other row gets). A store double
 * without the read hands the row back as it came, so a test's row keeps its own shape.
 */
async function _stepViewOfExtra(dispatchStore, urlKey, item) {
  if (item.status === 'queued') return _queuedStep(item);
  if (typeof dispatchStore.stepViewOfId !== 'function') return item;
  const view = await dispatchStore.stepViewOfId(urlKey, item.id);
  if (!view) return item;
  return { ...item, stepState: view.stepState, storedStepState: view.storedState ?? view.stepState, stepWords: view.stepWords ?? null, stepStatus: view.status ?? null, stepCompletedAt: view.completedAt ?? null, runState: view.runState ?? null, stepLastActivityAt: view.lastActivityAt ?? null };
}

/**
 * Runs over a SUBSET of a workspace's issues (LIN-623), for the
 * materialized Observation read-model. The correctness boundary is the issue
 * SET, not the session: an agent-status window ends at the NEXT dispatch of the
 * same issue, so a session is reconstructed faithfully only when every dispatch
 * of every issue it touches is present. So each issue's full row set is read
 * (issue-scoped, indexed), unioned, and run through the same `_buildLoops` /
 * `buildRuns` as the live feed; no `issueGraph` is injected, matching
 * `mergeSessions`.
 *
 * `extraItems` (LIN-2934): rows no per-issue query can reach, namely a GENERAL
 * autopilot anchor (no identifier). Each is in the `getItemStatus` shape with a
 * `status`: `'queued'` routes it to the live bucket, anything else to history.
 * For each identifier-less one, its agent-status rows are also fetched by
 * `dispatchId` (D1), since the per-issue `taskIdentifier` reads can never match
 * them, which keeps this path identical to `getRunsForWorkspace`.
 *
 * @param {string} urlKey
 * @param {Object} deps - `{ dispatchStore, agentStatusStore }`
 * @param {Array<string>} issueIdentifiers
 * @param {{lean?: boolean, extraItems?: Array<Object>}} [opts]
 * @returns {Promise<Array<Object>>}
 */
export async function getRunsForIssues(urlKey, deps = {}, issueIdentifiers = [], { lean = false, extraItems = [] } = {}) {
  if (!urlKey) return [];
  _requireStores(deps);
  const { dispatchStore, agentStatusStore } = deps;
  const ids = [...new Set((issueIdentifiers || []).filter(Boolean))];
  const extras = (extraItems || []).filter(item => item && item.id != null);
  if (ids.length === 0 && (!extraItems || extraItems.length === 0)) return [];

  const since = new Date(Date.now() - LOOKBACK_MS);
  const anchorItems = extras.filter(item => !item.issueIdentifier);
  const [perIssue, anchorStatus] = await Promise.all([
    Promise.all(ids.map(issueIdentifier =>
      _fetchWorkspaceData(urlKey, { dispatchStore, agentStatusStore }, { issueIdentifier, lean, steps: true }))),
    Promise.all(anchorItems.map(item =>
      Promise.resolve(agentStatusStore.listStatus(urlKey, { dispatchId: item.id, since })))),
  ]);

  // Union by id (last write wins; extras override), then build ONCE so
  // iteration numbers and status windows match a whole-workspace build.
  const liveById = new Map();
  const historyById = new Map();
  const statusById = new Map();
  const putAll = (map, rows) => { for (const x of rows) if (x && x.id != null) map.set(x.id, x); };
  for (const r of perIssue) {
    putAll(liveById, r.live);
    putAll(historyById, r.history);
    putAll(statusById, r.agentStatus);
  }
  for (const r of anchorStatus) putAll(statusById, r?.items || []);
  // LIN-4622: an extra row (a general anchor read on its own) carries its step view too, as every row read by issue does.
  const extraViews = await Promise.all(extras.map(item => _stepViewOfExtra(dispatchStore, urlKey, item)));
  extras.forEach((item, i) => (item.status === 'queued' ? liveById : historyById).set(item.id, extraViews[i]));

  const loops = _buildLoops({
    liveItems: [...liveById.values()],
    historyItems: [...historyById.values()],
    agentStatusEntries: [...statusById.values()],
    lean,
  });
  return buildRuns(loops, { issueGraph: null });
}

// Internal exports for unit tests. Not part of the public contract.
export const __internal = {
  _stepEndedAt,
  _deriveStage,
  _matchAgentStatusToLoop,
  _buildLoops,
  buildRuns,
  _hierarchyHelpers,
  _sessionWindow,
  _assembleSession,
  _fetchWorkspaceData,
  _findLastDecision,
  correlateDecisionCase,
  LOOKBACK_MS,
};
