// SPDX-License-Identifier: AGPL-3.0-or-later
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
 * LIN-4671 (piece 2 of LIN-4665): the same write also ends the waits it unblocks. When the written ticket B is
 * terminal, `clearBlockedTickets` closes, for each ticket C that B blocks (a tracker-declared `blocks` relation), C's
 * stored-`waiting` steps with reason `blocker-cleared`, but only once every declared blocker of C is terminal and C has
 * no open question. Cheap first: a workspace with no waiting step on another ticket costs no tracker read. The tracker
 * is read through the `readRelations` the seam passes (`relationsReaderFor`); without one nothing is read or closed.
 *
 * Reversal is terminal. `withdrawalReversed` on a loop is three-state: `true`,
 * `false`, or `undefined` (a pre-ship digest that lacks the key). Absent is NOT
 * false: an unknown loop is held out of every write until raw feedback says
 * which it is. `isFreshDigest` is deliberately untouched.
 */

import { classifyLoop } from './observer-sweep.js';
import { toEpochMs } from './utils/time.js';
import { computeSupersededLoopIds } from './loop-supersede.js';
import { questionStandingOf } from './records/question-standing.js';
import { endOpenQuestionsOfTicket, ticketHasOpenQuestion } from './records/question-facts.js';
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

  // Rows: the reader's own blocked/silent classification is the trigger.
  for (const loop of loops) {
    if (!loop?.issueIdentifier) continue;
    if (loop.source !== 'history') continue;
    // LIN-4623: the lane is the step's, so a loop read without its step view (a read that did not pass `steps`) cannot
    // be judged and is never a candidate (`prepareCloserCandidates` holds it out as unverified, `unreadSteps`).
    if (loop.stepState === undefined) continue;
    // LIN-4623: the step-state rule's answer, read as the step's own STORED state (`runAdjusted: false`): the closer
    // stamps rows, so a quiet worker left behind by an ended run is still closed and its stored state follows. The
    // quiet bound reads the same clock input as the lane (`stepLastActivityAt`, the step's last activity).
    const lane = classifyLoop(loop, { superseded, now: nowMs, questionStanding, runAdjusted: false });
    if (lane !== 'blocked' && lane !== 'silent') continue;
    if ((toEpochMs(loop.stepLastActivityAt) ?? 0) > quietBefore) continue;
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
  const loops = read;
  // A loop read without its step view is held out as unverified (`unreadSteps`), never re-read as a legacy digest.
  const unread = unreadSteps(loops);
  const holdOut = (c) => ({ ...c, unverified: [...new Set([...c.unverified, ...unread])] });
  let candidates = closerCandidates({ loops, questionStanding, now });
  if (candidates.unverified.length === 0) return { ...holdOut(candidates), loops };

  const ids = candidates.unverified.slice(0, LEGACY_VERIFY_CAP);
  let healed = null;
  try {
    if (!dispatchStore?.historyCollection) throw new Error('no historyCollection to verify against');
    healed = await redigest(ids, dispatchStore, { persist });
  } catch (err) {
    log(`${LOG} verify failure: ${err?.message || err}`);
    return { ...holdOut(candidates), loops };
  }
  const missed = ids.filter(id => !healed.has(id));
  if (missed.length) log(`${LOG} verify failure: ${missed.length} row(s) missing on raw re-read (${missed.slice(0, 5).join(', ')})`);

  const patched = loops.map((l) => {
    const h = healed.get(l.loopId);
    if (!h || typeof h.feedbackDigest?.withdrawalReversed !== 'boolean') return l;
    return { ...l, withdrawalReversed: h.feedbackDigest.withdrawalReversed };
  });
  candidates = closerCandidates({ loops: patched, questionStanding, now });
  return { ...holdOut(candidates), loops: patched };
}

/**
 * LIN-4623: the history loops read without their step view (`stepState`, a `steps` read, lib/pipeline-loops.js). The
 * closer's lane is the step's (`classifyLoop`), so such a loop cannot be judged: it is held out of every write this
 * tick, as an unverified legacy digest is, never closed on its per-row activity (the LIN-4621 guarantee, which read the
 * step's activity separately, `withCandidateSteps`, until the closer read the step itself).
 *
 * @param {Array<Object>} loops
 * @returns {string[]}
 */
function unreadSteps(loops) {
  return loops.filter(l => l?.issueIdentifier && l.source === 'history' && l.stepState === undefined).map(l => l.loopId);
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
      // LIN-4623: `steps`: each loop carries its step view, which the lane is read from.
      const loops = await getLoops(urlKey, { lean: true, steps: true, dispatchStore, agentStatusStore });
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
 * LIN-4671: the most blocked tickets one write reads the tracker for. Checking "all of C's blockers are terminal" is
 * one relations read per blocked ticket C that has a waiting step; a write that unblocks more than this many waiting
 * tickets clears the first `BLOCKED_TICKET_READ_CAP` (in B's relation order) and logs the rest, which stay waiting
 * until their own ticket is written or a newer run takes them over (LIN-4670).
 */
export const BLOCKED_TICKET_READ_CAP = 10;

const BLOCKER_LOG = '[blocker-closer]';
const BLOCKED_BY_TYPES = new Set(['blocked-by', 'blocked_by']);

/**
 * The relations reader a write seam passes to `onTicketWrite` (LIN-4671): reads one issue's relations (by id or
 * identifier) in the provider's `relations()` shape, or `null` when the provider has no relations read, in which case
 * the blocker-cleared closer reads nothing and closes nothing.
 * @param {Object|null} provider
 * @param {*} scope - the call scope (token) the seam already holds for its write
 * @returns {((issueRef: string) => Promise<Object|null>)|null}
 */
export function relationsReaderFor(provider, scope) {
  if (!provider || typeof provider.supports !== 'function' || typeof provider.relations !== 'function') return null;
  if (!provider.supports('relations')) return null;
  return (issueRef) => provider.relations(scope, issueRef);
}

const nodesOf = (conn) => (Array.isArray(conn) ? conn : (Array.isArray(conn?.nodes) ? conn.nodes : []));
const refOf = (issue) => (issue?.identifier ? { identifier: issue.identifier, stateType: issue?.state?.type ?? null } : null);

/**
 * The tickets an issue blocks, from its `relations()` read. Every provider says "X blocks Y" as a `blocks` relation on
 * X (Linear, Jira, Local); Local also stores "Y blocked-by X" as an outgoing relation on Y, which reads on X as an
 * inverse `blocked-by` (lib/providers/local/index.js reads both encodings for `blockedBy`).
 * @returns {string[]} identifiers, de-duplicated, in relation order
 */
export function ticketsBlockedBy(rel) {
  const out = [
    ...nodesOf(rel?.relations).filter(r => r?.type === 'blocks').map(r => refOf(r.relatedIssue)),
    ...nodesOf(rel?.inverseRelations).filter(r => BLOCKED_BY_TYPES.has(r?.type)).map(r => refOf(r.issue))
  ].filter(Boolean).map(r => r.identifier);
  return [...new Set(out)];
}

/**
 * The declared blockers of an issue, from its `relations()` read: an inverse `blocks` ("X blocks this") and, for
 * Local, an outgoing `blocked-by`. Each with the state type the read carries (`null` when it carries none).
 * @returns {Array<{identifier: string, stateType: string|null}>}
 */
export function blockersOf(rel) {
  return [
    ...nodesOf(rel?.inverseRelations).filter(r => r?.type === 'blocks').map(r => refOf(r.issue)),
    ...nodesOf(rel?.relations).filter(r => BLOCKED_BY_TYPES.has(r?.type)).map(r => refOf(r.relatedIssue))
  ].filter(Boolean);
}

/**
 * LIN-4671: end the waits a terminal write unblocks. For the written terminal ticket B, each ticket C that B blocks
 * and that has a stored-`waiting` step (by the step's root row) is judged:
 *   - every declared blocker of C other than B reads terminal (B itself is terminal by this write, whatever a
 *     lagging read says), and C's relations read is whole (not `truncated`) and not trashed;
 *   - C's task has no open question (`ticketHasOpenQuestion`): a question is something for the person to do;
 * and only then are C's waiting steps stamped `blocker-cleared` (`closeBlockerClearedSteps`).
 *
 * Cheap first: the stored-state read (`ticketsWithWaitingSteps`) comes before any tracker read, so a workspace with no
 * waiting step on another ticket costs none. Then one read of B's relations, then one per blocked waiting ticket, at
 * most `BLOCKED_TICKET_READ_CAP`. No `readRelations` (a provider without relations), an unreadable or failing read, an
 * unreadable question store: each leaves C waiting. Never throws; failures are logged and counted.
 *
 * @param {Object} p
 * @param {string} p.urlKey
 * @param {{issueId?: string|null, identifier: string, stateType: string}} p.ticket - the written ticket B
 * @param {Function|null} p.readRelations - `relationsReaderFor(provider, scope)`
 * @param {Object} p.dispatchStore - `ticketsWithWaitingSteps`, `closeBlockerClearedSteps`
 * @param {Object} [p.recordsStore]
 * @param {Object} [p.sessionsFeedCache]
 * @param {number} [p.now]
 * @returns {Promise<{cleared: string[], held: Array<{ticket: string, why: string}>, closedRows: number, reads: number, failures: number}>}
 */
export async function clearBlockedTickets({
  urlKey, ticket, readRelations = null, dispatchStore, recordsStore = null, sessionsFeedCache = null,
  now = Date.now(), cap = BLOCKED_TICKET_READ_CAP, log = (m) => console.error(m)
} = {}) {
  const result = { cleared: [], held: [], closedRows: 0, reads: 0, failures: 0 };
  const hold = (c, why) => result.held.push({ ticket: c, why });
  try {
    if (typeof readRelations !== 'function') return result;
    if (!urlKey || !ticket?.identifier || !TERMINAL_TYPES.includes(ticket.stateType)) return result;
    if (typeof dispatchStore?.ticketsWithWaitingSteps !== 'function' || typeof dispatchStore?.closeBlockerClearedSteps !== 'function') return result;

    const waiting = await dispatchStore.ticketsWithWaitingSteps(urlKey);
    waiting.delete(ticket.identifier);
    if (waiting.size === 0) return result;

    result.reads += 1;
    const own = await readRelations(ticket.issueId || ticket.identifier);
    if (!own) return result;
    const blocked = ticketsBlockedBy(own).filter(c => waiting.has(c));
    if (blocked.length > cap) log(`${BLOCKER_LOG} ${ticket.identifier} unblocks ${blocked.length} waiting tickets; the first ${cap} are read, ${blocked.slice(cap).join(', ')} stay waiting`);
    for (const c of blocked.slice(cap)) hold(c, 'cap');

    let closedAny = false;
    for (const c of blocked.slice(0, cap)) {
      try {
        result.reads += 1;
        const rel = await readRelations(c);
        if (!rel) { hold(c, 'unread'); continue; }
        if (rel.trashed) { hold(c, 'trashed'); continue; }
        if (rel.truncated) { hold(c, 'truncated'); continue; }
        const open = blockersOf(rel).filter(b => b.identifier !== ticket.identifier && !TERMINAL_TYPES.includes(b.stateType));
        if (open.length) { hold(c, 'blocker-open'); continue; }
        if (!recordsStore) { hold(c, 'questions-unread'); continue; }
        if (await ticketHasOpenQuestion({ recordsStore, urlKey, ticket: c })) { hold(c, 'open-question'); continue; }
        const ids = await dispatchStore.closeBlockerClearedSteps(urlKey, c, new Date(now));
        result.cleared.push(c);
        result.closedRows += ids.length;
        if (ids.length) closedAny = true;
      } catch (err) {
        result.failures += 1;
        hold(c, 'failed');
        log(`${BLOCKER_LOG} failure: ${c} (unblocked by ${ticket.identifier}) left waiting: ${err?.message || err}`);
      }
    }
    if (closedAny) {
      try { sessionsFeedCache?.clear?.(urlKey); } catch (err) { log(`${BLOCKER_LOG} failure: cache clear threw: ${err?.message || err}`); }
    }
  } catch (err) {
    result.failures += 1;
    log(`${BLOCKER_LOG} failure: ${ticket?.identifier}: ${err?.message || err}`);
  }
  return result;
}

/**
 * Build the `onTicketWrite` dep the write seams call (fire-and-forget by the
 * caller). Resolves the ticket from the written payload (one read-back at most),
 * and closes only when its state is terminal: its own rows and questions
 * (`closeRows`), then the waits it unblocks (`clearBlocked`, LIN-4671, through the
 * seam's `readRelations`). The second runs even when the first rejects; the
 * rejection is still the caller's to catch.
 */
export function createOnTicketWrite({ dispatchStore, recordsStore, sessionsFeedCache, agentStatusStore, now = Date.now, closeRows = closeTicketRows, clearBlocked = clearBlockedTickets } = {}) {
  return async function onTicketWrite({ urlKey, written = null, readBack, readRelations = null } = {}) {
    const ticket = await ticketFromWrite(written, { readBack });
    if (!ticket || !TERMINAL_TYPES.includes(ticket.stateType)) return null;
    const at = now();
    let closed;
    let fault = null;
    try {
      closed = await closeRows({ urlKey, ticket, dispatchStore, recordsStore, sessionsFeedCache, agentStatusStore, now: at });
    } catch (err) {
      fault = err;
    }
    const blockerCleared = await clearBlocked({ urlKey, ticket, readRelations, dispatchStore, recordsStore, sessionsFeedCache, now: at });
    if (fault) throw fault;
    return { ...(closed || {}), blockerCleared };
  };
}
