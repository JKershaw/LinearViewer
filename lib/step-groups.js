/**
 * Dispatch-lineage helpers (LIN-2388): normalising a dispatch row's feedback in
 * either load shape and grouping rows into per-lineage accumulators. Moved
 * verbatim out of `lib/kpi-stats.js` so its peers (`terminal-marked-task-cost`,
 * `weekly-budget`, `digest-feedback`) can import them without importing back up
 * into `kpi-stats`, which itself imports them. This is a LEAF: it imports no
 * peer among those modules, and must not (a module-scope read of a peer here
 * would reintroduce an order-dependent TDZ hazard). A lineage's outcome is the
 * step-state rule's (lib/step-state.js, LIN-4623), which imports none of them.
 */

import { parseTicketMarkers } from './session-telemetry.js';
import { toEpochMs } from './utils/time.js';
import { lastUsageEntry } from './row-usage.js';
import { isEndedState, isLineageFresh, isMember, stepKeyOf, stepValuesOf } from './step-state.js';
import { stepValueOf } from './wire-names.js';

// The outcome headline's own window. Wider than the 4×7-day trend span so the
// headline uses the full 30-day reporting window; a lineage aged 28-30 days
// therefore counts toward the rate and coverage label but lands in no weekly
// bucket. Deliberately a literal, not derived from READ_HORIZON_DAYS.
export const OUTCOME_WINDOW_DAYS = 30;

/**
 * The feedback entries to derive a dispatch's terminal facts from, in either
 * shape — the exact sibling of `feedbackLen` above, and the ONE place the two
 * load paths differ. The find path (mock, and the aggregation fallback) carries
 * the raw `feedback` array; the aggregation path carries at most one derived
 * `terminalEntry`. Everything downstream — harvest, the F1 guard, status
 * derivation, grouping, bucketing — runs on this normalized value, so the paths
 * cannot drift. Queue rows never carry feedback at all (`addFeedback` writes
 * only to history), so they normalize to [].
 */
function terminalFeedbackOf(doc) {
  if (Array.isArray(doc.feedback)) return doc.feedback;
  return doc.terminalEntry ? [doc.terminalEntry] : [];
}

/**
 * A dispatch's LAST `kind: 'usage'` entry, raw, in either shape (lib/row-usage.js, LIN-4134).
 * The aggregation path carries the pre-derived `usageEntry` from the $project's $last.
 */
export function usageOf(doc) {
  if (Array.isArray(doc.feedback)) return lastUsageEntry(doc.feedback);
  return doc.usageEntry || null;
}

/**
 * Count of a dispatch's `kind: 'evidence'` feedback entries, in either shape —
 * the exact sibling of `feedbackLen` for the LIN-1957 numerator.
 */
export function evidenceCountOf(doc) {
  if (Array.isArray(doc.feedback)) return doc.feedback.filter(entry => entry?.kind === 'evidence').length;
  return Number.isFinite(doc.evidenceCount) ? doc.evidenceCount : 0;
}

/**
 * A dispatch's raw `[ticket] ...` marker feedback entries, in either shape
 * (LIN-2253) — the exact sibling of `evidenceCountOf`/`usageOf` above. The
 * find path (mock, and the aggregation fallback) hands back the WHOLE raw
 * feedback array — safe because `parseTicketMarkers` already ignores every
 * non-matching entry itself, so passing the unfiltered array is equivalent
 * to pre-filtering it. The aggregation path carries the pre-filtered
 * `ticketMarkerEntries` the $project above computes server-side.
 */
export function ticketMarkerEntriesOf(doc) {
  if (Array.isArray(doc.feedback)) return doc.feedback;
  return Array.isArray(doc.ticketMarkerEntries) ? doc.ticketMarkerEntries : [];
}

/**
 * The KPI word for a step's outcome (LIN-4623): the KPI pages count `done`, `failed` and `aborted` lineages (and pass
 * over `skipped`, nothing ended), with null for one that has not ended. A step that ended done reads its own word
 * (`done`, or `skipped` for an abort row whose cancel was refused); failed reads `failed`; a step stopped without an
 * outcome of its own (aborted, or closed by a closer) reads `aborted`, the KPI word for a stop. A step that has not
 * ended (working, waiting on a person, parked) reads null.
 */
function kpiStatusOf(step) {
  const { stepState } = step;
  if (!isEndedState(stepState)) return null;
  if (stepState === 'done') return stepValueOf(step, 'stepStatus') === 'skipped' ? 'skipped' : 'done';
  if (stepState === 'failed') return 'failed';
  return 'aborted';
}

/**
 * Each row's step values (LIN-4623): the values the step-state rule stored on the row (lib/step-state.js), read as
 * stored when they are fresh (`isLineageFresh`: derived under the current rule from the row's current inputs), else
 * derived by the same rule from the rows read (`stepValuesOf`, over each row's feedback in either load shape). A KPI
 * read is an aggregation and cannot heal a row the way the store's reads do, so a row stored under an older rule (until
 * the deploy backfill reaches it) or a fixture row with no stored values reads the rule's answer over what was read.
 */
function stepValuesForRows(normalized) {
  const derived = stepValuesOf(normalized.map(({ row, feedback }) => ({ ...row, feedback })));
  const out = new Map();
  for (const { row } of normalized) {
    const id = String(row._id ?? row.id);
    out.set(id, isLineageFresh(row) ? row : (derived.get(row._id ?? row.id) ?? null));
  }
  return out;
}

/**
 * Normalise → each row's step values by the step-state rule → group the rows into per-lineage outcomes keyed on
 * `stepKeyOf` (the rule's membership). Steps 1-3 of the pipeline `computeDispatchOutcomes` below used to inline
 * directly; extracted here (LIN-1957) because it has a genuine SECOND consumer — the terminal-marked-task-cost
 * numerator (`lib/terminal-marked-task-cost.js`).
 *
 * LIN-4623: a lineage's outcome is its step's, decided by the step-state rule (docs/architecture/runs-and-steps.md),
 * never by a reading of its own. Until then this was a second lineage-status definition: the latest end marker across
 * the lineage's rows by time, with no forward-only rule, so a rework taken after `[done]` still read done, and a step a
 * closer ended without a marker read unresolved. Now the rule's outcome is mapped to the KPI words (`kpiStatusOf`).
 * The abort harvest the old pipeline ran itself is the rule's too (an abort row's `[aborted]` is attributed to the
 * step it targets inside `stepValuesOf` and the store's recompute).
 *
 * Per lineage this returns the outcome facts only, read by `computeDispatchOutcomes`
 * (`earliest`, `status`, `statusMs`) and by the terminal-marked numerator
 * (`ticketMarkers`, LIN-2253):
 * - `earliest` — the earliest dispatch of any non-abort row in the lineage,
 *   never-ran rows included, exactly as before LIN-4147.
 * - `status` / `statusMs` — the step's outcome in the KPI words and when it ended (`stepCompletedAt`; null for a
 *   step closed with no end of its own, or one that has not ended).
 * - `ticketMarkers` — every `[ticket] LIN-XXXX <state>[ — <outcome>]` marker posted
 *   across the lineage's rows, parsed via `parseTicketMarkers` (one entry per
 *   identifier, latest state wins, first-seen order preserved). A worker-lane
 *   session's own `issueIdentifier` covers only the dispatch's anchor ticket; this
 *   is what lets a cost/coverage consumer see the OTHER tickets the same lane
 *   landed. Raw marker entries are grouped per contributing row by its own
 *   `dispatchedAt`, sorted by that key, then flattened and parsed:
 *   `parseTicketMarkers` is last-ARRAY-POSITION-wins, not timestamp-aware, so its
 *   input must already be chronological. Rows arrive unsorted, so push order is not
 *   a fact about the data.
 *
 * Cost membership and the issue a lineage counts under are NOT decided here (LIN-4147):
 * the cost read (lib/cost-read.js) takes them from `groupLineageMembership`, so an abort row or a
 * never-ran row can found nothing there.
 *
 * @param {Array<Object>} rows - history + queue dispatch rows, either shape
 * @returns {Map<string, {earliest: number|null, status: string|null, statusMs: number|null, ticketMarkers: Array<Object>}>}
 */
export function groupDispatchLineages(rows) {
  // 1. Normalize both load paths to one feedback shape, once.
  const normalized = rows.map(row => ({ row, feedback: terminalFeedbackOf(row) }));
  // 2. Each row's step values, by the step-state rule (the abort harvest is the rule's).
  const stepValues = stepValuesForRows(normalized);

  // 3. Group the rows that are not abort rows into lineages; a member row carries its step's outcome.
  const lineages = new Map();
  for (const { row } of normalized) {
    if (row.abort === true) continue;
    const key = String(stepKeyOf(row));
    const dispatched = toEpochMs(row.dispatchedAt);

    let lineage = lineages.get(key);
    if (!lineage) {
      lineage = { earliest: dispatched, status: null, statusMs: null, _ticketMarkerRaw: [] };
      lineages.set(key, lineage);
    } else if (dispatched !== null && (lineage.earliest === null || dispatched < lineage.earliest)) {
      lineage.earliest = dispatched;
    }
    // LIN-2253: raw ticket-marker entries accumulate per row, each tagged with
    // the CONTRIBUTING ROW's own dispatchedAt, sorted once at finalize time below.
    const ticketEntries = ticketMarkerEntriesOf(row);
    if (ticketEntries.length) lineage._ticketMarkerRaw.push({ dispatched, entries: ticketEntries });
    // Every member of a step stores the same step values, so any member speaks for the lineage.
    const step = isMember(row) ? stepValues.get(String(row._id ?? row.id)) : null;
    if (step && lineage.status === null) {
      lineage.status = kpiStatusOf(step);
      lineage.statusMs = lineage.status === null ? null : toEpochMs(stepValueOf(step, 'stepCompletedAt'));
    }
  }

  // Finalize ticketMarkers: sort each lineage's contributions by the contributing
  // row's own dispatchedAt (unknown-time entries sort last), then parse. The sort is
  // per CONTRIBUTING-ROW group (`entries`), not per marker, since a marker's own
  // timestamp is author-supplied prose-adjacent metadata, while the row's dispatchedAt
  // already is a reliable sort key.
  for (const lineage of lineages.values()) {
    lineage.ticketMarkers = parseTicketMarkers(
      lineage._ticketMarkerRaw
        .sort((a, b) => (a.dispatched ?? Infinity) - (b.dispatched ?? Infinity))
        .flatMap(({ entries }) => entries)
    );
    delete lineage._ticketMarkerRaw;
  }

  return lineages;
}
