/**
 * Run view model (LIN-3250, S1 of LIN-2948).
 *
 * The pure core of the run page: `buildRunView(session, { now, requestSource, urlKey })` turns an
 * already-loaded, non-lean session into the whole-read shape the page renders —
 * run id, title, steps, progress, what comes next, and honest cost, time and
 * waiting clocks. NO I/O, no store reads, no clock beyond the injected `now`.
 *
 * "Step" vocabulary (docs/architecture/runs-and-steps.md): a STEP is one lineage
 * group, the deliveries of one agent session (its reworks and wakes), folded by
 * `groupLoopsByLineage` over the loop's `lineageId` (its step, `membership` in
 * lib/step-state.js). A step's kind and tier come from its ACTIVE loop (the tail,
 * the one no follow-up supersedes). Its STATE is the step-state rule's, never this
 * page's (LIN-4622): the stored step state every loop of a run read carries, worded
 * from STATE_WORDS, and the run's state beside it (`runState`). Every loop of the
 * lineage, superseded included, stays on the step's `loops` for row rendering.
 *
 * Progress is the one number, over the fixed spine
 * `plan → implementation → review → close-out` (real `PROMPT_TEMPLATES` keys).
 * A finished (`done`) loop reaches its spine stage and every earlier one, so a
 * run that skipped a stage still counts it once a later stage finishes, and a
 * rework in flight never lowers the number its finished predecessor set
 * (superseded loops count for progress). An out-of-spine step never lowers the
 * number. Monotone by construction. The number is withheld — never guessed — for a standalone
 * single-step session ("the step's own state") and for a general goal-only
 * session ("N steps so far").
 */

import { computeSupersededLoopIds } from './loop-supersede.js';
import { findWakeEvent, isRowClosed, isWaitingWakeMarker, wakeMarkerOf } from './dispatch-terminal.js';
import { STEP_STATE_WORDS, deriveStepState, deriveRunState } from './step-state.js';
import { NON_SESSION_TARGETS } from './dispatch-targets.js';
import { DECISION_LIFECYCLE_STAMP_KINDS } from './dispatch-feedback-kinds.js';
import { toEpochMs } from './utils/time.js';
import { lineageFigureOf } from './cost-read.js';
import { BLIND_READ_KIND } from './prompts/blind-read-words.js';
import { STAGE_KINDS } from './prompts/stage-kinds.js';

/**
 * The fixed pipeline spine. Real `PROMPT_TEMPLATES` keys; order is the contract. The blind read
 * sits between review and close-out (LIN-4437; LIN-4396 piece 3 sends it by code there).
 */
export const SPINE = ['plan', 'implementation', 'review', BLIND_READ_KIND, 'close-out'];

const SPINE_INDEX = new Map(SPINE.map((kind, i) => [kind, i]));

/**
 * The task page's "usual stages": the ordered guess it draws after the furthest
 * stage a task has reached, research first (LIN-3328). Plan review sits straight
 * after Plan (LIN-4010): a plan is reviewed before anything is built on it, so
 * Home never offers Build over a review that is still due. `SPINE` is deliberately
 * unchanged by this — the run page's progress reads `SPINE` and means "n of 5".
 */
export const USUAL_STAGES = ['research', SPINE[0], 'plan-review', ...SPINE.slice(1)];

/**
 * One display word per dispatch kind, shared by every task-page label site
 * (LIN-3328). Covers `DISPATCH_KINDS` (`lib/prompt-templates.js`); a kind not
 * listed falls back to `stepKindWord`'s capitalised form (below). The template
 * stages' labels are views of their records (lib/prompts/stage-kinds.js, LIN-4467);
 * the six kinds with no template keep theirs here.
 */
export const STAGE_LABELS = {
  ...Object.fromEntries(Object.entries(STAGE_KINDS).map(([kind, record]) => [kind, record.label])),
  // LIN-4373: the leftover step, a row-only kind (not in DISPATCH_KINDS, like `wake`). It is a
  // costed session of its own, so it reads as a stage, not an orchestration row.
  leftover: 'Leftovers',
  // Meta / lifecycle kinds.
  autopilot: 'Kick-off',
  wake: 'Check-in',
  periodical: 'Periodical',
  custom: 'Custom',
  defer: 'Defer',
};

// Plain words for a step's kind (LIN-3250 review nit): operator kinds such as
// `autopilot`/`wake` never reach the page. Unknown kinds fall back to a
// capitalised form, so a new kind degrades gracefully instead of leaking.
// The step words of the kinds the run page names by hand: a view of the stage labels, which they repeat (LIN-3250),
// and the two orchestration kinds that have no stage label.
export const STEP_KIND_WORDS = {
  autopilot: 'Kick-off',
  wake: 'Check-in',
  ...Object.fromEntries(['plan', 'implementation', 'review', 'close-out', 'research', 'bug'].map(kind => [kind, STAGE_LABELS[kind]]))
};

/**
 * A kind's plain display word: `STEP_KIND_WORDS` when known, else the
 * capitalised kind. The fallback for an unlabelled dispatch kind (LIN-3328).
 *
 * @param {string|null|undefined} kind
 * @returns {string}
 */
export function stepKindWord(kind) {
  if (!kind) return 'Step';
  return STEP_KIND_WORDS[kind] || kind.charAt(0).toUpperCase() + kind.slice(1);
}

/**
 * A kind's stage word: `STAGE_LABELS` when mapped, else `stepKindWord`. Moved
 * here from `lib/task-page-loader.js` (LIN-3977) so the Live Console poll path
 * can read it without importing the task-page model; the loader re-exports it.
 *
 * @param {string|null|undefined} kind
 * @returns {string}
 */
export function stageLabel(kind) {
  return (kind && STAGE_LABELS[kind]) || stepKindWord(kind);
}

// The four explicitly-named orchestration kinds (LIN-2566 §"Other established
// constraints"). Moved here from `lib/effort-readout.js` (LIN-3977) so the Live
// Console can read "a kind that is not a stage" without that module's imports;
// effort-readout re-exports it. `wake` is deliberately included though it is
// absent from `DISPATCH_KINDS` itself (it reaches the join through row data).
export const ORCHESTRATION_KINDS = new Set(['autopilot', 'wake', 'custom', 'periodical']);

/**
 * A session is a run when its kind is a stage kind, not a queue record (LIN-4103 beat 3). `custom` is the plain "Prompt"
 * record, and autopilot, wake and periodical are orchestration rows: none of them is a run, so none is listed as one or
 * counted as one (the Sessions list, the box's count).
 */
export const isRunKind = (kind) => !!kind && !ORCHESTRATION_KINDS.has(kind);

/**
 * A session's state word, in the product's plain words (LIN-4103 beat 3). The strip, the box and the Sessions list paint
 * this one table, so a run reads the same word on every surface. A waiting run reads "needs you", the word Home's rows and the
 * task page's pill use for the same state (LIN-4159, LIN-4554).
 */
export const STAGE_STATE_WORD = Object.freeze({
  done: 'done',
  continued: 'done',
  running: 'running',
  queued: 'queued',
  waiting: 'needs you',
  failed: 'failed',
  aborted: 'aborted',
  cancelled: 'cancelled',
  expired: 'expired',
  closed: 'closed',
});

/**
 * The lineage anchors a session's run page prices (LIN-4201): one per step, the same `lineageId ?? loopId` key
 * `groupLoopsByLineage` groups by. The run page's entry paths load request records for exactly these.
 *
 * @param {Object} session
 * @returns {string[]}
 */
export function runLineageAnchors(session = {}) {
  const loops = Array.isArray(session?.loops) ? session.loops : [];
  const anchors = new Set();
  for (const loop of loops) {
    const key = loop?.lineageId ?? loop?.loopId;
    if (key !== undefined && key !== null) anchors.add(String(key));
  }
  return [...anchors];
}

/**
 * Group a session's loops by lineage — `loop.lineageId ?? loop.loopId` (the same
 * `item.rootItemId ?? loop.loopId` key `lib/pipeline-loops.js` derives), preserving
 * the ORDER the loops already arrive in (ascending `dispatchedAt`, `loopId`
 * tiebreak). A lineage's loops move together at its first-seen position.
 *
 * Moved here from `lib/render-session.js` (LIN-3250) so the view model and the
 * renderer share ONE definition; `render-session.js` imports it back.
 *
 * @param {Array<Object>} loops
 * @returns {Array<Array<Object>>} groups, each one lineage's loops in order
 */
export function groupLoopsByLineage(loops) {
  const order = [];
  const byLineage = new Map();
  for (const loop of loops) {
    const key = loop.lineageId ?? loop.loopId;
    if (!byLineage.has(key)) {
      byLineage.set(key, []);
      order.push(key);
    }
    byLineage.get(key).push(loop);
  }
  return order.map(key => byLineage.get(key));
}

/**
 * A realised model string → its tier family. Never the identifier.
 *
 * The raw value (e.g. a worker-reported `claude-opus-4-8`, or an OpenRouter-shaped
 * `anthropic/claude-opus-4-8`) stays in the step's operator details; the page only
 * ever prints "premium", "standard", "small" or "not reported". By family, not by
 * exact id, so a newer sibling in the same family still lands.
 *
 * The small-family check runs FIRST so a size suffix wins over a version match:
 * `gpt-5.5-mini` is small, never premium, despite sharing `gpt-5.5`.
 *
 * @param {string|null|undefined} model
 * @returns {'premium'|'standard'|'small'|'not reported'}
 */
export function tierOf(model) {
  if (typeof model !== 'string' || !model.trim()) return 'not reported';
  const m = model.toLowerCase();
  if (m.includes('mini') || m.includes('haiku')) return 'small';
  if (m.includes('opus') || m.includes('fable') || m.includes('gpt-5.5')) return 'premium';
  if (m.includes('sonnet') || m.includes('gpt-5.6')) return 'standard';
  return 'not reported';
}

// ─── Feedback markers (waiting clock) ────────────────────────────────────────

/**
 * The LAST wake marker in a loop's feedback, skipping decision-lifecycle stamps
 * (LIN-3037; the kinds table's `decisionStamp` role, lib/dispatch-feedback-kinds.js):
 * an answer/withdrawal stamp is bookkeeping, never a wake marker here.
 *
 * A wake marker is a leading prefix (a mid-sentence mention never counts), matched by
 * WAKE_FEEDBACK_REGEX from lib/dispatch-terminal.js. Only [blocked] of these means
 * "waiting on a person".
 *
 * Scans the whole array (never just the last entry): the runner posts `[usage]`
 * bookkeeping immediately after a `[blocked]` status entry (LIN-2264), so a
 * last-entry read would miss the block.
 *
 * @param {Array<{kind?: string, message?: string, timestamp?: string}>} feedback
 * @returns {{entry: Object, marker: string}|null}
 */
function lastWakeEntry(feedback) {
  if (!Array.isArray(feedback)) return null;
  for (let i = feedback.length - 1; i >= 0; i--) {
    const entry = feedback[i];
    if (!entry || DECISION_LIFECYCLE_STAMP_KINDS.has(entry.kind)) continue;
    // LIN-4559: `wakeMarkerOf` reads the run's own entries only (a child agent's `[blocked]` is not the run's).
    const marker = wakeMarkerOf(entry);
    if (marker) return { entry, marker };
  }
  return null;
}

// ─── Cost (honest, never guessed) ────────────────────────────────────────────

const NOT_REPORTED = 'not reported';

/**
 * A lineage's cost: the one read's figure over its loops (LIN-4178, lib/cost-read.js `lineageFigureOf`).
 * The grouping stays this page's own (`rootItemId ?? loopId`, see `groupLoopsByLineage`); only the figure
 * comes from the read. Each loop is one row; the fold sums the counted loops, so a delta lineage shows its
 * whole total, not its last delta. A lean build carries no feedback, so its loops read as no usage.
 *
 *   - no usage, unreadable, unpriced, or any counted row that cannot be priced → not reported (withheld);
 *   - a complete figure, including a complete $0 → priced, shown as `$0.00`, never "not reported".
 *
 * `finalLoopId` names the loop the figure sits on; the earlier loops of the lineage read "included in the step
 * total". For a snapshot lineage it is the last counted loop. For a record lineage (LIN-4201) it is placed on
 * purpose: the loop that posted the lineage's latest request record (records carry their posting row's `itemId`),
 * and the lineage's last loop when that row is not on this page.
 *
 * @param {Array<Object>} group - one lineage's loops in order
 * @param {Array<Object>} records - THIS lineage's request records
 * @returns {{status:'priced'|'not-reported', usd:number|null, label:string|null, finalLoopId:string|null}}
 */
function lineageCost(group, records) {
  const figure = lineageFigureOf(group, { records });
  const finalLoop = figure.lastIndex === null ? null : group[figure.lastIndex];
  const finalLoopId = finalLoop ? (finalLoop.loopId ?? null) : null;
  if (figure.fullyPriced) {
    return { status: 'priced', usd: figure.costUsd, label: null, finalLoopId };
  }
  return { status: 'not-reported', usd: null, label: NOT_REPORTED, finalLoopId: null };
}

/** Per-loop cost rows for a lineage: the figure on its final row, "included" before it. */
function lineageLoopCosts(group, cost) {
  return group.map(loop => {
    const loopId = loop.loopId ?? null;
    if (cost.status !== 'priced') return { loopId, status: 'not-reported', usd: null, label: NOT_REPORTED };
    if (loopId === cost.finalLoopId) return { loopId, status: 'figure', usd: cost.usd, label: null };
    return { loopId, status: 'included', usd: null, label: 'included in the step total' };
  });
}

// ─── Time ────────────────────────────────────────────────────────────────────

/**
 * Wall clock from `session.dispatchedAt` to `completedAt` (or `now` while open).
 * `start`/`end` ride along so the page can tick the open clock client-side.
 */
function wallClock(session, nowMs) {
  const start = session.dispatchedAt || null;
  const end = session.completedAt || null;
  const startMs = toEpochMs(start);
  if (startMs == null) return { start, end, ms: null };
  const endMs = end != null ? toEpochMs(end) : nowMs;
  return { start, end, ms: endMs != null ? Math.max(0, endMs - startMs) : null };
}

// ─── Waiting clock ───────────────────────────────────────────────────────────

/**
 * The run's waiting clock (LIN-4622): the first step the step-state rule says is waiting on you (its `[blocked]`
 * decides), shown in its run. `since` is that step's last `[blocked]` marker, exposed for a client-side tick; `loopId`
 * the loop that posted it.
 */
function waitingClock(steps, nowMs) {
  for (const step of steps) {
    if (step.state !== 'waiting') continue;
    // The newest loop of the step that posted the `[blocked]`: from its feedback, or (a lean loop) its build-time facts.
    const posted = [...step.loops].reverse().map((loop) => {
      const wake = lastWakeEntry(loop.feedback);
      if (wake) return wake.marker === 'blocked' ? { loop, since: wake.entry.timestamp || null } : null;
      return loop.wakeMarker === 'blocked' ? { loop, since: loop.wakeAt ?? null } : null;
    }).find(Boolean);
    const loop = posted ? posted.loop : step.loops[step.loops.length - 1];
    const since = posted ? posted.since : null;
    const sinceMs = toEpochMs(since);
    return {
      active: true,
      since,
      ms: sinceMs != null ? Math.max(0, nowMs - sinceMs) : null,
      loopId: loop.loopId ?? null,
    };
  }
  return { active: false, since: null, ms: null, loopId: null };
}

// ─── Step and run state (the step-state rule, LIN-4622) ──────────────────────

/** Is this loop a delivery still in the queue (not yet picked up by its session)? */
export const isQueuedLoop = (loop) => !!loop && (loop.source === 'live' || loop.agentState === 'queued');

/** A loop as the delivery row the step-state rule reads (`deriveStepState`): what the loop builder kept of it. */
function deliveryOf(loop) {
  return {
    id: loop.loopId,
    kind: loop.kind ?? null,
    status: isQueuedLoop(loop) ? 'queued' : (loop.historyStatus || 'taken'),
    dispatchedAt: loop.dispatchedAt ?? null,
    resolvedAt: loop.resolvedAt ?? null,
    bookkeeping: loop.bookkeeping ?? null,
    feedback: Array.isArray(loop.feedback) ? loop.feedback : [],
  };
}

/**
 * Each step's state, as its run shows it, and the run's state: the step-state rule (docs/architecture/runs-and-steps.md),
 * never a reading of this page's own. A read that carried the step views (`getRunsFor*`, lib/pipeline-loops.js) gives
 * them on every loop: the stored step state as its run shows it (`stepState`) and the run's (`runState`). A loop handed
 * in without them (a session built in a test, an anchor row read on its own) is put through the same rule
 * (`deriveStepState` over the step's loops, `deriveRunState` over the steps), so there is one reading either way.
 *
 * @param {Object} session
 * @param {Array<Array<Object>>} groups - the steps' loops (`groupLoopsByLineage`)
 * @param {number} nowMs
 * @returns {{states: Array<string>, runState: string}} `states[i]` is `groups[i]`'s state
 */
function stepStatesOf(session, groups, nowMs) {
  // The step's stored state is on its taken deliveries (every one stores the same). A delivery still queued (a wake not
  // yet picked up) changes nothing until it is taken, so it reads only when the step has nothing taken.
  const stored = groups.map((group) => {
    if (!group.every(l => l && typeof l.stepState === 'string')) return null;
    const taken = group.filter(l => !isQueuedLoop(l));
    return taken.length ? taken[taken.length - 1].stepState : 'queued';
  });
  const derived = groups.map((group, i) => (stored[i] !== null ? null : deriveStepState(group.map(deliveryOf), { stepId: group[0]?.lineageId ?? group[0]?.loopId ?? null })));
  const states = groups.map((_, i) => stored[i] ?? derived[i].state);
  // The supervisor step is the run's root loop's (its id is the run id), else the first.
  const rootIndex = Math.max(0, groups.findIndex(group => group.some(l => l && String(l.loopId) === String(session.sessionId))));
  const root = (groups[rootIndex] || []).find(l => l && String(l.loopId) === String(session.sessionId));
  if (root && typeof root.runState === 'string') return { states, runState: root.runState };
  if (groups.length === 0) return { states, runState: 'queued' };
  const lastActivity = (i) => (derived[i] ? derived[i].lastActivityAt : Math.max(...groups[i].map(l => toEpochMs(l.stepLastActivityAt) ?? -Infinity)));
  const workers = groups.map((_, i) => i).filter(i => i !== rootIndex);
  const run = deriveRunState({
    supervisor: { state: states[rootIndex], lastActivityAt: lastActivity(rootIndex) },
    workers: workers.map(i => ({ state: states[i], lastActivityAt: Number.isFinite(lastActivity(i)) ? lastActivity(i) : null })),
    now: nowMs,
  });
  // Derived here, so the run rule's view of each worker (a quiet one under an ended run reads stopped) applies here too.
  workers.forEach((i, k) => { if (stored[i] === null) states[i] = run.workers[k].state; });
  return { states, runState: run.state };
}

/**
 * The active loop of a lineage group: the last loop no follow-up supersedes.
 * Always present for a linear chain (its tail is never superseded); falls back
 * to the group's tail defensively.
 */
function activeLoop(group, supersededLoopIds) {
  const active = group.filter(l => l && !supersededLoopIds.has(l.loopId));
  return active[active.length - 1] || group[group.length - 1];
}

/**
 * A standalone session — a single user-dispatched prompt `buildRuns` pass 3
 * synthesized on its own (LIN-1194). Same rule as `routes/dashboard.js`'s
 * `isStandaloneSession`: no autopilot anchor AND no loop carrying a `sessionId`.
 * Inlined here (rather than importing the route) to keep this module pure and
 * dependency-light.
 */
function isStandalone(session, loops) {
  const anchored = loops.some(l => l && l.kind === 'autopilot' && String(l.loopId) === String(session.sessionId));
  if (anchored) return false;
  if (loops.length === 0) return false;
  return !loops.some(l => l && l.sessionId);
}

/**
 * Build the run view. Loads the session's request records ONCE, through `requestSource` (LIN-4226: one
 * `forAnchors(urlKey, runLineageAnchors(session))` for every lineage on the page; each lineage's figure takes its own
 * slice). The view itself is `buildRunViewOverRecords`, which is pure over the session, `now` and those records.
 *
 * @param {Object} session - an already-loaded, non-lean reconstructed session
 * @param {{ now?: Date|string|number, requestSource: Object, urlKey: string }} options - `requestSource` (the
 *   request-usage loader) and `urlKey` are REQUIRED. Throws a TypeError naming what is missing, and when the old
 *   `requestRows` argument is passed.
 * @returns {{
 *   runId: string|null,
 *   title: string|null,
 *   steps: Array<Object>,
 *   progress: { mode: 'stages'|'steps'|'state', reached: number|null, total: number|null, label: string },
 *   next: string|null,
 *   cost: { status: 'total'|'not-reported', usd: number|null, label: string|null },
 *   time: { activeMs: number, wall: { start: string|null, end: string|null, ms: number|null } },
 *   waiting: { active: boolean, since: string|null, ms: number|null, loopId: string|null }
 * }}
 */
export async function buildRunView(session = {}, options = {}) {
  if (Object.hasOwn(options, 'requestRows')) {
    throw new TypeError('buildRunView: requestRows is not accepted (LIN-4226). Pass requestSource and urlKey; the view loads its own records.');
  }
  const { requestSource, urlKey, now } = options;
  if (!requestSource || typeof requestSource.forAnchors !== 'function') {
    throw new TypeError('buildRunView: requestSource is required (LIN-4226). Pass the request-usage loader (lib/request-usage-loader.js); the view never reads snapshots instead.');
  }
  if (!urlKey) throw new TypeError('buildRunView: urlKey is required (LIN-4226). The session\'s lineages belong to one workspace.');
  // One load for every lineage on the page (runLineageAnchors gives the anchors). The loader answers [] with no query
  // when the session has none, so the call is made either way.
  const records = await requestSource.forAnchors(urlKey, runLineageAnchors(session));
  return buildRunViewOverRecords(session, { now, records });
}

/**
 * The pure core of `buildRunView` (LIN-4226): the run view over the session and the request records the caller
 * already holds (`records`, the lineages' records, `[]` when none). `buildRunView` is the loading entry.
 *
 * @param {Object} session
 * @param {{ now?: Date|string|number, records: Array<Object> }} options
 */
export function buildRunViewOverRecords(session = {}, { now, records } = {}) {
  if (!Array.isArray(records)) throw new TypeError('buildRunViewOverRecords: records is required (LIN-4226). Pass the lineages\' request records, or [] on purpose.');
  const nowMs = toEpochMs(now) ?? Date.now();
  const loops = Array.isArray(session.loops) ? session.loops : [];
  const supersededLoopIds = computeSupersededLoopIds(loops);
  const groups = groupLoopsByLineage(loops);
  const standalone = isStandalone(session, loops);
  const goalOnly = !session.seedIssue;

  const { states, runState } = stepStatesOf(session, groups, nowMs);
  const steps = groups.map((group, index) => {
    const lead = activeLoop(group, supersededLoopIds);
    const state = states[index];
    const kind = lead ? (lead.kind ?? null) : null;
    const model = lead && lead.telemetry ? (lead.telemetry.model ?? null) : null;
    const lineageId = group[0] ? (group[0].lineageId ?? group[0].loopId) : null;
    const cost = lineageCost(group, records.filter(record => record && String(record.rootItemId) === String(lineageId)));
    return {
      lineageId,
      kind,
      // The step's state (lib/step-state.js STEP_STATES) and its word from STATE_WORDS (LIN-4622).
      state,
      words: STEP_STATE_WORDS[state] ?? state,
      finished: state === 'done',
      iteration: lead ? (lead.iteration ?? null) : null,
      model,
      tier: tierOf(model),
      summary: `${kind || 'run'} · ${STEP_STATE_WORDS[state] ?? state}`,
      loops: group,
      loopCosts: lineageLoopCosts(group, cost),
      cost,
    };
  });

  // Count every `done` loop of a spine kind, superseded loops included: a rework
  // dispatched on top of a finished stage must never lower the number the
  // finished stage already set. (Step kind/status/tier still read the active
  // loop; only progress scans all loops.)
  let reached = 0;
  for (const loop of loops) {
    if (!loop || loop.terminalStatus !== 'done') continue;
    const index = SPINE_INDEX.get(loop.kind);
    if (index == null) continue;
    reached = Math.max(reached, index + 1);
  }

  const progress = standalone
    ? { mode: 'state', reached: null, total: null, label: "the step's own state" }
    : goalOnly
      ? { mode: 'steps', reached: null, total: null, label: `${steps.length} step${steps.length === 1 ? '' : 's'} so far` }
      : { mode: 'stages', reached, total: SPINE.length, label: `${reached} of ${SPINE.length} stages` };

  const waiting = waitingClock(steps, nowMs);

  let next = progress.mode === 'stages' && reached < SPINE.length ? SPINE[reached] : null;
  // LIN-4437: a run that already sent close-out reads "Next: close-out", as it did before SPINE held the
  // read: a close-out before the gate (LIN-4438) passed it by, and one refused for a missing read
  // is answered by the route, which sends the read.
  if (next === BLIND_READ_KIND && loops.some(loop => loop && loop.kind === 'close-out')) next = 'close-out';
  if (waiting.active && progress.mode !== 'state') next = 'your answer';

  // Header total: only when EVERY lineage is priced. Otherwise omitted — never a partial sum, never 0.
  const allPriced = steps.length > 0 && steps.every(s => s.cost.status === 'priced');
  const cost = allPriced
    ? { status: 'total', usd: steps.reduce((sum, s) => sum + s.cost.usd, 0), label: null }
    : { status: 'not-reported', usd: null, label: NOT_REPORTED };

  let activeMs = 0;
  for (const loop of loops) {
    const ms = loop && loop.telemetry && loop.telemetry.runtime ? loop.telemetry.runtime.ms : null;
    if (Number.isFinite(ms) && ms > 0) activeMs += ms;
  }

  const title = (loops.find(l => l && l.issueTitle) || {}).issueTitle || session.seedIssue || null;

  return {
    runId: session.sessionId || null,
    // The run's state (lib/step-state.js `deriveRunState`): ended (done, failed, stopped) means nothing in it is running.
    runState,
    title,
    steps,
    progress,
    next,
    cost,
    time: { activeMs, wall: wallClock(session, nowMs) },
    waiting,
  };
}

// =============================================================================
// Per-run facts (LIN-3754)
// =============================================================================
// The page modules format these; they do not apply the rules themselves. The
// rule modules stay where they are (dispatch-terminal, dispatch-targets,
// loop-supersede). What lives here is the application that combines them.

export { computeSupersededLoopIds };

const EMPTY_SET = new Set();

/**
 * A per-run "waiting for input" signal (LIN-1163, item 5), derived read-only
 * from the run's OWN feedback — deliberately NOT the session-level `waiting`
 * rollup (which is keyed session-wide and can't say *which* run is parked).
 * A run only counts as waiting while it is itself non-terminal — a finished
 * run's last entry could still carry a `[blocked]` marker from earlier in its
 * life, and that's not "waiting" anymore. A run superseded by a follow-up loop
 * (see `computeSupersededLoopIds`) is also excluded — it has since been replied
 * to, even though its own stale feedback still ends on a blocked marker.
 *
 * LIN-2264: this used to walk back from `feedback[]`'s LAST entry, skipping
 * only `decision-answer` stamps — positional adjacency, not a semantic scan.
 * Simple Dispatcher posts a `[usage]` bookkeeping entry at the same Stop
 * boundary immediately after a `[blocked]` status entry, and that predicate
 * didn't skip it, so on real data (measured: 19/19 blocked loops) the walk
 * stopped on `[usage]` and this always read false — the flag was effectively
 * dead in production. It now uses the same SEMANTIC scan
 * `routes/dashboard.js`'s `loopIsWaiting` uses: the build-time `wakeMarker`
 * baked onto every loop `_buildLoops` produces (lean or not —
 * `lib/pipeline-loops.js`), falling back to `findWakeEvent` over raw
 * `feedback[]` for a loop built elsewhere (e.g. a test fixture). Both scan
 * for the LAST *wake* marker (`[done]`/`[complete]`/`[failed]`/`[aborted]`/
 * `[blocked]`/`[pending]`) regardless of what non-wake bookkeeping — `[usage]`,
 * a `decision`/`decision-answer` entry, a plain heartbeat — sits after it, so
 * this is robust to `WORKER_USAGE_RELAY` being on or off and to future
 * bookkeeping entries alike. Only `[blocked]` counts as waiting-on-a-human
 * (`WAITING_WAKE_MARKERS`, lib/dispatch-terminal.js); `[pending]` no longer does, matching
 * `loopIsWaiting` — this is what keeps the per-run flag and the session
 * banner from disagreeing (the divergence this ticket closes).
 */
export function runIsWaiting(loop, supersededLoopIds = EMPTY_SET) {
  if (loop.terminalStatus) return false;
  if (isRowClosed(loop)) return false; // LIN-3364
  if (supersededLoopIds.has(loop.loopId)) return false;
  const marker = loop.wakeMarker !== undefined
    ? loop.wakeMarker
    : (findWakeEvent(loop.feedback)?.marker || null);
  return isWaitingWakeMarker(marker);
}

/**
 * Closed at the source (LIN-3364): a non-terminal row with bookkeeping that the
 * source closed. The status pill and the times line both read this one fact.
 *
 * @param {Object} loop
 * @returns {boolean}
 */
export function runClosedAtSource(loop) { return !loop.terminalStatus && isRowClosed(loop); }

/**
 * The run page's reply rule (LIN-3467): a question can be answered in place
 * unless its producer is missing or targets a non-session target
 * (`NON_SESSION_TARGETS`). `null`, `undefined` and `''` targets stay open,
 * because that list is the complement of the replyable targets.
 *
 * @param {Object|null} producer - The question's producer, with a `target`
 * @returns {boolean}
 */
export function canReplyTo(producer) { return !!producer && !NON_SESSION_TARGETS.includes(producer.target); }
