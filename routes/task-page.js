// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Task page routes (LIN-3329, Subtask B of LIN-3324).
 *
 *   GET /workspace/:urlKey/task/:identifier            — the owner's task page
 *   GET /workspace/:urlKey/api/task/:identifier/state  — stored-data repaint
 *   GET /workspace/:urlKey/api/task/:identifier/proposals — the owner's staged chat proposals (LIN-3975)
 *   GET /workspace/:urlKey/api/task/:identifier/timeline — the "Steps on one clock" fragment (LIN-4405)
 *
 * A DRILL-DOWN page, like `/task/:issueId/edit` and the run page: no feature
 * flag, no view-tier entry, a back link, and a 404 body for an unknown id.
 * Like task-edit, the page needs its tracker read: the tracker not knowing the
 * task is the 404 page and any other tracker failure is a try-again page (503),
 * whatever attempts are stored — there is no stored-only page (John's
 * no-fallback decision, LIN-3329 close-out).
 *
 * MOUNT ORDER IS LOAD-BEARING. `ISSUE_ID_REGEX` accepts `new`, so this router
 * must mount AFTER `createTaskCreateRoutes` (server.js) or `/task/new` would
 * render as a task called "new". `/task/:issueId/edit` has one more segment and
 * can't collide. Both are pinned in tests/unit/task-page-route.test.js.
 *
 * The page reads with the session credential, through the issue's own
 * provider-kind source (`?source=`, as the Edit link carries it). The state
 * endpoint reads the held task facts only (LIN-4070): it never touches a
 * provider, and a poll must never spend a tracker read or an LLM call. A
 * refresh of the held set is started only here, by the private handlers (the
 * page load and the state poll), with the request's own workspace and account.
 *
 * The viewer is the owner or a member (LIN-3975). A member reads the page without
 * any owner control; the server still refuses each action a member may not take.
 */

import { Router } from 'express';
import { renderErrorPage } from '../lib/render.js';
import { attemptSummaryOf } from '../lib/task-page-loader.js';
import { rowRecordOf } from '../lib/task-board-view.js';
import { pageStatusOf } from '../lib/task-state.js';
import { isHiddenState } from '../lib/providers/state-map.js';
import { renderTaskQuestion } from '../lib/render-task-page.js';
import { openQuestionsForTask, titlesFromIssues } from '../lib/open-questions.js';
import { personAccountIdOf } from './task-records.js';
import { requestFeatureFlags } from '../lib/run-controls.js';
import { resolveIssueBinding, isValidIssueId } from '../lib/workspace.js';
import { jsonError } from '../lib/errors.js';
import { readOwnerSeamStatus } from '../lib/workspace-owner.js';
import { buildPromptOpts } from '../lib/render-prompt-opts.js';
import { readFilledRung } from '../lib/task-mode-store.js';
import { isLocalhostRequest } from '../lib/public-origin.js';
import {
  renderTaskPage,
  renderTaskNotFoundPage,
  renderTaskStatus,
  renderHomeStatus,
  renderTaskTrack,
  renderStageStrip,
  renderTaskSubtasks,
} from '../lib/render-task-page.js';
import { renderTaskTimeline } from '../lib/render-task-timeline.js';
import { taskFromReferer } from '../lib/places.js';

/** A non-empty query string value, else undefined. */
function queryValue(value) {
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * The state poll's `attempts` block (LIN-3833, LIN-4068 D7). The task's own summary, with `action` and `busy` from the
 * gather. `busy` is the gather's own fact (LIN-4104 D1: own attempts unended, or any subtask's subtree busy), the same one
 * the row's action reads, so the opened box holds its step line back exactly where the row holds its action.
 */
function attemptsOfState(model, taskState, runWords = null) {
  const summary = attemptSummaryOf(model, { container: taskState.container === true });
  // LIN-4104 D4: the running line's words, for a Run-control run (null otherwise: the box keeps "Running now").
  return { ...summary, busy: taskState.busy === true, action: taskState.action, runWords };
}

/**
 * @param {Object} deps
 * @param {Function} deps.workspaceFromUrl - Workspace resolution middleware.
 * @param {Function} deps.getOpenRouterSource - Footer AI-status source.
 * @param {Function} deps.getDeployInfo - Footer deploy info.
 * @param {{loadTaskPage: Function, loadTaskState: Function}} deps.loader - `createTaskPageLoader(...)`
 * @param {Function|null} [deps.workspaceOwnerCheck] - the ONE hoisted owner seam (server.js)
 * @param {{read: Function}|null} [deps.timelineFragment] - lib/task-timeline.js `createTimelineFragmentReader`, shared
 *   with the guest route (LIN-4405); without it the page's section has no fragment URL and the endpoint 404s
 * @param {Function} [deps.now] - () → Date
 * @returns {Router}
 */
export function createTaskPageRoutes({ workspaceFromUrl, getOpenRouterSource, getDeployInfo, loader, workspaceOwnerCheck = null, runProposalsStore = null, taskFacts = null, refreshTaskFacts = null, taskModeStore = null, accountStore = null, timelineFragment = null, recordsStore = null, dispatchStore = null, listPeople = async () => [], questionTaskTitles = null, now = () => new Date() }) {
  if (!loader) throw new Error('task-page routes: loader is required');
  const router = Router();

  // LIN-4554: the workspace's people, read once per request however many parts of the page name one (the question cards' words and
  // the Records section). The read's promise rides on the request's own `res.locals`, so it lives and dies with the request and no
  // container outlives it. A failed read is no names, each person then reading "someone"; the memo holds that too.
  function peopleOf(req, urlKey) {
    const locals = req.res.locals;
    locals.taskPagePeople ??= Promise.resolve().then(() => listPeople(urlKey)).catch(() => []).then((people) => (Array.isArray(people) ? people : []));
    return locals.taskPagePeople;
  }

  /**
   * LIN-4532 (P2b): the open question records on this task that the signed-in owner is asked, for the question section. Read for
   * the owner's canonical account; a failed read costs only these cards. [] when the stores are not wired.
   * LIN-4555: the reader reads the asker's words (lib/open-questions.js, finding-150d1329), as it does for every surface, so this page
   * keeps no reading of its own (LIN-4554's readableRows); it hands the reader the request's people and the bounded title lookup.
   */
  async function questionRecordsOf(req, workspace, identifier, title = null) {
    if (!recordsStore || !dispatchStore || !identifier) return [];
    const accountId = await personAccountIdOf(req, accountStore);
    if (!accountId) return [];
    // LIN-4549: the page's own task is the one these questions are on, so its title names them (lib/open-questions.js titlesOf).
    const titlesOf = titlesFromIssues([{ identifier, title }]);
    // LIN-4555 (finding-6d2b47e0): when the page has no title of its own (its tracker read failed), the same bounded lookup the other
    // card surfaces ask (lib/question-task-titles.js); asked only for a ticket still untitled, so a titled page reads nothing more.
    const lookupTitles = questionTaskTitles ? (tickets) => questionTaskTitles.titlesFor(workspace, tickets) : null;
    return openQuestionsForTask({
      recordsStore, dispatchStore, urlKey: workspace.urlKey, accountId, ticket: identifier, titlesOf, lookupTitles, now,
      listPeople: () => peopleOf(req, workspace.urlKey),
    }).catch(() => []);
  }

  // LIN-4070: the private handlers' only route to the holder. An incomplete read starts the background refresh (the
  // holder's trigger is rate-limited and single-flight), and a read the page's own tracker contradicts drops the stale
  // entry first. Neither is reachable from the loader, which the public guest route shares.
  // `trackerType` is the page's own tracker read. A task the tracker says is live and that the set lacks (task-missing)
  // refreshes at once; a hidden (canceled) task does not, as before. The state poll reads no tracker, so it passes no
  // `trackerType` (undefined) and a task-missing read is urgent there too (LIN-4070 review: the poll alone must start the
  // one refresh the ticket names). The cost is that a hidden task's open page may refresh once per 60 s attempt floor
  // rather than once per 2 minutes; the floor and single-flight rules still bound it.
  const kickTaskFacts = ({ workspace, accountId, result, trackerType = undefined }) => {
    if (!result || !result.incomplete) return;
    if (result.stale && taskFacts) taskFacts.invalidate(workspace.urlKey);
    const live = trackerType === undefined ? true : trackerType !== null && !isHiddenState({ state: { type: trackerType } });
    const urgent = result.incomplete === 'task-missing' && live;
    if (refreshTaskFacts) refreshTaskFacts({ urlKey: workspace.urlKey, workspace, accountId, urgent });
  };

  // LIN-3975: the chat proposals still pending for this task's runs (the run control stages them). Read for the owner
  // only, from the runs the page already links (a run outside the page's read window has no link, so no proposal
  // either). A proposal carries its first line as its reason; the prompt itself stays in the store.
  const pendingProposalsOf = async (urlKey, model) => {
    if (!runProposalsStore) return [];
    const runIds = [...new Set((model.attempts || []).map(s => s.runId).filter(Boolean))];
    const lists = await Promise.all(runIds.map(runId => runProposalsStore.list(urlKey, runId).catch(() => [])));
    return lists.flat()
      .filter(p => p && p.status === 'proposed')
      .map(p => ({ id: p.id, runId: p.runId, reason: String(p.prompt || '').split('\n')[0].trim().slice(0, 200) }));
  };

  // LIN-3975: the owner or a member. Fail closed: no seam, no account, or an unreadable answer is a member, the
  // same reading the share-creation seam takes (an ownerless workspace reads as member, not as owner).
  const viewerOf = async (req) => {
    const accountId = req.session?.accountId;
    if (!accountId || !workspaceOwnerCheck) return 'member';
    const { status } = await readOwnerSeamStatus(() => workspaceOwnerCheck({ workspaceId: req.workspace.id, accountId }));
    return status === 'owner' ? 'owner' : 'member';
  };

  // LIN-4494: the Records section for a signed-in owner or member. Stored facts only: the page GET never makes a task. A
  // ticket with no task record has no records, but its forms are offered: the first write on it makes the task, through
  // the checked POST (routes/task-records.js). A guest never reaches this (the guest route is /t/:token and passes no records).
  const recordsOf = async (req, urlKey, identifier) => {
    if (!recordsStore || !req.session?.accountId) return null;
    // A records-store failure costs the Records section only (null: none drawn), never the whole task page.
    try {
      const taskId = await recordsStore.taskForTicket(urlKey, identifier);
      const views = taskId ? await recordsStore.viewsOf(urlKey, await recordsStore.find(urlKey, { inRef: taskId })) : [];
      // LIN-4554: the workspace's people (lib/workspace-people.js, injected: the Records area takes outside reads injected), so a
      // record line names a person. A failed read costs the names only: each person then reads "someone", never a raw id.
      const people = views.length ? await peopleOf(req, urlKey) : [];
      // LIN-4760: the request the task holds now, for the "Replace the request" form (offered only once the task exists).
      const taskRecord = taskId ? await recordsStore.current(urlKey, taskId) : null;
      const asked = typeof taskRecord?.fields?.asked === 'string' ? taskRecord.fields.asked : null;
      return { views, people, canAct: true, refused: queryValue(req.query.records_refused) || null, task: taskId ? { id: taskId, asked } : null };
    } catch (err) {
      console.error('Task page records error:', err?.message || err);
      return null;
    }
  };

  router.get('/workspace/:urlKey/task/:identifier', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const { identifier } = req.params;
    const pageOptions = {
      deployInfo: getDeployInfo(),
      openRouterSource: getOpenRouterSource(req),
      workspaces: req.session.workspaces,
      featureFlags: await requestFeatureFlags(req),
      // LIN-4563: the frame's tab names the workspace, and the rail lights Home or Backlog by where the person came from.
      workspaceName: workspace.name || 'Workspace',
      from: taskFromReferer(req.get('referer'), workspace.urlKey),
      // LIN-4637: the agent-access default the opened task's Copy reads (unset means ON).
      proxyDefault: req.session.proxyDefault,
    };

    // A malformed id is just a task that doesn't exist: 404 body, no detail.
    if (!isValidIssueId(identifier)) {
      return res.status(404).send(renderTaskNotFoundPage({ identifier, urlKey: workspace.urlKey }, pageOptions));
    }

    // The issue's OWN provider-kind source (LIN-1904 / LIN-3335), from the
    // provenance the links carry. Single-binding workspaces fall back to the
    // active one. The pair-era `bindingScope` is gone.
    const binding = { source: queryValue(req.query.source) };
    const issueBinding = resolveIssueBinding(workspace, binding.source);
    const access = { provider: issueBinding.provider, callScope: issueBinding.callScope };

    try {
      const viewer = await viewerOf(req);
      const owner = viewer === 'owner';
      const result = await loader.loadTaskPage({
        urlKey: workspace.urlKey,
        workspaceId: workspace.id,
        identifier,
        access,
        viewerIsOwner: owner,
        runnerReady: owner && (await requestFeatureFlags(req)).runControls === true,
      });
      kickTaskFacts({ workspace, accountId: req.session?.accountId ?? null, result, trackerType: result.model?.tracker?.state?.type ?? null });
      if (result.notFound) {
        return res.status(404).send(renderTaskNotFoundPage({ identifier, urlKey: workspace.urlKey }, pageOptions));
      }
      if (result.unavailable) {
        // The tracker couldn't be read: an upstream outage, not a missing task,
        // so try-again (503) rather than not-found.
        return res.status(503).send(renderErrorPage(
          'Task unavailable',
          'Could not read this task from the tracker just now. Please try again shortly.',
          { action: 'Back to tasks', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/` }
        ));
      }
      const model = owner
        ? { ...result.model, proposals: await pendingProposalsOf(workspace.urlKey, result.model), questionRecords: await questionRecordsOf(req, workspace, result.model.identifier, result.model.title) }
        : result.model;
      const stateQuery = model.issueId ? [`issueId=${encodeURIComponent(model.issueId)}`] : [];
      // LIN-4616: the poll's subtask links carry the task's provider kind, as the page's own links do.
      const pollQuery = binding.source ? [...stateQuery, `source=${encodeURIComponent(binding.source)}`] : stateQuery;
      const stateUrl = `/workspace/${encodeURIComponent(workspace.urlKey)}/api/task/${encodeURIComponent(model.identifier)}/state${pollQuery.length ? `?${pollQuery.join('&')}` : ''}`;
      // LIN-4405: the timeline fragment, re-read by the page script while an attempt runs.
      const timelineUrl = timelineFragment
        ? `/workspace/${encodeURIComponent(workspace.urlKey)}/api/task/${encodeURIComponent(model.identifier)}/timeline${stateQuery.length ? `?${stateQuery.join('&')}` : ''}`
        : '';
      // The page's pill and run control read the gathered state (LIN-4070 B). When the held set is incomplete the pill is
      // the display-only provisional one, and the row record carries no action, so no run is offered.
      const taskState = result.taskState || null;
      // The run control's options (LIN-3975): the owner's only. The same vocabulary Home's opened task takes.
      // LIN-4016/LIN-4068/LIN-4071: the task's own decision record (the gathered action and the copy-first words), the one a
      // Home row carries. A page with no held state carries no action, so no run is offered.
      const promptOpts = owner ? {
        ...buildPromptOpts({
          openRouterSource: pageOptions.openRouterSource,
          featureFlags: pageOptions.featureFlags,
          isLocalhost: isLocalhostRequest(req),
        }),
        row: rowRecordOf({ stateType: model.tracker?.state?.type ?? null, decided: taskState }),
        // LIN-4104 D2: the filled run button, read once for this page load (never on the /state poll).
        filledRung: await readFilledRung({ taskModeStore, accountStore, accountId: req.session?.accountId ?? null, urlKey: workspace.urlKey }),
      } : null;
      return res.send(renderTaskPage(model, {
        viewer,
        urlKey: workspace.urlKey,
        binding: { source: binding.source || null },
        stateUrl,
        timelineUrl,
        now: now(),
        pageOptions,
        promptOpts,
        taskState: taskState || result.provisional || null,
        records: await recordsOf(req, workspace.urlKey, model.identifier),
      }));
    } catch (error) {
      console.error('Task page error:', error);
      return res.status(500).send(renderErrorPage(
        'Something Went Wrong',
        'Could not load this task. Please try again.',
        { action: 'Back to tasks', actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/` }
      ));
    }
  });

  // Stored data only: dispatch rows, agent status and the held set's gathered state. Returns the header status and the
  // track, rendered by the same functions as the page (LIN-4537 retired the brief/recap panels). Viewer-blind: the
  // owner controls stay in the page and are never re-sent. `status` is the gathered state's projection (`pageStatusOf`,
  // LIN-4071), so a poll stops only on a complete gathered `done`, never on a page-load word.
  router.get('/workspace/:urlKey/api/task/:identifier/state', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const { identifier } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    const issueId = queryValue(req.query.issueId);
    try {
      const { model, taskState, incomplete, runWords, subtasks = null } = await loader.loadTaskState({
        urlKey: workspace.urlKey,
        identifier,
        issueId: issueId && isValidIssueId(issueId) ? issueId : null,
      });
      kickTaskFacts({ workspace, accountId: req.session?.accountId ?? null, result: { incomplete } });
      res.set('Cache-Control', 'no-store');
      // The history facts (count, last, track, strip) are the task's own whole-life read and ride even when the held set is
      // incomplete. The state does not: no `taskState`, no run-offering action, and the reply says why. The browser keeps
      // what it painted and polls on.
      // LIN-4070 D7 (found by the opened-box E2E): `busy` is the gather's too. A parent whose subtask runs is busy, so the box
      // holds its step line back; the step line is the one run offer the box paints besides the Go button. A cold reply is
      // busy as well: no step is offered on a state that is not known (busy hides the step line in the client).
      if (incomplete) {
        return res.json({
          incomplete,
          trackHtml: renderTaskTrack(model, { now: now(), urlKey: workspace.urlKey, runLinks: true }),
          stripHtml: renderStageStrip(model, { now: now() }),
          attempts: { ...attemptSummaryOf(model), next: null, offered: null, busy: true, action: null },
        });
      }
      // LIN-4024: the question card carries an answer box, so only the owner gets one. Whether it shows at all is
      // `renderTaskQuestion`'s gate (LIN-4038: an open ruling only, not a bare `[blocked]` wait), the same
      // one the page-load card uses, so this read and the page cannot disagree. The poll keys on this string.
      // LIN-4532 (P2b): the open question records of this task ride in the same section (`questionRecords`).
      const questionHtml = (await viewerOf(req)) === 'owner'
        ? renderTaskQuestion({ ...model, questionRecords: await questionRecordsOf(req, workspace, model.identifier, model.title) }, { urlKey: workspace.urlKey })
        : '';
      const body = {
        // LIN-4071: the page's status is the gathered state's (the poll stops on a Done task only when the gather says done).
        status: pageStatusOf(taskState),
        live: model.live,
        // LIN-4070 B: the pill and Home's one-line state read the gathered state, the decision Home's row shows.
        headerHtml: renderTaskStatus(model, { now: now(), taskState }),
        // LIN-4010: Home's one-line state (no "Harbour:" label; a waiting task says needs you or parked).
        homeStatusHtml: renderHomeStatus(model, { now: now(), taskState }),
        // The owner's and a member's state carries the attempts' run links (LIN-3975); it is a signed-in read.
        trackHtml: renderTaskTrack(model, { now: now(), urlKey: workspace.urlKey, runLinks: true }),
        // LIN-3968: the one-row stage strip Home's opened task pastes; the task page keeps trackHtml.
        stripHtml: renderStageStrip(model, { now: now() }),
        // LIN-3833: the attempts the state block and the run control read (count, last, running). LIN-4068 D7: the
        // action is the gather's (busy includes a running subtree), so it is not recomputed here.
        attempts: attemptsOfState(model, taskState, runWords),
        // LIN-4016: the task's decided state, with its main action (the gather's, LIN-4068).
        taskState,
        // LIN-4071: the subtask line the opened task names (a subtask that needs you, else a failed one): the gather's words,
        // so the browser paints the line from `/state`, not from a page-load row.
        attention: taskState.attention ?? null,
        // LIN-4024: the question card, for a task waiting on an open ruling only (a parked task has none). The
        // same renderer as the task page.
        questionHtml,
        // LIN-4616: the subtasks and their done-of-total line, from the held node the state was gathered over. Home's opened
        // task pastes it; the task page repaints its subtasks section from it. An incomplete reply carries none (above), so
        // each keeps what it painted. `source` is the task's provider kind, carried on each subtask's link.
        subtasksHtml: renderTaskSubtasks(subtasks, { urlKey: workspace.urlKey, source: queryValue(req.query.source) || null }),
      };
      return res.json(body);
    } catch (error) {
      console.error('Task page state error:', error.message);
      return jsonError(res, 500, 'Could not read task state');
    }
  });

  // LIN-3975 (finding 1): the owner's staged chat proposals for this task, re-read when a fold turn proposes one, so the
  // run control shows it without a reload. Owner-only and fail-closed: a member gets a refusal, not an empty list, so no
  // proposal is ever named to a viewer who cannot act on it. The state poll stays free of them (its key set is pinned).
  router.get('/workspace/:urlKey/api/task/:identifier/proposals', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const { identifier } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    if ((await viewerOf(req)) !== 'owner') return jsonError(res, 403, 'Only the workspace owner can read staged proposals');
    const issueId = queryValue(req.query.issueId);
    try {
      const { model } = await loader.loadTaskState({
        urlKey: workspace.urlKey,
        identifier,
        issueId: issueId && isValidIssueId(issueId) ? issueId : null,
      });
      res.set('Cache-Control', 'no-store');
      return res.json({ proposals: await pendingProposalsOf(workspace.urlKey, model) });
    } catch (error) {
      console.error('Task page proposals error:', error.message);
      return jsonError(res, 500, 'Could not read staged proposals');
    }
  });

  // LIN-4405: "Steps on one clock" as a fragment, for the owner and members (both see spend, John's ruling on
  // LIN-4395). Stored facts only: the open attempts come from the state read (`loadTaskState`, no tracker, no GitHub)
  // and the timeline from the task's own cost read, through the single-flight short cache the guest route shares
  // (`timelineFragment`), so open tabs share one read. The `/state` reply is untouched: its keys stay as pinned.
  router.get('/workspace/:urlKey/api/task/:identifier/timeline', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const { identifier } = req.params;
    if (!isValidIssueId(identifier) || !timelineFragment) return jsonError(res, 404, 'Task not found');
    const issueId = queryValue(req.query.issueId);
    try {
      const timeline = await timelineFragment.read({
        urlKey: workspace.urlKey,
        identifier,
        issueId: issueId && isValidIssueId(issueId) ? issueId : null,
      });
      res.set('Cache-Control', 'no-store');
      return res.json({ timelineHtml: renderTaskTimeline(timeline) });
    } catch (error) {
      console.error('Task page timeline error:', error.message);
      return jsonError(res, 500, 'Could not read the steps');
    }
  });

  return router;
}
