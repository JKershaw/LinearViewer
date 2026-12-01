/**
 * Ticket-closed closer (LIN-3366, slice C of LIN-3358).
 *
 * When a ticket reaches a terminal state (`TERMINAL_TYPES`: completed,
 * canceled, duplicate), the session rows that belong to it stop reading as live
 * work, and its open questions end (LIN-4538: `endOpenQuestionsOfTicket`, reason
 * "ticket closed", never counted as a dismissal). This is the one slice that
 * reacts to the TICKET ending.
 *
 * Shape: a pure two-phase selector plus one closer.
 *   - Phase one `closerCandidates` needs no ticket state: it applies every
 *     ineligibility that does not depend on the ticket (classification against
 *     the question standing, quiet bound, human reversals, unknown legacy
 *     digests) so a settled item never costs a provider read.
 *   - `prepareCloserCandidates` resolves legacy-digest `unknown` loops from RAW
 *     feedback before any write (fail closed).
 *   - Phase two `selectTicketCloseWork` joins on the ticket that was read.
 *   - `closeTicketRows` writes: close the session rows, then end the ticket's open
 *     questions. The two writes are independent; ending a question appends no loop feedback.
 *
 * Reversal is terminal. `withdrawalReversed` on a loop is three-state: `true`,
 * `false`, or `undefined` (a pre-ship digest that lacks the key). Absent is NOT
 * false: an unknown loop is held out of every write until raw feedback says
 * which it is. `isFreshDigest` is deliberately untouched.
 */

import { classifyLoop } from './observer-sweep.js';
import { loopLastActivityMs } from './live-console.js';
import { RECENT_ACTIVITY_MS } from './step-state.js';
import { toEpochMs } from './utils/time.js';
import { computeSupersededLoopIds } from './loop-supersede.js';
import { questionStandingOf } from './records/question-standing.js';
import { endOpenQuestionsOfTicket } from './records/question-facts.js';
import { createRecordWrites } from './records/writes.js';
import { isTerminalState } from './providers/state-map.js';
import { TERMINAL_TYPES } from './providers/models.js';
import { TICKET_CLOSED_GRACE_MS } from './lineage-closure.js';
import { redigestHistoryRows, getLoopsForWorkspace } from './pipeline-loops.js';

export const TICKET_CLOSED_REASON = 'ticket-closed';
/** Max raw re-reads per `prepareCloserCandidates` call; the rest stay `unverified` until a later call (a seam write or a re-run of the clear). */
export const LEGACY_VERIFY_CAP = 200;

const LOG = '[ticket-closer]';

/**
 * Whether a loop's current decision was reversed by a human.
 * `'reversed'` (`true`), `'clear'` (`false`, or no current decision) or
 * `'unknown'` (key absent on a loop that HAS a current decision).
 */
export function reversalState(loop) {
  if (!loop?.decision?.decision_id) return 'clear';
  if (loop.withdrawalReversed === true) return 'reversed';
  if (loop.withdrawalReversed === false) return 'clear';
  return 'unknown';
}

/**
 * LIN-4621: the loop the closer judges. Its lane is still classified per row (LIN-4623 moves the closer onto the step
 * state), so the step view (the flat step keys of a `steps` read, lib/pipeline-loops.js `_loopRecord`) is taken off and
 * `classifyLoop` sees exactly the row it saw before. Its ACTIVITY is
 * widened to its step's last activity (`stepLastActivityAt`, lib/step-state.js `lastActivityAt`: every pickup and
 * entry of the step but a stall warning), carried as the lineage's last activity: the step is what this field always
 * meant (LIN-1477's lineage heartbeat), from a source that counts every entry, not only heartbeat-format lines. So
 * `loopLastActivityMs` can only read later than before: a row whose step posted anything within the 15-minute clock
 * reads working and is left alone, and one posting within the 10-minute grace is never quiet. A loop read without
 * its step is judged as before; `prepareCloserCandidates` gives every candidate its step before anything is written.
 *
 * @param {Object} loop
 * @returns {Object}
 */
export function closerView(loop) {
  if (!loop || loop.stepLastActivityAt === undefined) return loop;
  const { stepState, stepWords, stepStatus, stepCompletedAt, runState, stepLastActivityAt, ...row } = loop;
  const stepMs = toEpochMs(stepLastActivityAt);
  if (stepMs == null) return row;
  const lineageMs = Number.isFinite(row.lineageLastActivityMs) ? row.lineageLastActivityMs : null;
  return { ...row, lineageLastActivityMs: lineageMs == null ? stepMs : Math.max(lineageMs, stepMs) };
}

/**
 * Phase one: pure, no I/O, no ticket state.
 *
 * Only session rows are candidates now (LIN-4538). A closed ticket's open questions are ended by `closeTicketRows`, not
 * chosen here, so nothing in this phase reads a ruling.
 *
 * @param {Object} p
 * @param {Map<string, 'waiting'|'settled'>} [p.questionStanding] - `questionStandingOf(recordsStore, urlKey)`
 * @returns {{rows: Array, settled: Array, unverified: string[]}}
 */
export function closerCandidates({ loops = [], questionStanding = new Map(), now } = {}) {
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const quietBefore = nowMs - TICKET_CLOSED_GRACE_MS;
  const superseded = computeSupersededLoopIds(loops);

  const rows = [];
  const settled = [];
  const unverified = new Set();

  // Rows: the reader's own blocked/silent classification is the trigger, judged on `closerView` (LIN-4621).
  for (const read of loops) {
    const loop = closerView(read);
    if (!loop?.issueIdentifier) continue;
    if (loop.source !== 'history') continue;
    // LIN-4621: the one 15-minute clock (was 1h), read against the step's activity
    // (`closerView`): a row whose step posted anything in 15 minutes is working, and
    // the 10-minute quiet bound below reads the same activity. LIN-4623 owns the
    // closer's move onto the step state.
    const lane = classifyLoop(loop, { superseded, now: nowMs, staleMs: RECENT_ACTIVITY_MS, questionStanding });
    if (lane !== 'blocked' && lane !== 'silent') continue;
    if (loopLastActivityMs(loop) > quietBefore) continue;
    const state = reversalState(loop);
    if (state === 'reversed') { settled.push({ type: 'row', loopId: loop.loopId, issueIdentifier: loop.issueIdentifier }); continue; }
    if (state === 'unknown') { unverified.add(loop.loopId); continue; }
    rows.push({ loopId: loop.loopId, issueIdentifier: loop.issueIdentifier, issueId: loop.issueId || null, issueSource: loop.issueSource ?? null });
  }

  return { rows, settled, unverified: [...unverified] };
}

/**
 * Phase one plus legacy-digest verification. Loops whose digest predates
 * `withdrawalReversed` are re-derived from RAW feedback and re-run through
 * phase one; a verification failure leaves them in `unverified` (nothing is
 * written for them this tick).
 *
 * @param {Object} p
 * @param {Object} p.dispatchStore - needs `historyCollection`
 * @param {Map<string, 'waiting'|'settled'>} [p.questionStanding] - `questionStandingOf(recordsStore, urlKey)`
 * @param {boolean} [p.persist=true] - write the healed digest back (the instrument passes false)
 * @returns {Promise<ReturnType<typeof closerCandidates> & {loops: Array}>}
 */
export async function prepareCloserCandidates({
  loops: read = [], questionStanding = new Map(), now, dispatchStore, persist = true,
  redigest = redigestHistoryRows, log = (m) => console.error(m)
} = {}) {
  const stepped = await withCandidateSteps(read, { questionStanding, now, dispatchStore, log });
  const loops = stepped.loops;
  let candidates = closerCandidates({ loops, questionStanding, now });
  candidates = { ...candidates, unverified: [...new Set([...candidates.unverified, ...stepped.unread])] };
  candidates.rows = candidates.rows.filter(r => !stepped.unread.includes(r.loopId));
  if (candidates.unverified.length === 0) return { ...candidates, loops };

  const ids = candidates.unverified.slice(0, LEGACY_VERIFY_CAP);
  let healed = null;
  try {
    if (!dispatchStore?.historyCollection) throw new Error('no historyCollection to verify against');
    healed = await redigest(ids, dispatchStore, { persist });
  } catch (err) {
    log(`${LOG} verify failure: ${err?.message || err}`);
    return { ...candidates, loops };
  }
  const missed = ids.filter(id => !healed.has(id));
  if (missed.length) log(`${LOG} verify failure: ${missed.length} row(s) missing on raw re-read (${missed.slice(0, 5).join(', ')})`);

  const patched = loops.map((l) => {
    const h = healed.get(l.loopId);
    if (!h || typeof h.feedbackDigest?.withdrawalReversed !== 'boolean') return l;
    return { ...l, withdrawalReversed: h.feedbackDigest.withdrawalReversed };
  });
  candidates = closerCandidates({ loops: patched, questionStanding, now });
  candidates = { ...candidates, unverified: [...new Set([...candidates.unverified, ...stepped.unread])] };
  candidates.rows = candidates.rows.filter(r => !stepped.unread.includes(r.loopId));
  return { ...candidates, loops: patched };
}

/**
 * LIN-4621: give every row phase one would select its step's last activity (`stepLastActivityAt`), read from the
 * store (`stepLastActivityOfIds`, the step view the proxy reads), so the closer's quiet decision (`closerView`) is the
 * step's however the caller read its loops. Only candidate rows are read: widening a row's activity can only take it
 * out of the selection, never add one. Fails closed: when the read throws, those rows are `unread` and held out of
 * every write this tick, as an unverified legacy digest is. A store without the read (a test double) is judged per
 * row, as before.
 *
 * @returns {Promise<{loops: Array, unread: string[]}>}
 */
async function withCandidateSteps(loops, { questionStanding, now, dispatchStore, log }) {
  const ids = closerCandidates({ loops, questionStanding, now }).rows.map(r => r.loopId);
  const missing = ids.filter(id => loops.find(l => l?.loopId === id)?.stepLastActivityAt === undefined);
  if (missing.length === 0 || typeof dispatchStore?.stepLastActivityOfIds !== 'function') return { loops, unread: [] };
  let activity;
  try {
    activity = await dispatchStore.stepLastActivityOfIds(missing);
  } catch (err) {
    log(`${LOG} step read failure: ${err?.message || err}`);
    return { loops, unread: missing };
  }
  // The one Loop step shape carries the time as an ISO string, as a `steps` read does (`_loopRecord`).
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  const patched = loops.map((l) => (l && activity.has(l.loopId) && l.stepLastActivityAt === undefined ? { ...l, stepLastActivityAt: iso(activity.get(l.loopId)) } : l));
  return { loops: patched, unread: [] };
}

/**
 * Phase two: join the prepared candidates on the ticket that was read.
 * Loops join on identifier.
 *
 * @param {Object} candidates
 * @param {{issueId?: string|null, identifier: string, stateType: string}} ticket
 */
export function selectTicketCloseWork(candidates, ticket) {
  const out = { rows: [] };
  if (!ticket?.identifier || !TERMINAL_TYPES.includes(ticket.stateType)) return out;
  out.rows = candidates.rows.filter(r => r.issueIdentifier === ticket.identifier);
  return out;
}

/**
 * The ticket (id, identifier, state type) from a provider write payload, which
 * may be the issue or `{success, issue}`. The state type is taken from the
 * WRITTEN issue, never inferred from the request's symbolic `stateId`; when the
 * payload lacks it, `readBack` is called once. Returns `null` when unresolved.
 */
export async function ticketFromWrite(written, { readBack } = {}) {
  const unwrap = (v) => (v && typeof v === 'object' && v.issue && typeof v.issue === 'object' ? v.issue : v);
  const pick = (issue) => {
    const stateType = issue?.state?.type;
    if (typeof stateType !== 'string' || !stateType || !issue?.identifier) return null;
    return { issueId: issue.id || null, identifier: issue.identifier, stateType };
  };
  const direct = pick(unwrap(written));
  if (direct) return direct;
  if (typeof readBack !== 'function') return null;
  try {
    const read = await readBack();
    return pick(unwrap(read?.issue ? read.issue : read));
  } catch (err) {
    console.error(`${LOG} read-back failure: ${err?.message || err}`);
    return null;
  }
}

/**
 * Write the close for one resolved terminal ticket. Does no provider IO: the
 * caller established terminality. Every error is caught and logged.
 *
 * Two writes, in order (LIN-4538):
 *   1. session rows: close the blocked/silent rows the candidates name (`closeIssueRows`);
 *   2. questions: every open question on the ticket's task ends `withdrawn`, reason "ticket closed", filed by Harbour
 *      (endOpenQuestionsOfTicket). Such an end is `self-resolved` to the escalation KPIs, never a dismissal.
 *
 * @param {Object} p
 * @param {string} p.urlKey
 * @param {{issueId: string|null, identifier: string, stateType: string}} p.ticket
 * @param {Object} p.dispatchStore
 * @param {Object} [p.recordsStore] - the question records the ticket's open questions are ended in
 * @param {Object} [p.sessionsFeedCache]
 * @param {Object} [p.agentStatusStore] - for the lean loops read when `candidates` is absent
 * @param {Object} [p.candidates] - already prepared (the one-off clear passes its own)
 * @param {number} [p.now]
 * @param {string} [p.by='ticket-closer'] - actor recorded on each row stamp (the one-off clear passes its own)
 * @returns {Promise<{closedRows: number, withdrawn: number, failures: number}>} `withdrawn` counts the questions this call ended
 */
export async function closeTicketRows({
  urlKey, ticket, dispatchStore, recordsStore = null, sessionsFeedCache = null, agentStatusStore = null,
  candidates = null, now = Date.now(), by = 'ticket-closer', log = (m) => console.error(m),
  getLoops = getLoopsForWorkspace, redigest
} = {}) {
  const result = { closedRows: 0, withdrawn: 0, failures: 0 };
  try {
    if (!urlKey || !ticket?.identifier || !TERMINAL_TYPES.includes(ticket.stateType) || !dispatchStore) return result;

    let prepared = candidates;
    if (!prepared) {
      const loops = await getLoops(urlKey, { lean: true, dispatchStore, agentStatusStore });
      const questionStanding = recordsStore ? await questionStandingOf(recordsStore, urlKey) : new Map();
      prepared = await prepareCloserCandidates({ loops, questionStanding, now, dispatchStore, log, ...(redigest ? { redigest } : {}) });
    }

    const work = selectTicketCloseWork(prepared, ticket);
    let cacheDirty = false;

    // 1. Close the session rows.
    if (work.rows.length) {
      try {
        const r = await dispatchStore.closeIssueRows(urlKey, ticket.identifier, {
          ids: work.rows.map(x => x.loopId),
          quietSince: new Date(now - TICKET_CLOSED_GRACE_MS),
          reason: TICKET_CLOSED_REASON,
          by
        });
        if (!r?.ok) { result.failures += 1; log(`${LOG} failure: closeIssueRows not ok for ${ticket.identifier}`); }
        else result.closedRows = r.closedIds.length;
      } catch (err) {
        result.failures += 1;
        log(`${LOG} failure: closeIssueRows threw for ${ticket.identifier}: ${err?.message || err}`);
      }
    }

    // 2. End the ticket's open questions (LIN-4538). Not a dismissal: see endOpenQuestionsOfTicket.
    if (recordsStore) {
      try {
        const writes = createRecordWrites({ recordsStore, isTerminalState });
        const { ended } = await endOpenQuestionsOfTicket({ recordsStore, writes, urlKey, ticket: ticket.identifier });
        result.withdrawn = ended;
        if (ended) cacheDirty = true;
      } catch (err) {
        result.failures += 1;
        log(`${LOG} failure: ending questions threw for ${ticket.identifier}: ${err?.message || err}`);
      }
    }

    if (cacheDirty) {
      try { sessionsFeedCache?.clear?.(urlKey); } catch (err) { log(`${LOG} failure: cache clear threw: ${err?.message || err}`); }
    }
  } catch (err) {
    result.failures += 1;
    log(`${LOG} failure: ${err?.message || err}`);
  }
  return result;
}

/**
 * Build the `onTicketWrite` dep the write seams call (fire-and-forget by the
 * caller). Resolves the ticket from the written payload (one read-back at most),
 * and closes only when its state is terminal.
 */
export function createOnTicketWrite({ dispatchStore, recordsStore, sessionsFeedCache, agentStatusStore, now = Date.now, closeRows = closeTicketRows } = {}) {
  return async function onTicketWrite({ urlKey, written = null, readBack } = {}) {
    const ticket = await ticketFromWrite(written, { readBack });
    if (!ticket || !TERMINAL_TYPES.includes(ticket.stateType)) return null;
    return closeRows({ urlKey, ticket, dispatchStore, recordsStore, sessionsFeedCache, agentStatusStore, now: now() });
  };
}
