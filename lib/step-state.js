/**
 * The step-state rule (LIN-4620, P1 of LIN-4617): which step a delivery belongs to, what state a step is in, and
 * what state a run is in. The words are defined in docs/architecture/runs-and-steps.md; this module is the one place
 * they are decided. Every surface that says whether something is finished reads this rule (P1 the proxy API and the
 * Dispatch page; P2 to P4 the rest), and `tests/unit/lin-4620-marker-import-census.test.js` fails any other module
 * that reads the status markers itself.
 *
 * Three pure functions and one accessor:
 *
 *   stepIdOf(row)                       the stored step id (`rootItemId` until R3 renames it)
 *   membership(row, lookup)             the step a delivery belongs to (null for an abort row)
 *   deriveStepState(deliveries, opts)   a step's state from its taken deliveries
 *   deriveRunState({supervisor, workers, now})  a run's state from its steps
 *
 * And the one clock (LIN-4621, P2): `lastActivityAt(deliveries)` when a step was last active, judged against
 * `RECENT_ACTIVITY_MS` by `isRecentlyActive`, for unfinished steps only.
 *
 * And the write-time form (LIN-3812, closes LIN-2120): the step's values are stored on every row of it, under the
 * stored names that stay until R3:
 *
 *   lineageStatus          the step's status word on the wire (done, failed, aborted, skipped, closed, blocked), or null
 *   lineageCompletedAt     when the step ended (its deciding end event's timestamp), or null
 *   lineageFeedbackCount   the row's own entries plus its step siblings' entries tagged with the step and posted at or
 *                          after its own dispatch (LIN-1470: unchanged by LIN-4620, which changed the state, not the count)
 *   lineageBasis           input counter: bumped by every write that changes an input
 *   lineageStatusBasis     the lineageBasis the three values above were derived from
 *                          (null = never derived; the self-heal fills it on read)
 *   stepState              the step's state (STEP_STATES), new with LIN-4620 and named in the new vocabulary already
 *   stepLastActivityAt     the step's last activity (its latest entry or take), for the run rule's 15-minute clock
 *   stepRuleVersion        the STEP_RULE_VERSION the values were derived under (absent = the per-row rule before it)
 *
 * A row is FRESH when `lineageStatusBasis === lineageBasis` AND `stepRuleVersion === STEP_RULE_VERSION`. A basis
 * mismatch is how a raced write is detected (a sibling's fan-out landing after a recompute already counted its entry);
 * a version mismatch is a row derived under an older rule. Either way the read-time self-heal re-derives it, and the
 * deferred backfill (`backfillStepRuleVersion`) re-derives every old-version row once after a deploy.
 *
 * What changed from the per-row lineage derivation it replaces (`deriveLineageFields`, LIN-1470/LIN-3812), each on
 * purpose and pinned by `tests/unit/lin-4620-step-state.test.js`:
 *   - one state per step, not per row: the forward-only merge (LIN-1470 F7) is replaced by "a delivery taken after an
 *     end means working", so a rework after `[done]` reads working on every row of the step, the first row included;
 *   - an untagged wake belongs to its `followUpTo` target's step (it read only its own feedback before);
 *   - a member's untagged entries are events of the whole step (a sibling's had to carry the anchor tag);
 *   - the latest status event decides (a `[blocked]` after a `[done]` reads blocked; before, any terminal won);
 *   - an `[aborted]` on the step is final (LIN-4080); a harvested abort still only counts when it is not older than
 *     the step's last end (LIN-1261 F1), and it now applies to the whole step, not only the row it targets;
 *   - a closed stamp decides only on the step's newest delivery, and `handed-on` is not an end (before, any stamp on
 *     the row read `closed`).
 */
import { NEVER_RAN, deriveCompletedAt, deriveWireStatus, feedbackWithHarvestedAbort, findWakeEvent, harvestAbortedTargets, isResumeEntry, isStatusBearingEntry, mergeLineageFeedback, terminalStatusOf, wakeMarkerOf } from './dispatch-terminal.js';
import { STATE_WORDS } from './state-words.js';
import { toEpochMs } from './utils/time.js';
import { RECENT_ACTIVITY_MS } from './recent-activity.js';
import { DECISION_LIFECYCLE_STAMP_KINDS } from './dispatch-feedback-kinds.js';

/** CAS attempts a recompute makes on a row before it logs and leaves the previous values. */
export const LINEAGE_RECOMPUTE_ATTEMPTS = 3;

/** Wire statuses that end a step: a closer never overrides one (terminal > closed > blocked). */
export const LINEAGE_TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'aborted', 'skipped']);

/** The columns a derivation reads. Exclusion form: the only projection the mock and MangoDB are known to share. */
export const LINEAGE_ROW_PROJECTION = Object.freeze({ prompt: 0, feedbackDigest: 0 });

/**
 * The version of the rule the stored step values were derived under. A row stored under another version (or none: the
 * per-row derivation before LIN-4620) is never fresh, so it is re-derived on read and by the deferred backfill. Bump it
 * whenever the rule changes what a row stores. `lineageBasis` is not this: it counts input writes for the compare-and-set
 * and must keep doing only that.
 *   1: LIN-4620, the step-state rule (one state per step, stepState and stepLastActivityAt stored on every row).
 *   2: LIN-4621, `lastActivityAt` counts only the session's activity (`isActivityEntry`: a `[stalled?]` warning or a
 *      decision-lifecycle stamp is not), so a stalled session goes quiet; and a whole row never reads the stored value.
 */
export const STEP_RULE_VERSION = 2;

/**
 * Seed for a row that never joins a step (`cancelled` / `expired` archives): nothing can ever change its derivation,
 * so it is born fresh (a row that never ran reads stopped). A `taken` archive is NOT seeded fresh (see
 * `LINEAGE_TAKEN_SEED`).
 */
export const LINEAGE_STATIC_SEED = Object.freeze({
  lineageStatus: null,
  lineageCompletedAt: null,
  lineageFeedbackCount: 0,
  lineageBasis: 0,
  lineageStatusBasis: 0,
  stepState: 'stopped',
  stepLastActivityAt: null,
  stepRuleVersion: STEP_RULE_VERSION
});

/**
 * Seed for a `taken` archive: `lineageStatusBasis: null` is the "not yet derived" marker legacy rows carry too, so a
 * crash between the insert and its recompute is healed by the read-time self-heal and `ensureLineageStatus`.
 */
export const LINEAGE_TAKEN_SEED = Object.freeze({ ...LINEAGE_STATIC_SEED, lineageStatusBasis: null, stepState: null });

/** The states a step or run can be in (docs/architecture/runs-and-steps.md). */
export const STEP_STATES = Object.freeze(['queued', 'working', 'waiting', 'parked', 'done', 'failed', 'stopped']);

/**
 * The words a page shows for each state, from the one table (`STATE_WORDS`, lib/task-state.js, LIN-4552).
 *
 * Each word is read from that table when it is asked for, not copied when this module loads (LIN-4623): the cost and
 * Loop readers now take their membership from this module, and lib/task-state.js reaches them (through lib/run-view.js
 * and lib/cost-read.js), so this module can be evaluated while lib/task-state.js is still loading. A copy at load time
 * read `STATE_WORDS` before it existed.
 */
const STATE_WORD_KEY = Object.freeze({
  queued: 'queued', working: 'working', waiting: 'needs-you', parked: 'parked', done: 'done', failed: 'failed', stopped: 'stopped'
});
export const STEP_STATE_WORDS = Object.freeze(Object.defineProperties({}, Object.fromEntries(
  Object.entries(STATE_WORD_KEY).map(([state, key]) => [state, { get: () => STATE_WORDS[key], enumerable: true }])
)));

/** States that end a step (a list, for a reader that selects them in a query: lib/account-erasure.js). */
export const ENDED_STEP_STATES = Object.freeze(['done', 'failed', 'stopped']);
const ENDED_STATES = new Set(ENDED_STEP_STATES);

/** Is this state an ending (done, failed, stopped)? */
export const isEndedState = (state) => ENDED_STATES.has(state);

/**
 * The one notion of "recently active" (LIN-4617): 15 minutes, since Simple Dispatcher posts at least every 10
 * (`HEARTBEAT_POST_CAP_MS`). It applies to unfinished steps only. LIN-4621 retired the two clocks it replaces, the
 * Live console's 1h lane clock and the liveness detectors' own 15m constant: every reader of "is this still going"
 * reads this constant, through `isRecentlyActive` where it has a step. Defined in the leaf
 * lib/recent-activity.js (so modules with a pinned import graph can read it without this module's) and re-exported
 * here: one binding, not a copy.
 */
export { RECENT_ACTIVITY_MS };

/**
 * A row's stored step state, or what it stands for when none has been stored yet (LIN-4620): a taken row whose
 * recompute has not landed is a delivery that is running, a queued row is queued, any other row never ran (stopped).
 * The one fallback `stepViewsOf` (lib/dispatch-store.js) and the Loop builder (lib/pipeline-loops.js) share (LIN-4623).
 * @param {{stepState?: string|null, status?: string}} row
 * @returns {string}
 */
export function storedStateOf(row) {
  if (row?.stepState) return row.stepState;
  return row?.status === 'taken' ? 'working' : row?.status === 'queued' ? 'queued' : 'stopped';
}

/**
 * The step view's fields as a history item carries them (LIN-4623): what the store's history read adds to each item
 * under `withLineage` (lib/dispatch-store.js `_readHistory`), and what a reader that took a row by id adds from the
 * store's `stepViewOfId`, so a Loop built from either reads the same step. `view` is a `stepViewsOf` entry.
 * @param {{status: string, stepState: string, stepWords: ?string, runState: ?string, lastActivityAt: *, storedState: string, completedAt: *}} view
 * @returns {Object}
 */
export function stepViewItemFields(view) {
  return {
    outcome: view.status,
    stepState: view.stepState,
    stepWords: view.stepWords,
    runState: view.runState,
    stepLastActivityAt: view.lastActivityAt,
    storedStepState: view.storedState,
    stepCompletedAt: view.completedAt
  };
}

/**
 * Whether a Loop is a live parked waiter (LIN-4623): its step, as the rule stores it (`storedStepState`, carried on the
 * Loop, lib/pipeline-loops.js), is parked (`[pending]`, waiting on something outside it). An ended step (done, failed,
 * stopped: aborted, closed by a stamp, never ran) is not, nor is a step waiting on a person, a working one, or a row
 * still queued. The one predicate the liveness sweep (`sweepD2`, LIN-3258) and the CI wake sweep (LIN-3661) share; it
 * replaces `isLiveParkedWaiter` (lib/dispatch-terminal.js), which read the row's own markers.
 * @param {Object|null|undefined} loop
 * @returns {boolean}
 */
export function isParkedWaiter(loop) {
  if (!loop || loop.source === 'live') return false;
  return loop.storedStepState === 'parked';
}

/** The closed-stamp reason that says a delivery passed its session on to a later delivery: not an end. */
const HANDED_ON = 'handed-on';

const rowKey = (row) => row.id ?? row._id;

// ─── Which step a delivery belongs to ─────────────────────────────────────────────────────────────────────────

/**
 * The step id stored on a row: `rootItemId` until R3 renames it to `stepId`. The one accessor every reader of the
 * stored field goes through (P1 to P4), so the rename changes one line.
 * @param {{rootItemId?: string|null}} row
 * @returns {string|null}
 */
export function stepIdOf(row) {
  return row?.rootItemId || null;
}

/**
 * The step of a row that is not a wake: its stored step id, else the first own feedback entry carrying one, else its
 * own id (LIN-1470). NEVER `sessionId` / `sessionGroupId`: every worker an autopilot spawns shares its supervisor's
 * `sessionId`, so grouping on it would collapse all siblings into one step (the LIN-1461 bug). Reads raw docs (`_id`)
 * and formatted rows (`id`) alike. The cost readers (lib/effort-readout.js) still read it under this name until P4.
 */
export const anchorFor = (row) => stepIdOf(row) ?? row.feedback?.find(f => f?.rootItemId)?.rootItemId ?? rowKey(row);

/**
 * Whether a row is a delivery that counts as a member of its step: it ran (`status === 'taken'`), and it is not an abort
 * row (`abort`, Home's Stop: it records a stop, not work). Queued, cancelled and expired rows never ran. Moved here from
 * lib/lineage-membership.js (LIN-4147) by LIN-4623, so the rule's owner holds the whole membership answer and the cost
 * readers read it rather than the rule reading them.
 * @param {{status?: string, abort?: boolean}} row
 * @returns {boolean}
 */
export function isMember(row) {
  return row.status === 'taken' && row.abort !== true;
}

/**
 * The key of the step a row belongs to, as a string, for a reader that keys rows by step without the other rows to hand
 * (the cost and usage readers, LIN-4623): `membership` with no lookup, so a wake reads its stored step id once it is
 * stamped (`_deliverWake`, `backfillWakeStepIds`), else its `followUpTo` target; an abort row, which is no step's
 * member, keys by its own id. Null only for a row with no id at all. It replaces the cost readers' own key
 * (`anchorOf`, LIN-4147), which read `rootItemId` alone and so disagreed with this rule on a wake not yet stamped and
 * on a row whose step was only ever tagged on its entries.
 * @param {Object} row  raw doc or formatted row
 * @returns {string|null}
 */
export function stepKeyOf(row) {
  const key = membership(row) ?? rowKey(row);
  return key == null ? null : String(key);
}

/** A row whose step came from an entry-level tag only (no stored step id): see `recomputeLineageRows`. */
const anchorFromEntryOnly = (row) => !stepIdOf(row) && !!row.feedback?.some(f => f?.rootItemId);

/**
 * The step a delivery belongs to. Pure.
 *
 *  1. An abort row (`abort: true`, Home's Stop) is never a member: null. Its `[aborted]` is attributed to the
 *     delivery it targets (LIN-1261 F2).
 *  2. A wake (`kind: 'wake'`) belongs to its `followUpTo` target's step, resolved recursively through `lookup`. When
 *     the target is not in the read, the wake's own stored step id is used once it differs from its own id (a tagged
 *     post reconciles it, `addFeedback`), else the `followUpTo` id. A wake is addressed to its supervisor's session,
 *     so it joins the supervisor's step, never a worker's (LIN-1469 I1).
 *  3. Any other row: `anchorFor`.
 *
 * @param {Object} row  raw doc or formatted row
 * @param {(id: string) => Object|undefined} [lookup]  the rows in the read, by id
 * @returns {string|null}
 */
export function membership(row, lookup = () => undefined) {
  return membershipOf(row, lookup, new Set());
}

function membershipOf(row, lookup, seen) {
  if (!row || row.abort === true) return null;
  if (row.kind === 'wake' && row.followUpTo) {
    const own = rowKey(row);
    seen.add(own);
    const target = seen.has(row.followUpTo) ? undefined : lookup(row.followUpTo);
    if (target) return membershipOf(target, lookup, seen) ?? row.followUpTo;
    const stored = stepIdOf(row);
    return stored && stored !== own ? stored : row.followUpTo;
  }
  return anchorFor(row);
}

// ─── A step's state ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * The status event an entry states for its step, or null: an end (`[done]`/`[complete]`, `[failed]`, `[aborted]`,
 * `[skipped]`), a pause (`[blocked]`, `[pending]`) or the runner's resume (`[working] Session resumed.`). Only entries
 * that speak for the run count (LIN-4559): a child agent's `[done]` is not the step's.
 */
function eventOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const end = terminalStatusOf(entry);
  if (end) return { kind: 'end', status: end };
  const wake = wakeMarkerOf(entry);
  if (wake === 'blocked' || wake === 'pending') return { kind: 'pause', status: wake };
  if (isResumeEntry(entry)) return { kind: 'resume', status: null };
  return null;
}

/**
 * When a delivery was picked up: history `resolvedAt` (take/archive time), never earlier than its `dispatchedAt` (a
 * delivery cannot be taken before it was dispatched, whatever a stored clock says), so a follow-up dispatched after an
 * end always reads working (LIN-1470 F7: never complete before it was dispatched).
 */
function takenMsOf(row) {
  const times = [toEpochMs(row.resolvedAt), toEpochMs(row.dispatchedAt)].filter(ms => ms != null);
  return times.length ? Math.max(...times) : null;
}

/** Timestamp order, junk-safe: an entry with no readable time sorts last; ties keep their input order. */
function byTime(a, b) {
  const aOk = a.ms != null;
  const bOk = b.ms != null;
  if (aOk && bOk) return a.ms - b.ms;
  if (aOk !== bOk) return aOk ? -1 : 1;
  return 0;
}

/** Row-key order for the deliveries, so ties do not depend on the caller's query order (LIN-1465). */
function byRowKey(a, b) {
  const ak = String(rowKey(a) ?? '');
  const bk = String(rowKey(b) ?? '');
  return ak < bk ? -1 : ak > bk ? 1 : 0;
}

// ─── When a step was last active ──────────────────────────────────────────────────────────────────────────────

/** Does an entry speak for the step `stepId`? Untagged entries are the step's; a tag for another step is that step's. */
const entryCounts = (entry, stepId, allEntries) => !!entry && (allEntries || !entry.rootItemId || entry.rootItemId === stepId);

/**
 * A runner's stall warning: a heartbeat-kind entry whose message starts `[stalled?]` (Simple Dispatcher re-posts one
 * every `HEARTBEAT_POST_CAP_MS` while a session makes no progress). It says the session is NOT active (LIN-3358). The
 * same definition as the closer's write guard (`STALL_WARNING_ENTRY`, lib/dispatch-store.js).
 */
export const isStallWarning = (entry) => !!entry && entry.kind === 'heartbeat' && /^\[stalled\?\]/.test(entry.message || '');

/**
 * Is an entry something the session did, so that it counts as the step's activity (LIN-4621)? Every entry but two:
 *  - a stall warning (`isStallWarning`): it says the session is not active;
 *  - a decision-lifecycle stamp (`DECISION_LIFECYCLE_STAMP_KINDS`, lib/dispatch-feedback-kinds.js): metadata the store
 *    wrote about an answer or a withdrawal, never the session's own words (history: nothing writes them now).
 * @param {Object} entry
 * @returns {boolean}
 */
export const isActivityEntry = (entry) => !!entry && !isStallWarning(entry) && !DECISION_LIFECYCLE_STAMP_KINDS.has(entry.kind);

/**
 * When a step was last active (LIN-4621): the one definition, read by `deriveStepState` when it stores
 * `stepLastActivityAt` and by every reader of a stored row. Pure.
 *
 * Input: the step's deliveries, raw docs or formatted rows, read whole (with `feedback`) or lean (without it).
 *  - Only deliveries that were picked up count (`status: 'taken'`; abort rows excluded unless `allEntries`). A step
 *    nothing has picked up has no activity: null.
 *  - Per delivery, the latest of: when it was picked up (`takenMsOf`), and every entry it carries that speaks for the
 *    step (untagged, or tagged with `stepId`; `allEntries` counts every entry, for a row read on its own) that is
 *    something the session did (`isActivityEntry`: not a stall warning, not a decision-lifecycle stamp).
 *  - A delivery read lean (no `feedback` array) reads its stored `stepLastActivityAt` instead of its entries: the value
 *    the write-time derivation stored, carried forward by the tagged-entry fan-out's `$max`. A delivery read whole
 *    never reads the stored value, so a re-derivation always recomputes it from the entries (a stored value can heal).
 *  - A missing or unreadable field contributes nothing; a delivery with none of them contributes nothing.
 *
 * It says nothing about whether the step has finished: that is `deriveStepState`'s. Recency is judged on unfinished
 * steps only, by `isRecentlyActive`.
 *
 * @param {Array<Object>} deliveries
 * @param {{stepId?: string|null, allEntries?: boolean}} [opts]
 * @returns {number|null} epoch ms
 */
export function lastActivityAt(deliveries, { stepId = null, allEntries = false } = {}) {
  let latest = null;
  const consider = (ms) => { if (ms != null && (latest == null || ms > latest)) latest = ms; };
  for (const row of Array.isArray(deliveries) ? deliveries : []) {
    if (!row || row.status !== 'taken' || (!allEntries && row.abort === true)) continue;
    consider(takenMsOf(row));
    if (!Array.isArray(row.feedback)) { consider(toEpochMs(row.stepLastActivityAt)); continue; }
    for (const entry of row.feedback) {
      if (entryCounts(entry, stepId, allEntries) && isActivityEntry(entry)) consider(toEpochMs(entry.timestamp));
    }
  }
  return latest;
}

/**
 * Was an unfinished step active within `windowMs` (default `RECENT_ACTIVITY_MS`, the one clock) of `now`? Pure.
 *
 * Input: a step view `{state, lastActivityAt}` (`lastActivityAt` in epoch ms, a Date or an ISO string).
 *  - A finished step (done, failed, stopped) is never recently active, however recent its last entry: an ending is
 *    not activity that keeps anything open.
 *  - A step with no state, or one still queued, is not judged: false.
 *  - A missing or unreadable `lastActivityAt` reads as no activity: false.
 *
 * @param {{state?: string|null, lastActivityAt?: *}|null|undefined} step
 * @param {{now?: number, windowMs?: number}} [opts]
 * @returns {boolean}
 */
export function isRecentlyActive(step, { now = Date.now(), windowMs = RECENT_ACTIVITY_MS } = {}) {
  if (!step || !step.state || step.state === 'queued' || isEndedState(step.state)) return false;
  const ms = toEpochMs(step.lastActivityAt);
  return ms != null && now - ms <= windowMs;
}

/** Is this loop a delivery still in the queue (not yet picked up by its session)? The one test; run-view and the pages import it. */
export const isQueuedLoop = (loop) => !!loop && (loop.source === 'live' || loop.agentState === 'queued');

/**
 * A step's state from its deliveries. Pure.
 *
 *  - Only deliveries that were taken count (`status: 'taken'`, abort rows excluded); with none the step is queued.
 *  - The step's entries are every delivery's entries that are untagged or tagged with the step id. An entry tagged
 *    with another step speaks for that step.
 *  - An `[aborted]` on the step is final (LIN-4080): the step reads stopped from it on. A harvested abort (posted on an
 *    abort row that targets one of the deliveries) counts only when it is not older than the step's last end
 *    (LIN-1261 F1: an abort never relabels a step that had already ended, nor rewinds its end).
 *  - Otherwise the latest status event decides, but only if it is not older than the newest delivery taken in the
 *    step: a delivery taken after an end means the step is working again. A resume clears a pause.
 *  - A step that has not ended reads stopped when its newest delivery is closed with an outcome other than
 *    `handed-on` (closed with no outcome). `handed-on` says the session went on in a later delivery: not an end.
 *
 * @param {Array<Object>} deliveries  the step's rows (any status; only taken non-abort rows count)
 * @param {{stepId?: string|null, abortEntries?: Array<Object>, allEntries?: boolean}} [opts]
 *   `abortEntries`: harvested `[aborted]` entries targeting the deliveries; `allEntries`: count every entry (a row
 *   read on its own, such as an abort row, has no step to tag against)
 * @returns {{state: string, status: string|null, completedAt: *, entryCount: number, lastActivityAt: number|null}}
 *   `state` is the step's state (stored as `stepState`); `status` is the wire word stored as `lineageStatus`.
 */
export function deriveStepState(deliveries, { stepId = null, abortEntries = [], allEntries = false } = {}) {
  const taken = (Array.isArray(deliveries) ? deliveries : [])
    .filter(row => row && row.status === 'taken' && (allEntries || row.abort !== true))
    .sort(byRowKey);
  if (taken.length === 0) return { state: 'queued', status: null, completedAt: null, entryCount: 0, lastActivityAt: null };

  const entries = taken.flatMap(row => (Array.isArray(row.feedback) ? row.feedback : []).filter(entry => entryCounts(entry, stepId, allEntries)));
  const events = entries
    .map(entry => ({ entry, ms: toEpochMs(entry.timestamp), ...eventOf(entry) }))
    .filter(e => e.kind)
    .sort(byTime);

  let newest = null;
  let newestMs = null;
  for (const row of taken) {
    const ms = takenMsOf(row);
    if (newest === null || (ms != null && (newestMs == null || ms > newestMs))) { newest = row; newestMs = ms; }
  }
  const base = { entryCount: entries.length, lastActivityAt: lastActivityAt(taken, { stepId, allEntries }) };

  // An abort is final. A harvested one must not be older than the step's last end (F1).
  const lastEnd = [...events].reverse().find(e => e.kind === 'end' && e.status !== 'aborted');
  const harvested = (Array.isArray(abortEntries) ? abortEntries : []).filter(Boolean).map(entry => ({ entry, ms: toEpochMs(entry.timestamp) }))
    .filter(a => !lastEnd || (lastEnd.ms != null && a.ms != null && a.ms > lastEnd.ms));
  const aborts = [...events.filter(e => e.kind === 'end' && e.status === 'aborted'), ...harvested].sort(byTime);
  if (aborts.length) return { ...base, state: 'stopped', status: 'aborted', completedAt: aborts[0].entry.timestamp ?? null };

  const latest = events[events.length - 1];
  // An event decides unless a delivery was provably taken after it.
  const decides = latest && !(latest.ms != null && newestMs != null && latest.ms < newestMs);
  if (decides && latest.kind === 'end') {
    const state = latest.status === 'failed' ? 'failed' : 'done';
    return { ...base, state, status: latest.status, completedAt: latest.entry.timestamp ?? null };
  }
  const closed = newest?.bookkeeping && newest.bookkeeping.reason !== HANDED_ON;
  if (closed) return { ...base, state: 'stopped', status: 'closed', completedAt: null };
  if (decides && latest.kind === 'pause') {
    return latest.status === 'blocked'
      ? { ...base, state: 'waiting', status: 'blocked', completedAt: null }
      : { ...base, state: 'parked', status: null, completedAt: null };
  }
  return { ...base, state: 'working', status: null, completedAt: null };
}

/**
 * A loop's step, as a page reads it (LIN-4622): `{state, status}`. A run read (`getRunsFor*`, `getLoopsFor*` with
 * `steps`, lib/pipeline-loops.js) gives every loop its stored step view, and that is returned as it came: `stepState` (as
 * its run shows it) and `stepStatus` (the stored status word, `statusWordOf`). A loop read without one (a loop built by
 * hand, or by a reader that did not ask) is put through this rule's single-delivery form, from the facts the loop builder
 * read off that delivery's feedback with this rule's own marker readers (`terminalStatus`, `wakeMarker`) and its stamp
 * (`bookkeeping`), in `deriveStepState`'s order: a row still queued reads queued, a row that never ran stopped, an abort
 * stopped, the latest other event decides when it is an end, then a closing stamp (never `handed-on`) reads stopped, then
 * a pause, else working.
 * It has no run around it, so it cannot apply the run rule; only a run read can. Pure.
 *
 * @param {Object} loop  a loop (lib/pipeline-loops.js `_loopRecord`)
 * @returns {{state: string, status: string|null}}
 */
export function stepStateOfLoop(loop) {
  if (!loop) return { state: 'queued', status: 'queued' };
  if (typeof loop.stepState === 'string') return { state: loop.stepState, status: loop.stepStatus ?? null };
  // An abort is final (LIN-4080), a delivery still in the queue included (Home's Stop on a queued row, LIN-1257).
  if (loop.terminalStatus === 'aborted') return { state: 'stopped', status: 'aborted' };
  if (isQueuedLoop(loop)) return { state: 'queued', status: 'queued' };
  if (NEVER_RAN.has(loop.historyStatus)) return { state: 'stopped', status: loop.historyStatus };
  // A legacy stored status (a pre-history `done`) reads the word it stands for, as `ownFields` reads it.
  if (loop.historyStatus && loop.historyStatus !== 'taken' && STATE_OF_WORD[loop.historyStatus]) return { state: STATE_OF_WORD[loop.historyStatus], status: loop.historyStatus };
  // The loop builder always sets its facts (`!== undefined` means "built there"). A loop built elsewhere, with its raw
  // feedback and no facts, goes through the rule itself, over that one delivery.
  if (loop.terminalStatus === undefined && Array.isArray(loop.feedback)) {
    const step = deriveStepState([{ id: loop.loopId, status: 'taken', feedback: loop.feedback, bookkeeping: loop.bookkeeping ?? null, resolvedAt: loop.resolvedAt ?? null, dispatchedAt: loop.dispatchedAt ?? null }], { allEntries: true });
    return { state: step.state, status: statusWordOf({ status: 'taken', stepState: step.state, lineageStatus: step.status }) };
  }
  const end = loop.terminalStatus ?? null;
  const wake = loop.wakeMarker !== undefined ? loop.wakeMarker : (findWakeEvent(loop.feedback)?.marker ?? null);
  if (NEVER_RAN.has(end)) return { state: 'stopped', status: end };
  if (end === 'aborted') return { state: 'stopped', status: 'aborted' };
  // The latest event decides (a `[blocked]` after a `[done]` is waiting, as in `deriveStepState`): a pause decides over an
  // end only when it is provably later (`wakeAt`, the last wake event's time, after the end's `terminalCompletedAt`).
  const paused = wake === 'blocked' || wake === 'pending';
  const pausedLast = paused && (!end || (toEpochMs(loop.wakeAt) ?? -Infinity) > (toEpochMs(loop.terminalCompletedAt) ?? Infinity));
  if (end === 'failed' && !pausedLast) return { state: 'failed', status: 'failed' };
  if (end && !pausedLast) return { state: 'done', status: end === 'skipped' ? 'skipped' : 'done' };
  if (loop.bookkeeping && loop.bookkeeping.reason !== HANDED_ON) return { state: 'stopped', status: 'closed' };
  if (wake === 'blocked') return { state: 'waiting', status: 'blocked' };
  if (wake === 'pending') return { state: 'parked', status: 'taken' };
  return { state: 'working', status: 'taken' };
}

/**
 * Every loop's step, as a page reads it (LIN-4622): a Map loopId → `{state, status}`. A loop with a step view keeps it
 * (`stepStateOfLoop`). Loops without one are grouped into steps as a run read would group them: by `lineageId` (the
 * loop builder's `membership`), else by the head of the `followUpTo` chain among the loops given (a rework or a reply
 * resumes its step); each step then reads its newest taken delivery (`stepStateOfLoop` on it), so a later delivery's end
 * or take decides, as the rule's latest event does. A delivery still queued reads queued. Pure.
 *
 * @param {Array<Object>} loops
 * @returns {Map<string, {state: string, status: string|null, completedAt?: *}>}  `completedAt`: when the step ended, for
 *   loops read without a view (a viewed loop carries `stepCompletedAt`)
 */
export function stepStatesOfLoops(loops) {
  const list = (Array.isArray(loops) ? loops : []).filter(Boolean);
  const byId = new Map(list.map(l => [l.loopId, l]));
  const keyOf = (loop) => {
    if (loop.lineageId != null) return loop.lineageId;
    let at = loop;
    const seen = new Set([at.loopId]);
    while (at.followUpTo && byId.has(at.followUpTo) && !seen.has(at.followUpTo)) { at = byId.get(at.followUpTo); seen.add(at.loopId); }
    return at.lineageId ?? at.loopId;
  };
  const steps = new Map();
  for (const loop of list) {
    if (typeof loop.stepState === 'string') continue;
    const key = keyOf(loop);
    if (!steps.has(key)) steps.set(key, []);
    steps.get(key).push(loop);
  }
  const out = new Map();
  for (const loop of list) if (typeof loop.stepState === 'string') out.set(loop.loopId, stepStateOfLoop(loop));
  const queued = isQueuedLoop;
  for (const members of steps.values()) {
    const taken = members.filter(l => !queued(l)).sort((a, b) => (toEpochMs(a.takenAt ?? a.resolvedAt ?? a.dispatchedAt) ?? 0) - (toEpochMs(b.takenAt ?? b.resolvedAt ?? b.dispatchedAt) ?? 0));
    const newest = taken.length ? taken[taken.length - 1] : null;
    // The step ends where its newest delivery ended (its own end, as the loop builder read it).
    const step = newest ? { ...stepStateOfLoop(newest), completedAt: newest.terminalCompletedAt ?? null } : null;
    for (const l of members) out.set(l.loopId, queued(l) || !step ? { state: 'queued', status: 'queued' } : step);
  }
  return out;
}

// ─── A run's state ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A run's state from its steps. Pure.
 *
 * The run reads its supervisor step's state, with two rules so that a finished run never shows anything running:
 *  - an unfinished worker step active in the last `RECENT_ACTIVITY_MS` keeps an ended run working;
 *  - an unfinished worker step quiet for longer, under an ended supervisor step, reads stopped.
 *
 * @param {{supervisor: {state: string, lastActivityAt?: number|null}, workers?: Array<{state: string, lastActivityAt?: number|null}>, now?: number}} input
 * @returns {{state: string, workers: Array<Object>}}  `workers` in input order, each with the state it is shown in
 */
export function deriveRunState({ supervisor, workers = [], now = Date.now() }) {
  const supState = supervisor?.state ?? 'queued';
  if (!isEndedState(supState)) return { state: supState, workers: workers.map(w => ({ ...w })) };
  const shown = workers.map(w => (isEndedState(w.state) || isRecentlyActive(w, { now }) ? { ...w } : { ...w, state: 'stopped' }));
  const active = shown.some(w => !isEndedState(w.state));
  return { state: active ? 'working' : supState, workers: shown };
}

// ─── The stored form ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * A row's stored values (names unchanged until R3): the step's status and end, and the row's own count. The count is
 * the per-row one the list has always reported (LIN-1470): own entries plus siblings' step-tagged entries posted at or
 * after the row's own dispatch (`mergeLineageFeedback`). LIN-4620 changed which rows are siblings (an untagged wake
 * is one), not what the count counts.
 */
function storedFields(step, row, siblings, stepId) {
  const count = mergeLineageFeedback(row.feedback || [], siblings.filter(s => s._id !== row._id), stepId, row.dispatchedAt).length;
  return {
    lineageStatus: step.status,
    lineageCompletedAt: step.completedAt,
    lineageFeedbackCount: count,
    stepState: step.state,
    stepLastActivityAt: step.lastActivityAt == null ? null : new Date(step.lastActivityAt),
    stepRuleVersion: STEP_RULE_VERSION
  };
}

/**
 * The stored values of a row that is not a member of any step: a row that never ran (queued, cancelled, expired) or an
 * abort row. Unchanged from the per-row derivation: its own feedback, an abort attributed to it, its own stamp.
 */
function ownFields(row, abortEntry) {
  const own = row.feedback || [];
  const terminalFeedback = feedbackWithHarvestedAbort(own, abortEntry);
  // Its own state, read off its own word (`STATE_OF_WORD`), so a non-member's status word is exactly what it was: a
  // row that never ran reads stopped, a queued row queued, an abort row its own outcome.
  const word = deriveWireStatus({ feedback: terminalFeedback, bookkeeping: row.bookkeeping }) || null;
  const alone = row.status === 'taken' ? deriveStepState([{ ...row, abort: false, feedback: terminalFeedback }], { allEntries: true }) : null;
  const state = row.status === 'queued' ? 'queued'
    : NEVER_RAN.has(row.status) ? 'stopped'
      // A taken row reads its own word; a legacy stored status (a pre-history `done`) reads the word it stands for.
      : (STATE_OF_WORD[word ?? (row.status === 'taken' ? 'taken' : row.status)] ?? 'stopped');
  return {
    lineageStatus: word,
    // Passed through as stored (a Date for every real entry): the wire formats it.
    lineageCompletedAt: deriveCompletedAt(terminalFeedback),
    lineageFeedbackCount: own.length,
    stepState: state,
    stepLastActivityAt: alone?.lastActivityAt == null ? null : new Date(alone.lastActivityAt),
    stepRuleVersion: STEP_RULE_VERSION
  };
}

/**
 * Does the row already store exactly these values? `stepLastActivityAt` is left out on purpose: a take into a working
 * step moves it on every row, and the next tagged entry's fan-out (`$max`) carries it there anyway, so comparing it
 * would turn every take back into a write to every row of the step.
 */
function sameStored(row, fields) {
  return (row.lineageStatus ?? null) === (fields.lineageStatus ?? null)
    && (row.stepState ?? null) === (fields.stepState ?? null)
    && row.stepRuleVersion === fields.stepRuleVersion
    && (row.lineageFeedbackCount ?? 0) === fields.lineageFeedbackCount
    && (toEpochMs(row.lineageCompletedAt) ?? row.lineageCompletedAt ?? null) === (toEpochMs(fields.lineageCompletedAt) ?? fields.lineageCompletedAt ?? null);
}

/**
 * True when the persisted values were derived from the row's current inputs under the current rule: never for a row
 * stored under another `STEP_RULE_VERSION` (or none), so such a row is never served as stored.
 */
export function isLineageFresh(doc) {
  return typeof doc.lineageStatusBasis === 'number' && doc.lineageStatusBasis === (doc.lineageBasis ?? 0)
    && doc.stepRuleVersion === STEP_RULE_VERSION;
}

/**
 * The status word a row reports on the wire, from its step's state (LIN-4620; it replaces `wireStatusOf`). The word
 * agents filter on (`?status=`) keeps every value it had, and is now decided by the step-state rule:
 *
 *   step state   status word
 *   queued       queued (a row still in the queue)
 *   working      taken
 *   parked       taken    (a `[pending]` park has always read taken on the wire)
 *   waiting      blocked
 *   done         done, or skipped when the step's own word is skipped (an abort row whose cancel was refused)
 *   failed       failed
 *   stopped      aborted or closed (the step's own word), or the stored cancelled / expired of a row that never ran
 *
 * `stepState` here is the STORED state (filterable), never the run-adjusted one `runStatesOf` shows: a quiet worker
 * under an ended run is shown stopped but keeps its stored word. A row with no derived state yet (a just-archived
 * row before its recompute) reads its stored status, as before.
 *
 * @param {{status?: string, stepState?: string|null, lineageStatus?: string|null}} row
 * @returns {string|undefined}
 */
export function statusWordOf({ status, stepState, lineageStatus } = {}) {
  if (status === 'queued' || NEVER_RAN.has(status)) return status;
  switch (stepState) {
    case 'queued': return 'queued';
    case 'working':
    case 'parked': return 'taken';
    case 'waiting': return 'blocked';
    case 'done': return lineageStatus === 'skipped' ? 'skipped' : 'done';
    case 'failed': return 'failed';
    case 'stopped': return lineageStatus === 'closed' ? 'closed' : 'aborted';
    default: return lineageStatus || status;
  }
}

/** The step state a non-member row's own word stands for (the inverse of `statusWordOf` for those words). */
const STATE_OF_WORD = Object.freeze({
  taken: 'working', blocked: 'waiting', done: 'done', skipped: 'done', failed: 'failed', aborted: 'stopped', closed: 'stopped'
});

/**
 * The stored-field predicate that selects exactly the history rows whose status word is `word` (`?status=`), read off
 * the stored step state so the filter and the word agree. Null for `queued` (no history row is queued). Callers run
 * `ensureLineageStatus` first so rows derived under an older rule are re-derived before the filter reads them.
 * @param {string} word
 * @returns {Object|null}
 */
export function storedFilterForStatus(word) {
  switch (word) {
    case 'queued': return null;
    case 'cancelled':
    case 'expired': return { status: word }; // NEVER_RAN: a stored status, never derived
    case 'taken': return { status: 'taken', stepState: { $in: ['working', 'parked'] } };
    case 'blocked': return { status: 'taken', stepState: 'waiting' };
    case 'done':
    case 'skipped': return { status: 'taken', stepState: 'done', lineageStatus: word === 'skipped' ? 'skipped' : { $ne: 'skipped' } };
    case 'failed': return { status: 'taken', stepState: 'failed' };
    case 'aborted':
    case 'closed': return { status: 'taken', stepState: 'stopped', lineageStatus: word };
    default: return { status: 'taken', lineageStatus: word };
  }
}

/**
 * Read the steps of `rows`: every step's member rows, wakes not yet tagged included, and the abort entries harvested
 * for them. Rows are raw history docs of one workspace.
 * @returns {Promise<{stepOf: Map<string, string|null>, membersOf: Map<string, Object[]>, aborts: Map<string, Object>}>}
 */
async function readSteps(history, urlKey, rows) {
  const byId = new Map(rows.map(r => [r._id, r]));
  const lookup = (id) => byId.get(id);
  // An untagged wake's target may be outside the rows: fetch targets until every wake resolves (wakes address a
  // supervisor's root, so this is one round in practice; bounded anyway).
  for (let round = 0; round < 3; round++) {
    const missing = [...byId.values()]
      .filter(r => r.kind === 'wake' && r.followUpTo && !byId.has(r.followUpTo))
      .map(r => r.followUpTo);
    if (missing.length === 0) break;
    for (const t of await history.find({ urlKey, _id: { $in: [...new Set(missing)] } }, { projection: LINEAGE_ROW_PROJECTION }).toArray()) byId.set(t._id, t);
    if (missing.every(id => !byId.has(id))) break;
  }

  const stepOf = new Map();
  for (const row of rows) stepOf.set(row._id, isMember(row) ? membership(row, lookup) : null);
  const stepIds = [...new Set([...stepOf.values()].filter(Boolean))];
  const membersOf = new Map(stepIds.map(id => [id, []]));
  if (stepIds.length) {
    // The indexed member read, the step's own root (a legacy root has no stored step id), and wakes addressed to the
    // step that no tagged post has reconciled yet (their stored step id is still their own id).
    const reads = await Promise.all([
      history.find({ urlKey, rootItemId: { $in: stepIds } }, { projection: LINEAGE_ROW_PROJECTION }).toArray(),
      history.find({ urlKey, _id: { $in: stepIds } }, { projection: LINEAGE_ROW_PROJECTION }).toArray(),
      history.find({ urlKey, kind: 'wake', followUpTo: { $in: stepIds } }, { projection: LINEAGE_ROW_PROJECTION }).toArray()
    ]);
    for (const r of reads.flat()) if (!byId.has(r._id)) byId.set(r._id, r);
    const seen = new Set();
    for (const r of reads.flat()) {
      if (seen.has(r._id) || !isMember(r)) continue;
      seen.add(r._id);
      const step = membership(r, lookup);
      if (membersOf.has(step)) membersOf.get(step).push(r);
    }
    for (const row of rows) {
      const step = stepOf.get(row._id);
      if (step && !seen.has(row._id)) { membersOf.get(step).push(row); seen.add(row._id); }
    }
  }

  // Same order the list read its rows in (resolvedAt desc, last abort row for a target wins).
  const targets = [...new Set([...rows.map(r => r._id), ...[...membersOf.values()].flat().map(r => r._id)])];
  const abortRows = await history
    .find({ urlKey, abort: true, abortTo: { $in: targets } }, { projection: LINEAGE_ROW_PROJECTION })
    .sort({ resolvedAt: -1 })
    .toArray();
  return { stepOf, membersOf, aborts: harvestAbortedTargets(abortRows) };
}

/** The stored values for each of `rows`, from the steps `readSteps` returned. */
function deriveRows(rows, { stepOf, membersOf, aborts }) {
  const byStep = new Map();
  const out = new Map();
  for (const row of rows) {
    const step = stepOf.get(row._id);
    if (!step) {
      out.set(row._id, ownFields(row, aborts.get(row._id)));
      continue;
    }
    const members = membersOf.get(step) || [row];
    if (!byStep.has(step)) {
      const abortEntries = members.map(m => aborts.get(m._id)).filter(Boolean);
      byStep.set(step, deriveStepState(members, { stepId: step, abortEntries }));
    }
    out.set(row._id, storedFields(byStep.get(step), row, members, step));
  }
  return out;
}

/**
 * The stored step values of rows read together, by the rule, with no read of their own (LIN-4623): the rows are
 * grouped into steps in memory (`membership` over the rows given; abort entries harvested from the abort rows among
 * them) and derived exactly as `recomputeLineageRows` derives them (`deriveRows`). For a reader that already holds every
 * row of the steps it asks about: a replay at a past instant (the liveness detectors), and the test fixtures that stand
 * in for the store's stored values. Pure; raw docs (`_id`) and formatted rows (`id`) alike.
 *
 * @param {Array<Object>} rows
 * @returns {Map<string, {lineageStatus: *, lineageCompletedAt: *, lineageFeedbackCount: number, stepState: string, stepLastActivityAt: ?Date, stepRuleVersion: number}>}
 *   keyed by the row's id
 */
export function stepValuesOf(rows) {
  const docs = (Array.isArray(rows) ? rows : []).filter(Boolean).map(r => ({ ...r, _id: rowKey(r) }));
  const byId = new Map(docs.map(r => [r._id, r]));
  const lookup = (id) => byId.get(id);
  const stepOf = new Map();
  const membersOf = new Map();
  for (const row of docs) {
    const step = isMember(row) ? membership(row, lookup) : null;
    stepOf.set(row._id, step);
    if (!step) continue;
    if (!membersOf.has(step)) membersOf.set(step, []);
    membersOf.get(step).push(row);
  }
  return deriveRows(docs, { stepOf, membersOf, aborts: harvestAbortedTargets(docs.filter(r => r.abort === true)) });
}

/**
 * Re-derive and persist the step values of `ids` (history rows of one workspace). One batched read of the rows, one
 * of their steps' members, one of the abort rows targeting them; then a per-row write that is a compare-and-set on the
 * row's own `lineageBasis` AND `feedbackVersion`, so any input write that landed after the read makes it lose and
 * retry (up to LINEAGE_RECOMPUTE_ATTEMPTS, then it logs and leaves the previous values: the row stays stale and the
 * read-time self-heal retries).
 *
 * Values are written ABSOLUTELY, so a recompute also corrects any count drift. Two kinds of row are never marked fresh
 * (`lineageStatusBasis: null`), because later siblings' fan-out cannot reach them by the indexed `{urlKey, rootItemId}`
 * query, so they are re-derived on every read instead of trusted: a row whose step came from an entry-level tag only
 * (a pre-LIN-1468 row), and a wake whose stored step id is not yet its step's (stored before `_deliverWake` stamped
 * wakes, LIN-4620, and not yet reached by `backfillWakeStepIds`).
 *
 * `wholeStep`: also re-derive every other taken member of the rows' steps. A write that changes the step (a status
 * event, a delivery taken into it, a closer's stamp) changes every row of it, since every row reports the step.
 *
 * @param {Object} history  the history collection
 * @param {string} urlKey
 * @param {string[]} ids
 * @param {{attempts?: number, wholeStep?: boolean}} [opts]
 * @returns {Promise<Map<string, {lineageStatus: *, lineageCompletedAt: *, lineageFeedbackCount: number, stepState: string, stepLastActivityAt: ?Date, stepRuleVersion: number}>>}
 *   the derived values per row found (also for a row whose write lost every CAS attempt)
 */
export async function recomputeLineageRows(history, urlKey, ids, { attempts = LINEAGE_RECOMPUTE_ATTEMPTS, wholeStep = false } = {}) {
  const derived = new Map();
  let pending = [...new Set(ids)];
  let expanded = !wholeStep;
  const requested = new Set(ids);
  for (let attempt = 1; pending.length > 0 && attempt <= attempts; attempt++) {
    let rows = await history.find({ urlKey, _id: { $in: pending } }, { projection: LINEAGE_ROW_PROJECTION }).toArray();
    if (rows.length === 0) break;
    let steps = await readSteps(history, urlKey, rows);
    if (!expanded) {
      // First pass of a whole-step write: add every other taken member of the rows' steps.
      expanded = true;
      const have = new Set(rows.map(r => r._id));
      const extra = [...steps.membersOf.values()].flat().filter(m => !have.has(m._id));
      if (extra.length) {
        rows = [...rows, ...extra];
        steps = await readSteps(history, urlKey, rows);
      }
    }
    const values = deriveRows(rows, steps);
    const unreachable = (row) => anchorFromEntryOnly(row) || (row.kind === 'wake' && !!steps.stepOf.get(row._id) && stepIdOf(row) !== steps.stepOf.get(row._id));

    const lost = [];
    for (const row of rows) {
      const fields = values.get(row._id);
      derived.set(row._id, fields);
      // A row the whole-step expansion added, already fresh and holding exactly these values, needs no write (a take
      // or a stamp often leaves most of the step unchanged). A fan-out landing after the read bumps its basis, so it
      // reads stale and is re-derived; skipping loses nothing a write would have caught. A requested row is always
      // written, as before.
      if (!requested.has(row._id) && isLineageFresh(row) && !unreachable(row) && sameStored(row, fields)) continue;
      const cas = { _id: row._id, urlKey };
      if (row.lineageBasis !== undefined) cas.lineageBasis = row.lineageBasis;
      if (row.feedbackVersion !== undefined) cas.feedbackVersion = row.feedbackVersion;
      const res = await history.updateOne(cas, {
        $set: { ...fields, lineageStatusBasis: unreachable(row) ? null : (row.lineageBasis ?? 0) }
      });
      if (!res || res.matchedCount === 0) lost.push(row._id);
    }
    pending = lost;
  }
  if (pending.length > 0) {
    console.error(`Lineage recompute lost its compare-and-set ${attempts}x for ${pending.length} row(s) (e.g. ${pending[0]}); leaving them stale for the read-time self-heal.`);
  }
  return derived;
}

/**
 * The stored values of `docs` for a caller that only reads (the duplicate guard): the same derivation as
 * `recomputeLineageRows`, written nowhere. `collections` are read as one (queue and history).
 * @returns {Promise<Map<string, {lineageStatus: *, lineageCompletedAt: *, lineageFeedbackCount: number, stepState: string, stepLastActivityAt: ?Date, stepRuleVersion: number}>>}
 */
export async function deriveLineageOf(collections, urlKey, docs) {
  const union = {
    find(query, opts) {
      return {
        sort() { return this; },
        async toArray() {
          const byId = new Map();
          for (const rows of await Promise.all(collections.map(c => c.find(query, opts).toArray()))) for (const r of rows) byId.set(r._id, r);
          return [...byId.values()];
        }
      };
    }
  };
  return deriveRows(docs, await readSteps(union, urlKey, docs));
}

/**
 * After a feedback entry has been pushed onto `doc` (the post-write document): keep the persisted values of every row
 * the entry touches current.
 *
 * Own row: the `$inc lineageFeedbackCount` rides the SAME atomic update as the `$push` (the store does it), so an entry
 * and its count can never be seen apart.
 *
 * A TAGGED entry (`rootItemId = A`) also counts for the OTHER `taken` rows of step A that were dispatched at or before
 * it (the per-row count, LIN-1470): a count `$inc` plus a `lineageBasis` bump, in two statements. The second exists only
 * for a legacy root row whose step falls back to its own id (no stored step id): a modern root has `rootItemId === _id`,
 * already matches the first statement, and must not be counted twice, hence `rootItemId: null`. Wakes are stamped with
 * their step id at creation (`_deliverWake`, LIN-4620), so the first statement reaches them; a wake stored before that
 * and not yet backfilled is never marked fresh (`recomputeLineageRows`) and is re-derived on read instead. The own
 * `$push` has already landed when these run: in the reverse order a recompute could read the bumped basis without the
 * entry and leave an undercount with equal bases that nothing heals.
 *
 * A STATUS-BEARING entry (`isStatusBearingEntry`) can change the step's state, so every taken row of the step is
 * re-derived (`wholeStep`), and, for an `[aborted]` posted by an abort row, every row of the step it targets
 * (LIN-1261 F2).
 */
/**
 * The steps a feedback entry just posted on `doc` may have changed, by the rule, for a reader that acts on a step's end
 * (the pass records, lib/run-records.js, LIN-4623): null for an entry that states no status (a heartbeat, a child
 * agent's words: they never move a step), else the derived values of `doc` and, for an abort row's `[aborted]`, of the
 * delivery it targets, keyed by row id (`deriveLineageOf` over the queue and history collections, after the write).
 * Read only on a status-bearing post, so a heartbeat costs nothing.
 * @param {Array<Object>} collections  the collections to read the steps from (queue and history)
 * @param {Object} doc  the row as written (with the entry)
 * @param {Object} entry  the entry just posted
 * @returns {Promise<Map<string, Object>|null>}
 */
export async function stepsAfterEntry(collections, doc, entry) {
  if (!isStatusBearingEntry(entry)) return null;
  const docs = [doc];
  if (doc.abort === true && doc.abortTo) {
    for (const c of collections) {
      const target = await c.findOne({ _id: doc.abortTo, urlKey: doc.urlKey }, { projection: LINEAGE_ROW_PROJECTION });
      if (target) { docs.push(target); break; }
    }
  }
  return deriveLineageOf(collections, doc.urlKey, docs);
}

export async function persistLineageForEntry(history, doc, entry) {
  const urlKey = doc.urlKey;
  const anchor = entry.rootItemId || null;
  if (anchor) {
    // `$max` carries the entry's time to every row it counts for (the run rule's clock), in the same statement. Only
    // an entry that is the session's activity moves the clock (`isActivityEntry`, LIN-4621).
    const bump = { $inc: { lineageFeedbackCount: 1, lineageBasis: 1 }, ...(entry.timestamp && isActivityEntry(entry) ? { $max: { stepLastActivityAt: entry.timestamp } } : {}) };
    const since = { $lte: entry.timestamp };
    await history.updateMany(
      { urlKey, status: 'taken', rootItemId: anchor, _id: { $ne: doc._id }, dispatchedAt: since },
      bump
    );
    if (doc._id !== anchor) {
      await history.updateMany({ urlKey, status: 'taken', _id: anchor, rootItemId: null, dispatchedAt: since }, bump);
    }
  }
  // LIN-4559: a child agent's words never move the step's state, whatever marker they start with.
  if (!isStatusBearingEntry(entry)) return;

  const affected = [doc._id];
  if (doc.abort === true && doc.abortTo && /^\s*\[aborted\]/i.test(entry.message || '')) affected.push(doc.abortTo);
  await recomputeLineageRows(history, urlKey, affected, { wholeStep: true });
}

/**
 * A closer stamped `bookkeeping` on `ids` without a feedback write. The stamp is an input change (`lineageBasis` is
 * bumped), and every row of the stamped rows' steps is re-derived through the rule: whether a stamp closes a step
 * depends on whether it is on the step's newest delivery and on its reason (`handed-on` is not an end), which the
 * stamp alone does not say.
 */
export async function persistClosedLineage(history, urlKey, ids) {
  if (!ids || ids.length === 0) return;
  await history.updateMany({ urlKey, _id: { $in: ids } }, { $inc: { lineageBasis: 1 } });
  await recomputeLineageRows(history, urlKey, ids, { wholeStep: true });
}

// ─── Wakes carry their step id ────────────────────────────────────────────────────────────────────────────────

/**
 * The step id a wake addressed to `followUpTo` is stamped with at creation (`_deliverWake`, LIN-4620): the step its
 * target belongs to (`membership`, recursively through `lookup`), else `followUpTo` itself when the target is not
 * found. Stored as the wake's `rootItemId`, so the indexed `{urlKey, rootItemId}` member read finds it. Pure.
 * @param {string|null|undefined} followUpTo
 * @param {(id: string) => Object|undefined} [lookup]
 * @returns {string|null}
 */
export function wakeStepIdOf(followUpTo, lookup = () => undefined) {
  if (!followUpTo) return null;
  const target = lookup(followUpTo);
  return (target && membership(target, lookup)) || followUpTo;
}

/** Wakes per batch in `backfillWakeStepIds`. */
export const WAKE_STEP_BACKFILL_BATCH = 200;
/** Exclusion form (the only projection the mock and MangoDB are known to share): a wake scan needs no bodies. */
const WAKE_PROJECTION = Object.freeze({ prompt: 0, feedback: 0, feedbackDigest: 0 });

/** A stored wake whose step id is still its own (or missing): stored before `_deliverWake` stamped wakes. */
const isUnstampedWake = (row) => row.kind === 'wake' && !!row.followUpTo && (!row.rootItemId || row.rootItemId === row._id);

/**
 * Backfill the step id on stored wakes (LIN-4620): every wake whose stored step id is still its own gets the step its
 * `followUpTo` target belongs to, by the same rule as `membership` (the target resolved recursively, through both
 * collections; a target that is gone gives `followUpTo`). A non-fatal boot step, run by `scheduleStepBackfills` from
 * server.js after the server is listening: idempotent (a stamped wake no longer qualifies), resumable (each wake is its
 * own guarded write, so a run that stops part way is finished by the next), never throws. Each write is a compare-and-set on the wake's old step
 * id, so a tagged feedback write that reconciled it first (`addFeedback`) wins; a history wake's `lineageBasis` is
 * bumped so its stored values are re-derived on the next read.
 *
 * @param {{queue?: Object, history: Object, write?: boolean, batch?: number, log?: Function}} opts
 *   `write: false` is a dry run: the same plan, no writes
 * @returns {Promise<{scanned: number, unstamped: number, stamped: number, raced: number, failed: number}>}
 */
export async function backfillWakeStepIds({ queue = null, history, write = true, batch = WAKE_STEP_BACKFILL_BATCH, log = console.log } = {}) {
  const summary = { scanned: 0, unstamped: 0, stamped: 0, raced: 0, failed: 0 };
  const collections = [history, queue].filter(Boolean);
  const targets = new Map();
  const readTargets = async (ids) => {
    const missing = [...new Set(ids)].filter(id => id && !targets.has(id));
    if (!missing.length) return;
    for (const c of collections) {
      for (const t of await c.find({ _id: { $in: missing } }, { projection: LINEAGE_ROW_PROJECTION }).toArray()) targets.set(t._id, t);
    }
    for (const id of missing) if (!targets.has(id)) targets.set(id, null);
  };
  try {
    for (const collection of collections) {
      let after = null;
      for (;;) {
        const query = { kind: 'wake' };
        if (after !== null) query._id = { $gt: after };
        const rows = await collection.find(query, { projection: WAKE_PROJECTION }).sort({ _id: 1 }).limit(batch).toArray();
        if (rows.length === 0) break;
        after = rows[rows.length - 1]._id;
        summary.scanned += rows.length;
        const todo = rows.filter(isUnstampedWake);
        summary.unstamped += todo.length;
        // Resolve chains: a target that is itself a wake points further up (bounded).
        let frontier = todo.map(r => r.followUpTo);
        for (let depth = 0; depth < 5 && frontier.length; depth++) {
          await readTargets(frontier);
          frontier = frontier.map(id => targets.get(id)).filter(t => t && t.kind === 'wake' && t.followUpTo && !targets.has(t.followUpTo)).map(t => t.followUpTo);
        }
        for (const row of todo) {
          const lookup = (id) => {
            const t = targets.get(id);
            return t && t.urlKey === row.urlKey ? t : undefined;
          };
          const step = membership(row, lookup);
          if (!step || step === row.rootItemId) continue;
          if (!write) { summary.stamped++; continue; }
          try {
            const filter = { _id: row._id, urlKey: row.urlKey, kind: 'wake', rootItemId: row.rootItemId ?? null };
            const update = { $set: { rootItemId: step }, ...(collection === history ? { $inc: { lineageBasis: 1 } } : {}) };
            const res = await collection.updateOne(filter, update);
            if (res?.matchedCount === 1) summary.stamped++;
            else summary.raced++;
          } catch {
            summary.failed++;
          }
        }
        if (rows.length < batch) break;
      }
    }
  } catch (err) {
    summary.failed++;
    log(`[wake-step-backfill] stopped early (${err?.code || err?.name || 'error'}); the next boot resumes`);
  }
  log(`[wake-step-backfill] mode=${write ? 'write' : 'dry-run'} scanned=${summary.scanned} unstamped=${summary.unstamped} stamped=${summary.stamped} raced=${summary.raced} failed=${summary.failed}`);
  return summary;
}

// ─── A run's state from stored rows ───────────────────────────────────────────────────────────────────────────

/**
 * The run id stored on a row: `sessionGroupId` until R3 renames it to `runId` (an autopilot's workers and wakes carry
 * the autopilot's id; a fresh root carries its own). The one accessor readers of the stored field go through.
 * @param {{sessionGroupId?: string|null}} row
 * @returns {string|null}
 */
export function runIdOf(row) {
  return row?.sessionGroupId || null;
}

/**
 * The state of every run the given rows belong to, from the step values stored on them (`stepState`,
 * `stepLastActivityAt`): no feedback and no extra read. Rows are grouped by run (`runIdOf`), then by step
 * (`membership`, over the rows given); a step's state is any of its rows' (they all store the same), and its last
 * activity is the latest any of its rows stores. The supervisor step is the step of the run's root row (the row whose
 * id is the run id). A run whose root row is not among the rows is left out: the caller reads that row (one batched
 * read by id) and calls again, rather than guessing the run from its workers.
 *
 * @param {Array<Object>} rows  history rows (raw or formatted) carrying the stored step values
 * @param {{now?: number}} [opts]
 * @returns {Map<string, {state: string, stepStates: Map<string, string>}>}  per run id: the run's state, and each of
 *   its steps' state as shown under the run (a quiet unfinished worker under an ended supervisor reads stopped)
 */
export function runStatesOf(rows, { now = Date.now() } = {}) {
  const byId = new Map(rows.map(r => [rowKey(r), r]));
  const lookup = (id) => byId.get(id);
  const runs = new Map();
  for (const row of rows) {
    const runId = runIdOf(row);
    const step = row.abort === true ? null : membership(row, lookup);
    if (!runId || !step || row.stepState == null) continue;
    if (!runs.has(runId)) runs.set(runId, new Map());
    const steps = runs.get(runId);
    const ms = toEpochMs(row.stepLastActivityAt);
    const prev = steps.get(step);
    if (!prev) steps.set(step, { state: row.stepState, lastActivityAt: ms });
    else if (ms != null && (prev.lastActivityAt == null || ms > prev.lastActivityAt)) prev.lastActivityAt = ms;
  }
  const out = new Map();
  for (const [runId, steps] of runs) {
    const root = byId.get(runId);
    const supStep = root ? membership(root, lookup) : null;
    if (!supStep || !steps.has(supStep)) continue;
    const workers = [...steps].filter(([id]) => id !== supStep).map(([id, s]) => ({ id, ...s }));
    const run = deriveRunState({ supervisor: steps.get(supStep), workers, now });
    const stepStates = new Map([[supStep, steps.get(supStep).state], ...run.workers.map(w => [w.id, w.state])]);
    out.set(runId, { state: run.state, stepStates });
  }
  return out;
}

// ─── Re-deriving rows stored under an older rule ──────────────────────────────────────────────────────────────

/** Rows per batch in `backfillStepRuleVersion`. */
export const STEP_RULE_BACKFILL_BATCH = 100;

/**
 * Re-derive every history row stored under another `STEP_RULE_VERSION` (or none), through `recomputeLineageRows`, so
 * the database-side `?status=` filter reads values derived under the current rule. Idempotent (a re-derived row
 * carries the current version and no longer qualifies), resumable (rows go in `_id` batches, each written by the
 * recompute's compare-and-set; a run that stops part way is finished by the next), never throws, one summary line.
 * A row whose compare-and-set lost every attempt stays old-version and is re-derived on read and by the next run.
 *
 * @param {{history: Object, write?: boolean, batch?: number, log?: Function, isCancelled?: () => boolean}} opts
 * @returns {Promise<{scanned: number, rederived: number, failed: number, cancelled: boolean}>}
 */
export async function backfillStepRuleVersion({ history, write = true, batch = STEP_RULE_BACKFILL_BATCH, log = console.log, isCancelled = () => false } = {}) {
  const summary = { scanned: 0, rederived: 0, failed: 0, cancelled: false };
  let after = null;
  try {
    for (;;) {
      if (isCancelled()) { summary.cancelled = true; break; }
      const query = { stepRuleVersion: { $ne: STEP_RULE_VERSION } };
      if (after !== null) query._id = { $gt: after };
      const rows = await history.find(query, { projection: { prompt: 0, feedback: 0, feedbackDigest: 0 } }).sort({ _id: 1 }).limit(batch).toArray();
      if (rows.length === 0) break;
      after = rows[rows.length - 1]._id;
      summary.scanned += rows.length;
      if (write) {
        const byWorkspace = new Map();
        for (const r of rows) if (r.urlKey) byWorkspace.set(r.urlKey, [...(byWorkspace.get(r.urlKey) || []), r._id]);
        for (const [urlKey, ids] of byWorkspace) {
          try {
            const derived = await recomputeLineageRows(history, urlKey, ids);
            summary.rederived += derived.size;
          } catch {
            summary.failed += ids.length;
          }
        }
      }
      if (rows.length < batch) break;
    }
  } catch (err) {
    summary.failed++;
    log(`[step-rule-backfill] stopped early (${err?.code || err?.name || 'error'}); the next boot resumes`);
  }
  log(`[step-rule-backfill] version=${STEP_RULE_VERSION} mode=${write ? 'write' : 'dry-run'} scanned=${summary.scanned} rederived=${summary.rederived} failed=${summary.failed}${summary.cancelled ? ' cancelled=true' : ''}`);
  return summary;
}

/** Delay before the deferred step backfills start, clear of a deploy handover (as the deferred index build, LIN-3865). */
export const STEP_BACKFILL_DELAY_MS = 30 * 1000;

/**
 * The deploy-time step backfills, once per boot, after listen (LIN-4620): first the wake step ids
 * (`backfillWakeStepIds`), then every row stored under an older rule (`backfillStepRuleVersion`). Deferred the way the
 * deferred index build is (`scheduleDeferredIndexBuild`, lib/db-indexes.js): a full re-derivation of history must never
 * delay the listen a deploy's health check waits on. Not awaited by the caller, never throws, cancellable between
 * batches (gracefulShutdown). Until it has run, an unstamped wake or an old-version row is never trusted fresh, so
 * the read-time self-heal re-derives it.
 *
 * @param {{queue?: Object, history: Object, delayMs?: number, log?: Function}} opts
 * @returns {{cancel: () => void, done: Promise<Object|null>}}
 */
export function scheduleStepBackfills({ queue = null, history, delayMs = STEP_BACKFILL_DELAY_MS, log = console.log } = {}) {
  let cancelled = false;
  let started = false;
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const timer = setTimeout(() => {
    started = true;
    (async () => {
      const wakes = await backfillWakeStepIds({ queue, history, log });
      if (cancelled) return { wakes, rule: null };
      const rule = await backfillStepRuleVersion({ history, log, isCancelled: () => cancelled });
      return { wakes, rule };
    })().catch((err) => {
      log(`[step-backfill] failed (${err?.code || err?.name || 'error'}); the next boot retries`);
      return null;
    }).then(settle);
  }, delayMs);
  timer.unref?.();
  return {
    cancel: () => {
      cancelled = true;
      clearTimeout(timer);
      if (!started) settle(null);
    },
    done
  };
}
