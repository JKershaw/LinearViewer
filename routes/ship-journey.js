// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Ship Journey routes — the experimental animated journey map (LIN-1675 P3).
 *
 * Anchored at /workspace/:urlKey/ship-journey (reusing workspaceFromUrl + the
 * experimental feature-gate-redirect-to-settings pattern shared by
 * collective/task-chat/live-console). Pure read, no LLM call on page
 * load (matching the /ship contract, LIN-298/301): the route reads the
 * workspace's full retained report history (reportHistoryStore.listFull, P1 —
 * LIN-1683) plus current issue state (fetchRawProjects' `issues`), derives the
 * waypoint trail via deriveJourney (lib/ship-journey.js, P2 — LIN-1684), and
 * renders. All playback/animation is client-side over the embedded data.
 *
 * Current-issue-state seam (plan-review, 2026-07-29; LIN-4647 close-out): this reads the raw
 * provider read (`fetchRawProjects`) and takes its flat `issues`, NOT the /ship route's
 * prepared project *trees*, which are not the flat `identifier -> {stateType, completedAt}`
 * index deriveJourney needs. It was `fetchWorkspaceIssues`, which throws past Jira's
 * 2,000 in-progress cap (the page answered 500); the raw read passes `allowCut`, so the page
 * renders and draws the read notice (lib/components/read-notice.js) for what was cut or failed.
 *
 *   GET /workspace/:urlKey/ship-journey — page shell (gated)
 */

import { Router } from 'express';
import { renderShipJourneyPage } from '../lib/render-ship-journey.js';
import { renderErrorPage } from '../lib/render.js';
import { readCutOf } from '../lib/components/read-notice.js';
import { requestFeatureFlags } from '../lib/run-controls.js';
import { deriveJourney } from '../lib/ship-journey.js';

/**
 * @param {Object} deps
 * @param {Function} deps.workspaceFromUrl - middleware: session + req.workspace
 * @param {Object}   deps.reportHistoryStore - durable roadmap-report store (listFull)
 * @param {Function} deps.fetchRawProjects - (workspace) => Promise<{issues, truncated, cappedTiers, failedTiers}> (called with the session's accountId, as every page read does),
 *   the raw provider read, which carries the issues and what the read cut (LIN-4658)
 * @param {Function} deps.getOpenRouterSource - (req) => 'oauth'|'env'|'free'|null
 * @param {Function} deps.getDeployInfo - () => deploy metadata
 * @returns {Router}
 */
export function createShipJourneyRoutes({ workspaceFromUrl, reportHistoryStore, fetchRawProjects, getOpenRouterSource, getDeployInfo }) {
  const router = Router();

  router.get('/workspace/:urlKey/ship-journey', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const featureFlags = await requestFeatureFlags(req);

    // Gate: experimental feature must be enabled (mirrors collective/live-console).
    if (featureFlags.shipJourney !== true) {
      return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/settings/features`);
    }

    try {
      const [reports, read] = await Promise.all([
        reportHistoryStore ? reportHistoryStore.listFull(workspace.urlKey) : Promise.resolve([]),
        fetchRawProjects(workspace, null, null, { accountId: req.session.accountId }),
      ]);
      const journey = deriveJourney({ reports, issues: read?.issues || [] });

      res.send(renderShipJourneyPage(journey, {
        deployInfo: getDeployInfo(),
        urlKey: workspace.urlKey,
        openRouterSource: getOpenRouterSource(req),
        workspaces: req.session.workspaces,
        featureFlags,
        workspace,
        // LIN-4647: the read's cut and failed lists, for the one notice.
        ...readCutOf(read),
      }));
    } catch (error) {
      console.error('Ship journey page error:', error);
      res.status(500).send(renderErrorPage('Something Went Wrong', 'Could not load the Ship Journey. Please try again.', {
        action: 'Try again',
        actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/ship-journey`,
      }));
    }
  });

  return router;
}
