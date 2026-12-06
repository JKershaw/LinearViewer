// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/lineage-closure.js
 *
 * Pure selector for the lineage closers (LIN-3365, slice B of LIN-3358). No I/O.
 *
 * `addFeedback` closes (stamps `bookkeeping` on) still-`taken` rows at two
 * events; this module is the SAME rule expressed over data, so the backfill and
 * the `false-live-rows` instrument measure and write exactly what the live
 * closers do. `tests/unit/lineage-closure.test.js` ties the two with a replay.
 *
 *   lineage-terminal  A lineage-closing terminal (`isLineageClosingTerminal`:
 *                     done|complete|failed|aborted, never skipped/blocked/pending)
 *                     at T closes every other row that, AT T, was a member of the
 *                     event's lineage, had no own terminal, was dispatched before
 *                     T and TAKEN before T.
 *   handed-on         The first tagged post of a row S at T_a closes earlier
 *                     `kind:'wake'` rows ONLY (never beats / human replies, which
 *                     may be long-polled, LIN-1470) of that lineage that were
 *                     dispatched before S and taken before T_a.
 *
 * Everything is evaluated AS OF the event time, because the live closer sees
 * state at the event and the selector sees final state: `status`, `kind`,
 * `dispatchedAt`, `resolvedAt` never change after the take and `feedback` is
 * append-only, but `stepId` (lineage membership), the own-terminal test and
 * `bookkeeping` do. See `storedRootAt` / `ownTerminalAt` and the closers-off
 * note on `selectLineageCloses`.
 *
 * Reason precedence: `lineage-terminal` beats `handed-on` (the terminal is the
 * stronger fact); `addFeedback` runs (b) before (a) and this selector assigns
 * in the same order.
 */

import { toEpochMs } from './utils/time.js';
import { isLineageClosingTerminal, isOwnTerminalEntry } from './dispatch-terminal.js';
import { CLOSE_REASONS } from './close-reasons.js';
import { entrySpeaksForRun } from './dispatch-feedback-kinds.js';
import { startsRunRow } from './run-identity.js';
import { stepValuesOf } from './step-state.js';


/**
 * Every reason a closer stamps (`bookkeeping.reason`). The wire's `closedReason` enum is this list plus `operator`
 * (`closedProjection`, lib/dispatch-terminal.js). The list itself lives in lib/close-reasons.js (`CLOSE_REASONS`) and is re-exported here. LIN-4670 added:
 *   superseded       A fresh root run on the ticket was taken (`takesOverTicket`): each `waiting` step rooted on the same
 *                    ticket is stamped up to the take (`closeSupersededSteps`, lib/dispatch-store.js).
 *   blocker-cleared  LIN-4671 (piece 2 of LIN-4665): a Harbour write made the last tracker-declared blocker of the
 *                    ticket terminal, and the ticket has no open question: each `waiting` step rooted on it is stamped
 *                    up to the write (`closeBlockerClearedSteps`, lib/dispatch-store.js, called by the ticket-write
 *                    closer `clearBlockedTickets`, lib/ticket-close-closer.js).
 */
export const SUPERSEDED_REASON = 'superseded';
export const BLOCKER_CLEARED_REASON = 'blocker-cleared';
/** Who stamps a `superseded` close: the take of the run that overtook the step. */
export const RUN_TAKEOVER_BY = 'run-takeover';
/** Who stamps a `blocker-cleared` close: the ticket-write closer, on the write that cleared the last blocker. */
export const BLOCKER_CLEARED_BY = 'blocker-closer';
export const LINEAGE_CLOSE_REASONS = CLOSE_REASONS;

/**
 * LIN-4670: does taking this row overtake older waits on its ticket? A row that starts a root run: it starts a run
 * (`startsRunRow`), reports to no supervisor (a child is its supervisor's work, not a takeover), resumes nothing (a
 * `followUpTo` reply or rework continues a step) and names a ticket.
 * @param {{kind?: string|null, followUpTo?: string|null, reportsTo?: string|null, issueIdentifier?: string|null}} row
 * @returns {boolean}
 */
export function takesOverTicket(row) {
  if (!row || row.reportsTo || row.followUpTo || !row.issueIdentifier) return false;
  return startsRunRow({ kind: row.kind ?? null, followUpTo: null });
}

/**
 * LIN-4670: is this row its step's root, the row whose `_id` is the `stepId` (a pre-LIN-1468 row with no `stepId` is
 * its own root)? A step's ticket is its root row's: a wake carries its CHILD's ticket under the supervisor's step
 * (lib/dispatch-wake.js), so a ticket read from any other row would put an epic's supervisor on the child's ticket.
 * A wake or a follow-up is never a root (an untagged one still holds its own id as `stepId`, LIN-4620), nor is an
 * abort row.
 * @param {{_id?: string, stepId?: string|null, kind?: string|null, followUpTo?: string|null, abort?: boolean}} row
 * @returns {boolean}
 */
export function isStepRootRow(row) {
  if (!row || row.kind === 'wake' || row.followUpTo || row.abort === true) return false;
  return (row.stepId || row._id) === row._id;
}

/**
 * How long a ticket must have been terminal before a row still reading
 * blocked/silent on it counts as a false-live row (`false-live-rows` clause 3),
 * and the settle window C's ticket-closed closer (LIN-3366) waits.
 *
 * Decided by C (LIN-3366): stays 10 minutes. `silent` already means more than
 * `RECENT_ACTIVITY_MS` (15 minutes, `lib/step-state.js`; 1h before LIN-4621) of
 * no activity and a `blocked` row parked on a person
 * needs no wait; the window only protects a close-out or worker still posting
 * after it set the ticket Done, and 10 minutes covers a heartbeat gap. It is a
 * quiet bound on the lineage, not a ticket-terminal age. The single DEFINITION
 * is here; the closer and the instrument import it.
 */
export const TICKET_CLOSED_GRACE_MS = 10 * 60 * 1000;

/** Named buckets for rows that looked like candidates but were (correctly) left open. */
export const SKIP_BUCKETS = Object.freeze([
  'taken-after-event',
  'terminal-after-event',
  'not-member-at-event',
  'membership-unresolved'
]);
// Precedence when a row misses several events: the most informative miss wins.
const BUCKET_PRECEDENCE = ['taken-after-event', 'terminal-after-event', 'membership-unresolved', 'not-member-at-event'];

// LIN-4559: only the run's own entries say which lineage a row holds. The store never tags a child agent's words
// (`addFeedback`); this keeps the backfill off a tag on one that predates that, or came from elsewhere.
const taggedEntries = (row) => (row.feedback || []).filter(f => f && (f?.stepId || null) && entrySpeaksForRun(f));

/**
 * Index rows by id and memoise nothing else: the inputs are small (one
 * workspace's lineages) and the functions are cheap.
 */
function buildModel(rows) {
  const byId = new Map();
  for (const r of rows) byId.set(r._id, r);

  /**
   * The row's seed `stepId` as it was written at mint (not recoverable from
   * a row that has since posted a tagged entry, so rebuilt per kind). `undefined`
   * = cannot be determined (an unreadable anchor).
   */
  function seedRoot(row, depth = 0) {
    const tagged = taggedEntries(row);
    if (tagged.length === 0) return row?.stepId || undefined; // never reconciled: final === seed
    if (row.kind === 'wake' || !row.followUpTo) return row._id; // addItem, no inheritance
    const anchor = byId.get(row.followUpTo);
    if (!anchor) return undefined;
    if (depth > 50) return undefined; // malformed cycle: unresolved, never closed
    // The factory's `anchor.stepId || followUpTo`, against the anchor as it
    // stood when the follow-up was minted. If the factory's anchor read failed at
    // mint (`getItemStatus(...).catch(() => null)`, dispatch-factory.js:846-848),
    // the real seed was the row's own `_id`, not `followUpTo`; that only matters
    // for a row that has since posted a tagged entry whose anchor is readable now.
    return storedRootAt(anchor, toEpochMs(row.dispatchedAt), depth + 1) || row.followUpTo;
  }

  /**
   * The selector's model of what the live filter `{stepId: R}` matched at
   * `tMs`: the root of the latest tagged entry strictly before `tMs`, else the
   * seed. `undefined` when it cannot be determined.
   */
  function storedRootAt(row, tMs, depth = 0) {
    let best = null;
    let bestMs = -Infinity;
    for (const f of taggedEntries(row)) {
      const ms = toEpochMs(f.timestamp);
      // `null` coerces to 0 in `<`: a junk entry (or an unusable `tMs`) must
      // never become `best`.
      if (ms != null && tMs != null && ms < tMs && ms >= bestMs) { best = f; bestMs = ms; }
    }
    if (best) return (best?.stepId || null);
    return seedRoot(row, depth);
  }

  /**
   * Own terminal as of `tMs`: any entry that is the row's own terminal
   * (`isOwnTerminalEntry`, `[skipped]` included — the set `noOwnTerminalMarkerFilter`
   * reads; a child agent's `[done]` is not one, LIN-4559) at or before `tMs`. A same-millisecond tie reads as "has a terminal" (leaves the
   * row open): the conservative side, so pure never closes what live left open.
   */
  function ownTerminalAt(row, tMs) {
    return (row.feedback || []).some(f => {
      if (!f || !isOwnTerminalEntry(f)) return false;
      const ms = toEpochMs(f.timestamp);
      return ms != null && tMs != null && ms <= tMs;
    });
  }

  return { byId, seedRoot, storedRootAt, ownTerminalAt };
}

/**
 * Collect the closing events of a set of rows.
 *   terminal events: every entry (scanned ALL, never just the last wake marker,
 *   so a later [blocked]/[pending] cannot hide a [done]) that closes a lineage,
 *   keyed by the event row's root AT the event: the entry's own tag if it
 *   carries one (what live reconciles from the post), else `storedRootAt`.
 *   handed-on events: each row's first tagged entry.
 */
function collectEvents(rows, model) {
  const terminals = [];
  const handoffs = [];
  for (const row of rows) {
    const feedback = row.feedback || [];
    let firstTagged = true;
    for (const f of feedback) {
      if (!f) continue;
      const tMs = toEpochMs(f.timestamp);
      if (!Number.isFinite(tMs)) continue;
      if (isLineageClosingTerminal(f)) {
        const root = f?.stepId || model.storedRootAt(row, tMs);
        if (root) terminals.push({ rowId: row._id, root, tMs });
      }
      if ((f?.stepId || null) && firstTagged && entrySpeaksForRun(f)) {
        firstTagged = false;
        handoffs.push({ rowId: row._id, root: (f?.stepId || null), tMs, successorDispatchedMs: toEpochMs(row.dispatchedAt) });
      }
    }
  }
  return { terminals, handoffs };
}

/**
 * Select the rows the lineage closers close (or would have closed).
 *
 * `rows` are one workspace's lean history rows (`_id, stepId, kind, status,
 * dispatchedAt, resolvedAt, followUpTo, bookkeeping, feedback[{message,
 * timestamp, stepId}]`) INCLUDING the anchor rows its non-wake members point
 * at. Run it over the CLOSERS-OFF final state: `bookkeeping` is a write the live
 * closers make, so stamped rows are excluded as candidates.
 *
 * @param {Array<Object>} rows
 * @returns {{closes: Array<{id: string, stepId: string, reason: string, ownTerminalNow: boolean, eventAtMs: number, beforeDispatchedMs: number}>,
 *            skipped: Object<string, number>, skippedIds: Object<string, string[]>}}
 */
export function selectLineageCloses(rows) {
  const model = buildModel(rows);
  const { terminals, handoffs } = collectEvents(rows, model);
  const termByRoot = new Map();
  for (const e of terminals) {
    if (!termByRoot.has(e.root)) termByRoot.set(e.root, []);
    termByRoot.get(e.root).push(e);
  }
  const handByRoot = new Map();
  for (const e of handoffs) {
    if (!handByRoot.has(e.root)) handByRoot.set(e.root, []);
    handByRoot.get(e.root).push(e);
  }

  const closes = [];
  const skippedIds = Object.fromEntries(SKIP_BUCKETS.map(b => [b, []]));

  for (const row of rows) {
    if (row.status !== 'taken' || row.bookkeeping) continue;
    const dispatchedMs = toEpochMs(row.dispatchedAt);
    const resolvedMs = toEpochMs(row.resolvedAt);
    if (!Number.isFinite(dispatchedMs)) continue;

    const tagged = taggedEntries(row);
    // Any unusable entry makes the earliest tagged time unknown (`Math.min` would
    // read `null` as 0 and silently win): `null` disables the pre-first-tag scan.
    const taggedMs = tagged.map(f => toEpochMs(f.timestamp));
    const firstTaggedMs = tagged.length ? (taggedMs.some(m => m == null) ? null : Math.min(...taggedMs)) : Infinity;
    const seed = model.seedRoot(row);
    // Every root this row can have been a member of: its seed and each tagged root.
    const roots = new Set(tagged.map(f => f?.stepId));
    if (seed) roots.add(seed);
    if (roots.size === 0) continue; // pre-LIN-1468 row: no lineage

    let win = null; // best closing event: lineage-terminal beats handed-on
    const misses = new Set();

    const consider = (ev, reason, extra) => {
      if (ev.rowId === row._id) return;
      const t = ev.tMs;
      const bound = reason === 'lineage-terminal' ? t : extra.successorDispatchedMs;
      if (bound == null || !(dispatchedMs < bound)) return; // dispatched after: legitimately open, not a miss
      // Membership at the event.
      const rootAt = model.storedRootAt(row, t);
      if (rootAt === undefined) {
        // Unresolvable only while the seed is (before the first tagged entry).
        misses.add('membership-unresolved');
        return;
      }
      if (rootAt !== ev.root) { misses.add('not-member-at-event'); return; }
      if (model.ownTerminalAt(row, t)) { misses.add('terminal-after-event'); return; }
      // `null` would read as 0 here and make a junk-`resolvedAt` row a close
      // candidate; keep the module's fail-closed default (a `taken-after-event` miss).
      if (resolvedMs == null || !(resolvedMs < t)) { misses.add('taken-after-event'); return; }
      const cand = { id: row._id, stepId: ev.root, reason, eventAtMs: t, beforeDispatchedMs: bound };
      if (!win || (reason === 'lineage-terminal' && win.reason !== 'lineage-terminal')) win = cand;
    };

    for (const root of roots) {
      for (const ev of termByRoot.get(root) || []) consider(ev, 'lineage-terminal', {});
      if (row.kind === 'wake') {
        for (const ev of handByRoot.get(root) || []) consider(ev, 'handed-on', { successorDispatchedMs: ev.successorDispatchedMs });
      }
    }
    // An unresolved seed means the event's root can be any lineage: also test
    // terminals that happened before the row's first tagged entry.
    if (seed === undefined) {
      for (const [, evs] of termByRoot) {
        for (const ev of evs) {
          if (ev.rowId !== row._id && firstTaggedMs != null && ev.tMs <= firstTaggedMs && dispatchedMs < ev.tMs) misses.add('membership-unresolved');
        }
      }
    }

    if (win) {
      closes.push({
        ...win,
        ownTerminalNow: (row.feedback || []).some(f => f && isOwnTerminalEntry(f))
      });
    } else {
      const bucket = BUCKET_PRECEDENCE.find(b => misses.has(b));
      if (bucket) skippedIds[bucket].push(row._id);
    }
  }

  const skipped = Object.fromEntries(SKIP_BUCKETS.map(b => [b, skippedIds[b].length]));
  return { closes, skipped, skippedIds };
}

/**
 * LIN-4670: select the rows the take-time `superseded` closer closes (or would have closed): `closeSupersededSteps`
 * (lib/dispatch-store.js) expressed over data, for the backfill and the `false-live-rows` instrument. Same inputs and
 * output shape as `selectLineageCloses`: one workspace's lean rows, run over the CLOSERS-OFF final state.
 *
 * Events: each taken row that `takesOverTicket`, at its take (`resolvedAt`, written within milliseconds of the
 * closer's own clock: a row dispatched or taken inside that gap is the only place the two can differ).
 * Candidates at an event at T on ticket K: every step whose ROOT row (`isStepRootRow`) is on K, was dispatched before
 * the taker itself was (an earlier run; a step dispatched after the taker, its own child among them, is newer) and is not
 * the taker's step, and that was `waiting` AS OF T. "Waiting" is the step-state rule itself
 * (`stepValuesOf`, lib/step-state.js) over the rows as they stood just before T: rows dispatched before T, taken only if
 * taken before T, their entries before T, their stamps written before T. It is never the stored `stepState`, which
 * reads `stopped` once the closer has written.
 * Closed: each row of such a step, as the write filter (`closeLineageRows`) sees it at T: a member at T
 * (`storedRootAt`; a wake by its stored step id, which a wake has held since it was minted, LIN-4620), taken,
 * unstamped NOW (the write filter stamps only an unstamped row, so a row stamped since, by any closer, is not written),
 * dispatched and taken before T, with no own terminal by T. A row a later event would close too is
 * reported once, at its earliest event (the live closer stamps it there).
 *
 * @param {Array<Object>} rows  the lean rows (`_id, stepId, kind, status, issueIdentifier, dispatchedAt, resolvedAt,
 *   followUpTo, reportsTo, abort, abortTo, bookkeeping, feedback`), including every row of the steps on the tickets read
 * @returns {{closes: Array<{id: string, stepId: string, reason: string, ownTerminalNow: boolean, eventAtMs: number, beforeDispatchedMs: number}>,
 *            skipped: Object<string, number>, skippedIds: Object<string, string[]>}}
 */
export function selectSupersededCloses(rows) {
  const events = rows
    .filter(r => r && r.status === 'taken' && takesOverTicket(r))
    .map(r => {
      const tMs = toEpochMs(r.resolvedAt);
      const takerMs = toEpochMs(r.dispatchedAt);
      return {
        tMs, ticket: r.issueIdentifier, excludeId: r._id, ownStep: r.stepId || r._id,
        rootsBeforeMs: Number.isFinite(takerMs) ? Math.min(takerMs, tMs) : tMs
      };
    });
  return closesAtWaitEvents(rows, events, SUPERSEDED_REASON);
}

/**
 * LIN-4671: select the rows the ticket-write `blocker-cleared` closer closes (or would have closed):
 * `closeBlockerClearedSteps` (lib/dispatch-store.js) expressed over data, for the replay and any reader that has the
 * clearing times. Same output shape as `selectSupersededCloses`.
 *
 * The rows cannot say when a ticket's blockers cleared: that is the tracker's, read by the closer on the write
 * (`clearBlockedTickets`, lib/ticket-close-closer.js). So the events are the caller's: `clearings`, one per ticket C at
 * the time `atMs` of the Harbour write that made C's last declared blocker terminal while C had no open question.
 * Candidates at such an event: every step whose ROOT row (`isStepRootRow`) is on C, dispatched before the event and
 * `waiting` as of it (the step rule over the rows as they stood just before it, as `selectSupersededCloses` reads).
 * Closed: as `selectSupersededCloses`, each row of such a step the write filter would stamp at the event.
 *
 * @param {Array<Object>} rows  the lean rows, as `selectSupersededCloses` takes them
 * @param {Array<{ticket: string, atMs: number}>} clearings
 * @returns {ReturnType<typeof selectSupersededCloses>}
 */
export function selectBlockerClearedCloses(rows, clearings = []) {
  const events = (clearings || [])
    .filter(c => c && c.ticket)
    .map(c => ({ tMs: toEpochMs(c.atMs), ticket: c.ticket, excludeId: null, ownStep: null, rootsBeforeMs: toEpochMs(c.atMs) }));
  return closesAtWaitEvents(rows, events, BLOCKER_CLEARED_REASON);
}

/**
 * The shared body of the two "a wait ended from outside the step" selectors (LIN-4670 `superseded`, LIN-4671
 * `blocker-cleared`): at each event, earliest first, the waiting steps rooted on its ticket are closed, row by row, as
 * `closeLineageRows` (bounded by the event) would. Each event: `tMs` (when it happened), `ticket`, `rootsBeforeMs` (a
 * candidate step's root was dispatched strictly before it), `excludeId` (a root row never taken as a candidate: the
 * taker) and `ownStep` (a step never closed: the taker's own).
 */
function closesAtWaitEvents(rows, rawEvents, reason) {
  const model = buildModel(rows);
  const rootAt = (row, tMs) => (row.kind === 'wake' ? ((row?.stepId || null) || model.storedRootAt(row, tMs)) : model.storedRootAt(row, tMs));
  const events = rawEvents.filter(e => Number.isFinite(e.tMs)).sort((a, b) => a.tMs - b.tMs);

  const won = new Map(); // row id -> its close (earliest event)
  const misses = new Map(); // row id -> Set of buckets
  const miss = (id, bucket) => { if (!misses.has(id)) misses.set(id, new Set()); misses.get(id).add(bucket); };

  for (const { tMs, ticket, excludeId, ownStep, rootsBeforeMs } of events) {
    const roots = rows.filter(r => r._id !== excludeId && r.issueIdentifier === ticket && isStepRootRow(r)
      && toEpochMs(r.dispatchedAt) < rootsBeforeMs && (r.stepId || r._id) !== ownStep);
    if (roots.length === 0) continue;
    const before = stepValuesOf(rowsAsOf(rows, tMs, rootAt));
    for (const root of roots) {
      const step = root.stepId || root._id;
      if (before.get(root._id)?.stepState !== 'waiting') continue;
      for (const row of rows) {
        if (row.status !== 'taken' || row.bookkeeping || row.abort === true) continue;
        const dMs = toEpochMs(row.dispatchedAt);
        if (!Number.isFinite(dMs) || !(dMs < tMs)) continue;
        const at = rootAt(row, tMs);
        if (at === undefined) { if (row.stepId === step) miss(row._id, 'membership-unresolved'); continue; }
        if (at !== step) continue;
        if (model.ownTerminalAt(row, tMs)) { miss(row._id, 'terminal-after-event'); continue; }
        const rMs = toEpochMs(row.resolvedAt);
        if (rMs == null || !(rMs < tMs)) { miss(row._id, 'taken-after-event'); continue; }
        if (!won.has(row._id)) won.set(row._id, { id: row._id, stepId: step, reason, eventAtMs: tMs, beforeDispatchedMs: tMs });
      }
    }
  }

  const closes = [...won.values()].map(c => ({ ...c, ownTerminalNow: (model.byId.get(c.id)?.feedback || []).some(f => f && isOwnTerminalEntry(f)) }));
  const skippedIds = Object.fromEntries(SKIP_BUCKETS.map(b => [b, []]));
  for (const [id, set] of misses) {
    if (won.has(id)) continue;
    const bucket = BUCKET_PRECEDENCE.find(b => set.has(b));
    if (bucket) skippedIds[bucket].push(id);
  }
  const skipped = Object.fromEntries(SKIP_BUCKETS.map(b => [b, skippedIds[b].length]));
  return { closes, skipped, skippedIds };
}

/**
 * The rows as they stood just before `tMs` (the closers-off replay input for the step-state rule): a row dispatched at
 * or after it did not exist; one taken at or after it was still queued; only entries and a stamp written before it
 * count; its stored step id is the one it held then (`rootAt`).
 */
function rowsAsOf(rows, tMs, rootAt) {
  const out = [];
  for (const row of rows) {
    const dMs = toEpochMs(row.dispatchedAt);
    if (!Number.isFinite(dMs) || !(dMs < tMs)) continue;
    const rMs = toEpochMs(row.resolvedAt);
    const resolved = rMs != null && rMs < tMs;
    const stampMs = toEpochMs(row.bookkeeping?.at);
    const stepId = rootAt(row, tMs);
    out.push({
      ...row,
      status: resolved ? row.status : 'queued',
      stepId: stepId === undefined ? (row?.stepId || null) : stepId,
      bookkeeping: row.bookkeeping && stampMs != null && stampMs < tMs ? row.bookkeeping : null,
      feedback: (row.feedback || []).filter(f => { const ms = toEpochMs(f?.timestamp); return ms != null && ms < tMs; })
    });
  }
  return out;
}
