/**
 * "The Ship's Biscuit" routes — the experimental, flag-gated LLM-generated
 * newspaper (LIN-818, V1: front page + index only).
 *
 * Anchored at /workspace/:urlKey/ship-biscuit, reusing workspaceFromUrl + the
 * collective/task-chat/flight-companion feature-gate-redirect-to-settings
 * pattern (`createShipBiscuitRoutes(...)` factory, per the plan's store=class /
 * router=factory convention).
 *
 *   GET  /workspace/:urlKey/ship-biscuit            — page shell (gated → redirect)
 *   POST /workspace/:urlKey/api/ship-biscuit/generate  — build + persist an edition (gated → 403)
 *
 * The generate endpoint is the deterministic index-first pass: gather the window's
 * landed work (merges from the close-out ledger, joined to tracker completions) and its
 * background sources → build the deterministic edition model → make ONE editor-in-chief
 * LLM call → persist the edition durably → return it. Article bodies are NOT generated
 * here (the deferred V2 on-demand pass). A quiet window skips the LLM entirely and yields
 * an honest slow-news-day edition (quiet-window honesty).
 *
 * A failed tracker read (LIN-4500) is never an empty success. It is reported to the model as
 * an unread source, so the editor says landed work could not be read. With nothing else to
 * report it is a retryable 502: no LLM call, no free-tier charge, nothing saved (a saved
 * "couldn't read" edition would replace the last good one on the page).
 *
 * §C — free-tier + model override: `chargeRoadmapLayer` is private to
 * createWorkspaceApiRoutes, so this router carries its own 2-line free-tier guard
 * (exactly as the retired next-run route did). The charge fires ONLY on the real LLM path —
 * a quiet edition makes no call, so it isn't charged.
 */

import { Router } from 'express';
import { renderShipBiscuitPage } from '../lib/render-ship-biscuit.js';
import { renderErrorPage } from '../lib/render.js';
import { jsonError, keepaliveError, serviceUnavailable } from '../lib/errors.js';
import { getFeatureFlags } from '../lib/feature-defaults.js';
import { requestFeatureFlags } from '../lib/run-controls.js';
import { buildEditionModel, windowRange } from '../lib/ship-biscuit.js';
import { callsSurfaceOf } from '../lib/cost-read-calls.js';
import { readHorizonStart } from '../lib/read-horizon.js';
import { buildEditorMessages, parseEditorResponse, assessEditorOutcome, buildQuietEdition, buildMockEdition } from '../lib/prompts/ship-biscuit-editor.js';
import { DEFAULT_MODEL, streamChat, resolveReasoningBudget } from '../lib/openrouter.js';
import { openRouterFailureOf } from '../lib/openrouter-error.js';
import { resolveChatCredential, checkFreeTierGate, freeTierRefusalBlock } from '../lib/chat-request.js';
import { resolveAiOperationModel } from '../lib/workspace-preferences.js';
import { shouldMockAi } from '../lib/should-mock-ai.js';
import { armKeepalive } from '../lib/http-keepalive.js';

/**
 * Visible-output budget for the editor-in-chief JSON reply (LIN-1185).
 *
 * A busy WEEK edition asks the model for a long structured object (lede + up to
 * ~20 grounded index stubs). The original fixed 1600-token cap truncated that
 * reply on busy weeks (`finish_reason: 'length'`) → unparseable JSON → the route
 * silently degraded to a quiet "slow news day" edition = the user-visible "no
 * results" bug. This budget is the *prose* floor; it is routed through
 * `resolveReasoningBudget`, which bounds reasoning explicitly for a model whose
 * catalog entry has thinking on by default, and the call layer (lib/call-budget.js)
 * adds headroom for any other model that can reason (the default `gpt-5.4-mini`
 * among them, LIN-4358), so hidden reasoning does not eat the visible-output
 * budget — exactly as the roadmap LLM layers do.
 */
const EDITOR_PROSE_MAX_TOKENS = 6000;

/**
 * Read the workspace's tracker issues for the completions half of landed work (LIN-4500).
 *
 * A failure is reported as `unread`, never as an empty success: an empty success reads as a
 * quiet week, which is the honesty property this feature exists for. So this does NOT use the
 * neighbouring reads' `.catch(() => empty)` degrade. A missing dependency is also unread.
 *
 * @param {Function|undefined} fetchWorkspaceIssues
 * @param {Object} workspace
 * @returns {Promise<{ issues: Array<Object>, unread: boolean }>}
 */
async function readTrackerIssues(fetchWorkspaceIssues, workspace) {
  if (typeof fetchWorkspaceIssues !== 'function') return { issues: [], unread: true };
  try {
    const issues = await fetchWorkspaceIssues(workspace);
    if (Array.isArray(issues)) return { issues, unread: false };
    console.error("Ship's Biscuit tracker read returned no issue list for", workspace?.urlKey);
    return { issues: [], unread: true };
  } catch (error) {
    console.error("Ship's Biscuit could not read the tracker for", workspace?.urlKey, error);
    return { issues: [], unread: true };
  }
}

/**
 * @param {Object} deps
 * @param {Function} deps.workspaceFromUrl        - middleware: session + req.workspace
 * @param {Object}   deps.freeTierStore           - free-tier usage store (tryUse)
 * @param {Object}   deps.workspacePreferencesStore - workspace prefs store (model selection)
 * @param {Function} deps.getOpenRouterSource     - (req) → 'oauth'|'env'|'free'|null
 * @param {Function} deps.getDeployInfo           - () → deploy metadata
 * @param {Object}   deps.observationSessionsStore - materialized runs read-model (findByWorkspace)
 * @param {Object}   deps.agentStatusStore        - agent-status log (listStatus)
 * @param {Object}   deps.llmCallLogStore         - LLM call log (summarize → Weather)
 * @param {Object}   deps.closeOutEventsStore     - close-out ledger (listMergedSince → the window's merged PRs, LIN-4500)
 * @param {Function} deps.fetchWorkspaceIssues    - (workspace) → Promise<Issue[]>, the tracker read for completions (LIN-4500).
 *   Absent or failing counts as an unread source, never as an empty one.
 * @param {Object}   deps.reportHistoryStore      - roadmap report-history (getLatest → roadmap narrative/orientation source, LIN-1212)
 * @param {Object}   deps.shipBiscuitHistoryStore - durable edition store (save/getLatest)
 * @returns {Router}
 */
export function createShipBiscuitRoutes({
  workspaceFromUrl,
  freeTierStore,
  workspacePreferencesStore,
  getOpenRouterSource,
  getDeployInfo,
  observationSessionsStore,
  agentStatusStore,
  llmCallLogStore,
  closeOutEventsStore,
  fetchWorkspaceIssues,
  reportHistoryStore,
  shipBiscuitHistoryStore
}) {
  const router = Router();

  // ─── HTML page ──────────────────────────────────────────────────────────────

  router.get('/workspace/:urlKey/ship-biscuit', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const featureFlags = await requestFeatureFlags(req);

    // Gate: experimental feature must be enabled (mirrors flight-companion).
    if (featureFlags.shipBiscuit !== true) {
      return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/settings/features`);
    }

    try {
      const aiConfigured = resolveChatCredential({ sessionApiKey: req.session.openRouterApiKey }).available;
      const latest = shipBiscuitHistoryStore
        ? await shipBiscuitHistoryStore.getLatest(workspace.urlKey).catch(() => null)
        : null;
      const html = renderShipBiscuitPage(
        { edition: latest, aiConfigured },
        {
          deployInfo: getDeployInfo(),
          urlKey: workspace.urlKey,
          openRouterSource: getOpenRouterSource(req),
          workspaces: req.session.workspaces,
          featureFlags,
        }
      );
      res.send(html);
    } catch (error) {
      console.error("Ship's Biscuit page error:", error);
      const html = renderErrorPage('Something Went Wrong', "Could not load The Ship's Biscuit. Please try again.", {
        action: 'Try again',
        actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/ship-biscuit`,
      });
      res.status(500).send(html);
    }
  });

  // ─── Generate endpoint ────────────────────────────────────────────────────────

  router.post('/workspace/:urlKey/api/ship-biscuit/generate', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;

    const featureFlags = getFeatureFlags(req.session);
    if (featureFlags.shipBiscuit !== true) {
      return jsonError(res, 403, "The Ship's Biscuit feature is not enabled");
    }

    const mockAi = shouldMockAi(workspace);
    const { apiKey: apiKeyToUse, isFreeTier } = resolveChatCredential({ sessionApiKey: req.session.openRouterApiKey });

    if (!mockAi && !apiKeyToUse) {
      return serviceUnavailable.json(res, 'AI is not configured. Connect OpenRouter or set OPENROUTER_API_KEY.');
    }

    // The gather + editor-in-chief OpenRouter call can genuinely exceed Heroku's
    // 30s router cap (H12) on a busy edition, surfacing a timeout/network error to
    // the user. Arm a whitespace keepalive around the slow path so a >30s
    // generation streams heartbeat bytes past H12 instead of erroring — mirroring
    // the other long OpenRouter handlers (routes/workspace-api.js, routes/proxy.js).
    // Every response from here on (success and error) must ride through
    // keepalive.send() so it works whether or not the guard has already flushed.
    const keepalive = armKeepalive(res);
    try {
      // 1) Gather the window's sources (deterministic inputs). Landed work is two reads
      // joined on issue identifier (LIN-4500): merge records from the close-out ledger, and
      // tracker completions. The tracker read is handled on its own below, never swallowed.
      const range = windowRange(req.body?.window);
      const [runsResult, statusResult, merges, tracker, llmStats, roadmapReport] = await Promise.all([
        observationSessionsStore ? observationSessionsStore.findByWorkspace(workspace.urlKey).catch(() => ({ runs: [] })) : Promise.resolve({ runs: [] }),
        agentStatusStore ? agentStatusStore.listStatus(workspace.urlKey, { since: range.since }).catch(() => ({ items: [] })) : Promise.resolve({ items: [] }),
        // Merged PRs in the window. listMergedSince already turns its own read errors into []
        // (the merge store's contract, outside this task), so an outage here looks like a quiet
        // merge set. The tracker read below covers the completions Harbour never saw merge.
        closeOutEventsStore ? closeOutEventsStore.listMergedSince({ urlKey: workspace.urlKey, since: range.since }).catch(() => []) : Promise.resolve([]),
        readTrackerIssues(fetchWorkspaceIssues, workspace),
        // Weather: the calls read over the fixed 30-day horizon (review F6 is a product call; the window stays a parameter here).
        llmCallLogStore
          ? Promise.resolve().then(() => llmCallLogStore.listInHorizon(workspace.urlKey, { since: readHorizonStart() })).then(callsSurfaceOf).catch(() => null)
          : Promise.resolve(null),
        // Latest saved roadmap report (LIN-1212). getLatest returns the newest report
        // regardless of window; buildEditionModel window-filters it by generatedAt so a
        // stale report never flips a quiet edition loud. Store miss/error degrades to
        // null (no roadmap source) exactly like the other reads.
        reportHistoryStore ? reportHistoryStore.getLatest(workspace.urlKey).catch(() => null) : Promise.resolve(null),
      ]);

      // 2) Build the deterministic, addressable edition model.
      const sourcesUnread = tracker.unread ? ['tracker'] : [];
      const model = buildEditionModel({
        window: range.window,
        workspaceName: workspace.name || workspace.organizationName || workspace.urlKey,
        merges: Array.isArray(merges) ? merges : [],
        issues: tracker.issues,
        sourcesUnread,
        runs: runsResult.runs || [],
        agentStatusItems: statusResult.items || [],
        llmStats,
        roadmapReport,
      });

      // A tracker read that failed with nothing else to report: retryable 502. No LLM call, no
      // free-tier charge, nothing saved. Saving a "couldn't read" edition would replace the last
      // good one on the page, since the renderers do not branch on edition kind.
      if (model.sources.length === 0 && model.sourcesUnread.length > 0) {
        return keepaliveError(keepalive, 502, "Couldn't read the tracker, try again.");
      }

      // 3) Produce the front page + index.
      let body;
      let modelId;
      if (model.isQuiet) {
        // Honest slow news day — deterministic, NO LLM call, NO free-tier charge.
        body = buildQuietEdition(model);
        modelId = 'quiet';
      } else if (mockAi) {
        body = buildMockEdition(model);
        modelId = 'mock';
      } else {
        // Real editor-in-chief call. Charge the free tier only here (the one paid call).
        if (isFreeTier) {
          const check = await checkFreeTierGate({ isFreeTier, urlKey: workspace.urlKey, freeTierStore });
          if (check) {
            return keepaliveError(keepalive, 429, check.reason, freeTierRefusalBlock(check));
          }
        }
        modelId = await resolveAiOperationModel({ urlKey: workspace.urlKey, workspacePreferencesStore, opKind: 'ship-biscuit', forceDefault: isFreeTier });
        // Route through resolveReasoningBudget so a busy edition's JSON can complete
        // (LIN-1185): reserve reasoning headroom for a reasoning model on top of the
        // prose budget, instead of a single fixed cap the reply can truncate against.
        const { reasoning, maxTokens } = resolveReasoningBudget({ model: modelId, proseTokens: EDITOR_PROSE_MAX_TOKENS });
        let buffer = '';
        let finishReason = null;
        await streamChat(
          buildEditorMessages(model),
          // LIN-4358: assessEditorOutcome below judges a cut-off reply itself and
          // throws, so this call takes partials.
          { apiKey: apiKeyToUse, model: modelId, maxTokens, reasoning, temperature: 0.5, allowPartial: true,
            callMeta: { urlKey: workspace.urlKey, feature: 'ship-biscuit' } },
          (type, data) => {
            if (type === 'token' && data?.token) buffer += data.token;
            else if (type === 'done') finishReason = data?.finishReason || null;
          }
        );
        body = parseEditorResponse(buffer, model);
        // The model is NON-quiet here (a genuinely quiet window took the no-LLM path
        // above). So an empty parse is a FAILURE — almost always a JSON reply
        // truncated by the token cap — NOT a slow news day. Surface it (observable
        // in logs + a clear error to the caller) instead of silently degrading to a
        // quiet edition, which was the "week returns no results" defect (LIN-1185).
        const outcome = assessEditorOutcome(body, finishReason);
        if (!outcome.ok) {
          console.error(
            `Ship's Biscuit editor produced no usable edition for ${workspace.urlKey}: ${outcome.reason} ` +
            `(model=${modelId}, finishReason=${finishReason || 'unknown'}, chars=${buffer.length}, ` +
            `sources=${model.sources?.length ?? 0}, window=${model.window}) — surfacing, not degrading to quiet.`
          );
          const err = new Error(`Ship's Biscuit editor reply was ${outcome.reason}`);
          err.editorFailure = { reason: outcome.reason, truncated: outcome.truncated, finishReason: finishReason || null };
          throw err;
        }
      }

      // 4) Persist durably and return the saved edition.
      const saved = shipBiscuitHistoryStore
        ? await shipBiscuitHistoryStore.save(workspace.urlKey, {
            model: modelId,
            window: model.window,
            since: model.since,
            workspaceName: model.workspaceName,
            isQuiet: model.isQuiet,
            frontPage: body.frontPage,
            index: body.index,
            weather: model.weather,
          })
        : { model: modelId, window: model.window, since: model.since, workspaceName: model.workspaceName, isQuiet: model.isQuiet, frontPage: body.frontPage, index: body.index, weather: model.weather };

      keepalive.send(200, { edition: saved });
    } catch (error) {
      keepalive.stop();
      console.error("Ship's Biscuit generate error:", error);
      if (error.response?.status === 401) {
        return keepaliveError(keepalive, 401, 'Token expired or invalid');
      }
      // Non-quiet editor reply that couldn't be parsed (typically truncated). Surface
      // it as a retryable error rather than a silent quiet edition (LIN-1185).
      if (error.editorFailure) {
        return keepaliveError(
          keepalive,
          502,
          error.editorFailure.truncated
            ? 'The edition was cut off before the editor finished writing it. Please try again.'
            : "The editor's reply couldn't be read. Please try again.",
          { editorFailure: error.editorFailure },
        );
      }
      // LIN-4639: an OpenRouter failure says which class (a data-policy refusal included),
      // from the fixed sentence table; never the upstream body.
      const openRouter = openRouterFailureOf(error);
      if (openRouter) {
        const { error: sentence, ...facts } = openRouter.body;
        return keepaliveError(keepalive, openRouter.status, sentence, facts);
      }
      keepaliveError(keepalive, 502, 'Failed to generate the edition');
    }
  });

  return router;
}
