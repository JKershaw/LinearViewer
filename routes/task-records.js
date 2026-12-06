// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4494 (piece 3): a signed-in person's record writes from the task page, through the session (no token).
 *
 *   POST /workspace/:urlKey/task/:identifier/records        add a finding or question on this task (kind, text, to)
 *   POST /workspace/:urlKey/task/:identifier/records/child  add a child task under this task (done-when)
 *   POST /workspace/:urlKey/task/:identifier/records/asked  replace the request this ticket's task holds (`asked`, LIN-4760)
 *   POST /workspace/:urlKey/records/:id/end                 end an open record (state, reason, into), as the page offers (pageEndsOf)
 *   POST /workspace/:urlKey/records/:id/supersede           supersede an open lesson or decision with new words
 *
 * Every write goes through the one checked pipeline (lib/records/writes.js) with `by` = `person:<canonical account>`,
 * read from the session, never from the body. Forms post plainly (no script needed): a written or refused write
 * answers 303 back to the task page's Records section, and a refusal carries its first problem in `records_refused`.
 * LIN-4552: the end route also answers a JSON post in JSON (Home's note "clear"; LIN-4708: the Notes page's Clear and Decline),
 * with no page to go back to.
 * A guest has no session account and gets no route (the guest route is /t/:token, which never reaches here).
 *
 * The first write on a ticket with no task record makes that task here, through the pipeline's `ensureTickets` (a page
 * GET never does): the body names the ticket, the pipeline reads it through the session's own tracker binding
 * (`readSessionTicket`) and makes its task, and the record is filed under it. A second write finds that task.
 *
 * LIN-4760: replacing the request is a revise of the ticket's task record (`asked`), which only a person may write
 * (lib/records/check.js askedWriterProblems). It needs the task to exist: a ticket with no task is refused, since its first
 * record makes the task with the description as it then stands. The filed words stay as the task's earlier version.
 *
 * Supersede is two writes: the new record, then the end of the old one into it. The new record's id is derived from the
 * old one's, so a retry after a failed end finds the record it already made and does not make a second.
 */
import { Router } from 'express';
import { isValidIssueId, resolveIssueBinding } from '../lib/workspace.js';
import { taskPageHref } from '../lib/task-page-href.js';
import { jsonError } from '../lib/errors.js';
import { createRecordWrites } from '../lib/records/writes.js';
import { askedOf } from '../lib/asked-of.js';
import { fixedIdOf } from '../lib/records/refs.js';
import { KINDS } from '../lib/records/check.js';
import { ADDABLE, SUPERSEDABLE, pageEndsOf, pageEndRefusal } from '../lib/render-task-records.js';
import { RecordsNotFound, RecordsVersionConflict } from '../lib/records-store.js';
import { isTerminalState } from '../lib/providers/state-map.js';
import { STAGE_KINDS } from '../lib/prompts/stage-kinds.js';
import { trackerPortOf } from '../lib/records-tracker.js';

/** The person a session writes as: `person:<canonical account id>` (a merged account writes as its canonical one). */
export async function personWriterOf(req, accountStore) {
  const accountId = req.session?.accountId;
  if (!accountId) return null;
  let canonical = accountId;
  try {
    canonical = (accountStore && (await accountStore.resolveCanonicalAccountId(accountId))) || accountId;
  } catch {
    // An account the store cannot resolve writes as itself: it is the person's own session, not a guess at another.
  }
  return { by: `person:${canonical}`, pass: null };
}

/**
 * LIN-4532: the session person's canonical account id (the `<account>` of `personWriterOf`'s `person:<account>`), the id a
 * question record is addressed to and the answer route files under. null without a signed-in session.
 */
export async function personAccountIdOf(req, accountStore) {
  const writer = await personWriterOf(req, accountStore);
  return writer ? writer.by.slice('person:'.length) : null;
}

const trimmed = (x) => (typeof x === 'string' ? x.trim() : '');

/** LIN-4760: the reason every request replaced from the task page carries (the pipeline needs one; the form asks none). */
export const ASKED_REPLACED_REASON = 'the request replaced from the task page';
/** LIN-4760: the refusal for a ticket with no task record yet: nothing holds a request to replace. */
export const ASKED_NO_TASK = 'This ticket has no task record yet, so there is no request to replace: its first record takes the description as it now stands';

/**
 * The tracker read for a session write (the ticket's identifier, title, description, state and parent), through the
 * workspace's own active binding, the same one the task page reads its ticket through (routes/task-page.js). A read
 * that fails throws, and the pipeline names the ticket as unreadable: nothing is guessed at.
 */
export async function readSessionTicket(req, ref) {
  const { provider, callScope } = resolveIssueBinding(req.workspace, null);
  const context = await provider.fetchRecommendationContext(callScope, ref, { noDescend: true });
  return context?.issue ?? null;
}

/**
 * LIN-4503: the outward port for a session write (a child task's ticket, a plan's summary), over the workspace's own binding:
 * the one the task page reads its ticket through. A session with no binding throws, and the write names the tracker as unreachable.
 */
export function sessionTrackerFor(req) {
  const { provider, callScope } = resolveIssueBinding(req.workspace, null);
  return trackerPortOf({ provider, scope: callScope, changedBy: { urlKey: req.workspace.urlKey, accountId: req.session?.accountId ?? null, workspace: req.workspace } });
}

/**
 * The record writer a session's routes share (this file's and routes/question-answers.js): one place for how it is configured, so
 * a new option reaches every session route at once.
 * @param {Object} deps
 * @param {import('../lib/records-store.js').RecordsStore} deps.recordsStore
 * @param {(urlKey: string) => Promise<{accountId: string, name: string}[]>} [deps.listPeople]
 * @param {(req: object, ref: string) => Promise<object|null>} [deps.readTicket]
 * @param {(req: object) => object} [deps.tracker]
 */
export function sessionRecordWrites({ recordsStore, listPeople = async () => [], readTicket = readSessionTicket, tracker = sessionTrackerFor }) {
  return createRecordWrites({
    recordsStore,
    isTerminalState,
    readTicket,
    askedText: askedOf,
    stageKinds: Object.keys(STAGE_KINDS),
    listPeople,
    tracker,
  });
}

/**
 * @param {Object} deps
 * @param {Function} deps.workspaceFromUrl - the workspace middleware (lib/workspace.js)
 * @param {import('../lib/records-store.js').RecordsStore} deps.recordsStore
 * @param {{resolveCanonicalAccountId: Function}} [deps.accountStore]
 * @param {(urlKey: string) => Promise<{accountId: string, name: string}[]>} [deps.listPeople]
 * @param {(req: object, ref: string) => Promise<object|null>} [deps.readTicket] - the tracker read a ticket's first write
 *   needs; the session's own binding (`readSessionTicket`) when omitted
 */
export function createTaskRecordsRoutes({ workspaceFromUrl, recordsStore, accountStore = null, listPeople = async () => [], readTicket = readSessionTicket, tracker = sessionTrackerFor }) {
  if (!recordsStore) throw new Error('task records routes: recordsStore is required');
  const router = Router();
  const writes = sessionRecordWrites({ recordsStore, listPeople, readTicket, tracker });

  const backTo = (urlKey, identifier, query = '') => `${taskPageHref({ urlKey, identifier })}${query}#task-records`;
  const refusedTo = (urlKey, identifier, problems) => backTo(urlKey, identifier, `?records_refused=${encodeURIComponent(problems[0]?.message || 'refused').slice(0, 300)}`);

  /** Owner or member only: a signed-in session with a person to write as. Anything else is a 403, never a write. */
  async function writerOrRefuse(req, res) {
    const writer = await personWriterOf(req, accountStore);
    if (!writer) { jsonError(res, 403, 'Sign in to add or end records'); return null; }
    return writer;
  }

  router.post('/workspace/:urlKey/task/:identifier/records', workspaceFromUrl, async (req, res) => {
    const { urlKey } = req.workspace;
    const { identifier } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    const writer = await writerOrRefuse(req, res);
    if (!writer) return undefined;
    try {
      const kind = trimmed(req.body?.kind);
      const field = ADDABLE[kind];
      if (!field) return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'a record on a task is a finding or a question' }]));
      // `in` names the ticket: the pipeline makes its task on the first write, or finds the one it has.
      const input = { in: identifier, [field]: trimmed(req.body?.text), ...(trimmed(req.body?.to) ? { to: trimmed(req.body.to) } : {}) };
      const result = await writes.add({ ctx: req, urlKey, kind, input, by: writer.by, pass: writer.pass });
      if (result.problems) return res.redirect(303, refusedTo(urlKey, identifier, result.problems));
      return res.redirect(303, backTo(urlKey, identifier));
    } catch (err) {
      console.error('Task records add error:', err?.message || err);
      return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'The records store is unavailable; try again' }]));
    }
  });

  router.post('/workspace/:urlKey/task/:identifier/records/child', workspaceFromUrl, async (req, res) => {
    const { urlKey } = req.workspace;
    const { identifier } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    const writer = await writerOrRefuse(req, res);
    if (!writer) return undefined;
    try {
      const doneWhen = trimmed(req.body?.['done-when']);
      const result = await writes.add({ ctx: req, urlKey, kind: 'task', input: { in: identifier, 'done-when': doneWhen }, by: writer.by, pass: writer.pass });
      if (result.problems) return res.redirect(303, refusedTo(urlKey, identifier, result.problems));
      // LIN-4503: a child the record made gets its ticket here; a failure is only logged here (the page shows no notice), and the next dispatch of the parent retries it.
      if (result.ticket?.error) console.warn(`[records] child task on ${identifier} has no ticket yet: ${result.ticket.error}`);
      return res.redirect(303, backTo(urlKey, identifier));
    } catch (err) {
      console.error('Task records child error:', err?.message || err);
      return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'The records store is unavailable; try again' }]));
    }
  });

  // LIN-4760: a person replaces the request a ticket's task holds. The words are kept as written (a textarea's CRLF read as
  // LF, so they match a description the tracker gave), and a blank one is refused by the pipeline.
  router.post('/workspace/:urlKey/task/:identifier/records/asked', workspaceFromUrl, async (req, res) => {
    const { urlKey } = req.workspace;
    const { identifier } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    const writer = await writerOrRefuse(req, res);
    if (!writer) return undefined;
    try {
      const taskId = await recordsStore.taskForTicket(urlKey, identifier);
      if (!taskId) return res.redirect(303, refusedTo(urlKey, identifier, [{ message: ASKED_NO_TASK }]));
      const asked = typeof req.body?.asked === 'string' ? req.body.asked.replace(/\r\n?/g, '\n') : '';
      const result = await writes.revise({ ctx: req, urlKey, id: taskId, input: { asked, reason: ASKED_REPLACED_REASON }, by: writer.by, pass: writer.pass });
      if (result.problems) return res.redirect(303, refusedTo(urlKey, identifier, result.problems));
      return res.redirect(303, backTo(urlKey, identifier));
    } catch (err) {
      if (err instanceof RecordsVersionConflict) return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'That task changed while you were writing; reload and try again' }]));
      console.error('Task records asked error:', err?.message || err);
      return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'The records store is unavailable; try again' }]));
    }
  });

  router.post('/workspace/:urlKey/records/:id/end', workspaceFromUrl, async (req, res) => {
    const { urlKey } = req.workspace;
    // LIN-4552: a script's end (LIN-4708: Clear and Decline on the Notes page, public/notes-page.js; LIN-4709 took Home's
    // "clear" away with Home's notes) posts JSON and is answered in JSON: 200 with the
    // record's id and end, or the refusal's status with its first problem as `error`. It needs no `identifier`, which only names
    // the page a form post goes back to. A form post is answered as before: a 303 back to the task page's Records section.
    const json = req.is('application/json') === 'application/json';
    const identifier = trimmed(req.body?.identifier);
    if (!json && !isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    const writer = await writerOrRefuse(req, res);
    if (!writer) return undefined;
    const refuse = (status, problems) => (json
      ? res.status(status).json({ error: problems[0]?.message || 'refused', problems })
      : res.redirect(303, refusedTo(urlKey, identifier, problems)));
    try {
      const input = { state: trimmed(req.body?.state), reason: trimmed(req.body?.reason), ...(trimmed(req.body?.into) ? { into: trimmed(req.body.into) } : {}) };
      // LIN-4550, LIN-4554: the page ends a record only as its form offers (pageEndsOf, lib/render-task-records.js, the one rule).
      // An end of the kind it does not offer belongs to another surface (a question's card answers or dismisses it; only the run
      // that asked withdraws it), and is refused here naming that surface. An end the kind does not have at all is left to the
      // checked pipeline, which names it.
      const prev = await recordsStore.current(urlKey, req.params.id);
      const kindEnds = KINDS.kinds[prev?.kind]?.ends || [];
      if (prev && kindEnds.includes(input.state) && !pageEndsOf(prev).includes(input.state)) {
        return refuse(422, [{ message: pageEndRefusal(input.state) }]);
      }
      const result = await writes.end({ urlKey, id: req.params.id, input, by: writer.by, pass: writer.pass });
      if (result.problems) return refuse(422, result.problems);
      if (json) return res.json({ ok: true, id: req.params.id, state: input.state });
      return res.redirect(303, backTo(urlKey, identifier));
    } catch (err) {
      if (err instanceof RecordsNotFound) return refuse(404, [{ message: 'That record is not in this workspace' }]);
      if (err instanceof RecordsVersionConflict) return refuse(409, [{ message: 'That record changed while you were writing; reload and try again' }]);
      console.error('Task records end error:', err?.message || err);
      return refuse(503, [{ message: 'The records store is unavailable; try again' }]);
    }
  });

  router.post('/workspace/:urlKey/records/:id/supersede', workspaceFromUrl, async (req, res) => {
    const { urlKey } = req.workspace;
    const identifier = trimmed(req.body?.identifier);
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    const writer = await writerOrRefuse(req, res);
    if (!writer) return undefined;
    try {
      const prev = await recordsStore.current(urlKey, req.params.id);
      if (!prev) return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'That record is not in this workspace' }]));
      if (prev.ended) return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'That record has already ended' }]));
      const field = SUPERSEDABLE[prev.kind];
      if (!field) return res.redirect(303, refusedTo(urlKey, identifier, [{ message: `a ${prev.kind} cannot be superseded from the task page; a lesson or a decision can` }]));
      const newId = fixedIdOf(prev.kind, prev.id, 'supersede');
      const to = trimmed(req.body?.to) || prev.to;
      const input = { [field]: trimmed(req.body?.[field]), ...(prev.in ? { in: prev.in } : {}), ...(to ? { to } : {}) };
      const made = await writes.add({ urlKey, kind: prev.kind, input, by: writer.by, pass: writer.pass, fixedId: newId });
      if (made.problems) return res.redirect(303, refusedTo(urlKey, identifier, made.problems));
      const ended = await writes.end({ urlKey, id: prev.id, input: { state: 'superseded', reason: 'superseded from the task page', into: newId }, by: writer.by, pass: writer.pass });
      if (ended.problems) return res.redirect(303, refusedTo(urlKey, identifier, ended.problems));
      return res.redirect(303, backTo(urlKey, identifier));
    } catch (err) {
      console.error('Task records supersede error:', err?.message || err);
      return res.redirect(303, refusedTo(urlKey, identifier, [{ message: 'The records store is unavailable; try again' }]));
    }
  });

  return router;
}
