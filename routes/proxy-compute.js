// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Group F compute routes (LIN-679 Stage 4 / LIN-2538: extracted from
 * routes/proxy.js, byte-identical handler bodies).
 *
 * Task-automation / compute endpoints: task stack, prompt generation,
 * AI recommendation, cost, north-star, periodicals,
 * and the records brief (GET; LIN-4537 retired the model-written recap and brief routes).
 */
import { Router } from 'express';
import { graphqlErrorExtra, graphqlErrorDetail } from '../lib/proxy-graphql-errors.js';
import { appCallsOf } from '../lib/cost-read-calls.js';
import { readTaskCost } from '../lib/task-cost-read.js';
import { resolveChatCredential, isAiUnavailable } from '../lib/chat-request.js';
import { resolveRecommendation } from '../lib/recommend-recurse.js';
import { resolveNorthStarSignal, resolveRoadmapNarrative, classifyReportFreshness, ROADMAP_REPORT_MAX_AGE_DAYS, getNorthStarDocVersion } from '../lib/north-star-resolver.js';
import { extractPrUrls } from '../lib/run-evidence.js';
import { attachLandingChanges } from '../lib/change-records.js';
import { buildTaskStack, askedForStack } from '../lib/task-stack.js';
import { generatePrompt, hasPrompt, deriveDispatchKind } from '../lib/prompt-templates.js';
import { promptContextOf } from '../lib/prompts/prompt-context.js';
import { getPeriodicals } from '../lib/periodicals.js';
import { foldPeriodicalRuns, DEFAULT_HORIZON_MS } from '../lib/periodical-runs.js';
import { READ_HORIZON_MS, TASK_LIFE_SCOPE, taskLifeStart } from '../lib/read-horizon.js';
import { PERIODICAL_PROJECTION, PERIODICAL_HISTORY_PROJECTION } from '../lib/dispatch-store.js';
import { buildPromptFilename } from '../lib/prompt-formatters.js';
import { armKeepalive, clientGoneSignal } from '../lib/http-keepalive.js';
import { UUID_REGEX, isValidIssueId } from '../lib/workspace.js';
import { badRequest, jsonError, keepaliveError, notFound } from '../lib/errors.js';
import { isHermeticTestToken } from '../lib/should-mock-ai.js';
import { composeRunBrief, composeTaskBrief } from '../lib/records/run-brief.js';
import { stageOf } from '../lib/records/brief.js';
// LIN-4680: a read that returns tracker text (titles, headlines, a prompt quoting the ticket, the brief) says so.
import { COORDINATOR_STAGE, withUntrustedText, UNTRUSTED_TEXT, UNTRUSTED_TEXT_HEADER } from '../lib/records/words.js';
import { TOKEN_ORIGIN, WRITES, proxyAskerOf } from '../lib/stage-writes.js';
import { readCutOf } from '../lib/components/read-notice.js';

/**
 * @param {Object} deps
 * @param {Object} deps.dispatchQueueStore - Dispatch queue storage instance
 * @param {Object|null} [deps.closeOutEventsStore] - Merged close-out events (lib/close-out-events-store.js),
 *   read by GET /api/proxy/periodicals for landings (LIN-4381). server.js passes it; without it the route
 *   reads no landings, logs that once, and no lane can read `landed`
 *   (`tests/unit/lin-4381-close-out-store-wiring.test.js` pins the production pass-through).
 * @param {Object} deps.requestUsageLoader - the request-usage loader (lib/request-usage-loader.js); `/cost` throws without it (LIN-4201)
 * @param {Object} deps.llmCallLogStore - Per-LLM-call metadata log
 * @param {Function} deps.getWorkspaceOpenRouterKey - Function to get OpenRouter API key from workspace sessions
 * @param {Function} [deps.getWorkspaceNorthStar] - Function(urlKey, accountId) resolving the proxy
 *   token creator's durable north-star intent (LIN-1810). Absent → GET /api/proxy/north-star 503s.
 * @param {Function} [deps.getNorthStarDocVersionForWorkspace] - Function(urlKey, accountId)
 *   resolving the doc-hash stamp recorded for this workspace's northStar, if any (LIN-2254).
 * @param {Object} [deps.reportHistoryStore] - Durable per-workspace roadmap report history store (LIN-1810).
 * @param {Object} deps.workspacePreferencesStore - Workspace-level preference storage
 * @param {Function} deps.proxyLimiter - The proxy rate limiter, injected (see `proxyLimiter` in routes/proxy.js)
 * @param {Function} deps.authenticateProxyToken - Consumer-token auth middleware (closure-local in createProxyRoutes)
 * @param {Function} deps.resolveProviderAccess - Resolves {token, reason, provider} for the active workspace/provider (closure-local)
 * @param {Function} deps.denyIfUnsupported - Capability gate; 422s an unsupported provider method (closure-local)
 * @param {Function} deps.logEvent - Audit/witness event logger (closure-local)
 * @param {Function} deps.logOpenRouterCredentialSource - Logs which OpenRouter credential source served a free-tier-eligible request (closure-local; shared with group I)
 * @param {Function} deps.workspaceUnavailable - 503 envelope for an unresolvable workspace credential (closure-local)
 * @param {Function} deps.graphqlErrorStatus - Maps a provider/GraphQL error to an HTTP status (closure-local)
 * @param {Function} deps.chargeFreeTierOrReject - Free-tier metering choke point (closure-local; relocated in routes/proxy.js by G1, shared with group I)
 * @param {Function} deps.computeRecommendation - Shared, test-mode-aware recommendation compute (closure-local; relocated in routes/proxy.js by G1, shared with group I)
 * @param {Function} deps.recommendErrorResponse - Maps a recommendation error to {status, body} (closure-local; relocated in routes/proxy.js by G1, shared with group I)
 * @param {Function} deps.resolvePromptIssueContext - Resolves the issue + prompt context for deterministic, server-side prompt generation (module-scope, shared with groups H/I)
 * @param {Function} deps.withTimeout - Races a promise against a timeout (module-scope, shared with group I)
 * @param {number} deps.LINEAGE_QUERY_LIMIT - Cap on the task cost read's lineage-sibling rows (`/cost`, lib/task-cost-read.js; tests inject a smaller one)
 * @param {number} deps.RECOMMEND_DESCENT_BUDGET_MS - Shared cross-hop budget for the recommend recursion (module-scope)
 * @param {Function} deps.getTestMockData - Lazy-loads test fixtures in test mode (module-scope, shared with groups H/I)
 */
export function createComputeRoutes({
  recordsStore = null,
  dispatchQueueStore,
  closeOutEventsStore = null,
  requestUsageLoader,
  llmCallLogStore,
  getWorkspaceOpenRouterKey,
  getWorkspaceNorthStar,
  getNorthStarDocVersionForWorkspace,
  reportHistoryStore,
  workspacePreferencesStore,
  proxyLimiter,
  authenticateProxyToken,
  resolveProviderAccess,
  denyIfUnsupported,
  logEvent,
  logOpenRouterCredentialSource,
  workspaceUnavailable,
  graphqlErrorStatus,
  chargeFreeTierOrReject,
  computeRecommendation,
  recommendErrorResponse,
  resolvePromptIssueContext,
  withTimeout,
  LINEAGE_QUERY_LIMIT,
  RECOMMEND_DESCENT_BUDGET_MS,
  getTestMockData,
}) {
  const router = Router();

  // LIN-4381: a route running without the events store reads no landings, so no
  // Periodical lane can read `landed` and nothing else says so. Say it once per
  // router, not per request.
  let warnedNoCloseOutEventsStore = false;
  const readLandings = async (urlKey, since) => {
    if (!closeOutEventsStore) {
      if (!warnedNoCloseOutEventsStore) {
        warnedNoCloseOutEventsStore = true;
        console.warn('[periodicals] no closeOutEventsStore: GET /api/proxy/periodicals reads no landings, so no lane can read landed (LIN-4381)');
      }
      return [];
    }
    // The store never throws; the catch keeps a failed read pointed at `recent`
    // even for a store that does.
    let merged;
    try {
      merged = await closeOutEventsStore.listMergedSince({ urlKey, since });
    } catch {
      return [];
    }
    // The fold takes landings as data: the PR's `owner/name` (parsed by the one
    // PR-URL reader, `extractPrUrls`), the forge merge time and the issue.
    return (Array.isArray(merged) ? merged : []).map(event => ({
      repo: extractPrUrls([{ body: event.prUrl }])[0]?.repo ?? null,
      mergedAt: event.mergedAt,
      issueIdentifier: event.issueIdentifier ?? null
    }));
  };

  // Longer timeout for Linear endpoints that make multiple sequential GraphQL
  // calls (e.g. the projects + issues fetch behind /stack-style pagination).
  const MULTI_REQUEST_TIMEOUT_MS = 50_000;

  // =========================================================================
  // Consumer API - Task Automation Endpoints
  // =========================================================================

  /**
   * GET /api/proxy/stack
   * Returns the sorted task stack for task-automation use.
   * Uses the same sort pipeline as the swipe view.
   *
   * LIN-4658: the read passes `allowCut`, so a Jira site past its 2,000 in-progress cap answers 200 with the newest tasks
   * instead of failing, and the response says what was cut: `truncated` (any list cut or failed), `cappedTiers` (lists cut
   * at their limit) and `failedTiers` (lists that did not load; null when the source was cut and gave no reason). Additive:
   * `tasks`, `total` and `view` are unchanged.
   */
  router.get('/api/proxy/stack', proxyLimiter, authenticateProxyToken, async (req, res) => {
    try {
      const { token: accessToken, reason, provider } = await resolveProviderAccess(req.proxyUrlKey, req.proxyCreatedBy, req);
      // LIN-1980: stamp before any other logic (incl. the !accessToken early
      // return below) so the fingerprint is present even when this request
      // later 401s from a shared credential another site marked suspect.
      if (!accessToken) {
        return workspaceUnavailable(req, res, '/api/proxy/stack', reason);
      }
      if (denyIfUnsupported(provider, 'fetchProjects', req, res, '/api/proxy/stack')) return;

      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 50);

      // Fetch projects and issues (use mock data in test mode)
      const isTestMode = isHermeticTestToken(accessToken);
      let projects, issues;
      let read = null;
      if (isTestMode) {
        const mockData = await getTestMockData();
        projects = [...mockData.projects];
        issues = [...mockData.issues];
      } else {
        read = await withTimeout(provider.fetchProjects(accessToken, null, { allowCut: true }), MULTI_REQUEST_TIMEOUT_MS);
        ({ projects, issues } = read);
      }

      // Project the sorted stack via the shared pure pipeline (lib/task-stack.js),
      // the exact same projection the read-only `get_stack` chat tool drives.
      const view = req.query.view === 'digest' ? 'digest' : 'full';
      // LIN-4501: the digest's headlines are the tasks' `asked` (one batched records read), never the descriptions.
      const askedByTicket = view === 'digest' ? await askedForStack(recordsStore, req.proxyUrlKey, issues) : new Map();
      const { tasks, total, view: resolvedView } = buildTaskStack({ projects, issues, limit, view, askedByTicket });

      logEvent(req, '/api/proxy/stack', 200);
      res.json(withUntrustedText({ tasks, total, view: resolvedView, ...readCutOf(read) }));
    } catch (err) {
      const status = graphqlErrorStatus(err, req);
      logEvent(req, '/api/proxy/stack', status);
      console.error('Proxy /stack error:', err.message);
      jsonError(res, status, 'Failed to fetch task stack', { detail: graphqlErrorDetail(err, req), ...graphqlErrorExtra(err, status) });
    }
  });

  /**
   * GET /api/proxy/issues/:identifier/prompt/:templateKey  (canonical — nested issue-scoped)
   * GET /api/proxy/prompt/:identifier/:templateKey           (forgiving alias, flat form)
   * Returns the generated prompt for a specific issue and template.
   * Shared :identifier/:templateKey params across both forms (LIN-528).
   * The same generatePrompt bytes recommend `?kind=` returns for that stage.
   */
  router.get(['/api/proxy/issues/:identifier/prompt/:templateKey', '/api/proxy/prompt/:identifier/:templateKey'], proxyLimiter, authenticateProxyToken, async (req, res) => {
    try {
      const { token: accessToken, reason, provider } = await resolveProviderAccess(req.proxyUrlKey, req.proxyCreatedBy, req, { source: req.query?.source });
      // LIN-1980: stamp before any other logic (incl. the !accessToken early
      // return below) so the fingerprint is present even when this request
      // later 401s from a shared credential another site marked suspect.
      if (!accessToken) {
        return workspaceUnavailable(req, res, '/api/proxy/prompt', reason);
      }
      if (denyIfUnsupported(provider, 'fetchIssueContext', req, res, '/api/proxy/prompt')) return;

      const { identifier, templateKey } = req.params;

      // Validate identifier format (UUID or LIN-123 pattern)
      if (!isValidIssueId(identifier)) {
        logEvent(req, '/api/proxy/prompt', 400);
        return badRequest.json(res, 'Invalid identifier format');
      }

      // Validate template key
      if (!hasPrompt(templateKey)) {
        logEvent(req, '/api/proxy/prompt', 404);
        return notFound.json(res, `No prompt template for key: ${templateKey}`);
      }

      // Fetch issue context (use mock data in test mode)
      const isTestMode = isHermeticTestToken(accessToken);
      const ctx = await resolvePromptIssueContext(provider, accessToken, identifier, isTestMode);
      if (!ctx) {
        logEvent(req, '/api/proxy/prompt', 404);
        return notFound.json(res, 'Issue not found');
      }
      const { issue } = ctx;

      // Generate the prompt. Forward `attachments` so generatePrompt's
      // formatAttachmentsSection post-pass surfaces the worker-facing Attachments
      // section (LIN-776) — fetchIssueContext now carries it at top-level (LIN-772),
      // and dropping it here is what silently hid the section on this route.
      const handed = await attachLandingChanges(ctx, { kind: templateKey, urlKey: req.proxyUrlKey, recordsStore, ticket: issue.identifier });
      const result = generatePrompt(templateKey, issue, promptContextOf(handed), {}, provider?.ui || null);

      if (!result) {
        logEvent(req, '/api/proxy/prompt', 500);
        return jsonError(res, 500, 'Failed to generate prompt');
      }

      logEvent(req, '/api/proxy/prompt', 200);
      res.json(withUntrustedText({
        identifier: issue.identifier,
        templateKey,
        promptName: result.name,
        prompt: result.prompt
      }));
    } catch (err) {
      if (err.message?.includes('not found')) {
        logEvent(req, '/api/proxy/prompt', 404);
        return notFound.json(res, 'Issue not found');
      }
      const status = graphqlErrorStatus(err, req);
      logEvent(req, '/api/proxy/prompt', status);
      console.error('Proxy /prompt error:', err.message);
      jsonError(res, status, 'Failed to generate prompt', { detail: graphqlErrorDetail(err, req), ...graphqlErrorExtra(err, status) });
    }
  });


  /**
   * GET /api/proxy/issues/:identifier/recommend  (canonical — nested issue-scoped)
   * GET /api/proxy/recommend/:identifier           (forgiving alias, flat form)
   * Returns an AI-generated prompt recommendation for an issue.
   * Uses the token creator's OAuth key (if available) or server-side OPENROUTER_API_KEY.
   * Shared :identifier param across both forms (LIN-528).
   */
  router.get(['/api/proxy/issues/:identifier/recommend', '/api/proxy/recommend/:identifier'], proxyLimiter, authenticateProxyToken, async (req, res) => {
    try {
      const { token: accessToken, reason, provider } = await resolveProviderAccess(req.proxyUrlKey, req.proxyCreatedBy, req, { source: req.query?.source });
      // LIN-1980: stamp before any other logic (incl. the !accessToken early
      // return below) so the fingerprint is present even when this request
      // later 401s from a shared credential another site marked suspect.
      if (!accessToken) {
        return workspaceUnavailable(req, res, '/api/proxy/recommend', reason);
      }
      // Two capability-gated fetchers can serve this route: the kind-override
      // branch below reaches fetchIssueContext (via resolvePromptIssueContext),
      // the default descent reaches fetchRecommendationContext (via
      // computeRecommendation, which has no req/res of its own — LIN-2044
      // review Note A — so its gate lives here at the resolution point instead).
      if (denyIfUnsupported(provider, 'fetchIssueContext', req, res, '/api/proxy/recommend')) return;
      if (denyIfUnsupported(provider, 'fetchRecommendationContext', req, res, '/api/proxy/recommend')) return;

      const isTestMode = isHermeticTestToken(accessToken);

      // Resolve OpenRouter API key: token creator's OAuth key or server env var
      const sessionApiKey = await getWorkspaceOpenRouterKey(req.proxyUrlKey, req.proxyCreatedBy);

      const { identifier } = req.params;

      // Verb-override (LIN-839): an optional ?kind= pins the returned prompt to a
      // specific template kind, returning that kind's grounded prompt
      // deterministically (no LLM/OpenRouter call). Because it makes no LLM call
      // it must bypass the recommendation-enabled 503 gate and free-tier metering
      // below — mirroring the LIN-573 recommend-and-dispatch override. Read it
      // early so those gates can be skipped; generation happens in the keepalive
      // block, falling through to the shared md/JSON response so ?format=md
      // mirrors automatically. No ?kind= → byte-identical to pre-LIN-839 behavior.
      const kind = req.query.kind;

      // Check if AI recommendations are available (skip in test mode and on the
      // deterministic kind-override path). A free-tier-only deployment (only
      // OPENROUTER_FREE_TIER_KEY set) is accepted via isFreeTier.
      const credential = resolveChatCredential({ sessionApiKey });
      const { isFreeTier } = credential;
      if (kind === undefined && isAiUnavailable({ credential, mockAi: isTestMode })) {
        logEvent(req, '/api/proxy/recommend', 503);
        return jsonError(res, 503, 'AI recommendations not configured. Connect OpenRouter via OAuth or set OPENROUTER_API_KEY on the server.');
      }

      // Validate identifier format (UUID or LIN-123 pattern)
      if (!isValidIssueId(identifier)) {
        logEvent(req, '/api/proxy/recommend', 400);
        return badRequest.json(res, 'Invalid identifier format');
      }

      // Validate the override kind against the generatable template set
      // (hasPrompt = `kind in PROMPT_TEMPLATES`) — NOT isValidDispatchKind, whose
      // DISPATCH_KINDS superset admits non-generatable meta-kinds (defer/autopilot/
      // periodical/custom) that make generatePrompt return null (LIN-839).
      if (kind !== undefined && !hasPrompt(kind)) {
        logEvent(req, '/api/proxy/recommend', 400);
        return badRequest.json(res, `Invalid kind: ${kind}`);
      }

      // The kind-override is a pinned stage (LIN-839): it makes no model call.
      const makesModelCall = kind === undefined;

      // LIN-1458: witness which credential source served this request when
      // the creator's own key came back empty. Gated the same as the charge
      // below (a kind-override makes no LLM call).
      if (makesModelCall && !isTestMode) {
        logOpenRouterCredentialSource(req, '/api/proxy/recommend', { sessionApiKey, isFreeTier });
      }

      // Charge one free-tier unit ONCE per request (not per descent hop — that
      // would overbill a multi-hop container). resolveRecommendation does the
      // generation below; charge before it so an exhausted user gets a clean 429.
      // Skipped on the kind-override path (LIN-839): no LLM call.
      if (makesModelCall && isFreeTier && !isTestMode) {
        const rejection = await chargeFreeTierOrReject(req, '/api/proxy/recommend');
        if (rejection) {
          logEvent(req, '/api/proxy/recommend', 429);
          return res.status(rejection.status).json(rejection.body);
        }
      }

      // noDescend (LIN-365): recommend the named node's OWN work, never descend into
      // an open child. Deterministic leaf-target lever for parents whose children are
      // out of scope / separately tracked.
      const noDescend = req.query.noDescend === '1' || req.query.noDescend === 'true';

      // Linear + OpenRouter can exceed Heroku's 30s router cap (H12). Arm a
      // delayed whitespace keepalive so the dyno can keep the connection open
      // while the LLM call completes.
      const keepalive = armKeepalive(res);
      // A client hang-up aborts the routing calls.
      const gone = clientGoneSignal(res);
      try {
        let rec, deferredVia, deferTruncated, deferStopReason;
        if (kind !== undefined) {
          // Kind-override (LIN-839): skip the LLM recommendation + descent. Fetch
          // the named issue's context and generate the requested kind's prompt
          // deterministically: the same generatePrompt the routed path assembles for
          // the stage it picks (LIN-3300). generatePrompt() internally runs the grounding
          // post-passes (appendGroundingSections: staleness / terminal-state /
          // all-subtasks-complete / bug-investigated, plus capability + attachments),
          // so every grounding section the LLM path emits is preserved here.
          // provider?.ui is threaded through so a non-Linear provider renders
          // capability-appropriate text (LIN-2353); Linear output stays
          // byte-identical since its ui is the DEFAULT_PROMPT_UI floor.
          let ctx;
          try {
            ctx = await resolvePromptIssueContext(provider, accessToken, identifier, isTestMode);
          } catch (err) {
            if (err.message?.includes('not found')) {
              logEvent(req, '/api/proxy/recommend', 404);
              return keepaliveError(keepalive, 404, 'Issue not found');
            }
            throw err;
          }
          if (!ctx) {
            logEvent(req, '/api/proxy/recommend', 404);
            return keepaliveError(keepalive, 404, 'Issue not found');
          }
          const { issue } = ctx;
          const handed = await attachLandingChanges(ctx, { kind, urlKey: req.proxyUrlKey, recordsStore, ticket: issue.identifier });
          const generated = generatePrompt(kind, issue, promptContextOf(handed), {}, provider?.ui || null);
          if (!generated) {
            logEvent(req, '/api/proxy/recommend', 500);
            return keepaliveError(keepalive, 500, 'Failed to generate prompt');
          }
          // Shape a recommendation-equivalent object so the override falls through
          // to the shared md/JSON response below (no forked response path).
          rec = {
            identifier: issue.identifier,
            reasoning: null,
            prompt: generated.prompt,
            truncated: false,
            recommendedAction: kind,
            override: true
          };
        } else {
          // Follow any `defer` decisions to a terminal actionable node (LIN-329).
          // A leaf resolves in one hop; a container descends to its real work.
          const recommendDeadline = Date.now() + RECOMMEND_DESCENT_BUDGET_MS;
          ({ recommendation: rec, deferredVia, deferTruncated, deferStopReason } = await resolveRecommendation({
            startIdentifier: identifier,
            deadline: recommendDeadline,
            noDescend,
            computeOne: (id) => computeRecommendation({
              urlKey: req.proxyUrlKey,
              createdBy: req.proxyCreatedBy,
              identifier: id,
              accessToken,
              provider,
              isTestMode,
              sessionApiKey,
              deadline: recommendDeadline,
              noDescend,
              clientSignal: gone.signal
            })
          }));
        }

        keepalive.stop();
        logEvent(req, '/api/proxy/recommend', 200);
        // ?format=md serves the bare recommended prompt as a downloadable
        // markdown file for external consumers (LIN-316). When the keepalive
        // already flushed JSON headers (>25s runs) we can no longer set the
        // attachment headers, so we just stream the prompt bytes — a curl
        // consumer redirecting to a file still gets the right content. The same limit
        // holds for the LIN-4680 framing header: on that flushed path it cannot be sent,
        // so the bare prompt goes out unframed.
        if (req.query.format === 'md') {
          if (!keepalive.flushed) {
            res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${buildPromptFilename(rec.identifier, 'recommend')}"`);
            // LIN-4680: the bare prompt quotes the ticket and has no JSON body to carry the field, so the header frames it when headers are still unsent.
            res.setHeader(UNTRUSTED_TEXT_HEADER, UNTRUSTED_TEXT);
          }
          return res.end(rec.prompt || '');
        }
        // recommendedAction + kind are additive (LIN-321); deferredVia + the terminal
        // identifier are additive (LIN-327): existing clients that read
        // identifier/reasoning/prompt/truncated are unaffected. `override` is
        // additive too and present only on the kind-override path (LIN-839). LIN-4680
        // adds `untrustedText` to every 200 body, the default one included: the prompt
        // quotes the ticket.
        keepalive.send(200, withUntrustedText({
          identifier: rec.identifier,
          reasoning: rec.reasoning,
          prompt: rec.prompt,
          truncated: rec.truncated,
          recommendedAction: rec.recommendedAction,
          // LIN-4392: a live-stage wait names no stage (deriveDispatchKind(null) would say `custom`).
          kind: rec.liveWait ? null : deriveDispatchKind(rec.recommendedAction),
          deferredVia,
          deferTruncated,
          deferStopReason,
          ...(rec.override ? { override: true } : {}),
          // LIN-4392: present only when a stage run is live (no step, no prompt).
          ...(rec.liveWait ? { liveWait: rec.liveWait } : {})
        }));
      } catch (err) {
        // A hang-up aborts the model call, which surfaces as a timeout: the client
        // left, and that is not an AI outage.
        if (gone.gone) {
          logEvent(req, '/api/proxy/recommend', 499, 'client closed');
          return keepaliveError(keepalive, 499, 'Client closed the request');
        }
        const { status, body } = recommendErrorResponse(err, req);
        logEvent(req, '/api/proxy/recommend', status);
        keepalive.send(status, body);
      } finally {
        gone.release();
      }
    } catch (err) {
      const { status, body } = recommendErrorResponse(err, req);
      logEvent(req, '/api/proxy/recommend', status);
      res.status(status).json(body);
    }
  });

  /**
   * GET /api/proxy/issues/:identifier/cost  (canonical — nested issue-scoped)
   * GET /api/proxy/cost/:identifier          (forgiving alias, flat form)
   * (LIN-1775)
   *
   * Per-task API-equivalent USD cost: joins worker dispatch usage telemetry
   * (cumulative `[usage]` feedback, LIN-1425/LIN-1495) with app-side
   * OpenRouter llm-call-log spend attributed to this issue. Pure read — no
   * Linear fetch, no LLM call.
   *
   * `:identifier` MUST be the human issue identifier (e.g. `LIN-1770`), not
   * a UUID: unlike /recap and /brief, this route never resolves through the
   * provider, and dispatch/call-log rows are keyed by identifier. A
   * UUID-shaped param is rejected with 400 rather than silently matching
   * zero rows and returning an authoritative-looking $0.00 (LIN-1775 R1).
   *
   * Own rows come from BOTH the live queue and history, scoped by
   * `issueIdentifier` at the store (indexed). Lineage siblings — other rows
   * sharing a `stepId` anchor with one of the own rows — are
   * batch-fetched from history UNSCOPED by issueIdentifier, mirroring the
   * `/dispatch` list route: a cross-issue follow-up's usage must still merge
   * into the anchor's single cumulative total, or that lineage would be
   * undercounted here. `readCost` (lib/cost-read.js) does the actual
   * lineage-group/merge/sum join, and reports only the lineages that count
   * under `:identifier` (lib/step-membership.js, LIN-4147). The fetch of its
   * inputs is lib/task-cost-read.js `readTaskCost` (LIN-4404); this route
   * validates, reads the issue's Harbour calls, and shapes the wire.
   *
   * LIN-4404 (task-life rule, lib/read-horizon.js): the read covers the task's
   * whole life, not the 30-day reporting window, so `totalUsd` for a task older
   * than a month is its whole-life figure. `window` says so:
   * `{ days: null, appCallsSince: null, scope: 'task-life' }`.
   *
   * LIN-4263: each `workerSessions` row stays one row per lineage, and gains
   * `tokens`, `byModel` (records lineages only) and `dispatches`: one entry per
   * true dispatch in the lineage, with its own model(s), tokens and USD, which
   * sum to the lineage's own, (LIN-4404) its `firstRequestAt` /
   * `lastRequestAt`, and (LIN-4454) its `model`, the fold's answer by the
   * lineage's own rule. `dispatches` is null for a snapshot-only lineage, where the
   * split is not knowable. Only the task read builds it (`perDispatch`).
   */
  router.get(['/api/proxy/issues/:identifier/cost', '/api/proxy/cost/:identifier'], proxyLimiter, authenticateProxyToken, async (req, res) => {
    try {
      if (!dispatchQueueStore) {
        logEvent(req, '/api/proxy/cost', 503);
        return jsonError(res, 503, 'Dispatch is not available');
      }
      const { identifier } = req.params;
      if (!isValidIssueId(identifier)) {
        logEvent(req, '/api/proxy/cost', 400);
        return badRequest.json(res, 'Invalid identifier format');
      }
      // Dispatch rows and call-log rows are joined on the human issue
      // identifier (e.g. "LIN-1770"), never the issue UUID — unlike
      // /recap, this route does no provider lookup to resolve
      // one to the other. A UUID passes isValidIssueId's shape check but
      // matches no row, so it must be rejected loudly here rather than
      // silently returning an authoritative-looking $0.00 (LIN-1775 R1).
      if (UUID_REGEX.test(identifier)) {
        logEvent(req, '/api/proxy/cost', 400);
        return badRequest.json(res, 'This endpoint requires the issue identifier (e.g. LIN-123), not a UUID — dispatch and call-log rows are keyed by identifier, so a UUID would silently match zero rows');
      }

      // LIN-4404: a task's own read covers its whole life (the task-life rule, lib/read-horizon.js). The call-log read
      // stays here (the census allows `listInHorizon` only in this file) and is passed the explicit task-life bound,
      // because a missing `since` there means the 30-day window. It runs beside the dispatch reads.
      const appSummary = llmCallLogStore
        ? llmCallLogStore.listInHorizon(req.proxyUrlKey, { issueIdentifier: identifier, since: taskLifeStart() }).then(appCallsOf)
        : appCallsOf([]);
      // The fetch (own rows, founder identity, lineage siblings) and the one read live in lib/task-cost-read.js, which
      // the task page's timeline also calls. It reports only the lineages that count under this issue (LIN-4147).
      const { lineagesTruncated: _lineagesTruncated, ...result } = await readTaskCost(
        { dispatchQueueStore, requestUsageLoader, lineageLimit: LINEAGE_QUERY_LIMIT },
        { urlKey: req.proxyUrlKey, identifier, appSummary, caller: 'GET /api/proxy/cost' }
      );

      // No day bound to report: `days` and `appCallsSince` are null, and `scope` (added last) names the rule.
      const window = {
        days: null,
        appCallsSince: null,
        scope: TASK_LIFE_SCOPE
      };

      logEvent(req, '/api/proxy/cost', 200);
      // The published keys and their order are unchanged (LIN-4177), and the LIN-4263 keys (`tokens`, `byModel`,
      // `dispatches`) are additive, placed last in each row. `telemetry` and `incomplete` are internal flags; the wire
      // carries neither.
      // Each session names its step as `stepId`, placed last (LIN-4624).
      res.json({ identifier, ...result, workerSessions: result.workerSessions.map(({ telemetry, incomplete, stepId, ...session }) => ({ ...session, stepId })), window });
    } catch (err) {
      logEvent(req, '/api/proxy/cost', 500);
      jsonError(res, 500, 'Failed to compute task cost');
    }
  });

  /**
   * GET /api/proxy/north-star  (LIN-1810)
   *
   * Read-only: the token creator's durable north-star intent for this
   * workspace, plus a freshness-gated alignment reading and the latest
   * roadmap digest — composed off ONE reportHistoryStore.getLatest() fetch so
   * the two readings cannot drift relative to each other (mirrors
   * generateGoalSuggestions, LIN-603, now retired).
   *
   * Harbour-local-only: no resolveWorkspaceAccess, no provider fetch — the
   * north star and report history are both Harbour-local stores, not
   * Linear-backed. Identity comes from req.proxyCreatedBy, never a session;
   * a creator-less/ownerless token resolves no intent (fails closed), the
   * same invariant getWorkspaceOpenRouterKey enforces (LIN-1352).
   *
   * Reads durable ACCOUNT-owned user preferences (lib/north-star-resolver.js),
   * never workspace preferences and never a session: northStarByWorkspace is
   * account-owned as-built (lib/user-preferences.js:44-46) — an open product
   * question this endpoint must not silently answer. The durable copy can
   * trail an unsaved in-session edit (the best-effort write-through in
   * routes/workspace-api.js); that provenance gap is accepted, not papered
   * over with a session read.
   *
   * Never falls back to ReportRecord.northStar — that is a report-time
   * SNAPSHOT, not the live intent this endpoint returns
   * (lib/report-history-store.js:10-12, :24).
   *
   * No write path, no feature-flag gate (see LIN-1810 research §6): the
   * workspace-scoped, creator-bound, audit-logged token is the
   * authorization, same as every other read verb on this router.
   *
   * docVersion (LIN-2254, additive): makes the `northStar` value's freshness
   * a falsifiable claim instead of an assertion. `current` is always the
   * real, live hash+title of docs/north-star.md (Harbour's own normative
   * doc — read via a local file, never Linear); `stamped` is whatever doc
   * hash was recorded at paste time for THIS workspace's stored
   * northStarByWorkspace value, `null` for the (typical) case where that
   * value isn't sourced from the doc at all; `drift` is `true`/`false` only
   * when a stamp exists to compare against `current`, else `null` — "no
   * claim made," never a fabricated staleness signal against arbitrary
   * pasted text. Resolved off the SAME account+workspace identity as
   * `northStar` (req.proxyCreatedBy/req.proxyUrlKey), independently of
   * `signal`/`reading`/`roadmap` — it fails closed on its own for a
   * creator-less token. `getNorthStarDocVersionForWorkspace` is an OPTIONAL
   * dependency: when a caller constructs this router without it, `stamped`
   * and `drift` degrade to `null` rather than widening the existing
   * `!reportHistoryStore || !getWorkspaceNorthStar` 503 gate — this route
   * stays Harbour-local-only (no resolveWorkspaceAccess, no provider fetch,
   * no capability gating) either way.
   */
  router.get('/api/proxy/north-star', proxyLimiter, authenticateProxyToken, async (req, res) => {
    try {
      if (!reportHistoryStore || !getWorkspaceNorthStar) {
        logEvent(req, '/api/proxy/north-star', 503);
        return jsonError(res, 503, 'Roadmap report history is not configured');
      }

      const [northStar, report, docStamp] = await Promise.all([
        getWorkspaceNorthStar(req.proxyUrlKey, req.proxyCreatedBy),
        reportHistoryStore.getLatest(req.proxyUrlKey),
        getNorthStarDocVersionForWorkspace
          ? getNorthStarDocVersionForWorkspace(req.proxyUrlKey, req.proxyCreatedBy)
          : Promise.resolve(null)
      ]);

      // One report fetch feeds both resolvers, exactly as the retired Next run
      // suggester composed them (LIN-603) — the two readings cannot
      // disagree about which report is "latest".
      const signal = resolveNorthStarSignal(northStar, report);
      const narrative = resolveRoadmapNarrative(report);
      const reportState = classifyReportFreshness(report);

      // ageDays is null for more than one cause inside resolveNorthStarSignal
      // (no report / stale / future-dated / fresh-but-unscored — LIN-1810
      // research §4a). classifyReportFreshness disambiguates report-level
      // freshness; "unscored" is the one remaining case it can't distinguish
      // on its own (a fresh report whose narrative never carried the layer
      // that block reports).
      //
      // BOTH blocks carry the same four-way discriminator off that one
      // report-level classification, differing only in which narrative layer
      // decides fresh-vs-unscored: the alignment layers (northStarReading/gap)
      // for `reading`, the digest/trajectory layers for `roadmap`. Keeping them
      // symmetric is the point of the endpoint — a consumer must never have to
      // null-check a payload that its own `state` just called "fresh"
      // (LIN-1810 close-out, review finding 1).
      let readingState;
      if (!signal) {
        readingState = 'absent'; // no live north star at all — nothing to fold in
      } else if (reportState !== 'fresh') {
        readingState = reportState; // 'absent' | 'stale'
      } else {
        readingState = (signal.reading || signal.gap) ? 'fresh' : 'unscored';
      }

      // resolveRoadmapNarrative applies the same gate off the same report, so a
      // non-null narrative here implies reportState === 'fresh'; the only case
      // the report-level classification can't call on its own is a fresh report
      // with no digest AND no trajectory prose.
      const roadmapState = reportState !== 'fresh'
        ? reportState // 'absent' | 'stale'
        : (narrative ? 'fresh' : 'unscored');

      const currentDocVersion = getNorthStarDocVersion();
      const drift = (!docStamp || currentDocVersion.hash === null) ? null : docStamp.hash !== currentDocVersion.hash;

      logEvent(req, '/api/proxy/north-star', 200);
      res.json({
        northStar: signal ? signal.northStar : null,
        reading: {
          state: readingState,
          text: signal ? signal.reading : '',
          gap: signal ? signal.gap : '',
          ageDays: signal ? signal.ageDays : null
        },
        roadmap: {
          state: roadmapState,
          narrative: narrative ? narrative.text : null,
          ageDays: narrative ? narrative.ageDays : null
        },
        docVersion: {
          current: currentDocVersion,
          stamped: docStamp || null,
          drift
        },
        reportGeneratedAt: report?.generatedAt || null,
        maxAgeDays: ROADMAP_REPORT_MAX_AGE_DAYS
      });
    } catch (err) {
      logEvent(req, '/api/proxy/north-star', 500);
      jsonError(res, 500, 'Failed to resolve north star');
    }
  });

  /**
   * GET /api/proxy/periodicals  (LIN-1829, sub-ticket of LIN-373 Approach C)
   *
   * Read-only: per-template periodical run state (`due`/`landed`/`recent`/
   * `never`/`unknown`) derived from the live dispatch queue + history via
   * foldPeriodicalRuns (LIN-1827, lib/periodical-runs.js). This route owns
   * the async reads the fold is pure about — it computes no trigger and
   * dispatches nothing (LIN-1629, not yet built, owns turning this evidence
   * into a dispatch decision).
   *
   * LIN-4381: it also reads the workspace's landings (merged close-out events,
   * `CloseOutEventsStore.listMergedSince`) over the same horizon and hands them
   * to the fold as data. A lane that would read `recent` reads `landed` when
   * work has landed in its repo since its last run (rules in the fold). A
   * landing on an issue a Periodical row names is the Periodical's own PR and
   * is ignored, which is why PERIODICAL_PROJECTION grants `issueIdentifier`. A
   * failed landings read is no landings, so a lane fails toward `recent`.
   *
   * Guards mirror GET /api/proxy/north-star (LIN-1810, :3820 above): proxyLimiter
   * + authenticateProxyToken, `read` scope (no requireWriteScope — its absence
   * is the existing read-scope convention on this router), workspace-scoped via
   * req.proxyUrlKey, 503 when dispatchQueueStore is unavailable. No feature-flag
   * gate — matches every other read verb here (isWorkspaceFeatureEnabled has
   * exactly one app-wide consumer, server.js, and no proxy-token route is
   * flag-gated).
   *
   * Read safety is TWO obligations, not one (LIN-1829 research, corrected
   * 2026-08-03 — this ticket originally conflated them):
   *
   *  (a) PROJECTION. The queue read carries PERIODICAL_PROJECTION and the
   *      history read carries PERIODICAL_HISTORY_PROJECTION (LIN-2385: adds
   *      `feedback: 1`, needed to require a terminal marker — see below) —
   *      the multi-KB-to-10MB `prompt` field never transfers on either read,
   *      and `feedback[]` never transfers on the queue read at all, since
   *      `listItems` has no row-bounding predicate to make that read safe. A
   *      projection is a column filter, NOT a row cap (lib/dispatch-store.js
   *      :55-78).
   *  (b) ROW BOUNDING. `limit` is ruled out permanently: listHistory's `limit`
   *      path sorts on `resolvedAt`, not `dispatchedAt` (lib/dispatch-store.js
   *      :918-940), so it can silently drop or wrongly retain a periodical's
   *      only run. Bounding instead comes from the JS-side
   *      `kind === 'periodical' || periodicalId != null` filter below (a
   *      registry-validated `periodicalId` needs no `kind` guard — LIN-2385).
   *      The history read additionally pushes the same row set down into the
   *      store query itself (`listHistory`'s `periodicalEvidenceRow` option,
   *      lib/dispatch-store.js) — measured safe today (~7,183 history rows
   *      workspace-wide for an O(15) answer). REVISIT TRIGGER: workspace
   *      dispatch-history row count materially exceeding ~25-30k, or this
   *      route's own latency approaching the 30s router ceiling — whichever
   *      comes first — push the same predicate into the queue read too
   *      (deferred out of this ticket; not done here).
   *
   * RUN EVIDENCE (LIN-2385): a history row counts as a completed run only when
   * `status === 'taken'` (excludes `cancelled`/`expired`) AND its `feedback[]`
   * carries a terminal `done`/`complete` marker (via lib/dispatch-terminal.js's
   * `deriveTerminalStatus`, applied in lib/periodical-runs.js) — a claim that
   * was `taken` and then `[failed]`/never reported no longer resets the
   * cadence clock. A LIVE queue row still reads `recent` unconditionally
   * (queue docs carry no `status`/`feedback` at all) — that anti-double-
   * dispatch guard is unchanged.
   *
   * The fold's retention input is the shared 30-day READ horizon in
   * milliseconds (lib/read-horizon.js, LIN-3161), not a store retention value:
   * dispatch-history is lifetime-retained since LIN-3163, so there is no
   * `historyTtl` to feed (and passing raw seconds would collapse the horizon to
   * ~30 minutes, reading every template as `never`). This endpoint must fail
   * toward `recent`, never toward a false `never` — a false `never` would make
   * the (unbuilt) LIN-1629 consumer read "nothing has ever run" and over-dispatch
   * all 16 templates at once.
   *
   * `now` is route-supplied (`Date.now()`), never a request parameter — no
   * `?days=`, which keeps the fold's `unknown` state unreachable via any
   * request parameter (retention is now lifetime, so an operator can no longer
   * make it live by raising a store TTL). `runs` is
   * deliberately not published: no live consumer exists yet (LIN-1629 is
   * unbuilt) and reshaping a published field later is costlier than adding
   * one. No registry re-join: `mode`/`cadence` are fold output, carried
   * through from the matched template, so this route can never publish a
   * value that disagrees with the one the `due`/`recent` boundary itself
   * used.
   */
  router.get('/api/proxy/periodicals', proxyLimiter, authenticateProxyToken, async (req, res) => {
    try {
      if (!dispatchQueueStore) {
        logEvent(req, '/api/proxy/periodicals', 503);
        return jsonError(res, 503, 'Dispatch is not available');
      }

      const now = Date.now();
      // Belt-and-suspenders only — the fold re-applies the horizon itself
      // (lib/periodical-runs.js), so this `since` is not load-bearing for
      // correctness, only for trimming the read.
      // LIN-3161 (LIN-3157 A1) / LIN-3163 (B): the window is the shared 30-day
      // read horizon — the store is lifetime-retained, so this horizon is the
      // only window and nothing can widen it.
      const effectiveHorizonMs = Math.min(DEFAULT_HORIZON_MS, READ_HORIZON_MS);

      const [queueRows, history, landings] = await Promise.all([
        dispatchQueueStore.listItems(req.proxyUrlKey, { projection: PERIODICAL_PROJECTION }),
        dispatchQueueStore.listHistory(req.proxyUrlKey, {
          // A Date, not a raw number: `dispatchedAt` is stored as a real Date
          // and listHistory's `since` is compared against it via `$gte`. The
          // file-backed MangoDB store's cross-type comparator returns NaN
          // (no match) for a Date-vs-Number `$gte`, so a raw epoch-ms number
          // here would silently exclude every history row on that backend —
          // this belt-and-suspenders `since` is supposed to trim the read,
          // never break it.
          since: new Date(now - effectiveHorizonMs),
          projection: PERIODICAL_HISTORY_PROJECTION,
          // LIN-2385: push the same row set the JS-side filter below admits
          // (kind:'periodical' OR periodicalId != null) down into the store
          // query, BEFORE the projection above widens to include `feedback` —
          // narrow rows first, then widen columns. The queue read (`listItems`)
          // gets no such predicate: it never gains `feedback` (see the read-
          // safety note above), so it needs no row-bounding for this purpose.
          periodicalEvidenceRow: true
        }),
        // LIN-4381: the workspace's landings (merged close-out events) over the
        // same horizon, as data for the fold. A failed read is [] (no landings),
        // so a lane fails toward `recent`, never toward a false `landed`.
        readLandings(req.proxyUrlKey, new Date(now - effectiveHorizonMs))
      ]);

      // JS-side admission filter — a CORRECTNESS guard (stops a human prompt
      // titled like a template from counting as run evidence via the fold's
      // title fallback), never a cost bound — see the revisit trigger above
      // before adding a query-side predicate to the queue read too. Admits a
      // row whose `kind` is the mint's own `'periodical'` OR whose
      // `periodicalId` is stamped (LIN-2385: batch/lane dispatches that
      // discharge a periodical's remit carry a registry-validated
      // `periodicalId` but a different `kind`, e.g. `implementation`) — a
      // stamped `periodicalId` needs no `kind` guard, since it is validated
      // against the live registry at write time (routes/dispatch.js,
      // routes/proxy.js's `POST /dispatch` and `POST /recommend-and-dispatch`).
      const isPeriodicalRow = row => row.kind === 'periodical' || row.periodicalId != null;
      const filteredQueue = queueRows.filter(isPeriodicalRow);
      const filteredHistory = history.items.filter(isPeriodicalRow);

      const results = foldPeriodicalRuns(getPeriodicals(), {
        queueRows: filteredQueue,
        historyRows: filteredHistory,
        landings
      }, {
        now,
        // LIN-3161 (LIN-3157 A1) / LIN-3163 (B): the fold's retention input is
        // the shared 30-day read horizon (in ms), not a store value —
        // dispatch-history is lifetime-retained, so there is no store TTL. This
        // keeps `never` meaning "no evidence in the 30-day read window".
        historyTtlMs: READ_HORIZON_MS
      });

      logEvent(req, '/api/proxy/periodicals', 200);
      res.json({
        periodicals: results.map(r => ({
          id: r.periodicalId,
          title: r.title,
          mode: r.mode,
          // LIN-4382: what the run reads, a codebase or the tracker. The
          // precedence policy (lib/prompts/autopilot-precedence.js) takes a
          // `never` lane as overdue only when it is `repo`.
          scope: r.scope,
          cadence: r.cadence,
          state: r.state,
          lastDispatchedAt: r.lastDispatchedAt === null ? null : new Date(r.lastDispatchedAt).toISOString(),
          daysSince: r.daysSince,
          // Per-repo lanes (LIN-1932), additive: always emitted, never `[]`
          // (the fold synthesizes a single default lane even with zero
          // evidence). `runs` is deliberately withheld per lane, mirroring
          // this route's existing top-level withholding above — not a new
          // precedent. `label` is computed here, not in the fold: the fold
          // stays network-free, and this route makes zero provider calls,
          // so it cannot resolve a repo's display name — 'none' is the
          // default-lane label string for vocabulary consistency.
          repos: r.repos.map(lane => ({
            repo: lane.repo,
            label: lane.repo === null ? 'none' : lane.repo,
            isDefault: lane.isDefault,
            state: lane.state,
            lastDispatchedAt: lane.lastDispatchedAt === null ? null : new Date(lane.lastDispatchedAt).toISOString(),
            daysSince: lane.daysSince
          }))
        }))
      });
    } catch (err) {
      logEvent(req, '/api/proxy/periodicals', 500);
      jsonError(res, 500, 'Failed to resolve periodicals');
    }
  });

  /**
   * GET /api/proxy/issues/:identifier/brief  (canonical — nested issue-scoped)
   * GET /api/proxy/brief/:identifier           (forgiving alias, flat form)
   *
   * LIN-4536: the records brief (lib/records/run-brief.js), read for the credential itself, with no `?run=`. Nothing in it
   * is written by a model, and it reads no tracker: part 1 is the task as filed (its `asked` is changed only by a person, LIN-4760), so a
   * later description edit never changes it by itself.
   *   - a dispatch credential whose run is on this ticket's task: that run's own brief, read as its stage (its carried
   *     person findings end when the run ends, LIN-4535);
   *   - a run's credential on another ticket: that ticket's task, read as the run's stage;
   *   - a person's copy (`origin: person`): the task read as that person;
   *   - a dispatch row that starts no run: read as the coordinator;
   *   - a credential minted before run identity (no origin): refused, 403, as the records routes refuse it;
   *   - a blind read: refused, 403. Its only read is the change it judges, given by its prompt (LIN-4437).
   * A ticket with no task on record yet has no brief: `status: 'missing'`, naming the raw issue read. A GET never
   * makes a task (records lesson).
   */
  router.get(['/api/proxy/issues/:identifier/brief', '/api/proxy/brief/:identifier'], proxyLimiter, authenticateProxyToken, async (req, res) => {
    const endpoint = '/api/proxy/brief';
    try {
      const { identifier } = req.params;
      if (!isValidIssueId(identifier)) {
        logEvent(req, endpoint, 400);
        return badRequest.json(res, 'Invalid identifier format');
      }
      // A ticket's task is claimed by its identifier (records-refs); the brief reads no tracker to resolve a UUID, so a
      // UUID would read as "no task on record". Refused loudly instead, as /cost does.
      if (UUID_REGEX.test(identifier)) {
        logEvent(req, endpoint, 400);
        return badRequest.json(res, 'The brief needs the issue identifier (e.g. LIN-123), not a UUID: a ticket\'s task is found by its identifier');
      }
      if (req.proxyWrites === WRITES.BLIND_COMMENT) {
        logEvent(req, endpoint, 403);
        return jsonError(res, 403, 'a blind read may not read the brief: its only read is the change it judges, given by its prompt (LIN-4437)');
      }
      if (!recordsStore) {
        logEvent(req, endpoint, 503);
        return jsonError(res, 503, 'Records store not configured');
      }
      const urlKey = req.proxyUrlKey;
      const asker = proxyAskerOf(req);
      // A credential minted before origin was recorded cannot read records (lib/stage-writes.js proxyAskerOf), and the
      // brief is records now: the same refusal as the records routes (routes/proxy-records.js readable()).
      if (!asker) {
        logEvent(req, endpoint, 403);
        return jsonError(res, 403, 'this credential predates run identity; mint a new one');
      }
      const ownRunId = req.proxyOrigin === TOKEN_ORIGIN.DISPATCH ? req.proxyPassId || null : null;

      // The identifier a person types may carry a leading '#' or be lowercase (isValidIssueId accepts both); a task is
      // claimed by the exact identifier, so find it under the written form, then without '#', then upper-cased.
      let matched = identifier;
      let taskId = await recordsStore.taskForTicket(urlKey, matched);
      if (!taskId) {
        for (const candidate of [identifier.replace(/^#/, ''), identifier.replace(/^#/, '').toUpperCase()]) {
          if (candidate === matched) continue;
          matched = candidate;
          taskId = await recordsStore.taskForTicket(urlKey, matched);
          if (taskId) break;
        }
      }
      if (!taskId) {
        logEvent(req, endpoint, 200);
        return res.json({
          status: 'missing',
          identifier,
          brief: null,
          reason: `${identifier} has no task on record yet, so it has no brief. Read the ticket itself: GET /api/proxy/issues/${identifier}, where this workspace's provider supports raw issue reads`,
        });
      }

      const run = ownRunId ? await recordsStore.run(urlKey, ownRunId) : null;
      const built = run && run.in === taskId
        ? await composeRunBrief({ store: recordsStore, urlKey, runId: ownRunId, asker })
        : await composeTaskBrief({
          store: recordsStore,
          urlKey,
          taskId,
          // The reader comes from the credential's own fields, not from the log string proxyAskerOf returns.
          actor: run ? stageOf(run) : req.proxyOrigin === TOKEN_ORIGIN.PERSON ? asker : COORDINATOR_STAGE,
          asker,
        });
      if (built.problem) {
        logEvent(req, endpoint, 500);
        return jsonError(res, 500, 'Failed to compose brief', { detail: built.problem });
      }
      logEvent(req, endpoint, 200);
      res.json(withUntrustedText({ status: 'fresh', identifier: matched, task: built.task, reader: built.actor, brief: built.text, bytes: built.bytes }));
    } catch (err) {
      logEvent(req, endpoint, 500);
      console.error('Proxy /brief error:', err.message);
      jsonError(res, 500, 'Failed to fetch brief', { detail: err.message });
    }
  });

  return router;
}
