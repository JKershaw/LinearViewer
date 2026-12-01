/**
 * lib/live-console.js
 *
 * Pure data layer for the Live Console (LIN-1436) — an ambient, model-free
 * view you leave running to watch the whole swarm work.
 *
 * Two read-only inputs, both already flowing through the system:
 *   - agent-status entries → the discrete step STREAM (research / implementation
 *     / review / close-out, each with a one-line summary).
 *   - lean dispatch loops   → the currently-working LANES, each carrying its
 *     latest HEARTBEAT (`telemetry.metrics[]` — parsed `[working] N tools/Xs`
 *     beats), plus `[evidence]` artifacts (`telemetry.producedArtifacts[]`) which
 *     become linked stream events. Heartbeat timestamps also feed the tempo
 *     sparkline, so the "rhythm" reflects real activity between discrete steps.
 *
 * Output shapes the client renders:
 *   - events  : normalized, newest-first, paginated stream (status + evidence)
 *   - lanes   : working agents (loop-based w/ heartbeat; status-only fallback)
 *   - tempo   : activity-rate buckets for the sparkline (incl. heartbeats)
 *   - summary : fleet totals (active / done / failed / blocked / total)
 *   - hasMore / oldestTs : cursor for "view more" pagination into history
 *
 * Everything is tolerant (never throws on malformed input) and deterministic
 * (`now` injected, never read from the clock) — same discipline as
 * lib/session-telemetry.js.
 */

import { resolveCredentialState } from './credential-state.js';
import { TIMELINE_BAR_MIN_WIDTH_PCT } from './timeline-zoom.js';
import { computeSupersededLoopIds } from './loop-supersede.js';
import { runIsWaiting, stageLabel, ORCHESTRATION_KINDS } from './run-view.js';
import { enrichLoop, loopIsWaiting, rowLoopEnd, rowLoopIsRunning } from './run-loop-state.js';
import { toEpochMs } from './utils/time.js';
import { RECENT_ACTIVITY_MS, isEndedState, isRecentlyActive } from './step-state.js';

/** Max length of a rendered event/lane summary. */
export const SUMMARY_MAX = 240;

/** Default events-per-page (the live view's initial page + each "view more"). */
export const DEFAULT_PAGE_SIZE = 60;

/** Default sparkline window: 20 buckets of 1 minute each (last 20 minutes). */
export const DEFAULT_TEMPO_BUCKET_MS = 60 * 1000;
export const DEFAULT_TEMPO_BUCKETS = 20;

/**
 * Flowing-strip "pulse": heartbeat-only density in fine buckets over a short
 * window, used by the client's scrolling activity strip as the ambient "hum"
 * beneath the discrete event blips. Separate from `tempo` (which mixes events +
 * heartbeats) so the strip can render the two signals as distinct layers.
 */
export const DEFAULT_PULSE_WINDOW_MS = 3 * 60 * 1000; // 3 min across the strip
export const DEFAULT_PULSE_BUCKET_MS = 5 * 1000;      // 5s resolution

/**
 * LIN-1505 Phase C: strip-only zoom. Bucket COUNT stays fixed at every span
 * (payload always 72 numbers: buckets[] + load[]) — only `bucketMs` scales
 * with the requested window. Spans snap to one of these four rungs so the
 * wire carries at most four shapes; the strip never pans and never requests
 * an arbitrary span.
 */
export const PULSE_BUCKET_COUNT = 36; // fixed at every span — payload stays 72 numbers
export const PULSE_SPAN_RUNGS_MS = [
  DEFAULT_PULSE_WINDOW_MS,      // 3 min — floor, unchanged default
  15 * 60 * 1000,                // 15 min
  60 * 60 * 1000,                // 1 h
  6 * 60 * 60 * 1000,            // 6 h — ceiling
];
export const PULSE_MAX_WINDOW_MS = PULSE_SPAN_RUNGS_MS[PULSE_SPAN_RUNGS_MS.length - 1];

/**
 * Snap an arbitrary requested span to the nearest rung >= it. Never trust a
 * free-form client value as a store-facing window — the wire carries at most
 * four shapes, always.
 */
export function snapPulseWindowMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PULSE_WINDOW_MS;
  for (const rung of PULSE_SPAN_RUNGS_MS) if (n <= rung) return rung;
  return PULSE_MAX_WINDOW_MS;
}

/*
 * A working lane with no activity within the one 15-minute clock
 * (`RECENT_ACTIVITY_MS`, lib/step-state.js; an hour before LIN-4621) is stale and
 * dropped, closing the "session stuck 'running' forever" gap so the live feed only
 * shows what is genuinely moving. Activity is `loopLastActivityMs` (the step's
 * last activity for a loop read with its step), or, for a status-only lane, its
 * latest working event.
 */

/**
 * The timeline panel windows to the last 24h — a narrowing this transform adds
 * on top of the loop read's 30-day lookback (`LOOKBACK_MS`,
 * lib/pipeline-loops.js). Omitting this clamp would ship 30 days of bars.
 */
export const TIMELINE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h

/** LIN-1494 disclose-don't-drop: cap the timeline payload at the most-recent N runs. */
export const TIMELINE_RUN_CAP = 500;

/**
 * Minimum time separation between two group-rows sharing a display row
 * (LIN-1908 Phase A) — the worst-case (fully-zoomed-out, 24h-window) on-screen
 * footprint of a `TIMELINE_BAR_MIN_WIDTH_PCT`-floored sliver (~8.6 min).
 * Expressed in TIME, not pixels, so two runs sharing a row can never visually
 * merge at ANY zoom and row assignment stays server-side, pure, and
 * independent of the client's current view window (over-buffering when
 * zoomed in is an accepted trade-off — see the design comment on LIN-1908).
 */
export const TIMELINE_ROW_BUFFER_MS = (TIMELINE_BAR_MIN_WIDTH_PCT / 100) * TIMELINE_WINDOW_MS;

/**
 * Map a raw agent-status `status` string onto the console's coarse event kind.
 * Tolerant of casing, punctuation, and common synonyms; anything unrecognised
 * is a neutral `info` event rather than a dropped one.
 *
 * @param {string} status
 * @returns {'done'|'working'|'blocked'|'failed'|'info'}
 */
export function statusToKind(status) {
  const s = String(status || '').trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (s === 'completed' || s === 'complete' || s === 'done' || s === 'success' || s === 'succeeded') return 'done';
  if (s === 'in-progress' || s === 'working' || s === 'started' || s === 'running') return 'working';
  if (s === 'blocked' || s === 'pending' || s === 'waiting') return 'blocked';
  if (s === 'failed' || s === 'failure' || s === 'error' || s === 'aborted' || s === 'cancelled' || s === 'canceled') return 'failed';
  return 'info';
}

/**
 * Normalize one workspace-tagged agent-status entry into a console event.
 * Returns null when the entry is unusable (no parseable timestamp).
 *
 * @param {Object} item - a listStatus item with { workspaceUrlKey, workspaceName } folded in
 * @returns {Object|null}
 */
export function normalizeStatusEvent(item) {
  if (!item || typeof item !== 'object') return null;
  const ts = toEpochMs(item.timestamp);
  if (ts == null) return null;
  return {
    id: item.id != null ? String(item.id) : `${item.workspaceUrlKey || '?'}:${item.taskIdentifier || '?'}:${ts}`,
    kind: statusToKind(item.status),
    ts,
    iso: new Date(ts).toISOString(),
    workspaceUrlKey: item.workspaceUrlKey || null,
    workspaceName: item.workspaceName || item.workspaceUrlKey || null,
    task: item.taskIdentifier || null,
    action: item.action || null,
    // LIN-3977: the plain stage word for `action` (a raw kind never reaches the page).
    actionWord: item.action ? stageLabel(item.action) : null,
    status: item.status || null,
    summary: String(item.summary || '').slice(0, SUMMARY_MAX),
    url: null,
    // LIN-3977: the run this row is about (`dispatchId` is the loop id). Null for a
    // row no run owns; the run link is built from the session id, not this.
    loopId: item.dispatchId ? String(item.dispatchId) : null,
  };
}

/**
 * Turn each loop's `[evidence]` produced artifacts into linked evidence events —
 * the "something real landed" moments (PRs, commits, screenshots). Deduped per
 * loop by url/label. Skips artifacts with no resolvable timestamp.
 *
 * @param {Array<Object>} loops - lean loops with { telemetry.producedArtifacts[], workspaceUrlKey, ... }
 * @returns {Array<Object>}
 */
export function normalizeEvidenceEvents(loops) {
  if (!Array.isArray(loops)) return [];
  const out = [];
  const seen = new Set();
  for (const lp of loops) {
    const arts = lp && lp.telemetry && Array.isArray(lp.telemetry.producedArtifacts) ? lp.telemetry.producedArtifacts : null;
    if (!arts) continue;
    for (const a of arts) {
      const ts = toEpochMs(a && a.timestamp) ?? toEpochMs(lp.agentTimestamp) ?? toEpochMs(lp.dispatchedAt);
      if (ts == null) continue;
      const url = a && a.url ? String(a.url) : '';
      const key = `${lp.loopId || '?'}:${url || (a && a.label) || ts}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: `ev:${key}`,
        kind: 'evidence',
        ts,
        iso: new Date(ts).toISOString(),
        workspaceUrlKey: lp.workspaceUrlKey || null,
        workspaceName: lp.workspaceName || lp.workspaceUrlKey || null,
        task: lp.issueIdentifier || null,
        action: 'evidence',
        status: null,
        summary: String((a && a.label) || url || 'produced an artifact').slice(0, SUMMARY_MAX),
        url: url || null,
        loopId: lp.loopId != null ? String(lp.loopId) : null,
      });
    }
  }
  return out;
}

/**
 * Whether a loop is a currently-working agent (a "lane"). Running only.
 *
 * LIN-4621: a loop read with its step (`getLoopsForWorkspace`'s `steps`, the Live
 * console's read) is active exactly while its step, as shown in its run, is working or
 * parked: the step-state rule (lib/step-state.js) decides, never the row's own markers
 * or agent status. A loop read without one (the observer sweep's `classifyLoop`, and
 * tests that build bare loops) gets the per-row answer it always had, from the module
 * that keeps that rule until its last reader moves (`rowLoopIsRunning`,
 * lib/run-loop-state.js; LIN-4623). This module decides no finished-ness itself.
 *
 * @param {Object} loop
 * @returns {boolean}
 */
export function isLoopActive(loop) {
  if (!loop || typeof loop !== 'object') return false;
  if (hasStep(loop)) return loop.stepState === 'working' || loop.stepState === 'parked';
  return rowLoopIsRunning(loop);
}

/**
 * A loop that carries its step's view (LIN-4621): the step-state rule answers for it. The view is the one Loop step
 * shape, the flat sparse keys a `steps` read puts on every loop (lib/pipeline-loops.js `_loopRecord`, LIN-4622):
 * `stepState` (the step as its run shows it), `stepStatus` (its wire word: how a stopped step stopped), `runState`,
 * `stepCompletedAt` (the step's end) and `stepLastActivityAt` (the one clock's input). The step is the loop's
 * `lineageId` (`membership`, lib/step-state.js; `stepIdOf`).
 *
 * A delivery still in the queue reads `queued` and has not been picked up, so it is not ruled here: it is no lane, has
 * no end and no pickup, and keeps the bar it always drew (`rowBar`). A loop read without the view (the observer sweep,
 * tests that build bare loops) gets the per-row answer (lib/run-loop-state.js) until its last reader moves (LIN-4623).
 */
const hasStep = (loop) => !!loop && typeof loop.stepState === 'string' && loop.stepState !== 'queued';

/** LIN-4621: the step a loop read with its step belongs to: its `lineageId` (`membership`), else its own id. */
const stepIdOf = (loop) => loop.lineageId ?? loop.loopId ?? null;

/** LIN-4621: a surface item's `stepState` / `runState`, from the loop's step; sparse (nothing for a loop without one). */
const stepFields = (loop) => (hasStep(loop) ? { stepState: loop.stepState, runState: loop.runState ?? null } : {});

/**
 * LIN-4621: the end moment a step's state announces, or null: done reads finished, failed reads failed, and a
 * step stopped by an abort reads stopped, each at the step's end (`completedAt`). A step stopped with no outcome
 * (closed, or a quiet worker under an ended run) has no end time and announces nothing.
 */
function stepEndMoment(loop) {
  const ms = toEpochMs(loop.stepCompletedAt);
  if (ms == null) return null;
  if (loop.stepState === 'done') return { moment: 'finished', kind: 'done', ms, word: 'finished' };
  if (loop.stepState === 'failed') return { moment: 'failed', kind: 'failed', ms, word: 'failed' };
  if (loop.stepState === 'stopped' && loop.stepStatus === 'aborted') return { moment: 'stopped', kind: 'failed', ms, word: 'stopped' };
  return null;
}

/**
 * LIN-4621: per step id, the loop that speaks for the step in the stream: its newest delivery in the read (latest
 * pickup, ties to the higher loopId). The step's end moment is announced once, on it.
 */
function stepSpeakers(loops) {
  const best = new Map();
  for (const lp of loops) {
    const id = hasStep(lp) ? stepIdOf(lp) : null;
    if (id == null) continue;
    const ms = toEpochMs(lp.takenAt) ?? toEpochMs(lp.dispatchedAt) ?? 0;
    const prev = best.get(id);
    if (!prev || ms > prev.ms || (ms === prev.ms && String(lp.loopId) > String(prev.lp.loopId))) best.set(id, { ms, lp });
  }
  return new Set([...best.values()].map(b => b.lp));
}

/**
 * The most recent activity timestamp for a loop.
 *
 * LIN-4621: a loop read with its step reads its step's last activity
 * (`stepLastActivityAt`, lib/step-state.js `lastActivityAt`): every entry and pickup
 * of the step, heartbeats and wait lines included, so its own signals below add
 * nothing. 0 when the step has none.
 *
 * Any other loop: the latest of its dispatch
 * time, agent-status decoration, latest heartbeat, or lineage heartbeat
 * (LIN-1477), or the newest line of the wait it is parked on (LIN-4558). Epoch
 * ms, or 0 when the loop carries none of those signals.
 *
 * LIN-4558: a parked run's waiting lines (`[waiting] waiting on …`,
 * `[working · verifying] verifying in background (…)`) carry no tool count, so
 * `parseHeartbeat` mints no metric from them and, before LIN-4558, a run parked
 * on a child for longer than `laneStaleMs` dropped off Live Console while its
 * runner was still beating (LIN-1905: 75 minutes). `parkedWait.latest` is the
 * newest of those lines, so a wait stays fresh exactly while its beats arrive;
 * a parked run whose beats stop still goes stale on the same clock.
 *
 * @param {Object} loop
 * @returns {number}
 */
export function loopLastActivityMs(loop) {
  if (hasStep(loop)) return toEpochMs(loop.stepLastActivityAt) || 0;
  const dispatchedMs = toEpochMs(loop && loop.dispatchedAt);
  const agentMs = toEpochMs(loop && loop.agentTimestamp);
  const beats = loop && loop.telemetry && Array.isArray(loop.telemetry.metrics) ? loop.telemetry.metrics : [];
  const lastBeatMs = beats.length ? toEpochMs(beats[beats.length - 1] && beats[beats.length - 1].timestamp) : null;
  const lineageMs = Number.isFinite(loop && loop.lineageLastActivityMs) ? loop.lineageLastActivityMs : null;
  const parkedMs = toEpochMs(loop && loop.telemetry && loop.telemetry.parkedWait && loop.telemetry.parkedWait.latest);
  return Math.max(dispatchedMs || 0, agentMs || 0, lastBeatMs || 0, lineageMs || 0, parkedMs || 0);
}

/**
 * Whether a loop is active AND has moved within `staleMs` — `isLoopActive`
 * alone has no time component, so a session stuck 'running' forever would
 * otherwise read as fresh indefinitely. LIN-4621: a loop read with its step is
 * judged by the one clock's rule (`isRecentlyActive`: unfinished steps only).
 *
 * @param {Object} loop
 * @param {number} now - epoch ms
 * @param {number} [staleMs=RECENT_ACTIVITY_MS]
 * @returns {boolean}
 */
export const isFreshlyActive = (loop, now, staleMs = RECENT_ACTIVITY_MS) => {
  if (!isLoopActive(loop)) return false;
  if (hasStep(loop)) return isRecentlyActive({ state: loop.stepState, lastActivityAt: loop.stepLastActivityAt }, { now, windowMs: staleMs });
  return (now - loopLastActivityMs(loop)) <= staleMs;
};

/**
 * The latest heartbeat metric for a loop (the live tick), or null.
 *
 * @param {Object} loop
 * @returns {{toolCount: number|null, elapsedSeconds: number|null, breakdown: Object|null, total: number|null, state: ('running'|'idle'|null)}|null}
 */
export function latestHeartbeat(loop) {
  const ms = loop && loop.telemetry && Array.isArray(loop.telemetry.metrics) ? loop.telemetry.metrics : null;
  if (!ms || !ms.length) return null;
  const m = ms[ms.length - 1];
  if (!m) return null;
  return {
    toolCount: m.toolCount != null ? m.toolCount : null,
    elapsedSeconds: m.elapsedSeconds != null ? m.elapsedSeconds : null,
    breakdown: m.breakdown || null,
    total: m.total != null ? m.total : null,
    state: m.state || null,
  };
}

/** LIN-3977 (S-B3): a status row folds into a derived moment only within this skew of it. */
export const FOLD_SKEW_MS = 5 * 60 * 1000;

/**
 * The run a loop belongs to: the session ledger's id for it (`sessionIdByLoop`,
 * built by `sessionIdByLoop()` in lib/pipeline-loops.js), or null when no index
 * was supplied or the loop is not in it. Never `loopId` or `groupKey`: a stitched
 * follow-up's run is its chain root's session.
 *
 * @param {Object} loop
 * @param {Map<string, string>|null} sessionIdByLoop
 * @returns {string|null}
 */
export function sessionIdOf(loop, sessionIdByLoop) {
  if (!sessionIdByLoop || !loop || loop.loopId == null) return null;
  return sessionIdByLoop.get(`${loop.workspaceUrlKey || ''}::${loop.loopId}`) ?? null;
}

/**
 * LIN-4558: a lane's `parkedWait`: the live member's (lib/session-telemetry.js
 * `parseParkedWait`: `since`, `latest`, and sparse `what`/`runIds`), plus
 * `childSessionId` when a child run it names resolves to a run in the session
 * index. A copy: the loop's own telemetry is never mutated. null when not parked.
 *
 * @param {Object} loop
 * @param {Map<string, string>|null} sessionIdByLoop
 * @returns {Object|null}
 */
export function parkedWaitForLane(loop, sessionIdByLoop) {
  const pw = loop && loop.telemetry && loop.telemetry.parkedWait;
  if (!pw) return null;
  const runIds = Array.isArray(pw.runIds) ? pw.runIds : [];
  let childSessionId = null;
  for (const id of runIds) {
    childSessionId = sessionIdOf({ loopId: id, workspaceUrlKey: loop.workspaceUrlKey }, sessionIdByLoop);
    if (childSessionId) break;
  }
  return childSessionId ? { ...pw, childSessionId } : pw;
}

/** The key a task's facts are filed under: its workspace and its identifier, never the identifier alone. */
const taskKey = (workspaceUrlKey, identifier) => `${workspaceUrlKey || ''}::${identifier}`;

/** A loop's task facts from `issueFactsByTask`, or null when the window holds none for it. */
const taskFactsOf = (lp, facts) => facts.get(taskKey(lp.workspaceUrlKey, lp.issueIdentifier)) || null;

/** The sparse `issueSource` field: present only when a source is known (LIN-3335). */
const issueSourceField = (issueSource) => (issueSource != null ? { issueSource } : {});

/**
 * LIN-4034: the title and provider-kind `issueSource` of each task in the window, read from the
 * loops the route already holds. A task's facts come only from loops that name the SAME
 * identifier, never another task's, so the fallback cannot infer a title across identifiers.
 * The first non-empty `issueTitle` wins (the `lib/run-view.js` rule); the first non-null
 * `issueSource` wins, separately. No store read and no tracker or LLM call: the events poll
 * builds this on every tick (LIN-1436).
 *
 * @param {Array<Object>} loops
 * @returns {Map<string, {title: string|null, issueSource: string|null}>} keyed `${workspaceUrlKey}::${issueIdentifier}`
 */
export function issueFactsByTask(loops) {
  const facts = new Map();
  for (const lp of Array.isArray(loops) ? loops : []) {
    if (!lp || !lp.issueIdentifier) continue;
    const key = taskKey(lp.workspaceUrlKey, lp.issueIdentifier);
    const fact = facts.get(key) || { title: null, issueSource: null };
    if (!fact.title && lp.issueTitle) fact.title = lp.issueTitle;
    if (!fact.issueSource && lp.issueSource != null) fact.issueSource = lp.issueSource;
    facts.set(key, fact);
  }
  return facts;
}

// The fold-chain parent of a loop, or null. A wake folds across issues (LIN-2905);
// a reply (no `kind`) folds into its anchor on the same issue (LIN-3986).
const foldParentOf = (lp, byLoopId) => {
  if (!lp.followUpTo) return null;
  const parent = byLoopId.get(lp.followUpTo);
  if (!parent) return null;
  if (lp.kind === 'wake') return parent;
  const sameTask = parent.issueIdentifier === lp.issueIdentifier && parent.workspaceUrlKey === lp.workspaceUrlKey;
  return sameTask ? parent : null;
};

// The end of the fold chain: the anchor that a run and its replies share. A
// cycle has no anchor, so it resolves to its lowest loopId, and every member
// of the cycle reaches that same identity source whichever one the walk starts
// from. The walk is cycle-guarded by `path`.
const identitySourceOf = (lp, byLoopId) => {
  const path = [lp];
  let cur = lp;
  for (;;) {
    const parent = foldParentOf(cur, byLoopId);
    if (!parent) return cur;
    const at = path.indexOf(parent);
    if (at !== -1) {
      return path.slice(at).reduce((low, m) => (String(m.loopId) < String(low.loopId) ? m : low));
    }
    path.push(parent);
    cur = parent;
  }
};

/**
 * LIN-3977 (S-B1 (4)): the stage a loop's lane or stream row says it is in. The
 * nearest kind on its fold chain that names a stage: a resume mechanism
 * (`ORCHESTRATION_KINDS` — a human reply is `custom`, a folded wake is `wake`) and
 * a null kind are skipped. When no member on the chain names one, the identity
 * source's own kind. Display only: it feeds no rank.
 *
 * @param {Object} loop - the chain's starting member (the live member for a lane)
 * @param {Map<string, Object>} byLoopId
 * @returns {string|null}
 */
export function stageKindOf(loop, byLoopId) {
  const identity = identitySourceOf(loop, byLoopId);
  const path = [loop];
  let cur = loop;
  for (;;) {
    if (cur.kind && !ORCHESTRATION_KINDS.has(cur.kind)) return cur.kind;
    const parent = foldParentOf(cur, byLoopId);
    if (!parent || path.includes(parent)) break;
    path.push(parent);
    cur = parent;
  }
  return identity.kind || null;
}

/**
 * LIN-3977: a loop waits on a person, by the banner's own rule (`loopIsWaiting`,
 * either channel), and is not superseded by a reply. The enriched loop is what
 * `loopIsWaiting` reads (terminal and closed rows drop out through `enrichLoop`).
 *
 * @param {Object} loop
 * @param {Set<string>} superseded
 * @returns {boolean}
 */
export function memberWaiting(loop, superseded) {
  // LIN-4621: the step-state rule decides for a loop read with its step. An answer
  // taken into the step after its `[blocked]` already makes the step working, so the
  // superseded set has nothing to add.
  if (hasStep(loop)) return loop.stepState === 'waiting';
  return !superseded.has(loop.loopId) && loopIsWaiting(enrichLoop(loop));
}

/**
 * LIN-3977 (S-B1 (1)): a loop is a lane member when it is a running loop
 * (`isLoopActive`, unchanged) or waits on a person (`memberWaiting`). Widens
 * admission only; `isLoopActive` keeps its meaning for its other importers.
 *
 * @param {Object} loop
 * @param {Set<string>} superseded
 * @returns {boolean}
 */
export function isLaneMember(loop, superseded) {
  return isLoopActive(loop) || memberWaiting(loop, superseded);
}

// One candidate member's facts. The time and the words of a wait come from the
// marker channel only (W1): `runIsWaiting` decides them, not the banner's union.
function memberFacts(m, superseded) {
  const waiting = memberWaiting(m, superseded);
  return {
    state: waiting ? 'waiting' : 'working',
    lastActivityMs: loopLastActivityMs(m),
    // epoch ms, like every other lane time (`sinceMs`, `lastActivityMs`)
    waitingSince: waiting && runIsWaiting(m, superseded) ? (toEpochMs(m.wakeAt) ?? null) : null,
    // The question, without the feedback marker that carried it ("[blocked] Which branch?" reads "Which branch?").
    waitingFor: waiting ? (String(m.waitingMessage || m.agentSummary || '').replace(/^\s*\[[a-z-]+\]\s*/i, '').slice(0, SUMMARY_MAX) || null) : null,
  };
}

/**
 * Working lanes derived from running loops, each carrying its latest heartbeat.
 * Sorted most-recently-active first.
 *
 * LIN-1588: each lane also carries its session's `credential` state, resolved
 * from an INJECTED `tokenId → verdict` index. The verdict itself is Beat 1's
 * (`lib/proxy-events.js`), computed by the route — this module stays pure,
 * network-free and `now`-injected, so no store read happens here.
 *
 * LIN-2905 (requirement iv): a wake resuming a session is a SECOND loop for
 * the same session, carrying the triggering child's own `issueIdentifier`
 * (LIN-2121) rather than the target's — left unfolded, it would surface as
 * its own mislabeled "Working now" lane. This resolves each loop's IDENTITY
 * SOURCE — a `kind:'wake'` loop with a `followUpTo` resolvable in the full
 * loop set resolves to that target loop; anything else is its own identity
 * source — then groups ACTIVE loops by identity-source `loopId`, so a wake
 * and the target it resumes always land in the SAME group and emit exactly
 * ONE lane (LIN-3986 extends the same fold to replies, see `foldParentOf`). Within a group, the FRESHEST member (by `loopLastActivityMs`)
 * is the liveness source — a partial substitution, never a full loop swap, so
 * a wake's live heartbeat/`lastActivityMs`/`sinceMs`/ticketWalk/parkedWait are
 * never lost. `task` always comes from the identity source (a plain stored
 * field, always resolvable when the identity source is present). `action`/
 * `credential` come from the identity source too, UNLESS it is itself NOT
 * ACTIVE (`isLoopActive`, covering terminal AND waiting/blocked/parked/
 * complete/error/queued alike) — an inactive loop's `agentAction`/
 * `agentTokenId` are its last values from BEFORE it stopped being active, so
 * substituting them would render a stale action/credential as live; in that
 * case they come from the liveness source's own (honest, typically absent)
 * fields instead. An unresolvable target (aged out / never present) falls
 * back to the loop's own fields.
 *
 * LIN-3977: membership is `isLaneMember` (a running loop, or a run that waits on a
 * person through either channel and is not superseded). Each lane also carries
 * `title` (the identity source's own title), `stage` (the fold-chain walk, see
 * `stageKindOf`) and `sessionId` (the session ledger's, see `sessionIdByLoop`).
 *
 * @param {Array<Object>} loops
 * @param {Object} [opts]
 * @param {Object<string, string>} [opts.credentialByToken={}] - tokenId → verdict
 * @param {Map<string, string>|null} [opts.sessionIdByLoop=null] - `${ws}::${loopId}` → sessionId
 * @param {Set<string>|null} [opts.superseded=null] - the merged superseded set; computed when omitted
 * @returns {Array<Object>}
 */
export function deriveLoopCandidates(loops, { credentialByToken = {}, sessionIdByLoop = null, superseded = null } = {}) {
  if (!Array.isArray(loops)) return [];

  const byLoopId = new Map();
  for (const lp of loops) {
    if (lp && lp.loopId != null) byLoopId.set(lp.loopId, lp);
  }

  const supersededSet = superseded || computeSupersededLoopIds(loops);
  const facts = issueFactsByTask(loops);

  const groups = new Map();
  for (const lp of loops) {
    if (!isLaneMember(lp, supersededSet) || !lp.issueIdentifier) continue;
    const key = identitySourceOf(lp, byLoopId).loopId ?? lp.loopId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(lp);
  }

  const candidates = [];
  for (const members of groups.values()) {
    // Liveness source: the freshest member supplies heartbeat/lastActivityMs/
    // sinceMs/ticketWalk/parkedWait (LIN-2243/LIN-2244 ownership) — a partial
    // substitution, never a full loop swap.
    let liveMember = members[0];
    let liveMs = loopLastActivityMs(liveMember);
    for (let i = 1; i < members.length; i++) {
      const ms = loopLastActivityMs(members[i]);
      if (ms > liveMs) { liveMember = members[i]; liveMs = ms; }
    }

    const identitySource = identitySourceOf(liveMember, byLoopId);
    // A stale (non-active) identity source (the ticket's own primary case: a
    // terminal OR waiting/blocked/parked target resumed by a wake) must never
    // donate action/credential — its agentAction/agentTokenId are snapshots
    // from BEFORE it stopped being active, so substituting them would render
    // a stale value as live (plan-review finding 10(d)). Keying on
    // `terminalStatus` alone missed every inactive-but-not-terminal case
    // (e.g. `waiting`/blocked on a human — the canonical case a wake
    // resumes, LIN-826) and let a parked target's last pre-park action leak
    // into a live lane (LIN-2905 review finding B1) — `isLoopActive` covers
    // the full inactive surface, not just the terminal-marker slice of it.
    // LIN-3986: a superseded anchor that is still blocked is the same case — a
    // reply answered it, so its pre-block action and credential must not be the
    // lane's. A superseded run with no waiting marker (a live wake's target) keeps
    // donating, as LIN-2905 pins.
    const identityIsStale = identitySource !== liveMember
      && (!isLoopActive(identitySource) || (supersededSet.has(identitySource.loopId) && runIsWaiting(identitySource)));
    const fieldSource = identityIsStale ? liveMember : identitySource;

    const dispatchedMs = toEpochMs(liveMember.dispatchedAt);
    const agentMs = toEpochMs(liveMember.agentTimestamp);

    const lane = {
      workspaceUrlKey: liveMember.workspaceUrlKey || null,
      workspaceName: liveMember.workspaceName || liveMember.workspaceUrlKey || null,
      task: identitySource.issueIdentifier,
      // LIN-3977: `title` names the same issue as `task`. LIN-4034: the identity
      // source's own title, else the first title of a loop for that SAME identifier
      // in the window (`issueFactsByTask`), never another identifier's. A wake that
      // carries no title takes its task's. `stage` is the fold-chain walk from the
      // live member (see `stageKindOf`), so an answered Plan reads "Plan" and a
      // woken Build reads "Build".
      title: identitySource.issueTitle || facts.get(taskKey(identitySource.workspaceUrlKey, identitySource.issueIdentifier))?.title || null,
      stage: stageLabel(stageKindOf(liveMember, byLoopId)),
      sessionId: sessionIdOf(identitySource, sessionIdByLoop),
      action: fieldSource.agentAction || fieldSource.stage || 'working',
      summary: String(liveMember.agentSummary || '').slice(0, SUMMARY_MAX),
      sinceMs: dispatchedMs ?? agentMs ?? 0,
      lastActivityMs: liveMs,
      heartbeat: latestHeartbeat(liveMember),
      // LIN-2243: a worker-lane's per-ticket walk (lib/session-telemetry.js),
      // so a lane's chip can show "ticket N of M so far" instead of one
      // identifier for the lane's whole life. null for a non-lane loop.
      ticketWalk: liveMember.telemetry?.ticketWalk || null,
      // LIN-2244: currently parked on a wait (LIN-4558: a child run, a sub-agent, a background task or a ScheduleWakeup CI
      // poll) — a THIRD lane state, distinct from both actively working and
      // blocked on a human. null when not currently parked.
      // LIN-4558: plus `childSessionId`, the run page of the first dispatched child
      // run the wait names (resolved through the same session index as `sessionId`),
      // so the child's own feed is one click from the lane. Sparse.
      parkedWait: parkedWaitForLane(liveMember, sessionIdByLoop),
      // LIN-1588: `label` is DISPLAY ONLY. Labels are shared across concurrent
      // sessions (every dispatch mints `dispatch-bootstrap`) and historical rows
      // keep `'exchanged'`, so it must never key, group or match anything — the
      // lane key stays `${workspaceUrlKey}::${task}`, untouched.
      credential: {
        state: resolveCredentialState(fieldSource.agentTokenId, credentialByToken),
        label: fieldSource.agentTokenLabel || null,
      },
      // LIN-3331 / LIN-3335: the task's kind-only `issueSource`, projected
      // SPARSELY (an unstamped/legacy loop adds no key, keeping the lane shape
      // byte-identical) so the client's task-page link can carry it.
      ...(liveMember.issueSource != null ? { issueSource: liveMember.issueSource } : {}),
      // LIN-4621: the rule's state of the lane's live member's step and run, sparse
      // (a loop read without its step adds no key, keeping the lane shape unchanged).
      ...stepFields(liveMember),
    };
    // LIN-3986: each member carries its own state, so the chooser can rank this
    // group against any other lane on its key. A superseded run is not waiting.
    candidates.push({
      origin: 'loop',
      lane,
      members: members.map(m => memberFacts(m, supersededSet)),
    });
  }
  candidates.sort((a, b) => b.lane.sinceMs - a.lane.sinceMs);
  return candidates;
}

/**
 * Working lanes derived from running loops, each carrying its latest heartbeat.
 * Sorted most-recently-active first. One lane per fold group; the choice between
 * lanes that share a key is `chooseLanes`'s (LIN-3986), not this function's.
 *
 * @param {Array<Object>} loops
 * @param {Object} [opts]
 * @param {Object<string, string>} [opts.credentialByToken={}] - tokenId → verdict
 * @returns {Array<Object>}
 */
export function deriveLoopLanes(loops, opts) {
  return deriveLoopCandidates(loops, opts).map(c => c.lane);
}

/**
 * Working lanes from the agent-status stream: one per workspace+task whose MOST
 * RECENT event is a `working` one. The fallback for a working task with no live
 * loop (e.g. older data). Sorted most-recently-active first.
 *
 * @param {Array<Object>} events - normalized status events (any order)
 * @returns {Array<Object>}
 */
export function deriveLanes(events) {
  const latestByKey = new Map();
  for (const ev of events) {
    if (!ev || !ev.task) continue;
    const key = `${ev.workspaceUrlKey}::${ev.task}`;
    const prev = latestByKey.get(key);
    if (!prev || ev.ts > prev.ts) latestByKey.set(key, ev);
  }
  const lanes = [];
  for (const ev of latestByKey.values()) {
    if (ev.kind !== 'working') continue;
    lanes.push({
      workspaceUrlKey: ev.workspaceUrlKey,
      workspaceName: ev.workspaceName,
      task: ev.task,
      action: ev.action,
      // LIN-3977: a status-only lane has no issue title, no run, and is never waiting.
      title: null,
      stage: ev.action ? stageLabel(ev.action) : null,
      sessionId: null,
      summary: ev.summary,
      sinceMs: ev.ts,
    });
  }
  lanes.sort((a, b) => b.sinceMs - a.sinceMs);
  return lanes;
}

/** LIN-3986: the rank a candidate's state takes in `chooseKeyLane` (lower wins). */
export const LANE_RANK = Object.freeze({ waiting: 0, working: 1, finished: 2 });

/**
 * LIN-3977: a candidate's members that are fresh under the same staleness test
 * `chooseKeyLane` ranks on. Shared so the waiting stamp (`chooseLanes`) and the
 * rule cannot judge freshness two ways. Without `now`, every member is fresh.
 *
 * @param {{members: Array<{lastActivityMs: number|null}>}} candidate
 * @param {{now?: number, staleMs?: number}} [opts]
 * @returns {Array<Object>}
 */
export function freshMembers(candidate, { now, staleMs = RECENT_ACTIVITY_MS } = {}) {
  return candidate.members.filter(m => !now || (m.lastActivityMs != null && (now - m.lastActivityMs) <= staleMs));
}

/**
 * LIN-3986: which lane a shared workspace::task key shows. One written rule,
 * applied in this order:
 *
 *   1. Key         one lane per `${workspaceUrlKey}::${task}`. A reply joins its
 *                  anchor's group (deriveLoopCandidates); nothing else merges.
 *   2. Stale       a member silent longer than `staleMs` is removed BEFORE the
 *                  choice (its own lastActivityMs, or sinceMs for a status-only
 *                  member), so a stale member never beats a fresh one. Applies
 *                  only when `now` is supplied, as the feed's stale filter always did.
 *   3. Superseded  a loop named by another loop's followUpTo is not waiting
 *                  (runIsWaiting). The group shows its freshest member, so the
 *                  answered run never shows in place of its reply.
 *   4. Rank        a candidate's state is its best fresh member's:
 *                    waiting  >  working  >  finished
 *                  Ties go to a loop lane over a status-only lane, then the most
 *                  recent activity, then the newer sinceMs, then input order.
 *
 * The loop-over-status tie-break sits ahead of recency, unlike the ticket's
 * listed order, on purpose: `deriveLanes` is the FALLBACK for a working task with
 * no live loop, and it carries no heartbeat, credential or ticketWalk. The agent's
 * own status row is normally newer than the loop's dispatch, so recency alone
 * would hand every running dispatch to its fallback.
 *
 * Finished and agent-status-waiting runs are not admitted as loop lanes today
 * (isLoopActive). They are ranked here so LIN-3977 can admit them without
 * re-deciding the choice.
 *
 * @param {Array<{origin: 'loop'|'status', lane: Object, members: Array<{state: string, lastActivityMs: number}>}>} candidates - one key
 * @param {{now?: number, staleMs?: number}} [opts]
 * @returns {Object|null} the winning lane, or null when every member is stale
 */
export function chooseKeyLane(candidates, { now, staleMs = RECENT_ACTIVITY_MS } = {}) {
  const ranked = [];
  for (const c of candidates) {
    const fresh = freshMembers(c, { now, staleMs });
    if (!fresh.length) continue;
    ranked.push({
      c,
      rank: Math.min(...fresh.map(m => LANE_RANK[m.state])),
      activity: c.lane.lastActivityMs ?? c.lane.sinceMs ?? 0,
    });
  }
  ranked.sort((a, b) =>
    a.rank - b.rank
    || (b.c.origin === 'loop') - (a.c.origin === 'loop')
    || b.activity - a.activity
    || (b.c.lane.sinceMs ?? 0) - (a.c.lane.sinceMs ?? 0));
  return ranked.length ? ranked[0].c.lane : null;
}

/**
 * LIN-3986: one lane per workspace+task key across loop and status candidates
 * (`chooseKeyLane` decides each key). Sorted most-recently-active first.
 *
 * @param {Array<Object>} candidates - loop candidates, then status candidates
 * @param {{now?: number, staleMs?: number}} [opts]
 * @returns {Array<Object>}
 */
export function chooseLanes(candidates, opts) {
  const byKey = new Map();
  for (const c of candidates) {
    const key = `${c.lane.workspaceUrlKey}::${c.lane.task}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(c);
  }
  const lanes = [];
  for (const group of byKey.values()) {
    const lane = chooseKeyLane(group, opts);
    if (!lane) continue;
    stampWaiting(group.find(c => c.lane === lane), lane, opts);
    lanes.push(lane);
  }
  return lanes.sort((a, b) => b.sinceMs - a.sinceMs);
}

/**
 * LIN-3977: stamp a chosen lane's waiting facts from its FRESH members only, so a
 * stale waiting member cannot make a lane read as waiting while a fresh working
 * member holds it (the S1 failure of verdict 994bbb5d, one layer up). The lane is
 * waiting exactly when its best fresh member is waiting (the rule's own step 4);
 * `waitingSince`/`waitingFor` come from the freshest fresh waiting member.
 *
 * @param {Object|undefined} candidate - the winning candidate (`c.lane === lane`)
 * @param {Object} lane - mutated: gains `waiting`, `waitingSince`, `waitingFor`
 * @param {{now?: number, staleMs?: number}} [opts]
 */
function stampWaiting(candidate, lane, opts) {
  const waitingNow = candidate ? freshMembers(candidate, opts).filter(m => m.state === 'waiting') : [];
  let best = null;
  for (const m of waitingNow) {
    if (!best || (m.lastActivityMs ?? 0) > (best.lastActivityMs ?? 0)) best = m;
  }
  lane.waiting = best != null;
  lane.waitingSince = best ? (best.waitingSince ?? null) : null;
  lane.waitingFor = best ? (best.waitingFor ?? null) : null;
}
/**
 * LIN-4621: per step id, the pickup times of its deliveries in the read, ascending, so a bar can end where the next
 * delivery of its step was picked up. Loops read without a step are not indexed.
 *
 * @param {Array<Object>} loops
 * @returns {Map<string, number[]>}
 */
function pickupsByStep(loops) {
  const out = new Map();
  for (const lp of loops) {
    const id = hasStep(lp) ? stepIdOf(lp) : null;
    if (id == null) continue;
    const ms = pickupMsOf(lp);
    if (ms == null) continue;
    if (!out.has(id)) out.set(id, []);
    out.get(id).push(ms);
  }
  for (const list of out.values()) list.sort((a, b) => a - b);
  return out;
}

/** When a delivery was picked up: its take (`takenAt`, the archive time), else its dispatch. */
const pickupMsOf = (lp) => toEpochMs(lp.takenAt) ?? toEpochMs(lp.dispatchedAt);

/**
 * LIN-4621: the colour (`outcomeKind`) of a bar of a loop read with its step: its STEP's state, never the row's.
 *  - An ended step: its outcome. done reads done (a skipped step stays the neutral `info`, as a skipped row always
 *    read); failed reads failed; stopped reads failed when an abort stopped it (red, as an `[aborted]` row always
 *    read) and the neutral `info` otherwise (closed with no outcome, or a quiet worker under an ended run).
 *  - A step that has not ended has no outcome yet, so every one of its bars, an earlier delivery's included, takes
 *    the colour of the state the step is in now: working or parked read working, waiting reads blocked. The decision
 *    (LIN-4621, beat 1's open point): one rule for every bar (its step's state), because the step is what a person
 *    reads and its deliveries are one piece of work; whether a bar is still going is said by `stillRunning` and the
 *    bar's end, never by its colour, and an earlier delivery is never drawn running (it ends at the next pickup). When
 *    the step ends, all its bars take its outcome together.
 *
 * @param {{state: string, status?: string|null}} step
 * @returns {'done'|'working'|'blocked'|'failed'|'info'}
 */
function stepColour(loop) {
  switch (loop.stepState) {
    case 'done': return loop.stepStatus === 'skipped' ? 'info' : 'done';
    case 'failed': return 'failed';
    case 'stopped': return loop.stepStatus === 'aborted' ? 'failed' : 'info';
    case 'waiting': return 'blocked';
    default: return 'working';
  }
}

/**
 * LIN-4621: a bar of a loop read with its step. It ends at the earliest of its own end (the delivery's own end
 * marker, a time: `rowLoopEnd`), its step's end (`stepCompletedAt`) and the next delivery of its step being picked
 * up. With none of the three:
 *  - an ended step (stopped with no end time) ends the bar at the step's last activity, not running;
 *  - an unfinished step's newest delivery, active within `staleMs` (`isRecentlyActive`, the one clock), is open and
 *    running; quiet, it ends at the step's last activity and reads stale (`'unknown'`), since nothing says it ended.
 * So a finished run draws nothing running and no stale tail: every step of it has ended (lib/step-state.js
 * `deriveRunState` shows a quiet unfinished worker under an ended run as stopped).
 *
 * @returns {{end: number|null, stillRunning: boolean|'unknown', outcomeKind: string}}
 */
function stepBar(lp, { now, staleMs, pickups }) {
  const ownEnd = toEpochMs(rowLoopEnd(lp).completedAt);
  const stepEnd = toEpochMs(lp.stepCompletedAt);
  const taken = pickupMsOf(lp);
  const later = (pickups.get(stepIdOf(lp)) || []).find(ms => taken != null && ms > taken);
  const ends = [ownEnd, stepEnd, later].filter(ms => ms != null);
  const outcomeKind = stepColour(lp);
  if (ends.length) return { end: Math.min(...ends), stillRunning: false, outcomeKind };
  const last = loopLastActivityMs(lp);
  if (isEndedState(lp.stepState)) return { end: last, stillRunning: false, outcomeKind };
  if (isRecentlyActive({ state: lp.stepState, lastActivityAt: lp.stepLastActivityAt }, { now, windowMs: staleMs })) {
    return { end: null, stillRunning: true, outcomeKind };
  }
  return { end: last, stillRunning: 'unknown', outcomeKind };
}

/**
 * A bar of a loop read WITHOUT its step (a caller that has not moved onto the step-state rule, and tests that build
 * bare loops): the per-row answer it always had, from the row's own end (`rowLoopEnd`) and `isFreshlyActive` (whose
 * per-row branch is `rowLoopIsRunning`, lib/run-loop-state.js). Unchanged by LIN-4621. Bar end (F1): terminal
 * completion when present; otherwise freshness decides open-ended vs. stale. Never `resolvedAt`/`takenAt` — those are
 * the claim time (lib/pipeline-loops.js), so a bar ending there would end where the work STARTED.
 *
 * @returns {{end: number|null, stillRunning: boolean|'unknown', outcomeKind: string}}
 */
function rowBar(lp, { now, staleMs }) {
  const own = rowLoopEnd(lp);
  const completedMs = toEpochMs(own.completedAt);
  const outcomeKind = own.status ? statusToKind(own.status) : 'working';
  if (completedMs != null) return { end: completedMs, stillRunning: false, outcomeKind };
  if (isFreshlyActive(lp, now, staleMs)) return { end: null, stillRunning: true, outcomeKind };
  return { end: loopLastActivityMs(lp), stillRunning: 'unknown', outcomeKind };
}

/**
 * Derive the swimlane-timeline's flat run list from the same loops the feed
 * already loads — the last 24h of dispatch runs, as bars a client can lay out
 * on a time axis. Read-only, no new store/query (LIN-1436's ambient-view
 * discipline extends here).
 *
 * Each run's own [`start`, `end`] window decides inclusion — NOT merely
 * `dispatchedAt` within the window — so a still-running (or stale-running) row
 * whose dispatch predates the window by hours still surfaces as long as its
 * activity does. `staleMs` is the SAME knob the caller uses to drop stale
 * lanes (`buildConsoleFeed`'s `laneStaleMs`, the one 15-minute clock), so
 * lane-dropping and timeline freshness cannot drift apart into two answers for
 * "is this still going".
 *
 * LIN-4621: a loop read with its step draws its step's bar (`stepBar`: ends, colour
 * and running from the step-state rule) and carries `stepState` / `runState`; a
 * loop read without one draws the bar it always drew (`rowBar`).
 *
 * @param {Array<Object>} loops - lean loops (any state — not just active/running)
 * @param {{now: number, staleMs?: number}} opts
 * @returns {{runs: Array<Object>, truncated: boolean, totalInWindow: number}}
 */
export function buildTimeline(loops, { now, staleMs = RECENT_ACTIVITY_MS, sessionIds = null } = {}) {
  if (!Array.isArray(loops) || !now) return { runs: [], truncated: false, totalInWindow: 0 };
  const windowStart = now - TIMELINE_WINDOW_MS;
  const runs = [];
  const facts = issueFactsByTask(loops);
  const pickups = pickupsByStep(loops);

  for (const lp of loops) {
    if (!lp || !lp.issueIdentifier) continue;

    const { end, stillRunning, outcomeKind } = hasStep(lp) ? stepBar(lp, { now, staleMs, pickups }) : rowBar(lp, { now, staleMs });
    // Window-overlap filter (F1 + M5): a stale or ended bar is windowed on its
    // own end, NOT on `now` — otherwise `now >= now - 24h` is always true and
    // every stale row would leak into the panel regardless of age.
    const windowEndMs = end ?? now;
    if (windowEndMs < windowStart) continue;

    const dispatchedMs = toEpochMs(lp.dispatchedAt);
    // M5 — clip, never drop: dropping a run that started before the window
    // would hide exactly the "ran long" case the original feedback names.
    const clippedStart = dispatchedMs != null && dispatchedMs < windowStart;
    const start = clippedStart ? windowStart : dispatchedMs;

    runs.push({
      id: lp.loopId,
      issueIdentifier: lp.issueIdentifier,
      kind: lp.kind || null,
      promptName: lp.promptName || null,
      // LIN-3977: the plain stage word for the bar; the raw kind stays on `kind`.
      stage: stageLabel(lp.kind || lp.promptName || null),
      outcomeKind,
      start,
      end,
      stillRunning,
      clippedStart,
      // Precedence for packTimelineRows' grouping: durable session-group id →
      // legacy session id → lineage id → the run's own loopId (singleton).
      groupKey: lp.sessionGroupId || lp.sessionId || lp.lineageId || lp.loopId,
      // LIN-3977: the run's id from the session ledger; the run link is built from it.
      sessionId: sessionIdOf(lp, sessionIds),
      followUpTo: lp.followUpTo || null,
      workspaceUrlKey: lp.workspaceUrlKey || null,
      // LIN-2243: carried so the timeline bar can annotate its label/tooltip
      // with ticket-transition progress instead of one static identifier for
      // the run's whole life. null for a non-lane run.
      ticketWalk: lp.telemetry?.ticketWalk || null,
      // LIN-4034: the run's task title, the run's own else a same-identifier loop's in the window.
      // `issueSource` is sparse, as on lanes, so the bar's task link names its own provider kind.
      title: lp.issueTitle || taskFactsOf(lp, facts)?.title || null,
      ...issueSourceField(lp.issueSource ?? taskFactsOf(lp, facts)?.issueSource),
      // LIN-4621: the step and run state, sparse (a loop read without its step adds no key).
      ...stepFields(lp),
    });
  }

  runs.sort((a, b) => (b.start || 0) - (a.start || 0));
  const totalInWindow = runs.length;
  const truncated = totalInWindow > TIMELINE_RUN_CAP;
  return { runs: truncated ? runs.slice(0, TIMELINE_RUN_CAP) : runs, truncated, totalInWindow };
}

/**
 * Pack a flat timeline run list into non-overlapping display rows via a
 * two-level pack (LIN-1908 Phase A — dense-row packing) — the interval-
 * scheduling problem `lib/swim-lanes.js` does NOT solve (that module lanes
 * ISSUES by dependency graph, not runs by time overlap).
 *
 * **Level 1 — intra-group pack, unchanged.** Runs are grouped by
 * `groupKeyOf(run)` (default: `run.groupKey`, itself `sessionGroupId →
 * sessionId → lineageId → singleton`, set by `buildTimeline`), then each
 * group's own runs are greedily packed into the fewest rows such that no two
 * runs in the same row overlap — an open-ended run (`end: null`, still
 * running) occupies its row through the end of the window, so nothing else
 * in that group can share the row after it. This keeps a session lineage's
 * successive runs on one row, reading as a horizontal train.
 *
 * **Level 2 — cross-group pack.** Each row produced by level 1 becomes a
 * placeable "group-row" unit (`{runs, start, end}`; `end` is `Infinity` if
 * its last-placed run is open-ended), and ALL units — from every group — are
 * first-fit into the final display rows, sorted by `start` **ascending**
 * before the pass (deliberately NOT most-recently-active-first: first-fit
 * interval packing is order-dependent, and descending-start order makes the
 * admission test below essentially never pass, turning the fix into a
 * no-op). A unit is admitted into an existing display row only when it
 * starts at least `TIMELINE_ROW_BUFFER_MS` past that row's current end — a
 * TIME-expressed buffer (not pixels), so two group-rows sharing a display
 * row can never visually merge at any zoom, and row assignment stays
 * server-side, pure, and independent of the client's current view window.
 * This is what collapses many single-run groups onto a handful of shared
 * rows instead of one row each, while a lineage's own group-row is never
 * split across display rows. Display-row order is therefore first-fit
 * creation order (ascending-start-driven), not most-recently-active-first —
 * "a row" no longer means "one session lineage", it means "a set of
 * group-rows that do not overlap in time, plus a buffer".
 *
 * A run whose `followUpTo` points at another run present in THIS list gets a
 * connector edge `{fromId, toId}` (predecessor → this run), derived
 * pre-grouping and unaffected by either packing level. A `followUpTo`
 * pointing outside the list (the predecessor aged out of the 24h window, or
 * resolves to a folded `kind:'wake'` run with no bar of its own — LIN-2905)
 * instead sets `connectorTruncated: true` on the run itself, so the client can
 * still indicate "continues from an earlier run" with no from-node to draw
 * the edge from.
 *
 * LIN-2905: a `kind:'wake'` run never gets a row/bar of its own — it is
 * folded into the target run it resumes (`followUpTo`, exact and
 * nesting-independent — a wake's `followUpTo` always equals its target's own
 * `id`) as a `wakeMarkers[]` entry, so a chatty coordinator's hundred wake
 * dispatches don't flood the timeline with their own bars. A wake whose
 * target isn't present in `runs` (aged out of the 24h window, or dropped by
 * `TIMELINE_RUN_CAP`) is dropped outright — no marker, no bar, no orphan
 * `connectorTruncated` row.
 *
 * @param {Array<Object>} runs - buildTimeline's flat run list
 * @param {{groupKeyOf?: (run: Object) => string}} [opts]
 * @returns {{rows: Array<Array<Object>>, connectors: Array<{fromId: string, toId: string}>}}
 */
export function packTimelineRows(runs, { groupKeyOf = (r) => r.groupKey } = {}) {
  if (!Array.isArray(runs) || !runs.length) return { rows: [], connectors: [] };

  const byId = new Map(runs.map(r => [r.id, r]));
  const connectors = [];

  // LIN-2905 (i)/(ii): accumulate wake markers into a plain id-keyed map
  // BEFORE the decorate pass, keyed by TARGET id — never a write through
  // byId's references to buildTimeline's own run objects (that would mutate
  // the caller's input). A wake run itself never enters `nonWakeRuns`/
  // `groups`/the pack pipeline, so it produces no row of its own; an
  // unresolvable target (aged out of the window or truncated by
  // TIMELINE_RUN_CAP — byId.has() is false identically for both) drops the
  // wake outright.
  //
  // L4 (implementation review, LIN-2905): a THIRD, undocumented-until-now
  // drop path exists — a wake whose `followUpTo` resolves to ANOTHER wake
  // (itself already folded away here) passes `byId.has()` (byId is built
  // from the full, unfiltered `runs` list, wakes included) and accumulates a
  // marker keyed to that other wake's id. But only `nonWakeRuns` ever get
  // decorated with `wakeMarkers` below, so a marker keyed to a wake's own id
  // is never attached to anything and is silently dropped. This is
  // intentional, not a bug to chase: `dispatch-wake.js:4d45e0ec` (LIN-901)
  // already guarantees a wake can never itself beget a wake, so this path is
  // unreachable in practice — but "convention says it cannot happen" is the
  // same reachability argument F3 rejected for its own sibling case, so it
  // is pinned by a regression test (not silently relied upon) rather than
  // folded onto the root target.
  const wakeMarkersByTargetId = new Map();
  const nonWakeRuns = [];
  for (const r of runs) {
    if (r.kind !== 'wake') { nonWakeRuns.push(r); continue; }
    if (r.followUpTo && byId.has(r.followUpTo)) {
      if (!wakeMarkersByTargetId.has(r.followUpTo)) wakeMarkersByTargetId.set(r.followUpTo, []);
      wakeMarkersByTargetId.get(r.followUpTo).push({
        id: r.id,
        at: r.start,
        issueIdentifier: r.issueIdentifier,
        // F1 (plan-review pass 2): carry the folded wake's own outcome/
        // liveness so a wake that's still running (or ended non-done) can
        // render distinctly from a quiet, successful one instead of
        // disappearing into an indistinguishable tick.
        outcomeKind: r.outcomeKind,
        stillRunning: r.stillRunning,
        // LIN-4621: the folded wake's step and run state, sparse like the bar's.
        ...(r.stepState !== undefined ? { stepState: r.stepState, runState: r.runState } : {}),
      });
    }
  }

  // Decorate once, up front, so every emitted run carries `connectorTruncated`
  // (never leaving it absent-when-false) AND its own `wakeMarkers`/
  // `wakeCount`, without mutating the input runs. Only non-wake runs are
  // decorated/grouped/packed — unaffected for every non-wake run, satisfying
  // (iii) by construction, since no non-wake run carries `kind: 'wake'`.
  const decorated = nonWakeRuns.map(r => {
    const wakeMarkers = wakeMarkersByTargetId.get(r.id) || [];
    const base = { ...r, wakeMarkers, wakeCount: wakeMarkers.length };
    // F3 (plan-review pass 2): a non-wake run's followUpTo can resolve to a
    // run that WAS a wake — that wake was just folded away above and has no
    // bar of its own, so there's nothing to connect to. Treat it the same as
    // an out-of-window/truncated target: no connector, marked truncated.
    const target = r.followUpTo ? byId.get(r.followUpTo) : null;
    if (target && target.kind !== 'wake') {
      connectors.push({ fromId: r.followUpTo, toId: r.id });
      return { ...base, connectorTruncated: false };
    }
    return { ...base, connectorTruncated: !!r.followUpTo };
  });

  const groups = new Map();
  for (const r of decorated) {
    const key = groupKeyOf(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  // Level 1 — intra-group pack, unchanged: each group's own runs, greedily
  // packed into the fewest rows with no in-row overlap. Iteration order over
  // `groups` doesn't matter here — each group is packed independently, and
  // the units it produces are re-ordered by start before level 2 anyway.
  const groupRowUnits = [];
  for (const groupRuns of groups.values()) {
    const sorted = [...groupRuns].sort((a, b) => (a.start || 0) - (b.start || 0));
    const groupRows = [];
    const rowEnds = []; // parallel to groupRows: each row's last-placed run end (Infinity = open-ended)
    for (const run of sorted) {
      const runEnd = run.end == null ? Infinity : run.end;
      let placed = false;
      for (let i = 0; i < groupRows.length; i++) {
        if ((run.start || 0) >= rowEnds[i]) {
          groupRows[i].push(run);
          rowEnds[i] = runEnd;
          placed = true;
          break;
        }
      }
      if (!placed) {
        groupRows.push([run]);
        rowEnds.push(runEnd);
      }
    }
    for (let i = 0; i < groupRows.length; i++) {
      groupRowUnits.push({ runs: groupRows[i], start: groupRows[i][0].start || 0, end: rowEnds[i] });
    }
  }

  // Level 2 — cross-group pack: first-fit every group-row unit, from every
  // group, into shared display rows, sorted ascending by start.
  groupRowUnits.sort((a, b) => a.start - b.start);
  const rows = [];
  const displayRowEnds = []; // parallel to rows: each display row's current end (Infinity = open-ended)
  for (const unit of groupRowUnits) {
    let placed = false;
    for (let i = 0; i < rows.length; i++) {
      if (unit.start >= displayRowEnds[i] + TIMELINE_ROW_BUFFER_MS) {
        rows[i].push(...unit.runs);
        displayRowEnds[i] = unit.end;
        placed = true;
        break;
      }
    }
    if (!placed) {
      rows.push([...unit.runs]);
      displayRowEnds.push(unit.end);
    }
  }

  return { rows, connectors };
}

/**
 * Event-arrival counts bucketed over the recent window, oldest→newest, for the
 * tempo sparkline. Bucket boundaries are upper-inclusive: an event exactly on a
 * boundary falls into the older adjacent bucket (a one-bar cosmetic shift at
 * exact-millisecond timestamps only). `ev.ts === now` lands in the newest
 * bucket; events at/older than the window start, or in the future, are ignored.
 *
 * @param {Array<{ts:number}>} ticks - anything with a numeric `ts` (events + heartbeats)
 * @param {{now: number, bucketMs?: number, buckets?: number}} opts
 * @returns {number[]} length === buckets
 */
export function bucketTempo(ticks, { now, bucketMs = DEFAULT_TEMPO_BUCKET_MS, buckets = DEFAULT_TEMPO_BUCKETS } = {}) {
  const out = new Array(buckets).fill(0);
  const windowStart = now - buckets * bucketMs;
  for (const t of ticks) {
    if (!t || t.ts <= windowStart || t.ts > now) continue;
    let idx = buckets - 1 - Math.floor((now - t.ts) / bucketMs);
    if (idx < 0) idx = 0;
    if (idx > buckets - 1) idx = buckets - 1;
    out[idx] += 1;
  }
  return out;
}

/**
 * Heartbeat-only density over a short, fine-grained window for the flowing
 * activity strip. Returns absolute-time anchors ({ endTs, bucketMs }) so the
 * client can map each bucket to an x-position and scroll it in real time.
 * Heartbeats only — discrete events are drawn as blips from `events`.
 *
 * Alongside the beat-count `buckets[]` (unchanged: `+= 1` per beat, the raw
 * data-rate signal), `load[]` accumulates each beat's own magnitude — `toolCount`
 * falling back to `total` — so the client can render how much work a beat
 * represents, not just that one landed. Same length/anchors as `buckets[]`,
 * purely additive: no existing consumer of `buckets[]` is affected.
 *
 * @param {Array<Object>} loops - lean loops with telemetry.metrics[]
 * @param {{now: number, windowMs?: number, bucketMs?: number}} opts
 * @returns {{bucketMs: number, endTs: number, buckets: number[], load: number[]}}
 */
export function buildPulse(loops, { now, windowMs = DEFAULT_PULSE_WINDOW_MS, bucketMs = DEFAULT_PULSE_BUCKET_MS } = {}) {
  const count = Math.max(1, Math.round(windowMs / bucketMs));
  // Anchor the grid to an absolute, bucket-aligned instant rather than the raw
  // response time `now` — otherwise latency variance between polls shifts the
  // grid's phase and the SAME fixed heartbeat re-quantises into a different
  // bucket every poll (LIN-1505: the dominant cause of the strip's jerk,
  // measured up to 9.67 css-px in one frame). The admission window below still
  // uses `now` itself, so a beat only becomes visible once actually observed.
  const gridEnd = Math.floor(now / bucketMs) * bucketMs;
  const buckets = new Array(count).fill(0);
  const load = new Array(count).fill(0);
  const start = gridEnd - count * bucketMs;
  for (const lp of Array.isArray(loops) ? loops : []) {
    const ms = lp && lp.telemetry && Array.isArray(lp.telemetry.metrics) ? lp.telemetry.metrics : null;
    if (!ms) continue;
    for (const m of ms) {
      const t = toEpochMs(m && m.timestamp);
      if (t == null || t <= start || t > now) continue;
      let idx = count - 1 - Math.floor((gridEnd - t) / bucketMs);
      if (idx < 0) idx = 0;
      if (idx > count - 1) idx = count - 1;
      buckets[idx] += 1;
      const magnitude = m && m.toolCount != null ? m.toolCount : (m && m.total != null ? m.total : 0);
      load[idx] += magnitude;
    }
  }
  // `endTs` must switch to the quantised anchor together with the binning
  // above — otherwise the client's tsCenter math still positions buckets
  // against the old jittery raw-`now` anchor, silently reintroducing the jerk
  // visually even though the bins themselves are now stable.
  return { bucketMs, endTs: gridEnd, buckets, load };
}

/**
 * Slice a newest-first event list into a page, optionally starting strictly
 * older than a `before` cursor (the previous page's oldest ts). Powers the
 * "view more" affordance.
 *
 * @param {Array<Object>} events - newest-first
 * @param {{before?: number|null, pageSize?: number}} opts
 * @returns {{page: Array<Object>, hasMore: boolean, oldestTs: number|null}}
 */
export function pageEvents(events, { before = null, pageSize = DEFAULT_PAGE_SIZE } = {}) {
  const pool = before != null ? events.filter(e => e.ts < before) : events;
  const page = pool.slice(0, pageSize);
  const hasMore = pool.length > page.length;
  const oldestTs = page.length ? page[page.length - 1].ts : null;
  return { page, hasMore, oldestTs };
}

/**
 * LIN-3977 (S-B3): the moments a loop records about itself, as stream rows. Built
 * from loop facts only (no store read): `takenAt` (history rows only: a started
 * run), its end (finished / failed / stopped), and a waiting-on-you moment. The
 * end is its step's (LIN-4621: `stepEndMoment`, once per step, on its newest
 * delivery) for a loop read with its step, and its row's own (`rowLoopEnd`,
 * lib/run-loop-state.js) for one read without. The waiting moment is gated by `runIsWaiting`, the
 * marker channel and the superseded set, and reads `wakeAt` only inside that gate
 * (W1): `wakeAt` is the last wake event of ANY marker, so an ungated read would
 * announce "waiting on you" at every finish, failure and abort.
 *
 * @param {Array<Object>} loops
 * @param {{sinceMs?: number, superseded: Set<string>, sessionIdByLoop?: Map|null, byLoopId: Map}} opts
 * @returns {Array<Object>}
 */
export function deriveLoopEvents(loops, { sinceMs = -Infinity, superseded, sessionIdByLoop = null, byLoopId }) {
  const out = [];
  const speakers = stepSpeakers(loops);
  for (const lp of loops) {
    if (!lp || lp.loopId == null) continue;
    const stage = stageLabel(stageKindOf(lp, byLoopId));
    const base = {
      loopId: String(lp.loopId),
      workspaceUrlKey: lp.workspaceUrlKey || null,
      workspaceName: lp.workspaceName || lp.workspaceUrlKey || null,
      task: lp.issueIdentifier || null,
      sessionId: sessionIdOf(lp, sessionIdByLoop),
      derived: true,
      ...stepFields(lp),
    };
    const push = (moment, kind, ts, summary) => {
      if (ts == null || ts < sinceMs) return;
      out.push({
        ...base,
        id: `d:${lp.loopId}:${moment}`,
        kind,
        moment,
        ts,
        iso: new Date(ts).toISOString(),
        action: stage,
        actionWord: stage,
        status: null,
        summary,
        url: null,
      });
    };
    push('started', 'working', toEpochMs(lp.takenAt), `${stage} started`);
    if (hasStep(lp)) {
      // LIN-4621: the step's state decides, not the row's markers. Its end is one moment, on the
      // delivery that speaks for the step; a row whose own end the step has since moved past (a
      // rework taken after its [done]) announces no end. Waiting is the step's, at this row's wait.
      const end = speakers.has(lp) ? stepEndMoment(lp) : null;
      if (end) push(end.moment, end.kind, end.ms, `${stage} ${end.word}`);
      if (lp.stepState === 'waiting' && runIsWaiting(lp, superseded)) push('waiting', 'blocked', toEpochMs(lp.wakeAt), `${stage} is waiting on you`);
      continue;
    }
    // A loop read without its step: its row's own end (`rowLoopEnd`, the per-row rule kept in lib/run-loop-state.js).
    const own = rowLoopEnd(lp);
    const doneMs = toEpochMs(own.completedAt);
    if (own.status === 'done' || own.status === 'complete') push('finished', 'done', doneMs, `${stage} finished`);
    else if (own.status === 'failed') push('failed', 'failed', doneMs, `${stage} failed`);
    else if (own.status === 'aborted') push('stopped', 'failed', doneMs, `${stage} stopped`);
    if (runIsWaiting(lp, superseded)) push('waiting', 'blocked', toEpochMs(lp.wakeAt), `${stage} is waiting on you`);
  }
  return out;
}

/**
 * LIN-3977: the ONE event pool, shared by the live poll and the history page, so
 * a row cannot exist in one and not the other (verdict N1). Status rows, evidence
 * and derived loop moments, with a status row FOLDED into the derived moment it
 * describes: the same run, the same kind, within `FOLD_SKEW_MS`, exact run match
 * first and the same task second. The merged row keeps the derived id and time,
 * and the status row's own summary. Not sliced and not cursor-filtered: callers
 * do that (`pageEvents`) after this, so both paths fold the same way.
 *
 * @param {{statusItems?: Array, loops?: Array, derivedSinceMs?: number,
 *   superseded: Set<string>, sessionIdByLoop?: Map|null}} input
 * @returns {{events: Array<Object>, statusEvents: Array<Object>, counts: {evidence: number, derived: number, folded: number}}}
 */
export function buildConsoleEvents({ statusItems = [], loops = [], derivedSinceMs = -Infinity, superseded, sessionIdByLoop = null }) {
  const byLoopId = new Map();
  for (const lp of loops) if (lp && lp.loopId != null) byLoopId.set(lp.loopId, lp);
  // LIN-4034: every kind of event carries its task's title and issueSource, from this window's loops.
  // It is applied before the fold, so a folded row keeps the facts of the moment it is folded into.
  const facts = issueFactsByTask(loops);
  const withIssueFacts = (ev) => {
    const fact = ev.task ? facts.get(taskKey(ev.workspaceUrlKey, ev.task)) : null;
    return { ...ev, title: fact?.title || null, ...issueSourceField(fact?.issueSource) };
  };

  const statusEvents = statusItems.map(normalizeStatusEvent).filter(Boolean).map(ev => withIssueFacts({
    ...ev,
    sessionId: sessionIdOf({ workspaceUrlKey: ev.workspaceUrlKey, loopId: ev.loopId }, sessionIdByLoop),
  }));
  const evidenceEvents = normalizeEvidenceEvents(loops).map(ev => withIssueFacts({
    ...ev,
    sessionId: sessionIdOf({ workspaceUrlKey: ev.workspaceUrlKey, loopId: ev.loopId }, sessionIdByLoop),
  }));
  const derived = deriveLoopEvents(loops, { sinceMs: derivedSinceMs, superseded, sessionIdByLoop, byLoopId }).map(withIssueFacts);

  const folded = new Set();
  const eligible = (s, d) => !folded.has(s.id) && s.kind === d.kind && Math.abs(s.ts - d.ts) <= FOLD_SKEW_MS;
  const sameRun = (s, d) => s.loopId != null && s.loopId === d.loopId;
  // LIN-3977: the fallback is the row the run's OWN record matched (its agentTimestamp,
  // agentAction and agentSummary come from _matchAgentStatusToLoop, the rule the run page
  // uses), not "same task within a window": two runs of one task that end close together
  // must not take each other's row.
  const ownedBy = (s, lp) => lp != null
    && s.ts === toEpochMs(lp.agentTimestamp)
    && s.action === (lp.agentAction || null)
    && s.summary === String(lp.agentSummary || '').slice(0, SUMMARY_MAX);
  for (const d of derived) {
    const hit = statusEvents.find(s => sameRun(s, d) && eligible(s, d))
      || statusEvents.find(s => ownedBy(s, byLoopId.get(d.loopId)) && eligible(s, d));
    if (!hit) continue;
    folded.add(hit.id);
    d.foldedFrom = hit.id;   // LIN-4035: lets the client see this row replaces a status row it already counted
    d.summary = hit.summary || d.summary;
  }

  const rest = statusEvents.filter(s => !folded.has(s.id));
  const events = [...rest, ...evidenceEvents, ...derived].sort((a, b) => b.ts - a.ts);
  return {
    events,
    statusEvents,
    counts: { evidence: evidenceEvents.length, derived: derived.length, folded: folded.size },
  };
}

/**
 * LIN-3977 (the dot's "now"): how many tasks have a failed or stopped run as their
 * LATEST run in the 24 h window and nothing on their key now. A later run, working
 * or waiting, clears it; so does a lane on the key. Failures earlier in the window
 * are the stream's and the timeline's, not the dot's.
 *
 * @param {Array<Object>} loops
 * @param {Array<Object>} lanes - the chosen lanes
 * @param {number} now
 * @returns {number}
 */
export function countFailedNow(loops, lanes, now) {
  const laneKeys = new Set(lanes.map(l => `${l.workspaceUrlKey}::${l.task}`));
  const latest = new Map();
  for (const lp of loops) {
    if (!lp || !lp.issueIdentifier) continue;
    if (loopLastActivityMs(lp) < now - TIMELINE_WINDOW_MS) continue;
    const key = `${lp.workspaceUrlKey}::${lp.issueIdentifier}`;
    const ms = toEpochMs(lp.dispatchedAt) ?? 0;
    const prev = latest.get(key);
    if (!prev || ms > prev.ms) latest.set(key, { ms, lp });
  }
  let n = 0;
  for (const [key, { lp }] of latest) {
    if (laneKeys.has(key)) continue;
    // LIN-4621: a loop read with its step reads its step's word (failed, or stopped by an abort).
    const word = hasStep(lp) ? lp.stepStatus : rowLoopEnd(lp).status;
    if (word === 'failed' || word === 'aborted') n += 1;
  }
  return n;
}

/**
 * LIN-4621 (finding-0bb4ce00): whether a status-only lane (`deriveLanes`, the fallback for a task no loop answers for)
 * is answered by the step-state rule instead, so it adds no lane. True when either:
 *  - its task already has a loop candidate (`deriveLoopCandidates`) read with its step (the lane carries `stepState`):
 *    an unfinished step of the task decides the lane, including dropping it when the step goes quiet on the one clock,
 *    so a status row cannot bring it back; or
 *  - its "working" event (`lane.sinceMs`) is not newer than the end of the task's latest ended step read with its
 *    step: that "working" belongs to a run that has since finished, and a finished run shows no lane.
 * A status event posted AFTER the task's last run ended (a fresh agent-status session on a task dispatched days ago,
 * inside the read horizon) is newer than every end, so its lane shows, as it did before LIN-4621.
 *
 * A step's end is its `completedAt`; a step that ended with no end time (stopped: closed, or a quiet worker under an
 * ended run) ends at its last activity, the moment `stepBar` ends its bar at. The latest end across the task's ended
 * steps is used rather than only its newest delivery's, so a newer delivery that has not been picked up (queued) does
 * not reopen a status row its task's finished run already answered. A loop read WITHOUT its step (bare loops, as the
 * older tests build) rules nothing here: its candidate and a status lane are chosen between by `chooseKeyLane`, as
 * before LIN-4621.
 *
 * @param {Array<Object>} loops
 * @param {Array<{lane: Object}>} loopCandidates
 * @returns {(lane: Object) => boolean}
 */
function statusLaneRuledByStep(loops, loopCandidates) {
  const keyOf = (ws, task) => `${ws}::${task}`;
  const withCandidate = new Set(loopCandidates.filter(c => c.lane.stepState != null).map(c => keyOf(c.lane.workspaceUrlKey, c.lane.task)));
  const lastEnd = new Map();
  for (const lp of loops) {
    if (!hasStep(lp) || !isEndedState(lp.stepState)) continue;
    const end = toEpochMs(lp.stepCompletedAt) ?? toEpochMs(lp.stepLastActivityAt);
    if (end == null) continue;
    const key = keyOf(lp.workspaceUrlKey, lp.issueIdentifier);
    if (!lastEnd.has(key) || end > lastEnd.get(key)) lastEnd.set(key, end);
  }
  return (lane) => {
    const key = keyOf(lane.workspaceUrlKey, lane.task);
    if (withCandidate.has(key)) return true;
    return lastEnd.has(key) && lane.sinceMs <= lastEnd.get(key);
  };
}

/**
 * Build the whole console feed. Pure and tolerant.
 *
 * @param {Array<Object>|{statusItems: Array<Object>, loops: Array<Object>}} input
 *   Either a bare status-item array (back-compat; no loops) or `{ statusItems, loops }`.
 * @param {Object} [opts]
 * @param {number} opts.now - epoch ms "now" (required for a meaningful tempo)
 * @param {number} [opts.pageSize=DEFAULT_PAGE_SIZE] - events per page (alias: maxEvents)
 * @param {number|null} [opts.before=null] - cursor: only events strictly older than this
 * @param {number} [opts.tempoBucketMs]
 * @param {number} [opts.tempoBuckets]
 * @param {boolean} [opts.sourceHasMore=false] - LIN-1494: the caller's stores
 *   truncated their reads (per-workspace row cap), so older rows exist beyond
 *   the pool this feed was built from. ORed into `hasMore` — deriving it from
 *   the already-truncated pool alone is what dead-ended "view earlier
 *   activity" while older events still existed. Only honest when the caller's
 *   cursor can genuinely advance past the cap (the store's `until` pushdown);
 *   without that, hasMore=true loops on empty pages.
 * @param {number|null} [opts.sourceTotal=null] - LIN-1494: the stores' exact
 *   pre-slice status-entry count (Σ per-workspace `total`). When supplied,
 *   `summary.total` = sourceTotal + the evidence events materialised here;
 *   omitted, it falls back to the pool length (back-compat, incl. the
 *   bare-array input form).
 * @param {Object<string, string>} [opts.credentialByToken={}] - LIN-1588: the
 *   route-resolved `tokenId → verdict` index (Beat 1's verdict, read at the
 *   route). Omitted, every loop lane resolves to `unknown` — never a false `ok`
 *   — and the rest of the feed is byte-unchanged.
 * @param {number} [opts.pulseWindowMs=DEFAULT_PULSE_WINDOW_MS] - LIN-1505
 *   Phase C: the flowing strip's span. Bucket COUNT stays fixed
 *   (PULSE_BUCKET_COUNT) at every span — only `bucketMs` is derived from it —
 *   so the payload size never changes and no extra store read is needed (the
 *   loops read already carries up to 24h). Callers should snap this to
 *   `PULSE_SPAN_RUNGS_MS` via `snapPulseWindowMs` first; passed through as-is
 *   otherwise.
 * @returns {{events, lanes, tempo, summary, hasMore, oldestTs}}
 */
export function buildConsoleFeed(input, opts = {}) {
  const {
    now = 0,
    before = null,
    tempoBucketMs = DEFAULT_TEMPO_BUCKET_MS,
    tempoBuckets = DEFAULT_TEMPO_BUCKETS,
    laneStaleMs = RECENT_ACTIVITY_MS,
    sourceHasMore = false,
    sourceTotal = null,
    pulseWindowMs = DEFAULT_PULSE_WINDOW_MS,
    credentialByToken = {},
    sessionIdByLoop = null,
    superseded = null,
    derivedSinceMs = now - TIMELINE_WINDOW_MS,
  } = opts;
  const pageSize = opts.pageSize != null ? opts.pageSize : (opts.maxEvents != null ? opts.maxEvents : DEFAULT_PAGE_SIZE);

  let statusItems = [];
  let loops = [];
  if (Array.isArray(input)) {
    statusItems = input;
  } else if (input && typeof input === 'object') {
    statusItems = Array.isArray(input.statusItems) ? input.statusItems : [];
    loops = Array.isArray(input.loops) ? input.loops : [];
  }

  // LIN-3977: ONE superseded set per feed, shared by the lanes, the stream and the
  // summary, so they cannot disagree about which run has been answered.
  const supersededSet = superseded || computeSupersededLoopIds(loops);
  const { events: allEvents, statusEvents, counts } = buildConsoleEvents({
    statusItems, loops, derivedSinceMs, superseded: supersededSet, sessionIdByLoop,
  });

  // One lane per key, chosen by the LIN-3986 rule (see chooseKeyLane). The stale
  // filter runs inside the choice, before ranking, so a session stuck 'running'
  // with no recent activity falls off the feed once it crosses the staleness
  // window (gap fix) and can no longer hide a fresh member on its key. Only
  // applied when a real `now` is supplied, so a lane's freshness can be judged.
  const loopCandidates = deriveLoopCandidates(loops, { credentialByToken, sessionIdByLoop, superseded: supersededSet });
  const ruledByStep = statusLaneRuledByStep(loops, loopCandidates);
  const statusCandidates = deriveLanes(statusEvents).filter(lane => !ruledByStep(lane)).map(lane => ({
    origin: 'status',
    lane,
    members: [{ state: 'working', lastActivityMs: lane.sinceMs }],
  }));
  const lanes = chooseLanes([...loopCandidates, ...statusCandidates], { now, staleMs: laneStaleMs });

  // Tempo reflects ALL activity — discrete events AND heartbeat beats — so the
  // sparkline keeps moving during long phases between status steps.
  const ticks = allEvents.slice();
  for (const lp of loops) {
    const ms = lp && lp.telemetry && Array.isArray(lp.telemetry.metrics) ? lp.telemetry.metrics : null;
    if (!ms) continue;
    for (const m of ms) {
      const t = toEpochMs(m && m.timestamp);
      if (t != null) ticks.push({ ts: t });
    }
  }
  const tempo = bucketTempo(ticks, { now, bucketMs: tempoBucketMs, buckets: tempoBuckets });

  // LIN-1494 accepted + disclosed limitation: only the scalar `total` can be
  // corrected from the stores' pre-slice counts. The `done`/`failed`/`blocked`
  // kind counts, `tempo`, and `pulse` bucket shapes would need the dropped
  // rows themselves to reconstruct, so they remain pool-based (a recent-window
  // signal, not an all-time census).
  // LIN-3977: `working`/`waiting` split the lanes on the lane's own flag, so the
  // banner counts what the page shows. `failedNow` is the dot's red: a task whose
  // latest run in the window failed and that nothing has followed.
  const summary = {
    active: lanes.length,
    working: lanes.filter(l => !l.waiting).length,
    waiting: lanes.filter(l => l.waiting).length,
    failedNow: countFailedNow(loops, lanes, now),
    done: 0, failed: 0, blocked: 0,
    // Status rows that folded into a derived moment are one event, so they are
    // subtracted: the pool count is what the stores' totals plus derived rows mean.
    total: sourceTotal != null ? sourceTotal + counts.evidence + counts.derived - counts.folded : allEvents.length,
  };
  for (const ev of allEvents) {
    if (ev.kind === 'done') summary.done += 1;
    else if (ev.kind === 'failed') summary.failed += 1;
    else if (ev.kind === 'blocked') summary.blocked += 1;
  }

  const pulseBucketMs = Math.round(pulseWindowMs / PULSE_BUCKET_COUNT);
  const pulse = buildPulse(loops, { now, windowMs: pulseWindowMs, bucketMs: pulseBucketMs });

  // Timeline: the last-24h swimlane panel's flat run list, sharing the SAME
  // staleness knob (`laneStaleMs`) as the lane-dropping filter above so the
  // two views can never disagree about "is this still going".
  const timelineRuns = buildTimeline(loops, { now, staleMs: laneStaleMs, sessionIds: sessionIdByLoop });
  const { rows: timelineRows, connectors: timelineConnectors } = packTimelineRows(timelineRuns.runs);
  const timeline = {
    rows: timelineRows,
    connectors: timelineConnectors,
    truncated: timelineRuns.truncated,
    totalInWindow: timelineRuns.totalInWindow,
  };

  const { page, hasMore, oldestTs } = pageEvents(allEvents, { before, pageSize });
  return { events: page, lanes, tempo, pulse, timeline, summary, hasMore: hasMore || sourceHasMore, oldestTs, serverNow: now };
}
