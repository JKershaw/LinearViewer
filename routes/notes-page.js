/**
 * LIN-4708 (LIN-4706 piece 1 of 2): the Notes page and its make-a-task action.
 *
 *   GET  /workspace/:urlKey/notes                  every open note (finding) addressed to the signed-in owner, newest first
 *   POST /workspace/:urlKey/notes/:id/make-task    hand that note on into a new task addressed to the project
 *
 * Clear and Decline need no route of their own: they end the note through the records end route (routes/task-records.js,
 * `POST /workspace/:urlKey/records/:id/end`, JSON), as Home's clear does.
 *
 * Owner only, by the Notes place's own predicate (lib/places.js `notes`, `who`: run controls, the people Home's Waiting on you is
 * shown to), so the rail and the route cannot disagree about who has the page: anyone else gets a 403 on
 * both routes and no note text. A note is the signed-in person's own: the reader is scoped to `person:<canonical account>`
 * (lib/open-questions.js openFindingsFor), and make-a-task admits only an open finding addressed to that same account, so a note
 * addressed to someone else is refused and nothing is written.
 *
 * The page reads the store and, for each note's task, the tracker's title and state: the held issue set first (a read, no provider
 * call), then the bounded lookup (lib/question-task-titles.js factsFor) with a larger allowance than the 5 s readers' 8, since the
 * page is loaded once. A lookup still running when its wait ends fills the cache, and the state shows on reload; the page never
 * waits on the tracker past that wait. The GET never makes a task (docs/areas/records.md).
 */
import { Router } from 'express';
import { jsonError } from '../lib/errors.js';
import { requestFeatureFlags } from '../lib/run-controls.js';
import { placeFor } from '../lib/places.js';
import { openFindingsFor, titlesFromIssues, statesFromIssues } from '../lib/open-questions.js';
import { makeTaskOfFinding } from '../lib/records/make-task.js';
import { renderNotesPage } from '../lib/render-notes-page.js';
import { personWriterOf } from './task-records.js';
import { backlogRecordWrites } from './project-page.js';

/**
 * How many new tracker lookups one page load may start (the 5 s readers start 8). Bounded, so one cold load cannot start a call
 * per task at once and meet a tracker's rate limit; the rest fill on a later load (plan-review note 5).
 */
export const NOTES_LOOKUP_ALLOWANCE = 24;

const OWNER_ONLY = 'Notes are for the workspace owner';
const NOTES = placeFor('notes');

/**
 * @param {Object} deps
 * @param {Function} deps.workspaceFromUrl
 * @param {Function} deps.getDeployInfo
 * @param {Function} deps.getOpenRouterSource
 * @param {import('../lib/records-store.js').RecordsStore} deps.recordsStore
 * @param {{resolveCanonicalAccountId: Function}} [deps.accountStore]
 * @param {(urlKey: string) => Promise<{accountId: string, name: string}[]>} [deps.listPeople]
 * @param {{factsFor: Function}|null} [deps.questionTaskTitles] - the bounded tracker lookup (lib/question-task-titles.js)
 * @param {(urlKey: string) => {complete: boolean, issues?: Array}} [deps.readTaskFacts] - the held issue set (taskFacts.read)
 * @param {(req: object) => Promise<Object>} [deps.featureFlagsOf] - the page's flags (requestFeatureFlags)
 * @param {() => Date} [deps.now]
 */
export function createNotesPageRoutes({
  workspaceFromUrl, getDeployInfo, getOpenRouterSource, recordsStore, accountStore = null, listPeople = async () => [],
  questionTaskTitles = null, readTaskFacts = () => ({ complete: false }), featureFlagsOf = requestFeatureFlags, now = () => new Date(),
}) {
  if (!recordsStore) throw new Error('notes page routes: recordsStore is required');
  const router = Router();
  const writes = backlogRecordWrites({ recordsStore, listPeople });

  const backTo = (urlKey, query = '') => `/workspace/${encodeURIComponent(urlKey)}/notes${query}`;
  const refusedTo = (urlKey, message) => backTo(urlKey, `?refused=${encodeURIComponent(String(message).slice(0, 300))}`);

  /** The owner's flags, or null after a 403 (no note text for anyone else). */
  async function ownerFlagsOrRefuse(req, res) {
    const featureFlags = await featureFlagsOf(req);
    if (!NOTES.who(featureFlags || {})) { jsonError(res, 403, OWNER_ONLY); return null; }
    return featureFlags;
  }

  router.get('/workspace/:urlKey/notes', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const { urlKey } = workspace;
    try {
      const featureFlags = await ownerFlagsOrRefuse(req, res);
      if (!featureFlags) return undefined;
      const writer = await personWriterOf(req, accountStore);
      const accountId = writer ? writer.by.slice('person:'.length) : null;
      // The held issue set when it is complete (no provider call), then the bounded lookup for what it does not hold.
      let held = null;
      try { held = readTaskFacts(urlKey); } catch { held = null; }
      const issues = held?.complete ? held.issues : null;
      const lookupFacts = questionTaskTitles && typeof questionTaskTitles.factsFor === 'function'
        ? (tickets) => questionTaskTitles.factsFor(workspace, tickets, { maxPerCall: NOTES_LOOKUP_ALLOWANCE })
        : null;
      const at = now();
      const notes = await openFindingsFor({
        recordsStore, urlKey, accountId, listPeople, now: () => at,
        titlesOf: issues ? titlesFromIssues(issues) : null,
        statesOf: issues ? statesFromIssues(issues) : null,
        lookupFacts,
      });
      const html = renderNotesPage({
        urlKey,
        notes,
        now: at,
        refused: typeof req.query.refused === 'string' ? req.query.refused.slice(0, 300) : null,
      }, {
        deployInfo: getDeployInfo(),
        workspaces: req.session?.workspaces,
        featureFlags,
        openRouterSource: getOpenRouterSource(req),
      });
      res.set('Cache-Control', 'no-store');
      return res.send(html);
    } catch (err) {
      console.error('Notes page error:', err?.message || err);
      return jsonError(res, 500, 'Could not load your notes');
    }
  });

  router.post('/workspace/:urlKey/notes/:id/make-task', workspaceFromUrl, async (req, res) => {
    const { urlKey } = req.workspace;
    // A script's post (public/notes-page.js) is answered in JSON; a plain form post 303s back to the page.
    const json = req.is('application/json') === 'application/json';
    const refuse = (status, message) => (json ? res.status(status).json({ error: message }) : res.redirect(303, refusedTo(urlKey, message)));
    try {
      const featureFlags = await ownerFlagsOrRefuse(req, res);
      if (!featureFlags) return undefined;
      const writer = await personWriterOf(req, accountStore);
      if (!writer) return jsonError(res, 403, 'Sign in to act on your notes');
      // The body is the backlog's (lib/records/make-task.js); only the precondition is Notes': the signed-in person's own note.
      const out = await makeTaskOfFinding({
        recordsStore, writes, urlKey, id: req.params.id, by: writer.by,
        admits: (finding) => finding.to === writer.by,
        refusal: 'That is not an open note addressed to you',
        reason: 'made a task from Notes',
      });
      if (out.refused) return refuse(422, out.refused);
      if (json) return res.json({ ok: true, id: req.params.id, taskId: out.taskId });
      return res.redirect(303, backTo(urlKey));
    } catch (err) {
      console.error('Notes make-task error:', err?.message || err);
      return refuse(503, 'The records store is unavailable; try again');
    }
  });

  return router;
}
