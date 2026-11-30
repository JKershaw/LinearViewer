/**
 * lib/dispatch-terminal.js
 *
 * Terminal-marker detection for dispatch runs (shared seam).
 *
 * The dispatch runner posts completion as a free-form feedback entry prefixed
 * with a marker — e.g. "[done] Task completed in 45s" / "[failed] remote-control
 * never connected" — while the queue's lifecycle status stays 'taken'. Reading
 * that marker is the ONLY reliable signal that a taken dispatch actually
 * finished (a still-running worker and a finished-but-not-agent-reported
 * worker both look like 'taken' otherwise). See LIN-400.
 *
 * This was first solved inside the proxy watch/list endpoints (routes/proxy.js);
 * it now lives here so the dashboard's Loop feed (LIN-509) derives the same
 * terminal truth from the same regex instead of growing a divergent copy.
 * Derivation is read-only — the stored lifecycle status is never mutated.
 *
 * Closed-row seam (LIN-3364): a row stamped with `bookkeeping` is closed — no
 * terminal marker, but no longer live. `isRowClosed` is the one predicate every
 * reader of "is this row live?" calls; `deriveWireStatus` / `deriveWireTerminal`
 * are the wire-side derivations (closed ends a watcher's poll, blocked still
 * holds it) and leave `deriveLifecycleStatus` unchanged; `closedProjection`
 * carries `closedAt` / `closedReason` onto the wire; `noOwnTerminalMarkerFilter`
 * is the store-side filter the bulk closers use to skip rows with their own marker.
 */

import { toEpochMs } from './utils/time.js';
import { feedbackKindMayCarryWake, entrySpeaksForRun, RUN_SILENT_KINDS } from './dispatch-feedback-kinds.js';

// `[skipped]` (LIN-946/LIN-951) is a terminal-BENIGN outcome: when a cascade
// abort hits a human-continued session the runner refuses the cancel and posts
// "[skipped] human-continued session <id> (<phase>)." instead of "[aborted]". It
// is terminal (the abort item is resolved — never retry it) but benign and its
// own distinct status: NOT 'aborted' (the session wasn't closed — a human is in
// it) and NOT 'failed'. It is deliberately absent from WAKE_FEEDBACK_REGEX below
// (a skip means nothing ended up-chain, so it must not wake a parent).
const TERMINAL_FEEDBACK_REGEX = /^\s*\[(done|complete|failed|aborted|skipped)\]/i;
const TERMINAL_MARKER_TO_STATUS = { done: 'done', complete: 'done', failed: 'failed', aborted: 'aborted', skipped: 'skipped' };

/**
 * Wake events (LIN-826/LIN-843) — the markers that, when a *subscribed* child
 * reaches them, wake its parent with a follow-up. This is a deliberate SUPERSET
 * of the terminal markers: it additionally counts `[blocked]` (a blocked child
 * must wake its parent so it can react — not only a clean done) and `[pending]`
 * (LIN-843: a child that has *paused* at a holdable boundary — e.g. a stepper
 * beat reporting "my part's done, the task isn't" — must wake its parent so the
 * orchestrator can advance the next beat rather than long-poll for the boundary).
 *
 * It is kept SEPARATE from TERMINAL_FEEDBACK_REGEX on purpose. The terminal
 * regex feeds completion-time, session-telemetry, KPI accounting, and the
 * dashboard Loop feed, where counting `[blocked]`/`[pending]` as a *completion*
 * would corrupt those semantics — `[pending]` in particular is explicitly a
 * pause, NOT a finish (LIN-843). The split keeps `[blocked]`/`[pending]` out of
 * every completion count. This regex's readers want the superset because each
 * asks where a run stands, not whether it finished: the up-chain wake
 * auto-enqueue (`findWakeEvent`, `isWakeEvent`); lib/run-view.js and
 * lib/task-page-loader.js, which show a blocked or parked step and strip the
 * marker from its message; lib/liveness-detectors.js, which reads a run's last
 * marker; lib/pipeline-churn.js and lib/observer-efficacy-signal.js, which
 * segment a row by its markers; and scripts/stability-measures-seat.mjs, which
 * counts `[blocked]` (LIN-4422). A new reader that wants finishes only reads
 * TERMINAL_FEEDBACK_REGEX instead.
 *
 * The two sets are NO LONGER a strict superset: `[skipped]` (LIN-946/LIN-951) is
 * terminal but deliberately NOT a wake event. A `[skipped]` means the runner
 * refused a cascade abort because a human is still in that session — nothing
 * ended, so waking the parent would be wrong. Do NOT add `skipped` here.
 */
export const WAKE_FEEDBACK_REGEX = /^\s*\[(done|complete|failed|aborted|blocked|pending)\]/i;

/**
 * The wake markers that mean a run is *paused waiting on a human*, as opposed
 * to the terminal wake markers (done/complete/failed/aborted). The ONE
 * definition (LIN-3602): it started in `lib/pipeline-loops.js` (LIN-1005),
 * moved to `lib/digest-feedback.js` (LIN-3008), and lives here with the rest
 * of the wake-marker vocabulary so every reader — the per-run flag, the
 * session banner, the waiting clock, the disposition, the census lane, the
 * wire status — asks the same predicate instead of mirroring a copy.
 *
 * ONLY `[blocked]` qualifies (LIN-1025): `[pending]` is an agent-to-agent
 * orchestrator handoff (LIN-843), not a request for user input. The LIN-3258
 * pin (tests/unit/liveness-contract-and-capability.test.js) holds this at
 * `['blocked']`.
 *
 * This is the marker set only. Which CHANNEL starts or ends a wait (agent
 * status, history status, closed-row stamp) is a separate, still-open
 * question tracked by LIN-3339 and is deliberately not decided here.
 */
export const WAITING_WAKE_MARKERS = new Set(['blocked']);

/**
 * Is this wake marker one that means "waiting on a person"? Exact and
 * null-safe: callers pass the marker as `findWakeEvent`/`loop.wakeMarker`
 * produce it (already lower-cased); a message-derived capture is lower-cased
 * at the call site (`match[1].toLowerCase()`), never in here.
 *
 * @param {string|null|undefined} marker
 * @returns {boolean}
 */
export function isWaitingWakeMarker(marker) {
  return marker != null && WAITING_WAKE_MARKERS.has(marker);
}

/**
 * LIN-2123 / LIN-2268: the marker a resumed session's feedback actually
 * carries back to the ORIGINAL (anchor) row in production.
 *
 * LIN-2123's fix keyed on `dispatcher.js`'s OWN router-level post —
 * `[working] Resumed session <id> (window: ...)`, posted immediately after a
 * successful relaunch (`dispatcher.js:~821`). LIN-2268 found that post is a
 * production no-op for THIS purpose: it is posted with `feedback(item.id, ...)`
 * and no `rootItemId`, so `mergeLineageFeedback`'s
 * `entry.rootItemId === anchor` filter drops it — it never joins the
 * anchor row's merged feedback and `deriveLifecycleStatus` below never sees it.
 *
 * The marker that DOES reach the anchor row is `hook.js`'s own Stop-hook
 * status, posted once the resumed session's bootstrap turn ends and the
 * RESUMING phase's `block` action fires (`hook.js:~826` / `hook.js:~837`,
 * both prefixed `[working] Session resumed.`). That post goes through
 * `hook.js`'s single feedback choke point (`feedback()`, `hook.js:~87`),
 * which unconditionally threads `rootItemId = session.rootItemId ||
 * session.itemMetadata?.itemId` — the SAME stable anchor every other
 * hook-originated post (terminal markers included) already relies on. So
 * this marker reaches the anchor row for free, with no Simple Dispatcher
 * change required.
 *
 * Matched on the shared `[working] Session resumed.` prefix rather than
 * pinning the full sentence: it's how BOTH `hook.js` cases word it (the
 * ordinary follow-up handshake, "...Executing follow-up...", and the
 * stall-failsafe refire's re-ask, "...Re-confirming completion state...").
 * The refire case only ever fires on a session that reached EXECUTING/
 * AWAITING_EXTERNAL — never BLOCKED (the stall failsafe deliberately
 * excludes it, see reapers.js) — so matching it here too is harmless: a
 * session that was never `blocked` has nothing for this marker to clear.
 *
 * Distinct from an ordinary `[working]` heartbeat, which carries no such
 * text and must NOT clear a derived `blocked` (the ticket's own pinned
 * case: `[blocked]` then plain `[working]` heartbeats stays `blocked`).
 *
 * Deliberately kept OUT of `WAKE_FEEDBACK_REGEX`: that regex also drives
 * `lib/dispatch-wake.js`'s up-chain auto-enqueue (a *subscribed* child
 * reaching a wake event dispatches a follow-up to its parent) — folding a
 * resume marker into it would auto-enqueue a follow-up on every in-place
 * resume, an unrelated and unwanted behavior change. This marker is consumed
 * ONLY by `deriveLifecycleStatus`, mirroring the file's existing
 * TERMINAL/WAKE split for the identical blast-radius reason (see that
 * regex's own docstring above).
 */
const RESUME_MARKER_REGEX = /^\s*\[working\]\s*Session resumed\./i;

// ─── One entry, read as the run's statement (LIN-4559) ───────────────────────
//
// Every marker reader below reads an entry through one of these three, never the regexes on a bare message. Each
// asks the kinds table first (`entrySpeaksForRun`, lib/dispatch-feedback-kinds.js): a child agent's words posted on
// the run's row (`agent-text`) can start `[done]` or `[blocked]`, and that is the child's report, not the run's. An
// entry of a kind that does not speak for the run carries no terminal, wake or resume marker.

/** A non-entry passed where an entry is read: a message string would silently skip the role check. */
function assertEntry(entry, fn) {
  if (typeof entry === 'string') throw new TypeError(`${fn} takes a feedback entry ({kind, message}), not a message string (LIN-4559)`);
}

/**
 * The terminal status this entry states for the run, or null: its leading marker, when its kind speaks for the run.
 *
 * @param {{kind?: string, message?: string}|null|undefined} entry
 * @returns {('done'|'failed'|'aborted'|'skipped')|null}
 */
export function terminalStatusOf(entry) {
  assertEntry(entry, 'terminalStatusOf');
  if (!entrySpeaksForRun(entry)) return null;
  const match = TERMINAL_FEEDBACK_REGEX.exec(entry?.message || '');
  return match ? TERMINAL_MARKER_TO_STATUS[match[1].toLowerCase()] : null;
}

/**
 * The wake marker this entry states for the run (lower-cased), or null: its leading wake marker, when its kind
 * speaks for the run and may carry a wake (the table's `speaksForRun` and `mayCarryWake` roles).
 *
 * @param {{kind?: string, message?: string}|null|undefined} entry
 * @returns {('done'|'complete'|'failed'|'aborted'|'blocked'|'pending')|null}
 */
export function wakeMarkerOf(entry) {
  assertEntry(entry, 'wakeMarkerOf');
  if (!entrySpeaksForRun(entry) || !feedbackKindMayCarryWake(entry?.kind)) return null;
  const match = WAKE_FEEDBACK_REGEX.exec(entry?.message || '');
  return match ? match[1].toLowerCase() : null;
}

/**
 * The entries of `feedback` that are the run's own statements, in order (LIN-4559): for a reader that reads a whole
 * array as the run's word (its reported PR, its telemetry), not one marker at a time. A non-array reads as empty.
 *
 * @param {Array<{kind?: string}>|null|undefined} feedback
 * @returns {Array<object>}
 */
export function runOwnFeedback(feedback) {
  return Array.isArray(feedback) ? feedback.filter(entrySpeaksForRun) : [];
}

/**
 * Is this entry the run's own `[working] Session resumed.` (see RESUME_MARKER_REGEX)? Exported for the step-state
 * rule (lib/step-state.js, LIN-4620), which reads a step's events one entry at a time.
 */
export function isResumeEntry(entry) {
  return entrySpeaksForRun(entry) && RESUME_MARKER_REGEX.test(entry?.message || '');
}

/**
 * Scan feedback entries for a terminal marker and return the LAST one found
 * (the runner posts the terminal event last) as {entry, status}, or null.
 * Only the run's own entries count (`terminalStatusOf`, LIN-4559).
 *
 * @param {Array<{kind?: string, message?: string, timestamp?: string}>} feedback
 * @returns {{entry: object, status: ('done'|'failed'|'aborted'|'skipped')}|null}
 */
export function findTerminalFeedback(feedback) {
  if (!Array.isArray(feedback)) return null;
  for (let i = feedback.length - 1; i >= 0; i--) {
    const status = terminalStatusOf(feedback[i]);
    if (status) return { entry: feedback[i], status };
  }
  return null;
}

/**
 * Does this feedback entry END a runner-session lineage (LIN-3365)?
 * done | complete | failed | aborted only. Deliberately NOT `[skipped]` (see the
 * TERMINAL_FEEDBACK_REGEX comment above: a skip means the runner refused a
 * cascade abort because a human is still in the session — nothing ended), and
 * not `[blocked]` / `[pending]` (pauses, not endings).
 *
 * The ONE predicate the live closers (`addFeedback`), the backfill and the
 * `false-live-rows` instrument share, so the three cannot drift.
 *
 * LIN-4559: takes the ENTRY, not its message, so a child agent's `[done]`
 * (`agent-text`, a kind that does not speak for the run) closes nothing. A
 * message string is refused with a TypeError, never read as a kind-less entry.
 *
 * @param {{kind?: string, message?: string}} entry
 * @returns {boolean}
 */
export function isLineageClosingTerminal(entry) {
  assertEntry(entry, 'isLineageClosingTerminal');
  const status = terminalStatusOf(entry);
  return !!status && status !== 'skipped';
}

/**
 * Is this entry a terminal of the row's own, `[skipped]` included (the set
 * `noOwnTerminalMarkerFilter` reads in the store)? The backfill's "own terminal"
 * checks (lib/lineage-closure.js) read it, so they and the store filter agree.
 *
 * @param {{kind?: string, message?: string}} entry
 * @returns {boolean}
 */
export function isOwnTerminalEntry(entry) {
  assertEntry(entry, 'isOwnTerminalEntry');
  return terminalStatusOf(entry) !== null;
}

/**
 * The terminal status derived from the feedback markers, or null if none.
 *
 * @param {Array<{message?: string}>} feedback
 * @returns {('done'|'failed'|'aborted'|'skipped')|null}
 */
export function deriveTerminalStatus(feedback) {
  return findTerminalFeedback(feedback)?.status || null;
}

/**
 * Does ANY feedback entry carry this terminal status? Sticky, unlike the
 * last-wins `deriveTerminalStatus`: a later `[done]` does not erase an earlier
 * `[aborted]` (LIN-4080: a stopped run stays stopped). Pure.
 *
 * @param {Array<{message?: string}>} feedback
 * @param {('done'|'failed'|'aborted'|'skipped')} status
 * @returns {boolean}
 */
export function hasTerminalMarker(feedback, status) {
  if (!Array.isArray(feedback)) return false;
  return feedback.some(entry => terminalStatusOf(entry) === status);
}

/**
 * The row's read-time LIFECYCLE status: the terminal status when one exists,
 * else `'blocked'` when the last wake event is `[blocked]`, else null (LIN-2079).
 *
 * A `[blocked]` runner is ALIVE and parked on a human — it is neither a live
 * run nor a tombstone, but with no terminal marker it fell back to the stored
 * `taken` and was indistinguishable from both. Deriving it here (rather than
 * widening TERMINAL_FEEDBACK_REGEX, which would corrupt completion-time /
 * telemetry / KPI / Loop semantics — see the header comment above) keeps the
 * blast radius at the call sites that opt in.
 *
 * ORDERING IS LOAD-BEARING: the terminal check runs FIRST and short-circuits,
 * so a later genuine terminal always wins over an earlier `[blocked]` and
 * `completedAt` (derived separately, from the terminal scan) can never rewind.
 * Do NOT refactor this to consult the wake event first.
 *
 * `[pending]` deliberately falls through to null — it is a PAUSE, already
 * bounded by the consumer's own AWAITING_EXTERNAL -> FAILED failsafe, and
 * mapping it here would give a paused row a resting state it has not earned.
 *
 * NOT terminal: a row reporting `blocked` is still being worked (by a human),
 * so every terminal-gated caller — the watch endpoint's `alreadyTerminal`
 * short-circuit, its long-poll baseline and comparator — must keep calling
 * `deriveTerminalStatus` (or `deriveWireTerminal`, which adds the LIN-3364 closed
 * stamp), never this.
 *
 * LIN-2123: a session unblocked and resumed posts no wake event at all
 * (`[working]` heartbeats are not wake events — see WAKE_FEEDBACK_REGEX's
 * docstring), so the last wake event stays the earlier `[blocked]` forever
 * while the session runs. Fixed by scanning for BOTH the last wake event and
 * `RESUME_MARKER_REGEX` together, backward, in one pass: whichever occurs
 * LATER in the array wins (array position only — no timestamp comparison, no
 * "any later activity" heuristic; a plain `[working]` heartbeat still does
 * not count, exactly as the ticket requires). This keeps the derivation
 * marker-pure — it is a new, more specific marker recognized in a NEW place,
 * not a widening of what counts as "later activity".
 *
 * LIN-2268: LIN-2123's original `RESUME_MARKER_REGEX` matched a marker that
 * never actually reaches this function's input in production — see that
 * regex's own docstring above for the corrected story (the marker now
 * matched is `hook.js`'s, posted through its rootItemId-threading choke
 * point, not `dispatcher.js`'s own rootItemId-less direct post).
 *
 * @param {Array<{message?: string}>} feedback
 * @returns {('done'|'failed'|'aborted'|'skipped'|'blocked')|null}
 */
export function deriveLifecycleStatus(feedback) {
  const terminal = deriveTerminalStatus(feedback);
  if (terminal) return terminal;
  return deriveBlockedStatus(feedback);
}

/**
 * The blocked half of `deriveLifecycleStatus`: `'blocked'` when the last wake
 * event is `[blocked]` (and no `[working] Session resumed.` came after it),
 * else null. Does NOT consult the terminal markers — callers own that
 * ordering (`deriveLifecycleStatus`, `deriveWireStatus`). LIN-3364.
 *
 * @param {Array<{message?: string}>} feedback
 * @returns {'blocked'|null}
 */
export function deriveBlockedStatus(feedback) {
  if (!Array.isArray(feedback)) return null;
  for (let i = feedback.length - 1; i >= 0; i--) {
    if (isResumeEntry(feedback[i])) return null;
    const marker = wakeMarkerOf(feedback[i]);
    if (marker) return isWaitingWakeMarker(marker) ? 'blocked' : null;
  }
  return null;
}

/**
 * LIN-3364: whether a (history or lean-loop) row carries the `bookkeeping`
 * stamp — the ONE stored closed-row fact (`DispatchQueueStore.stampBookkeeping`
 * / `closeLineageRows` / `closeIssueRows`). Every reader that asks "is this row
 * live?" calls this rather than re-reading `.bookkeeping`.
 *
 * @param {{bookkeeping?: object|null}|null|undefined} loop
 * @returns {boolean}
 */
export function isRowClosed(loop) {
  return !!loop?.bookkeeping;
}

/**
 * The archived statuses of a row that left the queue without running (LIN-4455): `removeItem`
 * archives it `cancelled`, `cleanup()` archives it `expired`. Such a row was never taken, so
 * it has no lineage status and posted no feedback. The one declaration: the store, the
 * leftover decision, the observer sweep, the task page and the dispatch routes import it.
 */
export const NEVER_RAN = new Set(['cancelled', 'expired']);

/** History statuses a row can no longer be parked in (moved here from the liveness sweep, LIN-3661). */
const TERMINAL_HISTORY_STATUSES = new Set(['done', 'failed', 'aborted', ...NEVER_RAN]);

/**
 * Whether a lean loop is a live parked waiter: the `[pending]` wake marker, not
 * terminal (this includes an abort harvested onto the target, LIN-1257), not
 * closed (LIN-3364/3365), and not in a terminal history status. The one predicate
 * `sweepD2` (LIN-3258) and the CI wake sweep (LIN-3661) share.
 *
 * @param {Object|null|undefined} loop
 * @returns {boolean}
 */
export function isLiveParkedWaiter(loop) {
  if (!loop) return false;
  if (loop.wakeMarker !== 'pending') return false;
  if (loop.terminalStatus) return false;
  if (isRowClosed(loop)) return false;
  if (loop.historyStatus && TERMINAL_HISTORY_STATUSES.has(loop.historyStatus)) return false;
  return true;
}

/**
 * The `[pending]` entry a lineage is parked on: the LAST wake event of the
 * (merged, timestamp-ascending) feedback when it is `[pending]` and no
 * `[working] Session resumed.` came after it, else null. Same backward scan as
 * `deriveBlockedStatus`. LIN-3661.
 *
 * @param {Array<{message?: string}>} feedback
 * @returns {object|null} the feedback entry
 */
export function derivePendingPark(feedback) {
  if (!Array.isArray(feedback)) return null;
  for (let i = feedback.length - 1; i >= 0; i--) {
    if (isResumeEntry(feedback[i])) return null;
    const marker = wakeMarkerOf(feedback[i]);
    if (marker) return marker === 'pending' ? feedback[i] : null;
  }
  return null;
}

/**
 * The WIRE status (proxy list/detail, recent runs, effort readout): terminal >
 * closed > blocked > null (LIN-3364). `deriveLifecycleStatus` is deliberately
 * left unchanged for its non-wire callers; this adds the closed case between
 * the terminal check (which still wins, so a later `[done]` on a stamped row
 * reads `done`) and the blocked scan (so a closed row never reads `blocked`).
 *
 * @param {{feedback?: Array, bookkeeping?: object|null}} row
 * @returns {('done'|'failed'|'aborted'|'skipped'|'closed'|'blocked')|null}
 */
export function deriveWireStatus({ feedback, bookkeeping } = {}) {
  const terminal = deriveTerminalStatus(feedback);
  if (terminal) return terminal;
  if (bookkeeping) return 'closed';
  return deriveBlockedStatus(feedback);
}

/**
 * The wire's TERMINAL check for watchers (long-poll baseline, comparator,
 * `alreadyTerminal`): a terminal marker, else `'closed'` for a stamped row,
 * else null. `blocked` stays non-terminal (LIN-2079). Watchers call this, never
 * an inline `|| isRowClosed`. LIN-3364.
 *
 * @param {{feedback?: Array, bookkeeping?: object|null}} row
 * @returns {('done'|'failed'|'aborted'|'skipped'|'closed')|null}
 */
export function deriveWireTerminal({ feedback, bookkeeping } = {}) {
  return deriveTerminalStatus(feedback) || (bookkeeping ? 'closed' : null);
}

const CLOSED_REASONS = new Set(['handed-on', 'lineage-terminal', 'ticket-closed']);

/**
 * Wire projection of the stamp: `{closedAt, closedReason}`; both null when the
 * row is not stamped. `closedReason` is normalised to the documented enum
 * (`handed-on | lineage-terminal | ticket-closed | operator`) — legacy free
 * text such as the fossil pass's `fossil-pass-lin2633` maps to `operator`.
 *
 * @param {{at?: Date|string, reason?: string}|null|undefined} bookkeeping
 * @returns {{closedAt: string|null, closedReason: string|null}}
 */
export function closedProjection(bookkeeping) {
  if (!bookkeeping) return { closedAt: null, closedReason: null };
  const at = bookkeeping.at;
  return {
    closedAt: at?.toISOString?.() || at || null,
    closedReason: CLOSED_REASONS.has(bookkeeping.reason) ? bookkeeping.reason : 'operator'
  };
}

/**
 * Mongo filter fragment: the row's OWN feedback holds no terminal marker.
 * Exported so store code uses the one regex instead of a copy. LIN-3364.
 *
 * @returns {object}
 */
export function noOwnTerminalMarkerFilter() {
  // LIN-4559: an entry of a kind that does not speak for the run (a child agent's `[done]`) is not the row's own
  // terminal. `$nin` matches an entry with no kind, so every kind-less and run-speaking terminal still counts.
  return { feedback: { $not: { $elemMatch: { message: TERMINAL_FEEDBACK_REGEX, kind: { $nin: [...RUN_SILENT_KINDS] } } } } };
}

/**
 * The truthful task-completion time: the timestamp of the terminal feedback
 * entry, or null until that marker exists. Distinct from `resolvedAt`, which
 * marks take/archive time (lands seconds after enqueue regardless of how long
 * the work runs) and must not be read as completion (LIN-400).
 *
 * @param {Array<{message?: string, timestamp?: string}>} feedback
 * @returns {string|null}
 */
export function deriveCompletedAt(feedback) {
  return findTerminalFeedback(feedback)?.entry?.timestamp || null;
}

/**
 * Harvest each abort row's own `[aborted]` terminal entry into a map keyed by the
 * dispatch id it TARGETS (`abortTo`) — the shared harvest half of the LIN-1257
 * abort terminal-attribution rule (LIN-1261 F1/F2).
 *
 * Simple Dispatcher posts the terminal `[aborted]` marker to the abort item's OWN
 * dispatch row, never to the `abortTo` target's stored feedback. This builds the
 * `abortTo → aborted-entry` map both consumers need — pipeline reconstruction
 * (`_buildLoops`) and the proxy read boundary (`routes/proxy.js`) — so the rule
 * has ONE definition rather than a divergent copy per consumer. Only a genuine
 * `[aborted]` status is harvested: a `[skipped]` (human-continued session; the
 * runner refused the cancel) is deliberately excluded, since nothing ended there.
 * Pure; never mutates the inputs.
 *
 * @param {Array<{abort?: boolean, abortTo?: string, feedback?: Array}>} items
 * @returns {Map<string, object>} abortTo → the harvested `[aborted]` feedback entry
 */
export function harvestAbortedTargets(items) {
  const map = new Map();
  if (!Array.isArray(items)) return map;
  for (const item of items) {
    if (!item || item.abort !== true || !item.abortTo) continue;
    const terminal = findTerminalFeedback(Array.isArray(item.feedback) ? item.feedback : []);
    if (terminal && terminal.status === 'aborted') {
      map.set(item.abortTo, terminal.entry);
    }
  }
  return map;
}

/**
 * The feedback array to DERIVE a target's terminal facts from once an abort has
 * been harvested for it — the shared guard half of the LIN-1257 rule (LIN-1261
 * F1/F2). Non-mutating: returns a NEW array with the abort entry appended last
 * (so the position-based, last-in-array-wins `findTerminalFeedback` reports the
 * target `aborted`), or the original array unchanged.
 *
 * F1 guard — never let an EARLIER abort override a LATER genuine terminal or
 * rewind `completedAt`: if the target already ends with its own genuine terminal
 * marker (`[done]@12:00`) and the harvested abort is earlier (`@11:30`), a blind
 * append would relabel a finished target `aborted` and move its completion time
 * backward. So only append when the abort is STRICTLY later than any pre-existing
 * terminal; when ordering can't be established (a missing/unparseable timestamp on
 * either side) keep the pre-existing terminal, never rewinding on unknown order.
 * The guard lives here as an append-or-not decision ABOVE `findTerminalFeedback`,
 * so that function's scan semantics (relied on broadly) are untouched.
 *
 * @param {Array} feedback  the target row's own stored feedback (not mutated)
 * @param {{timestamp?: string}|null|undefined} abortEntry  harvested `[aborted]` entry, or falsy when none
 * @returns {Array}  feedback to derive from (the SAME ref when nothing is appended)
 */
export function feedbackWithHarvestedAbort(feedback, abortEntry) {
  const base = Array.isArray(feedback) ? feedback : [];
  if (!abortEntry) return base;
  const existing = findTerminalFeedback(base);
  if (existing) {
    const existingMs = Date.parse(existing.entry?.timestamp);
    const abortMs = Date.parse(abortEntry.timestamp);
    // Only let the abort win if it is strictly LATER than the existing terminal.
    // NaN (missing/unparseable) fails every comparison → fall through to `return
    // base`, keeping the pre-existing terminal rather than rewinding on unknown order.
    if (!(Number.isFinite(existingMs) && Number.isFinite(abortMs) && abortMs > existingMs)) {
      return base;
    }
  }
  return [...base, abortEntry];
}

// Timestamps here go through the shared `toEpochMs` (LIN-3453). It used to be a
// private `lineageFeedbackTimestampMs` — itself the single survivor of the
// `dispatch-store` twin that LIN-1480 removed — which returned raw NaN, and
// `new Date(null)` is a valid epoch 0, so a `null` timestamp read as the
// earliest possible instant. Now `null` is MISSING, as this function's
// docstring has always promised. The sibling-order tiebreak (LIN-1465) lives in
// `mergeLineageFeedback` itself, below.

/**
 * Row-key comparator for `mergeLineageFeedback`'s sibling order: raw docs carry
 * `_id`, formatted rows carry `id`. Keyless rows sort after keyed ones.
 */
function compareRowKeys(a, b) {
  const ak = a?.id ?? a?._id;
  const bk = b?.id ?? b?._id;
  const aHas = ak != null;
  const bHas = bk != null;
  if (aHas && bHas) {
    const as = String(ak);
    const bs = String(bk);
    return as < bs ? -1 : as > bs ? 1 : 0;
  }
  if (aHas !== bHas) return aHas ? -1 : 1;
  return 0;
}

/**
 * Merge a row's own feedback with its lineage siblings' feedback into one
 * timestamp-ordered array (LIN-1470) — the read-side counterpart of
 * `lib/dispatch-store.js`'s `_collectGroupFeedback`, for the list endpoint's
 * always-on join (no extra opt-in query param; see routes/proxy.js).
 *
 * Which rows and entries take part is decided by `selectLineageMembers`
 * (below); this function flattens its result and sorts it by timestamp.
 *
 * `ownFeedback` is trusted unconditionally (it is this row's own stored
 * data). Each `siblingRows` entry's `feedback` is entry-level filtered to
 * `f.rootItemId === anchor` — a sibling must not contribute feedback it
 * cannot verify belongs to this exact lineage (mirrors the "must not absorb
 * feedback it can't verify" rule at `lib/dispatch-store.js:447-450`). Pure;
 * never mutates `ownFeedback` or `siblingRows`.
 *
 * FORWARD-ONLY INVARIANT (LIN-1470 review F7): a row is never reported
 * complete before it was itself dispatched. A status-based allowlist
 * (`joinsLineage`/F1) closes WHICH ROWS may join a lineage, but says nothing
 * about WHICH FEEDBACK a joined row may inherit — a still-running (`taken`)
 * follow-up dispatched after its parent already finished was joining the
 * lineage and absorbing the parent's earlier terminal, reporting a
 * `completedAt` that predates its own `dispatchedAt`. `since` (the row's own
 * `dispatchedAt`) makes that structural rather than another status carve-out:
 * a sibling entry is only inherited if its timestamp is at or after `since`.
 * Both `since` and the entry's timestamp must be verifiable — either being
 * unparseable excludes the entry, failing closed (same posture as the "must
 * not absorb feedback it can't verify" rule above). The ticket's headline
 * case (an EARLIER original inheriting a LATER follow-up's completion) still
 * holds: the original's own `dispatchedAt` necessarily precedes the
 * follow-up's completion, so the comparison passes trivially.
 *
 * @param {Array<{message?: string, timestamp?: string, rootItemId?: string}>} ownFeedback
 * @param {Array<{feedback?: Array}>} siblingRows  other rows sharing `anchor`, own row excluded by the caller
 * @param {string} anchor  the lineage anchor siblings' entries must carry to be included
 * @param {string|Date} since  this row's own `dispatchedAt` — a sibling entry is
 *   inherited only if its timestamp is at or after this
 * @returns {Array}  own feedback + verified, forward-only sibling feedback,
 *   timestamp-ascending (junk-safe: entries with a missing/unparseable timestamp
 *   sort last). Ties are broken deterministically and independent of the order
 *   the caller passed `siblingRows` in (LIN-1465): own feedback first, then each
 *   sibling row's entries in row-key order (`row.id ?? row._id`, string compare),
 *   each row's own entries in stored order. Rows with no key keep their relative
 *   input order after the keyed rows. The callers' sibling queries order
 *   differently (natural, `resolvedAt` desc, live-then-history), so the order is
 *   decided here once rather than by a sort on each query.
 */
export function mergeLineageFeedback(ownFeedback, siblingRows, anchor, since) {
  return selectLineageMembers(ownFeedback, siblingRows, anchor, since)
    .flatMap(member => member.entries)
    .sort((a, b) => {
      const at = toEpochMs(a?.timestamp);
      const bt = toEpochMs(b?.timestamp);
      const aValid = at != null;
      const bValid = bt != null;
      if (aValid && bValid) return at - bt;
      if (aValid !== bValid) return aValid ? -1 : 1;
      return 0;
    });
}

/**
 * The member rows of a lineage, each with the feedback entries it contributes:
 * the selection half of `mergeLineageFeedback`, which flattens this result and
 * sorts it by timestamp. A caller that needs the lineage row by row (to add up
 * each row's usage, LIN-4136) reads it here rather than restating the sibling
 * filter.
 *
 * Same rules as `mergeLineageFeedback`: the own row contributes all of
 * `ownFeedback`; each sibling contributes only entries carrying
 * `rootItemId === anchor` and timestamped at or after `since` (both
 * verifiable). Pure; never mutates its inputs.
 *
 * @param {Array} ownFeedback  this row's own feedback
 * @param {Array<{feedback?: Array}>} siblingRows  other rows sharing `anchor`
 * @param {string} anchor
 * @param {string|Date} since  this row's own `dispatchedAt`
 * @returns {Array<{row: object|null, entries: Array}>}  the own member first
 *   (`row: null`: the caller holds its own row and passed only its feedback),
 *   then every sibling row in row-key order (`row.id ?? row._id`, keyless rows
 *   last in input order), each with its eligible entries in stored order. A
 *   sibling with no eligible entries is still listed, with `entries: []`.
 *   Non-object sibling values are dropped.
 */
export function selectLineageMembers(ownFeedback, siblingRows, anchor, since) {
  const own = Array.isArray(ownFeedback) ? ownFeedback : [];
  // Row-key order makes ties independent of the caller's query order. Copy first
  // so the caller's array is untouched; Array#sort is stable, so keyless rows
  // keep their input order relative to one another.
  const siblings = (Array.isArray(siblingRows) ? siblingRows.filter(row => row && typeof row === 'object') : []).sort(compareRowKeys);
  const sinceMs = toEpochMs(since);
  const eligible = entry => {
    if (!entry || entry.rootItemId !== anchor) return false;
    const entryMs = toEpochMs(entry.timestamp);
    return Number.isFinite(sinceMs) && Number.isFinite(entryMs) && entryMs >= sinceMs;
  };
  return [
    { row: null, entries: [...own] },
    ...siblings.map(row => ({ row, entries: Array.isArray(row.feedback) ? row.feedback.filter(eligible) : [] })),
  ];
}

/**
 * Whether a single feedback entry is a wake event (LIN-826/LIN-843) — a
 * `[done]`, `[complete]`, `[failed]`, `[aborted]`, `[blocked]`, or `[pending]`
 * prefix. Pure; the marker must be a leading prefix (a mid-sentence mention does
 * not count), matching the terminal-marker contract. LIN-4559: takes the entry
 * (`wakeMarkerOf`), so a child agent's `[done]` is no wake event; a message
 * string is refused with a TypeError.
 *
 * @param {{kind?: string, message?: string}} entry
 * @returns {boolean}
 */
export function isWakeEvent(entry) {
  assertEntry(entry, 'isWakeEvent');
  return wakeMarkerOf(entry) !== null;
}

/**
 * Scan feedback entries for a wake marker and return the LAST one found
 * (the runner posts the terminal/wake event last) as {entry, marker}, or null.
 * The wake superset includes `[blocked]` and `[pending]`; unlike
 * findTerminalFeedback there is no status mapping — a wake event is an event, not
 * a completion verdict (a `[pending]` marker is a pause, never a finish).
 * Which entry kinds may carry one is the kinds table's `mayCarryWake` and
 * `speaksForRun` roles (lib/dispatch-feedback-kinds.js, read by `wakeMarkerOf`):
 * every kind but `agent-text` (LIN-4559), unknown kinds included.
 *
 * @param {Array<{kind?: string, message?: string, timestamp?: string}>} feedback
 * @returns {{entry: object, marker: string}|null}
 */
export function findWakeEvent(feedback) {
  if (!Array.isArray(feedback)) return null;
  for (let i = feedback.length - 1; i >= 0; i--) {
    const marker = wakeMarkerOf(feedback[i]);
    if (marker) return { entry: feedback[i], marker };
  }
  return null;
}

/**
 * Whether a feedback ENTRY can change a row's wire status or `completedAt`
 * (LIN-3812): exactly the entries `deriveWireStatus`/`deriveCompletedAt` read —
 * the terminal markers (TERMINAL ∪ WAKE: `[skipped]` is terminal but not a wake
 * event), `[blocked]`/`[pending]` parks, and the resume marker that clears one —
 * and only when its kind speaks for the run (LIN-4559: a child agent's `[done]`
 * moves nothing). It takes the entry, as `terminalStatusOf` / `wakeMarkerOf` do,
 * so no caller can forget the role check; a message string is refused with a
 * TypeError. The write-time lineage persistence recomputes a lineage only on
 * these; every other entry (heartbeats, evidence, decision markers) moves the
 * feedback count alone. One predicate built from the derivation's own regexes,
 * never a copy: `tests/unit/dispatch-terminal-status-bearing.test.js` fails if
 * the derivation learns a marker this predicate does not.
 *
 * @param {{kind?: string, message?: string}} entry
 * @returns {boolean}
 */
export function isStatusBearingEntry(entry) {
  assertEntry(entry, 'isStatusBearingEntry');
  if (!entrySpeaksForRun(entry)) return false;
  const text = entry?.message || '';
  return TERMINAL_FEEDBACK_REGEX.test(text) || WAKE_FEEDBACK_REGEX.test(text) || RESUME_MARKER_REGEX.test(text);
}

/**
 * A line where a session reports its outcome (LIN-4376): its `DONE:` sentinel (the
 * closing contract) or the runner's `[done]` marker, at the start of any line of the
 * message. Case-sensitive, as the contract is everywhere else (the runner's
 * `OUTCOME_LINE`, simple-dispatcher's `DONE_LINE_RE`). The one rule for "what the
 * session reported"; the wake's PR pick and the plan-review round-trips' Tier B read it.
 */
const REPORT_LINE_RE = /^\s*(?:DONE:|\[done\])(.*)$/gm;

/**
 * The text after each report line in one message, in document order. Pure.
 *
 * @param {string} [message]
 * @returns {string[]} empty when the message has no report line (or is not a string)
 */
export function reportLinesOf(message) {
  if (typeof message !== 'string') return [];
  return [...message.matchAll(REPORT_LINE_RE)].map((m) => m[1]);
}

export const __internal = { TERMINAL_FEEDBACK_REGEX, TERMINAL_MARKER_TO_STATUS, WAKE_FEEDBACK_REGEX, RESUME_MARKER_REGEX };
